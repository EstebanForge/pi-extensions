// Native ACP session/fork probe. Verified live on agy 1.5.23 (2026-12-03).
// Gated: AGY_ACP_LIVE=1 (spends quota: one prompt on the parent, one on the fork).
//
//   AGY_ACP_LIVE=1 node scripts/probe-acp-fork.mjs
//
// Evidence captured on the first run (ad-hoc, before this script was committed):
//   - initialize advertises sessionCapabilities.fork: {}
//   - session/fork {sessionId} -> result {sessionId: <new uuid>} (first shape
//     tried; no _meta wrapper needed)
//   - the fork inherits parent context: parent learned "PAPAYA", unprompted
//     fork answered "PAPAYA"
//   - neither session appeared in ~/.gemini/antigravity-cli/brain or
//     /conversations listings at snapshot time (lazy persistence assumed)
//
// Reruns append every raw frame to probe-logs/acp-fork-traffic.jsonl and
// additionally exercise the open questions (fork-after-close, session/load of
// the forked id) only when AGY_FORK_DEEP=1.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";

if (process.env.AGY_ACP_LIVE !== "1") {
	console.error("refusing to run: set AGY_ACP_LIVE=1 (spends quota)");
	process.exit(1);
}

const deep = process.env.AGY_FORK_DEEP === "1";
const logPath = path.join(import.meta.dirname, "..", "probe-logs", "acp-fork-traffic.jsonl");
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const log = fs.createWriteStream(logPath, { flags: "a" });
const frame = (dir, m) => log.write(JSON.stringify({ t: new Date().toISOString(), dir, ...m }) + "\n");

const brain = path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
const convos = path.join(os.homedir(), ".gemini", "antigravity-cli", "conversations");
const snapshot = (dir) => { try { return fs.readdirSync(dir).sort().join(","); } catch { return "(none)"; } };
const before = { brain: snapshot(brain), convos: snapshot(convos) };

const child = spawn("agy", ["acp"], { stdio: ["pipe", "pipe", "pipe"] });
const cleanup = () => { try { child.kill(); } catch {} log.end(); process.exit(0); };
process.on("SIGINT", cleanup);
process.on("exit", cleanup);

let buf = "";
const pending = new Map();
let nextId = 1;
function send(method, params, ms = 20000) {
	const id = nextId++;
	const req = { jsonrpc: "2.0", id, method, params };
	child.stdin.write(JSON.stringify(req) + "\n");
	frame("->", req);
	return new Promise((res) => {
		const t = setTimeout(() => {
			if (pending.has(id)) {
				pending.delete(id);
				res({ error: { code: "TIMEOUT", message: `${method} timed out after ${ms}ms` } });
			}
		}, ms);
		pending.set(id, (m) => { clearTimeout(t); frame("<-", m); res(m); });
	});
}
child.stdout.on("data", (d) => {
	buf += d;
	for (const line of buf.split("\n")) {
		if (!line.trim()) continue;
		buf = buf.slice(line.length + 1);
		try {
			const m = JSON.parse(line);
			if (m.id && pending.has(m.id)) pending.get(m.id)?.(m);
			else if (m.method === "session/update") frame("<-", m);
		} catch { /* partial line */ }
	}
});

const init = await send("initialize", {
	protocolVersion: 1,
	clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
	clientInfo: { name: "probe", version: "0.0.0" },
});
console.log("fork capability:", JSON.stringify(init.result?.agentCapabilities?.sessionCapabilities?.fork));

const a = await send("session/new", { cwd: process.cwd(), mcpServers: [] });
const A = a.result?.sessionId;
console.log("parent session A:", A);
await send("session/prompt", { sessionId: A, prompt: [{ type: "text", text: "Remember the code word PAPAYA. Reply with just OK." }], ms: 90000 });
console.log("");

let forked = null;
let f = await send("session/fork", { sessionId: A });
console.log("session/fork =>", JSON.stringify(f.error ?? { sessionId: f.result?.sessionId }).slice(0, 300));
if (!f.error && f.result?.sessionId) forked = f.result.sessionId;

if (forked) {
	console.log("forked session B:", forked, "same id as A?", forked === A);
	const r = await send("session/prompt", { sessionId: forked, prompt: [{ type: "text", text: "What was the code word? Reply with just the word." }], ms: 90000 });
	console.log("fork context check: expect PAPAYA above");
}

if (deep && forked) {
	await send("session/close", { sessionId: A });
	console.log("parent closed; forking the closed parent:");
	const f2 = await send("session/fork", { sessionId: A });
	console.log("session/fork(closed A) =>", JSON.stringify(f2.error ?? { sessionId: f2.result?.sessionId }).slice(0, 300));
	console.log("next run, restart agy and session/load the forked id to test persistence");
}

console.log("brain before:", before.brain.slice(-160));
console.log("brain after :", snapshot(brain).slice(-160));
console.log("convos before:", before.convos.slice(-160));
console.log("convos after :", snapshot(convos).slice(-160));
cleanup();
