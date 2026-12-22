import type { Api, Model, ModelsRefreshOptions, ModelsRefreshResult } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { resolve } from "node:path";
import * as log from "./log.js";
import {
	bundledModels,
	type DiscoveryRegistry,
	hasModelDiscoverySource,
	isBundledEndpoint,
	MODEL_DISCOVERY_MAX_AGE_MS,
	refreshDiscoveredModels,
} from "./model-discovery.js";

const LIVE_PROVIDER = "openai-codex";
const TRUSTED_CODEX_API = "openai-codex-responses";
const TRUSTED_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
export const LIVE_MODEL_CATALOG_INITIAL_DELAY_MS = 5 * 60_000;
export const LIVE_MODEL_CATALOG_REFRESH_INTERVAL_MS = 60 * 60_000;
export const LIVE_MODEL_CATALOG_REFRESH_TIMEOUT_MS = 10_000;

interface CatalogRegistry {
	refresh(options?: ModelsRefreshOptions): Promise<ModelsRefreshResult>;
	getAvailable(): Model<Api>[];
	hasConfiguredAuth(model: Model<Api>): boolean;
}

export interface LiveModelCatalogRefreshOptions {
	offline?: boolean;
	schedule?: boolean;
	initialDelayMs?: number;
	intervalMs?: number;
	timeoutMs?: number;
	warn?: (message: string) => void;
	/** The provider the resident currently uses; its catalog is kept fresh too. */
	selectedProvider?: () => string;
}

export interface ModelListRefreshOptions {
	/** Refresh only this provider. */
	provider?: string;
	/** The model being looked up; `provider/id` narrows the refresh to that provider. */
	query?: unknown;
	/** Reuse a provider's own listing when it is at most this old. */
	maxAgeMs?: number;
}

export interface LiveModelCatalogRefreshHandle {
	/** `provider` additionally refreshes that provider's Pi catalog. */
	refreshNow(provider?: string): Promise<boolean>;
	stop(): void;
}

const cachedAvailableModels = new Map<string, Model<Api>[]>();
const activeRefreshers = new Map<string, LiveModelCatalogRefreshHandle>();
const activeRegistries = new Map<string, DiscoveryRegistry>();

/** Public model metadata restored or refreshed by Pi, scoped to one workspace. */
export function getLiveModelCatalogSnapshot(workingDir: string): Model<Api>[] {
	return [...(cachedAvailableModels.get(cacheKey(workingDir)) || [])];
}

/**
 * Bring model metadata up to date before listing or selecting: Pi's catalog
 * through the workspace's registered refresher, and each provider's own list.
 * Bounded, never throws, and never changes model selection. The result reports
 * whether Pi's catalog was refreshed.
 */
export async function refreshLiveModelCatalog(
	workingDir: string,
	options: ModelListRefreshOptions = {},
): Promise<boolean> {
	const key = cacheKey(workingDir);
	const prefix = typeof options.query === "string" && options.query.includes("/") ? options.query.split("/")[0] : undefined;
	const provider = (options.provider ?? prefix)?.trim().toLowerCase();
	const known = provider && (hasModelDiscoverySource(provider) || bundledModels(provider).length > 0) ? provider : undefined;
	const [refreshed] = await Promise.all([
		activeRefreshers.get(key)?.refreshNow(known) ?? false,
		refreshDiscoveredModels(workingDir, {
			registry: activeRegistries.get(key),
			maxAgeMs: options.maxAgeMs ?? MODEL_DISCOVERY_MAX_AGE_MS,
			...(known ? { providers: [known] } : {}),
		}),
	]);
	return refreshed;
}

/**
 * Keep Pi's cached OpenAI Codex catalog, and that of the selected provider,
 * fresh for a long-running resident.
 * Startup consumes only the already-restored local snapshot. Network refreshes
 * are bounded, coalesced, provider-scoped, disabled by PI_OFFLINE, and never
 * mutate settings or the resident's selected model.
 */
export function startLiveModelCatalogRefresh(
	workingDir: string,
	modelRegistry: ModelRegistry | CatalogRegistry,
	options: LiveModelCatalogRefreshOptions = {},
): LiveModelCatalogRefreshHandle {
	const key = cacheKey(workingDir);
	const existing = activeRefreshers.get(key);
	if (existing) return existing;

	const registry = modelRegistry as CatalogRegistry;
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let activeAbort: AbortController | undefined;
	let inFlight: Promise<boolean> | undefined;
	// Providers whose Pi catalog has been wanted so far. Codex always is.
	const wanted = new Set<string>([LIVE_PROVIDER]);
	const want = (provider: string | undefined): void => {
		if (provider && bundledModels(provider).length > 0) wanted.add(provider);
	};
	const offline = options.offline ?? process.env.PI_OFFLINE !== undefined;
	const scheduleEnabled = options.schedule !== false;
	const timeoutMs = boundedPositive(options.timeoutMs, LIVE_MODEL_CATALOG_REFRESH_TIMEOUT_MS);
	const intervalMs = boundedPositive(options.intervalMs, LIVE_MODEL_CATALOG_REFRESH_INTERVAL_MS);
	const initialDelayMs = boundedNonnegative(
		options.initialDelayMs,
		LIVE_MODEL_CATALOG_INITIAL_DELAY_MS + Math.floor(Math.random() * 60_000),
	);
	const warn = options.warn ?? ((message: string) => log.logWarning(message));

	const publishAvailableSnapshot = (): boolean => {
		let available: Model<Api>[];
		try {
			available = registry.getAvailable();
		} catch {
			return false;
		}
		const safe = available
			.filter((model) => wanted.has(model.provider) && registry.hasConfiguredAuth(model))
			.flatMap((model) => safeCatalogModel(model));
		cachedAvailableModels.set(key, safe);
		return true;
	};

	const scheduleNext = (delayMs: number): void => {
		if (stopped || offline || !scheduleEnabled) return;
		timer = setTimeout(async () => {
			timer = undefined;
			const selected = options.selectedProvider?.();
			await Promise.all([
				handle.refreshNow(),
				selected ? refreshDiscoveredModels(workingDir, { registry: registry as DiscoveryRegistry, providers: [selected] }) : undefined,
			]);
			scheduleNext(intervalMs);
		}, delayMs);
		timer.unref?.();
	};

	const handle: LiveModelCatalogRefreshHandle = {
		refreshNow: async (provider) => {
			if (stopped || offline) return false;
			const before = wanted.size;
			want(options.selectedProvider?.());
			want(provider);
			if (inFlight) {
				if (wanted.size === before) return inFlight;
				// The running request does not cover the newly wanted provider.
				await inFlight;
				return handle.refreshNow(provider);
			}
			const controller = new AbortController();
			activeAbort = controller;
			const timeout = setTimeout(() => controller.abort(), timeoutMs);
			timeout.unref?.();
			const task = (async (): Promise<boolean> => {
				try {
					const result = await registry.refresh({
						allowNetwork: true,
						providers: [...wanted],
						signal: controller.signal,
					});
					if (stopped || controller.signal.aborted || result.aborted) return false;
					const published = publishAvailableSnapshot();
					if (result.errors.size > 0) {
						warn(`Live model catalog refresh completed with ${result.errors.size} provider error(s)`);
					}
					return published;
				} catch {
					if (!stopped && !controller.signal.aborted) warn("Live model catalog refresh failed; keeping the last cached snapshot");
					return false;
				} finally {
					clearTimeout(timeout);
					if (activeAbort === controller) activeAbort = undefined;
				}
			})();
			inFlight = task;
			try {
				return await task;
			} finally {
				if (inFlight === task) inFlight = undefined;
			}
		},
		stop: () => {
			if (stopped) return;
			stopped = true;
			if (timer) clearTimeout(timer);
			timer = undefined;
			activeAbort?.abort();
			activeAbort = undefined;
			if (activeRefreshers.get(key) === handle) {
				activeRefreshers.delete(key);
				activeRegistries.delete(key);
			}
		},
	};

	// ModelRuntime.create() has already restored the persisted catalog without
	// network access. Publish that authenticated snapshot immediately.
	want(options.selectedProvider?.());
	publishAvailableSnapshot();
	activeRefreshers.set(key, handle);
	activeRegistries.set(key, registry as DiscoveryRegistry);
	scheduleNext(initialDelayMs);
	return handle;
}

function safeCatalogModel(model: Model<Api>): Model<Api>[] {
	const isCodex = model.provider === LIVE_PROVIDER;
	if (isCodex ? model.api !== TRUSTED_CODEX_API : !isBundledEndpoint(model)) return [];
	if (!safeCatalogText(model.id, 256) || !safeCatalogText(model.name, 256)) return [];
	const baseUrl = isCodex ? trustedCodexBaseUrl(model.baseUrl) : model.baseUrl;
	if (baseUrl === undefined) return [];
	if (!Array.isArray(model.input) || !model.input.every((value) => value === "text" || value === "image")) return [];
	if (!finiteNonnegative(model.contextWindow) || !finiteNonnegative(model.maxTokens)) return [];
	if (!safeCost(model.cost)) return [];
	const clone: Model<Api> = {
		id: model.id,
		name: model.name,
		api: model.api,
		provider: model.provider,
		baseUrl,
		reasoning: model.reasoning === true,
		input: [...model.input],
		cost: {
			input: model.cost.input,
			output: model.cost.output,
			cacheRead: model.cost.cacheRead,
			cacheWrite: model.cost.cacheWrite,
			...(model.cost.tiers ? { tiers: model.cost.tiers.map((tier) => ({
				inputTokensAbove: tier.inputTokensAbove,
				input: tier.input,
				output: tier.output,
				cacheRead: tier.cacheRead,
				cacheWrite: tier.cacheWrite,
			})) } : {}),
		},
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
	};
	return [clone];
}

function safeCatalogText(value: unknown, maxLength: number): value is string {
	return typeof value === "string"
		&& value.length > 0
		&& value.length <= maxLength
		&& !/[\u0000-\u001f\u007f]/.test(value);
}

function trustedCodexBaseUrl(value: unknown): string | undefined {
	if (!safeCatalogText(value, 2_048)) return undefined;
	try {
		const url = new URL(value);
		const normalizedPath = url.pathname.replace(/\/+$/, "") || "/";
		if (url.origin !== "https://chatgpt.com"
			|| normalizedPath !== "/backend-api"
			|| url.username
			|| url.password
			|| url.search
			|| url.hash) return undefined;
		return TRUSTED_CODEX_BASE_URL;
	} catch {
		return undefined;
	}
}

function safeCost(cost: Model<Api>["cost"]): boolean {
	if (!cost || ![cost.input, cost.output, cost.cacheRead, cost.cacheWrite].every(finiteNonnegative)) return false;
	return !cost.tiers || cost.tiers.every((tier) =>
		[tier.input, tier.output, tier.cacheRead, tier.cacheWrite, tier.inputTokensAbove].every(finiteNonnegative));
}

function finiteNonnegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function cacheKey(workingDir: string): string {
	return resolve(workingDir);
}

function boundedPositive(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.floor(value)
		: fallback;
}

function boundedNonnegative(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.floor(value)
		: fallback;
}
