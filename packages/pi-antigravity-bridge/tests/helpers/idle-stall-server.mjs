// Scripted ACP server for idle-stall tests (issue #90). Modes via IDLE_MODE:
// cancel-ok (answer session/cancel with cancelled), cancel-delay (120ms later),
// cancel-error (answer the prompt with a JSON-RPC error), cancel-refusal
// (answer with stopReason refusal), ignore-cancel (never answer).
import readline from "node:readline";
import fs from "node:fs";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const mode = process.env.IDLE_MODE || "cancel-ok";
const cancelMarker = process.env.CANCEL_MARKER || "";
const promptCountFile = process.env.PROMPT_COUNT_FILE || "";
let pending = null;
let prompts = 0;
const bump = () => {
	prompts += 1;
	if (promptCountFile) fs.writeFileSync(promptCountFile, String(prompts));
};
const chunk = (text) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
	if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-1" } });
	if (msg.method === "session/load") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-1" } });
	if (msg.method === "session/set_mode" || msg.method === "session/set_model" || msg.method === "session/set_config_option") return send({ jsonrpc: "2.0", id: msg.id, result: {} });
	if (msg.method === "session/prompt") {
		bump();
		const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
		const text = blocks.map((b) => (typeof b?.text === "string" ? b.text : "")).join("");
		if (text.includes("quick")) {
			chunk("quick-ok");
			return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
		}
		if (text.includes("first")) {
			chunk("first-ok");
			return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
		}
		pending = msg.id;
		return;
	}
	if (msg.method === "session/cancel") {
		if (cancelMarker) fs.writeFileSync(cancelMarker, "cancel");
		if (pending === null) return;
		const id = pending;
		if (mode === "cancel-ok") {
			pending = null;
			send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
		} else if (mode === "cancel-delay") {
			pending = null;
			setTimeout(() => send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } }), 120);
		} else if (mode === "cancel-error") {
			pending = null;
			send({ jsonrpc: "2.0", id, error: { code: -32000, message: "cancel failed" } });
		} else if (mode === "cancel-refusal") {
			pending = null;
			send({ jsonrpc: "2.0", id, result: { stopReason: "refusal" } });
		} else if (mode === "cancel-end-turn") {
			// The turn completed just before the cancel landed: its result must win.
			pending = null;
			chunk("late-ok");
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		}
		// ignore-cancel: leave pending unanswered
	}
});
