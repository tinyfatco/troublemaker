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
	{ days: 14, context_id: "front-desk:relationship:example" },
	{ context_id: "front-desk:relationship:example" },
]);
assert(requests.every(({ authorization }) => authorization === "Bearer synthetic-capability"));

reply = () => Response.json({ error: "store_orders_access_denied" }, { status: 502 });
await assert.rejects(
	() => tools[0]!.execute("call", {} as never, undefined as never, undefined as never, undefined as never),
	/502.*store_orders_access_denied/,
);
console.log("store reader tool tests passed");
