/**
 * Provider-owned model discovery.
 *
 * Each source asks the selected provider itself which models this install or
 * account can use:
 *
 * - claude-cli: the `initialize` control request of Claude Code's stream-json
 *   protocol, which reports its model picker without running a turn.
 * - codex-cli:  `model/list` on `codex app-server`.
 * - anthropic, openai, fireworks: the provider's own model-list endpoint.
 *
 * Results contain identifiers and limits only. Endpoints, APIs, and headers
 * always come from the bundled catalog, so a discovery response (or an edited
 * cache file) can never decide where credentials are sent.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getModels as getBuiltinModels, getProviders as getBuiltinProviders } from "@earendil-works/pi-ai/compat";
import {
	buildClaudeCliEnvironment,
	CLAUDE_CLI_PROVIDER,
	isClaudeCliAuthenticated,
	isWellFormedClaudeCliModelId,
	resolveClaudeCliCommand,
} from "./claude-cli.js";
import {
	buildCodexCliEnvironment,
	CODEX_CLI_PROVIDER,
	getCodexCliModel,
	isCodexCliAuthenticated,
	resolveCodexCliCommand,
} from "./codex-cli.js";
import { getFireworksModel, GLM_5P2_MODEL_ID } from "./fireworks-models.js";
import * as log from "./log.js";

export const MODEL_DISCOVERY_TIMEOUT_MS = 10_000;
/** A successful listing this recent is reused instead of asking again. */
export const MODEL_DISCOVERY_MAX_AGE_MS = 60_000;
const FAILURE_BACKOFF_MS = 15_000;
const MAX_RESPONSE_CHARS = 16 * 1024 * 1024;
const MAX_ENTRIES = 2_000;
const CACHE_FILE = "model-discovery.json";

export interface DiscoveredModelEntry {
	id: string;
	name: string;
	/** Usable when named explicitly, but kept out of listings. */
	hidden?: boolean;
	contextWindow?: number;
	maxTokens?: number;
	image?: boolean;
}

export interface ModelDiscoveryState {
	/** Last successful listing; undefined when the provider was never listed. */
	entries?: DiscoveredModelEntry[];
	checkedAt?: number;
	/** Why the most recent attempt in this process failed, if it did. */
	error?: string;
	/** True when the most recent attempt in this process succeeded. */
	confirmed: boolean;
}

/** The parts of Pi's ModelRegistry needed to list an API provider's models. */
export interface DiscoveryRegistry {
	getAll?(): Model<Api>[];
	getApiKeyForProvider?(provider: string): Promise<string | undefined>;
}

export interface ModelDiscoveryOptions {
	registry?: DiscoveryRegistry;
	/** Restrict to these providers; defaults to every discoverable provider. */
	providers?: string[];
	maxAgeMs?: number;
	timeoutMs?: number;
	offline?: boolean;
}

interface WorkspaceState {
	providers: Map<string, ModelDiscoveryState & { attemptedAt?: number }>;
	inFlight: Map<string, Promise<void>>;
}

interface SourceContext {
	workingDir: string;
	registry?: DiscoveryRegistry;
	signal: AbortSignal;
}

/** Expected "nothing to ask" outcome: not logged in, no key, custom endpoint. */
class DiscoverySkipped extends Error {}

const SOURCES: Record<string, (context: SourceContext) => Promise<DiscoveredModelEntry[]>> = {
	[CLAUDE_CLI_PROVIDER]: discoverClaudeCliModels,
	[CODEX_CLI_PROVIDER]: discoverCodexCliModels,
	anthropic: discoverAnthropicModels,
	openai: discoverOpenAIModels,
	fireworks: discoverFireworksModels,
};

const workspaces = new Map<string, WorkspaceState>();

export function hasModelDiscoverySource(provider: string): boolean {
	return Object.hasOwn(SOURCES, provider);
}

export function getModelDiscoveryState(workingDir: string | undefined, provider: string): ModelDiscoveryState {
	if (!workingDir) return { confirmed: false };
	return workspaceState(workingDir).providers.get(provider) ?? { confirmed: false };
}

/**
 * Ask providers for their current models. Never throws and never touches
 * settings: a failure keeps the last known listing and records the reason.
 */
export async function refreshDiscoveredModels(workingDir: string, options: ModelDiscoveryOptions = {}): Promise<void> {
	const state = workspaceState(workingDir);
	const offline = options.offline ?? process.env.PI_OFFLINE !== undefined;
	const providers = (options.providers ?? Object.keys(SOURCES)).filter(hasModelDiscoverySource);
	await Promise.all(providers.map((provider) => {
		const previous = state.providers.get(provider);
		if (offline) {
			state.providers.set(provider, { ...previous, confirmed: false, error: "offline mode is on" });
			return undefined;
		}
		const running = state.inFlight.get(provider);
		if (running) return running;
		const age = Date.now() - (previous?.attemptedAt ?? Number.NEGATIVE_INFINITY);
		const maxAge = options.maxAgeMs ?? MODEL_DISCOVERY_MAX_AGE_MS;
		if (age < (previous?.confirmed ? maxAge : Math.min(maxAge, FAILURE_BACKOFF_MS))) return undefined;
		const task = refreshProvider(workingDir, state, provider, options)
			.finally(() => state.inFlight.delete(provider));
		state.inFlight.set(provider, task);
		return task;
	}));
}

async function refreshProvider(
	workingDir: string,
	state: WorkspaceState,
	provider: string,
	options: ModelDiscoveryOptions,
): Promise<void> {
	const signal = AbortSignal.timeout(options.timeoutMs ?? MODEL_DISCOVERY_TIMEOUT_MS);
	const attemptedAt = Date.now();
	try {
		const entries = safeEntries(await SOURCES[provider]({ workingDir, registry: options.registry, signal }));
		if (!entries.some((entry) => !entry.hidden)) throw new Error("the provider reported no usable models");
		state.providers.set(provider, { entries, checkedAt: Date.now(), attemptedAt, confirmed: true });
		saveCache(workingDir, state);
	} catch (error) {
		const reason = signal.aborted
			? "the model listing timed out"
			: error instanceof Error ? error.message : String(error);
		state.providers.set(provider, {
			...state.providers.get(provider),
			attemptedAt,
			confirmed: false,
			error: reason,
		});
		if (!(error instanceof DiscoverySkipped)) {
			log.logWarning(`Model discovery failed for ${provider}; keeping the last known models`, reason);
		}
	}
}

/**
 * Full model definitions for an API provider's discovered IDs. Anything the
 * bundled catalog or Pi's registry already describes should win over these.
 */
export function listDiscoveredApiModels(workingDir: string): Model<Api>[] {
	// A provider customized in models.json may use a key meant for another
	// endpoint, so never pair it with a default-endpoint definition.
	return ["anthropic", "openai", "fireworks"].filter((provider) => !isLocallyConfiguredProvider(workingDir, provider)).flatMap((provider) =>
		(getModelDiscoveryState(workingDir, provider).entries ?? []).flatMap((entry) => {
			const model = describeApiModel(provider, entry);
			return model ? [model] : [];
		}));
}

function describeApiModel(provider: string, entry: DiscoveredModelEntry): Model<Api> | undefined {
	const template = findTemplate(provider, entry.id);
	if (!template) return undefined;
	const { allowedFallbackModels: _fallbacks, ...compat } = (template.compat ?? {}) as Record<string, unknown>;
	return {
		...template,
		id: entry.id,
		name: entry.name,
		compat,
		// Provider listings carry no prices. Zero means "unknown", as for CLI models.
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: entry.contextWindow ?? template.contextWindow,
		maxTokens: Math.min(entry.maxTokens ?? template.maxTokens, entry.contextWindow ?? Number.POSITIVE_INFINITY),
		...(entry.image === undefined ? {} : { input: entry.image ? ["text", "image"] : ["text"] }),
		// Fireworks hosts unrelated model families and does not report thinking
		// support, so do not send thinking parameters to one we cannot describe.
		...(provider === "fireworks" ? { reasoning: false } : {}),
	} as Model<Api>;
}

/** The bundled model whose request shape a not-yet-bundled ID most likely shares. */
function findTemplate(provider: string, id: string): Model<Api> | undefined {
	if (provider === "fireworks") return getFireworksModel(GLM_5P2_MODEL_ID);
	const bundled = bundledModels(provider);
	const exact = bundled.find((model) => model.id === id);
	if (exact) return exact;
	if (provider === "anthropic") {
		const family = /^claude-([a-z]+)-/.exec(id)?.[1];
		const newestFirst = [...bundled].sort((a, b) => compareVersions(b.id, a.id));
		return newestFirst.find((model) => family && model.id.startsWith(`claude-${family}-`)) ?? newestFirst[0];
	}
	const shared = (model: Model<Api>): number => {
		let length = 0;
		while (length < id.length && model.id[length] === id[length]) length += 1;
		return length;
	};
	return [...bundled].sort((a, b) => shared(b) - shared(a) || compareVersions(b.id, a.id))[0];
}

/** Compare the version numbers in two IDs, ignoring release dates. */
function compareVersions(a: string, b: string): number {
	const parts = (id: string): number[] =>
		(id.replace(/-\d{8}$/, "").match(/\d+/g) ?? []).map(Number);
	const [left, right] = [parts(a), parts(b)];
	for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
		const delta = (left[index] ?? 0) - (right[index] ?? 0);
		if (delta !== 0) return delta;
	}
	return 0;
}

// ---------------------------------------------------------------------------
// Endpoint trust
// ---------------------------------------------------------------------------

export function bundledModels(provider: string): Model<Api>[] {
	return (getBuiltinProviders() as string[]).includes(provider)
		? getBuiltinModels(provider as Parameters<typeof getBuiltinModels>[0]) as Model<Api>[]
		: [];
}

/** Whether the bundled catalog itself sends this provider's credentials there. */
export function isBundledEndpoint(model: Model<Api>): boolean {
	return bundledModels(model.provider).some((known) =>
		known.api === model.api && trimSlashes(known.baseUrl) === trimSlashes(model.baseUrl));
}

/** Whether the operator customized this provider in the workspace's models.json. */
export function isLocallyConfiguredProvider(workingDir: string, provider: string): boolean {
	const path = join(workingDir, "models.json");
	if (!existsSync(path)) return false;
	try {
		const text = readFileSync(path, "utf8");
		try {
			const parsed = JSON.parse(text) as { providers?: Record<string, unknown> };
			return isRecord(parsed.providers) && Object.hasOwn(parsed.providers, provider);
		} catch {
			// Pi also accepts comments here; settle for "is it mentioned as a key".
			return text.includes(`"${provider}"`);
		}
	} catch {
		return false;
	}
}

function trimSlashes(value: string | undefined): string {
	return (value ?? "").replace(/\/+$/, "");
}

// ---------------------------------------------------------------------------
// CLI sources
// ---------------------------------------------------------------------------

async function discoverClaudeCliModels({ signal }: SourceContext): Promise<DiscoveredModelEntry[]> {
	if (!isClaudeCliAuthenticated()) throw new DiscoverySkipped("Claude Code is not installed or not logged in");
	const requestId = randomUUID();
	const response = await queryCli({
		command: resolveClaudeCliCommand(),
		// The same setting source as real turns, so managed or user model
		// restrictions apply, but with hooks, tools, and MCP servers off.
		args: [
			"-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
			"--setting-sources", "user", "--settings", JSON.stringify({ disableAllHooks: true }),
			"--strict-mcp-config", "--tools", "", "--disable-slash-commands", "--no-session-persistence",
		],
		env: buildClaudeCliEnvironment(),
		signal,
		first: { type: "control_request", request_id: requestId, request: { subtype: "initialize" } },
		onMessage: (message) => {
			if (message.type !== "control_response" || !isRecord(message.response)) return undefined;
			if (message.response.request_id !== requestId) return undefined;
			if (message.response.subtype !== "success" || !isRecord(message.response.response)) {
				throw new Error("Claude Code rejected the model listing request");
			}
			return message.response.response;
		},
	});
	if (!Array.isArray(response.models)) throw new Error("this Claude Code version does not report its models");

	const entries = new Map<string, DiscoveredModelEntry>();
	const add = (id: unknown, name: string): void => {
		if (typeof id !== "string" || !isWellFormedClaudeCliModelId(id)) return;
		const key = id.toLowerCase();
		if (!entries.has(key)) entries.set(key, { id: key, name });
	};
	const models = response.models.filter(isRecord).filter((model) => model.value !== "default");
	for (const model of models) {
		const label = `Claude Code ${text(model.displayName) ?? String(model.value)}`;
		// An alias floats to newer releases; say so next to what it means today.
		add(model.value, model.resolvedModel && model.resolvedModel !== model.value ? `${label} (latest)` : label);
	}
	// Also offer what each alias currently resolves to as a pinned choice.
	for (const model of models) add(model.resolvedModel, `Claude Code ${text(model.displayName) ?? String(model.resolvedModel)}`);
	return [...entries.values()];
}

async function discoverCodexCliModels({ signal }: SourceContext): Promise<DiscoveredModelEntry[]> {
	if (!isCodexCliAuthenticated()) throw new DiscoverySkipped("Codex CLI is not installed or not logged in");
	const entries: DiscoveredModelEntry[] = [{ id: "default", name: "Codex CLI (default)" }];
	const listRequest = (cursor?: string) => ({
		id: 2,
		method: "model/list",
		params: { limit: 100, includeHidden: true, ...(cursor ? { cursor } : {}) },
	});
	await queryCli({
		command: resolveCodexCliCommand(),
		// Turns ignore the user's config file, so list the default provider too.
		args: ["app-server", "-c", 'model_provider="openai"'],
		env: buildCodexCliEnvironment(),
		signal,
		first: {
			id: 1,
			method: "initialize",
			params: { clientInfo: { name: "troublemaker", title: "Troublemaker", version: "0.1.0" } },
		},
		onMessage: (message, send) => {
			if (message.id !== 1 && message.id !== 2) return undefined;
			if (!isRecord(message.result)) throw new Error("Codex CLI rejected the model listing request");
			if (message.id === 1) {
				send({ method: "initialized" });
				send(listRequest());
				return undefined;
			}
			if (!Array.isArray(message.result.data)) throw new Error("this Codex CLI version does not report its models");
			for (const model of message.result.data.filter(isRecord)) {
				const id = text(model.model) ?? text(model.id);
				if (!id || !getCodexCliModel(id)) continue;
				entries.push({
					id,
					name: `Codex CLI ${text(model.displayName) ?? id}`,
					...(model.hidden === true ? { hidden: true } : {}),
				});
			}
			const cursor = text(message.result.nextCursor);
			if (!cursor || entries.length > MAX_ENTRIES) return message;
			send(listRequest(cursor));
			return undefined;
		},
	});
	return entries;
}

/** Exchange JSON lines with a CLI until `onMessage` returns a value, then stop it. */
function queryCli<T>(params: {
	command: string;
	args: string[];
	env: NodeJS.ProcessEnv;
	signal: AbortSignal;
	first: unknown;
	onMessage: (message: Record<string, unknown>, send: (value: unknown) => void) => T | undefined;
}): Promise<T> {
	return new Promise<T>((resolvePromise, reject) => {
		const child = spawn(params.command, params.args, {
			// Not the workspace: listing must not depend on project files.
			cwd: tmpdir(),
			env: params.env,
			stdio: ["pipe", "pipe", "ignore"],
		});
		let settled = false;
		let buffer = "";
		let received = 0;
		const settle = (finish: () => void): void => {
			if (settled) return;
			settled = true;
			params.signal.removeEventListener("abort", onAbort);
			child.kill("SIGTERM");
			const killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
			killTimer.unref();
			child.once("close", () => clearTimeout(killTimer));
			finish();
		};
		const fail = (error: unknown): void =>
			settle(() => reject(error instanceof Error ? error : new Error(String(error))));
		const onAbort = (): void => fail(new Error("the model listing was cancelled"));
		const send = (value: unknown): void => {
			child.stdin.write(`${JSON.stringify(value)}\n`);
		};

		child.on("error", fail);
		child.stdin.on("error", fail);
		child.on("close", (code) => fail(new Error(`${params.command.split("/").pop()} exited with code ${code} before listing its models`)));
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			if (settled) return;
			received += chunk.length;
			if (received > MAX_RESPONSE_CHARS) return fail(new Error("the model listing was too large"));
			buffer += chunk;
			let newline = buffer.indexOf("\n");
			while (newline >= 0 && !settled) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
				if (!line) continue;
				try {
					const message: unknown = JSON.parse(line);
					const value = isRecord(message) ? params.onMessage(message, send) : undefined;
					if (value !== undefined) settle(() => resolvePromise(value));
				} catch (error) {
					fail(error instanceof SyntaxError ? new Error("the model listing was not valid JSON") : error);
				}
			}
		});
		if (params.signal.aborted) return onAbort();
		params.signal.addEventListener("abort", onAbort, { once: true });
		send(params.first);
	});
}

// ---------------------------------------------------------------------------
// API sources
// ---------------------------------------------------------------------------

async function discoverAnthropicModels(context: SourceContext): Promise<DiscoveredModelEntry[]> {
	const { baseUrl, apiKey } = await apiAccess(context, "anthropic", "https://api.anthropic.com", process.env.ANTHROPIC_BASE_URL);
	const headers: Record<string, string> = apiKey.includes("sk-ant-oat")
		? { authorization: `Bearer ${apiKey}`, "anthropic-beta": "oauth-2025-04-20" }
		: { "x-api-key": apiKey };
	const data = await fetchModelList(`${baseUrl}/v1/models?limit=1000`, { ...headers, "anthropic-version": "2023-06-01" }, context.signal);
	return data.map((model) => {
		const image = isRecord(model.capabilities) && isRecord(model.capabilities.image_input)
			? model.capabilities.image_input.supported
			: undefined;
		return {
			id: String(model.id),
			name: text(model.display_name) ?? String(model.id),
			contextWindow: positive(model.max_input_tokens),
			maxTokens: positive(model.max_tokens),
			...(typeof image === "boolean" ? { image } : {}),
		};
	});
}

async function discoverOpenAIModels(context: SourceContext): Promise<DiscoveredModelEntry[]> {
	const { baseUrl, apiKey } = await apiAccess(context, "openai", "https://api.openai.com/v1", process.env.OPENAI_BASE_URL);
	const data = await fetchModelList(`${baseUrl}/models`, { authorization: `Bearer ${apiKey}` }, context.signal);
	// This endpoint mixes in embedding, speech, and image models without
	// labelling them, so keep the text-generation families by name.
	return data
		.map((model) => String(model.id))
		.filter((id) => /^(gpt-[4-9]|gpt-\d{2}|o\d|codex)/.test(id)
			&& !/(audio|realtime|image|tts|transcribe|search|embedding|moderation|instruct)/.test(id))
		.map((id) => ({ id, name: id, ...(/-\d{4}-\d{2}-\d{2}$/.test(id) ? { hidden: true } : {}) }));
}

async function discoverFireworksModels(context: SourceContext): Promise<DiscoveredModelEntry[]> {
	const { baseUrl, apiKey } = await apiAccess(context, "fireworks", "https://api.fireworks.ai/inference", process.env.FIREWORKS_BASE_URL);
	const data = await fetchModelList(`${baseUrl.replace(/\/v1$/, "")}/v1/models`, { authorization: `Bearer ${apiKey}` }, context.signal);
	return data
		.filter((model) => model.supports_chat !== false && model.supports_tools !== false)
		.map((model) => ({
			id: String(model.id),
			name: String(model.id).split("/").pop()!,
			contextWindow: positive(model.context_length),
			image: model.supports_image_input === true,
		}));
}

/**
 * Where to list models, and with which key. The key only ever goes where
 * inference already sends it: the bundled endpoint, or the operator's explicit
 * environment override. A provider customized in models.json is left alone.
 */
async function apiAccess(
	context: SourceContext,
	provider: string,
	bundledBaseUrl: string,
	override: string | undefined,
): Promise<{ baseUrl: string; apiKey: string }> {
	if (!override && isLocallyConfiguredProvider(context.workingDir, provider)) {
		throw new DiscoverySkipped("this provider is customized in models.json");
	}
	const apiKey = await context.registry?.getApiKeyForProvider?.(provider);
	if (!apiKey) throw new DiscoverySkipped("no API key is configured");
	return { baseUrl: trimSlashes(override || bundledBaseUrl), apiKey };
}

async function fetchModelList(
	url: string,
	headers: Record<string, string>,
	signal: AbortSignal,
): Promise<Array<Record<string, unknown>>> {
	// Refuse redirects so the credential cannot follow one to another host.
	const response = await fetch(url, { headers: { accept: "application/json", ...headers }, redirect: "error", signal });
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		throw new Error(`the model list request returned HTTP ${response.status}`);
	}
	const body: unknown = await response.json();
	if (!isRecord(body) || !Array.isArray(body.data)) throw new Error("the model list response was not recognized");
	return body.data.filter(isRecord).filter((model) => typeof model.id === "string");
}

// ---------------------------------------------------------------------------
// State and cache
// ---------------------------------------------------------------------------

function workspaceState(workingDir: string): WorkspaceState {
	const key = resolve(workingDir);
	let state = workspaces.get(key);
	if (!state) {
		state = { providers: loadCache(key), inFlight: new Map() };
		workspaces.set(key, state);
	}
	return state;
}

/** Forget in-memory state so the next read reloads the cache file. */
export function resetModelDiscovery(): void {
	workspaces.clear();
}

/**
 * The last known listing survives restarts so a selected model that is newer
 * than the bundled catalog still resolves before (or without) a refresh.
 */
function loadCache(workingDir: string): WorkspaceState["providers"] {
	const providers: WorkspaceState["providers"] = new Map();
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(workingDir, CACHE_FILE), "utf8"));
		if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.providers)) return providers;
		for (const [provider, value] of Object.entries(parsed.providers)) {
			if (!hasModelDiscoverySource(provider) || !isRecord(value) || !Array.isArray(value.entries)) continue;
			const entries = safeEntries(value.entries);
			if (entries.length === 0) continue;
			providers.set(provider, { entries, checkedAt: positive(value.checkedAt), confirmed: false });
		}
	} catch {
		// Missing or damaged: bundled models remain available.
	}
	return providers;
}

function saveCache(workingDir: string, state: WorkspaceState): void {
	const path = join(resolve(workingDir), CACHE_FILE);
	const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
	const providers = Object.fromEntries([...state.providers]
		.filter(([, value]) => value.entries)
		.map(([provider, value]) => [provider, { checkedAt: value.checkedAt, entries: value.entries }]));
	try {
		writeFileSync(temporary, `${JSON.stringify({ version: 1, providers })}\n`, { encoding: "utf8", mode: 0o600 });
		renameSync(temporary, path);
	} catch (error) {
		rmSync(temporary, { force: true });
		log.logWarning("Could not save discovered models", error instanceof Error ? error.message : String(error));
	}
}

function safeEntries(values: unknown[]): DiscoveredModelEntry[] {
	const entries = new Map<string, DiscoveredModelEntry>();
	for (const value of values.slice(0, MAX_ENTRIES)) {
		if (!isRecord(value) || typeof value.id !== "string" || !/^[A-Za-z0-9][\w./:@[\]-]{0,255}$/.test(value.id)) continue;
		const contextWindow = positive(value.contextWindow);
		const maxTokens = positive(value.maxTokens);
		entries.set(value.id, {
			id: value.id,
			name: text(value.name) ?? value.id,
			...(value.hidden === true ? { hidden: true } : {}),
			...(contextWindow ? { contextWindow } : {}),
			...(maxTokens ? { maxTokens } : {}),
			...(typeof value.image === "boolean" ? { image: value.image } : {}),
		});
	}
	return [...entries.values()];
}

/** A short printable string, or undefined. */
function text(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed && trimmed.length <= 256 && !/[\u0000-\u001f\u007f]/.test(trimmed) ? trimmed : undefined;
}

function positive(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
