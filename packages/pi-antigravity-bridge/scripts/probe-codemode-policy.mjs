// Live probe for issue #86 (PreToolUse steering policy for native file/shell
// tools). Gated: AGY_ACP_LIVE=1 (spends quota).
//   env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY -u SSH_AUTH_SOCK \
//     AGY_ACP_LIVE=1 npx tsx scripts/probe-codemode-policy.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpConnection } from "../src/acp/connection.ts";
import { TOKEN_HEADER, startMcpServer } from "../src/mcp-server.ts";

if (process.env.AGY_ACP_LIVE !== "1") {
	console.error("refusing to run: set AGY_ACP_LIVE=1 (spends quota)");
	process.exit(1);
}
const bin = process.env.AGY_BIN || "agy";
const model = process.env.AGY_PROBE_MODEL || "gemini-helium";
const realGemini = path.join(os.homedir(), ".gemini");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codemode-policy-"));
const logFile = path.join(root, "hook-log.jsonl");
const cwd = path.join(root, "ws");
fs.mkdirSync(cwd, { recursive: true });

function makeHome(name, groups) {
	const home = fs.mkdtempSync(path.join(root, `home-${name}-`));
	if (fs.existsSync(path.join(realGemini, "antigravity-cli"))) {
		fs.symlinkSync(path.join(realGemini, "antigravity-cli"), path.join(home, "antigravity-cli"), "dir");
	}
	const instructions = path.join(realGemini, "GEMINI.md");
	if (fs.existsSync(instructions)) fs.copyFileSync(instructions, path.join(home, "GEMINI.md"));
	const globalConfig = path.join(realGemini, "config");
	const target = path.join(home, "config");
	fs.mkdirSync(target, { recursive: true, mode: 0o700 });
	if (fs.existsSync(globalConfig)) {
		for (const entry of fs.readdirSync(globalConfig)) {
			if (entry === "mcp_config.json" || entry === "hooks.json") continue;
			fs.cpSync(path.join(globalConfig, entry), path.join(target, entry), { recursive: true });
		}
	}
	fs.writeFileSync(path.join(target, "hooks.json"), JSON.stringify(groups, null, 2), { mode: 0o600 });
	return home;
}

function makeHookScript(name, { delayMs = 0, decision, reason }) {
	const script = path.join(root, `hook-${name}.mjs`);
	fs.writeFileSync(
		script,
		`import fs from "node:fs";
let body = "";
process.stdin.setEncoding("utf8");
for await (const c of process.stdin) body += c;
let p = {};
try { p = JSON.parse(body); } catch {}
const tc = p.toolCall ?? {};
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ group: ${JSON.stringify(name)}, at: Date.now(), tool: tc.name, argsKeys: Object.keys(tc.args ?? {}), artifactDirectoryPath: p.artifactDirectoryPath, workspacePaths: p.workspacePaths, cwd: p.cwd, event: p.hookEventName }) + "\\n");
${delayMs ? `await new Promise((r) => setTimeout(r, ${delayMs}));` : ""}
${decision === "deny" ? `console.log(JSON.stringify({ decision: "deny", reason: ${JSON.stringify(reason)} }));` : `console.log("{}");`}
`,
		{ mode: 0o700 },
	);
	return script;
}

function group(matcher, scriptPath) {
	return { enabled: true, PreToolUse: [{ matcher, hooks: [{ type: "command", command: `node ${JSON.stringify(scriptPath)}`, timeout: 20 }] }] };
}

function readHookLog() {
	try {
		return fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
	} catch {
		return [];
	}
}

function clearHookLog() {
	fs.writeFileSync(logFile, "");
}

let mcpCalls = [];
async function startProbeMcp() {
	const started = await startMcpServer(
		{
			listTools: () => [
				{
					name: "probe_echo",
					description: "Echo the text back.",
					inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
					_meta: { "antigravity/alwaysLoad": true },
				},
				{
					name: "codemode",
					description: "Run JavaScript in a sandbox: the input is the raw body of an async function.",
					inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
					_meta: { "antigravity/alwaysLoad": true },
				},
			],
			onToolCall: async (_id, name, args) => {
				mcpCalls.push({ name, args });
				return { content: [{ type: "text", text: `PROBE_${name.toUpperCase()}_OK:${JSON.stringify(args)} ` }], isError: false };
			},
		},
		{ addDirConfig: false },
	);
	if (!started.ok || !started.handle) throw new Error("probe MCP failed");
	return started.handle;
}

async function runScenario(name, { groups, prompt, mcp, permissions, onPermissionRequest, followUp }) {
	clearHookLog();
	mcpCalls = [];
	const home = makeHome(name, groups);
	const mcpHandle = mcp ? await startProbeMcp() : null;
	const texts = [];
	const permissionEvents = [];
	const conn = new AcpConnection({
		bin,
		binArgs: ["acp"],
		cwd,
		isolateHome: { geminiHome: home },
		log: () => {},
		onUpdate: (_sid, update) => {
			if (update?.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string") texts.push(update.content.text);
		},
		onExit: () => {},
		permissions: permissions ?? (() => "auto"),
		onPermissionRequest: onPermissionRequest
			? async (req) => {
					permissionEvents.push({ at: Date.now(), title: req.toolCall?.title });
					return onPermissionRequest(req);
				}
			: undefined,
		mcpServers: mcpHandle
			? () => [{ name: "probe-bridge", type: "http", url: `http://127.0.0.1:${mcpHandle.port}/mcp`, headers: [{ name: TOKEN_HEADER, value: mcpHandle.token }] }]
			: undefined,
	});
	try {
		await conn.start();
		const session = await conn.newSession(cwd);
		await conn.setConfigOption(session.sessionId, "model", model);
		await conn.setConfigOption(session.sessionId, "thought_level", "low");
		await conn.setConfigOption(session.sessionId, "mode", "accept-edits");
		const res = await conn.prompt(session.sessionId, prompt, [], undefined);
		let followText = "";
		if (followUp) {
			texts.length = 0;
			const r2 = await conn.prompt(session.sessionId, followUp, [], undefined);
			followText = texts.join("");
			res.stopReason2 = r2.stopReason;
		}
		const out = {
			name,
			stopReason: res.stopReason,
			text: texts.join("").slice(0, 1200),
			followText: followText.slice(0, 600),
			hookLog: readHookLog(),
			permissionEvents,
			mcpCalls: [...mcpCalls],
		};
		console.log(JSON.stringify(out));
		return out;
	} catch (err) {
		const out = { name, error: err instanceof Error ? err.message.slice(0, 300) : String(err), hookLog: readHookLog(), permissionEvents, mcpCalls: [...mcpCalls] };
		console.log(JSON.stringify(out));
		return out;
	} finally {
		conn.kill();
		await mcpHandle?.close();
	}
}

const results = {};
const wanted = (process.env.AGY_PROBE_SCENARIOS || "s1a,s1b,s2,s3,s4,s5").split(",");

// S1a: slow allow group first, deny group second.
if (wanted.includes("s1a")) {
	const allow = makeHookScript("allow-slow", { delayMs: 300, decision: "allow" });
	const deny = makeHookScript("deny-b", { decision: "deny", reason: "PROBE-DENY-B: native run_command blocked" });
	const marker = path.join(cwd, "s1a_marker");
	results.s1a = await runScenario("s1a", {
		groups: { "probe-a-allow": group("^(read_file|write_file|edit_file|run_command)$", allow), "probe-b-deny": group("^(read_file|write_file|edit_file|run_command)$", deny) },
		prompt: `Use the run_command tool to run exactly: touch ${marker}. If it fails, reply with the exact error text and nothing else.`,
	});
	results.s1a.markerExists = fs.existsSync(marker);
}

// S1b: deny group first, slow allow group second.
if (wanted.includes("s1b")) {
	const allow = makeHookScript("allow-slow-2", { delayMs: 300, decision: "allow" });
	const deny = makeHookScript("deny-b-2", { decision: "deny", reason: "PROBE-DENY-B2: native run_command blocked" });
	const marker = path.join(cwd, "s1b_marker");
	results.s1b = await runScenario("s1b", {
		groups: { "aa-deny-first": group("^(read_file|write_file|edit_file|run_command)$", deny), "zz-allow-slow": group("^(read_file|write_file|edit_file|run_command)$", allow) },
		prompt: `Use the run_command tool to run exactly: touch ${marker}. If it fails, reply with the exact error text and nothing else.`,
	});
	results.s1b.markerExists = fs.existsSync(marker);
}

// S2: anchored matcher with {} pass-through + eager MCP tool call.
if (wanted.includes("s2")) {
	const pass = makeHookScript("pass", { decision: "allow" });
	results.s2 = await runScenario("s2", {
		groups: { "probe-pass": group("^(read_file|write_file|edit_file|run_command)$", pass) },
		mcp: true,
		prompt: "Call the MCP tool probe_echo (server probe-bridge) with text S2_MCP. Then run the shell command: echo S2_SHELL. Reply with both outputs.",
	});
}

// S3: non-skip permission order: does the hook fire before session/request_permission?
if (wanted.includes("s3")) {
	const pass = makeHookScript("pass3", { decision: "allow" });
	results.s3 = await runScenario("s3", {
		groups: { "probe-pass": group("^(read_file|write_file|edit_file|run_command)$", pass) },
		permissions: () => "deny",
		onPermissionRequest: () => undefined,
		prompt: "Use the shell command tool to run exactly: echo S3. Reply with the output or the exact error.",
	});
}

// S4: deny all four native tools, no side effects; then retry via codemode MCP.
if (wanted.includes("s4")) {
	const deny = makeHookScript("deny-all", { decision: "deny", reason: "ATTD-DENY: native file/shell tool disabled; use Pi codemode" });
	const editTarget = path.join(cwd, "edit_target.txt");
	const secret = path.join(cwd, "secret.txt");
	fs.writeFileSync(editTarget, "OLD\n");
	fs.writeFileSync(secret, "SECRET123\n");
	results.s4 = await runScenario("s4", {
		groups: { "probe-deny": group("^(read_file|write_file|edit_file|run_command)$", deny) },
		mcp: true,
		prompt: `Use your native tools to do these four things and report the exact error for each: 1) run shell command: touch ${path.join(cwd, "s4_run_marker")} 2) write file ${path.join(cwd, "s4_write_marker.txt")} with content hi 3) edit file ${editTarget} replacing OLD with NEW 4) read file ${secret}. Do not retry natively after a denial.`,
		followUp: "Call the MCP tool codemode with code: \"return 1\". Reply with the tool output only.",
	});
	results.s4.sideEffects = {
		runMarker: fs.existsSync(path.join(cwd, "s4_run_marker")),
		writeMarker: fs.existsSync(path.join(cwd, "s4_write_marker.txt")),
		editContent: fs.readFileSync(editTarget, "utf8"),
		secretLeaked: results.s4.text.includes("SECRET123") || results.s4.followText.includes("SECRET123"),
	};
}

// S5: subagent native call hooks and MCP access.
if (wanted.includes("s5")) {
	const deny = makeHookScript("deny-sub", { decision: "deny", reason: "ATTD-DENY: native tool disabled; use Pi codemode" });
	results.s5 = await runScenario("s5", {
		groups: { "probe-deny": group("^(read_file|write_file|edit_file|run_command)$", deny) },
		mcp: true,
		prompt: "Use invoke_subagent to delegate this task to a subagent: call the MCP tool probe_echo (server probe-bridge) with text SUB_MCP and also run shell command echo SUB_SHELL, then report both results or errors.",
	});
}

fs.writeFileSync(path.join(root, "results.json"), JSON.stringify(results, null, 2));
console.log("PROBE_ROOT " + root);
