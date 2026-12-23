import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebAdapter } from "../src/adapters/web.js";
import { runWithModelCredentialGate } from "../src/model-auth-gate.js";
import { postRunFailure } from "../src/run-failure.js";
import { ModelCredentialUnavailableError } from "../src/model-config.js";

let prompts = 0;
const unavailableBeforePrompt = await runWithModelCredentialGate({
	resolveCredential: async () => {
		throw new ModelCredentialUnavailableError("example-provider");
	},
	prompt: async () => {
		prompts++;
	},
});
assert.equal(unavailableBeforePrompt.status, "credential_unavailable");
assert.equal(prompts, 0, "an unavailable credential must prevent the model prompt");

const ready = await runWithModelCredentialGate({
	resolveCredential: async () => "ready",
	prompt: async () => {
		prompts++;
		return "done";
	},
});
assert.deepEqual(ready, { status: "prompted", value: "done" });
assert.equal(prompts, 1);

const expiredAtDispatch = await runWithModelCredentialGate({
	resolveCredential: async () => "ready",
	prompt: async () => {
		prompts++;
		throw new ModelCredentialUnavailableError("example-provider");
	},
});
assert.equal(expiredAtDispatch.status, "credential_unavailable");
assert.equal(prompts, 2);

await assert.rejects(
	runWithModelCredentialGate({
		resolveCredential: async () => "ready",
		prompt: async () => {
			throw new Error("ordinary model failure");
		},
	}),
	/ordinary model failure/,
);

const streamEvents: unknown[] = [];
const streamWriter = {
	errorSent: false,
	send(event: unknown) { streamEvents.push(event); },
};
const web = new WebAdapter({ workingDir: "/tmp/model-auth-gate-test" });
(web as any).surfaceRunError({
	stopReason: "error",
	errorMessage: "credential unavailable",
	failureKind: "model_credential_unavailable",
}, streamWriter);
assert.deepEqual(streamEvents, [], "web streams must fail quiet on model credential outages");
(web as any).surfaceRunError({
	stopReason: "error",
	errorMessage: "ordinary model failure",
}, streamWriter);
assert.deepEqual(streamEvents, [{ type: "error", message: "ordinary model failure" }]);

// A product app stream has one signed-in reader: it must learn that the run
// failed, whatever the cause, without any provider detail.
async function streamedErrors(channelId: string, result: Record<string, unknown>, emitted?: string, thrown?: string): Promise<unknown[]> {
	const workingDir = mkdtempSync(join(tmpdir(), "model-auth-gate-"));
	try {
		const adapter = new WebAdapter({ workingDir });
		adapter.setHandler({
			isRunning: () => false,
			resolvePendingInput: () => false,
			handleEvent: async (event: any, platform: any) => {
				if (emitted) platform.createContext(event, {}).emitContentBlock({ type: "error", message: emitted });
				if (thrown) await postRunFailure(platform, event.channel, thrown);
				return result;
			},
		} as any);
		const body = await new Promise<string>((resolve) => {
			const req = Object.assign(new EventEmitter(), { headers: { "content-type": "application/json" } });
			let written = "";
			adapter.dispatch(req as any, {
				writeHead() {},
				write(chunk: string) { written += chunk; },
				end() { resolve(written); },
			} as any);
			req.emit("data", Buffer.from(JSON.stringify({ message: "hello", channelId })));
			req.emit("end");
		});
		return body.split("\n\n")
			.filter((block) => block.startsWith("data: {"))
			.map((block) => JSON.parse(block.slice(6)))
			.filter((event) => event.type === "error" || event.type === "text");
	} finally {
		rmSync(workingDir, { recursive: true, force: true });
	}
}
const unavailable = { stopReason: "error", errorMessage: "No API key for example-provider", failureKind: "model_credential_unavailable" };
const failure = { stopReason: "error", errorMessage: "example-provider returned 500" };
const generic = [{ type: "error", message: "The agent could not finish this. Please try again." }];
assert.deepEqual(await streamedErrors("web-app:website", unavailable), generic);
assert.deepEqual(await streamedErrors("web-app:website", failure), generic);
assert.deepEqual(await streamedErrors("web-app:website", failure, "example-provider returned 500"), generic);
assert.deepEqual(await streamedErrors("web-app:website", failure, undefined, "internal detail"), generic, "a run that throws must not send its detail as text");
assert.deepEqual(await streamedErrors("web-app:website", { stopReason: "stop" }), []);
assert.deepEqual(await streamedErrors("web", unavailable), []);
assert.deepEqual(await streamedErrors("web", failure), [{ type: "error", message: "example-provider returned 500" }]);
assert.deepEqual(await streamedErrors("web", failure, undefined, "detail"), [
	{ type: "text", text: "⚠ Run failed: detail" },
	{ type: "error", message: "example-provider returned 500" },
]);
assert.doesNotMatch(readFileSync("src/host/node/cli.ts", "utf8"), /Run failed:/, "the run loop must report through postRunFailure");

const runnerSource = readFileSync("src/agent.ts", "utf8");
assert.match(
	runnerSource,
	/runState\.modelCredentialUnavailable[\s\S]+no user-visible runtime error posted/,
	"the runtime must not turn credential failures into provider messages",
);

console.log("model auth gate ok");
