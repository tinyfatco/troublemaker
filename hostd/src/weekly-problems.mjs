import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { WEEKLY_STORE_ACTION } from "./scheduled-wakes.mjs";
import { RETRY_MS } from "./weekly-notices.mjs";

const UNSENT_MS = 60 * 60 * 1000;

/**
 * Weekly store checks that broke, and notices the website never accepted.
 * Returns only run IDs and fixed status words: no owner, store or error text.
 */
export function weeklyProblems(database, nowMs = Date.now()) {
	const before = (ms) => new Date(nowMs - ms).toISOString();
	const runs = database.prepare(`
		SELECT id, status FROM events
		WHERE source = 'scheduled-prompt' AND status IN ('uncertain', 'dead')
			AND json_extract(payload_json, '$.event.action') = ?
		ORDER BY updated_at, id
	`).all(WEEKLY_STORE_ACTION);
	// A run with several owners has several notices, and is listed once.
	const notices = database.prepare(`
		SELECT event_id AS id, CASE WHEN MIN(created_at) < ? THEN 'gave_up' ELSE 'unsent' END AS status
		FROM weekly_notices WHERE sent_at IS NULL AND created_at <= ?
		GROUP BY event_id ORDER BY MIN(created_at), event_id
	`).all(before(RETRY_MS), before(UNSENT_MS));
	return [
		...runs.map(({ id, status }) => ({ kind: "run", id, status })),
		...notices.map(({ id, status }) => ({ kind: "notice", id, status })),
	];
}

// node weekly-problems.mjs <state.sqlite> prints one "kind id status" line per problem.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const database = new DatabaseSync(process.argv[2], { readOnly: true });
	try {
		for (const { kind, id, status } of weeklyProblems(database)) console.log(`${kind} ${id} ${status}`);
	} finally {
		database.close();
	}
}
