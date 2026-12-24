import { createHash, randomUUID } from "node:crypto";
import { open, readdir, rename, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { hostOwnsScheduledWakes, storeReaderGrant } from "./runtime.mjs";
import {
	MAXIMUM_ROUTINES,
	openScheduleDirectory,
	parseHostScheduledEvent,
	planPeriodicOccurrence,
	readBoundedScheduleFile,
	ROUTINE_EVENT_TYPE,
	SAFE_FILENAME,
	TIME_OF_DAY,
	WEEKLY_STORE_ACTION,
} from "./scheduled-wakes.mjs";

const MAXIMUM_TEXT = 2000;
const WEEKLY_STORE_TEXT = "Send me the weekly store check.";
// The runtime writes these on boot. They are upkeep, not something the owner asked for.
const RUNTIME_SCHEDULES = ["heartbeat.json", "compaction.json"];
const CRON_DAYS_RE = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-7](?:-[0-7])?(?:,[0-7](?:-[0-7])?)*)$/;

export class RoutineError extends Error {
	constructor(status, code) {
		super(code);
		this.name = "RoutineError";
		this.status = status;
		this.code = code;
	}
}

function requestedFields(input, keys) {
	if (
		!input
		|| typeof input !== "object"
		|| Array.isArray(input)
		|| Object.keys(input).some((key) => !keys.includes(key))
	) throw new RoutineError(400, "invalid_routine");
	return input;
}

function requestedEvent(input, channelId, readsStore) {
	const { text, days, time, timezone } = requestedFields(input, ["text", "days", "time", "timezone"]);
	const instruction = typeof text === "string" ? text.trim() : "";
	if (
		!instruction
		|| instruction.length > MAXIMUM_TEXT
		|| !Array.isArray(days)
		|| days.length === 0
		|| new Set(days).size !== days.length
		|| days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
		|| typeof time !== "string"
		|| !TIME_OF_DAY.test(time)
		// Intl also accepts fixed offsets, which would not follow daylight saving time.
		|| typeof timezone !== "string"
		|| !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(timezone)
	) throw new RoutineError(400, "invalid_routine");
	const [hour, minute] = time.split(":").map(Number);
	const weekdays = days.length === 7 ? "*" : [...days].sort().join(",");
	return {
		type: "periodic",
		schedule: `${minute} ${hour} * * ${weekdays}`,
		timezone,
		text: instruction,
		channelId,
		sourceEventType: ROUTINE_EVENT_TYPE,
		...(readsStore && instruction === WEEKLY_STORE_TEXT ? { action: WEEKLY_STORE_ACTION } : {}),
	};
}

function daysAndTime(schedule) {
	const [, minute, hour, weekdays] = CRON_DAYS_RE.exec(schedule.trim().replace(/\s+/g, " ")) ?? [];
	if (weekdays === undefined || Number(minute) > 59 || Number(hour) > 23) return null;
	const days = new Set();
	for (const part of (weekdays === "*" ? "0-6" : weekdays).split(",")) {
		const [from, to = from] = part.split("-").map(Number);
		if (from > to) return null;
		for (let day = from; day <= to; day++) days.add(day % 7); // Cron allows 7 for Sunday.
	}
	return {
		days: [...days].sort(),
		time: `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`,
	};
}

function parsedRoutine(filename, content) {
	if (filename === "heartbeat.json") return null;
	let event;
	try {
		event = JSON.parse(content);
	} catch {
		return null;
	}
	if (
		event?.type !== "periodic"
		|| (event.action !== undefined && event.action !== WEEKLY_STORE_ACTION)
		|| ![event.text, event.schedule, event.timezone].every((value) => typeof value === "string" && value.trim())
	) return null;
	return event;
}

function nextRun(event, afterSlotMs) {
	try {
		const plan = planPeriodicOccurrence(event, { afterSlotMs, deterministicKey: "preview" });
		return plan ? new Date(plan.fireMs).toISOString() : null;
	} catch {
		return null;
	}
}

/** The recurring schedules in one agent's queue, managed without starting the agent. */
export class HostRoutines {
	constructor({ config, store, runtime, clock = () => Date.now() }) {
		this.config = config;
		this.store = store;
		this.runtime = runtime;
		this.clock = clock;
		this.creating = new Map();
	}

	available(contextId) {
		return hostOwnsScheduledWakes(this.config, contextId);
	}

	requireAvailable(contextId) {
		if (!this.available(contextId)) throw new RoutineError(409, "routines_not_available");
	}

	describe(contextId, filename, content, event) {
		const indexed = this.store.getScheduledPrompt(contextId, filename);
		const current = indexed?.sourceSha256 === createHash("sha256").update(content).digest("hex");
		const stopped = indexed?.status === "invalid" || (current && indexed.status !== "armed");
		const nextRunAt = stopped ? null : current ? indexed.nextFireAt : nextRun(event, this.clock());
		// Stored errors can quote runtime internals, so only say what happened.
		let lastError = null;
		if (!nextRunAt) lastError = "This routine is not scheduled.";
		else if (current && indexed.lastError?.startsWith("missed")) lastError = "The last run was missed.";
		else if (current && indexed.lastError) lastError = "The next run may be late.";
		else if (["failed", "uncertain", "dead"].includes(
			this.store.latestScheduledEventStatus(contextId, filename),
		)) lastError = "The last run did not finish.";
		const simple = daysAndTime(event.schedule);
		return {
			id: basename(filename, ".json"),
			text: event.text.slice(0, MAXIMUM_TEXT),
			days: simple?.days ?? null,
			time: simple?.time ?? null,
			timezone: event.timezone,
			schedule: simple ? null : event.schedule,
			nextRunAt,
			lastError,
		};
	}

	async readQueue(contextId, queue) {
		const { maximumFileBytes, maximumSchedulesPerContext } = this.config.scheduledWakes;
		const names = (await readdir(queue.path)).filter((name) => name.endsWith(".json")).sort();
		const routines = [];
		for (const name of names.slice(0, maximumSchedulesPerContext)) {
			if (!SAFE_FILENAME.test(name)) continue;
			let content;
			try {
				content = await readBoundedScheduleFile(join(queue.path, name), maximumFileBytes);
			} catch {
				continue; // Removed meanwhile, or not a plain file. The scan reports it.
			}
			const event = parsedRoutine(name, content);
			if (event) routines.push(this.describe(contextId, name, content, event));
		}
		return { names, routines };
	}

	async list(target, contextId) {
		this.requireAvailable(contextId);
		let queue;
		try {
			queue = await openScheduleDirectory(target, contextId, "queue");
		} catch (error) {
			if (error?.code === "ENOENT") return [];
			throw error;
		}
		try {
			return (await this.readQueue(contextId, queue)).routines;
		} finally {
			await queue.close();
		}
	}

	async create(target, contextId, channelId, input) {
		this.requireAvailable(contextId);
		const settings = this.config.scheduledWakes;
		const event = requestedEvent(input, channelId, Boolean(storeReaderGrant(this.config, target, contextId)));
		const content = `${JSON.stringify(event, null, 2)}\n`;
		if (Buffer.byteLength(content, "utf8") > settings.maximumFileBytes) {
			throw new RoutineError(400, "invalid_routine");
		}
		let parsed;
		try {
			parsed = parseHostScheduledEvent(content, { ...settings, nowMs: this.clock() });
		} catch {
			throw new RoutineError(400, "invalid_routine");
		}
		// One at a time, so simultaneous requests cannot pass the limit together.
		const previous = this.creating.get(contextId) ?? Promise.resolve();
		const creation = previous.catch(() => {}).then(() => this.write(target, contextId, parsed, content));
		this.creating.set(contextId, creation);
		try {
			return await creation;
		} finally {
			if (this.creating.get(contextId) === creation) this.creating.delete(contextId);
		}
	}

	async write(target, contextId, parsed, content) {
		await this.runtime.ensureContextWorkspace(target, contextId);
		const queue = await openScheduleDirectory(target, contextId, "queue", { create: true });
		try {
			const { names, routines } = await this.readQueue(contextId, queue);
			// Passing the file cap would disarm every schedule this agent has, so
			// keep room for the files the runtime adds itself.
			const files = names.filter((name) => !RUNTIME_SCHEDULES.includes(name)).length + RUNTIME_SCHEDULES.length;
			if (
				routines.length >= MAXIMUM_ROUTINES
				|| files >= this.config.scheduledWakes.maximumSchedulesPerContext
			) throw new RoutineError(409, "routine_limit");
			const filename = `routine-${randomUUID()}.json`;
			const temporary = join(queue.path, `.${filename}.tmp`);
			try {
				const output = await open(temporary, "wx", 0o600);
				try {
					await output.writeFile(content, "utf8");
					await output.sync();
				} finally {
					await output.close();
				}
				await rename(temporary, join(queue.path, filename));
			} catch (error) {
				await unlink(temporary).catch(() => {});
				throw error;
			}
			// Arm the run this response promises. Left to the next scan, a slot that
			// passes in between would be skipped.
			this.store.upsertScheduledPrompt({
				contextId,
				targetId: target.id,
				filename,
				sourceSha256: createHash("sha256").update(content).digest("hex"),
				kind: parsed.kind,
				status: "armed",
				payload: parsed.event,
				canonicalSlotAt: parsed.canonicalSlotAt,
				nextFireAt: parsed.nextFireAt,
			});
			await queue.directory.sync();
			return this.describe(contextId, filename, content, parsed.event);
		} finally {
			await queue.close();
		}
	}

	async delete(target, contextId, input) {
		this.requireAvailable(contextId);
		const { id } = requestedFields(input, ["id"]);
		if (typeof id !== "string") throw new RoutineError(400, "invalid_routine");
		const filename = `${id}.json`;
		if (!SAFE_FILENAME.test(filename)) throw new RoutineError(404, "routine_not_found");
		let queue;
		try {
			queue = await openScheduleDirectory(target, contextId, "queue");
			const path = join(queue.path, filename);
			const content = await readBoundedScheduleFile(path, this.config.scheduledWakes.maximumFileBytes);
			if (!parsedRoutine(filename, content)) throw new RoutineError(404, "routine_not_found");
			await unlink(path);
			await queue.directory.sync();
		} catch (error) {
			if (error?.code === "ENOENT") throw new RoutineError(404, "routine_not_found");
			throw error;
		} finally {
			await queue?.close();
		}
	}
}
