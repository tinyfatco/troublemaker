import assert from "node:assert/strict";
import { createStoreReaderToolDefinitions, readWeeklyCheck } from "../src/tools/store-reader.js";
import { acceptedSuggestion, deliverWeeklyMessage, weeklyFigures, weeklyMessage } from "../src/weekly-store-message.js";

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
async function weekly(replies: { sales?: unknown; stock?: unknown }): Promise<any> {
	const paths: string[] = [];
	const options = {
		baseUrl: "http://host.example:3099",
		token: "synthetic-capability",
		contextId: "front-desk:relationship:example",
		fetch: (async (input: string, init: RequestInit) => {
			const path = input.split("/").at(-1)!;
			paths.push(`${path}:${JSON.parse(String(init.body)).days ?? ""}`);
			const body = replies[path as "sales" | "stock"];
			return body ? Response.json(body) : Response.json({ error: "store_provider_unavailable" }, { status: 503 });
		}) as typeof fetch,
	};
	const check = await readWeeklyCheck(options);
	assert.deepEqual(paths.sort(), ["sales:7", "stock:"]);
	// In chat, the agent gets the same finished text and none of the raw figures.
	const tool = createStoreReaderToolDefinitions(options).find(({ name }) => name === "store_weekly_check")!;
	const result = await tool.execute("call", {} as never, undefined as never, undefined as never, undefined as never);
	assert.deepEqual(JSON.parse((result.content[0] as { text: string }).text), {
		status: check.status,
		message: weeklyFigures(check),
	});
	return check;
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
assert.equal(keepsSelling.stock.out_of_stock_without_recent_sales, 0);
const mixed = await weekly({ sales, stock: { ...stock, items: [...madeToOrder, item("Mug", 2, 3)] } });
assert.equal(mixed.status, "needs_attention");
assert.deepEqual(mixed.stock.running_low.map((row: any) => row.product), ["Mug"]);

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
assert.equal((await weekly({ sales: { ...sales, complete: false }, stock })).status, "could_not_check_everything");
assert.equal((await weekly({ sales: { ok: true }, stock })).sales.read, false);
const nothing = await weekly({});
assert.equal(nothing.sales.read || nothing.stock.read, false);

// Code writes every sentence with a figure.
const salesText = "Sales: 6 orders and $540.00 in the last 7 days, compared with 8 orders and $600.00 in the 7 days before.";
const estimateText = "Days left is an estimate. It may be too high for items that are new or were recently out of stock.";
assert.equal(weeklyFigures(quiet), `Nothing needs attention this week.\n\n${salesText}\n\n1 item is out of stock but had no recent sales.`);
assert.equal(weeklyFigures(low), `${salesText}\n\n2 items are running low:\n- Gone: out of stock.\n- Edge: 14 in stock, about 14 days left at the pace of the last 7 days.\n\n${estimateText}`);
assert.match(weeklyFigures(many), /\n8 items are running low\. The 5 most urgent:\n- Item 0: out of stock\.\n- Item 1: 1 in stock, about 1 day left/);
assert.equal(weeklyFigures(drop).split("\n\n")[0], "Sales: 5 orders and $300.00 in the last 7 days, compared with 10 orders and $600.00 in the 7 days before. That is a drop of 50%.");
assert.match(weeklyFigures(drop), /\n\nNothing is running low\.$/);
assert.equal(weeklyFigures(noSales), "Sales could not be read this time.\n\nNothing is running low.\n1 item is out of stock but had no recent sales.");
assert.equal(weeklyFigures(noStock), `${salesText}\n\nStock could not be read this time.`);
assert.equal(weeklyFigures(noPace), `${salesText}\n\nStock was read, but recent sales of each item were not, so this check cannot say what is running low.`);
assert.equal(weeklyFigures(nothing), "Sales could not be read this time.\n\nStock could not be read this time.");
const partial = weeklyFigures(await weekly({ sales: { ...sales, complete: false }, stock: { ...stock, complete: false } }));
assert.match(partial, /these sales figures may be incomplete\./);
assert.match(partial, /Not all stock could be read/);
assert.doesNotMatch(partial, /Nothing/);
const oddNames = weeklyFigures(await weekly({ sales: { ...sales, currency: "EUR" }, stock: { ...stock, items: [
	item("[Sale](https://example.com) *Mug*\n# Hi", 1234, 0, { variant: "Large" }),
] } }));
assert.match(oddNames, /€540\.00/);
assert.match(oddNames, /\n- Sale\(https:\/\/example\.com\) Mug # Hi \(Large\): 1,234 in stock, less than a day left/);

// The model only ever adds one plain line, and never a number.
assert.equal(acceptedSuggestion(" Reorder the Edge lamp soon.\n"), "Reorder the Edge lamp soon.");
assert.equal(acceptedSuggestion("Weigh up reordering the iron lamp this week."), "Weigh up reordering the iron lamp this week.");
for (const reply of [
	"", "Order 20 more.", "Order twenty more.", "Order a dozen.", "Sales rose by half.", "Order ２０ more.", "Order ½ more.",
	"Reorder soon.\nAlso check sales.", "See [this](x).", "Visit www.example.com.", "**Reorder** soon.", "x".repeat(201),
	"I reordered the mug.", "I've reordered the mug.", "I’ve reordered the mug.", "Done, i'll reorder the mug.",
	"We reordered the mug.", "We've reordered the mug.", "Soon we’ll reorder the mug.", "Check our mug stock.",
]) assert.equal(acceptedSuggestion(reply), null, reply);

const lowText = weeklyFigures(low);
const prompts: string[] = [];
assert.equal(await weeklyMessage(low, async (system, text) => {
	assert.match(system, /Never use a number/);
	prompts.push(text);
	return "Reorder the empty item first.";
}), `${lowText}\n\nSuggestion: Reorder the empty item first.`);
assert.deepEqual(prompts, [lowText]);
const skipped: string[] = [];
const onSkipped = (reason: string) => { skipped.push(reason); };
assert.equal(await weeklyMessage(low, async () => { throw new Error("no model"); }, { onSkipped }), lowText);
assert.equal(await weeklyMessage(low, async () => "Order 20 more.", { onSkipped }), lowText);
let aborted = false;
assert.equal(await weeklyMessage(low, (_system, _text, signal) => {
	signal.addEventListener("abort", () => { aborted = true; });
	return new Promise(() => {});
}, { onSkipped, timeoutMs: 5 }), lowText);
assert.equal(aborted, true);
assert.deepEqual(skipped, ["no model", "the reply broke the rules", "the model took too long"]);
for (const calm of [quiet, nothing]) {
	assert.equal(await weeklyMessage(calm, async () => assert.fail("no suggestion is asked for")), weeklyFigures(calm));
}

// The owner still gets the message when nothing was read, but the run counts as failed.
const saved: string[] = [];
const save = async (message: string) => { saved.push(message); };
const noSuggestion = async () => assert.fail("no suggestion is asked for");
await assert.rejects(deliverWeeklyMessage(nothing, noSuggestion, save), /neither sales nor stock could be read/);
await deliverWeeklyMessage(noSales, noSuggestion, save);
await deliverWeeklyMessage(noStock, noSuggestion, save);
assert.deepEqual(saved, [nothing, noSales, noStock].map(weeklyFigures));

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
