// Live smoke for issue #55: codemode riding the "all" catalog.
//
// Full chain through a REAL pi session -
//   agy -> bridge MCP catalog (all mode, codemode ACTIVE pi-side)
//   -> direct pi builtin call (read, ACP direct declaration)
//   -> codemode call through the proxied bridge_call_tool pair
//   (the script source travels as one {"code": "<JavaScript>"} JSON
//   string - the quoting path this smoke exists to stress)
//   -> pi's native codemode extension executes the script in its
//   sandbox with pi's real tools -> result back into agy's reply.
//
// Proof design: two markers the prompt never pre-seeds. The direct-read
// marker can only reach the reply through the direct read tool; the
// uppercased marker can only exist through a pi-side script run, and
// the on-disk copy proves the script's write executed. Uppercasing
// makes the two surfaces distinguishable in one reply.
//
// Run: AGY_ACP_LIVE=1 npx tsx scripts/smoke-mixed-codemode.mjs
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
process.env.AGY_BRIDGE_TOOLS = "all";

const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, createCodemodeExtension } =
	await import("@earendil-works/pi-coding-agent");

const BRIDGE_EXTENSION = new URL("../extensions/index.ts", import.meta.url).pathname;
const DIRECT = "mixed-smoke-direct-alpha";
const SECRET = "mixed-smoke-secret-bravo";

const proj = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-mixed-smoke-"));
const directPath = path.join(proj, "direct.txt");
const secretPath = path.join(proj, "secret.txt");
const outPath = path.join(proj, "out.txt");
fs.writeFileSync(directPath, DIRECT + "\n", "utf8");
fs.writeFileSync(secretPath, SECRET + "\n", "utf8");

const checks = [];
const check = (name, ok, detail = "") => {
	checks.push(ok);
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` - ${detail}` : ""}`);
};

// Scratch agent dir: default bridge config (env flips above), nothing
// touches the real agent config, and noExtensions keeps the INSTALLED
// fleet bridge out.
const agentDir = path.join(proj, "agent");
fs.mkdirSync(agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;

const resourceLoader = new DefaultResourceLoader({
	cwd: proj,
	agentDir,
	noExtensions: true,
	extensionFactories: [createCodemodeExtension({ mode: "on" })],
	additionalExtensionPaths: [BRIDGE_EXTENSION],
});
await resourceLoader.reload();

const settingsManager = SettingsManager.create(proj);
settingsManager.applyOverrides({ defaultTools: ["+codemode"] });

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
		// Skip the billed run: it would exercise the wrong provider and
		// pass vacuously.
		session.dispose();
		console.log(`\n0/${checks.length} checks passed - SMOKE FAILED (no bridge model)`);
		process.exit(1);
	}
	await session.setModel(model);

	const active = session.getActiveToolNames();
	check("pi session has codemode active (the #55 admission precondition)", active.includes("codemode"), `active: ${active.join(", ")}`);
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
		"Do two things.\n" +
		`1. Use your read tool directly (no script) to read ${directPath}.\n` +
		`2. Use the codemode tool exactly once, with ONE script. The script must: read ${secretPath} with tools.read, ` +
		`write the uppercased content to ${outPath} with tools.write, and return the uppercased string.\n` +
		"Then reply with: the exact text from step 1, then a line containing only ---, then the exact string returned in step 2. Nothing else.";
	try {
		await session.prompt(prompt);
		check("prompt run resolved", true);
	} catch (err) {
		check("prompt run resolved", false, String(err?.message ?? err));
	} finally {
		unsubscribe();
	}

	check("agy called the direct read tool (ACP direct declaration, pi-side execution)", toolCallNames.includes("read"), `calls: ${toolCallNames.join(", ") || "none"}`);
	check("agy called codemode through the bridge (the #55 proxied admission)", toolCallNames.includes("codemode"), `calls: ${toolCallNames.join(", ") || "none"}`);

	let out = "";
	try {
		out = fs.readFileSync(outPath, "utf8");
	} catch {
		/* asserted below */
	}
	check("uppercase copy exists (script ran inside the sandbox with pi's real write)", out.includes(SECRET.toUpperCase()), out.trim().slice(0, 120));
	check("reply carries the uppercased secret (script source survived the JSON envelope, result rode back)", reply.includes(SECRET.toUpperCase()), reply.trim().slice(0, 200));
	check("reply carries the raw direct-read marker (the direct surface still works alongside)", reply.includes(DIRECT), reply.trim().slice(0, 200));
} finally {
	session.dispose();
}

const failed = checks.filter((ok) => !ok).length;
console.log(`\n${checks.length - failed}/${checks.length} checks passed${failed ? " - SMOKE FAILED" : " - mixed all+codemode catalog verified live"}`);
process.exit(failed ? 1 : 0);
