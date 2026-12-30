// Sealed isolated completions (issue #92): sealed home staging (no inherited
// MCP servers, hooks, agents or GEMINI.md; credentials link kept), the
// no-tools agent + deny-all hook, and the sealed AcpDriver/IsolatedCompletionFactory
// behavior against the scripted fake ACP server.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "vitest";
import { stageAgyHome } from "../src/acp/home.ts";
import { ISOLATED_AGENT_NAME, stageSealedHome } from "../src/acp/sealed.ts";
import { AcpConnection } from "../src/acp/connection.ts";
import { AcpDriver } from "../src/acp/driver.ts";
import { IsolatedCompletionFactory } from "../src/isolated-completion.ts";
import { gateGroupKey, removeGateHooks, stageGateHooks } from "../src/approval-hook.ts";
import { bridgeMcpConfigDir } from "../src/mcp-server.ts";
import type { DriverActivity } from "../src/driver-types.ts";

const FAKE_SERVER = fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url));

const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const fakeAgentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sealed-agent-dir-"));
process.env.PI_CODING_AGENT_DIR = path.join(fakeAgentRoot, ".pi", "agent");
afterAll(() => {
	removeGateHooks();
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	fs.rmSync(fakeAgentRoot, { recursive: true, force: true });
});

function makeGeminiHome(dir: string): string {
	const geminiHome = path.join(dir, ".gemini");
	fs.mkdirSync(path.join(geminiHome, "config", "agents", "user-agent"), { recursive: true });
	fs.writeFileSync(
		path.join(geminiHome, "config", "mcp_config.json"),
		JSON.stringify({ mcpServers: { "user-server": { url: "http://127.0.0.1:9999/mcp" }, "pi-bridge-123": { url: "http://127.0.0.1:1/mcp" } } }),
	);
	fs.writeFileSync(path.join(geminiHome, "config", "hooks.json"), JSON.stringify({ userHooks: { enabled: true } }));
	fs.writeFileSync(path.join(geminiHome, "config", "agents", "user-agent", "agent.md"), "user agent\n");
	fs.writeFileSync(path.join(geminiHome, "GEMINI.md"), "global instructions\n");
	fs.mkdirSync(path.join(geminiHome, "antigravity-cli"), { recursive: true });
	fs.writeFileSync(path.join(geminiHome, "antigravity-cli", "settings.json"), "{}");
	return geminiHome;
}

test("sealed home drops global MCP servers, hooks, agents and GEMINI.md but keeps credentials", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sealed-home-"));
	try {
		const geminiHome = makeGeminiHome(dir);
		const staged = stageAgyHome({ geminiHome, parentDir: path.join(dir, "staging"), sealed: true });
		const cfg = JSON.parse(fs.readFileSync(path.join(staged, "config", "mcp_config.json"), "utf8")) as { mcpServers: Record<string, unknown> };
		assert.deepEqual(cfg.mcpServers, {});
		assert.equal(fs.existsSync(path.join(staged, "GEMINI.md")), false);
		assert.equal(fs.existsSync(path.join(staged, "config", "hooks.json")), false);
		assert.equal(fs.existsSync(path.join(staged, "config", "agents")), false);
		assert.equal(fs.existsSync(path.join(staged, "antigravity-cli", "settings.json")), true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("unsealed home still inherits global MCP servers (control)", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sealed-home-"));
	try {
		const geminiHome = makeGeminiHome(dir);
		const staged = stageAgyHome({ geminiHome, parentDir: path.join(dir, "staging") });
		const cfg = JSON.parse(fs.readFileSync(path.join(staged, "config", "mcp_config.json"), "utf8")) as { mcpServers: Record<string, unknown> };
		assert.deepEqual(Object.keys(cfg.mcpServers), ["user-server"]);
		assert.equal(fs.existsSync(path.join(staged, "GEMINI.md")), true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("stageSealedHome writes the no-tools agent and a deny-all hook that prints deny", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sealed-agent-"));
	try {
		const staged = stageAgyHome({ geminiHome: makeGeminiHome(dir), parentDir: path.join(dir, "staging"), sealed: true });
		stageSealedHome(staged);
		const agentMd = fs.readFileSync(path.join(staged, "config", "agents", ISOLATED_AGENT_NAME, "agent.md"), "utf8");
		assert.match(agentMd, /^---\n/);
		assert.match(agentMd, /\ntools: \[\]\n/);
		assert.match(agentMd, /\ninheritMcp: false\n/);
		assert.match(agentMd, /\nexcludeDefaultComponents: true\n/);
		assert.equal(agentMd.includes("commandExecutionPolicy"), false, "no auto command policy in the sealed agent");
		const hooks = JSON.parse(fs.readFileSync(path.join(staged, "config", "hooks.json"), "utf8")) as Record<string, unknown>;
		assert.ok(hooks["pi-bridge-isolated-deny"], "deny-all group staged");
		const script = path.join(staged, "config", "isolated-deny-hook.mjs");
		const out = execFileSync(process.execPath, [script], { input: JSON.stringify({ tool: "run_command" }), encoding: "utf8" });
		// Exactly one JSON document on stdout: agy fails open on hook parse errors.
		const decision = JSON.parse(out.trim()) as { decision: string };
		assert.equal(decision.decision, "deny");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("sealed connection never merges the gate group and stages the deny hook instead", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sealed-conn-"));
	const processDir = path.join(dir, "staging");
	let notifyExit!: () => void;
	const exited = new Promise<void>((resolve) => {
		notifyExit = resolve;
	});
	stageGateHooks(bridgeMcpConfigDir(), { port: 1, token: "t", scriptPath: "/tmp/approval-hook-1.js", parkBudgetMs: 60_000 });
	const conn = new AcpConnection({
		cwd: dir,
		bin: process.execPath,
		binArgs: [FAKE_SERVER],
		isolateHome: { geminiHome: makeGeminiHome(dir), parentDir: processDir },
		sealed: true,
		extraEnv: { ACP_FAKE_SCENARIO: "happy" },
		log: () => {},
		onUpdate: () => {},
		onExit: notifyExit,
	});
	try {
		await conn.start();
		const homeName = fs.readdirSync(processDir).find((name) => name.startsWith("acp-home-"));
		assert.ok(homeName, "staged home exists after start");
		const home = path.join(processDir, homeName);
		const hooks = JSON.parse(fs.readFileSync(path.join(home, "config", "hooks.json"), "utf8")) as Record<string, unknown>;
		assert.ok(hooks["pi-bridge-isolated-deny"], "isolated deny group staged");
		assert.equal(hooks[gateGroupKey()], undefined, "gate group must not ride a sealed home");
		assert.equal(fs.existsSync(path.join(home, "config", "agents", ISOLATED_AGENT_NAME, "agent.md")), true);
	} finally {
		removeGateHooks();
		conn.kill();
		await exited;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("sealed AcpDriver forces scratch cwd, default mode, no skipPermissions, no conversation, no MCP", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sealed-driver-"));
	const scratch = path.join(dir, "scratch");
	fs.mkdirSync(scratch, { recursive: true });
	const logPath = path.join(dir, "fake-log.jsonl");
	let extraHooksCalled = false;
	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [FAKE_SERVER],
		isolateHome: true,
		sealed: true,
		sealedCwd: scratch,
		geminiHome: makeGeminiHome(dir),
		extraEnv: { ACP_FAKE_SCENARIO: "happy", ACP_FAKE_LOG: logPath },
		mcpServers: () => [{ name: "pi-bridge", type: "http", url: "http://127.0.0.1:1/mcp", headers: [] }],
		permissionPolicy: () => "auto",
		gateActive: () => true,
		extraStagedHooks: () => {
			extraHooksCalled = true;
		},
		log: () => {},
	});
	const activities: DriverActivity[] = [];
	try {
		const handle = await driver.run({
			cwd: dir,
			model: "gemini-3.8-flash",
			mode: "accept-edits",
			skipPermissions: true,
			conversationId: "some-old-conversation",
			agent: "some-agent",
			prompt: "hi",
		});
		const collecting = (async () => {
			for (;;) {
				const a = await handle.next();
				if (a === null) return;
				activities.push(a);
			}
		})();
		const outcome = await handle.outcome;
		await collecting;
		assert.equal(outcome.status, "OK");
		assert.equal(
			activities
				.filter((a) => a.type === "text")
				.map((a) => (a as { delta: string }).delta)
				.join(""),
			"HELLO",
		);
		assert.equal(extraHooksCalled, false, "sealed drivers stage no extra hooks");

		const logged = fs
			.readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
		const newSession = logged.find((r) => r.method === "session/new");
		assert.ok(newSession, "session/new was sent");
		assert.equal(newSession.params?.cwd, scratch);
		assert.deepEqual(newSession.params?.mcpServers, []);
		const modeCall = logged.filter((r) => r.method === "session/set_config_option" && r.params?.configId === "mode").at(-1);
		assert.equal(modeCall?.params?.value, "default");
		assert.equal(logged.some((r) => r.method === "session/load"), false);
	} finally {
		await driver.close("shutdown", "test");
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("IsolatedCompletionFactory: one sealed driver per call, closed with its scratch dir", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-isolated-factory-"));
	const geminiHome = makeGeminiHome(dir);
	const created: string[] = [];
	const factory = new IsolatedCompletionFactory({
		bin: process.execPath,
		binArgs: [FAKE_SERVER],
		geminiHome,
		extraEnv: { ACP_FAKE_SCENARIO: "happy" },
		log: (msg, data) => {
			if (msg === "isolated-driver-created") created.push((data as { cwd: string }).cwd);
		},
	});
	try {
		const d1 = factory.create();
		const d2 = factory.create();
		assert.equal(factory.liveCount, 2);
		assert.equal(created.length, 2);
		const h1 = await d1.run({ cwd: dir, model: "gemini-3.8-flash", mode: "default", skipPermissions: false, prompt: "hi" });
		const texts: string[] = [];
		for (;;) {
			const a = await h1.next();
			if (a === null) break;
			if (a.type === "text") texts.push(a.delta);
		}
		const out = await h1.outcome;
		assert.equal(out.status, "OK");
		assert.equal(texts.join(""), "HELLO");
		assert.equal(fs.existsSync(created[0]!), true, "scratch dir exists while live");
		await d1.close("shutdown", "settled");
		assert.equal(factory.liveCount, 1);
		assert.equal(fs.existsSync(created[0]!), false, "scratch dir removed on close");
		await factory.closeAll("session shutdown");
		assert.equal(factory.liveCount, 0);
		assert.equal(fs.existsSync(created[1]!), false, "remaining scratch dir removed on closeAll");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
