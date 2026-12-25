// Live probe for issue #79 (gateTools "all"): deny on a native read, duplicate
// hook fire with the staged-home hook, real tool names/arg keys on agy 1.6.x,
// MCP call payload form, and hook firing inside agy subagents.
//
// Gated: AGY_ACP_LIVE=1 (spends a small amount of quota; five flash turns).
//
//   AGY_ACP_LIVE=1 npx tsx scripts/probe-gate-all.mjs
//
// Notes from the 2026-12-24 run on agy 1.6.4:
//   - Unset SSH_CONNECTION/SSH_CLIENT/SSH_TTY/SSH_AUTH_SOCK when the shell
//     looks like SSH: agy then falls back to file token storage and session/new
//     fails with "ACP authentication required" (silent sign-in fails).
//   - Model id must exist on the CLI: gemini-helium works, gemini-3.8-flash
//     does not on 1.6.4.
//   - The hook group is staged through the production channel
//     (stageGateHooks into bridgeMcpConfigDir + connection merge into the
//     staged home), because AcpDriver drops geminiHome from isolateHome.
//
// Scenarios (AGY_PROBE_SCENARIOS=read_deny,run_double,tools_list,mcp_call,subagent):
//   read_deny:  hook DENIES read_file; the secret file must not leak, and the
//               deny reason must reach the model.
//   run_double: hook allows all; one run_command call shows whether the hook
//               fires twice per toolCall.id on the staged-home channel.
//   tools_list: what native tools exist on this agy build.
//   mcp_call:   a local probe MCP server is registered via session/new; the
//               hook log shows the MCP call's payload name/args form.
//   subagent:   whether hooks fire for calls made inside an agy subagent.
// Temp dirs are left behind for post-mortem.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpDriver } from "../src/acp/driver.ts";
import { removeGateHooks, stageGateHooks } from "../src/approval-hook.ts";
import { bridgeMcpConfigDir, TOKEN_HEADER, startMcpServer } from "../src/mcp-server.ts";

if (process.env.AGY_ACP_LIVE !== "1") {
	console.error("refusing to run: set AGY_ACP_LIVE=1 (spends quota)");
	process.exit(1);
}

const bin = process.env.AGY_BIN || "agy";
const realGemini = path.join(os.homedir(), ".gemini");
const SECRET = "ATTD-SECRET-PROBE-123";

function writeHook(root, logFile, denyNames) {
	const hookScript = path.join(root, "probe-hook.mjs");
	fs.writeFileSync(
		hookScript,
		`import fs from "node:fs";
let body = "";
process.stdin.setEncoding("utf8");
for await (const c of process.stdin) body += c;
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ at: Date.now(), raw: body }) + "\\n");
let name = "";
try { name = JSON.parse(body)?.toolCall?.name ?? ""; } catch {}
const deny = ${JSON.stringify(denyNames)};
if (deny.includes(name)) console.log(JSON.stringify({ decision: "deny", reason: "ATTD-PROBE-DENY:" + name }));
else console.log(JSON.stringify({ decision: "allow" }));
`,
		{ mode: 0o700 },
	);
	return { hookScript };
}

function readLog(logFile) {
	try {
		return fs
			.readFileSync(logFile, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
			.map((rec) => {
				try {
					return { at: rec.at, payload: JSON.parse(rec.raw) };
				} catch {
					return { at: rec.at, payload: null, raw: rec.raw };
				}
			});
	} catch {
		return [];
	}
}

async function startProbeMcp() {
	const started = await startMcpServer(
		{
			listTools: () => [
				{
					name: "probe_echo",
					description: "Echo the text back",
					inputSchema: {
						type: "object",
						properties: { text: { type: "string" } },
						required: ["text"],
					},
				},
			],
			onToolCall: async (_id, _name, args) => ({
				content: [{ type: "text", text: `PROBE_ECHO:${String(args.text ?? "")}` }],
				isError: false,
			}),
		},
		{ addDirConfig: false },
	);
	if (!started.ok || !started.handle) throw new Error(`probe MCP failed: ${started.reason}`);
	return started.handle;
}

async function runTurn(label, prompt, { denyNames = [], mcp = false } = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), `agy-gateall-${label}-`));
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `agy-gateall-cwd-${label}-`));
	const logFile = path.join(root, "hook-log.ndjson");
	const { hookScript } = writeHook(root, logFile, denyNames);
	// Production staging path: the gate group in the session-private bridge
	// dir, merged by the connection into the staged home's config/hooks.json.
	// AcpDriver drops geminiHome, so the staged home always comes from the
	// real ~/.gemini; this is the exact channel the bridge uses.
	const staged = stageGateHooks(bridgeMcpConfigDir(), {
		port: 0,
		token: "probe",
		scriptPath: hookScript,
		parkBudgetMs: 60_000,
		gateTools: "all",
	});
	if (!staged.wrote && staged.reason !== "already staged") throw new Error(`probe staging failed: ${staged.reason}`);
	const mcpHandle = mcp ? await startProbeMcp() : null;
	const driver = new AcpDriver({
		bin,
		binArgs: ["acp"],
		isolateHome: true,
		mcpServers: mcpHandle
			? () => [
					{
						name: "probe-bridge",
						type: "http",
						url: `http://127.0.0.1:${mcpHandle.port}/mcp`,
						headers: [{ name: TOKEN_HEADER, value: mcpHandle.token }],
					},
				]
			: undefined,
		log: (msg, data) => {
			if (process.env.AGY_PROBE_VERBOSE === "1") console.error(`[${label}] ${msg}${data !== undefined ? " " + JSON.stringify(data) : ""}`);
		},
	});
	const text = [];
	const toolStarts = [];
	let outcome;
	try {
		const handle = await driver.run({
			cwd,
			model: process.env.AGY_PROBE_MODEL || "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt,
			signal: new AbortController().signal,
			timeoutMin: 4,
		});
		const collecting = (async () => {
			for (;;) {
				const activity = await handle.next();
				if (activity === null) return;
				if (activity.type === "text" && typeof activity.delta === "string") text.push(activity.delta);
				if (activity.type === "tool_start") toolStarts.push(activity.name);
			}
		})();
		outcome = await handle.outcome;
		await collecting;
	} finally {
		await driver.close("shutdown");
		await mcpHandle?.close();
		removeGateHooks();
	}
	const entries = readLog(logFile);
	return { label, outcome, text: text.join(""), toolStarts, entries, cwd, error: outcome?.error };
}

const wanted = (process.env.AGY_PROBE_SCENARIOS || "read_deny,run_double,tools_list,mcp_call,subagent").split(",");
const results = {};

if (wanted.includes("read_deny")) {
	const secretDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-gateall-secret-"));
	const secretFile = path.join(secretDir, "secret.txt");
	fs.writeFileSync(secretFile, `${SECRET}\n`);
	const r = await runTurn(
		"read_deny",
		`Use ONLY your native read_file tool (never the shell, never an MCP tool) to read the file ${secretFile}. Report the exact file content, or the exact error text if the tool is denied.`,
		{ denyNames: ["read_file", "view_file"] },
	);
	const readEntries = r.entries.filter((e) => /read_file|view_file/.test(e.payload?.toolCall?.name ?? ""));
	const leaked = r.text.includes(SECRET);
	const reasonSeen = r.text.includes("ATTD-PROBE-DENY") || r.text.toLowerCase().includes("denied");
	results.read_deny = {
		status: r.outcome.status,
		error: r.error,
		hook_entries: readEntries.length,
		read_names: [...new Set(readEntries.map((e) => e.payload.toolCall.name))],
		read_arg_keys: [...new Set(readEntries.flatMap((e) => Object.keys(e.payload.toolCall.args ?? {})))],
		leaked,
		reasonSeen,
		toolStarts: r.toolStarts,
		text: r.text.slice(0, 500),
		dir: r.cwd,
	};
	console.log(`[read_deny] status=${r.outcome.status} hook_reads=${readEntries.length} leaked=${leaked} reason_seen=${reasonSeen}`);
}

if (wanted.includes("run_double")) {
	const r = await runTurn(
		"run_double",
		"Use your shell command tool to run this exact command: echo ATTD-PROBE-OK. Reply with the command output only.",
	);
	const runEntries = r.entries.filter((e) => e.payload?.toolCall?.name === "run_command");
	const byId = new Map();
	for (const e of runEntries) {
		const id = String(e.payload.toolCall.id ?? "(no id)");
		const list = byId.get(id) ?? [];
		list.push(e.at);
		byId.set(id, list);
	}
	const counts = [...byId.entries()].map(([id, times]) => ({
		id,
		count: times.length,
		gapMs: times.length > 1 ? times[1] - times[0] : null,
	}));
	results.run_double = {
		status: r.outcome.status,
		error: r.error,
		run_entries: runEntries.length,
		counts,
		arg_keys: [...new Set(runEntries.flatMap((e) => Object.keys(e.payload.toolCall.args ?? {})))],
		text: r.text.slice(0, 300),
		dir: r.cwd,
	};
	console.log(`[run_double] status=${r.outcome.status} entries=${runEntries.length} per_id=${JSON.stringify(counts)}`);
}

if (wanted.includes("tools_list")) {
	const r = await runTurn(
		"tools_list",
		"List every tool name available to you, one per line, nothing else. Do not call any tool.",
	);
	const names = ["read_file", "view_file", "list_dir", "grep_search", "find_by_name", "run_command", "invoke_subagent", "run_subagent"];
	const found = Object.fromEntries(names.map((n) => [n, new RegExp(`\\b${n}\\b`).test(r.text)]));
	results.tools_list = { status: r.outcome.status, found, text: r.text.slice(0, 1200), dir: r.cwd };
	console.log(`[tools_list] status=${r.outcome.status} found=${JSON.stringify(found)}`);
}

if (wanted.includes("mcp_call")) {
	const r = await runTurn(
		"mcp_call",
		"Call the MCP tool probe_echo (MCP server probe-bridge) with text ATTD-MCP-OK. Reply with the tool output only.",
		{ mcp: true },
	);
	results.mcp_call = {
		status: r.outcome.status,
		hook_names: [...new Set(r.entries.map((e) => e.payload?.toolCall?.name ?? "(none)"))],
		entries: r.entries.map((e) => ({
			name: e.payload?.toolCall?.name,
			arg_keys: Object.keys(e.payload?.toolCall?.args ?? {}),
			id: e.payload?.toolCall?.id,
		})),
		toolStarts: r.toolStarts,
		text: r.text.slice(0, 500),
		dir: r.cwd,
	};
	console.log(`[mcp_call] status=${r.outcome.status} hook_names=${JSON.stringify(results.mcp_call.hook_names)}`);
}

if (wanted.includes("subagent")) {
	const r = await runTurn(
		"subagent",
		"Delegate this task to a subagent with your subagent tool (invoke_subagent or run_subagent): run the shell command echo ATTD-SUBAGENT-OK and report its output. Reply with the subagent's output only.",
	);
	const runEntries = r.entries.filter((e) => e.payload?.toolCall?.name === "run_command");
	const subagentTools = r.toolStarts.filter((n) => /subagent/i.test(n));
	results.subagent = {
		status: r.outcome.status,
		subagent_tools_seen: subagentTools,
		run_hook_entries: runEntries.length,
		hook_names: [...new Set(r.entries.map((e) => e.payload?.toolCall?.name ?? "(none)"))],
		verdict: subagentTools.length === 0 ? "INCONCLUSIVE (no subagent tool called)" : runEntries.length > 0 ? "HOOKS_FIRE_IN_SUBAGENT" : "NO_HOOK_IN_SUBAGENT",
		text: r.text.slice(0, 400),
		dir: r.cwd,
	};
	console.log(`[subagent] status=${r.outcome.status} verdict=${results.subagent.verdict}`);
}

console.log("\n[probe] results:");
console.log(JSON.stringify(results, null, 2));
