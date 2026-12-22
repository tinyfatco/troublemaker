/**
 * self_configure — let the agent change its own durable settings.
 *
 * This is intentionally narrower than arbitrary file editing. It exposes the
 * semantic settings users naturally ask an agent to change: model, thinking,
 * verbosity, Slack delivery/tool display, heartbeat/spontaneity cadence, and the
 * heartbeat checklist prompt.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import {
	DEFAULT_FOLLOW_UP_INTERVALS_MINUTES,
	MAX_DISCORD_TOOL_STREAM_WINDOW_MINUTES,
	MAX_FOLLOW_UP_INTERVAL_MINUTES,
	MAX_FOLLOW_UP_INTERVALS,
	MAX_SLACK_TOOL_STREAM_WINDOW_MINUTES,
	MIN_DISCORD_TOOL_STREAM_WINDOW_MINUTES,
	MIN_SLACK_TOOL_STREAM_WINDOW_MINUTES,
	isWorkingOutputTarget,
	MomSettingsManager,
	type DiscordToolStreamPresentation,
	type MomFollowUpSettings,
	type MomSpontaneitySettings,
	type MomWorkingOutputSettings,
	type SlackResponsePlacement,
	type SlackToolStreamPresentation,
	type TeamsResponsePlacement,
	type ToolStreamingMode,
	type VerbosityLevel,
	type VoiceWebhookInputMode,
	type WorkingOutputMode,
	type WorkingOutputTarget,
	isSlackChannelId,
} from "../context.js";
import { syncHeartbeatFromSpontaneity, type HeartbeatScheduleResult } from "../heartbeat-schedule.js";
import { cancelFollowUpSchedules, clearAllFollowUpSchedules, getFollowUpRuntimeStatus } from "../follow-ups.js";
import { refreshLiveModelCatalog } from "../model-catalog-refresh.js";
import { describeModelNotFound, findModel } from "../model-config.js";
import {
	DEFAULT_REALTIME_VOICE,
	normalizeRealtimeVoiceName,
	realtimeVoiceDescription,
} from "../realtime-voices.js";
import * as log from "../log.js";
import { normalizeVoiceWakeAliases } from "../voice-contract.js";

const THINKING_LEVEL_VALUES = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

const SELF_CONFIGURE_SETTINGS = new Set([
	"model",
	"thinking_level",
	"verbosity",
	"working_output",
	"mattermost.channel_attention",
	"teams.channel_attention",
	"slack.channel_attention",
	"teams.verbosity",
	"teams.response_placement",
	"teams.tool_streaming",
	"teams.tool_stream_presentation",
	"teams.tool_stream_window_minutes",
	"slack.verbosity",
	"slack.response_placement",
	"slack.tool_streaming",
	"slack.tool_stream_presentation",
	"slack.tool_stream_window_minutes",
	"slack.native_progress",
	"discord.tool_streaming",
	"discord.tool_stream_presentation",
	"discord.tool_stream_window_minutes",
	"follow_ups",
	"follow_ups.enabled",
	"follow_ups.preset",
	"follow_ups.intervals_minutes",
	"follow_ups.cancel",
	"spontaneity.enabled",
	"spontaneity.level",
	"spontaneity.intervalMinutes",
	"spontaneity.spontaneity",
	"spontaneity.quietHours.start",
	"spontaneity.quietHours.end",
	"spontaneity.timezone",
	"heartbeat.checklist",
	"computer.macos_auto_speech",
	"computer.mode",
	"voice.wake_aliases",
	"voice.webhook_input_mode",
	"voice",
	"realtime_voice",
	"realtime.voice",
]);

const SELF_CONFIGURE_ALIASES: Record<string, string> = {
	"computer.macosAutoSpeech": "computer.macos_auto_speech",
	"computer.auto_speech": "computer.macos_auto_speech",
	"computer.autoSpeech": "computer.macos_auto_speech",
	"macos_computer.auto_speech": "computer.macos_auto_speech",
	"voice": "realtime_voice",
	"voice.aliases": "voice.wake_aliases",
	"voice.wakeAliases": "voice.wake_aliases",
	"voice.webhookInputMode": "voice.webhook_input_mode",
	"voice.webhook_mode": "voice.webhook_input_mode",
	"voice.input_mode": "voice.webhook_input_mode",
	"voiceWebhookInputMode": "voice.webhook_input_mode",
	"wake_aliases": "voice.wake_aliases",
	"realtimeVoice": "realtime_voice",
	"realtime.voice": "realtime_voice",
	"verbose": "verbosity",
	"verbose.default": "verbosity",
	"workingOutput": "working_output",
	"working_messages": "working_output",
	"workingMessages": "working_output",
	"mattermost.channelAttention": "mattermost.channel_attention",
	"mattermost.attention": "mattermost.channel_attention",
	"teams.channelAttention": "teams.channel_attention",
	"teams.attention": "teams.channel_attention",
	"slack.channelAttention": "slack.channel_attention",
	"slack.attention": "slack.channel_attention",
	"slack.mentions_only": "slack.channel_attention",
	"slack.mentionsOnly": "slack.channel_attention",
	"teams.verbose": "teams.verbosity",
	"teams.responsePlacement": "teams.response_placement",
	"teams.toolStreaming": "teams.tool_streaming",
	"teams.toolStreamPresentation": "teams.tool_stream_presentation",
	"teams.tool_stream_layout": "teams.tool_stream_presentation",
	"teams.toolStreamLayout": "teams.tool_stream_presentation",
	"teams.toolStreamWindowMinutes": "teams.tool_stream_window_minutes",
	"teams.tool_stream_group_minutes": "teams.tool_stream_window_minutes",
	"teams.toolStreamGroupMinutes": "teams.tool_stream_window_minutes",
	"slack.verbose": "slack.verbosity",
	"slack.responsePlacement": "slack.response_placement",
	"slack.response_placement": "slack.response_placement",
	"slack.toolStreaming": "slack.tool_streaming",
	"slack.toolStreamPresentation": "slack.tool_stream_presentation",
	"slack.tool_stream_layout": "slack.tool_stream_presentation",
	"slack.toolStreamLayout": "slack.tool_stream_presentation",
	"slack.toolStreamWindowMinutes": "slack.tool_stream_window_minutes",
	"slack.tool_stream_group_minutes": "slack.tool_stream_window_minutes",
	"slack.toolStreamGroupMinutes": "slack.tool_stream_window_minutes",
	"slack.tool_stream_split_minutes": "slack.tool_stream_window_minutes",
	"slack.toolStreamSplitMinutes": "slack.tool_stream_window_minutes",
	"slack.nativeProgress": "slack.native_progress",
	"discord.toolStreaming": "discord.tool_streaming",
	"discord.toolStreamPresentation": "discord.tool_stream_presentation",
	"discord.tool_stream_layout": "discord.tool_stream_presentation",
	"discord.toolStreamLayout": "discord.tool_stream_presentation",
	"discord.toolStreamWindowMinutes": "discord.tool_stream_window_minutes",
	"discord.tool_stream_group_minutes": "discord.tool_stream_window_minutes",
	"discord.toolStreamGroupMinutes": "discord.tool_stream_window_minutes",
	"discord.tool_stream_split_minutes": "discord.tool_stream_window_minutes",
	"discord.toolStreamSplitMinutes": "discord.tool_stream_window_minutes",
	"native_progress": "slack.native_progress",
	"tool_streaming": "slack.tool_streaming",
	"toolStreaming": "slack.tool_streaming",
	"tool_stream_presentation": "slack.tool_stream_presentation",
	"toolStreamPresentation": "slack.tool_stream_presentation",
	"tool_stream_window_minutes": "slack.tool_stream_window_minutes",
	"toolStreamWindowMinutes": "slack.tool_stream_window_minutes",
	"followUps": "follow_ups",
	"followups": "follow_ups",
	"followUps.enabled": "follow_ups.enabled",
	"followups.enabled": "follow_ups.enabled",
	"followUps.preset": "follow_ups.preset",
	"followups.preset": "follow_ups.preset",
	"followUps.intervalsMinutes": "follow_ups.intervals_minutes",
	"followups.intervalsMinutes": "follow_ups.intervals_minutes",
	"follow_ups.intervalsMinutes": "follow_ups.intervals_minutes",
	"followUps.cancel": "follow_ups.cancel",
	"followups.cancel": "follow_ups.cancel",
};

interface SelfConfigureResult {
	changed: true;
	setting: string;
	previousValue: unknown;
	newValue: unknown;
	note: string;
	schedule?: HeartbeatScheduleResult;
	path?: string;
}

export interface SelfConfigureOptions {
	/** Resolve the active stable channel/DM when the model configures a target as "here". */
	resolveWorkingOutputTarget?: () => WorkingOutputTarget | undefined;
}

function loadSettingsRaw(workingDir: string): Record<string, unknown> {
	const settingsPath = join(workingDir, "settings.json");
	if (!existsSync(settingsPath)) return {};
	try {
		return JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
	} catch {
		return {};
	}
}

function saveSettingsRaw(workingDir: string, settings: Record<string, unknown>): void {
	const settingsPath = join(workingDir, "settings.json");
	writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf-8");
}

function parseBoolean(value: unknown, setting: string): boolean {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (normalized === "true" || normalized === "on" || normalized === "yes") return true;
		if (normalized === "false" || normalized === "off" || normalized === "no") return false;
	}
	throw new Error(`${setting} must be true or false.`);
}

function parseNumber(value: unknown, setting: string): number {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	throw new Error(`${setting} must be a number.`);
}

function parseString(value: unknown, setting: string): string {
	if (typeof value === "string") return value;
	throw new Error(`${setting} must be a string.`);
}

function configureModel(workingDir: string, value: unknown): SelfConfigureResult {
	const query = parseString(value, "model").trim();
	if (!query) throw new Error("model must be a non-empty string.");
	const match = findModel(query, workingDir);
	if (!match) throw new Error(describeModelNotFound(query, workingDir));

	const settings = loadSettingsRaw(workingDir);
	const previousValue = settings.defaultProvider && settings.defaultModel
		? `${String(settings.defaultProvider)}/${String(settings.defaultModel)}`
		: settings.model ?? null;

	settings.defaultProvider = match.provider;
	settings.defaultModel = match.id;
	delete settings.model;
	saveSettingsRaw(workingDir, settings);

	return {
		changed: true,
		setting: "model",
		previousValue,
		newValue: `${match.provider}/${match.id}`,
		note: "Model takes effect on the next model resolution.",
	};
}

function configureThinkingLevel(workingDir: string, value: unknown): SelfConfigureResult {
	const level = parseString(value, "thinking_level").trim().toLowerCase();
	if (!(THINKING_LEVEL_VALUES as readonly string[]).includes(level)) {
		throw new Error(`thinking_level must be one of: ${THINKING_LEVEL_VALUES.join(", ")}`);
	}

	const settings = loadSettingsRaw(workingDir);
	const previousValue = settings.thinking_level ?? settings.defaultThinkingLevel ?? "off";
	settings.thinking_level = level;
	settings.defaultThinkingLevel = level;
	saveSettingsRaw(workingDir, settings);

	return {
		changed: true,
		setting: "thinking_level",
		previousValue,
		newValue: level,
		note: "Thinking level takes effect on the next model turn.",
	};
}

function parseVerbosity(value: unknown): VerbosityLevel {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase().replace(/_/g, "-");
		if (["true", "on", "yes", "verbose", "full"].includes(normalized)) return true;
		if (["false", "off", "no", "final-only", "quiet"].includes(normalized)) return false;
		if (["messages-only", "messages only"].includes(normalized)) return "messages-only";
	}
	throw new Error('verbosity must be true, false, or "messages-only".');
}

function configureVerbosity(workingDir: string, value: unknown): SelfConfigureResult {
	const manager = new MomSettingsManager(workingDir);
	const previousValue = manager.getVerboseDefault();
	const newValue = parseVerbosity(value);
	manager.setVerboseDefault(newValue);
	return {
		changed: true,
		setting: "verbosity",
		previousValue,
		newValue,
		note: "Verbosity takes effect on the next turn. false keeps final responses but suppresses working output.",
	};
}

function configureSlackVerbosity(workingDir: string, value: unknown): SelfConfigureResult {
	const manager = new MomSettingsManager(workingDir);
	const previousValue = manager.getPlatformVerboseOverride("slack") ?? manager.getVerboseDefault();
	const newValue = parseVerbosity(value);
	manager.setPlatformVerbose("slack", newValue);
	return {
		changed: true,
		setting: "slack.verbosity",
		previousValue,
		newValue,
		note: "Slack verbosity takes effect on the next Slack turn without changing other platforms.",
	};
}

function configureTeamsVerbosity(workingDir: string, value: unknown): SelfConfigureResult {
	const manager = new MomSettingsManager(workingDir);
	const previousValue = manager.getPlatformVerboseOverride("teams") ?? manager.getVerboseDefault();
	const newValue = parseVerbosity(value);
	manager.setPlatformVerbose("teams", newValue);
	return {
		changed: true,
		setting: "teams.verbosity",
		previousValue,
		newValue,
		note: "Microsoft Teams verbosity takes effect on the next Teams turn without changing other platforms.",
	};
}

function parseSlackResponsePlacement(value: unknown): SlackResponsePlacement {
	const normalized = parseString(value, "slack.response_placement").trim().toLowerCase().replace(/_/g, "-");
	if (["thread", "inbound-thread", "subthread", "reply"].includes(normalized)) return "thread";
	if (["channel", "new-channel-message", "new-message", "top-level"].includes(normalized)) return "channel";
	throw new Error('slack.response_placement must be "thread" or "channel".');
}

function configureSlackResponsePlacement(workingDir: string, value: unknown): SelfConfigureResult {
	const manager = new MomSettingsManager(workingDir);
	const previousValue = manager.getSlackResponsePlacement();
	const newValue = parseSlackResponsePlacement(value);
	manager.setSlackResponsePlacement(newValue);
	return {
		changed: true,
		setting: "slack.response_placement",
		previousValue,
		newValue,
		note: newValue === "thread"
			? "Slack working state and reply delivery will use the inbound thread on the next turn."
			: "Slack working state and reply delivery will both use new top-level channel messages on the next turn.",
	};
}

function configureTeamsResponsePlacement(workingDir: string, value: unknown): SelfConfigureResult {
	const manager = new MomSettingsManager(workingDir);
	const previousValue = manager.getTeamsResponsePlacement();
	const normalized = parseString(value, "teams.response_placement").trim().toLowerCase().replace(/_/g, "-");
	let newValue: TeamsResponsePlacement;
	if (["thread", "inbound-thread", "subthread", "reply"].includes(normalized)) newValue = "thread";
	else if (["channel", "new-channel-message", "new-message", "top-level"].includes(normalized)) newValue = "channel";
	else throw new Error('teams.response_placement must be "thread" or "channel".');
	manager.setTeamsResponsePlacement(newValue);
	return {
		changed: true,
		setting: "teams.response_placement",
		previousValue,
		newValue,
		note: newValue === "thread"
			? "Microsoft Teams working state and reply delivery will use the inbound channel thread on the next turn."
			: "Microsoft Teams working state and reply delivery will use top-level channel messages on the next turn.",
	};
}

function parseToolStreamingMode(value: unknown, setting: string): ToolStreamingMode {
	const normalized = parseString(value, setting).trim().toLowerCase().replace(/_/g, "-");
	if (["off", "none", "quiet", "false"].includes(normalized)) return "off";
	if (["important", "selected", "selective", "on", "true"].includes(normalized)) return "important";
	if (["all", "everything"].includes(normalized)) return "all";
	throw new Error(`${setting} must be "off", "important", or "all".`);
}

function configureSlackToolStreaming(workingDir: string, value: unknown): SelfConfigureResult {
	const manager = new MomSettingsManager(workingDir);
	const previousValue = manager.getSlackToolStreaming();
	const newValue = parseToolStreamingMode(value, "slack.tool_streaming");
	manager.setSlackToolStreaming(newValue);
	return {
		changed: true,
		setting: "slack.tool_streaming",
		previousValue,
		newValue,
		note: newValue === "off"
			? "Slack tool labels are quiet on the next turn."
			: newValue === "important"
				? "On the next Slack turn, only safe tool labels explicitly marked show: true will surface."
				: "On the next Slack turn, every safe tool label will surface; raw arguments and results still follow the verbosity boundary.",
	};
}

function configureTeamsToolStreaming(workingDir: string, value: unknown): SelfConfigureResult {
	const manager = new MomSettingsManager(workingDir);
	const previousValue = manager.getTeamsToolStreaming();
	const newValue = parseToolStreamingMode(value, "teams.tool_streaming");
	manager.setTeamsToolStreaming(newValue);
	return {
		changed: true,
		setting: "teams.tool_streaming",
		previousValue,
		newValue,
		note: newValue === "off"
			? "Microsoft Teams tool labels are quiet on the next turn."
			: newValue === "important"
				? "On the next Teams turn, only safe tool labels explicitly marked show: true will surface."
				: "On the next Teams turn, every safe tool label will surface; raw arguments and results remain internal.",
	};
}

function parseToolStreamPresentation(value: unknown, setting: string): SlackToolStreamPresentation {
	const normalized = parseString(value, setting).trim().toLowerCase().replace(/_/g, "-");
	if (["split", "batched", "segmented", "interleaved", "grouped", "chronological", "rollover"].includes(normalized)) return "split";
	if (["condensed", "compact", "edited", "single", "single-message", "one-message"].includes(normalized)) return "condensed";
	throw new Error(`${setting} must be "split" or "condensed".`);
}

function configureSlackToolStreamPresentation(workingDir: string, value: unknown): SelfConfigureResult {
	const manager = new MomSettingsManager(workingDir);
	const previousValue = manager.getSlackToolStreamPresentation();
	const newValue = parseToolStreamPresentation(value, "slack.tool_stream_presentation");
	manager.setSlackToolStreamPresentation(newValue);
	return {
		changed: true,
		setting: "slack.tool_stream_presentation",
		previousValue,
		newValue,
		note: newValue === "condensed"
			? "On the next Slack turn, tool progress will stay in one edited working message even across deliberate sends."
			: `On the next Slack turn, tool progress will edit one working message for each rolling ${manager.getSlackToolStreamWindowMinutes()}-minute window and start a fresh message after a deliberate send to the active conversation. New messages are created only when real tool events arrive.`,
	};
}

function configureTeamsToolStreamPresentation(workingDir: string, value: unknown): SelfConfigureResult {
	const manager = new MomSettingsManager(workingDir);
	const previousValue = manager.getTeamsToolStreamPresentation();
	const newValue = parseToolStreamPresentation(value, "teams.tool_stream_presentation");
	manager.setTeamsToolStreamPresentation(newValue);
	return {
		changed: true,
		setting: "teams.tool_stream_presentation",
		previousValue,
		newValue,
		note: newValue === "condensed"
			? "On the next Teams turn, tool progress will stay in one edited working message."
			: `On the next Teams turn, tool progress will edit one working message for each rolling ${manager.getTeamsToolStreamWindowMinutes()}-minute window.`,
	};
}

function configureSlackToolStreamWindowMinutes(workingDir: string, value: unknown): SelfConfigureResult {
	const manager = new MomSettingsManager(workingDir);
	const previousValue = manager.getSlackToolStreamWindowMinutes();
	const parsed = parseNumber(value, "slack.tool_stream_window_minutes");
	if (!Number.isInteger(parsed) || parsed < MIN_SLACK_TOOL_STREAM_WINDOW_MINUTES || parsed > MAX_SLACK_TOOL_STREAM_WINDOW_MINUTES) {
		throw new Error(`slack.tool_stream_window_minutes must be an integer from ${MIN_SLACK_TOOL_STREAM_WINDOW_MINUTES} to ${MAX_SLACK_TOOL_STREAM_WINDOW_MINUTES}.`);
	}
	manager.setSlackToolStreamWindowMinutes(parsed);
	return {
		changed: true,
		setting: "slack.tool_stream_window_minutes",
		previousValue,
		newValue: parsed,
		note: `On the next split Slack turn, each edited working message will cover a rolling ${parsed}-minute window. The first real tool event after that window opens a fresh message.`,
	};
}

function configureTeamsToolStreamWindowMinutes(workingDir: string, value: unknown): SelfConfigureResult {
	const manager = new MomSettingsManager(workingDir);
	const previousValue = manager.getTeamsToolStreamWindowMinutes();
	const parsed = parseNumber(value, "teams.tool_stream_window_minutes");
	if (!Number.isInteger(parsed) || parsed < MIN_SLACK_TOOL_STREAM_WINDOW_MINUTES || parsed > MAX_SLACK_TOOL_STREAM_WINDOW_MINUTES) {
		throw new Error(`teams.tool_stream_window_minutes must be an integer from ${MIN_SLACK_TOOL_STREAM_WINDOW_MINUTES} to ${MAX_SLACK_TOOL_STREAM_WINDOW_MINUTES}.`);
	}
	manager.setTeamsToolStreamWindowMinutes(parsed);
	return {
		changed: true,
		setting: "teams.tool_stream_window_minutes",
		previousValue,
		newValue: parsed,
		note: `On the next split Teams turn, each edited working message will cover a rolling ${parsed}-minute window.`,
	};
}

function parseWorkingOutputMode(value: unknown): WorkingOutputMode {
	const normalized = parseString(value, "working_output.mode").trim().toLowerCase().replace(/_/g, "-");
	if (["off", "none", "hidden", "quiet", "disabled"].includes(normalized)) return "off";
	if (["follow", "where-tagged", "where-contacted", "current", "dynamic"].includes(normalized)) return "follow";
	if (["fixed", "specific", "pinned", "destination"].includes(normalized)) return "fixed";
	throw new Error('working_output.mode must be "off", "follow", or "fixed".');
}

function resolveWorkingOutputTarget(value: unknown, options: SelfConfigureOptions): WorkingOutputTarget {
	if (typeof value === "string") {
		const target = value.trim();
		if (target.toLowerCase() === "here") {
			const current = options.resolveWorkingOutputTarget?.();
			if (!current) throw new Error('working_output target "here" requires an active Slack, Mattermost, Rocket.Chat, or Zulip channel turn, or an active Microsoft Teams conversation.');
			return current;
		}
		const direct = { platform: "slack" as const, channelId: target };
		if (isWorkingOutputTarget(direct)) return direct;
	}
	if (isWorkingOutputTarget(value)) return { ...value };
	throw new Error("working_output fixed target must be 'here', a Slack C/G/D channel or DM ID, {platform:'teams', channelId:'<conversation ID>'}, {platform:'mattermost', channelId:'<26-character ID>'}, {platform:'rocket-chat', channelId:'<room ID>'}, or {platform:'zulip', channelId:'<numeric channel ID or dm:user IDs>'}.");
}

function workingOutputSnapshot(manager: MomSettingsManager, policy = manager.getWorkingOutput()): Record<string, unknown> {
	return {
		...policy,
		toolStreaming: manager.getSlackToolStreaming(),
		presentation: manager.getSlackToolStreamPresentation(),
		windowMinutes: manager.getSlackToolStreamWindowMinutes(),
	};
}

function configureWorkingOutput(
	workingDir: string,
	value: unknown,
	options: SelfConfigureOptions,
): SelfConfigureResult {
	const manager = new MomSettingsManager(workingDir);
	const previousValue = workingOutputSnapshot(manager);
	let request: Record<string, unknown>;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		request = normalized === "here" ? { mode: "fixed", target: "here" } : { mode: value };
	} else if (value && typeof value === "object" && !Array.isArray(value)) {
		request = value as Record<string, unknown>;
	} else {
		throw new Error("working_output must be a mode string or configuration object.");
	}

	const mode = parseWorkingOutputMode(request.mode ?? (request.target !== undefined ? "fixed" : "follow"));
	const policy: MomWorkingOutputSettings = mode === "fixed"
		? { mode, target: resolveWorkingOutputTarget(request.target, options) }
		: { mode };
	const slackPatch: NonNullable<Parameters<MomSettingsManager["setWorkingOutput"]>[1]> = {};

	if (mode !== "off") {
		if (request.toolStreaming !== undefined) {
			slackPatch.toolStreaming = parseToolStreamingMode(request.toolStreaming, "working_output.toolStreaming");
		} else if (manager.getSlackToolStreaming() === "off") {
			// An explicit request to show working output should not remain invisibly
			// defeated by an older platform-level off setting.
			slackPatch.toolStreaming = "all";
		}
		if (request.presentation !== undefined) {
			slackPatch.toolStreamPresentation = parseToolStreamPresentation(
				request.presentation,
				"working_output.presentation",
			);
		}
		if (request.windowMinutes !== undefined) {
			const minutes = parseNumber(request.windowMinutes, "working_output.windowMinutes");
			if (!Number.isInteger(minutes) || minutes < MIN_SLACK_TOOL_STREAM_WINDOW_MINUTES || minutes > MAX_SLACK_TOOL_STREAM_WINDOW_MINUTES) {
				throw new Error(`working_output.windowMinutes must be an integer from ${MIN_SLACK_TOOL_STREAM_WINDOW_MINUTES} to ${MAX_SLACK_TOOL_STREAM_WINDOW_MINUTES}.`);
			}
			slackPatch.toolStreamWindowMinutes = minutes;
			slackPatch.toolStreamPresentation ??= "split";
		}
	}

	const configured = manager.setWorkingOutput(policy, slackPatch);
	const newValue = workingOutputSnapshot(manager, configured);
	const note = mode === "off"
		? "External working messages are disabled from the next turn; messages-only delivery is unchanged."
		: mode === "follow"
			? "From the next turn, working labels follow the supported channel, thread, or DM where the agent is contacted."
			: `From the next turn, working labels from every turn go to the configured ${
				configured.target?.platform === "teams"
					? "Microsoft Teams conversation"
					: configured.target?.platform === "mattermost"
						? "Mattermost channel"
					: configured.target?.platform === "rocket-chat"
						? "Rocket.Chat room"
						: configured.target?.platform === "zulip"
							? "Zulip customer channel"
						: `Slack ${configured.target?.channelId.startsWith("D") ? "DM" : "channel"}`
			}.`;
	return {
		changed: true,
		setting: "working_output",
		previousValue,
		newValue,
		note,
	};
}

function parseMattermostChannelAttention(value: unknown): "ambient" | "mentions-only" {
	const normalized = parseString(value, "mattermost.channel_attention.mode")
		.trim()
		.toLowerCase()
		.replace(/_/g, "-");
	if (["ambient", "watch", "observe", "on", "enabled"].includes(normalized)) return "ambient";
	if (["mentions-only", "mention-only", "ignore", "ignored", "off", "muted", "mute"].includes(normalized)) {
		return "mentions-only";
	}
	throw new Error('mattermost.channel_attention mode must be "ambient" or "mentions-only".');
}

function configureMattermostChannelAttention(
	workingDir: string,
	value: unknown,
	options: SelfConfigureOptions,
): SelfConfigureResult {
	const request = value && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: { mode: value, channel: "here" };
	const mode = parseMattermostChannelAttention(request.mode);
	let channelId: string;
	if (request.channel === undefined || (typeof request.channel === "string" && request.channel.trim().toLowerCase() === "here")) {
		const current = options.resolveWorkingOutputTarget?.();
		if (!current || current.platform !== "mattermost") {
			throw new Error('mattermost.channel_attention channel "here" requires an active Mattermost channel turn.');
		}
		channelId = current.channelId;
	} else {
		channelId = parseString(request.channel, "mattermost.channel_attention.channel").trim();
		if (!/^[a-z0-9]{26}$/.test(channelId)) {
			throw new Error("mattermost.channel_attention channel must be 'here' or a valid 26-character Mattermost channel ID.");
		}
	}
	const manager = new MomSettingsManager(workingDir);
	const previousValue = {
		channelId,
		mode: manager.getMattermostChannelAttention(channelId),
	};
	manager.setMattermostChannelAttention(channelId, mode);
	return {
		changed: true,
		setting: "mattermost.channel_attention",
		previousValue,
		newValue: { channelId, mode },
		note: mode === "mentions-only"
			? "Ordinary posts in this channel remain logged and readable, but no longer schedule ambient evaluation. Direct @mentions still wake the agent."
			: "Ordinary posts in this channel will again participate in ambient evaluation; direct @mentions continue to wake the agent.",
	};
}

function configureTeamsChannelAttention(
	workingDir: string,
	value: unknown,
	options: SelfConfigureOptions,
): SelfConfigureResult {
	const request = value && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: { mode: value, channel: "here" };
	const normalized = parseString(request.mode, "teams.channel_attention.mode").trim().toLowerCase().replace(/_/g, "-");
	const mode = ["ambient", "watch", "observe", "on", "enabled"].includes(normalized)
		? "ambient" as const
		: ["mentions-only", "mention-only", "ignore", "off", "muted", "mute"].includes(normalized)
			? "mentions-only" as const
			: null;
	if (!mode) throw new Error('teams.channel_attention mode must be "ambient" or "mentions-only".');
	let channelId: string;
	if (request.channel === undefined || (typeof request.channel === "string" && request.channel.trim().toLowerCase() === "here")) {
		const current = options.resolveWorkingOutputTarget?.();
		if (!current || current.platform !== "teams") {
			throw new Error('teams.channel_attention channel "here" requires an active Microsoft Teams turn.');
		}
		channelId = current.channelId;
	} else {
		channelId = parseString(request.channel, "teams.channel_attention.channel").trim();
		if (!channelId || channelId.length > 2048) throw new Error("teams.channel_attention channel must be 'here' or a valid Teams conversation ID.");
	}
	const manager = new MomSettingsManager(workingDir);
	const previousValue = { channelId, mode: manager.getTeamsChannelAttention(channelId) };
	manager.setTeamsChannelAttention(channelId, mode);
	return {
		changed: true,
		setting: "teams.channel_attention",
		previousValue,
		newValue: { channelId, mode },
		note: mode === "mentions-only"
			? "Ordinary channel posts remain logged and readable but no longer schedule ambient evaluation; direct mentions still wake the agent."
			: "Ordinary channel posts will again participate in ambient evaluation; direct mentions continue to wake the agent.",
	};
}

function configureSlackChannelAttention(
	workingDir: string,
	value: unknown,
	options: SelfConfigureOptions,
): SelfConfigureResult {
	const request = value && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: { mode: value, channel: "here" };
	const normalized = parseString(request.mode, "slack.channel_attention.mode").trim().toLowerCase().replace(/_/g, "-");
	const mode = ["ambient", "watch", "observe", "on", "enabled"].includes(normalized)
		? "ambient" as const
		: ["mentions-only", "mention-only", "ignore", "ignored", "off", "muted", "mute"].includes(normalized)
			? "mentions-only" as const
			: null;
	if (!mode) throw new Error('slack.channel_attention mode must be "ambient" or "mentions-only".');
	const manager = new MomSettingsManager(workingDir);
	const channelRequest = typeof request.channel === "string" ? request.channel.trim() : request.channel;
	const note = mode === "mentions-only"
		? "Ordinary Slack posts remain logged and readable but no longer schedule ambient evaluation; @mentions, @here/@channel, and DMs still wake the agent."
		: "Ordinary Slack posts will again participate in ambient evaluation; @mentions and DMs continue to wake the agent.";
	if (typeof channelRequest === "string" && ["all", "*", "everywhere", "workspace"].includes(channelRequest.toLowerCase())) {
		const previousValue = {
			channel: "all",
			mode: manager.getSlackMentionsOnlyAllChannels() ? "mentions-only" : "ambient",
			mentionsOnlyChannelIds: manager.getSlackMentionsOnlyChannelIds(),
		};
		manager.setSlackAllChannelsAttention(mode);
		return {
			changed: true,
			setting: "slack.channel_attention",
			previousValue,
			newValue: { channel: "all", mode },
			note: mode === "ambient"
				? `${note} Per-channel mentions-only entries were cleared.`
				: note,
		};
	}
	let channelId: string;
	if (channelRequest === undefined || (typeof channelRequest === "string" && channelRequest.toLowerCase() === "here")) {
		const current = options.resolveWorkingOutputTarget?.();
		if (!current || current.platform !== "slack") {
			throw new Error('slack.channel_attention channel "here" requires an active Slack channel turn; otherwise pass a C/G channel ID or "all".');
		}
		channelId = current.channelId;
	} else {
		channelId = parseString(channelRequest, "slack.channel_attention.channel").trim();
	}
	if (channelId.startsWith("D")) {
		throw new Error("slack.channel_attention does not apply to DMs; DMs are always directly addressed.");
	}
	if (!isSlackChannelId(channelId)) {
		throw new Error("slack.channel_attention channel must be 'here', 'all', or a valid Slack C/G channel ID.");
	}
	const previousValue = { channelId, mode: manager.getSlackChannelAttention(channelId) };
	manager.setSlackChannelAttention(channelId, mode);
	const effective = manager.getSlackChannelAttention(channelId);
	return {
		changed: true,
		setting: "slack.channel_attention",
		previousValue,
		newValue: { channelId, mode: effective },
		note: mode === "ambient" && effective === "mentions-only"
			? "This channel left the per-channel mentions-only list, but workspace-wide Slack mentions-only is still on; set channel 'all' to ambient to resume ambient evaluation."
			: note,
	};
}

function configureDiscordToolStreaming(workingDir: string, value: unknown): SelfConfigureResult {
	const manager = new MomSettingsManager(workingDir);
	const previousValue = manager.getDiscordToolStreaming();
	const newValue = parseToolStreamingMode(value, "discord.tool_streaming");
	manager.setDiscordToolStreaming(newValue);
	return {
		changed: true,
		setting: "discord.tool_streaming",
		previousValue,
		newValue,
		note: newValue === "off"
			? "Discord tool labels are quiet on the next turn."
			: newValue === "important"
				? "On the next Discord turn, only safe tool labels explicitly marked show: true will surface."
				: "On the next Discord turn, every safe tool label will surface; raw arguments and results still follow the verbosity boundary.",
	};
}

function configureDiscordToolStreamPresentation(workingDir: string, value: unknown): SelfConfigureResult {
	const manager = new MomSettingsManager(workingDir);
	const previousValue = manager.getDiscordToolStreamPresentation();
	const newValue = parseToolStreamPresentation(value, "discord.tool_stream_presentation") as DiscordToolStreamPresentation;
	manager.setDiscordToolStreamPresentation(newValue);
	return {
		changed: true,
		setting: "discord.tool_stream_presentation",
		previousValue,
		newValue,
		note: newValue === "condensed"
			? "On the next Discord turn, tool progress will stay in one edited working message."
			: `On the next Discord turn, tool progress will edit one working message for each rolling ${manager.getDiscordToolStreamWindowMinutes()}-minute window. New messages are created only when real tool events arrive.`,
	};
}

function configureDiscordToolStreamWindowMinutes(workingDir: string, value: unknown): SelfConfigureResult {
	const manager = new MomSettingsManager(workingDir);
	const previousValue = manager.getDiscordToolStreamWindowMinutes();
	const parsed = parseNumber(value, "discord.tool_stream_window_minutes");
	if (!Number.isInteger(parsed) || parsed < MIN_DISCORD_TOOL_STREAM_WINDOW_MINUTES || parsed > MAX_DISCORD_TOOL_STREAM_WINDOW_MINUTES) {
		throw new Error(`discord.tool_stream_window_minutes must be an integer from ${MIN_DISCORD_TOOL_STREAM_WINDOW_MINUTES} to ${MAX_DISCORD_TOOL_STREAM_WINDOW_MINUTES}.`);
	}
	manager.setDiscordToolStreamWindowMinutes(parsed);
	return {
		changed: true,
		setting: "discord.tool_stream_window_minutes",
		previousValue,
		newValue: parsed,
		note: `On the next split Discord turn, each edited working message will cover a rolling ${parsed}-minute window. The first real tool event after that window opens a fresh message.`,
	};
}

function configureSlackNativeProgress(workingDir: string, value: unknown): SelfConfigureResult {
	const manager = new MomSettingsManager(workingDir);
	const previousValue = manager.getSlackNativeProgress();
	const newValue = parseBoolean(value, "slack.native_progress");
	manager.setSlackNativeProgress(newValue);
	return {
		changed: true,
		setting: "slack.native_progress",
		previousValue,
		newValue,
		note: newValue
			? "Slack will use native streaming task cards for selected tool progress on eligible direct turns, with message fallback."
			: "Slack will use the existing edited-message progress renderer.",
	};
}

function parseFollowUpIntervals(value: unknown, setting: string): number[] {
	const raw = typeof value === "string"
		? value.split(",").map((entry) => Number(entry.trim()))
		: value;
	if (!Array.isArray(raw) || raw.length === 0) {
		throw new Error(`${setting} must be a non-empty array or comma-separated list of minute values.`);
	}
	const parsed = raw.map((entry) => parseNumber(entry, setting));
	if (parsed.some((entry) => !Number.isInteger(entry) || entry < 1 || entry > MAX_FOLLOW_UP_INTERVAL_MINUTES)) {
		throw new Error(`${setting} values must be whole minutes from 1 to ${MAX_FOLLOW_UP_INTERVAL_MINUTES}.`);
	}
	const unique = Array.from(new Set(parsed)).sort((a, b) => a - b);
	if (unique.length > MAX_FOLLOW_UP_INTERVALS) {
		throw new Error(`${setting} supports at most ${MAX_FOLLOW_UP_INTERVALS} checkpoints.`);
	}
	return unique;
}

function parseFollowUpPreset(value: unknown): "default" | "custom" | "off" {
	const normalized = parseString(value, "follow_ups.preset").trim().toLowerCase().replace(/_/g, "-");
	if (["default", "natural", "standard", "on", "enabled"].includes(normalized)) return "default";
	if (["custom", "manual"].includes(normalized)) return "custom";
	if (["off", "disabled", "none"].includes(normalized)) return "off";
	throw new Error('follow_ups.preset must be "default", "custom", or "off".');
}

function configureFollowUps(workingDir: string, setting: string, value: unknown): SelfConfigureResult {
	if (setting === "follow_ups.cancel") {
		if (!parseBoolean(value, setting)) throw new Error("follow_ups.cancel must be true to confirm cancellation.");
		const previousValue = cancelFollowUpSchedules(workingDir);
		const newValue = getFollowUpRuntimeStatus(workingDir);
		return {
			changed: true,
			setting,
			previousValue,
			newValue,
			note: "Current follow-up sequences were cancelled without changing the enabled preset or intervals.",
		};
	}

	const manager = new MomSettingsManager(workingDir);
	const previousValue = manager.getFollowUpSettings();
	let next: MomFollowUpSettings = { ...previousValue, intervalsMinutes: [...previousValue.intervalsMinutes] };

	if (setting === "follow_ups.enabled") {
		next.enabled = parseBoolean(value, setting);
	} else if (setting === "follow_ups.preset") {
		const preset = parseFollowUpPreset(value);
		if (preset === "off") {
			next.enabled = false;
		} else if (preset === "default") {
			next = { enabled: true, preset: "default", intervalsMinutes: [...DEFAULT_FOLLOW_UP_INTERVALS_MINUTES] };
		} else {
			next = { ...next, enabled: true, preset: "custom" };
		}
	} else if (setting === "follow_ups.intervals_minutes") {
		next = {
			enabled: true,
			preset: "custom",
			intervalsMinutes: parseFollowUpIntervals(value, setting),
		};
	} else if (setting === "follow_ups") {
		if (typeof value === "string") {
			const preset = parseFollowUpPreset(value);
			if (preset === "off") next.enabled = false;
			else if (preset === "default") next = { enabled: true, preset: "default", intervalsMinutes: [...DEFAULT_FOLLOW_UP_INTERVALS_MINUTES] };
			else next = { ...next, enabled: true, preset: "custom" };
		} else if (Array.isArray(value)) {
			next = { enabled: true, preset: "custom", intervalsMinutes: parseFollowUpIntervals(value, setting) };
		} else if (value && typeof value === "object") {
			const request = value as Record<string, unknown>;
			const requestedPreset = request.preset === undefined ? undefined : parseFollowUpPreset(request.preset);
			if (requestedPreset === "default") {
				next = { enabled: true, preset: "default", intervalsMinutes: [...DEFAULT_FOLLOW_UP_INTERVALS_MINUTES] };
			} else if (requestedPreset === "off") {
				next.enabled = false;
			} else if (requestedPreset === "custom") {
				next = { ...next, enabled: true, preset: "custom" };
			}
			const intervals = request.intervalsMinutes ?? request.intervals_minutes ?? request.intervals;
			if (intervals !== undefined) {
				next.intervalsMinutes = parseFollowUpIntervals(intervals, "follow_ups.intervals_minutes");
				next.preset = "custom";
				next.enabled = true;
			}
			if (request.enabled !== undefined) next.enabled = parseBoolean(request.enabled, "follow_ups.enabled");
		} else {
			throw new Error("follow_ups must be a preset string, minute array, or configuration object.");
		}
	} else {
		throw new Error(`Unsupported follow-up setting: ${setting}`);
	}

	const newValue = manager.setFollowUps(next);
	// A configuration change must never leave old checkpoints live. The next
	// eligible completed canonical wake starts a fresh global sequence.
	clearAllFollowUpSchedules(workingDir);
	return {
		changed: true,
		setting,
		previousValue,
		newValue,
		note: newValue.enabled
			? `Natural follow-up checks are enabled at ${newValue.intervalsMinutes.join(", ")} minute(s) after the next eligible completed wake.`
			: "Natural follow-up checks are disabled and all pending checkpoints were cancelled.",
	};
}

function configureSpontaneity(workingDir: string, setting: string, value: unknown): SelfConfigureResult {
	const manager = new MomSettingsManager(workingDir);
	const previous = manager.getSpontaneitySettings();
	const patch: Partial<MomSpontaneitySettings> = {};
	let previousValue: unknown;
	let newValue: unknown = value;

	if (setting === "spontaneity.enabled") {
		previousValue = previous.enabled;
		patch.enabled = parseBoolean(value, setting);
		newValue = patch.enabled;
	} else if (setting === "spontaneity.level") {
		const level = parseNumber(value, setting);
		if (!Number.isInteger(level) || level < 1 || level > 5) {
			throw new Error("spontaneity.level must be an integer from 1 to 5.");
		}
		previousValue = previous.level;
		patch.level = level as 1 | 2 | 3 | 4 | 5;
		newValue = level;
	} else if (setting === "spontaneity.intervalMinutes") {
		const minutes = parseNumber(value, setting);
		if (minutes <= 0) throw new Error("spontaneity.intervalMinutes must be positive.");
		previousValue = previous.intervalMinutes;
		patch.intervalMinutes = minutes;
		newValue = minutes;
	} else if (setting === "spontaneity.spontaneity") {
		const spontaneity = parseNumber(value, setting);
		if (spontaneity < 0 || spontaneity > 1) {
			throw new Error("spontaneity.spontaneity must be between 0 and 1.");
		}
		previousValue = previous.spontaneity;
		patch.spontaneity = spontaneity;
		newValue = spontaneity;
	} else if (setting === "spontaneity.quietHours.start") {
		const start = parseString(value, setting);
		previousValue = previous.quietHours.start;
		patch.quietHours = { ...previous.quietHours, start };
		newValue = start;
	} else if (setting === "spontaneity.quietHours.end") {
		const end = parseString(value, setting);
		previousValue = previous.quietHours.end;
		patch.quietHours = { ...previous.quietHours, end };
		newValue = end;
	} else if (setting === "spontaneity.timezone") {
		const timezone = parseString(value, setting);
		previousValue = previous.timezone ?? null;
		patch.timezone = timezone;
		newValue = timezone;
	} else {
		throw new Error(`Unsupported spontaneity setting: ${setting}`);
	}

	const merged = manager.setSpontaneity(patch);
	const schedule = syncHeartbeatFromSpontaneity(workingDir, merged);

	return {
		changed: true,
		setting,
		previousValue,
		newValue,
		schedule,
		note: "Heartbeat schedule was resynced.",
	};
}

function configureHeartbeatChecklist(workingDir: string, value: unknown): SelfConfigureResult {
	const checklist = parseString(value, "heartbeat.checklist");
	const path = join(workingDir, "HEARTBEAT.md");
	const previousValue = existsSync(path) ? readFileSync(path, "utf-8") : null;
	writeFileSync(path, checklist, "utf-8");
	return {
		changed: true,
		setting: "heartbeat.checklist",
		previousValue,
		newValue: checklist,
		path: "HEARTBEAT.md",
		note: checklist.trim() ? "Heartbeat checklist updated." : "Heartbeat checklist cleared; heartbeat runs will be skipped.",
	};
}

function configureVoiceWakeAliases(workingDir: string, value: unknown): SelfConfigureResult {
	if (typeof value !== "string" && !Array.isArray(value)) {
		throw new Error("voice.wake_aliases must be a comma-separated string or an array of strings.");
	}
	if (Array.isArray(value) && value.some((entry) => typeof entry !== "string")) {
		throw new Error("voice.wake_aliases entries must be strings.");
	}
	const aliases = normalizeVoiceWakeAliases(value);
	const settings = loadSettingsRaw(workingDir);
	const previousVoice = settings.voice && typeof settings.voice === "object" && !Array.isArray(settings.voice)
		? settings.voice as Record<string, unknown>
		: {};
	const previousValue = normalizeVoiceWakeAliases(previousVoice.aliases);
	settings.voice = { ...previousVoice, aliases };
	saveSettingsRaw(workingDir, settings);
	return {
		changed: true,
		setting: "voice.wake_aliases",
		previousValue,
		newValue: aliases,
		note: aliases.length > 0
			? "Wake aliases apply to newly opened voice transports; the IDENTITY.md Name remains the primary wake name."
			: "Wake aliases cleared; the IDENTITY.md Name remains the primary wake name.",
	};
}

function configureVoiceWebhookInputMode(workingDir: string, value: unknown): SelfConfigureResult {
	const normalized = parseString(value, "voice.webhook_input_mode")
		.trim()
		.toLowerCase()
		.replace(/_/g, "-");
	let newValue: VoiceWebhookInputMode;
	if (["interrupt", "preempt", "restart", "replace"].includes(normalized)) {
		newValue = "interrupt";
	} else if (["steer", "steer-in", "soft-steer", "append"].includes(normalized)) {
		newValue = "steer";
	} else {
		throw new Error('voice.webhook_input_mode must be "interrupt" or "steer".');
	}

	const manager = new MomSettingsManager(workingDir);
	const previousValue = manager.getVoiceWebhookInputMode();
	manager.setVoiceWebhookInputMode(newValue);
	return {
		changed: true,
		setting: "voice.webhook_input_mode",
		previousValue,
		newValue,
		note: newValue === "steer"
			? "Busy voice webhook transcripts will steer the active model turn when possible and otherwise queue without aborting active work."
			: "Busy voice webhook transcripts will interrupt the active run and restart from the newest input.",
	};
}

function configureRealtimeVoice(workingDir: string, value: unknown): SelfConfigureResult {
	const query = parseString(value, "realtime_voice").trim();
	const voice = normalizeRealtimeVoiceName(query);
	if (!voice) throw new Error(`Unknown Realtime voice: ${query || JSON.stringify(value)}. Use /voice list to see available voices.`);

	const settings = loadSettingsRaw(workingDir);
	const previousValue = normalizeRealtimeVoiceName(settings.realtimeVoice) || DEFAULT_REALTIME_VOICE;
	settings.realtimeVoice = voice;
	saveSettingsRaw(workingDir, settings);

	const description = realtimeVoiceDescription(voice);
	return {
		changed: true,
		setting: "realtime_voice",
		previousValue,
		newValue: voice,
		note: `Realtime voice changes apply to the next voice session.${description ? ` ${description}` : ""}`,
	};
}

function configureMacOSComputerAutoSpeech(workingDir: string, value: unknown): SelfConfigureResult {
	const enabled = parseBoolean(value, "computer.macos_auto_speech");
	const settings = loadSettingsRaw(workingDir);
	const previousComputer = settings.computer && typeof settings.computer === "object" && !Array.isArray(settings.computer)
		? settings.computer as Record<string, unknown>
		: {};
	const previousValue = typeof previousComputer.macosAutoSpeech === "boolean"
		? previousComputer.macosAutoSpeech
		: true;
	settings.computer = {
		...previousComputer,
		macosAutoSpeech: enabled,
	};
	saveSettingsRaw(workingDir, settings);

	return {
		changed: true,
		setting: "computer.macos_auto_speech",
		previousValue,
		newValue: enabled,
		note: enabled
			? "macOS Computer will automatically speak assistant responses after its next preference refresh. Other clients, channels, Realtime voice, and explicit speech are unchanged."
			: "macOS Computer will keep rendering assistant responses but will not speak them automatically after its next preference refresh. Other clients, channels, Realtime voice, and explicit speech are unchanged.",
	};
}

function configureComputerMode(workingDir: string, value: unknown): SelfConfigureResult {
	const mode = parseString(value, "computer.mode").trim();
	if (mode !== "cua" && mode !== "codex-mcp" && mode !== "off") {
		throw new Error("computer.mode must be one of: cua, codex-mcp, off");
	}
	const settings = loadSettingsRaw(workingDir);
	const previousValue = typeof settings.computerMode === "string" ? settings.computerMode : "off";
	settings.computerMode = mode;
	saveSettingsRaw(workingDir, settings);
	const override = process.env.TROUBLEMAKER_COMPUTER_MODE?.trim();
	return {
		changed: true, setting: "computer.mode", previousValue, newValue: mode,
		note: override
			? `Saved ${mode}, but the active TROUBLEMAKER_COMPUTER_MODE host override (${override}) remains authoritative after restart until the administrator removes it. Tool surfaces do not hot-reload.`
			: "The exclusive computer backend selection takes effect after the Troublemaker runtime restarts; it does not hot-reload the current tool surface.",
	};
}

export function applySelfConfiguration(
	workingDir: string,
	setting: string,
	value: unknown,
	options: SelfConfigureOptions = {},
): SelfConfigureResult {
	const target = SELF_CONFIGURE_ALIASES[setting] ?? setting;
	if (!SELF_CONFIGURE_SETTINGS.has(target)) {
		throw new Error(`Unknown self_configure setting: ${setting}. Supported settings: ${Array.from(SELF_CONFIGURE_SETTINGS).join(", ")}`);
	}
	if (target === "model") return configureModel(workingDir, value);
	if (target === "thinking_level") return configureThinkingLevel(workingDir, value);
	if (target === "verbosity") return configureVerbosity(workingDir, value);
	if (target === "working_output") return configureWorkingOutput(workingDir, value, options);
	if (target === "mattermost.channel_attention") return configureMattermostChannelAttention(workingDir, value, options);
	if (target === "teams.channel_attention") return configureTeamsChannelAttention(workingDir, value, options);
	if (target === "slack.channel_attention") return configureSlackChannelAttention(workingDir, value, options);
	if (target === "teams.verbosity") return configureTeamsVerbosity(workingDir, value);
	if (target === "teams.response_placement") return configureTeamsResponsePlacement(workingDir, value);
	if (target === "teams.tool_streaming") return configureTeamsToolStreaming(workingDir, value);
	if (target === "teams.tool_stream_presentation") return configureTeamsToolStreamPresentation(workingDir, value);
	if (target === "teams.tool_stream_window_minutes") return configureTeamsToolStreamWindowMinutes(workingDir, value);
	if (target === "slack.verbosity") return configureSlackVerbosity(workingDir, value);
	if (target === "slack.response_placement") return configureSlackResponsePlacement(workingDir, value);
	if (target === "slack.tool_streaming") return configureSlackToolStreaming(workingDir, value);
	if (target === "slack.tool_stream_presentation") return configureSlackToolStreamPresentation(workingDir, value);
	if (target === "slack.tool_stream_window_minutes") return configureSlackToolStreamWindowMinutes(workingDir, value);
	if (target === "slack.native_progress") return configureSlackNativeProgress(workingDir, value);
	if (target === "discord.tool_streaming") return configureDiscordToolStreaming(workingDir, value);
	if (target === "discord.tool_stream_presentation") return configureDiscordToolStreamPresentation(workingDir, value);
	if (target === "discord.tool_stream_window_minutes") return configureDiscordToolStreamWindowMinutes(workingDir, value);
	if (target === "follow_ups" || target.startsWith("follow_ups.")) return configureFollowUps(workingDir, target, value);
	if (target.startsWith("spontaneity.")) return configureSpontaneity(workingDir, target, value);
	if (target === "heartbeat.checklist") return configureHeartbeatChecklist(workingDir, value);
	if (target === "voice.wake_aliases") return configureVoiceWakeAliases(workingDir, value);
	if (target === "voice.webhook_input_mode") return configureVoiceWebhookInputMode(workingDir, value);
	if (target === "computer.macos_auto_speech") return configureMacOSComputerAutoSpeech(workingDir, value);
	if (target === "computer.mode") return configureComputerMode(workingDir, value);
	if (target === "realtime_voice") return configureRealtimeVoice(workingDir, value);
	throw new Error(`Unsupported self_configure setting: ${setting}`);
}

function formatResult(result: SelfConfigureResult): string {
	const lines = [
		`Configured ${result.setting}.`,
		`Previous: ${JSON.stringify(result.previousValue)}`,
		`New: ${JSON.stringify(result.newValue)}`,
		result.note,
	];
	if (result.schedule) {
		lines.push(`Schedule: ${result.schedule.enabled ? result.schedule.schedule : "disabled"}`);
	}
	return lines.join("\n");
}

export function createSelfConfigureTool(workingDir: string, options: SelfConfigureOptions = {}): AgentTool<any> {
	const schema = Type.Object({
		label: Type.String({ description: "Brief description of the setting change" }),
		show: Type.Optional(Type.Boolean({ description: "Surface this safe label only when it is a meaningful progress milestone. Default false." })),
		setting: Type.String({
			description:
				"Setting to change. Supported: model, thinking_level, verbosity, working_output, teams.channel_attention, slack.channel_attention, teams.verbosity, teams.response_placement, teams.tool_streaming, teams.tool_stream_presentation, teams.tool_stream_window_minutes, mattermost.channel_attention, slack.verbosity, slack.response_placement, slack.tool_streaming, slack.tool_stream_presentation, slack.tool_stream_window_minutes, slack.native_progress, " +
				"discord.tool_streaming, discord.tool_stream_presentation, discord.tool_stream_window_minutes, " +
				"follow_ups, follow_ups.enabled, follow_ups.preset, follow_ups.intervals_minutes, follow_ups.cancel, " +
				"spontaneity.enabled, spontaneity.level, spontaneity.intervalMinutes, spontaneity.spontaneity, " +
				"spontaneity.quietHours.start, spontaneity.quietHours.end, spontaneity.timezone, " +
				"heartbeat.checklist, computer.mode (cua, codex-mcp, or off; restart required), computer.macos_auto_speech, voice.wake_aliases, voice.webhook_input_mode, voice/realtime_voice.",
		}),
		value: Type.Any({ description: "New value. Booleans/numbers may be passed as native JSON values or strings." }),
	});

	return {
		name: "self_configure",
		label: "self_configure",
		description:
			"Use computer.mode with exactly cua, codex-mcp, or off to select one exclusive computer tool surface. It persists the sole selector and requires a runtime restart; an administrator environment override remains authoritative. " +
			"Change your own durable configuration when the user explicitly asks you to adjust model, thinking, verbosity, working-output routing, Microsoft Teams, Slack, or Mattermost channel attention, coherent Teams or Slack turn placement, selective Teams, Slack, or Discord tool streaming, tool-stream grouping, native Slack progress cards, natural follow-up checkpoints, the macOS Computer client’s automatic-speech preference, voice webhook routing, voice wake aliases, Realtime voice, heartbeat/spontaneity, or heartbeat checklist settings. Use computer.macos_auto_speech only for an explicit request to enable or disable automatic assistant speech in macOS Computer; this client preference never invokes the runtime speak tool or changes iPhone, Watch, CallMe, Realtime voice, manual speech, or another channel. Use working_output with {mode:'off'} to hide external working labels, {mode:'follow'} to show them wherever you are contacted, or {mode:'fixed', target:'here'} to send labels from every turn to the current stable Microsoft Teams, Slack, Rocket.Chat, Mattermost, or Zulip channel/DM. A fixed explicit target may instead be {platform:'teams', channelId:'<conversation ID>'}, {platform:'slack', channelId:'C/G/D...'}, {platform:'rocket-chat', channelId:'<room ID>'}, {platform:'mattermost', channelId:'<26-character ID>'}, or {platform:'zulip', channelId:'<channel ID or dm:user IDs>'}. Include windowMinutes:1-60 to select split presentation and its rolling window. Working-output routing never changes messages-only user delivery. Use teams.channel_attention, slack.channel_attention, or mattermost.channel_attention with {mode:'mentions-only', channel:'here'} to stop ambient evaluation while keeping direct mentions and read_thread access; slack.channel_attention also accepts channel:'all' for every Slack channel. Use teams.response_placement or slack.response_placement to choose inbound threads (the default) or top-level channel delivery; use the platform tool_streaming, tool_stream_presentation, and tool_stream_window_minutes settings to control progress. Slack native_progress controls native task cards. voice.webhook_input_mode chooses interrupt (the default) or steer for busy webhook transcripts. Use follow_ups with preset 'default' for enabled 1/3/5/10-minute natural checks, set follow_ups.intervals_minutes to a custom list, or set follow_ups.cancel to true to cancel current sequences without disabling the preset. " +
			"This writes settings.json or HEARTBEAT.md and is not for arbitrary file edits, secrets, or user-visible messaging. " +
			"After using it, briefly tell the user what changed if the current channel expects a reply.",
		parameters: schema,
		execute: async (_toolCallId: string, params: unknown) => {
			const { setting, value } = params as { label?: string; setting?: string; value?: unknown };
			if (!setting || typeof setting !== "string") {
				throw new Error("self_configure requires a setting.");
			}
			if (value === undefined) {
				throw new Error("self_configure requires a value.");
			}
			const target = SELF_CONFIGURE_ALIASES[setting] ?? setting;
			if (target === "model") await refreshLiveModelCatalog(workingDir, { query: value });

			const result = applySelfConfiguration(workingDir, setting, value, options);
			log.logInfo(`[self_configure] ${setting} -> ${JSON.stringify(result.newValue)}`);
			return {
				content: [{ type: "text" as const, text: formatResult(result) }],
				details: undefined,
			};
		},
	};
}
