import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { storeReaderRuntimeEnvironment, storeReaderRuntimeVersionSuffix } from "../src/runtime.mjs";
import { contextCapability } from "../src/security.mjs";
import { createHostServer } from "../src/server.mjs";
import { HostStoreProposals } from "../src/store-proposals.mjs";
import { HostStore } from "../src/store.mjs";
import { createWebAppAssertionHeaders } from "../src/web-app-auth.mjs";
import { createWebAppServer } from "../src/web-app-server.mjs";

const HOUR = 3_600_000;
const SECRET = "example-web-app-secret-at-least-32-bytes";
const OWNER = { email: "casey@example.com", subject: "00000000-0000-4000-8000-000000000001", role: "owner" };
const STRANGER = { email: "robin@example.com", subject: "00000000-0000-4000-8000-000000000002", role: "owner" };
const HELPER = { email: "sam@example.com", subject: "00000000-0000-4000-8000-000000000003", role: "operator" };
const contextId = "front-desk:relationship:one";
const strangerContextId = "front-desk:relationship:two";
const target = {
	id: "front-desk",
	driver: "oci",
	hostGateway: "host.example",
	inboundToken: "synthetic-inbound",
	outboundToken: "synthetic-outbound",
};
const MUG = "gid://shopify/Product/1";
const VASE = "gid://shopify/Product/2";
const LAMP = "gid://shopify/Product/3";

async function setup(run, { descriptionProposals = true } = {}) {
	const directory = await mkdtemp(join(tmpdir(), "hostd-store-proposals-"));
	const store = new HostStore(join(directory, "hostd.sqlite"));
	const clock = { now: Date.parse("2026-06-30T12:00:00.000Z") };
	const calls = [];
	const products = {
		[MUG]: { id: MUG, title: "Mug", status: "ACTIVE", description: "A mug.", descriptionHtml: "<p>A mug.</p>" },
		[VASE]: { id: VASE, title: "Vase", status: "ACTIVE", description: "Old Tall", descriptionHtml: "<p>Old<br>Tall</p>" },
		[LAMP]: { id: LAMP, title: "Lamp", status: "ACTIVE", description: "Brass", descriptionHtml: "<ul><li>Brass</li></ul>" },
	};
	const stores = ["one", "two"].map((id) => ({
		id, shopDomain: `example-${id}.myshopify.com`, clientId: id, clientSecret: "host-only-secret", descriptionProposals,
	}));
	const grants = [
		{ targetId: target.id, contextId, storeId: "one" },
		{ targetId: target.id, contextId: strangerContextId, storeId: "two" },
	];
	const config = {
		server: { port: 3099 },
		scheduler: { maxConcurrent: 1 },
		targetsById: new Map([[target.id, target]]),
		storeReader: {
			apiVersion: "2026-10",
			requestTimeoutMs: 5_000,
			storesById: new Map(stores.map((entry) => [entry.id, entry])),
			grantsByContextId: new Map(grants.map((grant) => [grant.contextId, grant])),
		},
		sites: { previewApex: "example.com" },
		routing: {
			knownPrincipals: [OWNER, STRANGER, HELPER].map(({ email }) => ({
				email, name: "Person", targetId: target.id, projects: [{ slug: "shop", name: "Shop", siteDeployments: [] }],
			})),
			knownPhonePrincipals: [],
		},
		webApp: {
			assertionSecret: SECRET, issuer: "example", audience: "example-web", assertionTtlSeconds: 60,
			maximumRequestBytes: 128 * 1024, maximumRunSeconds: 60, defaultProject: "shop",
			accountBindings: [OWNER, STRANGER, HELPER].map(({ email, subject, role }) => ({
				accountEmail: email, subject, role, principalEmail: email,
				agent: { id: "scout", name: "Scout", slug: "scout", email: "scout@example.com", targetId: target.id },
			})),
		},
	};
	const request = async (input, init) => {
		const url = new URL(String(input));
		if (url.pathname === "/admin/oauth/access_token") {
			return Response.json({ access_token: "token", scope: "read_products", expires_in: 86_399 });
		}
		const body = JSON.parse(init.body);
		calls.push(body);
		return Response.json({ data: { product: products[body.variables.id] ?? null } });
	};
	const proposals = new HostStoreProposals(config, store, { now: () => clock.now, fetch: request });
	const host = createHostServer({
		config,
		store,
		daemon: { polling: false },
		storeReaderGateway: proposals.reader,
		storeProposalsGateway: proposals,
	});
	const app = createWebAppServer({
		config,
		store,
		routingKey: Buffer.alloc(32, 7),
		router: {
			resolve: ({ sender }) => ({
				targetId: target.id,
				contextId: sender === STRANGER.email ? strangerContextId : contextId,
			}),
		},
		runtime: { ensureOciContext: async () => assert.fail("approvals must not wake the agent") },
	}, { approvals: proposals });
	for (const server of [host, app]) await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const agent = async (path, body = {}, token = contextCapability(target.outboundToken, "store-reader", contextId)) => {
		const response = await fetch(`http://127.0.0.1:${host.address().port}${path}`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ ...body, context_id: contextId }),
		});
		return { status: response.status, body: await response.json() };
	};
	const person = async (who, method, path, input) => {
		const body = input ? Buffer.from(JSON.stringify(input)) : Buffer.alloc(0);
		const response = await fetch(`http://127.0.0.1:${app.address().port}${path}`, {
			method,
			headers: {
				...(who ? createWebAppAssertionHeaders({
					secret: SECRET, issuer: "example", audience: "example-web", method, path, body,
					subject: who.subject, email: who.email, agent: "scout",
				}) : {}),
				"content-type": "application/json",
			},
			body: input ? body : undefined,
		});
		return { status: response.status, body: await response.json() };
	};
	const propose = (description = "A better mug.", product_id = MUG) => agent("/v1/store/propose", { product_id, description });
	const cards = async (who = OWNER) => (await person(who, "GET", "/v1/app/approvals")).body.proposals;
	const decide = (id, decision = "yes", who = OWNER) => person(who, "POST", "/v1/app/approvals/decide", { id, decision });
	const statuses = async () => (await agent("/v1/store/history")).body.proposals.map(({ status }) => status);
	try {
		await run({ store, clock, calls, products, config, agent, person, propose, cards, decide, statuses });
	} finally {
		for (const server of [host, app]) await new Promise((resolve) => server.close(resolve));
		store.close();
		await rm(directory, { recursive: true, force: true });
	}
}

test("the owner sees the exact before and after, and one yes works once without changing the store", async () => {
	await setup(async ({ calls, propose, cards, decide, statuses }) => {
		const text = "First line.\n\nSecond & \"quoted\" line.";
		const proposed = await propose(text);
		assert.equal(proposed.status, 200);
		assert.equal(proposed.body.store_changed, false);
		const [card] = await cards();
		assert.equal(card.id, proposed.body.proposal_id);
		assert.deepEqual([card.product, card.before, card.after, card.replacesFormatting], ["Mug", "A mug.", text, false]);

		const answers = await Promise.all([decide(card.id), decide(card.id), decide(card.id, "no")]);
		assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 409, 409]);
		assert.equal((await decide(card.id)).status, 409);
		assert.deepEqual(await cards(), []);
		assert.equal((await statuses()).length, 1);
		assert(calls.length > 0);
		assert(calls.every(({ query }) => /^query /.test(query) && !/mutation/i.test(query)));
	});
});

test("yes and no are recorded", async () => {
	await setup(async ({ propose, cards, decide, statuses }) => {
		await propose();
		assert.deepEqual((await decide((await cards())[0].id)).body, { status: "approved", storeChanged: false });
		await propose("Another mug.");
		assert.deepEqual((await decide((await cards())[0].id, "no")).body, { status: "declined", storeChanged: false });
		assert.deepEqual(await statuses(), ["declined", "approved"]);
	});
});

test("only the signed-in owner can see or answer a card", async () => {
	await setup(async ({ agent, person, propose, cards, decide, statuses }) => {
		await propose();
		const [{ id }] = await cards();
		assert.equal((await decide(id, "yes", null)).status, 401);
		assert.equal((await decide(id, "yes", HELPER)).status, 403);
		assert.equal((await person(HELPER, "GET", "/v1/app/approvals")).status, 403);
		assert.equal((await decide(id, "yes", STRANGER)).status, 404);
		assert.deepEqual(await cards(STRANGER), []);

		for (const path of ["/v1/app/approvals/decide", "/v1/store/decide", "/v1/store/open", "/v1/store/close"]) {
			assert.notEqual((await agent(path, { id, decision: "yes" })).status, 200);
		}
		assert.equal((await agent("/v1/store/propose", {}, contextCapability(target.outboundToken, "store-reader", strangerContextId))).status, 401);
		assert.deepEqual(await statuses(), ["open"]);
	});
});

test("a yes stops counting after 24 hours", async () => {
	await setup(async ({ clock, propose, cards, decide, statuses }) => {
		await propose();
		const [{ id }] = await cards();
		clock.now += 24 * HOUR - 1;
		assert.equal((await cards()).length, 1);
		clock.now += 1;
		assert.deepEqual(await decide(id), { status: 409, body: { error: "proposal_expired" } });
		assert.deepEqual(await cards(), []);
		assert.deepEqual(await statuses(), ["expired"]);
		clock.now += 31 * 24 * HOUR;
		assert.deepEqual(await statuses(), []);
	});
});

test("a yes for replaced text does not approve the new text", async () => {
	await setup(async ({ propose, cards, decide, statuses }) => {
		await propose("First version.");
		const [first] = await cards();
		await propose("Second version.");
		assert.equal((await decide(first.id)).status, 409);
		assert.deepEqual((await cards()).map(({ after }) => after), ["Second version."]);
		assert.deepEqual(await statuses(), ["open", "replaced"]);
	});
});

test("if the page changed, the yes does not count and the owner is asked again", async () => {
	await setup(async ({ products, propose, cards, decide, statuses }) => {
		await propose();
		const [first] = await cards();
		products[MUG].description = "Edited by the owner.";
		products[MUG].descriptionHtml = "<p>Edited by the owner.</p>";
		assert.deepEqual((await decide(first.id)).body, { status: "outdated", storeChanged: false });
		const [second] = await cards();
		assert.notEqual(second.id, first.id);
		assert.deepEqual([second.before, second.after], ["Edited by the owner.", first.after]);
		assert.equal((await decide(first.id)).status, 409);
		assert.equal((await decide(second.id)).body.status, "approved");
		assert.deepEqual(await statuses(), ["approved", "outdated"]);
	});
});

test("a page with formatting gets no card, so nothing on it can be lost", async () => {
	await setup(async ({ products, propose, cards, decide, statuses }) => {
		const offered = await propose("A brass lamp.", LAMP);
		assert.equal(offered.status, 200);
		assert.deepEqual([offered.body.card_made, offered.body.store_changed, offered.body.proposal_id], [false, false, undefined]);
		assert.match(offered.body.next, /paste/);
		assert.deepEqual(await cards(), []);
		assert.deepEqual(await statuses(), []);

		// Formatting added after the card was made: the yes does not count and no new card appears.
		await propose();
		const [{ id }] = await cards();
		products[MUG].descriptionHtml = "<p>A mug.</p><p><img src=\"https://example.com/mug.png\"></p>";
		assert.deepEqual((await decide(id)).body, { status: "outdated", storeChanged: false });
		assert.deepEqual(await cards(), []);
		assert.deepEqual(await statuses(), ["outdated"]);
	});
});

test("proposals take plain visible text for a real product only", async () => {
	await setup(async ({ products, propose, cards }) => {
		for (const [description, error] of [
			["  ", "description_invalid"],
			["x".repeat(5_001), "description_too_long"],
			["Nice <b>mug</b>", "description_must_be_plain_text"],
			["Nice\u202e mug", "description_has_hidden_characters"],
			["Nice\u200b mug", "description_has_hidden_characters"],
			["A  mug.", "description_unchanged"],
		]) assert.deepEqual(await propose(description), { status: 400, body: { error } });
		assert.equal((await propose("New", "1")).body.error, "product_id_invalid");
		assert.equal((await propose("New", "gid://shopify/Product/9")).body.error, "product_not_found");
		products[MUG].status = "ARCHIVED";
		assert.equal((await propose("New")).body.error, "product_not_found");
		assert.equal((await propose("New vase", VASE)).status, 200);
		for (let id = 10; id < 20; id += 1) {
			const gid = `gid://shopify/Product/${id}`;
			products[gid] = { ...products[VASE], id: gid };
			assert.equal((await propose("New vase", gid)).status, id < 19 ? 200 : 409);
		}
	});
});

test("proposals stay off unless the store has them turned on", async () => {
	await setup(async ({ config, propose, person }) => {
		assert.deepEqual(await propose(), { status: 403, body: { error: "store_proposals_not_enabled" } });
		assert.equal((await person(OWNER, "GET", "/v1/app/approvals")).status, 404);
		assert.equal(storeReaderRuntimeEnvironment(config, target, contextId).MOM_STORE_PROPOSALS, undefined);
		assert.equal(storeReaderRuntimeVersionSuffix(config, target, contextId), ":store-reader-v1");
		config.storeReader.storesById.get("one").descriptionProposals = true;
		assert.equal(storeReaderRuntimeEnvironment(config, target, contextId).MOM_STORE_PROPOSALS, "true");
		assert.equal(storeReaderRuntimeVersionSuffix(config, target, contextId), ":store-reader-v1:store-proposals-v1");
	}, { descriptionProposals: false });
});

test("Hostd has no store mutation", async () => {
	for (const file of ["store-reader.mjs", "store-proposals.mjs"]) {
		assert.doesNotMatch(await readFile(new URL(`../src/${file}`, import.meta.url), "utf8"), /mutation|productUpdate|write_products/);
	}
});

test("an agent can make 50 proposals a day, counting the ones it replaced", async () => {
	await setup(async ({ store, clock, propose, cards }) => {
		for (let index = 1; index <= 50; index += 1) {
			assert.equal((await propose(`Mug text ${index}.`)).status, 200);
		}
		const refused = await propose("Mug text 51.");
		assert.equal(refused.status, 409);
		assert.match(JSON.stringify(refused.body), /daily_proposal_limit/);
		assert.equal((await propose("Vase text.", VASE)).status, 409);
		// The refusal leaves the open card as it was and saves nothing.
		assert.deepEqual((await cards()).map(({ after }) => after), ["Mug text 50."]);
		assert.equal(store.database.prepare("SELECT COUNT(*) AS rows FROM store_proposals").get().rows, 50);
		clock.now += 24 * HOUR;
		assert.equal((await propose("Mug text 51.")).status, 200);
	});
});
