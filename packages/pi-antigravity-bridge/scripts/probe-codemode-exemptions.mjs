// Live probe for issue #93 (selective codemodeNativeRules exemptions):
//   1. native read_file on a workspace PDF: does agy open it, and which arg
//      key carries the path (for allowExtensions matching)?
//   2. invoke_subagent with the image-generator subagent: the exact args
//      shape (TypeName top-level or inside Subagents[]?), whether hooks fire
//      inside the subagent, and what artifactDirectoryPath inner calls see.
// Pass-through hooks ({}) are staged for every candidate native tool so the
// calls execute while their full payloads are logged.
// Gated: AGY_ACP_LIVE=1 (spends quota).
//   env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY -u SSH_AUTH_SOCK \
//     AGY_ACP_LIVE=1 npx tsx scripts/probe-codemode-exemptions.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpConnection } from "../src/acp/connection.ts";

if (process.env.AGY_ACP_LIVE !== "1") {
	console.error("refusing to run: set AGY_ACP_LIVE=1 (spends quota)");
	process.exit(1);
}
const bin = process.env.AGY_BIN || "agy";
const model = process.env.AGY_PROBE_MODEL || "gemini-4-neon-low";
const realGemini = path.join(os.homedir(), ".gemini");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codemode-exempt-"));
const logFile = path.join(root, "hook-log.jsonl");
const cwd = path.join(root, "ws");
fs.mkdirSync(cwd, { recursive: true });

const TOOLS = [
	"read_file",
	"write_file",
	"edit_file",
	"run_command",
	"invoke_subagent",
	"define_subagent",
	"manage_subagents",
	"send_message",
	"swarm",
	"view_file",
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

function makeLoggingHook() {
	const script = path.join(root, "hook-log.mjs");
	fs.writeFileSync(
		script,
		`import fs from "node:fs";
let body = "";
process.stdin.setEncoding("utf8");
for await (const c of process.stdin) body += c;
let p = {};
try { p = JSON.parse(body); } catch {}
const tc = p.toolCall ?? {};
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
	at: Date.now(),
	event: p.hookEventName,
	tool: tc.name,
	argsKeys: Object.keys(tc.args ?? {}),
	args: tc.args,
	artifactDirectoryPath: p.artifactDirectoryPath,
	cwd: p.cwd,
	payloadKeys: Object.keys(p),
}) + "\\n");
console.log("{}");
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
	const updates = [];
	const conn = new AcpConnection({
		bin,
		binArgs: ["acp"],
		cwd,
		isolateHome: { geminiHome: home },
		log: () => {},
		onUpdate: (_sid, update) => {
			if (update?.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string") texts.push(update.content.text);
			if (typeof update?.sessionUpdate === "string" && update.sessionUpdate !== "agent_message_chunk") {
				updates.push(update.sessionUpdate);
			}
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
		const out = {
			name,
			stopReason: res.stopReason,
			text: texts.join("").slice(0, 1200),
			updateKinds: [...new Set(updates)].slice(0, 30),
			hookLog: readHookLog(),
		};
		console.log(JSON.stringify(out));
		return out;
	} catch (err) {
		const out = { name, error: err instanceof Error ? err.message.slice(0, 300) : String(err), hookLog: readHookLog() };
		console.log(JSON.stringify(out));
		return out;
	} finally {
		conn.kill();
		fs.rmSync(home, { recursive: true, force: true });
	}
}

// Minimal valid PDF with extractable text "ATTD-PDF-OK".
function writePdf(file) {
	const text = "ATTD-PDF-OK";
	const objects = [
		"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
		"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
		"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
		`4 0 obj\n<< /Length ${text.length + 32} >>\nstream\nBT /F1 18 Tf 20 100 Td (${text}) Tj ET\nendstream\nendobj\n`,
		"5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
	];
	let out = "%PDF-1.4\n";
	const offsets = [];
	for (const obj of objects) {
		offsets.push(out.length);
		out += obj;
	}
	const xref = out.length;
	out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
	out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	fs.writeFileSync(file, out, "latin1");
}
writePdf(path.join(cwd, "test.pdf"));
fs.writeFileSync(path.join(cwd, "note.txt"), "ATTD-TXT-OK\n");

const hookScript = makeLoggingHook();
const groups = { "probe-log": group(`^(${TOOLS.join("|")})$`, hookScript) };
const wanted = (process.env.AGY_PROBE_SCENARIOS || "pdf,image").split(",");
const results = {};

if (wanted.includes("pdf")) {
	results.pdf = await runScenario("pdf", {
		groups,
		prompt:
			"Use the native read_file tool (not shell) to open the file test.pdf in the current workspace and tell me exactly what text it contains. Then reply with that text, nothing else.",
	});
}

if (wanted.includes("image")) {
	results.image = await runScenario("image", {
		groups,
		prompt:
			"Use the invoke_subagent tool with the image-generator subagent (TypeName image-generator) to generate an image of a red apple, and save the result inside the current workspace. Then reply with the saved file path and nothing else.",
	});
}

fs.writeFileSync(path.join(root, "results.json"), JSON.stringify(results, null, 2));
console.log("PROBE_ROOT " + root);
