import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ContextRouter } from "../src/router.mjs";
import { HostRoutines } from "../src/routines.mjs";
import { contextWorkspacePath, RuntimeManager } from "../src/runtime.mjs";
import { MAXIMUM_ROUTINES, ScheduledWakeManager } from "../src/scheduled-wakes.mjs";
import { HostStore } from "../src/store.mjs";
import { createWebAppAssertionHeaders } from "../src/web-app-auth.mjs";
import { adoptAccountSchedules, createWebAppServer } from "../src/web-app-server.mjs";
import { WeeklyNotices } from "../src/weekly-notices.mjs";
import { weeklyProblems } from "../src/weekly-problems.mjs";

const SECRET = "example-web-app-secret-at-least-32-bytes";
const ACCOUNTS = [
	{ email: "casey@example.com", subject: "00000000-0000-4000-8000-000000000001", role: "owner", agent: "scout" },
	{ email: "viewer@example.com", subject: "00000000-0000-4000-8000-000000000002", role: "viewer", agent: "scout" },
	{ email: "other@example.com", subject: "00000000-0000-4000-8000-000000000003", role: "owner", agent: "ranger" },
];
const REQUEST = { text: "Check for new leads", days: [5, 1, 3], time: "08:00", timezone: "America/Chicago" };

async function fixture(wakes = {}) {
	const directory = await mkdtemp(join(tmpdir(), "hostd-routines-"));
	const workspaceTemplate = join(directory, "template");
	await mkdir(workspaceTemplate);
	await writeFile(join(workspaceTemplate, "NOTES.md"), "from the template\n");
	const targets = ["scout", "ranger"].map((id, index) => ({
		id,
		driver: "oci",
		engine: "/usr/bin/false",
		inboundToken: "example-context-inbound-token",
		contextsDirectory: join(directory, `contexts-${id}`),
		workspaceTemplate,
		runtimeVersion: "example",
		basePort: 32000 + index * 10,
		maxPort: 32009 + index * 10,
	}));
	const principal = (email, targetId) => ({
		email,
		name: "Casey",
		targetId,
		projects: [{ slug: "website", name: "Example website", siteDeployments: [] }],
	});
	const config = {
		scheduledWakes: {
			mode: "host",
			webAppAccounts: true,
			contextIds: [],
			maximumContextsPerTick: 64,
			maximumSchedulesPerContext: 64,
			maximumScanFilesPerTick: 64,
			maximumFileBytes: 64 * 1024,
			maximumPromptBytes: 32 * 1024,
			minimumPeriodicSeconds: 300,
			maximumHorizonDays: 366,
			graceSeconds: 600,
			maximumDuePerTick: 4,
			maximumCatchUpSlots: 64,
			maximumOccurrencesPerHour: 12,
			...wakes,
		},
		webApp: {
			assertionSecret: SECRET,
			issuer: "example-product",
			audience: "example-hostd-web",
			assertionTtlSeconds: 60,
			maximumRequestBytes: 128 * 1024,
			maximumRunSeconds: 3600,
			accountBindings: ACCOUNTS.map(({ email, subject, role, agent }) => ({
				accountEmail: email,
				principalEmail: agent === "scout" ? "casey@example.com" : email,
				subject,
				role,
				agent: { id: agent, name: agent, slug: agent, email: `${agent}@example.com`, targetId: agent },
			})),
		},
		scheduler: { idleSeconds: 300 },
		routing: {
			actorTarget: "scout",
			knownPrincipals: [principal("casey@example.com", "scout"), principal("other@example.com", "ranger")],
			knownPhonePrincipals: [],
		},
		targets,
		targetsById: new Map(targets.map((target) => [target.id, target])),
	};
	const store = new HostStore(join(directory, "state.sqlite"));
	const routingKey = Buffer.alloc(32, 7);
	const runtime = new RuntimeManager(config, store, { routingKey });
	const state = { config, store, routingKey, runtime, router: new ContextRouter(config, store, routingKey) };
	adoptAccountSchedules(state);
	const starts = [];
	const start = runtime.ensureOciContextUnlocked.bind(runtime);
	runtime.ensureOciContextUnlocked = (target, contextId) => {
		starts.push(contextId);
		return start(target, contextId);
	};
	const server = createWebAppServer(state);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	return {
		...state,
		state,
		starts,
		contextId: config.scheduledWakes.contextIds[0],
		queue: (contextId = config.scheduledWakes.contextIds[0], target = targets[0]) => (
			join(contextWorkspacePath(target, contextId), "attention", "queue")
		),
		async request(name, input, account = ACCOUNTS[0]) {
			const method = input === undefined ? "GET" : "POST";
			const path = `/v1/app/${name}`;
			const body = input === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(input));
			const response = await fetch(`http://127.0.0.1:${port}${path}`, {
				method,
				headers: {
					...createWebAppAssertionHeaders({
						secret: SECRET,
						issuer: "example-product",
						audience: "example-hostd-web",
						method,
						path,
						body,
						subject: account.subject,
						email: account.email,
						agent: account.agent,
					}),
					...(input === undefined ? {} : { "content-type": "application/json" }),
				},
				...(input === undefined ? {} : { body }),
			});
			return { status: response.status, body: await response.json() };
		},
		async close() {
			await new Promise((resolve) => server.close(resolve));
			store.close();
			await rm(directory, { recursive: true, force: true });
		},
	};
}

test("account agents are adopted before first contact with the ids their messages use", async () => {
	const subject = await fixture({ contextIds: ["scout:explicit:intake"] });
	try {
		const { contextIds, accountContextIds } = subject.config.scheduledWakes;
		assert.equal(contextIds.length, 3, "two accounts of one principal and agent share a context");
		assert.equal(contextIds[0], "scout:explicit:intake");
		assert.deepEqual([...accountContextIds], contextIds.slice(1));
		assert.deepEqual(subject.store.listContexts(), []);
		const session = await subject.request("session");
		assert.equal(session.body.capabilities.routines, true);
		assert.deepEqual((await subject.request("routines")).body, { routines: [] });
		assert.deepEqual(subject.store.listContexts(), [], "listing provisions nothing");
		await subject.request("messages", { message: "Howdy" });
		assert.deepEqual(subject.starts, [contextIds[1]]);
	} finally {
		await subject.close();
	}
});

test("routines are unavailable unless Hostd owns the context's schedules", async () => {
	for (const wakes of [{ mode: "off" }, { mode: "shadow" }, { webAppAccounts: false }]) {
		const subject = await fixture(wakes);
		try {
			assert.deepEqual(subject.config.scheduledWakes.contextIds, []);
			assert.equal((await subject.request("session")).body.capabilities.routines, false);
			for (const [name, input] of [
				["routines"], ["routines/create", REQUEST], ["routines/delete", { id: "routine-example" }],
			]) {
				assert.deepEqual(
					await subject.request(name, input),
					{ status: 409, body: { error: "routines_not_available" } },
				);
			}
			assert.deepEqual(subject.store.listContexts(), []);
		} finally {
			await subject.close();
		}
	}
});

test("a sleeping agent's routine is created, fired once and deleted without starting it", async () => {
	const subject = await fixture();
	try {
		const created = await subject.request("routines/create", REQUEST);
		assert.equal(created.status, 201);
		const { routine } = created.body;
		assert.deepEqual({ ...routine, id: "", nextRunAt: "" }, {
			id: "",
			text: REQUEST.text,
			days: [1, 3, 5],
			time: "08:00",
			timezone: "America/Chicago",
			schedule: null,
			nextRunAt: "",
			lastError: null,
		});
		assert(Date.parse(routine.nextRunAt) > Date.now());
		assert.deepEqual(await readdir(subject.queue()), [`${routine.id}.json`]);
		const file = JSON.parse(await readFile(join(subject.queue(), `${routine.id}.json`), "utf8"));
		assert.equal(file.schedule, "0 8 * * 1,3,5");
		assert.equal(file.channelId, "web-app:website");
		assert.equal(
			await readFile(join(subject.queue(), "..", "..", "NOTES.md"), "utf8"),
			"from the template\n",
		);

		let nowMs = Date.now();
		const manager = new ScheduledWakeManager({ config: subject.config, store: subject.store, clock: () => nowMs });
		await manager.tick();
		assert.deepEqual((await subject.request("routines")).body, { routines: [routine] });
		nowMs = Date.parse(routine.nextRunAt);
		assert.equal((await manager.tick()).materialized, 1);
		assert.equal((await manager.tick()).materialized, 0);

		// The run fails inside the runtime. Its internal detail stays on the host.
		const event = subject.store.claimNextEvent({ leaseSeconds: 60, maximumAttempts: 5, maximumActiveContexts: 6 });
		subject.store.heartbeatEvent(event.id, event.leaseToken);
		subject.store.failEvent(event.id, "provider said: internal detail", event.leaseToken);
		assert.equal(subject.store.getEvent(event.id).status, "uncertain");
		const [failed] = (await subject.request("routines")).body.routines;
		assert.equal(failed.lastError, "The last run did not finish.");
		assert(Date.parse(failed.nextRunAt) > Date.parse(routine.nextRunAt));

		assert.deepEqual(
			await subject.request("routines/delete", { id: routine.id }),
			{ status: 200, body: { ok: true } },
		);
		assert.deepEqual((await subject.request("routines")).body, { routines: [] });
		assert.equal((await subject.request("routines/delete", { id: routine.id })).status, 404);
		nowMs = Date.parse(failed.nextRunAt);
		assert.equal((await manager.tick()).materialized, 0);
		assert.deepEqual(subject.starts, []);
		assert.equal(subject.store.getContext(subject.contextId).status, "stopped");
	} finally {
		await subject.close();
	}
});

test("the weekly store check is marked for code only when the agent reads a store", async () => {
	const subject = await fixture();
	try {
		const request = { ...REQUEST, text: "Send me the weekly store check.", days: [1] };
		const action = async ({ body }) => JSON.parse(
			await readFile(join(subject.queue(), `${body.routine.id}.json`), "utf8"),
		).action;
		assert.equal(await action(await subject.request("routines/create", request)), undefined);
		subject.config.storeReader = {
			grantsByContextId: new Map([[subject.contextId, { targetId: "scout", storeId: "example" }]]),
		};
		assert.equal(await action(await subject.request("routines/create", REQUEST)), undefined);
		const weekly = await subject.request("routines/create", request);
		assert.equal(await action(weekly), "weekly_store");
		const listed = (await subject.request("routines")).body.routines;
		assert.deepEqual(listed.find(({ id }) => id === weekly.body.routine.id), weekly.body.routine);
	} finally {
		await subject.close();
	}
});

test("the website hears once per weekly run that it is ready or failed, and nothing else", async () => {
	const subject = await fixture();
	const { config, store, contextId } = subject;
	const HOUR = 60 * 60 * 1000;
	let nowMs = Date.now();
	let status = 200;
	const sent = [];
	const notices = () => new WeeklyNotices(subject.state, {
		clock: () => nowMs,
		fetch: async (url, init) => {
			sent.push({ url, authorization: init.headers.authorization, ...JSON.parse(init.body) });
			return new Response("{}", { status });
		},
	});
	const run = (letter, state, { action = "weekly_store", context = contextId, target = "scout", at = nowMs } = {}) => {
		const id = `scheduled:${letter.repeat(64)}`;
		store.upsertEvent({
			id,
			source: "scheduled-prompt",
			providerMessageId: id,
			providerThreadId: "attention:weekly.json",
			principalHash: "synthetic-principal",
			targetId: target,
			contextId: context,
			payload: { event: { action } },
		});
		store.database.prepare("UPDATE events SET status = ?, updated_at = ? WHERE id = ?")
			.run(state, new Date(at).toISOString(), id);
		return id;
	};
	const logged = console.error;
	console.error = () => {};
	try {
		config.storeReader = { grantsByContextId: new Map([[contextId, { targetId: "scout", storeId: "example" }]]) };
		run("0", "completed");
		await notices().tick();
		assert.equal(sent.length, 0, "off unless configured");
		store.database.prepare("DELETE FROM events").run();
		config.webApp.weeklyNotices = { url: "https://example.com/weekly", token: "synthetic-token" };

		run("1", "completed", { action: "noop" });
		run("2", "failed");
		run("3", "running");
		run("4", "completed", { at: nowMs - 13 * HOUR });
		run("5", "completed", { context: config.scheduledWakes.contextIds[1], target: "ranger" });
		await notices().tick();
		assert.equal(sent.length, 0, "other work, unfinished runs, old runs and agents without a store");

		run("6", "failed");
		await notices().tick();
		assert.equal(sent.length, 0, "a run Hostd will try again is not announced yet");
		const ready = run("6", "completed");
		status = 503;
		await notices().tick();
		await notices().tick();
		assert.equal(sent.length, 1, "a failed call waits before the next try");
		status = 200;
		nowMs += 60_000;
		await notices().tick();
		await notices().tick();
		assert.equal(sent.length, 2);
		assert.deepEqual(sent[1], {
			url: "https://example.com/weekly",
			authorization: "Bearer synthetic-token",
			id: ready,
			subject: ACCOUNTS[0].subject,
			status: "ready",
		}, "only the owner, not the viewer");
		assert.deepEqual(sent[0], sent[1]);

		run("7", "completed");
		await notices().tick();
		assert.equal(sent.length, 2, "one email a day per owner");
		for (const [letter, state] of [["8", "dead"], ["9", "uncertain"]]) {
			nowMs += 21 * HOUR;
			const id = run(letter, state);
			await notices().tick();
			assert.deepEqual([sent.at(-1).id, sent.at(-1).status], [id, "failed"]);
		}
		assert.equal(sent.length, 4);

		nowMs += 21 * HOUR;
		run("a", "completed");
		status = 503;
		await notices().tick();
		nowMs += 13 * HOUR;
		status = 200;
		await notices().tick();
		assert.equal(sent.length, 5, "gives up after twelve hours");
	} finally {
		console.error = logged;
		await subject.close();
	}
});

test("weekly problems list broken and stuck runs and undelivered notices by ID and status only", async () => {
	const subject = await fixture();
	const { store, contextId } = subject;
	const nowMs = Date.now();
	const ago = (hours) => new Date(nowMs - hours * 60 * 60 * 1000).toISOString();
	const run = (letter, status, { action = "weekly_store", hours = 0 } = {}) => {
		const id = `scheduled:${letter.repeat(64).slice(0, 64)}`;
		store.upsertEvent({
			id,
			source: "scheduled-prompt",
			providerMessageId: id,
			providerThreadId: "attention:weekly.json",
			principalHash: "synthetic-principal",
			targetId: "scout",
			contextId,
			payload: { event: { action } },
		});
		store.database.prepare("UPDATE events SET status = ?, received_at = ?, last_error = 'private detail' WHERE id = ?")
			.run(status, ago(hours), id);
		return id;
	};
	const notice = (eventId, hours, owner = "owner-a") => store.addWeeklyNotice({
		eventId, subject: owner, contextId: `${contextId}-${eventId}`, outcome: "ready", createdAt: ago(hours), noneSince: ago(0),
	});
	try {
		run("0", "dead", { action: "noop" });
		run("1", "running", { action: "noop", hours: 2 });
		const unfinished = ["queued", "failed", "leased", "accepted", "running"];
		const stuck = unfinished.map((status, index) => run("abcde"[index], status, { hours: 1 }));
		unfinished.forEach((status, index) => run(`f${index}`, status, { hours: 0.9 }));
		const uncertain = run("2", "uncertain");
		const dead = run("3", "dead");
		const [gaveUp, unsent, recent, sent] = ["4", "5", "6", "7"].map((letter) => run(letter, "completed", { hours: 13 }));
		notice(gaveUp, 13);
		notice(unsent, 2);
		notice(unsent, 2, "owner-b");
		notice(recent, 0.5);
		notice(sent, 13);
		store.finishWeeklyNotice(sent, "owner-a", ago(12));
		const problems = weeklyProblems(store.database, nowMs);
		assert.deepEqual(new Set(problems.map((problem) => Object.values(problem).join(" "))), new Set([
			`run ${uncertain} uncertain`,
			`run ${dead} dead`,
			...stuck.map((id) => `run ${id} stuck`),
			`notice ${gaveUp} gave_up`,
			`notice ${unsent} unsent`,
		]));
		assert.equal(problems.length, 9, "one line per run, even with two owners");
		store.database.prepare("UPDATE events SET status = 'dead' WHERE id = ?").run(stuck[0]);
		assert.deepEqual(
			weeklyProblems(store.database, nowMs).filter(({ id }) => id === stuck[0]),
			[{ kind: "run", id: stuck[0], status: "dead" }],
		);
	} finally {
		await subject.close();
	}
});

test("a first routine and a first message share one workspace provision", async () => {
	const subject = await fixture();
	const provision = subject.runtime.provisionOciContext.bind(subject.runtime);
	let provisions = 0;
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	subject.runtime.provisionOciContext = async (...input) => {
		provisions++;
		await gate;
		return provision(...input);
	};
	try {
		const message = subject.runtime.ensureOciContext(subject.config.targets[0], subject.contextId).catch(() => {});
		const creation = subject.request("routines/create", REQUEST);
		await new Promise((resolve) => setTimeout(resolve, 100));
		release();
		const [, created] = await Promise.all([message, creation]);
		assert.equal(created.status, 201);
		assert.equal(provisions, 1);
		assert.deepEqual(await readdir(subject.queue()), [`${created.body.routine.id}.json`]);
		assert.equal(await readFile(join(subject.queue(), "..", "..", "NOTES.md"), "utf8"), "from the template\n");
	} finally {
		release();
		await subject.close();
	}
});

test("viewers cannot change routines and accounts cannot reach each other's", async () => {
	const subject = await fixture();
	const [, viewer, other] = ACCOUNTS;
	try {
		const { routine } = (await subject.request("routines/create", REQUEST)).body;
		for (const [name, input] of [["routines/create", REQUEST], ["routines/delete", { id: routine.id }]]) {
			assert.deepEqual(
				await subject.request(name, input, viewer),
				{ status: 403, body: { error: "routines_not_allowed" } },
			);
		}
		assert.equal((await subject.request("routines", undefined, viewer)).body.routines.length, 1);
		assert.deepEqual((await subject.request("routines", undefined, other)).body, { routines: [] });
		assert.equal((await subject.request("routines/delete", { id: routine.id }, other)).status, 404);
		assert.equal((await subject.request("routines", undefined, { ...other, agent: "scout" })).status, 403);
		assert.equal((await subject.request("routines")).body.routines.length, 1);
	} finally {
		await subject.close();
	}
});

test("rejects anything but bounded text, days, a time and a named timezone", async () => {
	const subject = await fixture();
	try {
		for (const change of [
			{ text: " " },
			{ text: "x".repeat(2001) },
			{ days: null },
			{ days: [] },
			{ days: [7] },
			{ days: [1, 1] },
			{ days: ["1"] },
			{ time: "24:00" },
			{ time: "8:00" },
			{ timezone: "Example/Nowhere" },
			{ timezone: "+05:00" },
			{ timezone: undefined },
			{ schedule: "* * * * *" },
			{ channelId: "web-app:other" },
		]) {
			assert.deepEqual(
				await subject.request("routines/create", { ...REQUEST, ...change }),
				{ status: 400, body: { error: "invalid_routine" } },
				JSON.stringify(change).slice(0, 80),
			);
		}
		assert.equal((await subject.request("routines/create", [])).status, 400);
		assert.equal((await subject.request("routines/delete", { id: 1 })).status, 400);
		assert.equal((await subject.request("routines/delete", { id: "../../AGENTS" })).status, 404);
		assert.deepEqual(subject.store.listContexts(), [], "a rejected routine provisions nothing");
	} finally {
		await subject.close();
	}
});

test("simultaneous requests cannot pass the routine or schedule file limit", async () => {
	for (const [wakes, limit] of [[{}, MAXIMUM_ROUTINES], [{ maximumSchedulesPerContext: 5 }, 3]]) {
		const subject = await fixture(wakes);
		try {
			const results = await Promise.all(Array.from(
				{ length: limit + 3 },
				() => subject.request("routines/create", REQUEST),
			));
			assert.equal(results.filter(({ status }) => status === 201).length, limit);
			for (const result of results.filter(({ status }) => status !== 201)) {
				assert.deepEqual(result, { status: 409, body: { error: "routine_limit" } });
			}
			assert.equal((await readdir(subject.queue())).length, limit);
		} finally {
			await subject.close();
		}
	}
});

test("lists routines the agent made and hides upkeep, one-shot and unreadable files", async () => {
	const subject = await fixture();
	try {
		await subject.request("routines/create", { ...REQUEST, days: [0, 1, 2, 3, 4, 5, 6] });
		const queue = subject.queue();
		const periodic = { type: "periodic", timezone: "UTC", text: "Agent made", channelId: "heartbeat" };
		const files = {
			"a-weekday.json": { ...periodic, schedule: "5 9 * * 1-5,7" },
			"b-monthly.json": { ...periodic, schedule: "0 9 1 * *" },
			"c-broken.json": { ...periodic, schedule: "not cron" },
			"heartbeat.json": { ...periodic, schedule: "0 */3 * * *" },
			"compaction.json": { ...periodic, schedule: "0 4 * * *", action: "compact" },
			"once.json": { type: "one-shot", at: "2099-01-01T00:00:00Z", text: "Once" },
		};
		for (const [name, event] of Object.entries(files)) await writeFile(join(queue, name), JSON.stringify(event));
		await writeFile(join(queue, "partial.json"), "{");
		await symlink(join(queue, "a-weekday.json"), join(queue, "linked.json"));
		const { routines } = (await subject.request("routines")).body;
		assert.deepEqual(routines.map(({ id, days, time, schedule }) => ({ id, days, time, schedule })), [
			{ id: "a-weekday", days: [0, 1, 2, 3, 4, 5], time: "09:05", schedule: null },
			{ id: "b-monthly", days: null, time: null, schedule: "0 9 1 * *" },
			{ id: "c-broken", days: null, time: null, schedule: "not cron" },
			{ id: routines[3].id, days: [0, 1, 2, 3, 4, 5, 6], time: "08:00", schedule: null },
		]);
		assert.equal(routines[2].nextRunAt, null);
		assert.equal(routines[2].lastError, "This routine is not scheduled.");
		for (const id of ["heartbeat", "compaction", "once"]) {
			assert.equal((await subject.request("routines/delete", { id })).status, 404);
		}
		assert.equal((await subject.request("routines/delete", { id: "b-monthly" })).status, 200);
	} finally {
		await subject.close();
	}
});

test("refuses a symlinked queue directory", async () => {
	const subject = await fixture();
	try {
		const { routine } = (await subject.request("routines/create", REQUEST)).body;
		const outside = join(subject.config.targets[0].contextsDirectory, "outside");
		await mkdir(outside);
		await writeFile(join(outside, `${routine.id}.json`), await readFile(join(subject.queue(), `${routine.id}.json`)));
		await rm(subject.queue(), { recursive: true });
		await symlink(outside, subject.queue());
		assert.equal((await subject.request("routines")).status, 503);
		assert.equal((await subject.request("routines/create", REQUEST)).status, 503);
		assert.equal((await subject.request("routines/delete", { id: routine.id })).status, 503);
		assert.deepEqual(await readdir(outside), [`${routine.id}.json`]);
	} finally {
		await subject.close();
	}
});

test("a full set of routines at one time all run, apart from the hourly limit on other schedules", async () => {
	const subject = await fixture({ maximumOccurrencesPerHour: 1 });
	try {
		// Occurrences are stamped with the real time, so the slot has to be close to it.
		const time = new Date(Date.now() + 120_000).toISOString().slice(11, 16);
		const request = { ...REQUEST, days: [0, 1, 2, 3, 4, 5, 6], time, timezone: "UTC" };
		let routine;
		for (let index = 0; index < MAXIMUM_ROUTINES; index++) {
			({ routine } = (await subject.request("routines/create", request)).body);
		}
		const content = JSON.parse(await readFile(join(subject.queue(), `${routine.id}.json`), "utf8"));
		// Written by the agent itself: one posing as a routine, two ordinary ones.
		await writeFile(join(subject.queue(), "zz-forged.json"), JSON.stringify(content));
		delete content.sourceEventType;
		for (const name of ["a.json", "b.json"]) await writeFile(join(subject.queue(), name), JSON.stringify(content));

		let nowMs = Date.now();
		const manager = new ScheduledWakeManager({ config: subject.config, store: subject.store, clock: () => nowMs });
		await manager.tick();
		nowMs = Date.parse(routine.nextRunAt);
		for (let index = 0; index < MAXIMUM_ROUTINES + 5; index++) await manager.tick();
		const fired = subject.store.listScheduledPrompts(subject.contextId)
			.filter((schedule) => schedule.lastMaterializedAt)
			.map((schedule) => schedule.filename);
		assert.equal(fired.filter((name) => name.startsWith("routine-")).length, MAXIMUM_ROUTINES);
		assert.equal(fired.length, MAXIMUM_ROUTINES + 1, "one other schedule, and never the forged routine");
	} finally {
		await subject.close();
	}
});

test("a routine created just before its time runs at that time", async () => {
	const subject = await fixture();
	let nowMs = Date.parse("2026-06-01T13:59:59Z");
	const clock = () => nowMs;
	const routines = new HostRoutines({ ...subject.state, clock });
	const manager = new ScheduledWakeManager({ config: subject.config, store: subject.store, clock });
	try {
		const routine = await routines.create(
			subject.config.targets[0],
			subject.contextId,
			"web-app:website",
			{ ...REQUEST, days: [1], time: "14:00", timezone: "UTC" },
		);
		assert.equal(routine.nextRunAt, "2026-06-01T14:00:00.000Z");
		// A scan that listed the queue just before the file appeared must not disarm it.
		subject.store.disarmMissingScheduledPrompts(subject.contextId, [], "2000-01-01T00:00:00.000Z");
		nowMs = Date.parse("2026-06-01T14:00:00.500Z");
		assert.equal((await manager.tick()).materialized, 1);
		assert.equal((await manager.tick()).materialized, 0);
	} finally {
		await subject.close();
	}
});

test("keeps the local time across daylight saving changes", async () => {
	const subject = await fixture();
	const everyDay = [0, 1, 2, 3, 4, 5, 6];
	let nowMs;
	const routines = new HostRoutines({ ...subject.state, clock: () => nowMs });
	const next = async (now, request) => {
		nowMs = Date.parse(now);
		const routine = await routines.create(
			subject.config.targets[0], subject.contextId, "web-app:website", { ...REQUEST, ...request },
		);
		return routine.nextRunAt;
	};
	try {
		// 2026-03-08 loses 02:00 to 03:00 in Chicago; 2026-11-01 repeats 01:00 to 02:00.
		for (const [now, request, expected] of [
			["2026-03-07T12:00:00Z", { days: everyDay }, "2026-03-07T14:00:00.000Z"],
			["2026-03-08T12:00:00Z", { days: everyDay }, "2026-03-08T13:00:00.000Z"],
			["2026-03-07T12:00:00Z", { days: everyDay, time: "02:30" }, "2026-03-08T08:30:00.000Z"],
			["2026-10-31T12:00:00Z", { days: everyDay, time: "01:30" }, "2026-11-01T06:30:00.000Z"],
			["2026-11-01T06:30:00Z", { days: everyDay, time: "01:30" }, "2026-11-02T07:30:00.000Z"],
			// Monday morning in Auckland is still Sunday in UTC.
			["2026-06-05T00:00:00Z", { days: [1], timezone: "Pacific/Auckland" }, "2026-06-07T20:00:00.000Z"],
		]) assert.equal(await next(now, request), expected, `${now} ${JSON.stringify(request)}`);
	} finally {
		await subject.close();
	}
});
