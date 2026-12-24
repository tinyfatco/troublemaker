import { createPrivateKey } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
	getHostdOpenAiModel,
	HOSTD_OPENAI_DEFAULT_MODEL,
	requireHostdOpenAiModel,
} from "./openai-models.mjs";

function object(value, label) {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${label} must be an object`);
	}
	return value;
}

function text(value, label) {
	if (typeof value !== "string" || !value.trim()) {
		throw new Error(`${label} must be a non-empty string`);
	}
	return value.trim();
}

function integer(value, fallback, label, minimum, maximum) {
	const candidate = value === undefined ? fallback : value;
	if (!Number.isInteger(candidate) || candidate < minimum || candidate > maximum) {
		throw new Error(`${label} must be an integer from ${minimum} to ${maximum}`);
	}
	return candidate;
}

function decimal(value, fallback, label, minimum, maximum) {
	const candidate = value === undefined ? fallback : value;
	if (typeof candidate !== "number" || !Number.isFinite(candidate)
		|| candidate < minimum || candidate > maximum) {
		throw new Error(`${label} must be a number from ${minimum} to ${maximum}`);
	}
	return candidate;
}

function boolean(value, fallback, label) {
	const candidate = value === undefined ? fallback : value;
	if (typeof candidate !== "boolean") throw new Error(`${label} must be a boolean`);
	return candidate;
}

function scheduledWakesConfig(raw) {
	const scheduled = raw === undefined ? {} : object(raw, "scheduledWakes");
	const mode = scheduled.mode === undefined ? "off" : text(scheduled.mode, "scheduledWakes.mode").toLowerCase();
	if (!["off", "shadow", "host"].includes(mode)) {
		throw new Error("scheduledWakes.mode must be off, shadow, or host");
	}
	const rawContextIds = scheduled.contextIds ?? [];
	if (!Array.isArray(rawContextIds)) throw new Error("scheduledWakes.contextIds must be an array");
	const contextIds = rawContextIds.map((value, index) => {
		const contextId = text(value, `scheduledWakes.contextIds[${index}]`);
		if (contextId.length > 256 || /[\u0000-\u001f\u007f]/u.test(contextId)) {
			throw new Error(`scheduledWakes.contextIds[${index}] is invalid`);
		}
		return contextId;
	});
	if (new Set(contextIds).size !== contextIds.length) {
		throw new Error("scheduledWakes.contextIds cannot repeat a context");
	}
	if (contextIds.length > 64) throw new Error("scheduledWakes.contextIds cannot exceed 64 contexts");
	const webAppAccounts = boolean(scheduled.webAppAccounts, false, "scheduledWakes.webAppAccounts");
	if (mode === "host" && contextIds.length === 0 && !webAppAccounts) {
		throw new Error("scheduledWakes.host mode requires at least one exact contextId");
	}
	const maximumSchedulesPerContext = integer(
		scheduled.maximumSchedulesPerContext,
		64,
		"scheduledWakes.maximumSchedulesPerContext",
		1,
		256,
	);
	const maximumScanFilesPerTick = integer(
		scheduled.maximumScanFilesPerTick,
		64,
		"scheduledWakes.maximumScanFilesPerTick",
		1,
		maximumSchedulesPerContext,
	);
	const maximumFileBytes = integer(
		scheduled.maximumFileBytes,
		64 * 1024,
		"scheduledWakes.maximumFileBytes",
		1024,
		1024 * 1024,
	);
	const maximumPromptBytes = integer(
		scheduled.maximumPromptBytes,
		32 * 1024,
		"scheduledWakes.maximumPromptBytes",
		1,
		maximumFileBytes,
	);
	return {
		mode,
		contextIds,
		webAppAccounts,
		maximumContextsPerTick: integer(
			scheduled.maximumContextsPerTick,
			64,
			"scheduledWakes.maximumContextsPerTick",
			1,
			256,
		),
		maximumSchedulesPerContext,
		maximumScanFilesPerTick,
		maximumFileBytes,
		maximumPromptBytes,
		minimumPeriodicSeconds: integer(
			scheduled.minimumPeriodicSeconds,
			300,
			"scheduledWakes.minimumPeriodicSeconds",
			300,
			86_400,
		),
		maximumHorizonDays: integer(
			scheduled.maximumHorizonDays,
			366,
			"scheduledWakes.maximumHorizonDays",
			1,
			366,
		),
		graceSeconds: integer(scheduled.graceSeconds, 600, "scheduledWakes.graceSeconds", 0, 86_400),
		maximumDuePerTick: integer(
			scheduled.maximumDuePerTick,
			4,
			"scheduledWakes.maximumDuePerTick",
			1,
			64,
		),
		maximumCatchUpSlots: integer(
			scheduled.maximumCatchUpSlots,
			64,
			"scheduledWakes.maximumCatchUpSlots",
			1,
			1024,
		),
		maximumOccurrencesPerHour: integer(
			scheduled.maximumOccurrencesPerHour,
			12,
			"scheduledWakes.maximumOccurrencesPerHour",
			1,
			120,
		),
	};
}

function envSecret(name, label, environment) {
	const key = text(name, label);
	const value = environment[key];
	if (typeof value !== "string" || !value.trim()) {
		throw new Error(`${label} references unavailable environment variable ${key}`);
	}
	return value.trim();
}

function normalizeAddress(value, label) {
	const address = text(value, label).toLowerCase();
	if (!/^[^@\s]+@[^@\s]+$/.test(address)) throw new Error(`${label} is not an email address`);
	return address;
}

function normalizePhoneAddress(value, label) {
	const address = text(value, label).replaceAll(/[().\s-]/g, "");
	if (!/^\+[1-9]\d{7,14}$/.test(address)) {
		throw new Error(`${label} must be an E.164 phone number`);
	}
	return address;
}

function host(value, fallback, label) {
	const candidate = value === undefined ? fallback : text(value, label);
	if (!/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])$/i.test(candidate)) {
		throw new Error(`${label} must be a hostname or IP address`);
	}
	return candidate;
}

function loopbackHost(value, fallback, label) {
	const candidate = host(value, fallback, label);
	if (!["127.0.0.1", "localhost"].includes(candidate.toLowerCase())) {
		throw new Error(`${label} must remain loopback-only`);
	}
	return candidate;
}

function httpUrl(value, label) {
	const candidate = text(value, label);
	let parsed;
	try {
		parsed = new URL(candidate);
	} catch {
		throw new Error(`${label} must be an http or https URL`);
	}
	if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
		throw new Error(`${label} must be an http or https URL without embedded credentials`);
	}
	return parsed.toString().replace(/\/$/, "");
}

function workersAiConfig(raw, environment) {
	if (raw === undefined) return undefined;
	const workersAi = object(raw, "workersAi");
	const accountId = text(workersAi.accountId, "workersAi.accountId").toLowerCase();
	if (!/^[0-9a-f]{32}$/.test(accountId)) {
		throw new Error("workersAi.accountId must be a 32-character Cloudflare account ID");
	}
	const rawAllowedModels = workersAi.allowedModels;
	if (!Array.isArray(rawAllowedModels) || rawAllowedModels.length === 0) {
		throw new Error("workersAi.allowedModels must contain at least one Workers AI model");
	}
	const allowedModels = rawAllowedModels.map((value, index) => {
		const model = text(value, `workersAi.allowedModels[${index}]`);
		if (!/^@cf\/[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(model)) {
			throw new Error(`workersAi.allowedModels[${index}] must be a fully qualified @cf model ID`);
		}
		return model;
	});
	if (new Set(allowedModels).size !== allowedModels.length) {
		throw new Error("workersAi.allowedModels cannot repeat a model");
	}
	const gatewayId = workersAi.gatewayId === undefined
		? undefined
		: text(workersAi.gatewayId, "workersAi.gatewayId");
	if (gatewayId && !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(gatewayId)) {
		throw new Error("workersAi.gatewayId contains unsupported characters");
	}
	const rawLimits = workersAi.limits === undefined
		? {}
		: object(workersAi.limits, "workersAi.limits");
	const limits = {
		windowSeconds: integer(
			rawLimits.windowSeconds,
			900,
			"workersAi.limits.windowSeconds",
			900,
			3600,
		),
		maximumRequestsPerContext: integer(
			rawLimits.maximumRequestsPerContext,
			12,
			"workersAi.limits.maximumRequestsPerContext",
			1,
			10_000,
		),
		maximumTokensPerContext: integer(
			rawLimits.maximumTokensPerContext,
			1_000_000,
			"workersAi.limits.maximumTokensPerContext",
			1,
			1_000_000_000,
		),
		maximumRequestsGlobal: integer(
			rawLimits.maximumRequestsGlobal,
			60,
			"workersAi.limits.maximumRequestsGlobal",
			1,
			100_000,
		),
		maximumTokensGlobal: integer(
			rawLimits.maximumTokensGlobal,
			5_000_000,
			"workersAi.limits.maximumTokensGlobal",
			1,
			10_000_000_000,
		),
		maximumConcurrentPerContext: integer(
			rawLimits.maximumConcurrentPerContext,
			1,
			"workersAi.limits.maximumConcurrentPerContext",
			1,
			100,
		),
		maximumConcurrentGlobal: integer(
			rawLimits.maximumConcurrentGlobal,
			4,
			"workersAi.limits.maximumConcurrentGlobal",
			1,
			1000,
		),
	};
	if (limits.maximumRequestsGlobal < limits.maximumRequestsPerContext) {
		throw new Error("workersAi.limits.maximumRequestsGlobal must cover one context limit");
	}
	if (limits.maximumTokensGlobal < limits.maximumTokensPerContext) {
		throw new Error("workersAi.limits.maximumTokensGlobal must cover one context limit");
	}
	if (limits.maximumConcurrentGlobal < limits.maximumConcurrentPerContext) {
		throw new Error("workersAi.limits.maximumConcurrentGlobal must cover one context limit");
	}
	const analyticsToken = workersAi.analyticsTokenEnv === undefined
		? undefined
		: envSecret(
			workersAi.analyticsTokenEnv,
			"workersAi.analyticsTokenEnv",
			environment,
		);
	return {
		accountId,
		apiToken: envSecret(workersAi.apiTokenEnv, "workersAi.apiTokenEnv", environment),
		apiBaseUrl: httpUrl(
			workersAi.apiBaseUrl ?? "https://api.cloudflare.com/client/v4",
			"workersAi.apiBaseUrl",
		),
		allowedModels,
		gatewayId,
		analyticsToken,
		analyticsPollSeconds: integer(
			workersAi.analyticsPollSeconds,
			900,
			"workersAi.analyticsPollSeconds",
			900,
			3600,
		),
		analyticsLookbackSeconds: integer(
			workersAi.analyticsLookbackSeconds,
			21_600,
			"workersAi.analyticsLookbackSeconds",
			900,
			604_800,
		),
		requestTimeoutMs: integer(
			workersAi.requestTimeoutMs,
			600_000,
			"workersAi.requestTimeoutMs",
			1_000,
			900_000,
		),
		maximumRequestBytes: integer(
			workersAi.maximumRequestBytes,
			4 * 1024 * 1024,
			"workersAi.maximumRequestBytes",
			1024,
			16 * 1024 * 1024,
		),
		limits,
	};
}

function openAiContextId(value, label) {
	const contextId = text(value, label);
	if (contextId.length > 256 || /[\u0000-\u001f\u007f]/u.test(contextId)) {
		throw new Error(`${label} is invalid`);
	}
	return contextId;
}

function openAiConfig(raw, environment) {
	if (raw === undefined) return undefined;
	const openAi = object(raw, "openAi");
	const rawScope = object(openAi.scope, "openAi.scope");
	const scopeMode = text(rawScope.mode, "openAi.scope.mode").toLowerCase();
	if (!["contexts", "all"].includes(scopeMode)) {
		throw new Error("openAi.scope.mode must be contexts or all");
	}
	const rawContextIds = rawScope.contextIds ?? [];
	if (!Array.isArray(rawContextIds)) throw new Error("openAi.scope.contextIds must be an array");
	const contextIds = rawContextIds.map((value, index) => (
		openAiContextId(value, `openAi.scope.contextIds[${index}]`)
	));
	if (new Set(contextIds).size !== contextIds.length) {
		throw new Error("openAi.scope.contextIds cannot repeat a context");
	}
	if (contextIds.length > 64) throw new Error("openAi.scope.contextIds cannot exceed 64 contexts");
	if (scopeMode === "contexts" && contextIds.length === 0) {
		throw new Error("openAi contexts scope requires at least one exact contextId");
	}
	if (scopeMode === "all" && contextIds.length > 0) {
		throw new Error("openAi all scope cannot include contextIds");
	}
	const defaultModel = openAi.defaultModel === undefined
		? HOSTD_OPENAI_DEFAULT_MODEL
		: text(openAi.defaultModel, "openAi.defaultModel");
	requireHostdOpenAiModel(defaultModel, "openAi.defaultModel");
	const rawContextModels = openAi.contextModels === undefined
		? {}
		: object(openAi.contextModels, "openAi.contextModels");
	const contextModelEntries = Object.entries(rawContextModels);
	if (contextModelEntries.length > 256) {
		throw new Error("openAi.contextModels cannot exceed 256 contexts");
	}
	const contextModels = Object.fromEntries(contextModelEntries.map(([rawContextId, rawModelId]) => {
		const contextId = openAiContextId(rawContextId, `openAi.contextModels.${rawContextId}`);
		const modelId = text(rawModelId, `openAi.contextModels.${contextId}`);
		requireHostdOpenAiModel(modelId, `openAi.contextModels.${contextId}`);
		if (scopeMode === "contexts" && !contextIds.includes(contextId)) {
			throw new Error(`openAi.contextModels.${contextId} is outside openAi.scope`);
		}
		return [contextId, modelId];
	}));
	const limits = {
		monthlySpendCapCents: integer(
			openAi.monthlySpendCapCents,
			undefined,
			"openAi.monthlySpendCapCents",
			1,
			100_000_000,
		),
		maximumOutputTokens: integer(
			openAi.maximumOutputTokens,
			undefined,
			"openAi.maximumOutputTokens",
			16,
			128_000,
		),
		maximumConcurrentPerContext: integer(
			openAi.maximumConcurrentPerContext,
			1,
			"openAi.maximumConcurrentPerContext",
			1,
			100,
		),
		maximumConcurrentGlobal: integer(
			openAi.maximumConcurrentGlobal,
			6,
			"openAi.maximumConcurrentGlobal",
			1,
			1000,
		),
	};
	if (limits.maximumConcurrentGlobal < limits.maximumConcurrentPerContext) {
		throw new Error("openAi.maximumConcurrentGlobal must cover one context limit");
	}
	return {
		apiKey: envSecret(openAi.apiKeyEnv, "openAi.apiKeyEnv", environment),
		scope: { mode: scopeMode, contextIds },
		defaultModel,
		contextModels,
		...limits,
		requestTimeoutMs: integer(
			openAi.requestTimeoutMs,
			600_000,
			"openAi.requestTimeoutMs",
			1_000,
			900_000,
		),
		maximumRequestBytes: integer(
			openAi.maximumRequestBytes,
			16 * 1024 * 1024,
			"openAi.maximumRequestBytes",
			1024,
			32 * 1024 * 1024,
		),
	};
}

function principalModelConfig(raw, label, workersAi) {
	if (raw === undefined) return undefined;
	const model = object(raw, label);
	const provider = text(model.provider, `${label}.provider`).toLowerCase();
	if (provider !== "cloudflare-workers-ai") {
		throw new Error(`${label}.provider must be cloudflare-workers-ai`);
	}
	const id = text(model.id, `${label}.id`);
	if (!workersAi) throw new Error(`${label} requires top-level workersAi configuration`);
	if (!workersAi.allowedModels.includes(id)) {
		throw new Error(`${label}.id is not present in workersAi.allowedModels`);
	}
	return { provider, id };
}

function mattermostId(value, label) {
	const candidate = text(value, label);
	if (!/^[a-z0-9]{26}$/.test(candidate)) throw new Error(`${label} must be a Mattermost ID`);
	return candidate;
}

function mattermostUsername(value, label) {
	const candidate = text(value, label).toLowerCase();
	if (!/^[a-z][a-z0-9._-]{2,63}$/.test(candidate)) {
		throw new Error(`${label} must be a valid Mattermost username`);
	}
	return candidate;
}

function mattermostConfig(raw, environment) {
	if (raw === undefined) return undefined;
	const mattermost = object(raw, "mattermost");
	return {
		url: httpUrl(mattermost.url, "mattermost.url"),
		runtimeUrl: httpUrl(mattermost.runtimeUrl, "mattermost.runtimeUrl"),
		teamId: mattermostId(mattermost.teamId, "mattermost.teamId"),
		batmanUserId: mattermostId(mattermost.batmanUserId, "mattermost.batmanUserId"),
		adminToken: envSecret(mattermost.adminTokenEnv, "mattermost.adminTokenEnv", environment),
		credentialsDirectory: resolve(text(
			mattermost.credentialsDirectory,
			"mattermost.credentialsDirectory",
		)),
		botDisplayName: mattermost.botDisplayName === undefined
			? "Operator"
			: text(mattermost.botDisplayName, "mattermost.botDisplayName"),
		notifierUsername: mattermost.notifierUsername === undefined
			? "tinyfat"
			: mattermostUsername(mattermost.notifierUsername, "mattermost.notifierUsername"),
		notifierDisplayName: mattermost.notifierDisplayName === undefined
			? "TINYFAT"
			: text(mattermost.notifierDisplayName, "mattermost.notifierDisplayName"),
	};
}

function rocketChatUsername(value, label) {
	const candidate = text(value, label).toLowerCase();
	if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(candidate)) {
		throw new Error(`${label} must be a valid Rocket.Chat username`);
	}
	return candidate;
}

function rocketChatConfig(raw, environment) {
	if (raw === undefined) return undefined;
	const rocketChat = object(raw, "rocketChat");
	const memberUsernames = rocketChat.memberUsernames ?? [];
	if (!Array.isArray(memberUsernames)) {
		throw new Error("rocketChat.memberUsernames must be an array");
	}
	return {
		url: httpUrl(rocketChat.url, "rocketChat.url"),
		adminUserId: rocketChat.adminUserIdEnv
			? envSecret(rocketChat.adminUserIdEnv, "rocketChat.adminUserIdEnv", environment)
			: text(rocketChat.adminUserId, "rocketChat.adminUserId"),
		adminToken: envSecret(rocketChat.adminTokenEnv, "rocketChat.adminTokenEnv", environment),
		createTokensSecret: rocketChat.createTokensSecretEnv
			? envSecret(
					rocketChat.createTokensSecretEnv,
					"rocketChat.createTokensSecretEnv",
					environment,
				)
			: undefined,
		credentialsDirectory: resolve(text(
			rocketChat.credentialsDirectory,
			"rocketChat.credentialsDirectory",
		)),
		memberUsernames: memberUsernames.map((username, index) => rocketChatUsername(
			username,
			`rocketChat.memberUsernames[${index}]`,
		)),
		agentUsernamePrefix: rocketChat.agentUsernamePrefix === undefined
			? "operator"
			: rocketChatUsername(rocketChat.agentUsernamePrefix, "rocketChat.agentUsernamePrefix"),
		agentDisplayName: rocketChat.agentDisplayName === undefined
			? "Operator"
			: text(rocketChat.agentDisplayName, "rocketChat.agentDisplayName"),
		notifierUsername: rocketChat.notifierUsername === undefined
			? "tinyfat"
			: rocketChatUsername(rocketChat.notifierUsername, "rocketChat.notifierUsername"),
		notifierDisplayName: rocketChat.notifierDisplayName === undefined
			? "TINYFAT"
			: text(rocketChat.notifierDisplayName, "rocketChat.notifierDisplayName"),
	};
}

function emailArray(value, label) {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
	return value.map((candidate, index) => normalizeAddress(candidate, `${label}[${index}]`));
}

function normalizeDomain(value, label) {
	const domain = text(value, label).toLowerCase();
	if (domain.length > 253 || !domain.includes(".")) {
		throw new Error(`${label} must be a domain name`);
	}
	const labels = domain.split(".");
	if (labels.some((candidate) => (
		candidate.length === 0
		|| candidate.length > 63
		|| !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(candidate)
	))) {
		throw new Error(`${label} must be a domain name`);
	}
	return domain;
}

function domainArray(value, label) {
	if (!Array.isArray(value) || value.length === 0) {
		throw new Error(`${label} must contain at least one domain`);
	}
	return value.map((candidate, index) => normalizeDomain(candidate, `${label}[${index}]`));
}

function contactRelayConfig(raw, index, environment) {
	const relay = object(raw, `gmail.contactRelays[${index}]`);
	const project = object(relay.project, `gmail.contactRelays[${index}].project`);
	const signatureSecret = envSecret(
		relay.signatureSecretEnv,
		`gmail.contactRelays[${index}].signatureSecretEnv`,
		environment,
	);
	if (signatureSecret.length < 32) {
		throw new Error(`gmail.contactRelays[${index}].signatureSecretEnv must contain at least 32 characters`);
	}
	const slug = text(
		project.slug,
		`gmail.contactRelays[${index}].project.slug`,
	).toLowerCase();
	if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug) || slug === "intake") {
		throw new Error(`gmail.contactRelays[${index}].project.slug is invalid or reserved`);
	}
	return {
		sender: normalizeAddress(relay.sender, `gmail.contactRelays[${index}].sender`),
		signatureSecret,
		project: {
			slug,
			name: text(
				project.name ?? project.slug,
				`gmail.contactRelays[${index}].project.name`,
			),
		},
	};
}

function principalReferenceArray(value, label) {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > 256) {
		throw new Error(`${label} must be an array of at most 256 principal references`);
	}
	const hashes = value.map((candidate, index) => {
		const hash = text(candidate, `${label}[${index}]`).toLowerCase();
		if (!/^[a-f0-9]{24}$/.test(hash)) {
			throw new Error(`${label}[${index}] must be a 24-character principal reference`);
		}
		return hash;
	});
	if (new Set(hashes).size !== hashes.length) {
		throw new Error(`${label} cannot repeat a principal reference`);
	}
	return hashes;
}

function zulipConfig(raw, environment) {
	if (raw === undefined) return undefined;
	const zulip = object(raw, "zulip");
	const ownerPrincipalRefs = principalReferenceArray(
		zulip.ownerPrincipalRefs,
		"zulip.ownerPrincipalRefs",
	);
	const userPrincipalRefs = principalReferenceArray(
		zulip.userPrincipalRefs,
		"zulip.userPrincipalRefs",
	);
	if (ownerPrincipalRefs.some((hash) => userPrincipalRefs.includes(hash))) {
		throw new Error("zulip owner and user principal references must be disjoint");
	}
	return {
		url: httpUrl(zulip.url, "zulip.url"),
		administratorEmail: normalizeAddress(zulip.administratorEmail, "zulip.administratorEmail"),
		administratorApiKey: envSecret(
			zulip.administratorApiKeyEnv,
			"zulip.administratorApiKeyEnv",
			environment,
		),
		agentEmail: normalizeAddress(zulip.agentEmail, "zulip.agentEmail"),
		agentApiKey: envSecret(zulip.agentApiKeyEnv, "zulip.agentApiKeyEnv", environment),
		projectorEmail: normalizeAddress(zulip.projectorEmail, "zulip.projectorEmail"),
		projectorApiKey: envSecret(zulip.projectorApiKeyEnv, "zulip.projectorApiKeyEnv", environment),
		memberEmails: emailArray(zulip.memberEmails, "zulip.memberEmails"),
		observerEmails: emailArray(zulip.observerEmails, "zulip.observerEmails"),
		ownerDisplayName: zulip.ownerDisplayName === undefined
			? "Owner"
			: text(zulip.ownerDisplayName, "zulip.ownerDisplayName"),
		ownerPrincipalRefs,
		userPrincipalRefs,
		agentDisplayName: zulip.agentDisplayName === undefined
			? "Operator"
			: text(zulip.agentDisplayName, "zulip.agentDisplayName"),
		projectorDisplayName: zulip.projectorDisplayName === undefined
			? "TINYFAT"
			: text(zulip.projectorDisplayName, "zulip.projectorDisplayName"),
	};
}

function phoneApiAgentConfig(raw, environment) {
	if (raw === undefined) return undefined;
	const apiAgent = object(raw, "phone.apiAgent");
	if (!Array.isArray(apiAgent.featureSenders)
		|| apiAgent.featureSenders.length === 0
		|| apiAgent.featureSenders.length > 64) {
		throw new Error("phone.apiAgent.featureSenders must contain from 1 to 64 exact senders");
	}
	const featureSenders = apiAgent.featureSenders.map((value, index) => (
		normalizePhoneAddress(value, `phone.apiAgent.featureSenders[${index}]`)
	));
	if (new Set(featureSenders).size !== featureSenders.length) {
		throw new Error("phone.apiAgent.featureSenders cannot repeat a sender");
	}

	if (apiAgent.localModels !== undefined || apiAgent.allowedModels !== undefined) {
		throw new Error("phone.apiAgent must use localCatalog instead of static localModels or allowedModels");
	}
	const rawCatalog = object(apiAgent.localCatalog, "phone.apiAgent.localCatalog");
	const parsedCatalogUrl = new URL(httpUrl(
		rawCatalog.baseUrl,
		"phone.apiAgent.localCatalog.baseUrl",
	));
	if (parsedCatalogUrl.protocol !== "http:" || parsedCatalogUrl.hostname !== "127.0.0.1"
		|| parsedCatalogUrl.pathname !== "/v1" || parsedCatalogUrl.search || parsedCatalogUrl.hash) {
		throw new Error("phone.apiAgent.localCatalog.baseUrl must be exact loopback HTTP ending in /v1");
	}
	const catalogApiKey = envSecret(
		rawCatalog.apiKeyEnv,
		"phone.apiAgent.localCatalog.apiKeyEnv",
		environment,
	);
	if (catalogApiKey.length < 24 || catalogApiKey.length > 512
		|| !/^[A-Za-z0-9._~-]+$/.test(catalogApiKey)) {
		throw new Error("phone.apiAgent.localCatalog.apiKeyEnv must contain a bounded token");
	}
	const localCatalog = {
		baseUrl: parsedCatalogUrl.toString().replace(/\/$/, ""),
		apiKey: catalogApiKey,
		maximumOutputTokens: integer(
			rawCatalog.maximumOutputTokens,
			150,
			"phone.apiAgent.localCatalog.maximumOutputTokens",
			16,
			400,
		),
		repetitionPenalty: decimal(
			rawCatalog.repetitionPenalty,
			1.1,
			"phone.apiAgent.localCatalog.repetitionPenalty",
			1,
			2,
		),
		requestTimeoutMs: integer(
			rawCatalog.requestTimeoutMs,
			60_000,
			"phone.apiAgent.localCatalog.requestTimeoutMs",
			1_000,
			120_000,
		),
		maximumRequestBytes: integer(
			rawCatalog.maximumRequestBytes,
			64 * 1024,
			"phone.apiAgent.localCatalog.maximumRequestBytes",
			1024,
			64 * 1024,
		),
		maximumCatalogBytes: integer(
			rawCatalog.maximumCatalogBytes,
			64 * 1024,
			"phone.apiAgent.localCatalog.maximumCatalogBytes",
			1024,
			64 * 1024,
		),
		maximumModels: integer(
			rawCatalog.maximumModels,
			16,
			"phone.apiAgent.localCatalog.maximumModels",
			1,
			32,
		),
	};
	const advisorModel = text(
		apiAgent.advisorModel ?? HOSTD_OPENAI_DEFAULT_MODEL,
		"phone.apiAgent.advisorModel",
	);
	requireHostdOpenAiModel(advisorModel, "phone.apiAgent.advisorModel");
	const defaultModel = text(
		apiAgent.defaultModel,
		"phone.apiAgent.defaultModel",
	).toLowerCase();
	if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(defaultModel) || getHostdOpenAiModel(defaultModel)) {
		throw new Error("phone.apiAgent.defaultModel must be a local catalog model ID");
	}
	return {
		featureSenders,
		advisorModel,
		defaultModel,
		localCatalog,
		maximumHistoryMessages: integer(
			apiAgent.maximumHistoryMessages,
			24,
			"phone.apiAgent.maximumHistoryMessages",
			0,
			100,
		),
		maximumReplyCharacters: integer(
			apiAgent.maximumReplyCharacters,
			1200,
			"phone.apiAgent.maximumReplyCharacters",
			80,
			4000,
		),
		maximumOutputTokens: integer(
			apiAgent.maximumOutputTokens,
			1024,
			"phone.apiAgent.maximumOutputTokens",
			16,
			8192,
		),
		catalogTtlSeconds: integer(
			apiAgent.catalogTtlSeconds,
			60,
			"phone.apiAgent.catalogTtlSeconds",
			5,
			3600,
		),
		configNudgeTimeoutMs: integer(
			apiAgent.configNudgeTimeoutMs,
			10_000,
			"phone.apiAgent.configNudgeTimeoutMs",
			1000,
			15_000,
		),
		pollIntervalSeconds: integer(
			apiAgent.pollIntervalSeconds,
			1,
			"phone.apiAgent.pollIntervalSeconds",
			1,
			60,
		),
	};
}

function loopConfig(raw, environment) {
	if (raw === undefined) return undefined;
	const loop = object(raw, "loop");
	const ingress = object(loop.ingress ?? {}, "loop.ingress");
	const rawAllowed = loop.allowedContacts;
	if (!Array.isArray(rawAllowed) || rawAllowed.length < 1 || rawAllowed.length > 64) {
		throw new Error("loop.allowedContacts must contain from 1 to 64 exact phone numbers");
	}
	const allowedContacts = rawAllowed.map((value, index) =>
		normalizePhoneAddress(value, `loop.allowedContacts[${index}]`));
	if (new Set(allowedContacts).size !== allowedContacts.length) {
		throw new Error("loop.allowedContacts cannot repeat a contact");
	}
	const rawDeliveryHolds = loop.deliveryHolds ?? [];
	if (!Array.isArray(rawDeliveryHolds) || rawDeliveryHolds.length > 256) {
		throw new Error("loop.deliveryHolds must be an array of at most 256 exact contexts");
	}
	const deliveryHolds = rawDeliveryHolds.map((value, index) => {
		const contextId = text(value, `loop.deliveryHolds[${index}]`);
		if (contextId.length > 256 || /[\u0000-\u001f\u007f]/u.test(contextId) || !contextId.includes(":")) {
			throw new Error(`loop.deliveryHolds[${index}] must be an exact context ID`);
		}
		return contextId;
	});
	const webhookSecret = envSecret(loop.webhookSecretEnv, "loop.webhookSecretEnv", environment);
	if (webhookSecret.length < 24) {
		throw new Error("loop.webhookSecretEnv must contain at least 24 characters");
	}
	const senderId = loop.senderId === undefined ? undefined : text(loop.senderId, "loop.senderId");
	if (senderId !== undefined && !/^[A-Za-z0-9@._+-]{1,128}$/.test(senderId)) {
		throw new Error("loop.senderId must be a bounded sender name ID");
	}
	const path = ingress.path === undefined ? "/webhooks/loop" : text(ingress.path, "loop.ingress.path");
	if (!/^\/[a-z0-9/_-]+$/i.test(path)) throw new Error("loop.ingress.path must be an absolute URL path");
	return {
		provider: "loop",
		senderId,
		allowedContacts,
		deliveryHolds,
		webhookSecret,
		apiKey: envSecret(loop.apiKeyEnv, "loop.apiKeyEnv", environment),
		apiBaseUrl: httpUrl(loop.apiBaseUrl ?? "https://a.loopmessage.com", "loop.apiBaseUrl"),
		ingress: {
			host: loopbackHost(ingress.host, "127.0.0.1", "loop.ingress.host"),
			port: integer(ingress.port, 3101, "loop.ingress.port", 1024, 65535),
			path,
		},
	};
}

function phoneConfig(raw, environment) {
	if (raw === undefined) return undefined;
	const phone = object(raw, "phone");
	const ingress = phone.ingress === undefined ? undefined : object(phone.ingress, "phone.ingress");
	const relay = phone.relay === undefined ? undefined : object(phone.relay, "phone.relay");
	if (Boolean(ingress) === Boolean(relay)) {
		throw new Error("phone must configure exactly one of phone.ingress or phone.relay");
	}
	const provider = text(phone.provider, "phone.provider").toLowerCase();
	if (provider !== "sendly") throw new Error("phone.provider must be sendly");
	const directOnly = boolean(phone.directOnly, true, "phone.directOnly");
	if (!directOnly) throw new Error("phone.directOnly must remain true");
	const rawDeliveryHolds = phone.deliveryHolds ?? [];
	if (!Array.isArray(rawDeliveryHolds) || rawDeliveryHolds.length > 256) {
		throw new Error("phone.deliveryHolds must be an array of at most 256 exact contexts");
	}
	const deliveryHolds = rawDeliveryHolds.map((value, index) => {
		const contextId = text(value, `phone.deliveryHolds[${index}]`);
		if (contextId.length > 256 || /[\u0000-\u001f\u007f]/u.test(contextId) || !contextId.includes(":")) {
			throw new Error(`phone.deliveryHolds[${index}] must be an exact context ID`);
		}
		return contextId;
	});
	if (new Set(deliveryHolds).size !== deliveryHolds.length) {
		throw new Error("phone.deliveryHolds cannot repeat a context");
	}
	const webhookSecret = envSecret(
		phone.webhookSecretEnv,
		"phone.webhookSecretEnv",
		environment,
	);
	if (webhookSecret.length < 24) {
		throw new Error("phone.webhookSecretEnv must contain at least 24 characters");
	}
	return {
		provider,
		directOnly,
		deliveryHolds,
		apiAgent: phoneApiAgentConfig(phone.apiAgent, environment),
		senderAddress: normalizePhoneAddress(phone.senderAddress, "phone.senderAddress"),
		webhookSecret,
		apiKey: envSecret(phone.apiKeyEnv, "phone.apiKeyEnv", environment),
		apiBaseUrl: httpUrl(
			phone.apiBaseUrl ?? "https://sendly.live/api/v1",
			"phone.apiBaseUrl",
		),
		ingress: ingress ? {
			host: loopbackHost(ingress.host, "127.0.0.1", "phone.ingress.host"),
			port: integer(ingress.port, 3100, "phone.ingress.port", 1024, 65535),
			path: ingress.path === undefined
				? "/webhooks/sendly"
				: text(ingress.path, "phone.ingress.path"),
		} : undefined,
		relay: relay ? {
			url: httpUrl(relay.url, "phone.relay.url"),
			token: envSecret(relay.tokenEnv, "phone.relay.tokenEnv", environment),
			encryptionKey: envSecret(
				relay.encryptionKeyEnv,
				"phone.relay.encryptionKeyEnv",
				environment,
			),
			pollIntervalSeconds: integer(
				relay.pollIntervalSeconds,
				2,
				"phone.relay.pollIntervalSeconds",
				1,
				60,
			),
		} : undefined,
	};
}

function metaContactConfig(raw, environment) {
	if (raw === undefined) return undefined;
	const metaContact = object(raw, "metaContact");
	const datasetId = text(metaContact.datasetId, "metaContact.datasetId");
	if (!/^\d{5,32}$/.test(datasetId)) {
		throw new Error("metaContact.datasetId must be a numeric Dataset ID");
	}
	const accessToken = envSecret(
		metaContact.accessTokenEnv,
		"metaContact.accessTokenEnv",
		environment,
	);
	if (Buffer.byteLength(accessToken, "utf8") < 32) {
		throw new Error("metaContact.accessTokenEnv must contain at least 32 bytes");
	}
	const rawAttribution = object(metaContact.attribution, "metaContact.attribution");
	if (rawAttribution.enabled !== true) {
		throw new Error("metaContact.attribution.enabled must be true");
	}
	const source = text(rawAttribution.source, "metaContact.attribution.source");
	if (source !== "meta") {
		throw new Error("metaContact.attribution.source must be meta");
	}
	const campaignId = text(rawAttribution.campaignId, "metaContact.attribution.campaignId");
	if (!/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(campaignId)) {
		throw new Error("metaContact.attribution.campaignId is invalid");
	}
	const exactPrefill = text(
		rawAttribution.exactPrefill ?? "Get me a TinyFat website!",
		"metaContact.attribution.exactPrefill",
	)
		.normalize("NFC");
	if (
		Buffer.byteLength(exactPrefill, "utf8") > 320
		|| /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(exactPrefill)
	) {
		throw new Error("metaContact.attribution.exactPrefill is invalid");
	}
	const testEventCode = metaContact.testEventCodeEnv === undefined
		? undefined
		: envSecret(metaContact.testEventCodeEnv, "metaContact.testEventCodeEnv", environment);
	if (testEventCode && !/^[a-zA-Z0-9_-]{4,128}$/.test(testEventCode)) {
		throw new Error("metaContact.testEventCodeEnv contains unsupported characters");
	}
	const apiBaseUrl = httpUrl(
		metaContact.apiBaseUrl ?? "https://graph.facebook.com",
		"metaContact.apiBaseUrl",
	);
	if (!apiBaseUrl.startsWith("https://")) {
		throw new Error("metaContact.apiBaseUrl must use HTTPS");
	}
	const apiVersion = metaContact.apiVersion === undefined
		? "v25.0"
		: text(metaContact.apiVersion, "metaContact.apiVersion");
	if (!/^v\d{1,2}\.\d{1,2}$/.test(apiVersion)) {
		throw new Error("metaContact.apiVersion is invalid");
	}
	const retryBaseSeconds = integer(
		metaContact.retryBaseSeconds,
		30,
		"metaContact.retryBaseSeconds",
		1,
		3600,
	);
	const retryMaximumSeconds = integer(
		metaContact.retryMaximumSeconds,
		3600,
		"metaContact.retryMaximumSeconds",
		retryBaseSeconds,
		86_400,
	);
	return {
		datasetId,
		accessToken,
		attribution: {
			enabled: true,
			source,
			campaignId,
			exactPrefill,
		},
		testEventCode,
		apiBaseUrl,
		apiVersion,
		pollIntervalSeconds: integer(
			metaContact.pollIntervalSeconds,
			5,
			"metaContact.pollIntervalSeconds",
			1,
			60,
		),
		maximumAttempts: integer(
			metaContact.maximumAttempts,
			12,
			"metaContact.maximumAttempts",
			1,
			50,
		),
		leaseSeconds: integer(
			metaContact.leaseSeconds,
			60,
			"metaContact.leaseSeconds",
			15,
			600,
		),
		retryBaseSeconds,
		retryMaximumSeconds,
		requestTimeoutMs: integer(
			metaContact.requestTimeoutMs,
			15_000,
			"metaContact.requestTimeoutMs",
			1000,
			60_000,
		),
	};
}

function webChatConfig(raw, environment) {
	if (raw === undefined) return undefined;
	const webChat = object(raw, "webChat");
	const relay = object(webChat.relay, "webChat.relay");
	const token = envSecret(relay.tokenEnv, "webChat.relay.tokenEnv", environment);
	if (token.length < 32) {
		throw new Error("webChat.relay.tokenEnv must contain at least 32 characters");
	}
	return {
		relay: {
			url: httpUrl(relay.url, "webChat.relay.url"),
			token,
			encryptionKey: envSecret(
				relay.encryptionKeyEnv,
				"webChat.relay.encryptionKeyEnv",
				environment,
			),
			pollIntervalSeconds: integer(
				relay.pollIntervalSeconds,
				1,
				"webChat.relay.pollIntervalSeconds",
				1,
				60,
			),
		},
	};
}

function namedAgentConfig(raw, label) {
	const agent = object(raw, label);
	const id = text(agent.id, `${label}.id`).toLowerCase();
	if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) {
		throw new Error(`${label}.id must be a stable agent identifier`);
	}
	const slug = text(agent.slug, `${label}.slug`).toLowerCase();
	if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) {
		throw new Error(`${label}.slug must be a DNS-safe slug`);
	}
	const email = normalizeAddress(agent.email, `${label}.email`);
	if (email.split("@", 1)[0] !== slug) {
		throw new Error(`${label}.email local part must match its slug`);
	}
	return {
		id,
		name: text(agent.name, `${label}.name`),
		slug,
		email,
	};
}

function serviceMailboxConfig(raw, environment) {
	if (raw === undefined) return undefined;
	const mailbox = object(raw, "serviceMailbox");
	const provider = text(mailbox.provider, "serviceMailbox.provider").toLowerCase();
	if (provider !== "resend") {
		throw new Error("serviceMailbox.provider must be resend");
	}
	const apiKey = envSecret(mailbox.apiKeyEnv, "serviceMailbox.apiKeyEnv", environment);
	if (!apiKey.startsWith("re_") || apiKey.length < 24) {
		throw new Error("serviceMailbox.apiKeyEnv must contain a Resend API key");
	}
	if (!Array.isArray(mailbox.grants) || mailbox.grants.length === 0) {
		throw new Error("serviceMailbox.grants must contain at least one exact context grant");
	}
	if (mailbox.grants.length > 256) {
		throw new Error("serviceMailbox.grants cannot exceed 256 grants");
	}
	const grants = mailbox.grants.map((candidate, index) => {
		const label = `serviceMailbox.grants[${index}]`;
		const grant = object(candidate, label);
		const targetId = text(grant.targetId, `${label}.targetId`);
		if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(targetId)) {
			throw new Error(`${label}.targetId contains unsupported characters`);
		}
		const contextId = text(grant.contextId, `${label}.contextId`);
		if (
			contextId.length > 256
			|| /[\u0000-\u001f\u007f]/u.test(contextId)
			|| !contextId.startsWith(`${targetId}:`)
		) {
			throw new Error(`${label}.contextId must be an exact context owned by its target`);
		}
		return {
			targetId,
			contextId,
			address: normalizeAddress(grant.address, `${label}.address`),
		};
	});
	if (new Set(grants.map((grant) => grant.contextId)).size !== grants.length) {
		throw new Error("serviceMailbox.grants cannot repeat a context");
	}
	if (new Set(grants.map((grant) => grant.address)).size !== grants.length) {
		throw new Error("serviceMailbox.grants cannot repeat an address");
	}
	return {
		provider,
		apiKey,
		requestTimeoutMs: integer(
			mailbox.requestTimeoutMs,
			15_000,
			"serviceMailbox.requestTimeoutMs",
			1_000,
			60_000,
		),
		maximumScanPages: integer(
			mailbox.maximumScanPages,
			5,
			"serviceMailbox.maximumScanPages",
			1,
			20,
		),
		grants,
	};
}

function storeReaderConfig(raw, environment) {
	if (raw === undefined) return undefined;
	const reader = object(raw, "storeReader");
	const apiVersion = text(reader.apiVersion, "storeReader.apiVersion");
	if (!/^20\d{2}-(?:01|04|07|10)$/.test(apiVersion)) {
		throw new Error("storeReader.apiVersion must be a dated stable version such as 2026-10");
	}
	for (const key of ["stores", "grants"]) {
		if (!Array.isArray(reader[key]) || reader[key].length === 0 || reader[key].length > 256) {
			throw new Error(`storeReader.${key} must contain between 1 and 256 entries`);
		}
	}
	const stores = reader.stores.map((candidate, index) => {
		const label = `storeReader.stores[${index}]`;
		const store = object(candidate, label);
		const id = text(store.id, `${label}.id`);
		if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id)) throw new Error(`${label}.id contains unsupported characters`);
		const shopDomain = text(store.shopDomain, `${label}.shopDomain`);
		if (!/^[a-z0-9][a-z0-9-]{0,62}\.myshopify\.com$/.test(shopDomain)) {
			throw new Error(`${label}.shopDomain must be an exact myshopify.com hostname`);
		}
		if (store.includeTestOrders !== undefined && typeof store.includeTestOrders !== "boolean") {
			throw new Error(`${label}.includeTestOrders must be true or false`);
		}
		if (store.descriptionProposals !== undefined && typeof store.descriptionProposals !== "boolean") {
			throw new Error(`${label}.descriptionProposals must be true or false`);
		}
		return {
			id,
			shopDomain,
			clientId: envSecret(store.clientIdEnv, `${label}.clientIdEnv`, environment),
			clientSecret: envSecret(store.clientSecretEnv, `${label}.clientSecretEnv`, environment),
			includeTestOrders: store.includeTestOrders === true,
			descriptionProposals: store.descriptionProposals === true,
		};
	});
	for (const key of ["id", "shopDomain"]) {
		if (new Set(stores.map((store) => store[key])).size !== stores.length) {
			throw new Error(`storeReader.stores cannot repeat ${key}`);
		}
	}
	const grants = reader.grants.map((candidate, index) => {
		const label = `storeReader.grants[${index}]`;
		const grant = object(candidate, label);
		const targetId = text(grant.targetId, `${label}.targetId`);
		const contextId = text(grant.contextId, `${label}.contextId`);
		if (
			contextId.length > 256
			|| /[\u0000-\u001f\u007f]/u.test(contextId)
			|| !contextId.startsWith(`${targetId}:`)
		) {
			throw new Error(`${label}.contextId must be an exact context owned by its target`);
		}
		const storeId = text(grant.storeId, `${label}.storeId`);
		if (!stores.some((store) => store.id === storeId)) {
			throw new Error(`${label}.storeId references unknown store ${storeId}`);
		}
		return { targetId, contextId, storeId };
	});
	if (new Set(grants.map((grant) => grant.contextId)).size !== grants.length) {
		throw new Error("storeReader.grants cannot repeat a context");
	}
	return {
		apiVersion,
		requestTimeoutMs: integer(reader.requestTimeoutMs, 15_000, "storeReader.requestTimeoutMs", 1_000, 60_000),
		stores,
		storesById: new Map(stores.map((store) => [store.id, store])),
		grants,
		grantsByContextId: new Map(grants.map((grant) => [grant.contextId, grant])),
	};
}

function webAppConfig(raw, environment) {
	if (raw === undefined) return undefined;
	const webApp = object(raw, "webApp");
	const listenerHost = loopbackHost(webApp.host, "127.0.0.1", "webApp.host");
	const assertionSecret = envSecret(
		webApp.assertionSecretEnv,
		"webApp.assertionSecretEnv",
		environment,
	);
	if (Buffer.byteLength(assertionSecret, "utf8") < 32) {
		throw new Error("webApp.assertionSecretEnv must contain at least 32 bytes");
	}
	const issuer = text(webApp.issuer ?? "fat-platform", "webApp.issuer");
	const audience = text(webApp.audience ?? "troublemaker-hostd-web", "webApp.audience");
	for (const [value, label] of [[issuer, "webApp.issuer"], [audience, "webApp.audience"]]) {
		if (value.length > 128 || !/^[A-Za-z0-9._:/-]+$/.test(value)) {
			throw new Error(`${label} contains unsupported characters`);
		}
	}
	const defaultProject = webApp.defaultProject === undefined
		? undefined
		: text(webApp.defaultProject, "webApp.defaultProject").toLowerCase();
	if (defaultProject && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(defaultProject)) {
		throw new Error("webApp.defaultProject must be a project slug");
	}
	if (webApp.principalAliases !== undefined || webApp.agentName !== undefined) {
		throw new Error("webApp principalAliases and agentName are obsolete; configure accountBindings");
	}
	const rawAccountBindings = webApp.accountBindings;
	if (!Array.isArray(rawAccountBindings) || rawAccountBindings.length === 0) {
		throw new Error("webApp.accountBindings must contain at least one account-owned agent");
	}
	const accountBindings = rawAccountBindings.map((candidate, index) => {
		const label = `webApp.accountBindings[${index}]`;
		const binding = object(candidate, label);
		const agent = namedAgentConfig(binding.agent, `${label}.agent`);
		const hasPrincipalEmail = binding.principalEmail !== undefined;
		const hasPrincipalPhone = binding.principalPhone !== undefined;
		if (hasPrincipalEmail === hasPrincipalPhone) {
			throw new Error(`${label} must configure exactly one of principalEmail or principalPhone`);
		}
		const subject = text(binding.subject, `${label}.subject`);
		if (!/^[A-Za-z0-9._:-]{1,256}$/.test(subject)) {
			throw new Error(`${label}.subject contains unsupported characters`);
		}
		const role = binding.role === undefined
			? "owner"
			: text(binding.role, `${label}.role`).toLowerCase();
		if (!["owner", "operator", "viewer"].includes(role)) {
			throw new Error(`${label}.role must be owner, operator, or viewer`);
		}
		return {
			accountEmail: normalizeAddress(binding.accountEmail, `${label}.accountEmail`),
			...(hasPrincipalEmail ? {
				principalEmail: normalizeAddress(binding.principalEmail, `${label}.principalEmail`),
			} : {}),
			...(hasPrincipalPhone ? {
				principalPhone: normalizePhoneAddress(binding.principalPhone, `${label}.principalPhone`),
			} : {}),
			subject,
			role,
			agent: {
				...agent,
				targetId: text(binding.agent.targetId, `${label}.agent.targetId`),
			},
		};
	});
	// One account may hold a crew of agents, but an email and a subject must
	// always name the same account and each agent may appear in it only once.
	const subjectByEmail = new Map();
	const emailBySubject = new Map();
	const accountAgents = new Set();
	for (const { accountEmail, subject, agent } of accountBindings) {
		if ((subjectByEmail.get(accountEmail) ?? subject) !== subject) {
			throw new Error("webApp.accountBindings cannot bind an account email to two subjects");
		}
		if ((emailBySubject.get(subject) ?? accountEmail) !== accountEmail) {
			throw new Error("webApp.accountBindings cannot bind an account subject to two emails");
		}
		subjectByEmail.set(accountEmail, subject);
		emailBySubject.set(subject, accountEmail);
		const accountAgent = `${subject}\n${agent.id}`;
		if (accountAgents.has(accountAgent)) {
			throw new Error("webApp.accountBindings cannot repeat an agent for one account");
		}
		accountAgents.add(accountAgent);
	}
	let weeklyNotices;
	if (webApp.weeklyNotices !== undefined) {
		const notices = object(webApp.weeklyNotices, "webApp.weeklyNotices");
		const token = envSecret(notices.tokenEnv, "webApp.weeklyNotices.tokenEnv", environment);
		if (Buffer.byteLength(token, "utf8") < 32) {
			throw new Error("webApp.weeklyNotices.tokenEnv must contain at least 32 bytes");
		}
		const url = httpUrl(notices.url, "webApp.weeklyNotices.url");
		if (!url.startsWith("https:")) throw new Error("webApp.weeklyNotices.url must use https");
		weeklyNotices = { url, token };
	}
	return {
		...(weeklyNotices ? { weeklyNotices } : {}),
		host: listenerHost,
		port: integer(webApp.port, 3120, "webApp.port", 1024, 65535),
		assertionSecret,
		issuer,
		audience,
		assertionTtlSeconds: integer(
			webApp.assertionTtlSeconds,
			60,
			"webApp.assertionTtlSeconds",
			15,
			120,
		),
		maximumRequestBytes: integer(
			webApp.maximumRequestBytes,
			128 * 1024,
			"webApp.maximumRequestBytes",
			1024,
			1024 * 1024,
		),
		maximumRunSeconds: integer(
			webApp.maximumRunSeconds,
			3600,
			"webApp.maximumRunSeconds",
			60,
			86_400,
		),
		defaultProject,
		websitePaintEnabled: boolean(webApp.websitePaintEnabled, false, "webApp.websitePaintEnabled"),
		accountBindings,
	};
}

function mcpConfig(raw, environment) {
	if (raw === undefined) return undefined;
	const mcp = object(raw, "mcp");
	const edge = object(mcp.edge, "mcp.edge");
	const audience = text(edge.audience ?? "troublemaker-hostd-mcp", "mcp.edge.audience");
	if (audience.length > 128 || !/^[A-Za-z0-9._:/-]+$/.test(audience)) {
		throw new Error("mcp.edge.audience contains unsupported characters");
	}
	const rawIssuers = edge.issuers ?? ["crawdad-cf", "fat-platform"];
	if (!Array.isArray(rawIssuers)) throw new Error("mcp.edge.issuers must be an array");
	const issuers = rawIssuers.map((value, index) => {
		const issuer = text(value, `mcp.edge.issuers[${index}]`);
		if (issuer.length > 128 || !/^[A-Za-z0-9._:/-]+$/.test(issuer)) {
			throw new Error(`mcp.edge.issuers[${index}] contains unsupported characters`);
		}
		return issuer;
	});
	if (new Set(issuers).size !== issuers.length) {
		throw new Error("mcp.edge.issuers cannot repeat an issuer");
	}
	for (const required of ["crawdad-cf", "fat-platform"]) {
		if (!issuers.includes(required)) throw new Error(`mcp.edge.issuers must include ${required}`);
	}
	const issuerSecretEnvs = object(edge.issuerSecretEnvs, "mcp.edge.issuerSecretEnvs");
	for (const configuredIssuer of Object.keys(issuerSecretEnvs)) {
		if (!issuers.includes(configuredIssuer)) {
			throw new Error(`mcp.edge.issuerSecretEnvs contains unknown issuer ${configuredIssuer}`);
		}
	}
	const issuerSecrets = Object.fromEntries(issuers.map((issuer) => {
		const assertionSecret = envSecret(
			issuerSecretEnvs[issuer],
			`mcp.edge.issuerSecretEnvs.${issuer}`,
			environment,
		);
		if (Buffer.byteLength(assertionSecret, "utf8") < 32) {
			throw new Error(`mcp.edge.issuerSecretEnvs.${issuer} must contain at least 32 bytes`);
		}
		return [issuer, assertionSecret];
	}));
	if (new Set(Object.values(issuerSecrets)).size !== issuers.length) {
		throw new Error("mcp.edge issuer assertion secrets must be distinct");
	}
	const secureUrl = (value, label) => {
		const normalized = httpUrl(value, label);
		const parsed = new URL(normalized);
		if (parsed.protocol !== "https:" || parsed.search || parsed.hash) {
			throw new Error(`${label} must be an https URL without query or fragment`);
		}
		return normalized;
	};
	return {
		edge: {
			host: loopbackHost(edge.host, "127.0.0.1", "mcp.edge.host"),
			port: integer(edge.port, 3121, "mcp.edge.port", 1024, 65535),
			issuerSecrets,
			audience,
			issuers,
			assertionTtlSeconds: integer(
				edge.assertionTtlSeconds,
				60,
				"mcp.edge.assertionTtlSeconds",
				15,
				120,
			),
		},
		publicBaseUrl: secureUrl(mcp.publicBaseUrl, "mcp.publicBaseUrl"),
		handoffBaseUrl: secureUrl(mcp.handoffBaseUrl, "mcp.handoffBaseUrl"),
		handoffTtlSeconds: integer(
			mcp.handoffTtlSeconds,
			3600,
			"mcp.handoffTtlSeconds",
			300,
			86_400,
		),
		maximumRequestBytes: integer(
			mcp.maximumRequestBytes,
			2 * 1024 * 1024,
			"mcp.maximumRequestBytes",
			1024,
			8 * 1024 * 1024,
		),
		maximumResponseBytes: integer(
			mcp.maximumResponseBytes,
			8 * 1024 * 1024,
			"mcp.maximumResponseBytes",
			1024,
			32 * 1024 * 1024,
		),
	};
}

async function sitesConfig(raw, environment) {
	if (raw === undefined) return undefined;
	const sites = object(raw, "sites");
	const hasPrivateKeyEnv = sites.capabilityPrivateKeyEnv !== undefined;
	const hasPrivateKeyFile = sites.capabilityPrivateKeyFile !== undefined;
	if (hasPrivateKeyEnv === hasPrivateKeyFile) {
		throw new Error("sites must configure exactly one of capabilityPrivateKeyEnv or capabilityPrivateKeyFile");
	}
	const capabilityPrivateKey = hasPrivateKeyEnv
		? envSecret(sites.capabilityPrivateKeyEnv, "sites.capabilityPrivateKeyEnv", environment)
		: await readFile(
			resolve(text(sites.capabilityPrivateKeyFile, "sites.capabilityPrivateKeyFile")),
			"utf8",
		);
	let key;
	try {
		key = createPrivateKey(capabilityPrivateKey);
	} catch {
		throw new Error("sites.capabilityPrivateKeyEnv must contain a valid private key");
	}
	if (key.asymmetricKeyType !== "ed25519") {
		throw new Error("sites.capabilityPrivateKeyEnv must contain an Ed25519 private key");
	}
	const keyId = text(sites.capabilityKeyId, "sites.capabilityKeyId");
	if (!/^[a-zA-Z0-9._-]{1,64}$/.test(keyId)) {
		throw new Error("sites.capabilityKeyId contains unsupported characters");
	}
	const previewNamespace = text(sites.previewNamespace, "sites.previewNamespace");
	const productionNamespace = text(sites.productionNamespace, "sites.productionNamespace");
	if (![previewNamespace, productionNamespace].every((value) => /^[a-z0-9][a-z0-9_-]{0,127}$/.test(value))) {
		throw new Error("sites preview/production namespaces contain unsupported characters");
	}
	if (previewNamespace === productionNamespace) {
		throw new Error("sites previewNamespace and productionNamespace must differ");
	}
	const previewApex = normalizeDomain(sites.previewApex, "sites.previewApex");
	const maximumFileBytes = integer(
		sites.maximumFileBytes,
		25 * 1024 * 1024,
		"sites.maximumFileBytes",
		1024,
		100 * 1024 * 1024,
	);
	const maximumArtifactBytes = integer(
		sites.maximumArtifactBytes,
		75 * 1024 * 1024,
		"sites.maximumArtifactBytes",
		maximumFileBytes,
		200 * 1024 * 1024,
	);
	const relationshipFactory = relationshipSiteFactoryConfig(
		sites.relationshipFactory,
		"sites.relationshipFactory",
	);
	return {
		publishUrl: httpUrl(sites.publishUrl, "sites.publishUrl"),
		previewApex,
		previewNamespace,
		productionNamespace,
		capabilityPrivateKey,
		capabilityKeyId: keyId,
		capabilityIssuer: sites.capabilityIssuer === undefined
			? "troublemaker-hostd"
			: text(sites.capabilityIssuer, "sites.capabilityIssuer"),
		capabilityAudience: sites.capabilityAudience === undefined
			? "tinyfat-sites-publish"
			: text(sites.capabilityAudience, "sites.capabilityAudience"),
		capabilityTtlSeconds: integer(
			sites.capabilityTtlSeconds,
			60,
			"sites.capabilityTtlSeconds",
			15,
			120,
		),
		maximumFiles: integer(sites.maximumFiles, 1500, "sites.maximumFiles", 1, 5000),
		maximumFileBytes,
		maximumArtifactBytes,
		maximumCompressedBytes: integer(
			sites.maximumCompressedBytes,
			30 * 1024 * 1024,
			"sites.maximumCompressedBytes",
			1024,
			100 * 1024 * 1024,
		),
		relationshipFactory,
	};
}

function uuid(value, label) {
	const candidate = text(value, label).toLowerCase();
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(candidate)) {
		throw new Error(`${label} must be a UUID`);
	}
	return candidate;
}

function siteDeploymentProjectConfig(raw, label) {
	if (raw === undefined) return undefined;
	const deployment = object(raw, label);
	const grantId = uuid(deployment.grantId, `${label}.grantId`);
	const customerId = uuid(deployment.customerId, `${label}.customerId`);
	const projectId = uuid(deployment.projectId, `${label}.projectId`);
	const siteId = uuid(deployment.siteId, `${label}.siteId`);
	const siteSlug = text(deployment.siteSlug, `${label}.siteSlug`).toLowerCase();
	if (!/^[a-z0-9](?:[a-z0-9-]{0,53}[a-z0-9])?$/.test(siteSlug)) {
		throw new Error(`${label}.siteSlug is invalid`);
	}
	const rawKinds = deployment.artifactKinds ?? ["static", "worker"];
	if (!Array.isArray(rawKinds) || rawKinds.length === 0) {
		throw new Error(`${label}.artifactKinds must contain static or worker`);
	}
	const artifactKinds = rawKinds.map((kind, index) => {
		const value = text(kind, `${label}.artifactKinds[${index}]`).toLowerCase();
		if (!['static', 'worker'].includes(value)) {
			throw new Error(`${label}.artifactKinds must contain only static or worker`);
		}
		return value;
	});
	if (new Set(artifactKinds).size !== artifactKinds.length) {
		throw new Error(`${label}.artifactKinds cannot repeat a value`);
	}
	const rawBranches = deployment.allowedBranches ?? ["*"];
	if (!Array.isArray(rawBranches) || rawBranches.length === 0) {
		throw new Error(`${label}.allowedBranches must contain at least one branch or *`);
	}
	const allowedBranches = rawBranches.map((branch, index) => {
		const value = text(branch, `${label}.allowedBranches[${index}]`);
		if (value.length > 240 || value.includes("\0")) {
			throw new Error(`${label}.allowedBranches[${index}] is invalid`);
		}
		return value;
	});
	if (allowedBranches.includes("*") && allowedBranches.length !== 1) {
		throw new Error(`${label}.allowedBranches must use * alone`);
	}
	if (new Set(allowedBranches).size !== allowedBranches.length) {
		throw new Error(`${label}.allowedBranches cannot repeat a branch`);
	}
	const previewHostname = deployment.previewHostname === undefined
		? undefined
		: normalizeDomain(deployment.previewHostname, `${label}.previewHostname`);
	if (previewHostname && !allowedBranches.includes("*") && !allowedBranches.includes("main")) {
		throw new Error(`${label}.previewHostname requires allowedBranches to include main or use *`);
	}
	return {
		grantId,
		customerId,
		projectId,
		siteId,
		siteSlug,
		artifactKinds,
		allowedBranches,
		...(previewHostname ? { previewHostname } : {}),
	};
}

function siteDeploymentProjectConfigs(container, label) {
	const hasSingle = container.siteDeployment !== undefined;
	const hasMultiple = container.siteDeployments !== undefined;
	if (hasSingle && hasMultiple) {
		throw new Error(`${label} must configure siteDeployment or siteDeployments, not both`);
	}
	if (!hasMultiple) {
		const single = siteDeploymentProjectConfig(container.siteDeployment, `${label}.siteDeployment`);
		return single ? [single] : [];
	}
	if (!Array.isArray(container.siteDeployments) || container.siteDeployments.length === 0) {
		throw new Error(`${label}.siteDeployments must contain at least one deployment`);
	}
	return container.siteDeployments.map((deployment, index) => siteDeploymentProjectConfig(
		deployment,
		`${label}.siteDeployments[${index}]`,
	));
}

function siteFactoryConfig(raw, label) {
	if (raw === undefined) return undefined;
	const factory = object(raw, label);
	const customerId = uuid(factory.customerId, `${label}.customerId`);
	const userId = uuid(factory.userId, `${label}.userId`);
	const maximumSites = integer(factory.maximumSites, 128, `${label}.maximumSites`, 1, 1000);
	const rawKinds = factory.artifactKinds ?? ["static", "worker"];
	if (!Array.isArray(rawKinds) || rawKinds.length === 0) {
		throw new Error(`${label}.artifactKinds must contain static or worker`);
	}
	const artifactKinds = rawKinds.map((kind, index) => {
		const value = text(kind, `${label}.artifactKinds[${index}]`).toLowerCase();
		if (!["static", "worker"].includes(value)) {
			throw new Error(`${label}.artifactKinds must contain only static or worker`);
		}
		return value;
	});
	if (new Set(artifactKinds).size !== artifactKinds.length) {
		throw new Error(`${label}.artifactKinds cannot repeat a value`);
	}
	return {
		customerId,
		userId,
		maximumSites,
		artifactKinds,
		allowedBranches: ["main"],
		hostnameMode: "site-root-preview",
	};
}

function relationshipSiteFactoryConfig(raw, label) {
	if (raw === undefined) return undefined;
	const factory = object(raw, label);
	const maximumSites = integer(factory.maximumSites, 1, `${label}.maximumSites`, 1, 1);
	const rawKinds = factory.artifactKinds ?? ["static"];
	if (!Array.isArray(rawKinds) || rawKinds.length === 0) {
		throw new Error(`${label}.artifactKinds must contain static or worker`);
	}
	const artifactKinds = rawKinds.map((kind, index) => {
		const value = text(kind, `${label}.artifactKinds[${index}]`).toLowerCase();
		if (!["static", "worker"].includes(value)) {
			throw new Error(`${label}.artifactKinds must contain only static or worker`);
		}
		return value;
	}).sort();
	if (new Set(artifactKinds).size !== artifactKinds.length) {
		throw new Error(`${label}.artifactKinds cannot repeat a value`);
	}
	return {
		maximumSites,
		artifactKinds,
		allowedBranches: ["*"],
		hostnameMode: "pages-style-preview",
	};
}

function targetConfig(raw, index, environment) {
	const target = object(raw, `targets[${index}]`);
	const id = text(target.id, `targets[${index}].id`);
	if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id)) {
		throw new Error(`targets[${index}].id contains unsupported characters`);
	}
	const driver = text(target.driver, `targets[${index}].driver`);
	if (driver !== "oci") {
		throw new Error(`targets[${index}].driver must be oci`);
	}
	const protocol = text(target.protocol, `targets[${index}].protocol`);
	if (protocol !== "email-webhook") {
		throw new Error(`targets[${index}].protocol must be email-webhook`);
	}
	const common = {
		id,
		driver,
		protocol,
		inboundToken: envSecret(target.inboundTokenEnv, `targets[${index}].inboundTokenEnv`, environment),
	};
	const basePort = integer(target.basePort, 32000, `targets[${index}].basePort`, 1024, 65535);
	const maxPort = integer(target.maxPort, basePort + 999, `targets[${index}].maxPort`, basePort, 65535);
	const runtimeEnv = target.runtimeEnv === undefined
		? {}
		: Object.fromEntries(
			Object.entries(object(target.runtimeEnv, `targets[${index}].runtimeEnv`)).map(([rawKey, rawValue]) => {
				const label = `targets[${index}].runtimeEnv.${rawKey}`;
				const key = text(rawKey, `targets[${index}].runtimeEnv key`);
				const isHostOwnedChannelSetting =
					/^(?:MOM_(?:EMAIL|FORM|MATTERMOST|MCP|OPERATOR|PHONE|ROCKETCHAT|SCHEDULED|SERVICE_MAILBOX|SITE|SLACK|STORE|TELEGRAM|WEB|ZULIP)_|FAT_TOOLS_TOKEN)/.test(key)
					&& key !== "MOM_EMAIL_LOG_MODE";
				if (!/^[A-Z_][A-Z0-9_]{0,127}$/.test(key)) {
					throw new Error(`${label} has an invalid environment variable name`);
				}
				if (
					key === "HOME"
					|| key.startsWith("TROUBLEMAKER_HOSTD_")
					|| key === "TROUBLEMAKER_CONTEXT_ID"
					|| isHostOwnedChannelSetting
				) {
					throw new Error(`${label} is owned by Hostd and cannot be overridden`);
				}
				if (
					key !== "MOM_MAX_OUTPUT_TOKENS"
					&& /(?:API_KEY|AUTH|COOKIE|CREDENTIAL|PASSWORD|PRIVATE_KEY|SECRET|TOKEN)/.test(key)
				) {
					throw new Error(`${label} appears to contain host authority; use a Hostd-scoped capability instead`);
				}
				const value = text(rawValue, label);
				if (/[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/.test(value)) {
					throw new Error(`${label} contains unsupported control characters`);
				}
				return [key, value];
			}),
		);
	const rawSkills = target.skills === undefined
		? []
		: (Array.isArray(target.skills) ? target.skills : [target.skills]);
	const computer = target.computer === undefined
		? { enabled: false, display: ":1", websocketPort: 6901 }
		: (() => {
			const candidate = object(target.computer, `targets[${index}].computer`);
			const display = candidate.display === undefined
				? ":1"
				: text(candidate.display, `targets[${index}].computer.display`);
			if (!/^:[1-9]\d{0,2}$/.test(display)) {
				throw new Error(`targets[${index}].computer.display must be an X11 display number`);
			}
			return {
				enabled: boolean(candidate.enabled, true, `targets[${index}].computer.enabled`),
				display,
				websocketPort: integer(
					candidate.websocketPort,
					6901,
					`targets[${index}].computer.websocketPort`,
					1024,
					65535,
				),
			};
		})();
	const agent = target.agent === undefined
		? undefined
		: namedAgentConfig(target.agent, `targets[${index}].agent`);
	return {
		...common,
		engine: target.engine === undefined ? "docker" : text(target.engine, `targets[${index}].engine`),
		image: text(target.image, `targets[${index}].image`),
		checkout: resolve(text(target.checkout, `targets[${index}].checkout`)),
		skills: rawSkills.map((path, skillIndex) => resolve(
			text(path, `targets[${index}].skills[${skillIndex}]`),
		)),
		workspaceTemplate: resolve(text(target.workspaceTemplate, `targets[${index}].workspaceTemplate`)),
		contextsDirectory: resolve(text(target.contextsDirectory, `targets[${index}].contextsDirectory`)),
		basePort,
		maxPort,
		memory: target.memory === undefined ? "420m" : text(target.memory, `targets[${index}].memory`),
		stopAfterTurn: boolean(target.stopAfterTurn, false, `targets[${index}].stopAfterTurn`),
		gmailToolsOnly: boolean(target.gmailToolsOnly, false, `targets[${index}].gmailToolsOnly`),
		immutableImage: boolean(target.immutableImage, false, `targets[${index}].immutableImage`),
		runtimeVersion: target.runtimeVersion === undefined
			? text(target.image, `targets[${index}].image`)
			: text(target.runtimeVersion, `targets[${index}].runtimeVersion`),
		hostGateway: host(
			target.hostGateway,
			"host.containers.internal",
			`targets[${index}].hostGateway`,
		),
		outboundToken: envSecret(target.outboundTokenEnv, `targets[${index}].outboundTokenEnv`, environment),
		runtimeEnv,
		computer,
		agent,
	};
}

export async function loadConfig(path, environment = process.env) {
	const raw = object(JSON.parse(await readFile(path, "utf8")), "config");
	const company = object(raw.company, "company");
	const server = object(raw.server ?? {}, "server");
	const state = object(raw.state, "state");
	const gmail = raw.gmail === undefined ? undefined : object(raw.gmail, "gmail");
	const routing = object(raw.routing, "routing");
	const scheduler = object(raw.scheduler ?? {}, "scheduler");
	const scheduledWakes = scheduledWakesConfig(raw.scheduledWakes);
	const workersAi = workersAiConfig(raw.workersAi, environment);
	const openAi = openAiConfig(raw.openAi, environment);
	if (!Array.isArray(raw.targets) || raw.targets.length === 0) {
		throw new Error("targets must contain at least one target");
	}
	const targets = raw.targets.map((target, index) => targetConfig(target, index, environment));
	if (new Set(targets.map((target) => target.id)).size !== targets.length) {
		throw new Error("targets cannot repeat an id");
	}
	if (openAi?.scope.mode === "all") {
		const hostOwnedModelKeys = new Set([
			"MOM_MODEL_PROVIDER",
			"MOM_MODEL_ID",
			"MOM_THINKING",
			"MOM_MAX_OUTPUT_TOKENS",
			"OPENAI_BASE_URL",
			"OPENAI_CODEX_BASE_URL",
		]);
		for (const [index, target] of targets.entries()) {
			for (const key of Object.keys(target.runtimeEnv)) {
				if (hostOwnedModelKeys.has(key)) {
					throw new Error(`targets[${index}].runtimeEnv.${key} is owned by Hostd OpenAI policy`);
				}
			}
		}
	}
	const targetIds = new Set(targets.map((target) => target.id));
	const serviceMailbox = serviceMailboxConfig(raw.serviceMailbox, environment);
	if (serviceMailbox) {
		for (const [index, grant] of serviceMailbox.grants.entries()) {
			const label = `serviceMailbox.grants[${index}]`;
			const target = targets.find((candidate) => candidate.id === grant.targetId);
			if (!target) throw new Error(`${label}.targetId references unknown target ${grant.targetId}`);
			if (!target.agent) {
				throw new Error(`${label}.targetId must reference a target with named agent identity`);
			}
			if (grant.address !== target.agent.email) {
				throw new Error(`${label}.address must match its target named-agent mailbox`);
			}
		}
	}
	const storeReader = storeReaderConfig(raw.storeReader, environment);
	for (const [index, grant] of (storeReader?.grants ?? []).entries()) {
		if (!targetIds.has(grant.targetId)) {
			throw new Error(`storeReader.grants[${index}].targetId references unknown target ${grant.targetId}`);
		}
	}
	const actorTarget = text(routing.actorTarget, "routing.actorTarget");
	if (!targetIds.has(actorTarget)) throw new Error(`routing.actorTarget references unknown target ${actorTarget}`);
	const selectedTarget = targets.find((target) => target.id === actorTarget);
	if (selectedTarget?.driver !== "oci") throw new Error("routing.actorTarget must reference an OCI target");
	const knownPrincipals = routing.knownPrincipals === undefined ? [] : routing.knownPrincipals;
	if (!Array.isArray(knownPrincipals)) throw new Error("routing.knownPrincipals must be an array");
	const knownPhonePrincipals = routing.knownPhonePrincipals === undefined ? [] : routing.knownPhonePrincipals;
	if (!Array.isArray(knownPhonePrincipals)) {
		throw new Error("routing.knownPhonePrincipals must be an array");
	}
	const mattermost = mattermostConfig(raw.mattermost, environment);
	const rocketChat = rocketChatConfig(raw.rocketChat, environment);
	const zulip = zulipConfig(raw.zulip, environment);
	const phone = phoneConfig(raw.phone, environment);
	const loop = loopConfig(raw.loop, environment);
	const metaContact = metaContactConfig(raw.metaContact, environment);
	const webChat = webChatConfig(raw.webChat, environment);
	const webApp = webAppConfig(raw.webApp, environment);
	const mcp = mcpConfig(raw.mcp, environment);
	const sites = await sitesConfig(raw.sites, environment);
	if (phone?.ingress && !/^\/[a-z0-9/_-]+$/i.test(phone.ingress.path)) {
		throw new Error("phone.ingress.path must be an absolute URL path");
	}
	if (phone?.relay) {
		let key;
		try {
			key = Buffer.from(phone.relay.encryptionKey, "base64");
		} catch {
			throw new Error("phone.relay.encryptionKeyEnv must contain base64");
		}
		if (key.length !== 32) {
			throw new Error("phone.relay.encryptionKeyEnv must contain a base64-encoded 32-byte key");
		}
	}
	if (webChat?.relay) {
		let key;
		try {
			key = Buffer.from(webChat.relay.encryptionKey, "base64");
		} catch {
			throw new Error("webChat.relay.encryptionKeyEnv must contain base64");
		}
		if (key.length !== 32) {
			throw new Error("webChat.relay.encryptionKeyEnv must contain a base64-encoded 32-byte key");
		}
	}
	const rawContactRelays = gmail?.contactRelays === undefined ? [] : gmail.contactRelays;
	if (!Array.isArray(rawContactRelays)) throw new Error("gmail.contactRelays must be an array");
	const contactRelays = rawContactRelays.map((relay, index) => (
		contactRelayConfig(relay, index, environment)
	));
	if (new Set(contactRelays.map((relay) => relay.sender)).size !== contactRelays.length) {
		throw new Error("gmail.contactRelays cannot repeat a sender");
	}
	const gmailAccount = gmail ? normalizeAddress(gmail.account, "gmail.account") : undefined;
	const internalDomains = gmail ? domainArray(gmail.internalDomains, "gmail.internalDomains") : [];
	const alwaysTo = gmail ? emailArray(gmail.alwaysTo, "gmail.alwaysTo") : [];
	const alwaysCc = gmail ? emailArray(gmail.alwaysCc, "gmail.alwaysCc") : [];
	if (new Set(internalDomains).size !== internalDomains.length) {
		throw new Error("gmail.internalDomains cannot repeat a domain");
	}
	if (new Set(alwaysTo).size !== alwaysTo.length) {
		throw new Error("gmail.alwaysTo cannot repeat an address");
	}
	if (new Set(alwaysCc).size !== alwaysCc.length) {
		throw new Error("gmail.alwaysCc cannot repeat an address");
	}
	if (gmailAccount && alwaysTo.includes(gmailAccount)) {
		throw new Error("gmail.alwaysTo cannot include gmail.account");
	}
	if (gmailAccount && alwaysCc.includes(gmailAccount)) {
		throw new Error("gmail.alwaysCc cannot include gmail.account");
	}
	if (alwaysTo.some((address) => alwaysCc.includes(address))) {
		throw new Error("gmail.alwaysTo and gmail.alwaysCc cannot overlap");
	}
	if ([mattermost, rocketChat, zulip].filter(Boolean).length > 1) {
		throw new Error("configure only one operator workspace: mattermost, rocketChat, or zulip");
	}
	if (phone && !zulip) throw new Error("phone integration currently requires zulip");
	if (metaContact && !phone) throw new Error("metaContact requires phone configuration");
	if (webChat && !zulip) throw new Error("webChat integration currently requires zulip");
	if (loop && !zulip) throw new Error("loop integration currently requires zulip");
	if (loop && !phone) throw new Error("loop requires phone configuration for the canonical conversation");
	if (!phone && knownPhonePrincipals.length > 0) {
		throw new Error("routing.knownPhonePrincipals requires phone configuration");
	}
	for (const [index, contextId] of (loop?.deliveryHolds ?? []).entries()) {
		if (!targetIds.has(contextId.split(":", 1)[0])) {
			throw new Error(`loop.deliveryHolds[${index}] must name a context owned by a configured target`);
		}
	}
	if (loop) {
		const taken = [
			["server.port", integer(server.port, 3099, "server.port", 1024, 65535)],
			["phone.ingress.port", phone?.ingress?.port],
			["webApp.port", webApp?.port],
			["mcp.edge.port", mcp?.edge?.port],
		];
		for (const [label, port] of taken) {
			if (port === loop.ingress.port) throw new Error(`loop.ingress.port must differ from ${label}`);
		}
	}
	for (const [index, contextId] of (phone?.deliveryHolds ?? []).entries()) {
		const targetId = contextId.split(":", 1)[0];
		if (!targetIds.has(targetId)) {
			throw new Error(`phone.deliveryHolds[${index}] must name a context owned by a configured target`);
		}
	}
	if (!gmail && targets.some((target) => target.gmailToolsOnly)) {
		throw new Error("targets cannot enable gmailToolsOnly when Gmail is not configured");
	}
	if (phone?.ingress && phone.ingress.port === integer(
		server.port,
		3099,
		"server.port",
		1024,
		65535,
	)) {
		throw new Error("phone.ingress.port must differ from server.port");
	}
	const serverPort = integer(server.port, 3099, "server.port", 1024, 65535);
	if (webApp?.port === serverPort) {
		throw new Error("webApp.port must differ from server.port");
	}
	if (webApp?.port === phone?.ingress?.port) {
		throw new Error("webApp.port must differ from phone.ingress.port");
	}
	if (mcp && mcp.edge.port === serverPort) {
		throw new Error("mcp.edge.port must differ from server.port");
	}
	if (mcp && webApp && mcp.edge.port === webApp.port) {
		throw new Error("mcp.edge.port must differ from webApp.port");
	}
	if (mcp && phone?.ingress && mcp.edge.port === phone.ingress.port) {
		throw new Error("mcp.edge.port must differ from phone.ingress.port");
	}

	const configuredPrincipals = knownPrincipals.map((candidate, index) => {
		const principalLabel = `routing.knownPrincipals[${index}]`;
		const principal = object(candidate, principalLabel);
		const projects = principal.projects === undefined ? [] : principal.projects;
		if (!Array.isArray(projects)) {
			throw new Error(`${principalLabel}.projects must be an array`);
		}
		return {
			email: normalizeAddress(principal.email, `${principalLabel}.email`),
			name: principal.name === undefined ? undefined : text(principal.name, `${principalLabel}.name`),
			targetId: principal.targetId === undefined
				? actorTarget
				: text(principal.targetId, `${principalLabel}.targetId`),
			projects: projects.map((rawProject, projectIndex) => {
				const projectLabel = `${principalLabel}.projects[${projectIndex}]`;
				const project = object(rawProject, projectLabel);
				const slug = text(project.slug, `${projectLabel}.slug`).toLowerCase();
				if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug) || slug === "intake") {
					throw new Error(`project slug ${slug} is invalid or reserved`);
				}
				const siteDeployments = siteDeploymentProjectConfigs(project, projectLabel);
				const siteFactory = siteFactoryConfig(project.siteFactory, `${projectLabel}.siteFactory`);
				if ((siteDeployments.length > 0 || siteFactory) && !sites) {
					throw new Error(`${projectLabel} Sites configuration requires top-level sites configuration`);
				}
				return {
					slug,
					name: text(project.name ?? project.slug, `${projectLabel}.name`),
					siteDeployments,
					siteFactory,
					// Preserve the original normalized field for single-site consumers.
					siteDeployment: siteDeployments.length === 1 ? siteDeployments[0] : undefined,
				};
			}),
		};
	});
	for (const [index, principal] of configuredPrincipals.entries()) {
		if (!targetIds.has(principal.targetId)) {
			throw new Error(`routing.knownPrincipals[${index}].targetId references unknown target ${principal.targetId}`);
		}
		if (targets.find((target) => target.id === principal.targetId)?.driver !== "oci") {
			throw new Error(`routing.knownPrincipals[${index}].targetId must reference an OCI target`);
		}
	}
	const configuredPhonePrincipals = knownPhonePrincipals.map((candidate, index) => {
		const principalLabel = `routing.knownPhonePrincipals[${index}]`;
		const principal = object(candidate, principalLabel);
		const siteDeployments = siteDeploymentProjectConfigs(principal, principalLabel);
		const siteFactory = siteFactoryConfig(principal.siteFactory, `${principalLabel}.siteFactory`);
		if ((siteDeployments.length > 0 || siteFactory) && !sites) {
			throw new Error(`${principalLabel} Sites configuration requires top-level sites configuration`);
		}
		return {
			phone: normalizePhoneAddress(principal.phone, `${principalLabel}.phone`),
			name: principal.name === undefined ? undefined : text(principal.name, `${principalLabel}.name`),
			targetId: principal.targetId === undefined
				? actorTarget
				: text(principal.targetId, `${principalLabel}.targetId`),
			model: principalModelConfig(principal.model, `${principalLabel}.model`, workersAi),
			siteDeployments,
			siteFactory,
			// Preserve the original normalized field for single-site consumers.
			siteDeployment: siteDeployments.length === 1 ? siteDeployments[0] : undefined,
		};
	});
	if (new Set(configuredPhonePrincipals.map((principal) => principal.phone)).size !== configuredPhonePrincipals.length) {
		throw new Error("routing.knownPhonePrincipals cannot repeat a phone number");
	}
	if (phone?.apiAgent) {
		if (!openAi) throw new Error("phone.apiAgent requires top-level openAi configuration");
		if (phone.apiAgent.maximumOutputTokens > openAi.maximumOutputTokens) {
			throw new Error("phone.apiAgent.maximumOutputTokens cannot exceed openAi.maximumOutputTokens");
		}
	}
	for (const [index, principal] of configuredPhonePrincipals.entries()) {
		if (!targetIds.has(principal.targetId)) {
			throw new Error(`routing.knownPhonePrincipals[${index}].targetId references unknown target ${principal.targetId}`);
		}
		if (targets.find((target) => target.id === principal.targetId)?.driver !== "oci") {
			throw new Error(`routing.knownPhonePrincipals[${index}].targetId must reference an OCI target`);
		}
	}
	if (scheduledWakes.webAppAccounts && !webApp) {
		throw new Error("scheduledWakes.webAppAccounts requires webApp");
	}
	if (webApp?.weeklyNotices && (scheduledWakes.mode !== "host" || !scheduledWakes.webAppAccounts)) {
		throw new Error("webApp.weeklyNotices requires scheduledWakes.webAppAccounts in host mode");
	}
	if (webApp) {
		const configuredEmails = new Set(configuredPrincipals.map((principal) => principal.email));
		const configuredPhones = new Set(configuredPhonePrincipals.map((principal) => principal.phone));
		const agents = new Map();
		for (const [index, binding] of webApp.accountBindings.entries()) {
			const label = `webApp.accountBindings[${index}]`;
			if (binding.principalEmail && !configuredEmails.has(binding.principalEmail)) {
				throw new Error(`${label}.principalEmail references unknown principal ${binding.principalEmail}`);
			}
			if (binding.principalPhone && !configuredPhones.has(binding.principalPhone)) {
				throw new Error(`${label}.principalPhone references unknown phone principal`);
			}
			if (!targetIds.has(binding.agent.targetId)) {
				throw new Error(`${label}.agent.targetId references unknown target ${binding.agent.targetId}`);
			}
			const selectedTarget = targets.find((target) => target.id === binding.agent.targetId);
			if (selectedTarget?.driver !== "oci") {
				throw new Error(`${label}.agent.targetId must reference an OCI target`);
			}
			if (!selectedTarget.agent) {
				throw new Error(`${label}.agent.targetId must reference a target with named agent identity`);
			}
			const bindingIdentity = {
				id: binding.agent.id,
				name: binding.agent.name,
				slug: binding.agent.slug,
				email: binding.agent.email,
			};
			if (JSON.stringify(bindingIdentity) !== JSON.stringify(selectedTarget.agent)) {
				throw new Error(`${label}.agent identity must match its target identity`);
			}
			const principal = binding.principalEmail
				? configuredPrincipals.find((candidate) => candidate.email === binding.principalEmail)
				: configuredPhonePrincipals.find((candidate) => candidate.phone === binding.principalPhone);
			// An email principal's own target is only where its mail goes by default;
			// web contexts are keyed by agent, so a crew may span other targets.
			// A phone relationship lives in exactly one target.
			if (binding.principalPhone && principal.targetId !== binding.agent.targetId) {
				throw new Error(`${label}.agent.targetId must match its principal target`);
			}
			const prior = agents.get(binding.agent.id);
			const identity = JSON.stringify(binding.agent);
			if (prior && prior !== identity) {
				throw new Error(`webApp agent ${binding.agent.id} has conflicting identity metadata`);
			}
			agents.set(binding.agent.id, identity);
		}
	}
	const siteFactories = configuredPrincipals.flatMap((principal) => (
		principal.projects
			.filter((project) => project.siteFactory)
			.map((project) => ({ email: principal.email, projectSlug: project.slug, ...project.siteFactory }))
	)).concat(configuredPhonePrincipals
		.filter((principal) => principal.siteFactory)
		.map((principal) => ({ phone: principal.phone, projectSlug: "intake", ...principal.siteFactory })));
	for (const key of ["customerId", "userId"]) {
		if (siteFactories.some((factory, index) => (
			siteFactories.findIndex((candidate) => candidate[key] === factory[key]) !== index
		))) {
			throw new Error(`each Sites factory ${key} must bind to exactly one principal/project`);
		}
	}
	const siteBindings = configuredPrincipals.flatMap((principal) => (
		principal.projects.flatMap((project) => project.siteDeployments.map((deployment) => ({
			email: principal.email,
			projectSlug: project.slug,
			...deployment,
		})))
	)).concat(configuredPhonePrincipals.flatMap((principal) => (
		principal.siteDeployments.map((deployment) => ({
			phone: principal.phone,
			projectSlug: "intake",
			...deployment,
		}))
	)));
	for (const binding of siteBindings) {
		if (binding.previewHostname && binding.previewHostname !== `${binding.siteSlug}.${sites.previewApex}`) {
			throw new Error("each Sites previewHostname must be the exact site slug under sites.previewApex");
		}
	}
	const duplicateSiteIds = siteBindings.filter((binding, index) => (
		siteBindings.findIndex((candidate) => candidate.siteId === binding.siteId) !== index
	));
	if (duplicateSiteIds.length > 0) {
		throw new Error("each sites deployment siteId must bind to exactly one principal/project");
	}
	const duplicateSiteSlugs = siteBindings.filter((binding, index) => (
		siteBindings.findIndex((candidate) => candidate.siteSlug === binding.siteSlug) !== index
	));
	if (duplicateSiteSlugs.length > 0) {
		throw new Error("each sites deployment siteSlug must bind to exactly one principal/project");
	}
	for (const key of ["grantId", "projectId"]) {
		if (siteBindings.some((binding, index) => (
			siteBindings.findIndex((candidate) => candidate[key] === binding[key]) !== index
		))) {
			throw new Error(`each sites deployment ${key} must bind to exactly one principal/project`);
		}
	}
	const operatorToken = envSecret(
		server.operatorTokenEnv,
		"server.operatorTokenEnv",
		environment,
	);
	if (Buffer.byteLength(operatorToken, "utf8") < 32) {
		throw new Error("server.operatorTokenEnv must contain at least 32 bytes");
	}

	return {
		path: resolve(path),
		company: {
			id: text(company.id, "company.id"),
			actor: text(company.actor, "company.actor"),
		},
		server: {
			host: loopbackHost(server.host, "127.0.0.1", "server.host"),
			port: serverPort,
			operatorToken,
		},
		state: {
			database: resolve(text(state.database, "state.database")),
			routingKeyFile: resolve(text(state.routingKeyFile, "state.routingKeyFile")),
		},
		gmail: gmail ? {
			account: gmailAccount,
			internalDomains,
			gogPath: resolve(text(gmail.gogPath ?? "/usr/local/bin/gog", "gmail.gogPath")),
			pollIntervalSeconds: integer(gmail.pollIntervalSeconds, 60, "gmail.pollIntervalSeconds", 15, 3600),
			overlapSeconds: integer(gmail.overlapSeconds, 900, "gmail.overlapSeconds", 60, 86400),
			alwaysTo,
			alwaysCc,
			contactRelays,
		} : undefined,
		scheduler: {
			maxConcurrent: integer(scheduler.maxConcurrent, 6, "scheduler.maxConcurrent", 1, 64),
			leaseSeconds: integer(scheduler.leaseSeconds, 60, "scheduler.leaseSeconds", 15, 600),
			turnLeaseSeconds: integer(scheduler.turnLeaseSeconds, 900, "scheduler.turnLeaseSeconds", 60, 7200),
			idleSeconds: integer(scheduler.idleSeconds, 300, "scheduler.idleSeconds", 30, 86400),
			tickSeconds: integer(scheduler.tickSeconds, 2, "scheduler.tickSeconds", 1, 60),
			maximumAttempts: integer(scheduler.maximumAttempts, 5, "scheduler.maximumAttempts", 1, 20),
			relationshipBurstWindowMs: integer(
				scheduler.relationshipBurstWindowMs,
				0,
				"scheduler.relationshipBurstWindowMs",
				0,
				5000,
			),
			relationshipBurstMaximumMessages: integer(
				scheduler.relationshipBurstMaximumMessages,
				10,
				"scheduler.relationshipBurstMaximumMessages",
				2,
				20,
			),
		},
		scheduledWakes,
		mattermost,
		rocketChat,
		zulip,
		phone,
		loop,
		metaContact,
		serviceMailbox: serviceMailbox ? {
			...serviceMailbox,
			grantsByContextId: new Map(serviceMailbox.grants.map((grant) => [grant.contextId, grant])),
		} : undefined,
		storeReader,
		webApp,
		mcp,
		openAi,
		workersAi,
		webChat,
		sites,
		routing: {
			actorTarget,
			knownPrincipals: configuredPrincipals,
			knownPhonePrincipals: configuredPhonePrincipals,
		},
		targets,
		targetsById: new Map(targets.map((target) => [target.id, target])),
	};
}
