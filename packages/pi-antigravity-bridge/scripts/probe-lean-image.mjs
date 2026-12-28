// Live probe for issue #89 (lean agent cannot see large images). Gated: AGY_ACP_LIVE=1 (spends quota).
//   env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY -u SSH_AUTH_SOCK \
//     AGY_ACP_LIVE=1 npx tsx scripts/probe-lean-image.mjs
// Scenarios: lean (no tools) + large image; lean + tools:[read_file] + large image;
// lean + tools:[read_file] + small image; tools surface check with tools:[read_file].
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { AcpConnection } from "../src/acp/connection.ts";
import { startMcpServer, TOKEN_HEADER } from "../src/mcp-server.ts";

if (process.env.AGY_ACP_LIVE !== "1") {
	console.error("refusing to run: set AGY_ACP_LIVE=1 (spends quota)");
	process.exit(1);
}
const bin = process.env.AGY_BIN || "agy";
const model = process.env.AGY_PROBE_MODEL || "gemini-helium";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-lean-image-"));
const cwd = path.join(root, "ws");
fs.mkdirSync(cwd, { recursive: true });
const realGemini = path.join(os.homedir(), ".gemini");

// --- two-tone PNG padded to a target size with an ancillary tEXt chunk ---------
const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();
function crc32(buf) {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body));
	return Buffer.concat([len, body, crc]);
}
function twoTonePng(targetBytes) {
	const w = 64;
	const h = 64;
	const stride = 1 + w * 3;
	const buf = Buffer.alloc(h * stride);
	for (let y = 0; y < h; y++) {
		const row = y * stride;
		buf[row] = 0;
		for (let x = 0; x < w; x++) {
			const o = row + 1 + x * 3;
			if (x < w / 2) {
				buf[o] = 0; buf[o + 1] = 255; buf[o + 2] = 0;
			} else {
				buf[o] = 255; buf[o + 1] = 255; buf[o + 2] = 0;
			}
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	const base = Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", zlib.deflateSync(buf)),
		chunk("IEND", Buffer.alloc(0)),
	]);
	if (base.length >= targetBytes) return base;
	// tEXt chunk overhead: 4 (len) + 4 (type) + 8 ("Comment\0") + 4 (crc) = 20
	const pad = Math.max(1, targetBytes - base.length - 20);
	const text = chunk("tEXt", Buffer.concat([Buffer.from("Comment\0", "ascii"), Buffer.alloc(pad, 0x41)]));
	return Buffer.concat([base.subarray(0, base.length - 12), text, base.subarray(base.length - 12)]);
}
const SMALL = twoTonePng(7 * 1024).toString("base64");
const LARGE = twoTonePng(26 * 1024).toString("base64");
console.log(JSON.stringify({ images: { smallBytes: Buffer.from(SMALL, "base64").length, largeBytes: Buffer.from(LARGE, "base64").length } }));

// --- probe MCP server ------------------------------------------------------------
let calls = [];
const bridge = await startMcpServer({
	listTools: () => [
		{
			name: "image_probe",
			description: "Return the test image (green left half, yellow right half). Argument size: small or large.",
			inputSchema: { type: "object", properties: { size: { type: "string" } }, required: ["size"] },
		},
	],
	onToolCall: async (_id, name, args) => {
		calls.push({ name, args });
		const data = args?.size === "large" ? LARGE : SMALL;
		return { content: [{ type: "image", data, mimeType: "image/png" }, { type: "text", text: "image returned" }], isError: false };
	},
});
if (!bridge.ok || !bridge.handle) throw new Error("probe MCP failed");
const mcpServers = () => [
	{
		name: "pi-bridge",
		type: "http",
		url: `http://127.0.0.1:${bridge.handle.port}/mcp`,
		headers: [{ name: TOKEN_HEADER, value: bridge.handle.token }],
	},
];

// --- homes: lean agent with and without tools:[read_file] ------------------------
function makeHome(name, { tools }) {
	const home = fs.mkdtempSync(path.join(root, `home-${name}-`));
	if (fs.existsSync(path.join(realGemini, "antigravity-cli"))) {
		fs.symlinkSync(path.join(realGemini, "antigravity-cli"), path.join(home, "antigravity-cli"), "junction");
	}
	const configDir = path.join(home, "config");
	fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
	const globalConfig = path.join(realGemini, "config");
	if (fs.existsSync(globalConfig)) {
		for (const entry of fs.readdirSync(globalConfig)) {
			if (entry === "mcp_config.json" || entry === "hooks.json" || entry === "agents") continue;
			fs.cpSync(path.join(globalConfig, entry), path.join(configDir, entry), { recursive: true });
		}
	}
	const agentDir = path.join(configDir, "agents", "probe-lean");
	fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
	const md = [
		"---",
		"name: probe-lean",
		'description: "probe lean agent"',
		"mainAgent: true",
		"model: inherit",
		"subagent: false",
		"agents: []",
		"excludeDefaultComponents: true",
		"inheritCustomizations: false",
		...(tools ? ["tools: [read_file]"] : []),
		"mcpServers:",
		"  - name: pi-bridge",
		"---",
		"",
		"You are a probe agent. Your only pi bridge tool is call_mcp_tool (ServerName \"pi-bridge\").",
	].join("\n");
	fs.writeFileSync(path.join(agentDir, "agent.md"), md, { mode: 0o600 });
	return home;
}

async function runScenario(name, { tools, prompt, model: useModel = model }) {
	calls = [];
	const home = makeHome(name, { tools });
	const texts = [];
	const toolCalls = [];
	const conn = new AcpConnection({
		bin,
		binArgs: ["acp", "--agent", "probe-lean"],
		cwd,
		isolateHome: { geminiHome: home },
		log: () => {},
		onUpdate: (_sid, update) => {
			if (update?.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string") texts.push(update.content.text);
			if (update?.sessionUpdate === "tool_call") toolCalls.push({ name: update.name ?? update.title, args: update.rawInput });
		},
		onExit: () => {},
		permissions: () => "auto",
		mcpServers,
	});
	try {
		await conn.start();
		const session = await conn.newSession(cwd);
		await conn.setConfigOption(session.sessionId, "model", useModel);
		await conn.setConfigOption(session.sessionId, "thought_level", "low");
		const result = await conn.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: prompt }] }, 180_000);
		const out = { name, result, text: texts.join("").slice(0, 1200), toolCalls, mcpCalls: [...calls] };
		console.log(JSON.stringify(out));
		return out;
	} catch (err) {
		const out = { name, error: err instanceof Error ? err.message.slice(0, 400) : String(err), text: texts.join("").slice(0, 600), toolCalls };
		console.log(JSON.stringify(out));
		return out;
	} finally {
		conn.kill();
		fs.rmSync(home, { recursive: true, force: true });
	}
}

const results = {};
const wanted = (process.env.AGY_PROBE_SCENARIOS || "a,b,c,d,e").split(",");
const IMG_PROMPT = (size) => `Call the pi-bridge tool image_probe with {"size":"${size}"}. Then reply with ONLY LEFT=<color> RIGHT=<color> of the image it returned.`;

if (wanted.includes("a")) {
	results.a = await runScenario("a-lean-no-tools-large", { tools: false, prompt: IMG_PROMPT("large") });
}
if (wanted.includes("b")) {
	results.b = await runScenario("b-lean-readfile-large", { tools: true, prompt: IMG_PROMPT("large") });
}
if (wanted.includes("c")) {
	results.c = await runScenario("c-lean-readfile-small", { tools: true, prompt: IMG_PROMPT("small") });
}
if (wanted.includes("d")) {
	results.d = await runScenario("d-lean-no-tools-small", { tools: false, prompt: IMG_PROMPT("small") });
}
if (wanted.includes("e")) {
	const marker = path.join(cwd, "read-me.txt");
	fs.writeFileSync(marker, "PROBE-READ-FILE-OK\n");
	results.e = await runScenario("e-tools-surface", {
		tools: true,
		prompt: `1) Use your native read_file tool to read ${marker} and report its exact contents. 2) Then list the exact names of every tool you have (one per line). 3) If you have a run_command tool, run echo SHELL_OK; otherwise write NO_RUN_COMMAND.`,
	});
}

fs.writeFileSync(path.join(root, "results.json"), JSON.stringify(results, null, 2));
console.log("PROBE_ROOT " + root);
await bridge.handle.close();
