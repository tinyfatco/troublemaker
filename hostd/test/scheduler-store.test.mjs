import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RuntimeManager } from "../src/runtime.mjs";
import { EventScheduler } from "../src/scheduler.mjs";
import { HostStore } from "../src/store.mjs";

function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "troublemaker-hostd-scheduler-"));
	const store = new HostStore(join(directory, "state.sqlite"));
	const contexts = ["operator:one:intake", "operator:two:intake"];
	for (const [index, id] of contexts.entries()) {
		store.createContext({
			id,
			targetId: "operator",
			driver: "oci",
			runtimeName: `runtime-${index}`,
			port: 32000 + index,
		});
	}
	return {
		store,
		contexts,
		close() {
			store.close();
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

function enqueue(store, id, contextId, sequence) {
	return store.upsertEvent({
		id,
		source: "gmail",
		providerMessageId: `message-${sequence}`,
		providerThreadId: `thread-${sequence}`,
		principalHash: `principal-${sequence}`,
		targetId: "operator",
		contextId,
		payload: { sequence },
	});
}

async function waitFor(predicate, message) {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (predicate()) return;
		await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
	}
	assert.fail(message);
}

test("leases distinct contexts concurrently and appends ordered steers to a running context", () => {
	const subject = fixture();
	try {
		enqueue(subject.store, "event-one", subject.contexts[0], 1);
		enqueue(subject.store, "event-two", subject.contexts[0], 2);
		enqueue(subject.store, "event-three", subject.contexts[1], 3);
		enqueue(subject.store, "event-four", subject.contexts[0], 4);

		const first = subject.store.claimNextEvent({ maximumActiveContexts: 2 });
		assert.equal(first.id, "event-one");
		assert.equal(first.deliveryMode, "turn");
		const second = subject.store.claimNextEvent({ maximumActiveContexts: 2 });
		assert.equal(second.id, "event-three", "a leased delivery blocks only its own context");
		assert.equal(subject.store.claimNextEvent({ maximumActiveContexts: 2 }), null);

		subject.store.acceptEvent(first.id, first.leaseToken);
		subject.store.heartbeatEvent(first.id, first.leaseToken);
		const firstSteer = subject.store.claimNextEvent({ maximumActiveContexts: 2 });
		assert.equal(firstSteer.id, "event-two");
		assert.equal(firstSteer.deliveryMode, "steer");
		assert.equal(
			subject.store.claimNextEvent({ maximumActiveContexts: 2 }),
			null,
			"only one same-context delivery may be in transport at a time",
		);

		subject.store.acceptEvent(firstSteer.id, firstSteer.leaseToken);
		subject.store.heartbeatEvent(firstSteer.id, firstSteer.leaseToken);
		const secondSteer = subject.store.claimNextEvent({ maximumActiveContexts: 2 });
		assert.equal(secondSteer.id, "event-four");
		assert.equal(secondSteer.deliveryMode, "steer");
		assert.equal(subject.store.countActiveContexts(), 2);
		assert.equal(subject.store.countActiveEvents(), 4);
		assert.deepEqual(
			{
				activeContexts: subject.store.status(3).activeContexts,
				activeEvents: subject.store.status(3).activeEvents,
				availableSlots: subject.store.status(3).availableSlots,
			},
			{ activeContexts: 2, activeEvents: 4, availableSlots: 1 },
			"capacity reporting counts resident contexts, not batched event receipts",
		);
	} finally {
		subject.close();
	}
});

test("running-context steers do not consume another context slot", () => {
	const subject = fixture();
	try {
		enqueue(subject.store, "event-one", subject.contexts[0], 1);
		enqueue(subject.store, "event-two", subject.contexts[0], 2);
		enqueue(subject.store, "event-three", subject.contexts[1], 3);

		const first = subject.store.claimNextEvent({ maximumActiveContexts: 1 });
		subject.store.acceptEvent(first.id, first.leaseToken);
		subject.store.heartbeatEvent(first.id, first.leaseToken);

		const steer = subject.store.claimNextEvent({ maximumActiveContexts: 1 });
		assert.equal(steer.id, "event-two");
		assert.equal(steer.deliveryMode, "steer");
		assert.equal(
			subject.store.claimNextEvent({ maximumActiveContexts: 1 }),
			null,
			"a new context remains capped while the active context accepts batched steering",
		);
	} finally {
		subject.close();
	}
});

test("a running receipt opens the same-context Pi steering lane", async () => {
	const subject = fixture();
	try {
		enqueue(subject.store, "event-one", subject.contexts[0], 1);
		enqueue(subject.store, "event-two", subject.contexts[0], 2);
		const delivered = [];
		const scheduler = new EventScheduler({
			config: {
				scheduler: {
					maxConcurrent: 1,
					leaseSeconds: 60,
					turnLeaseSeconds: 900,
					maximumAttempts: 5,
				},
			},
			store: subject.store,
			runtime: {
				reconcile: async () => {},
				reapIdle: async () => {},
				acceptEvent: async (event) => {
					delivered.push(event);
				},
			},
		});

		await scheduler.start();
		await waitFor(
			() => subject.store.getEvent("event-one")?.status === "accepted",
			"first event was not accepted",
		);
		assert.equal(delivered.length, 1);
		assert.equal(subject.store.getEvent("event-two").status, "queued");

		const first = subject.store.getEvent("event-one");
		scheduler.receipt(first.id, first.leaseToken, "running");
		await waitFor(() => delivered.length === 2, "same-context steer was not delivered");
		assert.equal(delivered[1].id, "event-two");
		assert.equal(delivered[1].deliveryMode, "steer");
		await waitFor(
			() => subject.store.getEvent("event-two")?.status === "accepted",
			"steering event was not accepted",
		);
	} finally {
		subject.close();
	}
});

test("completion receipts are fenced by their lease token", () => {
	const subject = fixture();
	try {
		enqueue(subject.store, "event-fenced", subject.contexts[0], 1);
		const event = subject.store.claimNextEvent();
		subject.store.completeEvent(event.id, "wrong-token");
		assert.equal(subject.store.getEvent(event.id).status, "leased");
		subject.store.completeEvent(event.id, event.leaseToken);
		assert.equal(subject.store.getEvent(event.id).status, "completed");
	} finally {
		subject.close();
	}
});

test("expired post-running leases become uncertain instead of replaying side effects", () => {
	const subject = fixture();
	try {
		enqueue(subject.store, "event-recoverable", subject.contexts[0], 1);
		let event = subject.store.claimNextEvent();
		subject.store.acceptEvent(event.id, event.leaseToken);
		subject.store.database.prepare(`
			UPDATE events SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?
		`).run(event.id);
		assert.deepEqual(subject.store.recoverExpiredEvents(5), {
			recovered: 1,
			uncertain: 0,
			exhausted: 0,
		});
		assert.equal(subject.store.getEvent(event.id).status, "queued");

		event = subject.store.claimNextEvent();
		subject.store.acceptEvent(event.id, event.leaseToken);
		subject.store.heartbeatEvent(event.id, event.leaseToken);
		subject.store.database.prepare(`
			UPDATE events SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?
		`).run(event.id);
		assert.deepEqual(subject.store.recoverExpiredEvents(5), {
			recovered: 0,
			uncertain: 1,
			exhausted: 0,
		});
		assert.equal(subject.store.getEvent(event.id).status, "uncertain");
		assert.equal(subject.store.claimNextEvent(), null, "uncertain work is never replayed automatically");
		assert.equal(subject.store.status().uncertainEvents, 1);
	} finally {
		subject.close();
	}
});

test("an explicit post-running uncertainty receipt is terminal and never replayed", async () => {
	const subject = fixture();
	try {
		enqueue(subject.store, "event-explicit-uncertain", subject.contexts[0], 1);
		const event = subject.store.claimNextEvent();
		subject.store.acceptEvent(event.id, event.leaseToken);
		subject.store.heartbeatEvent(event.id, event.leaseToken);
		const scheduler = new EventScheduler({
			config: { scheduler: { maximumAttempts: 5, turnLeaseSeconds: 900 } },
			store: subject.store,
			runtime: {},
		});
		scheduler.receipt(event.id, event.leaseToken, "uncertain", "side effect may have completed");
		assert.equal(subject.store.getEvent(event.id).status, "uncertain");
		assert.equal(subject.store.claimNextEvent(), null);
		await new Promise((resolvePromise) => setImmediate(resolvePromise));
	} finally {
		subject.close();
	}
});

test("a transport failure cannot reopen running or completed work", () => {
	const subject = fixture();
	try {
		enqueue(subject.store, "event-running-failure", subject.contexts[0], 1);
		const running = subject.store.claimNextEvent();
		subject.store.heartbeatEvent(running.id, running.leaseToken);
		subject.store.failEvent(running.id, "response became ambiguous", running.leaseToken, 0, 5);
		assert.equal(subject.store.getEvent(running.id).status, "uncertain");

		enqueue(subject.store, "event-completed-failure", subject.contexts[1], 2);
		const completed = subject.store.claimNextEvent();
		subject.store.completeEvent(completed.id, completed.leaseToken);
		subject.store.failEvent(completed.id, "late transport error", completed.leaseToken, 0, 5);
		assert.equal(subject.store.getEvent(completed.id).status, "completed");
		assert.equal(subject.store.claimNextEvent(), null);
	} finally {
		subject.close();
	}
});

test("exhausted pre-running events become terminal without losing failure evidence", () => {
	const subject = fixture();
	try {
		enqueue(subject.store, "event-exhausted-queued", subject.contexts[0], 1);
		subject.store.database.prepare(`
			UPDATE events SET attempts = 5, last_error = 'preserved cold-start failure'
			WHERE id = 'event-exhausted-queued'
		`).run();

		enqueue(subject.store, "event-exhausted-accepted", subject.contexts[1], 2);
		const accepted = subject.store.claimNextEvent({ maximumAttempts: 5 });
		assert.equal(accepted.id, "event-exhausted-accepted");
		subject.store.acceptEvent(accepted.id, accepted.leaseToken);
		subject.store.database.prepare(`
			UPDATE events SET attempts = 5, lease_expires_at = '2000-01-01T00:00:00.000Z'
			WHERE id = ?
		`).run(accepted.id);

		assert.equal(subject.store.status().queuedEvents, 1);
		assert.deepEqual(subject.store.recoverExpiredEvents(5), {
			recovered: 0,
			uncertain: 0,
			exhausted: 2,
		});
		assert.deepEqual(subject.store.recoverExpiredEvents(5), {
			recovered: 0,
			uncertain: 0,
			exhausted: 0,
		}, "terminal classification is idempotent");

		const queued = subject.store.getEvent("event-exhausted-queued");
		assert.equal(queued.status, "dead");
		assert.equal(queued.attempts, 5);
		assert.equal(queued.lastError, "preserved cold-start failure");
		const expired = subject.store.getEvent("event-exhausted-accepted");
		assert.equal(expired.status, "dead");
		assert.equal(expired.attempts, 5);
		assert.equal(expired.startedAt, null);
		assert.equal(expired.lastError, "delivery lease expired before running after maximum attempts");
		assert.equal(subject.store.claimNextEvent({ maximumAttempts: 5 }), null);
		assert.equal(subject.store.status().queuedEvents, 0);
		assert.equal(subject.store.status().deadEvents, 2);
	} finally {
		subject.close();
	}
});

test("scheduler startup applies its configured attempt limit before pumping", async () => {
	const subject = fixture();
	try {
		enqueue(subject.store, "event-configured-exhaustion", subject.contexts[0], 1);
		subject.store.database.prepare(`
			UPDATE events SET attempts = 1 WHERE id = 'event-configured-exhaustion'
		`).run();
		let delivered = 0;
		const scheduler = new EventScheduler({
			config: {
				scheduler: {
					maxConcurrent: 1,
					leaseSeconds: 60,
					turnLeaseSeconds: 900,
					maximumAttempts: 1,
				},
			},
			store: subject.store,
			runtime: {
				reconcile: async () => {},
				reapIdle: async () => {},
				acceptEvent: async () => { delivered += 1; },
			},
		});

		await scheduler.start();
		await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
		assert.equal(subject.store.getEvent("event-configured-exhaustion").status, "dead");
		assert.equal(subject.store.status().queuedEvents, 0);
		assert.equal(delivered, 0, "exhausted work is terminal before the scheduler pump");
	} finally {
		subject.close();
	}
});

test("an event waits for a runtime slot without using up its attempts", async () => {
	const subject = fixture();
	try {
		const target = { id: "operator" };
		const config = {
			scheduler: { maxConcurrent: 1, leaseSeconds: 60, turnLeaseSeconds: 900, maximumAttempts: 2 },
			targetsById: new Map([[target.id, target]]),
		};
		const [held, waiting] = subject.contexts;
		subject.store.updateContext(held, { status: "online" });
		const manager = new RuntimeManager(config, subject.store);
		manager.stopOciContext = async (_target, { contextId }) => {
			subject.store.updateContext(contextId, { status: "stopped" });
		};
		let delivered = 0;
		const scheduler = new EventScheduler({
			config,
			store: subject.store,
			runtime: {
				acceptEvent: async (event) => {
					await manager.evictForCapacity(target, event.contextId);
					delivered += 1;
				},
			},
		});
		enqueue(subject.store, "event-waiting", waiting, 1);
		const event = () => subject.store.getEvent("event-waiting");
		const makeAvailable = () => subject.store.database.prepare(`
			UPDATE events SET available_at = '2000-01-01T00:00:00.000Z', last_error = NULL
		`).run();

		manager.setExternalActivityProbe((contextId) => contextId === held);
		for (let round = 0; round < 6; round++) {
			makeAvailable();
			scheduler.pump();
			await waitFor(() => event().lastError === "all runtime slots are active", "the event was not requeued");
			assert.equal(event().status, "queued");
			assert.equal(event().attempts, 0);
			assert.equal(subject.store.claimNextEvent({ maximumAttempts: 2 }), null, "the retry must be delayed");
		}
		assert.equal(delivered, 0);

		manager.setExternalActivityProbe(() => false);
		makeAvailable();
		scheduler.pump();
		await waitFor(() => event().status === "accepted", "the event was not delivered after a slot opened");
		assert.equal(delivered, 1);
	} finally {
		subject.close();
	}
});

test("journals one durable control notification with each Gmail event", () => {
	const subject = fixture();
	try {
		const input = {
			id: "event-notified",
			source: "gmail",
			providerMessageId: "message-notified",
			providerThreadId: "thread-notified",
			principalHash: "principal-notified",
			targetId: "operator",
			contextId: subject.contexts[0],
			payload: {
				sender: "person@example.com",
				metadata: { subject: "A scoped request" },
				route: { projectSlug: "intake" },
			},
		};
		subject.store.upsertEventWithControlNotification(input);
		subject.store.upsertEventWithControlNotification({ ...input, id: "duplicate-event-id" });

		const notification = subject.store.claimControlNotification();
		assert.equal(notification.id, "gmail:message-notified");
		assert.equal(notification.contextId, subject.contexts[0]);
		assert.equal(notification.attempts, 1);
		assert.equal(subject.store.claimControlNotification(), null, "the provider message is idempotent");

		subject.store.completeControlNotification(notification.id, "pppppppppppppppppppppppppp");
		assert.equal(subject.store.getControlNotification(notification.id).status, "completed");
		assert.equal(subject.store.status().completedControlNotifications, 1);
		assert.equal(subject.store.status().pendingControlNotifications, 0);
	} finally {
		subject.close();
	}
});

function enqueuePhone(store, {
	id,
	contextId,
	providerMessageId,
	providerThreadId = "phone-thread-one",
	principalHash = "phone-principal-one",
	availableAt = "2099-01-01T00:00:00.000Z",
	body = providerMessageId,
}) {
	return store.upsertEvent({
		id,
		source: "phone",
		providerMessageId,
		providerThreadId,
		principalHash,
		targetId: "operator",
		contextId,
		availableAt,
		payload: {
			direction: "inbound",
			sender: "Phone ending 0123",
			message: { id: providerMessageId, body, timestamp: "2026-08-31T05:00:00.000Z" },
			phone: { threadTarget: "phone-0123456789abcdef0123", displayName: "SMS •••• 0123" },
		},
	});
}

test("leases one ordered direct batch only inside the exact phone relationship", () => {
	const subject = fixture();
	try {
		enqueuePhone(subject.store, {
			id: "phone:event-one",
			contextId: subject.contexts[0],
			providerMessageId: "phone-message-one",
			availableAt: "2000-01-01T00:00:00.000Z",
			body: "first",
		});
		enqueuePhone(subject.store, {
			id: "phone:event-two",
			contextId: subject.contexts[0],
			providerMessageId: "phone-message-two",
			body: "second",
		});
		const duplicate = enqueuePhone(subject.store, {
			id: "phone:event-two-forged-duplicate",
			contextId: subject.contexts[0],
			providerMessageId: "phone-message-two",
			body: "forged",
		});
		assert.equal(duplicate.id, "phone:event-two", "provider duplicates retain one delivery identity");
		enqueuePhone(subject.store, {
			id: "phone:event-three",
			contextId: subject.contexts[0],
			providerMessageId: "phone-message-three",
			body: "third",
		});
		enqueuePhone(subject.store, {
			id: "phone:other-thread",
			contextId: subject.contexts[0],
			providerMessageId: "phone-message-other-thread",
			providerThreadId: "phone-thread-other",
			principalHash: "phone-principal-other",
		});
		enqueuePhone(subject.store, {
			id: "phone:other-context",
			contextId: subject.contexts[1],
			providerMessageId: "phone-message-other-context",
		});

		const batch = subject.store.claimNextEvent({
			relationshipBurstWindowMs: 5_000,
			maximumBatchSize: 2,
			maximumActiveContexts: 2,
		});
		assert.equal(batch.id, "phone:event-one");
		assert.equal(batch.deliveryMode, "turn");
		assert.deepEqual(
			batch.batchEvents.map((event) => [event.id, event.providerMessageId, event.awarenessSequence]),
			[
				["phone:event-one", "phone-message-one", 1],
				["phone:event-two", "phone-message-two", 2],
			],
			"every identity remains distinct and relationship arrival order is stable",
		);
		assert.equal(new Set(batch.batchEvents.map((event) => event.leaseToken)).size, 1);
		assert.equal(subject.store.getEvent("phone:event-three").status, "queued", "the configured batch bound is hard");
		assert.equal(subject.store.getEvent("phone:other-thread").status, "queued");
		assert.equal(subject.store.getEvent("phone:other-context").status, "queued");

		subject.store.acceptEvent(batch.id, "wrong-token");
		assert.deepEqual(batch.batchEvents.map((event) => subject.store.getEvent(event.id).status), ["leased", "leased"]);
		subject.store.acceptEvent(batch.id, batch.leaseToken);
		assert.deepEqual(batch.batchEvents.map((event) => subject.store.getEvent(event.id).status), ["accepted", "accepted"]);
		subject.store.heartbeatEvent(batch.id, batch.leaseToken);
		assert.deepEqual(batch.batchEvents.map((event) => subject.store.getEvent(event.id).status), ["running", "running"]);
		subject.store.completeEvent(batch.id, batch.leaseToken);
		assert.deepEqual(batch.batchEvents.map((event) => subject.store.getEvent(event.id).status), ["completed", "completed"]);
	} finally {
		subject.close();
	}
});

test("persists failed phone batches across restart and never replays a post-running batch", () => {
	const directory = mkdtempSync(join(tmpdir(), "troublemaker-hostd-phone-batch-restart-"));
	const databasePath = join(directory, "state.sqlite");
	let store = new HostStore(databasePath);
	try {
		const contextId = "operator:restart:intake";
		store.createContext({
			id: contextId,
			targetId: "operator",
			driver: "oci",
			runtimeName: "runtime-restart",
			port: 32999,
		});
		enqueuePhone(store, {
			id: "phone:restart-one",
			contextId,
			providerMessageId: "phone-restart-one",
			availableAt: "2000-01-01T00:00:00.000Z",
		});
		enqueuePhone(store, {
			id: "phone:restart-two",
			contextId,
			providerMessageId: "phone-restart-two",
		});
		let batch = store.claimNextEvent({ relationshipBurstWindowMs: 5_000, maximumBatchSize: 10 });
		assert.equal(batch.batchEvents.length, 2);
		store.failEvent(batch.id, "runtime unavailable before running", batch.leaseToken, 0, 5);
		assert.deepEqual(["phone:restart-one", "phone:restart-two"].map((id) => store.getEvent(id).status), ["failed", "failed"]);

		store.close();
		store = new HostStore(databasePath);
		batch = store.claimNextEvent({ relationshipBurstWindowMs: 5_000, maximumBatchSize: 10 });
		assert.deepEqual(batch.batchEvents.map((event) => event.id), ["phone:restart-one", "phone:restart-two"]);
		assert.deepEqual(batch.batchEvents.map((event) => event.attempts), [2, 2]);
		store.heartbeatEvent(batch.id, batch.leaseToken);
		store.failEvent(batch.id, "ambiguous runtime loss", batch.leaseToken, 0, 5);
		assert.deepEqual(["phone:restart-one", "phone:restart-two"].map((id) => store.getEvent(id).status), ["uncertain", "uncertain"]);
		assert.equal(
			store.claimNextEvent({ relationshipBurstWindowMs: 5_000, maximumBatchSize: 10 }),
			null,
			"post-running batch identities remain terminal after restart",
		);
	} finally {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("scheduler sends one configured direct phone batch to the runtime", async () => {
	const subject = fixture();
	try {
		enqueuePhone(subject.store, {
			id: "phone:scheduled-one",
			contextId: subject.contexts[0],
			providerMessageId: "phone-scheduled-one",
			availableAt: "2000-01-01T00:00:00.000Z",
		});
		enqueuePhone(subject.store, {
			id: "phone:scheduled-two",
			contextId: subject.contexts[0],
			providerMessageId: "phone-scheduled-two",
		});
		const delivered = [];
		const scheduler = new EventScheduler({
			config: {
				scheduler: {
					maxConcurrent: 1,
					leaseSeconds: 60,
					turnLeaseSeconds: 900,
					maximumAttempts: 5,
					relationshipBurstWindowMs: 5_000,
					relationshipBurstMaximumMessages: 10,
				},
			},
			store: subject.store,
			runtime: {
				reconcile: async () => {},
				reapIdle: async () => {},
				acceptEvent: async (event) => { delivered.push(event); },
			},
		});
		await scheduler.start();
		await waitFor(() => delivered.length === 1, "configured phone batch was not delivered");
		assert.deepEqual(delivered[0].batchEvents.map((event) => event.id), [
			"phone:scheduled-one",
			"phone:scheduled-two",
		]);
		await waitFor(
			() => subject.store.getEvent("phone:scheduled-two")?.status === "accepted",
			"all batch identities were not accepted together",
		);
		assert.equal(delivered.length, 1);
	} finally {
		subject.close();
	}
});
