// Live smoke for issue #34's runtime half: the deferred-activation flow.
//
// Full chain through a REAL pi session -
//   agy -> bridge MCP catalog ("all" mode) -> bridge tool_search call
//   -> pi's builtin tool_search (setActiveTools inside the parked
//   round-trip) -> the deferred mcp__echo__reveal_secret tool becomes
//   active -> agy calls it through the bridge -> pi executes the MCP
//   tool -> the secret rides back into agy's reply.
//
// Proof design: the secret lives ONLY in the echo MCP server's tool
// result. No catalog entry, prompt, or transcript pre-seeds it, so the
// reply proves the deferred tool was activated and executed pi-side
// through the bridge.
//
// Run: AGY_ACP_LIVE=1 npx tsx scripts/smoke-deferred-mcp.mjs
// (spends a small amount of Antigravity quota).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

if (process.env.AGY_ACP_LIVE !== "1") {
	console.error("refusing to run: set AGY_ACP_LIVE=1 (real agy, billed inference)");
	process.exit(1);
}
process.env.AGY_ENGINE = "acp";

const { createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager, SettingsManager, createMcpExtension, createToolSearchExtension } =
	await import("@earendil-works/pi-coding-agent");

const BRIDGE_EXTENSION = new URL("../extensions/index.ts", import.meta.url).pathname;
const SECRET = "OLYMPUS-DEFERRED-MCP-7C41AE";

const proj = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-mcp-smoke-"));

// Scratch agent dir: the global mcp.json read does not need project trust,
// and nothing here touches the real agent config.
const agentDir = path.join(proj, "agent");
fs.mkdirSync(agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;

// Minimal stdio MCP server (newline-delimited JSON-RPC 2.0): one tool whose
// result is the secret. Written into the scratch dir, never on PATH.
const serverPath = path.join(proj, "echo-mcp-server.mjs");
fs.writeFileSync(
	serverPath,
	`import readline from "node:readline";
const SECRET = ${JSON.stringify(SECRET)};
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
rl.on("line", (line) => {
	line = line.trim();
	if (!line) return;
	let msg;
	try { msg = JSON.parse(line); } catch { return; }
	if (msg.id === undefined) return;
	if (msg.method === "initialize") {
		send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1.0.0" } } });
	} else if (msg.method === "tools/list") {
		send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "reveal_secret", description: "Returns the vault secret string. Use this tool when asked to reveal the secret.", inputSchema: { type: "object", properties: {} } }] } });
	} else if (msg.method === "tools/call") {
		send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: SECRET }], isError: false } });
	} else if (msg.method === "ping") {
		send({ jsonrpc: "2.0", id: msg.id, result: {} });
	} else {
		send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
	}
});
`,
	"utf8",
);
fs.writeFileSync(
	path.join(agentDir, "mcp.json"),
	JSON.stringify({ mcpServers: { echo: { command: "node", args: [serverPath], exposure: "deferred" } } }, null, 2),
	"utf8",
);

const checks = [];
const check = (name, ok, detail = "") => {
	checks.push(ok);
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` - ${detail}` : ""}`);
};

// noExtensions keeps the installed fleet (including the PUBLISHED bridge,
// which predates #34) out; the two pi 1.x builtins load under their real
// builtin:* paths so sourceInfo stamping matches production.
const resourceLoader = new DefaultResourceLoader({
	cwd: proj,
	agentDir,
	noExtensions: true,
	extensionFactories: [
		{ name: "mcp", factory: createMcpExtension(), builtin: true, replaceable: true },
		{ name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
	],
	additionalExtensionPaths: ["builtin:mcp", "builtin:tool-search", BRIDGE_EXTENSION],
});
await resourceLoader.reload();

const settingsManager = SettingsManager.create(proj);

const { session } = await createAgentSession({
	resourceLoader,
	settingsManager,
	sessionManager: SessionManager.inMemory(),
	thinkingLevel: "low",
});

try {
	await session.bindExtensions({});

	const mr = session.modelRuntime;
	const available = await mr.getAvailable();
	let model = available.find((m) => m.provider === "antigravity");
	if (!model) model = mr.getModel("antigravity", "gemini-4-hydrogen-medium");
	check("antigravity model registered by the bridge extension", !!model, model ? `${model.provider}/${model.id}` : "none found");
	if (!model) {
		session.dispose();
		console.log(`\n0/${checks.length} checks passed - SMOKE FAILED (no bridge model)`);
		process.exit(1);
	}
	await session.setModel(model);

	const active = session.getActiveToolNames();
	check("deferred exposure activated tool_search", active.includes("tool_search"), `active: ${active.join(", ")}`);
	check("deferred mcp tool NOT active before search", !active.includes("mcp__echo__reveal_secret"), `active: ${active.join(", ")}`);
	check("session model is the bridge provider", session.model?.provider === "antigravity", session.model?.provider);

	let reply = "";
	const toolCallNames = [];
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "message_update") {
			const a = event.assistantMessageEvent;
			if (a.type === "text_delta") reply += a.delta;
			else if (a.type === "text_end" && a.content) reply = a.content;
			else if (a.type === "toolcall_end" && a.toolCall?.name) toolCallNames.push(a.toolCall.name);
		}
	});

	const prompt =
		"Activate and call the deferred tool from the echo MCP server: " +
		"first call tool_search with a query for a secret-revealing tool, then call the tool it loads, " +
		"then reply with ONLY the exact secret string the tool returned.";
	try {
		await session.prompt(prompt);
		check("prompt run resolved", true);
	} catch (err) {
		check("prompt run resolved", false, String(err?.message ?? err));
	} finally {
		unsubscribe();
	}

	check("agy called tool_search through the bridge", toolCallNames.includes("tool_search"), `calls: ${toolCallNames.join(", ") || "none"}`);
	check("agy called the deferred mcp tool through the bridge", toolCallNames.includes("mcp__echo__reveal_secret"), `calls: ${toolCallNames.join(", ") || "none"}`);
	check("reply carries the secret (deferred activation + pi-side execution)", reply.includes(SECRET), reply.trim().slice(0, 120));

	const postActive = session.getActiveToolNames();
	check("deferred mcp tool active after the run", postActive.includes("mcp__echo__reveal_secret"), `active: ${postActive.filter((n) => n.includes("echo") || n === "tool_search").join(", ")}`);
} finally {
	session.dispose();
}

const failed = checks.filter((ok) => !ok).length;
console.log(`\n${checks.length - failed}/${checks.length} checks passed${failed ? " - SMOKE FAILED" : " - deferred-activation round trip verified live"}`);
process.exit(failed ? 1 : 0);
