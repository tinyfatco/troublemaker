import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleSlashCommand } from "../src/commands.js";

const previous = { provider: process.env.MOM_MODEL_PROVIDER, id: process.env.MOM_MODEL_ID };
const workingDir = mkdtempSync(join(tmpdir(), "model-command-lock-"));
const settingsPath = join(workingDir, "settings.json");
const posted: string[] = [];
const platform = { postMessage: async (_channel: string, text: string) => { posted.push(text); return "1"; } } as any;

try {
	process.env.MOM_MODEL_PROVIDER = "openai-codex";
	process.env.MOM_MODEL_ID = "gpt-5.5";
	assert.equal(await handleSlashCommand("/model opus", "web", workingDir, platform), true);
	assert.match(posted.pop() ?? "", /^Model is locked by the service environment at openai-codex\/gpt-5\.5\./);
	assert.equal(existsSync(settingsPath), false, "a locked model must not be written to settings");

	await handleSlashCommand("/model", "web", workingDir, platform);
	assert.match(posted.pop() ?? "", /Current model:\* openai-codex\/gpt-5\.5/);

	delete process.env.MOM_MODEL_PROVIDER;
	delete process.env.MOM_MODEL_ID;
	await handleSlashCommand("/model opus", "web", workingDir, platform);
	assert.match(posted.pop() ?? "", /^Switched to \*anthropic\//);
	assert.equal(JSON.parse(readFileSync(settingsPath, "utf8")).defaultProvider, "anthropic");
} finally {
	for (const [name, value] of [["MOM_MODEL_PROVIDER", previous.provider], ["MOM_MODEL_ID", previous.id]] as const) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(workingDir, { recursive: true, force: true });
}

console.log("model command lock ok");
