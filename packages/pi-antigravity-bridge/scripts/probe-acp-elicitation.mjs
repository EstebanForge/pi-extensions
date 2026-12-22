// Live ACP elicitation probe. Gated: AGY_ACP_LIVE=1 (spends one prompt).
// Records raw frames to probe-logs/acp-elicitation-traffic.jsonl.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";

if (process.env.AGY_ACP_LIVE !== "1") {
	console.error("refusing to run: set AGY_ACP_LIVE=1 (spends one prompt)");
	process.exit(1);
}

const logPath = path.join(import.meta.dirname, "..", "probe-logs", "acp-elicitation-traffic.jsonl");
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const log = fs.createWriteStream(logPath, { flags: "a" });
const frame = (dir, m) => log.write(JSON.stringify({ t: new Date().toISOString(), dir, ...m }) + "\n");
const child = spawn("agy", ["acp"], { stdio: ["pipe", "pipe", "pipe"] });
let buf = "";
let nextId = 1;
const pending = new Map();
let sawElicitation = false;
let promptId = null;
let done = false;
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agy-elicitation-probe-"));

function finish(code) {
	if (done) return;
	done = true;
	try { child.kill(); } catch {}
	log.end();
	fs.rmSync(cwd, { recursive: true, force: true });
	setTimeout(() => process.exit(code), 50);
}

function send(method, params, ms = 30000) {
	const id = nextId++;
	const req = { jsonrpc: "2.0", id, method, params };
	child.stdin.write(JSON.stringify(req) + "\n");
	frame("->", req);
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			if (pending.has(id)) {
				pending.delete(id);
				resolve({ error: { code: "TIMEOUT", message: `${method} timed out` } });
			}
		}, ms);
		pending.set(id, (m) => { clearTimeout(timer); frame("<-", m); resolve(m); });
	});
}

function reply(id, result) {
	const msg = { jsonrpc: "2.0", id, result };
	child.stdin.write(JSON.stringify(msg) + "\n");
	frame("->", msg);
}

function answerForSchema(schema) {
	const props = schema?.properties ?? {};
	const content = {};
	for (const [name, raw] of Object.entries(props)) {
		const field = raw ?? {};
		if (Array.isArray(field.enum) && field.enum.length > 0) content[name] = field.enum[0];
		else if (field.type === "boolean") content[name] = true;
		else if (field.type === "number" || field.type === "integer") content[name] = 1;
		else if (field.type === "array") content[name] = [];
		else content[name] = "probe";
	}
	return content;
}

child.stdout.on("data", (d) => {
	buf += d;
	for (const line of buf.split("\n")) {
		if (!line.trim()) continue;
		buf = buf.slice(line.length + 1);
		let m;
		try { m = JSON.parse(line); } catch { continue; }
		if (m.id && pending.has(m.id)) {
			pending.get(m.id)?.(m);
			continue;
		}
		frame("<-", m);
		if (m.method === "session/request_permission") {
			const opts = Array.isArray(m.params?.options) ? m.params.options : [];
			const allow = opts.find((o) => typeof o.kind === "string" && o.kind.startsWith("allow")) ?? opts[0];
			reply(m.id, allow ? { outcome: { outcome: "selected", optionId: allow.optionId } } : { outcome: { outcome: "cancelled" } });
			continue;
		}
		if (m.method === "elicitation/create") {
			sawElicitation = true;
			const mode = m.params?.mode;
			const ok = mode === undefined || mode === "form";
			reply(m.id, ok
				? { action: "accept", content: answerForSchema(m.params?.requestedSchema) }
				: { action: "decline" });
			continue;
		}
		if (m.method && m.id !== undefined) {
			reply(m.id, {});
		}
	}
});

const init = await send("initialize", {
	protocolVersion: 1,
	clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
	clientInfo: { name: "pi-antigravity-bridge-probe", title: "Pi Antigravity Bridge Probe", version: "0.0.0" },
});
console.log("initialize:", JSON.stringify(init.result?.agentCapabilities?.sessionCapabilities ?? init.error ?? null));

const created = await send("session/new", { cwd, mcpServers: [] });
const sessionId = created.result?.sessionId;
if (!sessionId) {
	console.error("session/new failed:", JSON.stringify(created.error ?? created.result));
	finish(1);
} else {
	console.log("session:", sessionId);
	const prompt = await send("session/prompt", {
		sessionId,
		prompt: [{ type: "text", text: "Call the ask_question tool now to ask me to pick a color from a required form field with enum choices red and blue. Ask exactly one question, then wait for my answer." }],
	}, 90000);
	console.log("prompt:", JSON.stringify(prompt.error ?? prompt.result));
	console.log("elicitation observed:", sawElicitation);
	console.log("traffic:", logPath);
	finish(sawElicitation ? 0 : 2);
}
