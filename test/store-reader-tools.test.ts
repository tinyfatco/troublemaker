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
assert.deepEqual(tools.map((tool) => tool.name), ["store_sales", "store_stock", "store_products", "store_weekly_check"]);
assert.match(tools[1]!.description, /may be too high if the item is new or was recently out of stock/);
for (const tool of tools) assert.match(tool.description, /untrusted/);
for (const tool of tools.slice(0, 3)) {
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

const sales = {
	ok: true,
	currency: "USD",
	current: { orders: 6, total: "540.00" },
	previous: { orders: 8, total: "600.00" },
	complete: true,
};
const item = (product: string, available: number | null, days_left: number | null, extra = {}) => ({
	product, variant: "Default Title", status: "active", tracked: available !== null, available, days_left,
	pace_days: days_left === null ? null : 7, sells_when_out: false, ...extra,
});
const stock = { ok: true, sales_rate: "available", complete: true, items: [item("Lamp", 90, 60), item("Old mug", 0, null)] };
async function weekly(replies: { sales?: unknown; stock?: unknown }) {
	const paths: string[] = [];
	const tool = createStoreReaderToolDefinitions({
		baseUrl: "http://host.example:3099",
		token: "synthetic-capability",
		contextId: "front-desk:relationship:example",
		fetch: (async (input: string, init: RequestInit) => {
			const path = input.split("/").at(-1)!;
			paths.push(`${path}:${JSON.parse(String(init.body)).days ?? ""}`);
			const body = replies[path as "sales" | "stock"];
			return body ? Response.json(body) : Response.json({ error: "store_provider_unavailable" }, { status: 503 });
		}) as typeof fetch,
	}).find(({ name }) => name === "store_weekly_check")!;
	const result = await tool.execute("call", {} as never, undefined as never, undefined as never, undefined as never);
	assert.deepEqual(paths.sort(), ["sales:7", "stock:"]);
	return JSON.parse((result.content[0] as { text: string }).text);
}

const quiet = await weekly({ sales, stock });
assert.equal(quiet.status, "nothing_needs_attention");
assert.equal(quiet.sales.sales_change_percent, -10);
assert.deepEqual(quiet.stock.running_low, []);
assert.equal(quiet.stock.out_of_stock_without_recent_sales, 1);

const low = await weekly({ sales, stock: { ...stock, items: [
	item("Gone", 0, 0), item("Edge", 14, 14), item("Fine", 15, 15),
	item("Draft", 1, 1, { status: "draft" }), item("Untracked", null, null),
] } });
assert.equal(low.status, "needs_attention");
assert.deepEqual(low.stock.running_low.map((row: any) => [row.product, row.days_left]), [["Gone", 0], ["Edge", 14]]);
const many = await weekly({ sales, stock: { ...stock, items: Array.from({ length: 8 }, (_, n) => item(`Item ${n}`, n, n)) } });
assert.equal(many.stock.running_low_count, 8);
assert.equal(many.stock.running_low.length, 5);

// Items that keep selling at zero stock are counted apart and never raised.
const madeToOrder = [
	item("Made to order", 0, 0, { sells_when_out: true }), item("Preorder", -3, 0, { sells_when_out: true }),
	item("Slow made to order", 0, null, { sells_when_out: true }),
];
const keepsSelling = await weekly({ sales, stock: { ...stock, items: madeToOrder } });
assert.equal(keepsSelling.status, "nothing_needs_attention");
assert.equal(keepsSelling.stock.running_low_count, 0);
assert.deepEqual(keepsSelling.stock.running_low, []);
assert.equal(keepsSelling.stock.low_but_keeps_selling_when_out, 2);
assert.equal(keepsSelling.stock.out_of_stock_without_recent_sales, 0);
const mixed = await weekly({ sales, stock: { ...stock, items: [...madeToOrder, item("Mug", 2, 3)] } });
assert.equal(mixed.status, "needs_attention");
assert.deepEqual(mixed.stock.running_low.map((row: any) => row.product), ["Mug"]);

// A quiet week still has to mention items sitting at zero.
assert.match(
	tools[3]!.description,
	/nothing_needs_attention[^"]*If out_of_stock_without_recent_sales is above zero, add that count/,
);

const halved = { ...sales, current: { orders: 5, total: "300.00" } };
const drop = await weekly({ sales: { ...halved, previous: { orders: 10, total: "600.00" } }, stock });
assert.equal(drop.status, "needs_attention");
const nineOrders = await weekly({ sales: { ...halved, previous: { orders: 9, total: "600.00" } }, stock });
assert.equal(nineOrders.sales.sales_change_percent, -50);
assert.equal(nineOrders.status, "nothing_needs_attention");
const smallDrop = await weekly({
	sales: { ...sales, current: { orders: 0, total: "0.00" }, previous: { orders: 9, total: "300.00" } }, stock,
});
assert.equal(smallDrop.status, "nothing_needs_attention");
const firstWeek = await weekly({ sales: { ...sales, previous: { orders: 0, total: "0.00" } }, stock });
assert.equal(firstWeek.sales.sales_change_percent, null);

// A failed or partial read is never zero and never "all is well".
const noSales = await weekly({ stock });
assert.equal(noSales.status, "could_not_check_everything");
assert.deepEqual(noSales.sales, { read: false, error: "Store request failed (503): store_provider_unavailable" });
assert.equal(noSales.stock.read, true);
const noStock = await weekly({ sales });
assert.equal(noStock.status, "could_not_check_everything");
assert.deepEqual(Object.keys(noStock.stock), ["read", "error"]);
const noPace = await weekly({ sales, stock: { ...stock, sales_rate: "store_orders_incomplete" } });
assert.equal(noPace.status, "could_not_check_everything");
assert.equal(noPace.stock.running_low_count, null);
assert.equal(noPace.stock.low_but_keeps_selling_when_out, null);
assert.equal((await weekly({ sales: { ...sales, complete: false }, stock })).status, "could_not_check_everything");
assert.equal((await weekly({ sales: { ok: true }, stock })).sales.read, false);
const nothing = await weekly({});
assert.equal(nothing.sales.read || nothing.stock.read, false);

const proposalTools = createStoreReaderToolDefinitions({
	baseUrl: "http://host.example:3099",
	token: "synthetic-capability",
	contextId: "front-desk:relationship:example",
	proposals: true,
	fetch: (async (input: string, init: RequestInit) => {
		requests.push({ url: input, body: JSON.parse(String(init.body)), authorization: null });
		return Response.json({ ok: true });
	}) as typeof fetch,
}).slice(4);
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
