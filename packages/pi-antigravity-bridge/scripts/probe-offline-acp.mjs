// Live probe for issue #87: an agy acp process booted offline stays poisoned
// (skips pi-bridge MCP preloading forever). Uses a local CONNECT proxy that
// starts in "block" mode (connection refused) and flips to "forward" to
// simulate network loss and recovery on the SAME agy process.
//
// Gated: AGY_ACP_LIVE=1 (spends a small amount of quota).
//   env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY -u SSH_AUTH_SOCK \
//     AGY_ACP_LIVE=1 npx tsx scripts/probe-offline-acp.mjs
//
// Scenarios:
//   A: poison repro (block turn 1 -> forward turn 2 on same driver)
//   B: recycle after the failed turn (driver.close("recycle") then turn 2)
//   C: healthy baseline (online from start; fresh, second fresh, continuation)
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { AcpDriver } from "../src/acp/driver.ts";
import { TOKEN_HEADER, startMcpServer } from "../src/mcp-server.ts";

if (process.env.AGY_ACP_LIVE !== "1") {
	console.error("refusing to run: set AGY_ACP_LIVE=1 (spends quota)");
	process.exit(1);
}

const bin = process.env.AGY_BIN || "agy";
const model = process.env.AGY_PROBE_MODEL || "gemini-helium";

function makeProxy() {
	let mode = "block";
	const server = net.createServer((client) => {
		client.on("error", () => {});
		if (mode === "block") {
			client.destroy();
			return;
		}
		let buf = Buffer.alloc(0);
		const onData = (chunk) => {
			buf = Buffer.concat([buf, chunk]);
			const idx = buf.indexOf("\r\n\r\n");
			if (idx === -1) return;
			const header = buf.subarray(0, idx).toString("latin1");
			const rest = buf.subarray(idx + 4);
			client.removeListener("data", onData);
			const m = /^CONNECT ([^:]+):(\d+)/.exec(header);
			if (!m) {
				client.destroy();
				return;
			}
			const upstream = net.connect(Number(m[2]), m[1], () => {
				client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				if (rest.length) upstream.write(rest);
				upstream.pipe(client);
				client.pipe(upstream);
			});
			upstream.on("error", () => client.destroy());
		};
		client.on("data", onData);
	});
	return {
		server,
		setMode: (m) => {
			mode = m;
		},
		listen: () =>
			new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port))),
	};
}

const proxy = makeProxy();
const proxyPort = await proxy.listen();
const proxyUrl = `http://127.0.0.1:${proxyPort}`;

let listHits = 0;
const started = await startMcpServer(
	{
		listTools: () => [
			{
				name: "probe_echo",
				description: "Echo text",
				inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
			},
		],
		onToolCall: async (_id, _name, args) => ({
			content: [{ type: "text", text: `PROBE_ECHO:${String(args.text ?? "")}` }],
			isError: false,
		}),
	},
	{
		addDirConfig: false,
		log: (event) => {
			if (event === "list-tools") listHits += 1;
		},
	},
);
if (!started.ok || !started.handle) throw new Error(`probe MCP failed: ${started.reason}`);
const mcp = started.handle;

function makeDriver() {
	return new AcpDriver({
		bin,
		binArgs: ["acp"],
		isolateHome: true,
		extraEnv: { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, ALL_PROXY: proxyUrl },
		mcpServers: () => [
			{
				name: "probe-bridge",
				type: "http",
				url: `http://127.0.0.1:${mcp.port}/mcp`,
				headers: [{ name: TOKEN_HEADER, value: mcp.token }],
			},
		],
		log: (msg, data) => {
			if (process.env.AGY_PROBE_VERBOSE === "1") console.error(`[driver] ${msg}${data !== undefined ? " " + JSON.stringify(data) : ""}`);
		},
	});
}

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agy-offline-probe-"));

async function runTurn(driver, label, conversationId) {
	const before = listHits;
	const handle = await driver.run({
		cwd,
		model,
		effort: "low",
		mode: "accept-edits",
		skipPermissions: true,
		...(conversationId ? { conversationId } : {}),
		prompt: "Reply with exactly: PROBE_OK",
		signal: new AbortController().signal,
		timeoutMin: 2,
	});
	const acts = [];
	for (;;) {
		const a = await handle.next();
		if (a === null) break;
		acts.push(a);
	}
	const outcome = await handle.outcome;
	const snap = driver.snapshot();
	const rec = {
		label,
		status: outcome.status,
		error: outcome.error ? outcome.error.slice(0, 200) : undefined,
		pid: snap.pid,
		listHits: listHits - before,
		conversationId: outcome.conversationId,
		tools: acts.filter((a) => a.type === "tool_start").map((a) => a.name),
	};
	console.log(JSON.stringify(rec));
	return rec;
}

const results = {};

// A: poison repro.
{
	proxy.setMode("block");
	const d = makeDriver();
	try {
		const t1 = await runTurn(d, "A1 offline fresh");
		proxy.setMode("forward");
		const t2 = await runTurn(d, "A2 online fresh same driver");
		const t3 = await runTurn(d, "A3 online fresh same driver again");
		results.A = { t1, t2, t3, samePid: t1.pid === t2.pid && t2.pid === t3.pid };
	} finally {
		await d.close("shutdown");
	}
}

// B: recycle after the failed turn.
{
	proxy.setMode("block");
	const d = makeDriver();
	try {
		const t1 = await runTurn(d, "B1 offline fresh");
		await d.close("recycle", "probe recycle after config failure");
		proxy.setMode("forward");
		const t2 = await runTurn(d, "B2 online fresh after recycle");
		results.B = { t1, t2, newPid: t1.pid !== t2.pid };
	} finally {
		await d.close("shutdown");
	}
}

// C: healthy baseline.
{
	proxy.setMode("forward");
	const d = makeDriver();
	try {
		const t1 = await runTurn(d, "C1 online fresh");
		const t2 = await runTurn(d, "C2 online second fresh same process");
		const t3 = await runTurn(d, "C3 continuation", t2.conversationId ?? t1.conversationId);
		results.C = { t1, t2, t3 };
	} finally {
		await d.close("shutdown");
	}
}

await mcp.close();
proxy.server.close();
console.log("\n[probe] results:");
console.log(JSON.stringify(results, null, 2));
