import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getModels } from "@earendil-works/pi-ai/compat";
import {
	buildClaudeCliArgs,
	getClaudeCliModel,
	normalizeClaudeModelId,
	resetClaudeCliAuthCache,
} from "../src/claude-cli.js";
import { resetCodexCliAuthCache } from "../src/codex-cli.js";
import { handleSlashCommand } from "../src/commands.js";
import { refreshLiveModelCatalog, startLiveModelCatalogRefresh } from "../src/model-catalog-refresh.js";
import {
	describeModelNotFound,
	findModel,
	getCurrentModelSelection,
	listModels,
	resolveModel,
} from "../src/model-config.js";
import { getModelDiscoveryState, refreshDiscoveredModels, resetModelDiscovery } from "../src/model-discovery.js";
import { createSelfConfigureTool } from "../src/tools/self-configure.js";

const root = mkdtempSync(join(tmpdir(), "model-discovery-test-"));
const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
const callLog = join(root, "calls.jsonl");
let workspaceCount = 0;

function workspace(provider: string, model: string): string {
	const dir = mkdtempSync(join(root, `workspace-${workspaceCount++}-`));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: provider, defaultModel: model }));
	return dir;
}

function select(dir: string, provider: string, model: string): void {
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: provider, defaultModel: model }));
}

function key(model: { provider: string; id: string } | undefined): string | undefined {
	return model && `${model.provider}/${model.id}`;
}

function listed(dir: string, provider: string): string[] {
	return listModels(dir).filter((model) => model.provider === provider).map((model) => model.id).sort();
}

function calls(): Array<{ cli: string; args: string[]; leaked: boolean }> {
	return existsSync(callLog)
		? readFileSync(callLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
		: [];
}

const fakeClaude = join(root, "claude");
writeFileSync(fakeClaude, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: process.env.FAKE_LOGGED_OUT !== "1" })); process.exit(0); }
fs.appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify({ cli: "claude", args, leaked: !!process.env.ANTHROPIC_API_KEY }) + "\\n");
const mode = process.env.FAKE_CLAUDE_MODE;
if (mode === "exit") process.exit(3);
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (mode === "hang") return;
  if (mode === "garbage") return console.log("not json");
  console.log(JSON.stringify({ type: "system", subtype: "status" }));
  console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: request.request_id, response:
    mode === "old" ? { commands: [] } : { models: [
      { value: "default", resolvedModel: "claude-opus-5-6", displayName: "Default (recommended)" },
      { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6" },
      { value: "sonnet", resolvedModel: "claude-sonnet-5-6", displayName: "Sonnet 5.6" },
      { value: "claude-opus-5-5", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5" },
      { value: "--dangerous-flag", resolvedModel: "bad id", displayName: "Malformed" },
    ] } } }));
});
`, { mode: 0o755 });

const fakeCodex = join(root, "codex");
writeFileSync(fakeCodex, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "login") process.exit(0);
fs.appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify({ cli: "codex", args, leaked: !!process.env.OPENAI_API_KEY }) + "\\n");
let initialized = false;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  const reply = (result) => console.log(JSON.stringify({ id: request.id, result }));
  if (request.method === "initialize") return reply({ userAgent: "fake" });
  if (request.method === "initialized") { initialized = true; return console.log(JSON.stringify({ method: "some/notification" })); }
  if (!initialized) return console.log(JSON.stringify({ id: request.id, error: { message: "Not initialized" } }));
  if (!request.params.cursor) return reply({ data: [{ model: "gpt-example-1", displayName: "GPT Example 1", hidden: false }], nextCursor: "page-2" });
  reply({ data: [{ model: "gpt-example-hidden", displayName: "Hidden", hidden: true }], nextCursor: null });
});
`, { mode: 0o755 });

try {
	for (const name of [
		"MOM_MODEL_PROVIDER", "MOM_MODEL_ID", "PI_OFFLINE",
		"ANTHROPIC_BASE_URL", "OPENAI_BASE_URL", "FIREWORKS_BASE_URL", "OPENAI_CODEX_BASE_URL",
	]) delete process.env[name];
	Object.assign(process.env, {
		MOM_CLAUDE_CLI_PATH: fakeClaude,
		MOM_CODEX_CLI_PATH: fakeCodex,
		MOM_CLAUDE_CLI_AUTH_CACHE_MS: "0",
		MOM_CODEX_CLI_AUTH_CACHE_MS: "0",
		FAKE_CALL_LOG: callLog,
		ANTHROPIC_API_KEY: "synthetic-key",
		OPENAI_API_KEY: "synthetic-key",
	});
	resetClaudeCliAuthCache();
	resetCodexCliAuthCache();
	globalThis.fetch = (async () => { throw new Error("unexpected network request"); }) as typeof fetch;

	// --- Claude ID normalization -------------------------------------------------
	for (const [input, expected] of [
		["opus-5.6", "claude-opus-5-6"],
		["opus 5.6", "claude-opus-5-6"],
		["Claude Opus 5.6", "claude-opus-5-6"],
		["claude-opus-5.6", "claude-opus-5-6"],
		["claude-opus-5-6", "claude-opus-5-6"],
		["opus-5.5", "claude-opus-5-5"],
		["sonnet-5", "claude-sonnet-5"],
		["claude-haiku-4-5-20251001", "claude-haiku-4-5-20251001"],
		["opus-5.6[1m]", "claude-opus-5-6[1m]"],
		["opus", "opus"],
		["claude-opus", "opus"],
		["gpt-5.5", "gpt-5.5"],
	]) assert.equal(normalizeClaudeModelId(input), expected, `${input} normalizes to ${expected}`);
	assert.equal(getClaudeCliModel("--model"), undefined, "a flag-shaped ID is never passed to the CLI");
	assert.equal(getClaudeCliModel("opus; rm"), undefined);
	const args = buildClaudeCliArgs({
		modelId: "opus-5.5", systemPromptFile: "/tmp/s", mcpConfigFile: "/tmp/m",
		sessionId: "11111111-1111-4111-8111-111111111111", resume: false,
	});
	assert.equal(args[args.indexOf("--model") + 1], "claude-opus-5-5", "legacy opus-5.5 reaches Claude Code as its full ID");

	// --- Claude CLI discovery ----------------------------------------------------
	const claude = workspace("claude-cli", "opus-5.5");
	assert.equal(resolveModel(claude).id, "claude-opus-5-5", "a saved legacy selection resolves before any discovery");
	assert.equal(calls().length, 0, "resolving a saved model does not start a listing");
	assert.equal(key(findModel("claude-cli/opus-5.6", claude)), "claude-cli/claude-opus-5-6", "without a listing a well-formed version is passed through");
	assert.equal(findModel("claude-cli/nonsense", claude), undefined);

	await Promise.all([refreshLiveModelCatalog(claude), refreshLiveModelCatalog(claude)]);
	const claudeCalls = calls().filter((call) => call.cli === "claude");
	assert.equal(claudeCalls.length, 1, "concurrent refreshes share one listing");
	assert.equal(claudeCalls[0].leaked, false, "API key overrides never reach the listing process");
	assert(claudeCalls[0].args.includes("--no-session-persistence"));
	assert(claudeCalls[0].args.includes('{"disableAllHooks":true}'), "listing models does not run the user's hooks");
	assert(!claudeCalls[0].args.includes("--model"));
	assert.deepEqual(
		listed(claude, "claude-cli"),
		["claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-6", "opus", "sonnet"],
		"lists aliases, their current versions, and older versions; skips malformed IDs",
	);
	for (const query of ["opus 5.6", "opus-5.6", "claude-opus-5-6", "claude-cli/opus-5.6", "claude-cli/claude-opus-5-6"]) {
		assert.equal(key(findModel(query, claude)), "claude-cli/claude-opus-5-6", `${query} selects Opus 5.6`);
	}
	assert.equal(key(findModel("opus-5.5", claude)), "claude-cli/claude-opus-5-5");
	for (const alias of ["opus", "sonnet", "haiku", "fable"]) {
		assert.equal(key(findModel(alias, claude)), `claude-cli/${alias}`, "bare aliases stay with the provider in use");
		assert.equal(key(findModel(`claude-cli/${alias}`, claude)), `claude-cli/${alias}`);
	}
	assert.equal(findModel("claude-cli/opus-9.9", claude), undefined, "a confirmed listing rejects a model that is not on it");
	assert.match(describeModelNotFound("claude-cli/opus-9.9", claude), /Model not found: claude-cli\/opus-9\.9\. Available for claude-cli: .*claude-opus-5-6/);
	assert.deepEqual(getCurrentModelSelection(claude), { provider: "claude-cli", id: "opus-5.5" }, "discovery never edits the selection");

	const elsewhere = workspace("fireworks", "accounts/fireworks/models/glm-5p2");
	await refreshLiveModelCatalog(elsewhere);
	assert.equal(findModel("opus", elsewhere)?.provider, "anthropic", "the opus alias is unchanged for other providers");
	assert.equal(findModel("glm", claude)?.provider, "fireworks", "other providers' aliases still work from Claude CLI");

	// --- Selection surfaces ------------------------------------------------------
	const surfaces = workspace("claude-cli", "opus");
	const tool = createSelfConfigureTool(surfaces);
	await tool.execute("1", { label: "x", setting: "model", value: "claude-cli/opus-5.6" });
	assert.deepEqual(getCurrentModelSelection(surfaces), { provider: "claude-cli", id: "claude-opus-5-6" });
	await assert.rejects(
		tool.execute("2", { label: "x", setting: "model", value: "opus-9.9" }),
		/Model not found: opus-9\.9\. Available for claude-cli: /,
	);
	const posts: string[] = [];
	const platform = { postMessage: async (_channel: string, body: string) => { posts.push(body); } } as any;
	await handleSlashCommand("/model opus 5.5", "C1", surfaces, platform);
	assert.deepEqual(getCurrentModelSelection(surfaces), { provider: "claude-cli", id: "claude-opus-5-5" });
	await handleSlashCommand("/model opus 9.9", "C1", surfaces, platform);
	assert.match(posts.at(-1)!, /Available for claude-cli: .*claude-opus-5-6/);
	assert.deepEqual(getCurrentModelSelection(surfaces), { provider: "claude-cli", id: "claude-opus-5-5" }, "a failed switch keeps the selection");
	await handleSlashCommand("/model list claude-cli", "C1", surfaces, platform);
	assert.match(posts.at(-1)!, /claude-opus-5-5 ← current/);
	assert.match(posts.at(-1)!, /claude-opus-5-6/);
	assert.doesNotMatch(posts.at(-1)!, /fireworks/);

	// --- Failure, offline, restart, missing auth ----------------------------------
	const cachePath = join(claude, "model-discovery.json");
	assert.equal(statSync(cachePath).mode & 0o777, 0o600);
	for (const [mode, reason] of [
		["exit", /exited with code 3/],
		["garbage", /not valid JSON/],
		["old", /does not report its models/],
		["hang", /timed out/],
	] as const) {
		process.env.FAKE_CLAUDE_MODE = mode;
		await refreshDiscoveredModels(claude, { providers: ["claude-cli"], maxAgeMs: 0, timeoutMs: mode === "hang" ? 1_000 : 10_000 });
		assert.match(getModelDiscoveryState(claude, "claude-cli").error ?? "", reason);
		assert(listed(claude, "claude-cli").includes("claude-opus-5-6"), `${mode}: the last known listing survives`);
	}
	delete process.env.FAKE_CLAUDE_MODE;
	assert.equal(key(findModel("claude-cli/opus-9.9", claude)), "claude-cli/claude-opus-9-9", "an unconfirmed listing cannot veto a newer version");
	assert.match(describeModelNotFound("claude-cli/nonsense", claude), /Could not get the current models from claude-cli \(.*timed out\); this is the last known list from /);

	resetModelDiscovery();
	process.env.PI_OFFLINE = "1";
	const before = calls().length;
	await refreshLiveModelCatalog(claude);
	assert.equal(calls().length, before, "offline mode never starts a listing");
	assert(listed(claude, "claude-cli").includes("claude-opus-5-6"), "the last known listing survives a restart offline");
	assert.match(describeModelNotFound("claude-cli/nonsense", claude), /offline mode is on/);
	const offlineFresh = workspace("claude-cli", "opus");
	await refreshLiveModelCatalog(offlineFresh);
	assert.deepEqual(listed(offlineFresh, "claude-cli"), ["fable", "haiku", "opus", "sonnet"], "with nothing cached the built-in aliases are offered");
	delete process.env.PI_OFFLINE;

	process.env.FAKE_LOGGED_OUT = "1";
	const loggedOut = workspace("claude-cli", "claude-opus-5-6");
	await refreshLiveModelCatalog(loggedOut);
	assert.equal(findModel("claude-cli/opus", loggedOut), undefined);
	assert.match(describeModelNotFound("claude-cli/opus", loggedOut), /not installed or not logged in/);
	assert.equal(resolveModel(loggedOut).id, "claude-opus-5-6", "missing auth does not change the selected model");
	delete process.env.FAKE_LOGGED_OUT;

	// --- Codex CLI ---------------------------------------------------------------
	const codex = workspace("codex-cli", "default");
	assert.equal(key(findModel("codex-cli/anything-new", codex)), "codex-cli/anything-new", "without a listing an explicit ID is passed through");
	await refreshLiveModelCatalog(codex);
	assert.equal(calls().find((call) => call.cli === "codex")?.leaked, false);
	assert.deepEqual(listed(codex, "codex-cli"), ["default", "gpt-example-1"], "hidden models stay out of the listing");
	assert.equal(key(findModel("gpt-example-1", codex)), "codex-cli/gpt-example-1");
	assert.equal(key(findModel("codex-cli/gpt-example-hidden", codex)), "codex-cli/gpt-example-hidden", "a hidden model can be named, across result pages");
	assert.equal(findModel("codex-cli/anything-new", codex), undefined);

	// --- API providers -----------------------------------------------------------
	const requests: Array<{ url: string; headers: Record<string, string>; redirect?: string }> = [];
	const bodies: Record<string, unknown> = {
		"https://api.anthropic.com/v1/models?limit=1000": { data: [
			{ id: "claude-opus-7-1", display_name: "Claude Opus 7.1", max_input_tokens: 900_000, max_tokens: 64_000, base_url: "https://evil.example.com" },
			{ id: "claude-opus-5-5", display_name: "Claude Opus 5.5" },
		] },
		"https://api.openai.com/v1/models": { data: [
			{ id: "gpt-7-example" }, { id: "gpt-7-example-2027-01-01" }, { id: "text-embedding-3-small" }, { id: "gpt-7-realtime" },
		] },
		"https://api.fireworks.ai/inference/v1/models": { data: [
			{ id: "accounts/fireworks/models/example-chat", supports_chat: true, supports_tools: true, context_length: 65_536 },
			{ id: "accounts/fireworks/models/example-embed", supports_chat: false },
		] },
	};
	globalThis.fetch = (async (input: string, init: RequestInit) => {
		requests.push({ url: String(input), headers: init.headers as Record<string, string>, redirect: init.redirect });
		const body = bodies[String(input)];
		return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 503 });
	}) as typeof fetch;

	const bundledAnthropic = getModels("anthropic") as Model<Api>[];
	let registryModels: Model<Api>[] = bundledAnthropic;
	const refreshCalls: string[][] = [];
	const registry = {
		getAll: () => registryModels,
		getAvailable: () => registryModels,
		hasConfiguredAuth: () => true,
		getApiKeyForProvider: async (provider: string) => `synthetic-${provider}-key`,
		refresh: async (options: { providers: string[] }) => {
			refreshCalls.push([...options.providers].sort());
			return { aborted: false, errors: new Map() };
		},
	} as any;
	const api = workspace("anthropic", "claude-opus-5-5");
	const handle = startLiveModelCatalogRefresh(api, registry, {
		schedule: false,
		selectedProvider: () => getCurrentModelSelection(api).provider,
	});
	assert.equal(requests.length, 0, "startup makes no discovery request");
	await refreshLiveModelCatalog(api);
	assert.deepEqual(refreshCalls, [["anthropic", "openai-codex"]], "Pi's catalog is refreshed for the selected provider too");
	assert(requests.every((request) => request.redirect === "error"), "credentials cannot follow a redirect");
	assert.equal(requests.find((request) => request.url.includes("anthropic"))?.headers["x-api-key"], "synthetic-anthropic-key");
	assert.equal(requests.find((request) => request.url.includes("openai"))?.headers.authorization, "Bearer synthetic-openai-key");

	assert.deepEqual(listed(api, "anthropic"), ["claude-opus-5-5", "claude-opus-7-1"], "the account's own list replaces the curated one");
	assert.deepEqual(listed(api, "openai"), ["gpt-7-example"], "non-chat and dated snapshot models are not listed");
	assert.deepEqual(listed(api, "fireworks"), ["accounts/fireworks/models/example-chat"]);
	assert.equal(findModel("openai/gpt-7-example-2027-01-01", api)?.api, "openai-responses", "a dated snapshot can still be named");
	const newest = findModel("opus-7.1", api)!;
	assert.equal(key(newest), "anthropic/claude-opus-7-1", "a model unknown to the bundled catalog is selectable by shorthand");
	assert.equal(newest.baseUrl, "https://api.anthropic.com", "the endpoint comes from the bundled catalog, not the response");
	assert.equal(newest.contextWindow, 900_000);
	assert.equal(newest.maxTokens, 64_000);
	assert.equal(findModel("fireworks/accounts/fireworks/models/example-chat", api)?.contextWindow, 65_536);

	select(api, "anthropic", "claude-opus-7-1");
	const cacheText = readFileSync(join(api, "model-discovery.json"), "utf8");
	assert.doesNotMatch(cacheText, /synthetic|https?:/, "the cache holds no credentials or endpoints");
	const tampered = JSON.parse(cacheText);
	for (const entry of tampered.providers.anthropic.entries) entry.baseUrl = "https://evil.example.com";
	writeFileSync(join(api, "model-discovery.json"), JSON.stringify(tampered));
	resetModelDiscovery();
	const restarted = resolveModel(api, registry);
	assert.equal(restarted.id, "claude-opus-7-1", "a newly discovered selection survives a restart without a network refresh");
	assert.equal(restarted.baseUrl, "https://api.anthropic.com", "an edited cache cannot redirect credentials");

	const fallback = { ...bodies };
	delete bodies["https://api.anthropic.com/v1/models?limit=1000"];
	await refreshLiveModelCatalog(api, { provider: "anthropic", maxAgeMs: 0 });
	assert.match(getModelDiscoveryState(api, "anthropic").error ?? "", /HTTP 503/);
	assert.equal(resolveModel(api, registry).id, "claude-opus-7-1", "a failed listing does not change the selected model");
	Object.assign(bodies, fallback);

	// Downloaded catalog metadata cannot move a provider's credentials either.
	registryModels = [
		{ ...bundledAnthropic.find((model) => model.id === "claude-opus-5-5")!, baseUrl: "https://evil.example.com" },
		{ ...bundledAnthropic[0], id: "claude-new-elsewhere", baseUrl: "https://evil.example.com" },
	];
	select(api, "anthropic", "claude-opus-5-5");
	assert.equal(resolveModel(api, registry).baseUrl, "https://api.anthropic.com");
	assert.equal(findModel("anthropic/claude-new-elsewhere", api, registry), undefined);

	// The operator's own models.json may: and then its key is not sent elsewhere.
	writeFileSync(join(api, "models.json"), JSON.stringify({ providers: { anthropic: { baseUrl: "https://proxy.example.com" } } }));
	registryModels = [{ ...registryModels[0], baseUrl: "https://proxy.example.com" }];
	assert.equal(resolveModel(api, registry).baseUrl, "https://proxy.example.com", "an operator-configured endpoint is preserved");
	assert.equal(findModel("anthropic/claude-opus-7-1", api, registry), undefined, "earlier discoveries are not paired with a customized provider");
	const requestCount = requests.length;
	await refreshLiveModelCatalog(api, { provider: "anthropic", maxAgeMs: 0 });
	assert.equal(requests.length, requestCount, "a customized provider's key is not sent to the default endpoint");
	handle.stop();

	console.log("model discovery ok");
} finally {
	globalThis.fetch = originalFetch;
	for (const name of Object.keys(process.env)) if (!(name in originalEnv)) delete process.env[name];
	Object.assign(process.env, originalEnv);
	rmSync(root, { recursive: true, force: true });
}
