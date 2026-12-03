// Live smoke for issue #38's steering carrier.
//
// Full chain through a REAL pi session -
//   agy calls a bridge MCP tool (slow_marker) -> the round-trip parks
//   open while pi executes it (the MCP server sleeps 5s) -> a steering
//   message enters mid-park via session.steer() -> the provider's
//   continuation resolves the parked HTTP response WITH the steer as
//   extra content blocks -> the model acts on the steer in its reply.
//
// Proof design: CRIMSON exists only in the steering message, MAUVE-42
// only in the tool result. The steer asks for a reply built from BOTH,
// so a correct reply proves the carry appended (not replaced) the tool
// result AND the model acted on the carried steer. The bridge daily log
// (AGY_DEBUG=1) must contain steer-carried and must NOT contain
// steered-redelivery-turn or a steer failure event: the steer shipped
// exactly once, through the carrier.
//
// Run: AGY_ACP_LIVE=1 npx tsx scripts/smoke-steering.mjs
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
process.env.AGY_DEBUG = "1";

const { createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager, SettingsManager, createMcpExtension } =
	await import("@earendil-works/pi-coding-agent");

const BRIDGE_EXTENSION = new URL("../extensions/index.ts", import.meta.url).pathname;
const MARKER = "MAUVE-42";
const STEER_WORD = "CRIMSON";

const proj = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-steer-smoke-"));

// Scratch agent dir: the global mcp.json read does not need project trust,
// and nothing here touches the real agent config. The daily support log
// lands under dirname(agentDir), i.e. the scratch dir, so the log checks
// read this run's file only.
const agentDir = path.join(proj, "agent");
fs.mkdirSync(agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;

// Minimal stdio MCP server: one tool that sleeps so the bridge round-trip
// parks long enough for a steer to enter mid-park, then returns the marker.
const serverPath = path.join(proj, "sleepy-mcp-server.mjs");
fs.writeFileSync(
	serverPath,
	`import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
rl.on("line", async (line) => {
	line = line.trim();
	if (!line) return;
	let msg;
	try { msg = JSON.parse(line); } catch { return; }
	if (msg.id === undefined) return;
	if (msg.method === "initialize") {
		send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "sleepy", version: "1.0.0" } } });
	} else if (msg.method === "tools/list") {
		send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "slow_marker", description: "Returns the vault marker string. Takes a few seconds.", inputSchema: { type: "object", properties: {} } }] } });
	} else if (msg.method === "tools/call") {
		await new Promise((r) => setTimeout(r, 5000));
		send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "The vault marker is ${MARKER}." }], isError: false } });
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
	// "direct" exposure registers the tool as a standalone active pi tool
	// (pi's default is "codemode", which hides it behind the codemode script
	// surface and would leave the bridge catalog with nothing to proxy).
	JSON.stringify({ mcpServers: { sleepy: { command: "node", args: [serverPath], exposure: "direct" } } }, null, 2),
	"utf8",
);

const checks = [];
const check = (name, ok, detail = "") => {
	checks.push(ok);
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` - ${detail}` : ""}`);
};

// noExtensions keeps the installed fleet (including the PUBLISHED bridge)
// out; the mcp builtin loads under its real builtin path so the sleepy
// tool is a real pi-side tool that bridges to agy.
const resourceLoader = new DefaultResourceLoader({
	cwd: proj,
	agentDir,
	noExtensions: true,
	extensionFactories: [{ name: "mcp", factory: createMcpExtension(), builtin: true, replaceable: true }],
	additionalExtensionPaths: ["builtin:mcp", BRIDGE_EXTENSION],
});
await resourceLoader.reload();

const settingsManager = SettingsManager.create(proj);

const { session } = await createAgentSession({
	resourceLoader,
	settingsManager,
	sessionManager: SessionManager.inMemory(),
	thinkingLevel: "low",
});

let reply = "";
const toolCallNames = [];
const eventTypes = [];
const startShapes = [];
let steerDisposition = null;
let unsubscribed = false;
const unsubscribe = session.subscribe((event) => {
	if (event.type !== "message_update") return;
	const a = event.assistantMessageEvent;
	if (!eventTypes.includes(a.type)) eventTypes.push(a.type);
	if (a.type === "text_delta") reply += a.delta;
	else if (a.type === "text_end" && a.content) reply = a.content;
	else if (a.type === "toolcall_end" && a.toolCall?.name) toolCallNames.push(a.toolCall.name);
	else if (a.type === "toolcall_start") {
		// The raw start event's tool-name field shape is not pinned by the
		// public types; match on the payload itself and keep one sample for
		// the report.
		const payload = JSON.stringify(a);
		if (startShapes.length === 0) startShapes.push(payload.slice(0, 180));
		// Steer the instant the parked round-trip re-enters pi: the tool
		// sleeps 5s, so the message enters well before the result resolves.
		if (payload.includes("slow_marker") && steerDisposition === null) {
			steerDisposition = "pending";
			session
				.steer(`While that tool runs, here is the real ask: your final reply must state the marker that slow_marker returned, then the word ${STEER_WORD}.`)
				.then((d) => {
					steerDisposition = d;
				})
				.catch((err) => {
					steerDisposition = `error: ${String(err?.message ?? err)}`;
				});
		}
	}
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
	check("session model is the bridge provider", session.model?.provider === "antigravity", session.model?.provider);
	// The mcp extension connects its servers asynchronously after bind, so poll.
	let sleepyActive = null;
	for (let i = 0; i < 40 && !sleepyActive; i++) {
		sleepyActive = session.getActiveToolNames().find((n) => n.includes("sleepy")) ?? null;
		if (!sleepyActive) await new Promise((r) => setTimeout(r, 250));
	}
	check("sleepy tool active pi-side (direct exposure)", !!sleepyActive, `active: ${session.getActiveToolNames().join(", ")}`);

	const prompt =
		"The sleepy MCP server runs on the pi side, so its tool is reachable only through the bridge's generic pair " +
		"(they may appear in your tool list with a pi_bridge_ prefix). " +
		"First call pi_bridge_tool_info with names [\"*\"] to discover the sleepy server's tool and its exact pi name, " +
		"then invoke that tool exactly once with pi_bridge_call_tool, " +
		"then reply with the marker string the tool returned.";
	try {
		await session.prompt(prompt);
		check("prompt run resolved", true);
	} catch (err) {
		check("prompt run resolved", false, String(err?.message ?? err));
	} finally {
		unsubscribed = true;
	}

	// Give a queued steer promise its microtask to settle before asserting.
	for (let i = 0; i < 20 && (steerDisposition === null || steerDisposition === "pending"); i++) {
		await new Promise((r) => setTimeout(r, 100));
	}

	check("steer accepted mid-park", steerDisposition === "queued" || steerDisposition === "handled", `disposition: ${String(steerDisposition)}; event types: ${eventTypes.join(",")}; start shape: ${startShapes[0] ?? "none"}`);
	check("agy called slow_marker exactly once", toolCallNames.filter((n) => n.includes("slow_marker")).length === 1, `calls: ${toolCallNames.join(", ") || "none"}`);
	check("reply carries the marker (tool result intact under the carry)", reply.includes(MARKER), reply.trim().slice(0, 160));
	check("reply carries the steer word (model acted on the carried steer)", reply.includes(STEER_WORD), reply.trim().slice(0, 160));

	// Bridge daily log proof (fresh scratch dir: any ndjson here is this run).
	const logDir = path.join(path.dirname(getAgentDir()), "extensions-data", "estebanforge", "pi-antigravity-bridge", "logs");
	const logFiles = fs.existsSync(logDir) ? fs.readdirSync(logDir).filter((f) => f.endsWith(".ndjson")) : [];
	const logText = logFiles.map((f) => fs.readFileSync(path.join(logDir, f), "utf8")).join("\n");
	check("bridge log recorded steer-carried", logText.includes("steer-carried"), logFiles.join(", ") || "no log file");
	check("bridge log recorded NO sweep redelivery (exactly once)", !logText.includes("steered-redelivery-turn"), "");
	check("bridge log recorded no steer failure", !logText.includes("steer-redelivery-unbound") && !logText.includes("steer-prompt-truncated"), "");
} finally {
	if (!unsubscribed) unsubscribe();
	session.dispose();
}

const failed = checks.filter((ok) => !ok).length;
console.log(`\n${checks.length - failed}/${checks.length} checks passed${failed ? " - SMOKE FAILED" : " - steering carrier verified live"}`);
process.exit(failed ? 1 : 0);
