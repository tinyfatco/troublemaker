import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { contextWorkspacePath } from "./runtime.mjs";

const TAIL_BYTES = 256 * 1024;
const MAXIMUM_TEXT = 600;
const MAXIMUM_ASK = 300;
const ENGINE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
// Closing quotes, brackets and emphasis may follow the punctuation. A "?" inside a URL is not an ending.
const SENTENCE_END_RE = /[.!?](?=["'”’)\]*_]*(?:\s|$))|\n/g;

function conversationMessage(line) {
	let entry;
	try {
		entry = JSON.parse(line);
	} catch {
		return null;
	}
	const message = entry?.type === "message" ? entry.message : null;
	if (message?.role !== "assistant" && message?.role !== "user") return null;
	return { message, timestamp: entry.timestamp };
}

function messageText(message) {
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n\n")
		.trim();
}

function closingQuestion(text) {
	const tail = text.slice(-4096);
	let start = 0;
	let question = null;
	for (const match of tail.matchAll(SENTENCE_END_RE)) {
		if (match[0] === "?") question = tail.slice(start, match.index + 1);
		start = match.index + 1;
	}
	const cleaned = question?.replace(/^[\s"'”’)\]*_>#-]+/, "").replace(/\s+/g, " ");
	return cleaned ? Array.from(cleaned).slice(-MAXIMUM_ASK).join("") : null;
}

function messageEngine({ provider, model }) {
	return [provider, model].every((name) => typeof name === "string" && ENGINE_NAME_RE.test(name))
		? { provider, model }
		: null;
}

function summarize(lines) {
	const summary = { lastReply: null, lastRunFailed: false, engine: null };
	let newest;
	let newestAssistant;
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const candidate = conversationMessage(lines[index]);
		if (!candidate) continue;
		const { message, timestamp } = candidate;
		newest ??= message;
		if (message.role !== "assistant") continue;
		if (!newestAssistant) {
			newestAssistant = message;
			summary.lastRunFailed = message.stopReason === "error";
		}
		summary.engine ??= messageEngine(message);
		if (!summary.lastReply && message.stopReason !== "error") {
			const text = messageText(message);
			if (text) {
				const characters = Array.from(text);
				summary.lastReply = {
					text: characters.slice(0, MAXIMUM_TEXT).join(""),
					at: typeof timestamp === "string" && Number.isFinite(Date.parse(timestamp))
						? new Date(timestamp).toISOString()
						: null,
					truncated: characters.length > MAXIMUM_TEXT,
					// A run that failed never took the owner's answer, so the question still stands.
					ask: message === newest || summary.lastRunFailed ? closingQuestion(text) : null,
				};
			}
		}
		if (summary.lastReply && summary.engine) break;
	}
	return summary;
}

/**
 * What an agent last said and ran on, read from its transcript without waking it.
 *
 * The runtime can write anywhere in its workspace, so the transcript may be a
 * link to a host file or a FIFO. Only a regular file that really lives at the
 * expected path is read, and only its tail.
 */
export async function readTranscriptSummary(target, contextId) {
	let file;
	try {
		const workspace = await realpath(contextWorkspacePath(target, contextId));
		const expected = join(workspace, "awareness", "context.jsonl");
		file = await open(expected, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const info = await file.stat();
		if (!info.isFile() || info.nlink !== 1) return summarize([]);
		// O_NOFOLLOW guards the last component; this also covers a linked directory.
		if (await realpath(`/proc/self/fd/${file.fd}`) !== expected) return summarize([]);
		const length = Math.min(info.size, TAIL_BYTES);
		const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, info.size - length);
		const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
		if (info.size > length) lines.shift(); // Partial first line.
		return summarize(lines);
	} catch {
		// A new, moved or unreadable workspace just has nothing to show yet.
		return summarize([]);
	} finally {
		await file?.close().catch(() => {});
	}
}
