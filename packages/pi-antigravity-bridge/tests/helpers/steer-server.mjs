// Scripted ACP server for mid-turn steering tests (issue #95).
// Controlled via env:
//   STEER_MODE: cancel-ok | cancel-32800 | cancel-crash | cancel-refusal | ignore-cancel | complete-after-tool
//   STEER_LOG: optional path to append JSON lines for test assertions
import fs from "node:fs";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const mode = process.env.STEER_MODE || "cancel-ok";
const logFile = process.env.STEER_LOG || "";
const record = (entry) => {
	if (logFile) fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
};

let pendingId = null;
let promptCount = 0;

const update = (u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: u } });

const toolCall = (id, name, args = {}) =>
	update({ sessionUpdate: "tool_call", toolCallId: id, title: name, name, kind: "execute", status: "pending", rawInput: args });

const toolDone = (id, status = "completed", rawOutput = "ok") =>
	update({ sessionUpdate: "tool_call_update", toolCallId: id, status, rawOutput });

const textChunk = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
	}
	if (msg.method === "session/new" || msg.method === "session/load") {
		return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-1" } });
	}
	if (msg.method === "session/set_mode" || msg.method === "session/set_model" || msg.method === "session/set_config_option") {
		return send({ jsonrpc: "2.0", id: msg.id, result: {} });
	}
	if (msg.method === "session/prompt") {
		promptCount += 1;
		const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
		const text = blocks.map((b) => (typeof b?.text === "string" ? b.text : "")).join("");
		record({ event: "prompt", n: promptCount, text });

		if (text.includes("followup")) {
			textChunk("followup-ok");
			return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
		}

		pendingId = msg.id;

		if (text.includes("concurrent")) {
			toolCall("t1", "run_command", { CommandLine: "sleep 1", WaitMsBeforeAsync: 5000 });
			toolCall("t2", "read_file", { Path: "a.ts" });
			setTimeout(() => {
				record({ event: "tool_done", id: "t1" });
				toolDone("t1");
			}, 40);
			setTimeout(() => {
				record({ event: "tool_done", id: "t2" });
				toolDone("t2");
			}, 90);
			setTimeout(() => {
				if (pendingId === msg.id) {
					pendingId = null;
					send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
				}
			}, 300);
			return;
		}

		if (text.includes("tool-error")) {
			toolCall("t1", "run_command", { CommandLine: "false", WaitMsBeforeAsync: 5000 });
			setTimeout(() => {
				record({ event: "tool_error", id: "t1" });
				toolDone("t1", "failed", "exit status 1");
			}, 50);
			setTimeout(() => {
				if (pendingId === msg.id) {
					pendingId = null;
					send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
				}
			}, 300);
			return;
		}

		if (text.includes("bg-shaped-text")) {
			// Emit text while a WaitMsBeforeAsync foreground command is still running:
			// steering must still wait until tool_done completes.
			toolCall("t1", "run_command", { CommandLine: "echo hi", WaitMsBeforeAsync: 5000 });
			setTimeout(() => {
				record({ event: "text_during_tool" });
				textChunk("working...");
			}, 25);
			setTimeout(() => {
				record({ event: "tool_done", id: "t1" });
				toolDone("t1");
			}, 90);
			setTimeout(() => {
				if (pendingId === msg.id) {
					pendingId = null;
					textChunk("finished");
					send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
				}
			}, 300);
			return;
		}

		if (text.includes("parked-tool")) {
			toolCall("t1", "read_file", { Path: "x.ts" });
			setTimeout(() => {
				record({ event: "tool_done", id: "t1" });
				toolDone("t1");
			}, 50);
			setTimeout(() => {
				if (pendingId === msg.id) {
					pendingId = null;
					textChunk("parked-finished");
					send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
				}
			}, 160);
			return;
		}

		// Default: single tool completing cleanly
		toolCall("t1", "read_file", { Path: "x.ts" });
		setTimeout(() => {
			record({ event: "tool_done", id: "t1" });
			toolDone("t1");
		}, 50);
		setTimeout(() => {
			if (pendingId === msg.id) {
				pendingId = null;
				textChunk("normal-end");
				send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
			}
		}, mode === "complete-after-tool" ? 100 : 300);
		return;
	}

	if (msg.method === "session/cancel") {
		record({ event: "cancel" });
		if (pendingId === null) return;
		const id = pendingId;
		if (mode === "cancel-ok") {
			pendingId = null;
			send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
		} else if (mode === "cancel-32800") {
			pendingId = null;
			send({ jsonrpc: "2.0", id, error: { code: -32800, message: "Request cancelled" } });
		} else if (mode === "cancel-crash") {
			process.exit(1);
		} else if (mode === "cancel-refusal") {
			pendingId = null;
			send({ jsonrpc: "2.0", id, result: { stopReason: "refusal" } });
		}
		// ignore-cancel: leave pendingId unanswered
	}
});
