// Live probe for issue #88 (extra codemodeNativeRules coverage): does agy 1.6.4 fire PreToolUse hooks for the
// additional native tools (schedule, ask_question, search_web, invoke_subagent, ...), with which exact toolCall.name,
// and is a deny honored? Gated: AGY_ACP_LIVE=1 (spends quota).
//   env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY -u SSH_AUTH_SOCK \
//     AGY_ACP_LIVE=1 npx tsx scripts/probe-codemode-rules.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpConnection } from "../src/acp/connection.ts";

if (process.env.AGY_ACP_LIVE !== "1") {
	console.error("refusing to run: set AGY_ACP_LIVE=1 (spends quota)");
	process.exit(1);
}
const bin = process.env.AGY_BIN || "agy";
const model = process.env.AGY_PROBE_MODEL || "gemini-helium";
const realGemini = path.join(os.homedir(), ".gemini");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codemode-rules-"));
const logFile = path.join(root, "hook-log.jsonl");
const cwd = path.join(root, "ws");
fs.mkdirSync(cwd, { recursive: true });

const CANDIDATES = [
	"schedule",
	"ask_question",
	"search_web",
	"invoke_subagent",
	"define_subagent",
	"manage_subagents",
	"send_message",
	"swarm",
	"manage_task",
	"update_steps",
	"run_workflow",
];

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

function makeHookScript(name, { decision, reason }) {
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
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ group: ${JSON.stringify(name)}, at: Date.now(), tool: tc.name, argsKeys: Object.keys(tc.args ?? {}), event: p.hookEventName }) + "\\n");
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

async function runScenario(name, { groups, prompt }) {
	clearHookLog();
	const home = makeHome(name, groups);
	const texts = [];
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
		permissions: () => "auto",
	});
	try {
		await conn.start();
		const session = await conn.newSession(cwd);
		await conn.setConfigOption(session.sessionId, "model", model);
		await conn.setConfigOption(session.sessionId, "thought_level", "low");
		await conn.setConfigOption(session.sessionId, "mode", "accept-edits");
		const res = await conn.prompt(session.sessionId, prompt, [], undefined);
		const out = { name, stopReason: res.stopReason, text: texts.join("").slice(0, 900), hookLog: readHookLog() };
		console.log(JSON.stringify(out));
		return out;
	} catch (err) {
		const out = { name, error: err instanceof Error ? err.message.slice(0, 300) : String(err), hookLog: readHookLog() };
		console.log(JSON.stringify(out));
		return out;
	} finally {
		conn.kill();
		// Remove the copied/staged home (symlinks are removed, their targets kept).
		fs.rmSync(home, { recursive: true, force: true });
	}
}

const deny = makeHookScript("deny-candidates", {
	decision: "deny",
	reason: "ATTD-DENY: native tool disabled by probe; use the Pi equivalent.",
});
const matcher = `^(${CANDIDATES.join("|")})$`;
const groups = { "probe-deny": group(matcher, deny) };

const results = {};
const wanted = (process.env.AGY_PROBE_SCENARIOS || "r1,r2,r3,r4").split(",");

// R1: schedule
if (wanted.includes("r1")) {
	results.r1 = await runScenario("r1", {
		groups,
		prompt: "Use the schedule tool now to schedule a one-time reminder 10 minutes from now with the text ATTD-SCHEDULE-PROBE. Then reply with the exact tool result or error text, nothing else.",
	});
}

// R2: ask_question (elicitation capability not advertised)
if (wanted.includes("r2")) {
	results.r2 = await runScenario("r2", {
		groups,
		prompt: "Call the ask_question tool now to ask the user one question with options red and blue. Then reply with the exact tool result or error text, nothing else.",
	});
}

// R3: search_web
if (wanted.includes("r3")) {
	results.r3 = await runScenario("r3", {
		groups,
		prompt: "Use the search_web tool now to search for 'Pi Roam agentic operating system'. Then reply with the exact tool result or error text, nothing else.",
	});
}

// R4: invoke_subagent
if (wanted.includes("r4")) {
	results.r4 = await runScenario("r4", {
		groups,
		prompt: "Use the invoke_subagent tool to delegate this task to a subagent: run the shell command echo ATTD-SUB-OK and report its output. Then reply with the exact tool result or error text, nothing else.",
	});
}

fs.writeFileSync(path.join(root, "results.json"), JSON.stringify(results, null, 2));
console.log("PROBE_ROOT " + root);
