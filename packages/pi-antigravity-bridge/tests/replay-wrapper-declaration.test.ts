// The display-only `antigravity` wrapper through a real pi session: the
// provider's replay calls must still execute, but no model may see the tool,
// neither as a declaration nor in codemode's catalog of callable tools.
// Runs the factory in a scratch HOME and agent dir with a stub agy (AGY_BIN),
// driving turns through a faux provider instead of the CLI.

import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type Tool } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	type ExtensionAPI,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import factory from "../extensions/index.js";

// Every path startup touches resolves into the fixture: the agent dir, HOME
// (USERPROFILE on Windows), agy agent dirs, and the cwd that hosts the gate's
// workspace hooks.
const SCRATCH_ENV_KEYS = [
	"PI_CODING_AGENT_DIR",
	"HOME",
	"USERPROFILE",
	"AGY_AGENTS_ROOT",
	"AGY_BIN",
	"AGY_ENGINE",
] as const;

type Extension = (pi: ExtensionAPI) => void;

/** Run one prompt whose first turn emits a wrapper call the way the provider
 *  does for a mutating agy step; return the tools each request declared and
 *  the tool executions. */
async function runReplayTurn(
	extensions: Extension[],
	activate: string[] = [],
): Promise<{ declared: Tool[][]; results: Array<{ name: string; isError: boolean }> }> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-wrapper-"));
	const agentDir = path.join(dir, "agent");
	const home = path.join(dir, "home");
	fs.mkdirSync(path.join(agentDir, "antigravity-bridge"), { recursive: true });
	fs.mkdirSync(home);
	fs.writeFileSync(path.join(agentDir, "antigravity-bridge", "config.json"), JSON.stringify({ engine: "stream-json" }));
	const agy = path.join(dir, "agy");
	fs.writeFileSync(agy, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	const prevEnvs = SCRATCH_ENV_KEYS.map((k) => [k, process.env[k]] as const);
	delete process.env.AGY_ENGINE;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	process.env.AGY_AGENTS_ROOT = path.join(dir, "agents");
	process.env.AGY_BIN = agy;
	const prevCwd = process.cwd();
	process.chdir(dir);

	const declared: Tool[][] = [];
	const faux = createFauxCore({ provider: "faux", api: "faux-api", models: [{ id: "m" }] });
	faux.setResponses([
		(ctx) => {
			declared.push(getCurrentTools(ctx.messages));
			return fauxAssistantMessage(fauxToolCall("antigravity", { tool: "write_to_file", key: "k1" }), {
				stopReason: "toolUse",
			});
		},
		(ctx) => {
			declared.push(getCurrentTools(ctx.messages));
			return fauxAssistantMessage("done");
		},
	]);
	const fauxExtension = (pi: ExtensionAPI) => {
		pi.registerProvider("faux", {
			name: "faux",
			baseUrl: "faux://",
			apiKey: "not-used",
			api: "faux-api",
			models: [
				{
					id: "m",
					name: "m",
					api: "faux-api",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 100000,
					maxTokens: 1000,
				},
			],
			streamSimple: faux.streamSimple,
		});
		if (activate.length) {
			pi.on("session_start", () => pi.setActiveTools([...pi.getActiveTools(), ...activate]));
		}
	};

	const results: Array<{ name: string; isError: boolean }> = [];
	try {
		const resourceLoader = new DefaultResourceLoader({
			cwd: dir,
			agentDir,
			extensionFactories: [factory, ...extensions, fauxExtension],
			noExtensions: true,
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir,
			resourceLoader,
			sessionManager: SessionManager.inMemory(),
			settingsManager: SettingsManager.inMemory(),
		});
		session.subscribe((event) => {
			if (event.type === "tool_execution_end") results.push({ name: event.toolName, isError: event.isError });
		});
		try {
			await session.bindExtensions({});
			const model = session.modelRuntime.getModel("faux", "m");
			assert.ok(model, "faux model registered");
			await session.setModel(model);
			await session.prompt("go");
		} finally {
			// Mirror AgentSessionRuntime.dispose(): the bridge releases its realm
			// member, route, and listener on session_shutdown.
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
	} finally {
		process.chdir(prevCwd);
		for (const [k, prev] of prevEnvs) {
			if (prev === undefined) delete process.env[k];
			else process.env[k] = prev;
		}
		fs.rmSync(dir, { recursive: true, force: true });
	}
	return { declared, results };
}

function assertWrapperUnseen(declared: Tool[][]): void {
	assert.equal(declared.length, 2);
	for (const tools of declared) {
		const names = tools.map((t) => t.name);
		assert.ok(!names.includes("antigravity"), `wrapper declared: ${names.join(", ")}`);
		for (const tool of tools) {
			assert.ok(!tool.description.includes("Do not fabricate"), `${tool.name} describes the wrapper`);
		}
	}
}

test("replay wrapper: executes provider calls without being declared to the model", { timeout: 30000 }, async () => {
	const { declared, results } = await runReplayTurn([]);
	assertWrapperUnseen(declared);
	assert.ok(declared[0].some((t) => t.name === "read"), "other tools stay declared");
	assert.deepEqual(results, [{ name: "antigravity", isError: false }]);
});

test("replay wrapper: stays out of codemode's catalog in only mode", { timeout: 30000 }, async () => {
	const { declared, results } = await runReplayTurn([createCodemodeExtension({ mode: "only" })], ["codemode"]);
	assertWrapperUnseen(declared);
	const codemode = declared[0].find((t) => t.name === "codemode");
	assert.ok(codemode, "codemode declared");
	// pi 1.9 moved the callable-tool list into a system-prompt section; the
	// description now opens with the sandbox grammar. Pin its opening so the
	// bridge keeps shipping pi's REAL description (issue #48), not an invented one.
	assert.ok(codemode.description.includes("Run JavaScript in a sandbox"), "codemode description is pi's real one");
	assert.deepEqual(results, [{ name: "antigravity", isError: false }]);
});
