import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	currentHostDeliveryScope,
} from "../src/adapters/host-delivery-scope.js";
import { HeartbeatAdapter } from "../src/adapters/heartbeat.js";
import {
	ScheduledPromptWebhookIngress,
} from "../src/adapters/scheduled-prompt-webhook.js";
import { WebAdapter } from "../src/adapters/web.js";
import type { MomEvent, MomHandler, PlatformAdapter } from "../src/adapters/types.js";

async function waitFor(predicate: () => boolean | Promise<boolean>, message: string): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (await predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	assert.fail(message);
}

function adapter(onRun: (event: MomEvent) => Promise<void>): PlatformAdapter & { runScheduledEvent(event: MomEvent): Promise<void> } {
	return {
		name: "heartbeat",
		maxMessageLength: 100000,
		formatInstructions: "headless",
		start: async () => {},
		stop: async () => {},
		postMessage: async () => "1",
		updateMessage: async () => {},
		deleteMessage: async () => {},
		postInThread: async () => "1",
		uploadFile: async () => {},
		logToFile: () => {},
		logBotResponse: () => {},
		getUser: () => undefined,
		getChannel: (channelId) => channelId === "heartbeat" ? { id: "heartbeat", name: "heartbeat" } : undefined,
		getAllUsers: () => [],
		getAllChannels: () => [{ id: "heartbeat", name: "heartbeat" }],
		enqueueEvent: () => false,
		createContext: () => { throw new Error("not used"); },
		runScheduledEvent: onRun,
	};
}

function payload(idCharacter: string, overrides: Record<string, unknown> = {}) {
	return {
		deliveryId: `scheduled:${idCharacter.repeat(64)}`,
		hostContextId: "front-desk:example:intake",
		schedule: {
			filename: "example.json",
			generation: 1,
			canonicalSlotAt: "2026-06-01T00:00:00.000Z",
			fireAt: "2026-06-01T00:00:00.000Z",
		},
		event: {
			type: "one-shot",
			at: "2026-06-01T00:00:00.000Z",
			text: "review the exact scheduled task",
			channelId: "heartbeat",
		},
		...overrides,
	};
}

async function withServer(ingress: ScheduledPromptWebhookIngress, work: (base: string) => Promise<void>) {
	const server = createServer((req, res) => ingress.dispatch(req, res));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert(address && typeof address === "object");
	try {
		await work(`http://127.0.0.1:${address.port}`);
	} finally {
		await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
	}
}

const directory = await mkdtemp(join(tmpdir(), "scheduled-prompt-ingress-"));
let runs = 0;
let compactions = 0;
const storeChecks: MomEvent[] = [];
const heartbeat = adapter(async (event) => {
	runs++;
	assert.match(event.text, /^\[ATTENTION:example\.json:one-shot:/);
});
const handler = {
	isRunning: () => false,
	handleSlashCommand: async () => false,
	handleSteer: async () => {},
	handleStop: async () => {},
	resolvePendingInput: () => false,
	handleEvent: async () => {},
} satisfies MomHandler;

function makeIngress() {
	const ingress = new ScheduledPromptWebhookIngress({
		workingDir: directory,
		inboundToken: "exact-scheduled-token",
		hostContextId: "front-desk:example:intake",
		adapters: [heartbeat],
		onCompact: async () => { compactions++; },
		onWeeklyStoreCheck: async (event) => { storeChecks.push(event); },
	});
	ingress.setHandler(handler);
	return ingress;
}

try {
	await withServer(makeIngress(), async (base) => {
		const unauthorized = await fetch(base, {
			method: "POST",
			headers: { authorization: "Bearer broad-token", "content-type": "application/json" },
			body: JSON.stringify(payload("a")),
		});
		assert.equal(unauthorized.status, 401);

		const wrongContext = await fetch(base, {
			method: "POST",
			headers: { authorization: "Bearer exact-scheduled-token", "content-type": "application/json" },
			body: JSON.stringify(payload("b", { hostContextId: "front-desk:other:intake" })),
		});
		assert.equal(wrongContext.status, 400);

		const accepted = await fetch(base, {
			method: "POST",
			headers: { authorization: "Bearer exact-scheduled-token", "content-type": "application/json" },
			body: JSON.stringify(payload("c")),
		});
		assert.equal(accepted.status, 202);
		await waitFor(() => runs === 1, "scheduled run was not awaited");
	});

	await withServer(makeIngress(), async (base) => {
		const duplicate = await fetch(base, {
			method: "POST",
			headers: { authorization: "Bearer exact-scheduled-token", "content-type": "application/json" },
			body: JSON.stringify(payload("c")),
		});
		assert.equal(duplicate.status, 202);
		await new Promise((resolve) => setTimeout(resolve, 25));
		assert.equal(runs, 1, "restart-persistent delivery ledger suppresses duplicate work");

		const noOp = await fetch(base, {
			method: "POST",
			headers: { authorization: "Bearer exact-scheduled-token", "content-type": "application/json" },
			body: JSON.stringify(payload("d", {
				event: { type: "one-shot", at: "2026-06-01T00:00:00.000Z", text: "no side effect", action: "noop" },
			})),
		});
		assert.equal(noOp.status, 202);

		const compact = await fetch(base, {
			method: "POST",
			headers: { authorization: "Bearer exact-scheduled-token", "content-type": "application/json" },
			body: JSON.stringify(payload("e", {
				event: { type: "periodic", schedule: "0 10 * * *", timezone: "UTC", text: "compact", action: "compact" },
			})),
		});
		assert.equal(compact.status, 202);

		const storeCheck = (idCharacter: string, event: Record<string, unknown>) => fetch(base, {
			method: "POST",
			headers: { authorization: "Bearer exact-scheduled-token", "content-type": "application/json" },
			body: JSON.stringify(payload(idCharacter, { event: { text: "weekly", action: "weekly_store", ...event } })),
		});
		const weekly = { type: "periodic", schedule: "0 8 * * 1", timezone: "UTC", channelId: "web-app:website" };
		assert.equal((await storeCheck("9", { type: "one-shot", at: "2026-06-01T00:00:00.000Z" })).status, 400);
		assert.equal((await storeCheck("8", weekly)).status, 202);
		await waitFor(async () => {
			try {
				const lines = (await readFile(join(directory, "scheduled-inbound-deliveries.jsonl"), "utf8")).trim().split("\n");
				return lines.length === 4;
			} catch { return false; }
		}, "durable scheduled delivery receipts were not recorded");
		assert.equal(compactions, 1);
		assert.deepEqual(storeChecks.map(({ channel }) => channel), ["web-app:website"]);
		assert.equal(runs, 1, "no-op, compaction and the store check do not invoke a model run");
	});

	let scheduledPhoneScope: ReturnType<typeof currentHostDeliveryScope>;
	const phone = {
		...adapter(async () => {
			scheduledPhoneScope = currentHostDeliveryScope();
		}),
		name: "phone",
		getChannel: (channelId: string) => channelId === "phone-0123456789abcdef0123"
			? { id: channelId, name: "SMS •••• 0123" }
			: undefined,
	};
	const phoneIngress = new ScheduledPromptWebhookIngress({
		workingDir: directory,
		inboundToken: "exact-scheduled-token",
		hostContextId: "front-desk:example:intake",
		adapters: [phone],
	});
	phoneIngress.setHandler(handler);
	await withServer(phoneIngress, async (base) => {
		const scheduledPhone = await fetch(base, {
			method: "POST",
			headers: { authorization: "Bearer exact-scheduled-token", "content-type": "application/json" },
			body: JSON.stringify(payload("f", {
				event: {
					type: "periodic",
					schedule: "15 21 * * *",
					timezone: "America/Chicago",
					text: "send the exact nightly report once",
					channelId: "phone-0123456789abcdef0123",
					replyTarget: "phone-0123456789abcdef0123",
				},
			})),
		});
		assert.equal(scheduledPhone.status, 202);
		await waitFor(() => Boolean(scheduledPhoneScope), "scheduled phone scope was not established");
		assert.deepEqual(scheduledPhoneScope, {
			source: "hostd-scheduled-phone",
			eventId: `scheduled:${"f".repeat(64)}`,
			replyTarget: "phone-0123456789abcdef0123",
		});
		assert.equal(currentHostDeliveryScope(), undefined, "scheduled phone scope clears after the turn");
	});

	// The real web adapter, which lists no channels of its own.
	const web = new WebAdapter({ workingDir: directory });
	const webRuns: MomEvent[] = [];
	const statuses: string[] = [];
	const receiptServer = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => { body += chunk; });
		req.on("end", () => {
			statuses.push(JSON.parse(body).status);
			res.end("{}");
		});
	});
	await new Promise<void>((resolve) => receiptServer.listen(0, "127.0.0.1", resolve));
	const receiptAddress = receiptServer.address();
	assert(receiptAddress && typeof receiptAddress === "object");
	const hostReceipt = { url: `http://127.0.0.1:${receiptAddress.port}/`, token: "receipt", leaseToken: "lease" };
	const webIngress = new ScheduledPromptWebhookIngress({
		workingDir: directory,
		inboundToken: "exact-scheduled-token",
		hostContextId: "front-desk:example:intake",
		adapters: [heartbeat, web],
	});
	let stopReason = "stop";
	webIngress.setHandler({
		...handler,
		handleEvent: async (event, selected) => {
			assert.equal(selected, web);
			webRuns.push(event);
			return { stopReason };
		},
	});
	const routine = (idCharacter: string) => payload(idCharacter, {
		event: {
			type: "periodic",
			schedule: "0 8 * * 1-5",
			timezone: "America/Chicago",
			text: "check for new leads",
			channelId: "web-app:website",
			sourceEventType: "tinyfat_routine",
		},
		hostReceipt,
	});
	try {
		await withServer(webIngress, async (base) => {
			const send = (body: unknown) => fetch(base, {
				method: "POST",
				headers: { authorization: "Bearer exact-scheduled-token", "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			assert.equal((await send(routine("1"))).status, 202);
			await waitFor(() => statuses.length === 2, "web app routine was not delivered");
			assert.equal(webRuns[0].channel, "web-app:website");
			assert.deepEqual(statuses, ["running", "completed"]);

			stopReason = "error";
			assert.equal((await send(routine("2"))).status, 202);
			await waitFor(() => statuses.length === 4, "failed web app routine was not reported");
			assert.deepEqual(statuses.slice(2), ["running", "failed"], "a failed run is not recorded as completed");
			const ledger = await readFile(join(directory, "scheduled-inbound-deliveries.jsonl"), "utf8");
			assert.match(ledger, /scheduled:1{64}/);
			assert.doesNotMatch(ledger, /scheduled:2{64}/);
		});
	} finally {
		await new Promise((resolve) => receiptServer.close(resolve));
	}

	const heartbeatAdapter = new HeartbeatAdapter({ workingDir: directory });
	heartbeatAdapter.setHandler({ ...handler, handleEvent: async () => ({ stopReason: "error" }) });
	const heartbeatResult = await heartbeatAdapter.runScheduledEvent({
		type: "mention", channel: "heartbeat", user: "EVENT", text: "check", ts: "1",
	});
	assert.equal(heartbeatResult?.stopReason, "error", "a failed heartbeat reaches the ingress");
} finally {
	await rm(directory, { recursive: true, force: true });
}

console.log("scheduled prompt webhook ok");
