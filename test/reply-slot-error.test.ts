import assert from "node:assert/strict";
import test from "node:test";
import { SSEWriter } from "../src/adapters/web.js";
import { replySlotErrorText } from "../src/reply-slot-error.js";

function sent(message: string, genericErrors: boolean): string {
	let output = "";
	const writer = new SSEWriter({ write: (chunk: string) => { output += chunk; } } as never, genericErrors);
	writer.send({ type: "error", message });
	return JSON.parse(output.slice("data: ".length)).message;
}

test("a reply that ran out of waiting time says so plainly, in every chat", () => {
	for (const limit of ["context", "customer", "global"]) {
		const error = `429 "openai_${limit}_concurrency_limited"`;
		for (const generic of [true, false]) {
			assert.match(sent(error, generic), /Ask me to continue in a minute/);
			assert.doesNotMatch(sent(error, generic), /openai|429/);
		}
	}
});

test("other failures keep their existing text", () => {
	assert.equal(replySlotErrorText('429 "openai_monthly_spend_cap_exhausted"'), undefined);
	assert.equal(sent("private detail", true), "The agent could not finish this. Please try again.");
	assert.equal(sent("run failed", false), "run failed");
});
