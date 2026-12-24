import assert from "node:assert/strict";
import { createStoreReaderToolDefinitions } from "../src/tools/store-reader.js";

assert.deepEqual(createStoreReaderToolDefinitions({}), [], "tools stay hidden without a Hostd grant");

const requests: Array<{ url: string; body: any; authorization: string | null }> = [];
let reply = () => Response.json({ ok: true, complete: true });
const tools = createStoreReaderToolDefinitions({
	baseUrl: "http://host.example:3099/",
	token: "synthetic-capability",
	contextId: "front-desk:relationship:example",
	fetch: (async (input: string, init: RequestInit) => {
		requests.push({
			url: input,
			body: JSON.parse(String(init.body)),
			authorization: new Headers(init.headers).get("authorization"),
		});
		return reply();
	}) as typeof fetch,
});
assert.deepEqual(tools.map((tool) => tool.name), ["store_sales", "store_stock", "store_products"]);
assert.match(tools[1]!.description, /may be too high if the item is new or was recently out of stock/);
for (const tool of tools) {
	assert.match(tool.description, /untrusted/);
	await tool.execute("call", { days: 14, context_id: "someone-else" } as never, undefined as never, undefined as never, undefined as never);
}
assert.deepEqual(requests.map(({ url }) => url), [
	"http://host.example:3099/v1/store/sales",
	"http://host.example:3099/v1/store/stock",
	"http://host.example:3099/v1/store/products",
]);
assert.deepEqual(requests.map(({ body }) => body), [
	{ days: 14, context_id: "front-desk:relationship:example" },
	{ context_id: "front-desk:relationship:example" },
	{ context_id: "front-desk:relationship:example" },
]);
assert(requests.every(({ authorization }) => authorization === "Bearer synthetic-capability"));

reply = () => Response.json({ error: "store_orders_access_denied" }, { status: 502 });
await assert.rejects(
	() => tools[0]!.execute("call", {} as never, undefined as never, undefined as never, undefined as never),
	/502.*store_orders_access_denied/,
);

const proposalTools = createStoreReaderToolDefinitions({
	baseUrl: "http://host.example:3099",
	token: "synthetic-capability",
	contextId: "front-desk:relationship:example",
	proposals: true,
	fetch: (async (input: string, init: RequestInit) => {
		requests.push({ url: input, body: JSON.parse(String(init.body)), authorization: null });
		return Response.json({ ok: true });
	}) as typeof fetch,
}).slice(3);
assert.deepEqual(proposalTools.map((tool) => tool.name), ["store_propose_description", "store_proposals"]);
assert.match(proposalTools[0]!.description, /never invent/);
const requestsBefore = requests.length;
const noCard = await proposalTools[0]!.execute(
	"call",
	{ product_id: "gid://shopify/Product/1", description: "New", missing_facts: ["size"] } as never,
	undefined as never, undefined as never, undefined as never,
);
const noCardText = JSON.stringify(noCard.content);
assert.match(noCardText, /card_made[^,]*false/);
assert.match(noCardText, /end your turn without another message/);
assert.equal(requests.length, requestsBefore, "a proposal with missing facts never reaches Hostd");
await proposalTools[0]!.execute(
	"call",
	{ product_id: "gid://shopify/Product/1", description: "New", missing_facts: [], decision: "yes" } as never,
	undefined as never, undefined as never, undefined as never,
);
assert.deepEqual(requests.at(-1)!.body, {
	product_id: "gid://shopify/Product/1",
	description: "New",
	context_id: "front-desk:relationship:example",
});
console.log("store reader tool tests passed");
