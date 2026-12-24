import { randomUUID } from "node:crypto";
import {
	OPENAI_MODEL_ACCOUNTING,
	requireHostdOpenAiModel,
} from "./openai-models.mjs";
import {
	HOSTD_OPENAI_PROVIDER,
	resolveContextRuntimeModel,
} from "./runtime-model.mjs";
import { contextCapability } from "./security.mjs";

const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
const MAXIMUM_USAGE_PARSE_BYTES = 2 * 1024 * 1024;
const TOKENS_PER_MILLION = 1_000_000;
// Direct texts are answered one at a time, so a long wait would hold up everyone's.
const DIRECT_PHONE_SLOT_WAIT_SECONDS = 10;
const DIRECT_PHONE_THINKING_OVERRIDES = new Set(["low"]);
const ALLOWED_BODY_FIELDS = new Set([
	"model",
	"input",
	"stream",
	"store",
	"prompt_cache_key",
	"prompt_cache_retention",
	"prompt_cache_options",
	"max_output_tokens",
	"temperature",
	"service_tier",
	"tools",
	"tool_choice",
	"reasoning",
	"include",
	"text",
	"parallel_tool_calls",
]);

export class OpenAiError extends Error {
	constructor(status, code, message = code, { retryAfterSeconds } = {}) {
		super(message);
		this.name = "OpenAiError";
		this.status = status;
		this.code = code;
		this.retryAfterSeconds = retryAfterSeconds;
	}
}

function nonNegativeInteger(value) {
	return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function pricedTokens(tokens, rateMicrodollarsPerMillion) {
	return Math.ceil(tokens * rateMicrodollarsPerMillion / TOKENS_PER_MILLION);
}

export function worstCaseOpenAiReservationMicrodollars(modelId, maximumOutputTokens) {
	const model = requireHostdOpenAiModel(modelId);
	return pricedTokens(model.contextTokens, model.longContextRates.cacheWrite)
		+ pricedTokens(maximumOutputTokens, model.longContextRates.output);
}

export function openAiUsageMicrodollars(modelId, usage) {
	const model = requireHostdOpenAiModel(modelId);
	const inputTokens = nonNegativeInteger(usage.inputTokens);
	const cachedInputTokens = Math.min(inputTokens, nonNegativeInteger(usage.cachedInputTokens));
	const cacheWriteTokens = Math.min(
		inputTokens - cachedInputTokens,
		nonNegativeInteger(usage.cacheWriteTokens),
	);
	const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens - cacheWriteTokens);
	const outputTokens = nonNegativeInteger(usage.outputTokens);
	const rates = inputTokens > model.longContextThreshold
		? model.longContextRates
		: model.standardRates;
	return pricedTokens(uncachedInputTokens, rates.input)
		+ pricedTokens(cachedInputTokens, rates.cachedInput)
		+ pricedTokens(cacheWriteTokens, rates.cacheWrite)
		+ pricedTokens(outputTokens, rates.output);
}

function normalizedUsage(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const inputTokens = nonNegativeInteger(raw.input_tokens);
	const outputTokens = nonNegativeInteger(raw.output_tokens);
	const details = raw.input_tokens_details;
	const cachedInputTokens = Math.min(
		inputTokens,
		nonNegativeInteger(details?.cached_tokens),
	);
	const cacheWriteTokens = Math.min(
		inputTokens - cachedInputTokens,
		nonNegativeInteger(details?.cache_write_tokens ?? details?.cache_creation_tokens),
	);
	return {
		inputTokens,
		cachedInputTokens,
		cacheWriteTokens,
		outputTokens,
		totalTokens: Math.max(nonNegativeInteger(raw.total_tokens), inputTokens + outputTokens),
	};
}

class OpenAiUsageCollector {
	constructor() {
		this.decoder = new TextDecoder();
		this.buffer = "";
		this.usage = undefined;
		this.terminal = false;
		this.model = undefined;
		this.overflowed = false;
	}

	observe(chunk) {
		if (this.overflowed) return;
		this.buffer += this.decoder.decode(chunk, { stream: true });
		this.#consumeLines();
		if (this.buffer.length > MAXIMUM_USAGE_PARSE_BYTES) {
			this.buffer = "";
			this.overflowed = true;
		}
	}

	finish() {
		if (!this.overflowed) {
			this.buffer += this.decoder.decode();
			this.buffer += "\n";
			this.#consumeLines();
		}
		return {
			usage: this.usage,
			terminal: this.terminal,
			model: this.model,
		};
	}

	#consumeLines() {
		let newline;
		while ((newline = this.buffer.indexOf("\n")) !== -1) {
			const line = this.buffer.slice(0, newline).replace(/\r$/, "");
			this.buffer = this.buffer.slice(newline + 1);
			if (!line.startsWith("data:")) continue;
			const data = line.slice(5).trim();
			if (!data || data === "[DONE]") continue;
			try {
				const payload = JSON.parse(data);
				if (!["response.completed", "response.incomplete", "response.failed"].includes(payload?.type)) {
					continue;
				}
				this.terminal = true;
				this.model = typeof payload.response?.model === "string"
					? payload.response.model
					: undefined;
				this.usage = normalizedUsage(payload.response?.usage);
			} catch {
				// Only the terminal structured usage event is retained.
			}
		}
	}
}

function monthStart(timestamp) {
	const date = new Date(timestamp);
	return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)).toISOString();
}

function validateTools(tools) {
	if (tools === undefined) return;
	if (!Array.isArray(tools)) throw new OpenAiError(400, "openai_tools_invalid");
	for (const tool of tools) {
		if (!tool || typeof tool !== "object" || Array.isArray(tool)) {
			throw new OpenAiError(400, "openai_tools_invalid");
		}
		if (!["function", "custom"].includes(tool.type)) {
			throw new OpenAiError(403, "openai_hosted_tool_denied");
		}
	}
}

function validateToolChoice(toolChoice) {
	if (toolChoice === undefined) return;
	if (typeof toolChoice === "string") {
		if (["auto", "none", "required"].includes(toolChoice)) return;
		throw new OpenAiError(403, "openai_tool_choice_denied");
	}
	if (
		!toolChoice
		|| typeof toolChoice !== "object"
		|| Array.isArray(toolChoice)
		|| !["function", "custom"].includes(toolChoice.type)
	) {
		throw new OpenAiError(403, "openai_tool_choice_denied");
	}
}

function validateAndPinBody(body, model) {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new OpenAiError(400, "openai_body_invalid");
	}
	for (const key of Object.keys(body)) {
		if (!ALLOWED_BODY_FIELDS.has(key)) {
			throw new OpenAiError(400, "openai_field_denied");
		}
	}
	if (body.model !== model.id) {
		throw new OpenAiError(403, "openai_model_denied");
	}
	if (body.stream !== true) throw new OpenAiError(400, "openai_stream_required");
	if (body.store !== false) throw new OpenAiError(400, "openai_store_must_be_false");
	if (
		!body.reasoning
		|| typeof body.reasoning !== "object"
		|| Array.isArray(body.reasoning)
		|| body.reasoning.effort !== model.thinking
	) {
		throw new OpenAiError(403, "openai_thinking_denied");
	}
	if (body.service_tier !== undefined && body.service_tier !== "default") {
		throw new OpenAiError(403, "openai_service_tier_denied");
	}
	if (body.include !== undefined && (
		!Array.isArray(body.include)
		|| body.include.some((value) => value !== "reasoning.encrypted_content")
	)) {
		throw new OpenAiError(403, "openai_include_denied");
	}
	validateTools(body.tools);
	validateToolChoice(body.tool_choice);
	const requestedMaximum = body.max_output_tokens === undefined
		? model.maximumOutputTokens
		: body.max_output_tokens;
	if (
		!Number.isInteger(requestedMaximum)
		|| requestedMaximum < 16
		|| requestedMaximum > model.maximumOutputTokens
	) {
		throw new OpenAiError(400, "openai_output_bound_invalid");
	}
	return {
		...body,
		model: model.id,
		reasoning: { ...body.reasoning, effort: model.thinking },
		max_output_tokens: requestedMaximum,
		stream: true,
		store: false,
		service_tier: "default",
	};
}

export class HostOpenAi {
	constructor({ config, store, fetchImpl = globalThis.fetch, nowImpl = Date.now }) {
		this.config = config;
		this.store = store;
		this.fetch = fetchImpl;
		this.now = nowImpl;
		this.waiting = [];
	}

	/**
	 * Reserves a reply slot, waiting in arrival order when none is free. A request
	 * held back only by its own agent or customer limit does not block the others.
	 */
	#reserveSlot(reserve, signal, waitSeconds) {
		return new Promise((resolve, reject) => {
			const waiter = {
				attempt: (final) => {
					let reservation;
					try {
						reservation = reserve(final);
					} catch (error) {
						finish(reject, error);
						return;
					}
					if (final || reservation.allowed || !reservation.busy) finish(resolve, reservation);
				},
			};
			const abort = () => finish(reject, new OpenAiError(499, "openai_request_cancelled"));
			const finish = (settle, value) => {
				clearTimeout(deadline);
				clearInterval(recheck);
				signal?.removeEventListener("abort", abort);
				const index = this.waiting.indexOf(waiter);
				if (index >= 0) this.waiting.splice(index, 1);
				settle(value);
			};
			const deadline = setTimeout(
				() => waiter.attempt(true),
				waitSeconds * 1000,
			);
			// Expired leases free a slot without a completion to announce it.
			const recheck = setInterval(() => this.#admitWaiting(), 1000);
			if (signal?.aborted) {
				abort();
				return;
			}
			signal?.addEventListener("abort", abort, { once: true });
			this.waiting.push(waiter);
			this.#admitWaiting();
		});
	}

	#admitWaiting() {
		for (const waiter of [...this.waiting]) {
			if (this.waiting.includes(waiter)) waiter.attempt(false);
		}
	}

	#finishRequest(requestId, result) {
		this.store.finishOpenAiRequest(requestId, result);
		this.#admitWaiting();
	}

	async complete(target, contextId, body, signal) {
		const context = this.store.getContext(contextId);
		if (!context || context.targetId !== target.id) {
			throw new OpenAiError(403, "openai_context_denied");
		}
		const selected = resolveContextRuntimeModel(
			this.config,
			this.store,
			undefined,
			target,
			contextId,
		);
		const model = selected?.provider === HOSTD_OPENAI_PROVIDER
			? requireHostdOpenAiModel(selected.id)
			: undefined;
		if (!model || selected.thinking !== model.thinking) {
			throw new OpenAiError(403, "openai_context_denied");
		}
		return this.#completePinned(
			target,
			contextId,
			model,
			selected.maximumOutputTokens,
			body,
			signal,
		);
	}

	async completeDirectPhone(
		target,
		contextId,
		modelId,
		maximumOutputTokens,
		body,
		signal,
		{ thinkingOverride } = {},
	) {
		const route = this.store.getRouteForContext(contextId);
		if (
			!route
			|| route.source !== "phone"
			|| route.targetId !== target.id
			|| route.contextId !== contextId
		) {
			throw new OpenAiError(403, "openai_context_denied");
		}
		const configuredModel = requireHostdOpenAiModel(modelId, "direct phone OpenAI model");
		if (
			thinkingOverride !== undefined
			&& !DIRECT_PHONE_THINKING_OVERRIDES.has(thinkingOverride)
		) {
			throw new OpenAiError(403, "openai_thinking_denied");
		}
		const model = thinkingOverride === undefined
			? configuredModel
			: { ...configuredModel, thinking: thinkingOverride };
		return this.#completePinned(
			target,
			contextId,
			model,
			maximumOutputTokens,
			body,
			signal,
			directPhoneSlotWaitSeconds(this.config),
		);
	}

	async #completePinned(
		target,
		contextId,
		model,
		maximumOutputTokens,
		body,
		signal,
		slotWaitSeconds = this.config.openAi.slotWaitSeconds,
	) {
		const requestModel = {
			...model,
			maximumOutputTokens,
		};
		const input = validateAndPinBody(body, requestModel);
		if (typeof input.prompt_cache_key === "string" && input.prompt_cache_key) {
			input.prompt_cache_key = contextCapability(
				target.outboundToken,
				"openai-prompt-cache",
				`${contextId}\0${input.prompt_cache_key}`,
			);
		}
		const requestId = randomUUID();
		const reservedMicrodollars = worstCaseOpenAiReservationMicrodollars(
			model.id,
			requestModel.maximumOutputTokens,
		);
		const reservation = await this.#reserveSlot((final) => {
			const startedMilliseconds = this.now();
			return this.store.reserveOpenAiRequest({
				id: requestId,
				targetId: target.id,
				contextId,
				model: model.id,
				monthStartedAt: monthStart(startedMilliseconds),
				observedAt: new Date(startedMilliseconds).toISOString(),
				expiresAt: new Date(
					startedMilliseconds + this.config.openAi.requestTimeoutMs + 5000,
				).toISOString(),
				reservedMicrodollars,
				monthlySpendCapCents: this.config.openAi.monthlySpendCapCents,
				maximumConcurrentPerContext: this.config.openAi.maximumConcurrentPerContext,
				maximumConcurrentPerCustomer: this.config.openAi.maximumConcurrentPerCustomer,
				maximumConcurrentGlobal: this.config.openAi.maximumConcurrentGlobal,
				recordBusy: final,
			});
		}, signal, slotWaitSeconds);
		if (!reservation.allowed) {
			throw new OpenAiError(429, reservation.code, reservation.code, {
				retryAfterSeconds: reservation.retryAfterSeconds,
			});
		}

		const timeoutSignal = AbortSignal.timeout(this.config.openAi.requestTimeoutMs);
		const upstreamSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
		try {
			const upstream = await this.fetch(OPENAI_RESPONSES_URL, {
				method: "POST",
				headers: {
					authorization: `Bearer ${this.config.openAi.apiKey}`,
					"content-type": "application/json",
					"x-client-request-id": requestId,
				},
				body: JSON.stringify(input),
				signal: upstreamSignal,
			});
			return this.trackResponse(requestId, reservedMicrodollars, model, upstream);
		} catch (error) {
			this.#finishRequest(requestId, {
				status: "uncertain",
				chargedMicrodollars: reservedMicrodollars,
				completedAt: new Date(this.now()).toISOString(),
				error: upstreamSignal.aborted ? "request_aborted" : "upstream_result_uncertain",
			});
			throw new OpenAiError(
				409,
				"openai_result_uncertain",
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	trackResponse(requestId, reservedMicrodollars, model, upstream) {
		const contentType = upstream.headers.get("content-type") || "";
		const collector = new OpenAiUsageCollector();
		let settled = false;
		let cancelled = false;
		const settle = (error) => {
			if (settled) return;
			settled = true;
			const collected = collector.finish();
			const exactResponse = upstream.ok
				&& contentType.toLowerCase().includes("text/event-stream")
				&& collected.terminal
				&& collected.usage
				&& collected.model === model.id
				&& !cancelled;
			this.#finishRequest(requestId, {
				status: exactResponse ? "settled" : "uncertain",
				chargedMicrodollars: exactResponse
					? openAiUsageMicrodollars(model.id, collected.usage)
					: reservedMicrodollars,
				upstreamStatus: upstream.status,
				...(collected.usage ?? {}),
				completedAt: new Date(this.now()).toISOString(),
				error: exactResponse ? undefined : error || "usage_or_model_unverified",
			});
		};
		if (!upstream.body) {
			settle(`http_${upstream.status}_without_body`);
			return upstream;
		}
		const reader = upstream.body.getReader();
		const trackedBody = new ReadableStream({
			async pull(controller) {
				try {
					const { done, value } = await reader.read();
					if (done) {
						settle(upstream.ok ? undefined : `http_${upstream.status}`);
						controller.close();
						return;
					}
					collector.observe(value);
					controller.enqueue(value);
				} catch (error) {
					settle(cancelled ? "client_disconnected" : "stream_result_uncertain");
					controller.error(error);
				}
			},
			async cancel(reason) {
				cancelled = true;
				try {
					await reader.cancel(reason);
				} finally {
					settle("client_disconnected");
				}
			},
		});
		return new Response(trackedBody, {
			status: upstream.status,
			statusText: upstream.statusText,
			headers: upstream.headers,
		});
	}
}

export function directPhoneSlotWaitSeconds(config) {
	return Math.min(config.openAi.slotWaitSeconds ?? DIRECT_PHONE_SLOT_WAIT_SECONDS, DIRECT_PHONE_SLOT_WAIT_SECONDS);
}

export const OPENAI_COST_ACCOUNTING = OPENAI_MODEL_ACCOUNTING;
