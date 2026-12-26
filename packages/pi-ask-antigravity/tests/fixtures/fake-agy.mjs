#!/usr/bin/env node
// Fake agy for AskAntigravity tests. Emits NDJSON stream-json events (issue
// #85): init (conversation id only when known), one agent_response delta, and
// a result with the full response. "models" answers empty (discovery failure
// is non-fatal).
// Prompt markers: "tag-<name>" sets conversation id conv-<name> and response
// suffix; "delay-<ms>" overrides FAKE_DELAY_MS. Env: FAKE_CONVERSATION_ID
// (fixed id when no tag), FAKE_FOREIGN_DB (dir; drops a foreign .db and emits
// no id), FAKE_RESULT_STATUS/FAKE_RESULT_ERROR (non-success result).
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("models")) {
	process.exit(0);
}
const prompt = args[args.indexOf("-p") + 1] ?? "";
const tag = /tag-([A-Za-z0-9]+)/.exec(prompt)?.[1];
const delayMatch = /delay-(\d+)/.exec(prompt);
const delay = delayMatch ? Number(delayMatch[1]) : Number.parseInt(process.env.FAKE_DELAY_MS || "0", 10);
const convId = tag ? `conv-${tag}` : process.env.FAKE_CONVERSATION_ID || undefined;
const foreignDir = process.env.FAKE_FOREIGN_DB;
if (foreignDir) {
	// Simulate another session's fresh run landing a .db mid-run.
	fs.mkdirSync(foreignDir, { recursive: true });
	fs.writeFileSync(`${foreignDir}/foreign-${process.pid}.db`, "");
}
const text = `FAKE AGY OUTPUT${tag ? `:${tag}` : ""}`;
const status = process.env.FAKE_RESULT_STATUS || "SUCCESS";
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
setTimeout(() => {
	emit({ event: "init", ...(convId ? { conversation_id: convId } : {}), init: { model: "fake" } });
	emit({ event: "step_update", step_update: { ...(convId ? { conversation_id: convId } : {}), step_type: "agent_response", state: "ACTIVE", text_delta: text } });
	emit({
		event: "result",
		result: {
			...(convId ? { conversation_id: convId } : {}),
			status,
			response: `${text}\n`,
			...(process.env.FAKE_RESULT_ERROR ? { error: process.env.FAKE_RESULT_ERROR } : {}),
		},
	});
	process.exit(0);
}, delay);
