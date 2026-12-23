import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { readTranscriptSummary } from "../src/last-reply.mjs";
import { contextWorkspacePath } from "../src/runtime.mjs";

const CONTEXT = "operator:example-principal:website";
const line = (role, content, extra = {}) => JSON.stringify({
	type: "message",
	timestamp: "2026-01-02T03:04:05Z",
	message: { role, content, ...extra },
});
const say = (text, extra) => line("assistant", [{ type: "text", text }], extra);
const EMPTY = { lastReply: null, lastRunFailed: false, engine: null };
const lastReply = async (target) => (await readTranscriptSummary(target, CONTEXT)).lastReply;

async function withWorkspace(run) {
	const root = await mkdtemp(join(tmpdir(), "hostd-last-reply-"));
	const target = { id: "operator", contextsDirectory: join(root, "contexts") };
	const workspace = contextWorkspacePath(target, CONTEXT);
	await mkdir(join(workspace, "awareness"), { recursive: true });
	try {
		await run({ root, target, workspace, transcript: join(workspace, "awareness", "context.jsonl") });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test("returns the newest thing the agent actually said", async () => {
	await withWorkspace(async ({ target, transcript }) => {
		assert.deepEqual(await readTranscriptSummary(target, CONTEXT), EMPTY);
		await writeFile(transcript, [
			say("Older"),
			say("The site is live. Shall I announce it?", { provider: "openai", model: "example-model" }),
			line("user", [{ type: "text", text: "thanks" }]),
			line("assistant", [{ type: "thinking", thinking: "private reasoning" }, { type: "toolCall", name: "bash" }]),
			say("provider exploded", { stopReason: "error" }),
			"{ torn",
		].join("\n"));
		assert.deepEqual(await readTranscriptSummary(target, CONTEXT), {
			lastReply: {
				text: "The site is live. Shall I announce it?",
				at: "2026-01-02T03:04:05.000Z",
				truncated: false,
				ask: "Shall I announce it?", // The run that would have used the answer failed.
			},
			lastRunFailed: true,
			engine: { provider: "openai", model: "example-model" },
		});
	});
});

test("reports the closing question only while it is unanswered", async () => {
	await withWorkspace(async ({ target, transcript }) => {
		const ask = async (...lines) => {
			await writeFile(transcript, lines.join("\n"));
			return (await lastReply(target)).ask;
		};
		assert.equal(await ask(say("The quote is ready.\n\n**OK to send $1,800.50 to Casey?**")), "OK to send $1,800.50 to Casey?");
		assert.equal(await ask(say("Which day? I am free all week.")), "Which day?");
		assert.equal(await ask(say("See https://example.com/?page=2 for details.")), null);
		assert.equal(await ask(say("Ready?"), line("toolResult", [])), "Ready?");
		assert.equal(await ask(say("Ready?"), line("user", [{ type: "text", text: "Yes" }])), null);
		assert.equal(await ask(say("Ready?"), line("user", []), say("", { stopReason: "error" })), "Ready?");
		assert.equal(await ask(say("Ready?"), line("user", []), say("", { stopReason: "error" }), say("Done.")), null);
		assert.equal((await ask(say(`${"long ".repeat(200)}end?`))).length, 300);
	});
});

test("ignores engine names that are not short plain strings", async () => {
	await withWorkspace(async ({ target, transcript }) => {
		for (const extra of [{}, { provider: "openai" }, { provider: "<b>", model: "x" }, { provider: "a", model: "m".repeat(200) }]) {
			await writeFile(transcript, say("Done.", extra));
			assert.equal((await readTranscriptSummary(target, CONTEXT)).engine, null);
		}
	});
});

test("reads only the tail and bounds the text", async () => {
	await withWorkspace(async ({ target, transcript }) => {
		await writeFile(transcript, `${say("x".repeat(400 * 1024))}\n${say("y".repeat(5000))}\n`);
		const reply = await lastReply(target);
		assert.equal(reply.text, "y".repeat(600));
		assert.equal(reply.truncated, true);
	});
});

test("never follows a link out of the workspace", async () => {
	await withWorkspace(async ({ root, target, workspace, transcript }) => {
		const outside = join(root, "outside");
		await mkdir(outside);
		await writeFile(join(outside, "context.jsonl"), say("host secret"));
		await symlink(join(outside, "context.jsonl"), transcript);
		assert.deepEqual(await readTranscriptSummary(target, CONTEXT), EMPTY);

		await rm(dirname(transcript), { recursive: true });
		await symlink(outside, join(workspace, "awareness"));
		assert.deepEqual(await readTranscriptSummary(target, CONTEXT), EMPTY);
	});
});
