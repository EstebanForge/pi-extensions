import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AcpDriver } from "../src/acp/driver.ts";
import { convertReplayUpdates, SessionReplayImporter, stripBridgeScaffolding } from "../src/session-import.ts";
import { acpToolNote, buildFullPrompt, DIGEST_PREAMBLE, SYSTEM_PROMPT_PREAMBLE, TOOL_PRIORITY_NOTE } from "../src/provider.ts";

const FAKE_SERVER = fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url));

test("session replay converts text, thought, tool call and result into pi messages", () => {
	const updates = [
		{ sessionUpdate: "user_message_chunk", content: { type: "text", text: "hel" } },
		{ sessionUpdate: "user_message_chunk", content: { type: "text", text: "lo" } },
		{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "plan" } },
		{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "checking" } },
		{ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Run read_file?", kind: "read", status: "pending", rawInput: { path: "/tmp/a" } },
		{ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: "file body" },
		{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } },
	];
	const messages = convertReplayUpdates(updates, { model: "gemini-4-neon", sessionId: "saved-1" });
	assert.equal(messages.length, 4);
	assert.deepEqual(messages[0], {
		role: "user",
		content: [{ type: "text", text: "hello" }],
		timestamp: messages[0]!.timestamp,
	});
	const assistantTool = messages[1]!;
	assert.equal(assistantTool.role, "assistant");
	if (assistantTool.role !== "assistant") throw new Error("expected assistant");
	assert.equal(assistantTool.stopReason, "toolUse");
	assert.equal(assistantTool.provider, "antigravity");
	assert.equal(assistantTool.model, "gemini-4-neon");
	assert.equal(assistantTool.responseId, "saved-1");
	assert.deepEqual(assistantTool.content[0], { type: "thinking", thinking: "plan" });
	assert.deepEqual(assistantTool.content[1], { type: "text", text: "checking" });
	const toolCall = assistantTool.content[2];
	assert.equal(toolCall?.type, "toolCall");
	if (toolCall?.type !== "toolCall") throw new Error("expected toolCall");
	assert.equal(toolCall.name, "antigravity");
	assert.equal(toolCall.arguments.tool, "read_file");
	const result = messages[2]!;
	assert.equal(result.role, "toolResult");
	if (result.role !== "toolResult") throw new Error("expected toolResult");
	assert.equal(result.toolCallId, "tc-1");
	assert.equal(result.toolName, "antigravity");
	assert.deepEqual(result.content, [{ type: "text", text: "file body" }]);
	assert.equal(result.isError, false);
	const final = messages[3]!;
	assert.equal(final.role, "assistant");
	if (final.role !== "assistant") throw new Error("expected assistant");
	assert.equal(final.stopReason, "stop");
	assert.deepEqual(final.content, [{ type: "text", text: "done" }]);
});

test("session replay marks failed tools and uses a placeholder result", () => {
	const importer = new SessionReplayImporter();
	importer.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "q" } });
	importer.push({ sessionUpdate: "tool_call", toolCallId: "tc-2", title: "Run run_command?", kind: "execute", status: "pending" });
	importer.push({ sessionUpdate: "tool_call_update", toolCallId: "tc-2", status: "failed" });
	const messages = importer.finish({ sessionId: "s" });
	const result = messages.find((m) => m.role === "toolResult");
	assert.ok(result && result.role === "toolResult");
	assert.equal(result.isError, true);
	assert.deepEqual(result.content, [{ type: "text", text: "(failed)" }]);
});

test("ACP session/list and session/load replay work over the connection", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-session-import-"));
	const logPath = path.join(dir, "fake-log.jsonl");
	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [FAKE_SERVER],
		extraEnv: { ACP_FAKE_SCENARIO: "load-replay-rich", ACP_FAKE_LOG: logPath },
		log: () => {},
	});
	try {
		const sessions = await driver.listSessions(dir);
		assert.deepEqual(sessions, [
			{ sessionId: "saved-session-0001", cwd: dir, title: "Saved Session", updatedAt: "2026-12-20T10:00:00Z" },
			{ sessionId: "saved-session-0002", cwd: dir },
		]);
		const updates: unknown[] = [];
		const forked = await driver.replaySession("saved-session-0001", dir, (update) => updates.push(update));
		assert.equal(forked, "forked-saved-session-0001");
		assert.equal(updates.length, 6);
		const messages = convertReplayUpdates(updates, { sessionId: "saved-session-0001" });
		assert.equal(messages.length, 4);
		const log = fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
		const load = log.find((r) => r.method === "session/load");
		assert.ok(load);
		assert.deepEqual(load.params.mcpServers, []);
		const fork = log.find((r) => r.method === "session/fork");
		assert.deepEqual(fork?.params, { sessionId: "saved-session-0001" });
		const list = log.find((r) => r.method === "session/list");
		assert.deepEqual(list?.params, { cwd: dir });
	} finally {
		await driver.close("shutdown", "test cleanup");
		fs.rmSync(dir, { recursive: true, force: true });
	}
});


test("session replay strips bridge prompt scaffolding from user messages", () => {
	const full = buildFullPrompt("You are pi.", "DIGEST BODY", "hello user", { acpNote: acpToolNote(["read", "bash", "edit", "write"]) });
	assert.ok(full.includes(SYSTEM_PROMPT_PREAMBLE));
	assert.ok(full.includes(DIGEST_PREAMBLE));
	assert.ok(full.includes(TOOL_PRIORITY_NOTE));
	const messages = convertReplayUpdates(
		[{ sessionUpdate: "user_message_chunk", content: { type: "text", text: full } }],
		{ sessionId: "s" },
	);
	assert.equal(messages.length, 1);
	const user = messages[0]!;
	assert.equal(user.role, "user");
	if (user.role !== "user") throw new Error("expected user");
	assert.deepEqual(user.content, [{ type: "text", text: "hello user" }]);
	assert.equal(stripBridgeScaffolding(`${SYSTEM_PROMPT_PREAMBLE}\n\nx\n\n[END SYSTEM PROMPT]\n\n---\n\nplain`), "plain");
	// Digest-only scaffolding disappears instead of becoming an empty user turn.
	assert.equal(stripBridgeScaffolding(`${DIGEST_PREAMBLE}\n\nonly digest`), "");
});

test("session replay preserves late tool results and tool-call content", () => {
	const updates = [
		{ sessionUpdate: "user_message_chunk", content: { type: "text", text: "q" } },
		{ sessionUpdate: "tool_call", toolCallId: "tc-late", title: "Run read_file?", kind: "read", status: "pending", content: [{ type: "text", text: "initial" }] },
		{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after call" } },
		{ sessionUpdate: "tool_call_update", toolCallId: "tc-late", status: "failed" },
	];
	const messages = convertReplayUpdates(updates, { sessionId: "s" });
	const result = messages.find((m) => m.role === "toolResult");
	assert.ok(result && result.role === "toolResult");
	assert.equal(result.isError, true);
	assert.deepEqual(result.content, [{ type: "text", text: "initial" }]);
	const result2 = convertReplayUpdates(
		[
			{ sessionUpdate: "tool_call", toolCallId: "tc-late", title: "Run read_file?", kind: "read", status: "pending" },
			{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after" } },
			{ sessionUpdate: "tool_call_update", toolCallId: "tc-late", status: "failed", rawOutput: 123 },
		],
		{ sessionId: "s" },
	).find((m) => m.role === "toolResult");
	assert.ok(result2 && result2.role === "toolResult");
	assert.equal(result2.isError, true);
	assert.deepEqual(result2.content, [{ type: "text", text: "123" }]);
});

test("session replay handles duplicate and empty tool ids, images, and timestamps", () => {
	const messages = convertReplayUpdates(
		[
			{ sessionUpdate: "user_message_chunk", content: { type: "text", text: "look" } },
			{ sessionUpdate: "user_message_chunk", content: { type: "image", data: "aGVsbG8=", mimeType: "image/png" } },
			{ sessionUpdate: "tool_call", toolCallId: "dup", title: "Run read_file?", kind: "read" },
			{ sessionUpdate: "tool_call", toolCallId: "dup", title: "Run read_file?", kind: "read" },
			{ sessionUpdate: "tool_call", title: "Run read_file?", kind: "read" },
		],
		{ sessionId: "s", timestamp: 1_700_000_000_000 },
	);
	const user = messages[0]!;
	if (user.role !== "user") throw new Error("expected user");
	assert.equal(user.timestamp, 1_700_000_000_000);
	assert.equal(user.content.length, 2);
	const assistant = messages.find((m) => m.role === "assistant");
	if (!assistant || assistant.role !== "assistant") throw new Error("expected assistant");
	const ids = assistant.content.filter((b) => b.type === "toolCall").map((b) => b.id);
	assert.equal(ids.length, 3);
	assert.equal(new Set(ids).size, 3);
	assert.match(ids[2]!, /^imported-tool-\d+$/);
	// Oversized images are omitted with a visible placeholder.
	const omitted = convertReplayUpdates(
		[{ sessionUpdate: "user_message_chunk", content: { type: "image", data: "x".repeat(8 * 1024 * 1024 + 1), mimeType: "image/png" } }],
		{ sessionId: "s" },
	);
	const omittedUser = omitted[0]!;
	if (omittedUser.role !== "user") throw new Error("expected user");
	assert.deepEqual(omittedUser.content, [{ type: "text", text: "[image omitted: exceeds replay size limit]" }]);
});

test("ACP session/list follows cursors, dedupes, and sorts newest first", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-session-list-paged-"));
	const logPath = path.join(dir, "fake-log.jsonl");
	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [FAKE_SERVER],
		extraEnv: { ACP_FAKE_SCENARIO: "session-list-paged", ACP_FAKE_LOG: logPath },
		log: () => {},
	});
	try {
		const sessions = await driver.listSessions(dir);
		assert.deepEqual(sessions.map((s) => s.sessionId), ["saved-session-new", "saved-session-old"]);
		assert.equal(sessions[1]?.title, "Older");
		const requests = fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
		const listCalls = requests.filter((r) => r.method === "session/list");
		assert.equal(listCalls.length, 2);
		assert.deepEqual(listCalls[0]?.params, { cwd: dir });
		assert.deepEqual(listCalls[1]?.params, { cwd: dir, cursor: "page-2" });
	} finally {
		await driver.close("shutdown", "test cleanup");
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("ACP session/list surfaces unsupported servers clearly", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-session-list-fail-"));
	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [FAKE_SERVER],
		extraEnv: { ACP_FAKE_SCENARIO: "session-list-fails" },
		log: () => {},
	});
	try {
		await assert.rejects(() => driver.listSessions(dir), /session\/list is not supported/);
	} finally {
		await driver.close("shutdown", "test cleanup");
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
