import assert from "node:assert/strict";
import { detectPlanningOnlyTurn, PLANNING_ONLY_RETRY_INSTRUCTION } from "../src/gpt-steering.js";

const model = { id: "gpt-5.6-terra", provider: "openai-codex" };
const detect = (text: string) => detectPlanningOnlyTurn(text, ["store_products"], model);

// The agent asked for facts it needs, so it must be left to wait for the answer.
assert.equal(detect("I can do that. What are the blanket\u2019s dimensions and care instructions?"), null);
assert.equal(detect("I\u2019ll write it. I'll need one thing first: which size is it?"), null);
assert.equal(detect("I can do that. Could you send me the dimensions and care instructions?"), null);
assert.equal(detect("I can do that. Can you please tell me the size?"), null);
assert.equal(detect("I can do that. Could you share the dimensions?"), null);
assert.equal(detect("I can do that. Can you give me the dimensions?"), null);

// Plans, and plans that only ask for permission, still get the nudge.
assert.equal(detect("I'll read the page and then rewrite it."), PLANNING_ONLY_RETRY_INSTRUCTION);
assert.equal(detect("I'll rewrite the page. Want me to go ahead?"), PLANNING_ONLY_RETRY_INSTRUCTION);
assert.equal(detect("I'll send you a draft. Could you wait while I write it?"), PLANNING_ONLY_RETRY_INSTRUCTION);
assert.equal(detect("What a page! I'll rewrite it now."), PLANNING_ONLY_RETRY_INSTRUCTION);
console.log("GPT steering tests passed");
