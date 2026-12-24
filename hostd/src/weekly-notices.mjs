import { WEEKLY_STORE_ACTION } from "./scheduled-wakes.mjs";
import { storeReaderGrant } from "./runtime.mjs";

const HOUR_MS = 60 * 60 * 1000;
// Older runs are never announced, so turning this on does not email about the past.
const NEW_RUN_MS = 12 * HOUR_MS;
// The website's email provider drops a repeat for 24 hours. Stop trying well before that.
export const RETRY_MS = 12 * HOUR_MS;
// An agent can write its own schedule files, so limit how often an owner can be emailed.
const ONE_PER_OWNER_MS = 20 * HOUR_MS;
const MAXIMUM_RETRY_DELAY_MS = 30 * 60 * 1000;
const MAXIMUM_PER_TICK = 10;

/** Tells the website that an owner's weekly store check is ready or failed, and nothing else. */
export class WeeklyNotices {
	constructor({ config, store }, { fetch: fetchImpl = fetch, clock = () => Date.now() } = {}) {
		this.config = config;
		this.store = store;
		this.fetch = fetchImpl;
		this.clock = clock;
		this.running = false;
	}

	async tick() {
		const settings = this.config.webApp?.weeklyNotices;
		if (!settings || this.running) return;
		this.running = true;
		try {
			this.collect();
			for (const notice of this.store.dueWeeklyNotices(this.time(), this.time(-RETRY_MS), MAXIMUM_PER_TICK)) {
				await this.send(settings, notice);
			}
		} finally {
			this.running = false;
		}
	}

	time(offsetMs = 0) {
		return new Date(this.clock() + offsetMs).toISOString();
	}

	/** Every finished run gets one row per owner, so a restart or retry cannot announce it twice. */
	collect() {
		const owners = this.config.scheduledWakes.accountOwners ?? new Map();
		for (const run of this.store.finishedScheduledActions(WEEKLY_STORE_ACTION, this.time(-NEW_RUN_MS))) {
			const target = this.config.targetsById.get(run.targetId);
			if (!target || !storeReaderGrant(this.config, target, run.contextId)) continue;
			for (const subject of owners.get(run.contextId) ?? []) {
				this.store.addWeeklyNotice({
					eventId: run.id,
					subject,
					contextId: run.contextId,
					outcome: run.status === "completed" ? "ready" : "failed",
					createdAt: this.time(),
					noneSince: this.time(-ONE_PER_OWNER_MS),
				});
			}
		}
	}

	async send(settings, { eventId, subject, outcome, attempts }) {
		let error;
		try {
			const response = await this.fetch(settings.url, {
				method: "POST",
				headers: { authorization: `Bearer ${settings.token}`, "content-type": "application/json" },
				body: JSON.stringify({ id: eventId, subject, status: outcome }),
				redirect: "error",
				signal: AbortSignal.timeout(30_000),
			});
			await response.body?.cancel();
			if (response.ok) {
				this.store.finishWeeklyNotice(eventId, subject, this.time());
				return;
			}
			error = `website returned HTTP ${response.status}`;
		} catch (cause) {
			error = cause instanceof Error ? cause.name : "request failed";
		}
		console.error(`troublemaker-hostd: weekly check notice for ${eventId} failed: ${error}`);
		this.store.retryWeeklyNotice(
			eventId,
			subject,
			this.time(Math.min(MAXIMUM_RETRY_DELAY_MS, 60_000 * 2 ** attempts)),
			error,
		);
	}
}
