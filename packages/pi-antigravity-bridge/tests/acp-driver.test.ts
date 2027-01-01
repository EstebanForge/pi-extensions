// AcpDriver integration tests against a scripted fake ACP server
// (tests/helpers/fake-acp-server.mjs, spawned over stdio). No quota, no
// network: the fake speaks the exact wire shape captured in probe-logs/.

import { afterAll, describe, test, vi } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AcpDriver } from "../src/acp/driver.ts";
import { OutboundFrameBudgetError } from "../src/acp/frame-pack.ts";
import type { AcpPermissionHandler } from "../src/acp/connection.ts";
import type { AcpElicitationHandler } from "../src/acp/elicitation.ts";
import {
	effectiveIdleTimeoutMs,
	notificationStretchUntilMs,
	type DriverActivity,
} from "../src/driver-types.ts";

const FAKE_SERVER = fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url));
const SESSION_ID = "fake-session-0001";

function tmpDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-driver-"));
}

interface DriverRun {
	driver: AcpDriver;
	handle: Awaited<ReturnType<AcpDriver["run"]>>;
	activities: DriverActivity[];
	_logPath: string;
	cleanup: () => void;
}

async function runDriver(
	scenario: string,
	opts: {
		prompt?: string;
		model?: string;
		effort?: string | null;
		images?: Array<{ data: string; mimeType: string }>;
		contextBlock?: { uri: string; title: string; text: string };
		fallback?: { prompt: string; contextBlock?: { uri: string; text: string }; images?: Array<{ data: string; mimeType: string }> };
		conversationId?: string | null;
		timeoutMin?: number;
		skipPermissions?: boolean;
		usageEstimate?: "estimate" | "direct" | "off";
		permissionPolicy?: () => "auto" | "deny";
		gateActive?: () => boolean;
		onPermissionRequest?: AcpPermissionHandler;
		onElicitationRequest?: AcpElicitationHandler;
		elicitationEnabled?: () => boolean;
		elicitationParkMs?: number;
		onSessionBound?: (info: { sessionId: string; reused: boolean; fresh: boolean }) => void;
		onBeforePrompt?: (info: { sessionId: string }) => void;
		onSessionLoadFailed?: (info: { sessionId: string; error: unknown }) => { prompt: string; contextBlock?: { uri: string; text: string }; images?: Array<{ data: string; mimeType: string }> } | void;
		permissionParkMs?: number;
		signal?: AbortSignal;
		log?: (msg: string, data?: unknown) => void;
		extraEnv?: Record<string, string>;
		mcpServers?: () => Array<{ name: string; type: "http"; url: string; headers: Array<{ name: string; value: string }> }>;
		mcpListCount?: () => number;
		onHandle?: (
			handle: Awaited<ReturnType<AcpDriver["run"]>>,
			driver: AcpDriver,
		) => void;
	} = {},
): Promise<DriverRun> {
	const dir = tmpDir();
	const logPath = path.join(dir, "fake-log.jsonl");
	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [FAKE_SERVER],
		extraEnv: { ACP_FAKE_SCENARIO: scenario, ACP_FAKE_LOG: logPath, ...opts.extraEnv },
		mcpServers: opts.mcpServers,
		mcpListCount: opts.mcpListCount,
		usageEstimate: opts.usageEstimate,
		permissionPolicy: opts.permissionPolicy,
		gateActive: opts.gateActive,
		onPermissionRequest: opts.onPermissionRequest,
		permissionParkMs: opts.permissionParkMs,
		onElicitationRequest: opts.onElicitationRequest,
		elicitationEnabled: opts.elicitationEnabled,
		elicitationParkMs: opts.elicitationParkMs,
		log: opts.log ?? (() => {}),
	});
	const activities: DriverActivity[] = [];
	const controller = new AbortController();
	const handle = await driver.run({
		cwd: dir,
		model: opts.model ?? "gemini-3.8-flash",
		effort: opts.effort === undefined ? "low" : (opts.effort ?? undefined),
		mode: "accept-edits",
		skipPermissions: opts.skipPermissions ?? true,
		conversationId: opts.conversationId ?? null,
		prompt: opts.prompt ?? "hi",
		images: opts.images,
		contextBlock: opts.contextBlock,
		fallback: opts.fallback,
		onSessionBound: opts.onSessionBound,
		onBeforePrompt: opts.onBeforePrompt,
		onSessionLoadFailed: opts.onSessionLoadFailed,
		timeoutMin: opts.timeoutMin,
		signal: opts.signal ?? controller.signal,
	});
	const collecting = (async () => {
		for (;;) {
			const activity = await handle.next();
			if (activity === null) return;
			activities.push(activity);
		}
	})();
	opts.onHandle?.(handle, driver);
	const outcome = await handle.outcome;
	await collecting;
	return {
		driver,
		handle,
		activities,
		cleanup: () => {
			controller.abort();
			fs.rmSync(dir, { recursive: true, force: true });
		},
		_logPath: logPath,
	};
}

function textOf(activities: DriverActivity[]): string {
	return activities
		.filter((a): a is Extract<DriverActivity, { type: "text" }> => a.type === "text")
		.map((a) => a.delta)
		.join("");
}

function sentRequests(logPath: string): Array<Record<string, unknown>> {
	if (!fs.existsSync(logPath)) return [];
	return fs
		.readFileSync(logPath, "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => JSON.parse(l) as Record<string, unknown>);
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const fn of cleanups) fn();
});

async function tracked(scenario: string, opts: Parameters<typeof runDriver>[1] = {}) {
	const run = await runDriver(scenario, opts);
	cleanups.push(run.cleanup);
	return run;
}

describe("acp/driver happy path", () => {
	test("streams text deltas, applies the full model slug, ends OK", async () => {
		const run = await tracked("happy", { prompt: "hi" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.aborted, false);
		assert.equal(outcome.conversationId, SESSION_ID);
		assert.equal(outcome.response, "HELLO");
		assert.equal(textOf(run.activities), "HELLO");

		const requests = sentRequests(run._logPath);
		const setModel = requests.find((r) => r.method === "session/set_config_option") as {
			params: { configId: string; value: string };
		};
		assert.equal(setModel.params.configId, "model");
		assert.equal(setModel.params.value, "gemini-3.8-flash");
		const thought = requests.find(
			(r) => r.method === "session/set_config_option" && (r.params as { configId: string }).configId === "thought_level",
		) as { params: { value: string } };
		assert.equal(thought.params.value, "low");
		const mode = requests.find(
			(r) => r.method === "session/set_config_option" && (r.params as { configId: string }).configId === "mode",
		) as { params: { value: string } };
		assert.equal(mode.params.value, "accept-edits");
		const prompt = requests.find((r) => r.method === "session/prompt") as { params: { prompt: unknown[] } };
		assert.deepEqual(prompt.params.prompt, [{ type: "text", text: "hi" }]);
	});

	test("fixed-family models keep their qualified slug without thought_level", async () => {
		const run = await tracked("happy", { model: "gemini-4-argon", effort: null });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const configs = sentRequests(run._logPath).filter((r) => r.method === "session/set_config_option");
		const model = configs.find((r) => (r.params as { configId?: string }).configId === "model");
		assert.equal((model?.params as { value?: string }).value, "gemini-4-argon");
		assert.equal(configs.some((r) => (r.params as { configId?: string }).configId === "thought_level"), false);
	});

	test("registers the bridge on session/new and session/load", async () => {
		// Load flow: session/load carries mcpServers; session/new is NOT called
		// when the load succeeds.
		const load = await tracked("load-replay", { conversationId: SESSION_ID, prompt: "live" });
		await load.handle.outcome;
		const loadReqs = sentRequests(load._logPath);
		const loaded = loadReqs.find((r) => r.method === "session/load") as { params: { mcpServers: unknown[] } };
		assert.ok(Array.isArray(loaded.params.mcpServers));
		assert.equal(loadReqs.find((r) => r.method === "session/new"), undefined);

		// Fresh flow: session/new carries mcpServers.
		const fresh = await tracked("happy", { prompt: "hi" });
		await fresh.handle.outcome;
		const newReqs = sentRequests(fresh._logPath);
		const created = newReqs.find((r) => r.method === "session/new") as { params: { mcpServers: unknown[] } };
		assert.ok(Array.isArray(created.params.mcpServers));
	});
});

describe("acp/driver load replay (run 6 rules)", () => {
	test("session/load history replay never reaches pi as live text", async () => {
		const run = await tracked("load-replay", { conversationId: SESSION_ID, prompt: "live" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const text = textOf(run.activities);
		assert.equal(text, "LIVE-1LIVE-2");
		assert.ok(!text.includes("OLD"), "replay text leaked into live activities");
	});

	test("load failure falls back to a fresh session", async () => {
		const run = await tracked("load-fails", { conversationId: "gone", prompt: "hi" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.conversationId, SESSION_ID);
	});

	test("load failure swaps in the fresh-mode fallback (issue #25)", async () => {
		const run = await tracked("load-fails", {
			conversationId: "gone",
			prompt: "BOUND-PROMPT",
			fallback: {
				prompt: "FRESH-PROMPT",
				contextBlock: { uri: "urn:pi-bridge:test/fresh", text: "FRESH-CONTEXT" },
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const sent = sentRequests(run._logPath).filter((r) => r.method === "session/prompt");
		assert.equal(sent.length, 1);
		const blocks = (sent[0]!.params as { prompt: Array<Record<string, unknown>> }).prompt;
		const text = blocks.find((b) => b.type === "text") as { text: string };
		assert.equal(text.text, "FRESH-PROMPT", "the fallback prompt replaces the bound prompt");
		const resource = blocks.find((b) => b.type === "resource") as {
			resource: { uri: string; text: string };
		};
		assert.equal(resource.resource.text, "FRESH-CONTEXT", "the fallback context block ships");
	});

	test("without a fallback the load-failure turn keeps the original prompt", async () => {
		const run = await tracked("load-fails", { conversationId: "gone", prompt: "PLAIN" });
		await run.handle.outcome;
		const sent = sentRequests(run._logPath).filter((r) => r.method === "session/prompt");
		const blocks = (sent[0]!.params as { prompt: Array<Record<string, unknown>> }).prompt;
		const text = blocks.find((b) => b.type === "text") as { text: string };
		assert.equal(text.text, "PLAIN");
	});
});

describe("acp/driver session reuse", () => {
	// Re-loading a session the server process already holds restarts agy's
	// update stream; the old stream's completion signal can then land after
	// the next session/prompt and end it early (agy 1.5.13). Load once per
	// connection.
	async function nextTurn(run: DriverRun, conversationId: string) {
		const handle = await run.driver.run({
			cwd: path.dirname(run._logPath),
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			conversationId,
			prompt: "again",
		});
		while ((await handle.next()) !== null) {}
		return handle.outcome;
	}

	test("a session the connection created is prompted again without session/load", async () => {
		const run = await tracked("happy", { prompt: "hi" });
		const outcome = await nextTurn(run, SESSION_ID);
		assert.equal(outcome.status, "OK");
		const methods = sentRequests(run._logPath).map((r) => r.method);
		assert.equal(methods.includes("session/load"), false);
		assert.equal(methods.filter((m) => m === "session/prompt").length, 2);
	});

	test("a loaded session is loaded once per connection", async () => {
		const run = await tracked("load-replay", { conversationId: SESSION_ID, prompt: "live" });
		const outcome = await nextTurn(run, SESSION_ID);
		assert.equal(outcome.status, "OK");
		const loads = sentRequests(run._logPath).filter((r) => r.method === "session/load");
		assert.equal(loads.length, 1);
	});

	// agy can drop a held session; the reload is the only restore, so a
	// failed reuse prompt must drop, reload, and re-prompt once (issue #21).
	test("a failed prompt on a reused session reloads it and retries once", async () => {
		const logs: string[] = [];
		const run = await tracked("reuse-retry", { prompt: "hi", log: (msg) => logs.push(msg) });
		const outcome = await nextTurn(run, SESSION_ID);
		assert.equal(outcome.status, "OK");
		assert.ok(logs.includes("session-reuse"));
		assert.ok(logs.includes("session-reload-retry"));
		const methods = sentRequests(run._logPath).map((r) => r.method);
		assert.equal(methods.filter((m) => m === "session/load").length, 1);
		assert.equal(methods.filter((m) => m === "session/prompt").length, 3);
		assert.match(outcome.response, /HELLO/);
	});

	// A turn that already streamed output must not retry: the re-prompt
	// would run a second generation and double native side effects.
	test("a prompt that already streamed output is not retried", async () => {
		const run = await tracked("reuse-retry-late", { prompt: "hi" });
		const outcome = await nextTurn(run, SESSION_ID);
		assert.equal(outcome.status, "ERROR");
		const methods = sentRequests(run._logPath).map((r) => r.method);
		assert.equal(methods.includes("session/load"), false);
		assert.equal(methods.filter((m) => m === "session/prompt").length, 2);
		assert.match(outcome.response, /PARTIAL/);
	});

	test("a failed retry reload settles the turn ERROR", async () => {
		const run = await tracked("reuse-retry-dead", { prompt: "hi" });
		const outcome = await nextTurn(run, SESSION_ID);
		assert.equal(outcome.status, "ERROR");
		const methods = sentRequests(run._logPath).map((r) => r.method);
		assert.equal(methods.filter((m) => m === "session/load").length, 1);
		assert.equal(methods.filter((m) => m === "session/prompt").length, 2);
	});
});

describe("acp/driver offline-poison recovery (issue #87)", () => {
	const secondTurn = async (run: DriverRun, conversationId?: string | null, model = "gemini-3.8-flash", effort = "low") => {
		const handle = await run.driver.run({
			cwd: path.dirname(run._logPath),
			model,
			effort,
			mode: "accept-edits",
			skipPermissions: true,
			...(conversationId ? { conversationId } : {}),
			prompt: "again",
		});
		while ((await handle.next()) !== null) {}
		return handle.outcome;
	};

	test("a config failure recycles the connection; the next turn runs on a fresh process", async () => {
		const marker = path.join(tmpDir(), "config-marker");
		const logs: string[] = [];
		const run = await tracked("config-fail-once", {
			prompt: "hi",
			extraEnv: { ACP_FAKE_MARKER: marker },
			log: (m) => logs.push(m),
		});
		const first = await run.handle.outcome;
		assert.equal(first.status, "ERROR");
		assert.match(first.error ?? "", /ACP model selection failed/);
		const pid1 = run.driver.snapshot().pid;
		const second = await secondTurn(run, first.conversationId);
		assert.equal(second.status, "OK");
		assert.equal(second.error, undefined, "the killed connection must not fail the next turn");
		assert.notEqual(run.driver.snapshot().pid, pid1, "next turn spawns a fresh process");
		assert.ok(logs.includes("setup-failed-recycle"));
		assert.ok(logs.includes("stale-connection-exited"), "the killed connection exits without a live-turn error");
	});

	test("a session/new failure recycles the connection too", async () => {
		const marker = path.join(tmpDir(), "new-marker");
		const logs: string[] = [];
		const run = await tracked("session-new-fail-once", {
			prompt: "hi",
			extraEnv: { ACP_FAKE_MARKER: marker },
			log: (m) => logs.push(m),
		});
		const first = await run.handle.outcome;
		assert.equal(first.status, "ERROR");
		assert.match(first.error ?? "", /ACP session failed/);
		const pid1 = run.driver.snapshot().pid;
		const second = await secondTurn(run);
		assert.equal(second.status, "OK");
		assert.notEqual(run.driver.snapshot().pid, pid1);
		assert.ok(logs.includes("setup-failed-recycle"));
	});

	test("a config failure on a reused connection recycles it", async () => {
		const logs: string[] = [];
		const run = await tracked("config-fail-second-turn", { prompt: "hi", log: (m) => logs.push(m) });
		const first = await run.handle.outcome;
		assert.equal(first.status, "OK");
		const pid1 = run.driver.snapshot().pid;
		const second = await secondTurn(run, SESSION_ID, "gemini-3.8-pro");
		assert.equal(second.status, "ERROR");
		assert.match(second.error ?? "", /ACP model selection failed/);
		assert.ok(logs.includes("setup-failed-recycle"));
		const third = await secondTurn(run, SESSION_ID, "gemini-3.8-pro");
		assert.equal(third.status, "OK");
		assert.notEqual(run.driver.snapshot().pid, pid1);
	});

	test("reused session skips unchanged model and thought_level, keeps sending mode (issue #97)", async () => {
		const run = await tracked("happy", { prompt: "first" });
		assert.equal((await run.handle.outcome).status, "OK");
		assert.equal((await secondTurn(run, SESSION_ID)).status, "OK");
		const configs = sentRequests(run._logPath)
			.filter((r) => r.method === "session/set_config_option")
			.map((r) => (r.params as { configId: string }).configId);
		assert.deepEqual(configs, ["model", "thought_level", "mode", "mode"]);
	});

	test("model change that resets server thought_level triggers re-apply (issue #97)", async () => {
		const run = await tracked("model-resets-effort", { prompt: "first" });
		assert.equal((await run.handle.outcome).status, "OK");
		assert.equal((await secondTurn(run, SESSION_ID, "gemini-3.8-pro", "low")).status, "OK");
		const configs = sentRequests(run._logPath)
			.filter((r) => r.method === "session/set_config_option")
			.map((r) => `${(r.params as { configId: string }).configId}=${(r.params as { value: string }).value}`);
		assert.deepEqual(configs, [
			"model=gemini-3.8-flash",
			"thought_level=low",
			"mode=accept-edits",
			"model=gemini-3.8-pro",
			"thought_level=low",
			"mode=accept-edits",
		]);
	});

	test("missing MCP handshake recycles once; a tools/list hit keeps the connection", async () => {
		const mcpServers = () => [
			{ name: "pi-bridge", type: "http" as const, url: "http://127.0.0.1:1/mcp", headers: [] },
		];
		// No tools/list hit: warn + recycle once for the next turn.
		let count = 0;
		const logs: string[] = [];
		const run = await tracked("happy", {
			prompt: "hi",
			mcpServers,
			mcpListCount: () => count,
			log: (m) => logs.push(m),
		});
		assert.equal((await run.handle.outcome).status, "OK");
		assert.ok(logs.includes("mcp-handshake-missing"));
		const pid1 = run.driver.snapshot().pid;
		const t2 = await secondTurn(run);
		assert.equal(t2.status, "OK");
		const pid2 = run.driver.snapshot().pid;
		assert.notEqual(pid2, pid1, "recycled after the missing handshake");
		// Cap: no second recycle until a tools/list hit is seen.
		const t3 = await secondTurn(run);
		assert.equal(t3.status, "OK");
		assert.equal(run.driver.snapshot().pid, pid2, "at most one recycle while hits stay missing");

		// A tools/list hit during the first turn: no recycle, same process.
		let hits = 0;
		const logs2: string[] = [];
		const run2 = await tracked("happy", {
			prompt: "hi",
			mcpServers,
			mcpListCount: () => hits,
			log: (m) => logs2.push(m),
			onSessionBound: () => {
				hits = 1;
			},
		});
		assert.equal((await run2.handle.outcome).status, "OK");
		assert.equal(logs2.includes("mcp-handshake-missing"), false);
		const pidA = run2.driver.snapshot().pid;
		const t4 = await secondTurn(run2);
		assert.equal(t4.status, "OK");
		assert.equal(run2.driver.snapshot().pid, pidA, "healthy connection kept");
	});
});

describe("acp/driver permission policy", () => {
	test("request_permission is answered in-connection with allow when skipPermissions", async () => {
		const run = await tracked("permission", { prompt: "make the file" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(textOf(run.activities), "PERMIS");
		const log = sentRequests(run._logPath);
		const answer = log.find((r) => (r as { _permissionAnswer?: string })._permissionAnswer) as {
			_permissionAnswer: string;
		};
		assert.equal(answer._permissionAnswer, "allow");
	});

	test("request_permission fail-closes to reject when skipPermissions is off", async () => {
		const run = await tracked("permission", { prompt: "make the file", skipPermissions: false });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(textOf(run.activities), "PERMIS");
		const log = sentRequests(run._logPath);
		const answer = log.find((r) => (r as { _permissionAnswer?: string })._permissionAnswer) as {
			_permissionAnswer: string;
		};
		assert.equal(answer._permissionAnswer, "deny");
	});
});

describe("acp/driver permission parking", () => {
	const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

	test("a wired handler answers the request with its chosen optionId", async () => {
		let calls = 0;
		const run = await tracked("permission", {
			prompt: "make the file",
			skipPermissions: false,
			onPermissionRequest: async () => {
				calls += 1;
				return "allow";
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(calls, 1);
		const answer = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>).find(
			(r) => r._permissionAnswer !== undefined,
		);
		assert.equal(answer?._permissionAnswer, "allow");
	});

	test("esc (undefined) fail-closes to reject", async () => {
		const run = await tracked("permission", {
			prompt: "make the file",
			skipPermissions: false,
			onPermissionRequest: async () => undefined,
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const answer = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>).find(
			(r) => r._permissionAnswer !== undefined,
		);
		assert.equal(answer?._permissionAnswer, "deny");
	});

	test("a throwing handler fail-closes to reject", async () => {
		const run = await tracked("permission", {
			prompt: "make the file",
			skipPermissions: false,
			onPermissionRequest: async () => {
				throw new Error("dialog exploded");
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const answer = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>).find(
			(r) => r._permissionAnswer !== undefined,
		);
		assert.equal(answer?._permissionAnswer, "deny");
	});

	test("an unanswered dialog times out deny", async () => {
		// Never-resolving handler: no dangling timer after the test ends.
		const run = await tracked("permission", {
			prompt: "make the file",
			skipPermissions: false,
			permissionParkMs: 100,
			onPermissionRequest: () => new Promise(() => {}),
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const answer = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>).find(
			(r) => r._permissionAnswer !== undefined,
		);
		assert.equal(answer?._permissionAnswer, "deny");
	});

	test("allow_always is remembered for identical later requests", async () => {
		let calls = 0;
		const run = await tracked("permission-twice", {
			prompt: "make the file",
			skipPermissions: false,
			onPermissionRequest: async () => {
				calls += 1;
				return "always";
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		// The dialog runs once; the identical second request rides memory.
		assert.equal(calls, 1);
		const answers = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>)
			.filter((r) => r._permissionAnswer !== undefined)
			.map((r) => r._permissionAnswer);
		assert.deepEqual(answers, ["always", "always"]);
	});

	test("allow_always is not reused when the same title carries different input", async () => {
		let calls = 0;
		const run = await tracked("permission-different-input", {
			prompt: "make the file",
			skipPermissions: false,
			onPermissionRequest: async () => {
				calls += 1;
				return "always";
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(calls, 2);
		const answers = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>)
			.filter((r) => r._permissionAnswer !== undefined)
			.map((r) => r._permissionAnswer);
		assert.deepEqual(answers, ["always", "always"]);
	});

	test("skipPermissions stays synchronous: the handler is never called", async () => {
		let calls = 0;
		const run = await tracked("permission", {
			prompt: "make the file",
			skipPermissions: true,
			onPermissionRequest: async () => {
				calls += 1;
				return "deny";
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(calls, 0);
		const answer = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>).find(
			(r) => r._permissionAnswer !== undefined,
		);
		assert.equal(answer?._permissionAnswer, "allow");
	});

	test("gateActive overrides skipPermissions: standing policy and handler decide, and logs carry tool identity", async () => {
		const logs: Array<{ msg: string; data?: unknown }> = [];
		// Gate active + skipPermissions + no handler + default deny policy -> fail-closed deny.
		const denied = await tracked("permission", {
			prompt: "make the file",
			skipPermissions: true,
			gateActive: () => true,
			log: (msg, data) => logs.push({ msg, data }),
		});
		assert.equal((await denied.handle.outcome).status, "OK");
		const deniedAnswer = (sentRequests(denied._logPath) as Array<{ _permissionAnswer?: string }>).find(
			(r) => r._permissionAnswer !== undefined,
		);
		assert.equal(deniedAnswer?._permissionAnswer, "deny");
		const permLog = logs.find((l) => l.msg === "permission")?.data as
			| { optionId?: string; policy?: string; tool?: { fields?: string[]; kind?: string; title?: string; toolCallId?: string } }
			| undefined;
		assert.equal(permLog?.policy, "deny");
		assert.equal(permLog?.tool?.kind, "edit");
		assert.equal(permLog?.tool?.title, "Run create_file?");
		assert.equal(permLog?.tool?.toolCallId, "t1");
		assert.deepEqual(permLog?.tool?.fields, ["toolCallId", "kind", "status", "title"]);

		// Gate active + skipPermissions + wired handler -> handler is called.
		let calls = 0;
		const handled = await tracked("permission", {
			prompt: "make the file",
			skipPermissions: true,
			gateActive: () => true,
			onPermissionRequest: async () => {
				calls += 1;
				return "allow";
			},
		});
		assert.equal((await handled.handle.outcome).status, "OK");
		assert.equal(calls, 1);

		// Gate active + permissionPolicy "auto" -> synchronous allow without calling handler.
		let autoCalls = 0;
		const autoAllowed = await tracked("permission", {
			prompt: "make the file",
			skipPermissions: true,
			gateActive: () => true,
			permissionPolicy: () => "auto",
			onPermissionRequest: async () => {
				autoCalls += 1;
				return "deny";
			},
		});
		assert.equal((await autoAllowed.handle.outcome).status, "OK");
		assert.equal(autoCalls, 0);
	});

	test("a slow dialog pauses the turn budget instead of eating it", async () => {
		// 600ms overall budget, 900ms dialog: without the park the budget kill
		// wins; with it the turn survives the dialog.
		const run = await tracked("permission", {
			prompt: "make the file",
			skipPermissions: false,
			timeoutMin: 0.01,
			onPermissionRequest: () => sleep(900).then(() => "allow"),
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const answer = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>).find(
			(r) => r._permissionAnswer !== undefined,
		);
		assert.equal(answer?._permissionAnswer, "allow");
	}, 20_000);

	test("the server dying mid-park fails the turn instead of hanging", async () => {
		const run = await tracked("permission-then-die", {
			prompt: "make the file",
			skipPermissions: false,
			onPermissionRequest: () => new Promise(() => {}),
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "ERROR");
	});

	test("a late dialog answer after a timeout writes nothing", async () => {
		// Call 1 loses the 100ms park race and answers 300ms later (late).
		// The server waits 400ms after answer 1 before sending the identical
		// request 2: with first-wins, the late answer is forgotten (handler
		// runs again, deny); without it, request 2 would ride poisoned memory.
		let calls = 0;
		const run = await tracked("permission-late", {
			prompt: "make the file",
			skipPermissions: false,
			permissionParkMs: 100,
			onPermissionRequest: async () => {
				calls += 1;
				if (calls === 1) await sleep(300);
				return calls === 1 ? "allow" : "deny";
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(calls, 2);
		const answers = (sentRequests(run._logPath) as Array<{ _permissionAnswer?: string }>)
			.filter((r) => r._permissionAnswer !== undefined)
			.map((r) => r._permissionAnswer);
		assert.deepEqual(answers, ["deny", "deny"]);
	}, 10_000);
});

describe("acp/driver Gate D abort", () => {
	test("native cancel notification settles the prompt as aborted without teardown", async () => {
		const controller = new AbortController();
		const started = runDriver("cancel", { prompt: "count", signal: controller.signal });
		// Give the fake a moment to start streaming, then abort.
		await new Promise((r) => setTimeout(r, 400));
		controller.abort();
		const run = await started;
		const outcome = await run.handle.outcome;
		assert.equal(outcome.aborted, true);
		assert.equal(run.driver.state, "ready");
		assert.equal(run.driver.snapshot().acp?.kills, 0);
		const requests = sentRequests(run._logPath);
		const cancel = requests.find((r) => r.method === "session/cancel");
		assert.ok(cancel, "driver should have probed session/cancel first");
		run.cleanup();
	});

	test("abort settles a parked permission as cancelled without teardown", async () => {
	const controller = new AbortController();
	const started = runDriver("permission-cancel", {
		prompt: "make the file",
		skipPermissions: false,
		signal: controller.signal,
		onPermissionRequest: () => new Promise(() => {}),
	});
	await new Promise((r) => setTimeout(r, 400));
	controller.abort();
	const run = await started;
	const outcome = await run.handle.outcome;
	assert.equal(outcome.aborted, true);
	assert.equal(run.driver.snapshot().acp?.kills, 0);
	const answer = (sentRequests(run._logPath) as Array<{ _permissionOutcome?: string }>).find(
		(r) => r._permissionOutcome !== undefined,
	);
	assert.equal(answer?._permissionOutcome, "cancelled");
	run.cleanup();
}, 15_000);

test("abort teardown exit logs connection-exited as expected", async () => {
		// Regression pin: the Gate D kill used to emit a bare connection-exited
		// whose stderr tail the extension sink console.error'd into the pi UI
		// (raw google3 stack dump on every Esc). The driver must mark teardown
		// exits expected so the sink keeps them out of the transcript.
		const exits: Array<Record<string, unknown> | undefined> = [];
		const dir = tmpDir();
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: {
				ACP_FAKE_SCENARIO: "park",
				ACP_FAKE_CANCEL_UNSUPPORTED: "1",
				ACP_FAKE_LOG: path.join(dir, "log.jsonl"),
			},
			log: (msg, data) => {
				if (msg === "connection-exited") exits.push(data as Record<string, unknown>);
			},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});
		const controller = new AbortController();
		const handle = await driver.run({
			cwd: dir,
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "park me",
			signal: controller.signal,
		});
		await new Promise((r) => setTimeout(r, 400));
		controller.abort();
		const outcome = await handle.outcome;
		assert.equal(outcome.aborted, true);
		// The teardown SIGTERM lands shortly after the abort; wait for it.
		for (let i = 0; i < 40 && exits.length === 0; i++) {
			await new Promise((r) => setTimeout(r, 50));
		}
		assert.ok(exits.length > 0, "connection-exited logged");
		assert.ok(
			exits.every((e) => e?.expected === true),
			"every teardown exit must carry expected: true",
		);
	}, 15_000);
});

describe("acp/driver timers", () => {
	test("overall deadline fires and fails the turn on a silent server", async () => {
		const run = await tracked("slow", { prompt: "hang", timeoutMin: 0.03 });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /deadline/);
		assert.equal(run.driver.state, "dead");
	});

	test("timeoutMin/inactivityMin 0 disable both caps on a silent server", async () => {
		// config turnTimeoutMin/inactivityTimeoutMin: 0 = no caps. A missing
		// guard arms setTimeout(fn, 0), which settles the turn as ERROR inside
		// this window; the skipped arm leaves it running until the abort.
		const dir = tmpDir();
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: { ACP_FAKE_SCENARIO: "slow", ACP_FAKE_LOG: path.join(dir, "log.jsonl") },
			log: () => {},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});
		const controller = new AbortController();
		const handle = await driver.run({
			cwd: dir,
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "hang",
			timeoutMin: 0,
			inactivityMin: 0,
			signal: controller.signal,
		});
		const raced = await Promise.race([
			handle.outcome.then((o) => o.status),
			new Promise<"running">((r) => setTimeout(() => r("running"), 400)),
		]);
		assert.equal(raced, "running");
		controller.abort();
		const outcome = await handle.outcome;
		assert.equal(outcome.aborted, true);
	});

	test("stale connection's late exit never fails the replacement turn", async () => {
		// Live race from the parity run: a server's signal handler intercepts
		// SIGTERM and the killed server outlives its replacement by seconds.
		// The old connection's exit used to clobber #conn and fail the recovery
		// turn with the old stderr. Deterministic version: the fake lingers
		// 1.5s on SIGTERM while turn 2 runs in a fresh process.
		const dir = tmpDir();
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: {
				ACP_FAKE_SCENARIO: "park",
				ACP_FAKE_CANCEL_UNSUPPORTED: "1",
				ACP_FAKE_SLOW_DEATH_MS: "1500",
				ACP_FAKE_LOG: path.join(dir, "log.jsonl"),
			},
			log: () => {},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});
		// Turn 1: parks open, abort tears the connection down (prompt RPC
		// rejection settles it aborted immediately, the process lingers).
		const controller = new AbortController();
		const h1 = await driver.run({
			cwd: dir,
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "park me",
			signal: controller.signal,
		});
		await new Promise((r) => setTimeout(r, 400));
		controller.abort();
		const o1 = await h1.outcome;
		assert.equal(o1.aborted, true);
		// Turn 2 spawns while the old process is still dying. Its late exit
		// must be ignored; turn 2 runs to completion.
		const h2 = await driver.run({
			cwd: dir,
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "say hi",
		});
		const o2 = await h2.outcome;
		assert.equal(o2.status, "OK");
		assert.match(o2.response, /P2/);
		// Two spawns across the flow = one server reconnect (Gate D kill +
		// replacement). The doctor surfaces this count.
		const acpSnap = driver.snapshot().acp;
		assert.ok(acpSnap, "acp snapshot block present");
		assert.equal(acpSnap.reconnects, 1);
	}, 15_000);

	test("images ride as typed content blocks ahead of the text", async () => {
		const run = await runDriver("happy", {
			prompt: "What is it?",
			images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const promptReq = sentRequests(run._logPath).find((r) => r.method === "session/prompt");
		assert.ok(promptReq, "session/prompt in the request log");
		const blocks = (promptReq as { params: { prompt: Array<{ type: string; text?: string; mimeType?: string }> } })
			.params.prompt;
		assert.equal(blocks[0].type, "image");
		assert.equal(blocks[0].mimeType, "image/png");
		assert.equal(blocks[blocks.length - 1].type, "text");
		run.cleanup();
	});

	test("contextBlock rides as an embeddedContext resource block before the text", async () => {
		const run = await runDriver("happy", {
			prompt: "What is the digest?",
			contextBlock: {
				uri: "urn:pi-bridge:context-digest",
				title: "pi-side context digest",
				text: "[assistant turn from claude]\nclaude says hi",
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const promptReq = sentRequests(run._logPath).find((r) => r.method === "session/prompt") as {
			params: { prompt: Array<Record<string, unknown>> };
		};
		assert.ok(promptReq, "session/prompt in the request log");
		// Resource block sits between any images and the text question.
		const kinds = promptReq.params.prompt.map((b) => b.type);
		assert.deepEqual(kinds, ["resource", "text"]);
		const resource = promptReq.params.prompt[0] as {
			resource: { uri: string; mimeType: string; text: string };
		};
		assert.equal(resource.resource.uri, "urn:pi-bridge:context-digest");
		assert.equal(resource.resource.mimeType, "text/markdown");
		assert.ok(resource.resource.text.includes("claude says hi"));
		run.cleanup();
	});

	test("sync replay sends the live request ahead of the history resource", async () => {
		const history = "synthetic history\n".repeat(35_000);
		const uri = "urn:pi-bridge:history:v1";
		const text = "Reply with exactly ORDER-TEST-7PW6-K2.";
		const run = await tracked("happy", { prompt: text, contextBlock: { uri, title: "history", text: history } });
		try {
			assert.equal((await run.handle.outcome).status, "OK");
			const request = sentRequests(run._logPath).find((r) => r.method === "session/prompt") as {
				params: { prompt: Array<Record<string, unknown>> };
			};
			assert.deepEqual(request.params.prompt.map((block) => block.type), ["text", "resource"]);
			assert.deepEqual(request.params.prompt[0], { type: "text", text });
			assert.deepEqual(request.params.prompt[1], {
				type: "resource",
				resource: { uri, mimeType: "text/markdown", text: history },
			});
		} finally {
			run.cleanup();
		}
	});

	test("digest context blocks keep the question after the resource", async () => {
		const run = await tracked("happy", {
			prompt: "Reply with exactly DIGEST-ORDER-1.",
			contextBlock: { uri: "urn:pi-bridge:context-digest/3", title: "digest", text: "digest body" },
		});
		try {
			assert.equal((await run.handle.outcome).status, "OK");
			const request = sentRequests(run._logPath).find((r) => r.method === "session/prompt") as {
				params: { prompt: Array<Record<string, unknown>> };
			};
			assert.deepEqual(request.params.prompt.map((block) => block.type), ["resource", "text"]);
		} finally {
			run.cleanup();
		}
	});

	test("run-6 shapes: diff from the pending tool_call lands on tool_done", async () => {
		// Supersede quirk: the completed update arrives under a different id
		// with no diff; the diff captured at tool_start must still ride.
		const run = await tracked("tool-diff", { prompt: "make the file" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const done = run.activities.find((a) => a.type === "tool_done");
		assert.ok(done && done.type === "tool_done");
		assert.equal(done.name, "create_file");
		assert.deepEqual(done.diff, { path: "/w/probe.txt", newText: "hello\n" });
		assert.equal(typeof done.durationSeconds, "number");
	});

	test("park pauses the overall deadline; kickIdle resumes it (remaining budget)", async () => {
		// Park scenario: P1 streams at ~100 ms, P2 at 2500 ms. Budget 1.2 s is
		// armed right after session setup. Park on the FIRST CHUNK (post-arm -
		// the round-7 bug: parks that arrive before arming took the setup-park
		// branch and hid the missing deadline), wait 500 ms, then unpark. The
		// deadline must resume with its REMAINING budget and fire around
		// ~1.8-1.9 s elapsed. A no-op pause lets the timer keep running and
		// fire at ~1.3 s.
		const dir = tmpDir();
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: { ACP_FAKE_SCENARIO: "park", ACP_FAKE_LOG: path.join(dir, "log.jsonl") },
			log: () => {},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});
		const started = Date.now();
		const handle = await driver.run({
			cwd: dir,
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "park me",
			timeoutMin: 0.02,
		});
		// First chunk proves the overall timer is armed; park now (post-arm).
		await handle.next();
		handle.pushExternal({ type: "bridge_call", callId: "c1", name: "ask_user_question", args: {} });
		await new Promise((r) => setTimeout(r, 500));
		driver.kickIdle();
		const outcome = await handle.outcome;
		const elapsed = Date.now() - started;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /deadline/);
		// Broken pause: fires ~1.3 s elapsed. Fixed: ~1.8-1.9 s (parked time
		// did not consume budget).
		assert.ok(elapsed >= 1600, `deadline fired at ${elapsed} ms - pause is a no-op`);
	});
});

describe("acp/driver auth", () => {
	test("auth-required surfaces AcpAuthError guidance in the turn error", async () => {
		const run = await tracked("auth-required", { prompt: "hi" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /Run agy in your terminal/);
	});
});

describe("acp/driver shutdown latch", () => {
	// pi fires session_shutdown on /new, /resume and /fork (docs/extensions.md
	// session lifecycle) - not only on process exit. The extension closes both
	// process-lifetime drivers there; a permanent latch would brick every
	// later turn ("ACP driver is shut down.") until pi restarts. Regression:
	// /compact after a model switch failed exactly this way (2026-09-07).
	test("a turn after close('shutdown') respawns instead of rejecting forever", async () => {
		const first = await tracked("happy", { prompt: "hi" });
		const firstOutcome = await first.handle.outcome;
		assert.equal(firstOutcome.status, "OK");

		await first.driver.close("shutdown");

		const second = await tracked("happy", { prompt: "hi again" });
		const outcome = await second.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.error, undefined);
	});

	test("close('recycle') mid-turn settles the turn with a clean error", async () => {
		let recycled = false;
		const run = await tracked("slow", {
			prompt: "hang",
			timeoutMin: 10,
			onHandle: (_handle, driver) => {
				// Mid-turn (silent server, turn running): recycle exactly once.
				if (!recycled) {
					recycled = true;
					void driver.close("recycle", "session switch");
				}
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /recycled mid-turn \(session switch\)/);
		// Respawn-after-close is pinned by the shutdown-latch test above: the
		// same #ensureConnection path brings the connection back on the next turn.
	});
});

describe("acp/driver usage synthesis (Gate B stopgap)", () => {
	test("default (estimate): OK turns carry synthetic usage + a usage activity", async () => {
		const run = await tracked("think", { prompt: "one two three" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		// Input "one two three" = 3; thoughts TH1+TH2 = 2; "HE LLO" = 2 words.
		assert.deepEqual(outcome.usage, {
			input_tokens: 3,
			output_tokens: 4,
			thinking_tokens: 2,
			total_tokens: 7,
		});
		// The usage activity must reach the provider BEFORE the stream closes.
		const usageIdx = run.activities.findIndex((a) => a.type === "usage");
		assert.ok(usageIdx >= 0, "usage activity missing");
		assert.equal(run.activities[run.activities.length - 1]?.type, "usage");
	});

	test("direct mode counts deltas instead of text", async () => {
		// think scenario: 3 deltas (2 thought + 1 multi-word text). Estimate
		// would report 4 output tokens (2+2); direct reports 1 per delta.
		const run = await tracked("think", { prompt: "one two three", usageEstimate: "direct" });
		const outcome = await run.handle.outcome;
		assert.deepEqual(outcome.usage, {
			input_tokens: 3,
			output_tokens: 3,
			thinking_tokens: 2,
			total_tokens: 6,
		});
	});

	test("off mode keeps zero-usage semantics", async () => {
		const run = await tracked("happy", { prompt: "hi", usageEstimate: "off" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.usage, undefined);
		assert.equal(run.activities.some((a) => a.type === "usage"), false);
	});

	test("a context-window usage frame never masquerades as exact turn usage", async () => {
		const run = await tracked("usage-frame", { prompt: "hi" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		// The frame carries { totalTokens: 99 }; none of it may leak into the
		// outcome. The turn still ends with OUR synthesized estimate because no
		// exact usage exists (peer-review latch fix, 2026-09-23).
		assert.ok(outcome.usage);
		assert.notEqual(outcome.usage?.total_tokens, 99);
		assert.equal(run.activities.some((a) => a.type === "usage"), true, "live estimates remain visible");
	});

	test("context-window frames do not kill estimates on later turns", async () => {
		let driverRef: AcpDriver | undefined;
		const first = await tracked("usage-frame", {
			prompt: "hi",
			onHandle: (_handle, driver) => {
				driverRef = driver;
			},
		});
		assert.equal((await first.handle.outcome).status, "OK");
		assert.ok(driverRef);
		assert.equal(first.activities.some((a) => a.type === "usage"), true, "turn 1 estimates visible");

		// Turn 2 rides the SAME connection: a broad context-frame latch must not
		// have silenced the per-turn estimates (peer review 2026-09-23).
		const activities: DriverActivity[] = [];
		const handle = await driverRef.run({
			cwd: path.dirname(first._logPath),
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			conversationId: null,
			prompt: "again",
		});
		const collecting = (async () => {
			for (;;) {
				const activity = await handle.next();
				if (activity === null) return;
				activities.push(activity);
			}
		})();
		const outcome = await handle.outcome;
		await collecting;
		assert.equal(outcome.status, "OK");
		// Final synthesized estimate, NOT the frame's totalTokens: 99.
		assert.ok(outcome.usage);
		assert.notEqual(outcome.usage?.total_tokens, 99);
		assert.equal(activities.some((a) => a.type === "usage"), true, "estimates survive on later turns");
	});

	test("error turns may stream partial estimated usage but have no final usage", async () => {
		const run = await tracked("slow", { prompt: "hang", timeoutMin: 0.05 });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.equal(outcome.usage, undefined);
		assert.equal(run.activities.some((a) => a.type === "usage"), true);
	});
});

describe("acp/driver exact-usage context total (issue #12)", () => {
	test("single-inference aggregate passes through (n=1 is exact)", async () => {
		const run = await tracked("usage-single", { prompt: "hi" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.deepEqual(outcome.usage, {
			input_tokens: 1000,
			output_tokens: 50,
			cache_read_tokens: 800,
			total_tokens: 1850,
		});
		const usage = run.activities.filter((a) => a.type === "usage").at(-1);
		assert.ok(usage && usage.type === "usage");
		assert.equal(usage.usage.total_tokens, 1850);
	});

	test("multi-step aggregate is de-quadratized by the tool round-trip count", async () => {
		// Σin 1000 + Σout 50 + ceil(ΣcacheRead 800 / (1 tool call + 1) = 2 = 400).
		// The raw 1850 would double the true occupancy; pi reads totalTokens as
		// context length (issue #12: 107% gauge at 10% real).
		const run = await tracked("usage-total", { prompt: "hi" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.deepEqual(outcome.usage, {
			input_tokens: 1000,
			output_tokens: 50,
			cache_read_tokens: 800,
			total_tokens: 1450,
		});
		const usage = run.activities.filter((a) => a.type === "usage").at(-1);
		assert.ok(usage && usage.type === "usage");
		assert.equal(usage.usage.total_tokens, 1450);
	});

	test("usage_update occupancy overrides the aggregate when the server sends it", async () => {
		const run = await tracked("usage-occupancy", { prompt: "hi" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		// Billing keeps the aggregate; the gauge keeps the observed occupancy.
		assert.deepEqual(outcome.usage, {
			input_tokens: 1000,
			output_tokens: 50,
			cache_read_tokens: 800,
			total_tokens: 42000,
		});
		// Live occupancy reached pi mid-turn, and every usage activity after
		// the occupancy frame keeps it (estimates must not clobber the gauge).
		const firstLive = run.activities.findIndex((a) => a.type === "usage" && a.usage.total_tokens === 42000);
		assert.ok(firstLive >= 0, "mid-turn occupancy activity missing");
		for (const a of run.activities.slice(firstLive)) {
			if (a.type === "usage") assert.equal(a.usage.total_tokens, 42000);
		}
	});

	test("parallel tool calls are one inference batch, not one step each", async () => {
		// Two tool_call frames inside ONE inference: divisor must stay 2
		// (1450), not 3 (1317). An inflated divisor under-reads the warm-prefix
		// cache floor and can hide real occupancy from pi's compaction.
		const run = await tracked("usage-parallel", { prompt: "hi" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.usage?.total_tokens, 1450);
	});

	test("interleaved completions cannot split one inference batch", async () => {
		// u1 completes before u2 starts: still one batch, divisor 2.
		const run = await tracked("usage-parallel-split", { prompt: "hi" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.usage?.total_tokens, 1450);
	});

	test("occupancy survives Gate B synthesis when PromptResponse.usage is absent", async () => {
		const run = await tracked("usage-occ-only", { prompt: "hi" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.ok(outcome.usage, "synthesis still fills the status fields");
		assert.equal(outcome.usage?.total_tokens, 42000);
		// The estimate's in/out survive for the status line; the occupancy
		// stamp covers the total only.
		assert.ok((outcome.usage?.input_tokens ?? 0) > 0);
		assert.ok((outcome.usage?.output_tokens ?? 0) > 0);
		const firstLive = run.activities.findIndex((a) => a.type === "usage" && a.usage.total_tokens === 42000);
		assert.ok(firstLive >= 0, "mid-turn occupancy activity missing");
		for (const a of run.activities.slice(firstLive)) {
			if (a.type === "usage") assert.equal(a.usage.total_tokens, 42000);
		}
	});

	test("occupancy does not leak across turns on a reused connection", async () => {
		let driverRef: AcpDriver | undefined;
		const first = await tracked("usage-occ-once", {
			prompt: "hi",
			onHandle: (_handle, driver) => {
				driverRef = driver;
			},
		});
		assert.equal((await first.handle.outcome).usage?.total_tokens, 42000);
		assert.ok(driverRef);
		const activities: DriverActivity[] = [];
		const handle = await driverRef.run({
			cwd: path.dirname(first._logPath),
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			conversationId: null,
			prompt: "again",
		});
		const collecting = (async () => {
			for (;;) {
				const activity = await handle.next();
				if (activity === null) return;
				activities.push(activity);
			}
		})();
		const outcome = await handle.outcome;
		await collecting;
		assert.equal(outcome.status, "OK");
		// Turn 2 carries no occupancy: the derived path (n=1 raw aggregate),
		// never turn 1's stale 42000.
		assert.equal(outcome.usage?.total_tokens, 1850);
	});
});

describe("acp/driver session/new timeout and retry", () => {
	test("session/new timeout fails without retry by default and surfaces actionable hint", async () => {
		const dir = tmpDir();
		const logPath = path.join(dir, "log.jsonl");
		const logs: Array<{ msg: string; data?: unknown }> = [];
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: { ACP_FAKE_SCENARIO: "session-new-hang", ACP_FAKE_LOG: logPath },
			sessionOpTimeoutMs: 120,
			log: (msg, data) => logs.push({ msg, data }),
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});

		const handle = await driver.run({
			cwd: dir,
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "hi",
		});
		const outcome = await handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /timed out after 120ms: session\/new/);
		assert.match(outcome.error ?? "", /initialize succeeded/);
		assert.equal((outcome.error ?? "").match(/initialize succeeded/g)?.length, 1, "hint must appear once");
		assert.ok(logs.some((l) => l.msg === "session-op-timeout"));
		assert.equal(logs.some((l) => l.msg === "session-new-retry"), false);
		const sent = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method?: string });
		assert.equal(sent.filter((m) => m.method === "session/new").length, 1);
	});

	test("sessionRetryOnTimeout retries session/new once when enabled and recovers", async () => {
		const dir = tmpDir();
		const logPath = path.join(dir, "log.jsonl");
		const logs: Array<{ msg: string; data?: unknown }> = [];
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: { ACP_FAKE_SCENARIO: "session-new-hang-once", ACP_FAKE_LOG: logPath },
			sessionOpTimeoutMs: 120,
			sessionRetryOnTimeout: true,
			log: (msg, data) => logs.push({ msg, data }),
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});

		const handle = await driver.run({
			cwd: dir,
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "hi",
		});
		const activities: DriverActivity[] = [];
		for (;;) {
			const a = await handle.next();
			if (a === null) break;
			activities.push(a);
		}
		const outcome = await handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.response, "HELLO");
		assert.ok(logs.some((l) => l.msg === "session-new-retry"));
		const sent = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method?: string });
		assert.equal(sent.filter((m) => m.method === "session/new").length, 2);
	});

	test("sessionRetryOnTimeout fails cleanly after one retry if session/new keeps hanging", async () => {
		const dir = tmpDir();
		const logPath = path.join(dir, "log.jsonl");
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: { ACP_FAKE_SCENARIO: "session-new-hang", ACP_FAKE_LOG: logPath },
			sessionOpTimeoutMs: 100,
			sessionRetryOnTimeout: true,
			log: () => {},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});

		const handle = await driver.run({
			cwd: dir,
			model: "gemini-3.8-flash",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "hi",
		});
		const outcome = await handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /timed out after 100ms: session\/new/);
		assert.match(outcome.error ?? "", /initialize succeeded/);
		assert.equal((outcome.error ?? "").match(/initialize succeeded/g)?.length, 1, "hint must appear once");
		const sent = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method?: string });
		assert.equal(sent.filter((m) => m.method === "session/new").length, 2);
	});
});

describe("acp/driver silent tool failure (issue #18 F4)", () => {
	test("a failed native tool with no model output synthesizes the final report", async () => {
		const run = await tracked("silent-tool-fail", { prompt: "run it" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.aborted, false);
		assert.match(outcome.response, /boom: exit 1/, "the caller must learn why the turn produced nothing");
		assert.equal(textOf(run.activities), "", "no model text was streamed");
		const error = run.activities.find((a) => a.type === "tool_error");
		assert.ok(error && error.type === "tool_error");
		assert.equal(error.args?.CommandLine, "boom-cmd");
		assert.equal(typeof error.durationSeconds, "number");
	});

	test("failed tool adopts the sole pending entry when the update id changes", async () => {
		const run = await tracked("tool-fail-rekey", { prompt: "run it" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const error = run.activities.find((a) => a.type === "tool_error");
		assert.ok(error && error.type === "tool_error");
		assert.equal(error.name, "run_command");
		assert.equal(error.args?.CommandLine, "boom-cmd");
		assert.equal(error.exitCode, 1);
		assert.match(error.message, /boom/);
		assert.equal(typeof error.durationSeconds, "number");
	});

	test("model output after a failed tool suppresses the synthesized note", async () => {
		const run = await tracked("tool-fail-with-text", { prompt: "run it" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.response, "Recovered and here is the summary.");
	});

	test("whitespace-only model text still counts as silent", async () => {
		const run = await tracked("tool-fail-whitespace", { prompt: "run it" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.match(outcome.response, /A native tool failed earlier in this turn/);
		assert.match(outcome.response, /boom: exit 1/);
	});

	test("a later successful tool does not suppress the note, which reports the earlier failure", async () => {
		const run = await tracked("tool-fail-then-success", { prompt: "run it" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.match(outcome.response, /A native tool failed earlier in this turn/);
		assert.match(outcome.response, /boom: exit 1/);
	});

	test("a failed bridge MCP tool does not trigger the synthesized note", async () => {
		const run = await tracked("bridge-tool-fail-silent", { prompt: "run it" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.response, "");
	});

	test("a failed LEAN bridge call (update stripped of name/rawInput) does not trigger the note", async () => {
		const run = await tracked("bridge-tool-fail-lean", { prompt: "run it" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.response, "DONE");
	});

	test("non-ACP stop reasons are logged as a warning", async () => {
		const events: string[] = [];
		const run = await tracked("silent-tool-fail", {
			prompt: "run it",
			log: (msg) => events.push(msg),
		});
		await run.handle.outcome;
		assert.ok(events.includes("acp-unknown-stop-reason"), `warn missing, got: ${events.join(",")}`);
	});
});

describe("history-sync driver surface", () => {
	test("outcome provenance: attempted + terminal on a clean turn", async () => {
		const run = await tracked("happy", { prompt: "hi" });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.promptAttempted, true);
		assert.equal(outcome.promptTerminal, true);
	});

	test("outcome provenance: attempted without terminal on a deadline kill", async () => {
		const run = await tracked("slow", { prompt: "hang", timeoutMin: 0.03 });
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.equal(outcome.promptAttempted, true);
		assert.equal(outcome.promptTerminal, false);
	});

	test("onSessionBound fires after establishment and before the prompt", async () => {
		const order: string[] = [];
		const run = await tracked("happy", {
			prompt: "hi",
			onSessionBound: (info) => {
				order.push(`bound:${info.sessionId}:${info.fresh ? "fresh" : "warm"}`);
			},
			onBeforePrompt: (info) => {
				order.push(`prompt:${info.sessionId}`);
			},
		});
		await run.handle.outcome;
		assert.deepEqual(order, [`bound:${SESSION_ID}:fresh`, `prompt:${SESSION_ID}`]);
	});

	test("onSessionLoadFailed fires before newSession and its rebuild input swaps in", async () => {
		const seen: string[] = [];
		const run = await tracked("load-fails", {
			conversationId: "gone",
			prompt: "BOUND-PROMPT",
			onSessionLoadFailed: (info) => {
				seen.push(info.sessionId);
				return {
					prompt: "REBUILD-PROMPT",
					contextBlock: { uri: "urn:pi-bridge:history:v1", text: "REBUILD-CONTEXT" },
				};
			},
		});
		const outcome = await run.handle.outcome;
		assert.deepEqual(seen, ["gone"]);
		assert.equal(outcome.status, "OK");
		const sent = sentRequests(run._logPath).filter((r) => r.method === "session/prompt");
		const blocks = (sent[0]!.params as { prompt: Array<Record<string, unknown>> }).prompt;
		const text = blocks.find((b) => b.type === "text") as { text: string };
		assert.equal(text.text, "REBUILD-PROMPT");
		const resource = blocks.find((b) => b.type === "resource") as { resource: { text: string } };
		assert.equal(resource.resource.text, "REBUILD-CONTEXT");
	});

	test("a throwing load-failed hook fails the turn before any session/new", async () => {
		const run = await tracked("load-fails", {
			conversationId: "gone",
			prompt: "hi",
			onSessionLoadFailed: () => {
				throw new Error("hook exploded");
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /hook exploded/);
		const methods = sentRequests(run._logPath).map((r) => r.method);
		assert.ok(!methods.includes("session/new"), "no session may be created after a failed hook");
		assert.ok(!methods.includes("session/prompt"));
	});

	test("a throwing session-bound hook fails the turn before config", async () => {
		const run = await tracked("happy", {
			prompt: "hi",
			onSessionBound: () => {
				throw new Error("bound hook exploded");
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /bound hook exploded/);
		const methods = sentRequests(run._logPath).map((r) => r.method);
		assert.ok(!methods.includes("session/prompt"));
	});

	test("session-bound reports fresh true after a load failure creates a new session", async () => {
		const seen: Array<{ sessionId: string; reused: boolean; fresh: boolean }> = [];
		const run = await tracked("load-fails", {
			conversationId: "gone",
			prompt: "hi",
			onSessionBound: (info) => {
				seen.push(info);
			},
		});
		await run.handle.outcome;
		assert.deepEqual(seen, [{ sessionId: SESSION_ID, reused: false, fresh: true }]);
	});

	test("the sync rebuild swap carries its images", async () => {
		const run = await tracked("load-fails", {
			conversationId: "gone",
			prompt: "BOUND-PROMPT",
			onSessionLoadFailed: () => ({
				prompt: "REBUILD-PROMPT",
				images: [{ data: "PIXEL-A", mimeType: "image/png" }],
			}),
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const sent = sentRequests(run._logPath).filter((r) => r.method === "session/prompt");
		const blocks = (sent[0]!.params as { prompt: Array<Record<string, unknown>> }).prompt;
		const image = blocks.find((b) => b.type === "image") as { data: string } | undefined;
		assert.equal(image?.data, "PIXEL-A", "the rebuild input replaces the request images");
	});

	test("a rebuild that drops its images clears the stale request images", async () => {
		const run = await tracked("load-fails", {
			conversationId: "gone",
			prompt: "BOUND-PROMPT",
			images: [{ data: "PIXEL-OLD", mimeType: "image/png" }],
			onSessionLoadFailed: () => ({ prompt: "REBUILD-PROMPT", images: undefined }),
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const sent = sentRequests(run._logPath).filter((r) => r.method === "session/prompt");
		const blocks = (sent[0]!.params as { prompt: Array<Record<string, unknown>> }).prompt;
		assert.equal(blocks.find((b) => b.type === "image"), undefined, "no stale image rides the recreated conversation");
	});

	test("the digest fallback carries its own image set", async () => {
		const run = await tracked("load-fails", {
			conversationId: "gone",
			prompt: "BOUND-PROMPT",
			images: [{ data: "PIXEL-OLD", mimeType: "image/png" }],
			fallback: { prompt: "FRESH-PROMPT", images: [{ data: "PIXEL-FB", mimeType: "image/png" }] },
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const sent = sentRequests(run._logPath).filter((r) => r.method === "session/prompt");
		const blocks = (sent[0]!.params as { prompt: Array<Record<string, unknown>> }).prompt;
		const image = blocks.find((b) => b.type === "image") as { data: string } | undefined;
		assert.equal(image?.data, "PIXEL-FB");
	});

	test("a returned rebuild wins over request.fallback", async () => {
		const run = await tracked("load-fails", {
			conversationId: "gone",
			prompt: "BOUND-PROMPT",
			fallback: { prompt: "FRESH-PROMPT" },
			onSessionLoadFailed: () => ({ prompt: "REBUILD-PROMPT" }),
		});
		await run.handle.outcome;
		const sent = sentRequests(run._logPath).filter((r) => r.method === "session/prompt");
		const blocks = (sent[0]!.params as { prompt: Array<Record<string, unknown>> }).prompt;
		const text = blocks.find((b) => b.type === "text") as { text: string };
		assert.equal(text.text, "REBUILD-PROMPT");
	});

	test("a void-returning load-failed hook keeps the digest fallback path", async () => {
		const run = await tracked("load-fails", {
			conversationId: "gone",
			prompt: "BOUND-PROMPT",
			fallback: { prompt: "FRESH-PROMPT" },
			onSessionLoadFailed: () => {},
		});
		await run.handle.outcome;
		const sent = sentRequests(run._logPath).filter((r) => r.method === "session/prompt");
		const blocks = (sent[0]!.params as { prompt: Array<Record<string, unknown>> }).prompt;
		const text = blocks.find((b) => b.type === "text") as { text: string };
		assert.equal(text.text, "FRESH-PROMPT");
	});

	test("a digest fallback without images clears the stale request images", async () => {
		const run = await tracked("load-fails", {
			conversationId: "gone",
			prompt: "BOUND-PROMPT",
			images: [{ data: "PIXEL-OLD", mimeType: "image/png" }],
			fallback: { prompt: "FRESH-PROMPT" },
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		const sent = sentRequests(run._logPath).filter((r) => r.method === "session/prompt");
		const blocks = (sent[0]!.params as { prompt: Array<Record<string, unknown>> }).prompt;
		assert.equal(blocks.find((b) => b.type === "image"), undefined, "a fresh-conversation fallback must not carry stale request images");
	});

	test("a budget refusal from the load-failed hook fails the turn verbatim", async () => {
		const run = await tracked("load-fails", {
			conversationId: "gone",
			prompt: "hi",
			onSessionLoadFailed: () => {
				throw new OutboundFrameBudgetError("turn exceeds the outbound frame budget (4000000 bytes, limit 3145728) with every image removed; compact the session to shrink history, or shorten the prompt, then retry");
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /outbound frame budget/, "the budget refusal reaches the outcome untouched");
		assert.doesNotMatch(outcome.error ?? "", /session-load hook failed/, "no hook-failure wrapping on a budget refusal");
		const methods = sentRequests(run._logPath).map((r) => r.method);
		assert.ok(!methods.includes("session/new"));
		assert.ok(!methods.includes("session/prompt"));
	});

	test("abort provenance: attempted true, terminal false", async () => {
		const controller = new AbortController();
		const started = runDriver("cancel", { prompt: "count", signal: controller.signal });
		await new Promise((r) => setTimeout(r, 400));
		controller.abort();
		const run = await started;
		const outcome = await run.handle.outcome;
		assert.equal(outcome.aborted, true);
		assert.equal(outcome.promptAttempted, true);
		run.cleanup();
	}, 10_000);
});

describe("NotificationTimeoutSeconds idle stretch (issue #64)", () => {
	test("notificationStretchUntilMs and effectiveIdleTimeoutMs compute, cap, and decay", () => {
		const now = 1_000_000;
		assert.equal(notificationStretchUntilMs({}, now), undefined);
		assert.equal(notificationStretchUntilMs({ NotificationTimeoutSeconds: 0 }, now), undefined);
		assert.equal(notificationStretchUntilMs({ NotificationTimeoutSeconds: -5 }, now), undefined);
		assert.equal(notificationStretchUntilMs({ NotificationTimeoutSeconds: "120" }, now), undefined);
		assert.equal(notificationStretchUntilMs({ NotificationTimeoutSeconds: 120 }, now), now + 150_000);
		// Capped at 30 minutes even for huge NotificationTimeoutSeconds.
		assert.equal(notificationStretchUntilMs({ NotificationTimeoutSeconds: 86_400 }, now), now + 30 * 60_000);

		assert.equal(effectiveIdleTimeoutMs(0, now + 60_000, now), 0);
		assert.equal(effectiveIdleTimeoutMs(60_000, now + 150_000, now), 150_000);
		assert.equal(effectiveIdleTimeoutMs(60_000, now + 150_000, now + 160_000), 60_000);
	});

	test("AcpDriver stretches idle guard past tool_done + waiting text for native NotificationTimeoutSeconds", async () => {
		const dir = tmpDir();
		const serverScript = path.join(dir, "notif-server.mjs");
		fs.writeFileSync(
			serverScript,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
	}
	if (msg.method === "session/new") {
		return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-1" } });
	}
	if (msg.method === "session/set_mode" || msg.method === "session/set_model" || msg.method === "session/set_config_option") {
		return send({ jsonrpc: "2.0", id: msg.id, result: {} });
	}
	if (msg.method === "session/prompt") {
		const isMcp = String(msg.params?.prompt?.[0]?.text ?? "").includes("mcp");
		const toolName = isMcp ? "mcp_pi-bridge_bash" : undefined;
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "s-1",
				update: {
					sessionUpdate: "tool_call",
					toolCallId: "tc-1",
					kind: "execute",
					title: "sleep 1",
					...(toolName ? { name: toolName } : {}),
					rawInput: { CommandLine: "sleep 1", WaitMsBeforeAsync: 500, NotificationTimeoutSeconds: 2 },
				},
			},
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: { sessionId: "s-1", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: "background" } },
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "waiting... " } } },
		});
		setTimeout(() => {
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "repro-done" } } },
			});
			send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
		}, 600);
	}
});
`,
		);
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [serverScript],
			log: () => {},
			// The server ignores session/cancel and replies at 600ms: shrink the grace so
			// the MCP stall kill lands before that reply (issue #90).
			stallCancelGraceMs: 100,
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});

		// Native run_command (no mcpServer) stretches 300ms idle guard past 600ms silent wait.
		const nativeHandle = await driver.run({
			cwd: dir,
			model: "gemini-4-hydrogen",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "native",
			timeoutMin: 0,
			inactivityMin: 0.005, // 300ms base idle guard
		});
		const nativeOutcome = await nativeHandle.outcome;
		assert.equal(nativeOutcome.status, "OK");
		assert.match(nativeOutcome.response, /repro-done/);

		// MCP tool with NotificationTimeoutSeconds does NOT stretch the guard and stalls at 300ms.
		const mcpHandle = await driver.run({
			cwd: dir,
			model: "gemini-4-hydrogen",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "mcp",
			timeoutMin: 0,
			inactivityMin: 0.005,
		});
		const mcpOutcome = await mcpHandle.outcome;
		assert.equal(mcpOutcome.status, "ERROR");
		assert.match(mcpOutcome.error ?? "", /ACP stalled/);
	}, 10_000);

	test("mid-stretch frames recompute remaining stretch instead of re-extending full window", async () => {
		const dir = tmpDir();
		const serverScript = path.join(dir, "decay-server.mjs");
		fs.writeFileSync(
			serverScript,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
	if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-1" } });
	if (msg.method === "session/set_mode" || msg.method === "session/set_model" || msg.method === "session/set_config_option") return send({ jsonrpc: "2.0", id: msg.id, result: {} });
	if (msg.method === "session/prompt") {
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "s-1",
				update: {
					sessionUpdate: "tool_call",
					toolCallId: "tc-1",
					kind: "execute",
					title: "sleep 1",
					rawInput: { NotificationTimeoutSeconds: 1 },
				},
			},
		});
		// Emit a mid-stretch chunk after 50ms, then go silent.
		setTimeout(() => {
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "still waiting" } } },
			});
		}, 50);
	}
});
`,
		);
		let clock = 1_000_000;
		const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [serverScript],
			log: () => {},
		});
		cleanups.push(() => {
			nowSpy.mockRestore();
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});

		const handle = await driver.run({
			cwd: dir,
			model: "gemini-4-hydrogen",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "decay",
			timeoutMin: 0,
			inactivityMin: 0.003, // 180ms base idle guard
		});
		// Advance clock to 250ms before the 31_000ms stretch deadline once tool_start lands,
		// before the 50ms chunk arrives. Without re-arming via effectiveIdleTimeoutMs,
		// refresh() would re-arm another 31_000ms and time out the test.
		for (let activity = await handle.next(); activity; activity = await handle.next()) {
			if (activity.type === "tool_start") {
				clock = 1_030_750;
			}
		}
		const outcome = await handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /ACP stalled/);
	}, 5_000);

	test("inactivityMin 0 stays disabled and park/unpark preserves active stretch", async () => {
		const dir = tmpDir();
		const serverScript = path.join(dir, "park-stretch-server.mjs");
		fs.writeFileSync(
			serverScript,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
	if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-1" } });
	if (msg.method === "session/set_mode" || msg.method === "session/set_model" || msg.method === "session/set_config_option") return send({ jsonrpc: "2.0", id: msg.id, result: {} });
	if (msg.method === "session/prompt") {
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "s-1",
				update: {
					sessionUpdate: "tool_call",
					toolCallId: "tc-1",
					kind: "execute",
					title: "sleep 1",
					rawInput: { NotificationTimeoutSeconds: 2 },
				},
			},
		});
		setTimeout(() => {
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "park-stretch-ok" } } },
			});
			send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
		}, 600);
	}
});
`,
		);
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [serverScript],
			log: () => {},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});

		// 1. inactivityMin: 0 remains disabled even when NotificationTimeoutSeconds is present.
		const zeroHandle = await driver.run({
			cwd: dir,
			model: "gemini-4-hydrogen",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "zero",
			timeoutMin: 0,
			inactivityMin: 0,
		});
		const zeroOutcome = await zeroHandle.outcome;
		assert.equal(zeroOutcome.status, "OK");
		assert.match(zeroOutcome.response, /park-stretch-ok/);

		// 2. Park + kickIdle during an active stretch preserves the stretch across unpark.
		const parkHandle = await driver.run({
			cwd: dir,
			model: "gemini-4-hydrogen",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "park",
			timeoutMin: 0,
			inactivityMin: 0.005, // 300ms base idle guard
		});
		for (let activity = await parkHandle.next(); activity; activity = await parkHandle.next()) {
			if (activity.type === "tool_start") {
				parkHandle.pushExternal({ type: "bridge_call", callId: "c1", name: "read", args: {} });
				await new Promise((r) => setTimeout(r, 50));
				driver.kickIdle();
			}
		}
		const parkOutcome = await parkHandle.outcome;
		assert.equal(parkOutcome.status, "OK");
		assert.match(parkOutcome.response, /park-stretch-ok/);
	}, 10_000);
});

describe("acp driver stable --gemini-dir", () => {
	function readGeminiDirs(logPath: string): string[] {
		const lines = fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
		const dirs: string[] = [];
		for (const line of lines) {
			const parsed = JSON.parse(line) as { _argv?: string[] };
			if (!parsed._argv) continue;
			const idx = parsed._argv.indexOf("--gemini-dir");
			if (idx >= 0 && parsed._argv[idx + 1]) dirs.push(parsed._argv[idx + 1]!);
		}
		return dirs;
	}

	test("reuses identical --gemini-dir across recycle and deletes it on releaseHome", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-stable-driver-"));
		const logPath = path.join(dir, "acp.log");
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url))],
			isolateHome: true,
			extraEnv: { ACP_FAKE_SCENARIO: "happy", ACP_FAKE_LOG: logPath, ACP_FAKE_LOG_ARGV: "1" },
		});
		try {
			const h1 = await driver.run({ cwd: dir, model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "one" });
			assert.equal((await h1.outcome).status, "OK");
			await driver.close("recycle", "test");
			const h2 = await driver.run({ cwd: dir, model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "two" });
			assert.equal((await h2.outcome).status, "OK");

			const dirs = readGeminiDirs(logPath);
			assert.equal(dirs.length, 2);
			assert.equal(dirs[0], dirs[1]);
			assert.equal(fs.existsSync(dirs[0]!), true);

			await driver.close("recycle", "quit");
			driver.releaseHome();
			assert.equal(fs.existsSync(dirs[0]!), false);
		} finally {
			await driver.close("shutdown");
			driver.releaseHome();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("separate drivers in the same pid get distinct --gemini-dir paths", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-stable-two-"));
		const logA = path.join(dir, "a.log");
		const logB = path.join(dir, "b.log");
		const mk = (logPath: string) => new AcpDriver({
			bin: process.execPath,
			binArgs: [fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url))],
			isolateHome: true,
			extraEnv: { ACP_FAKE_SCENARIO: "happy", ACP_FAKE_LOG: logPath, ACP_FAKE_LOG_ARGV: "1" },
		});
		const driverA = mk(logA);
		const driverB = mk(logB);
		try {
			const hA = await driverA.run({ cwd: dir, model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "a" });
			const hB = await driverB.run({ cwd: dir, model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "b" });
			assert.equal((await hA.outcome).status, "OK");
			assert.equal((await hB.outcome).status, "OK");

			const dirsA = readGeminiDirs(logA);
			const dirsB = readGeminiDirs(logB);
			assert.equal(dirsA.length, 1);
			assert.equal(dirsB.length, 1);
			assert.notEqual(dirsA[0], dirsB[0]);

			await driverA.close("shutdown");
			assert.equal(fs.existsSync(dirsB[0]!), true);
		} finally {
			await driverA.close("shutdown");
			await driverB.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("acp/driver queue abort and FIFO", () => {
	test("an aborted queued run rejects immediately, never dispatches, and preserves order", async () => {
		const dir = tmpDir();
		const logPath = path.join(dir, "fake-log.jsonl");
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: { ACP_FAKE_SCENARIO: "queue", ACP_FAKE_LOG: logPath },
			log: () => {},
		});
		const aCtl = new AbortController();
		const bCtl = new AbortController();
		const cCtl = new AbortController();
		try {
			const base = {
				cwd: dir,
				model: "gemini-3.8-flash",
				mode: "accept-edits" as const,
				skipPermissions: true,
				conversationId: null,
				timeoutMin: 5,
				inactivityMin: 5,
			};
			const hA = await driver.run({ ...base, prompt: "A", signal: aCtl.signal });
			const bPromise = driver.run({ ...base, prompt: "B", signal: bCtl.signal });
			await new Promise((r) => setTimeout(r, 30));
			const abortAt = Date.now();
			bCtl.abort();
			await assert.rejects(bPromise, /aborted before start/);
			assert.ok(Date.now() - abortAt < 200, "queued abort must reject without waiting for the active turn");

			let aSettled = false;
			const aOutcomePromise = hA.outcome.then((outcome) => {
				aSettled = true;
				return outcome;
			});
			const cPromise = driver.run({ ...base, prompt: "C", signal: cCtl.signal });
			const race = await Promise.race([
				cPromise.then(() => "resolved" as const),
				new Promise<"pending">((r) => setTimeout(() => r("pending"), 50)),
			]);
			assert.equal(race, "pending", "C must wait behind A");

			const aOutcome = await aOutcomePromise;
			assert.equal(aOutcome.status, "OK");
			const hC = await cPromise;
			assert.equal(aSettled, true);
			assert.equal((await hC.outcome).status, "OK");

			const prompts = sentRequests(logPath)
				.filter((r) => r.method === "session/prompt")
				.map((r) => ((r.params as { prompt: Array<{ text: string }> }).prompt[0]?.text ?? ""));
			assert.deepEqual(prompts, ["A", "C"]);
		} finally {
			aCtl.abort();
			bCtl.abort();
			cCtl.abort();
			await driver.close("shutdown").catch(() => {});
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 15_000);
});


describe("acp/driver elicitation opt-in", () => {
	test("advertises form capability and relays a form answer", async () => {
		const seen: Array<{ message: string; schema: unknown }> = [];
		const run = await tracked("elicitation", {
			onElicitationRequest: async (req) => {
				seen.push({ message: req.message, schema: req.requestedSchema });
				return { action: "accept", content: { color: "blue" } };
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(seen.length, 1);
		assert.equal(seen[0]!.message, "Pick a color");
		const init = sentRequests(run._logPath).find((r) => r.method === "initialize") as {
			params: { clientCapabilities: { elicitation?: unknown }; clientInfo?: { name?: string; title?: string; version?: string } };
		};
		assert.deepEqual(init.params.clientCapabilities.elicitation, { form: {} });
		assert.equal(init.params.clientInfo?.name, "pi-antigravity-bridge");
		assert.equal(init.params.clientInfo?.title, "Pi Antigravity Bridge");
		assert.match(init.params.clientInfo?.version ?? "", /^\d+\.\d+\.\d+/);
		assert.match(textOf(run.activities), /ELICIT-accept/);
		assert.match(textOf(run.activities), /blue/);
		const answer = sentRequests(run._logPath).find((r) => "_elicitationResponse" in r) as {
			_elicitationResponse: { action: string; content: { color: string } };
		};
		assert.equal(answer._elicitationResponse.action, "accept");
		assert.equal(answer._elicitationResponse.content.color, "blue");
	});

	test("does not advertise elicitation when the handler is absent or disabled", async () => {
		const off = await tracked("happy", { onElicitationRequest: async () => ({ action: "cancel" }), elicitationEnabled: () => false });
		await off.handle.outcome;
		const initOff = sentRequests(off._logPath).find((r) => r.method === "initialize") as {
			params: { clientCapabilities: { elicitation?: unknown } };
		};
		assert.equal(initOff.params.clientCapabilities.elicitation, undefined);

		const absent = await tracked("happy", {});
		await absent.handle.outcome;
		const initAbsent = sentRequests(absent._logPath).find((r) => r.method === "initialize") as {
			params: { clientCapabilities: { elicitation?: unknown } };
		};
		assert.equal(initAbsent.params.clientCapabilities.elicitation, undefined);
	});

	test("a request without a handler fails closed to cancel", async () => {
		const run = await tracked("elicitation", {});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.match(textOf(run.activities), /ELICIT-cancel/);
	});

	test("handler cancel returns the cancel action to the server", async () => {
		const run = await tracked("elicitation", {
			onElicitationRequest: async () => ({ action: "cancel" }),
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.match(textOf(run.activities), /ELICIT-cancel/);
	});

	test("elicitation timeout cancels the request", async () => {
		const run = await tracked("elicitation", {
			elicitationParkMs: 50,
			onElicitationRequest: () => new Promise(() => {}),
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.match(textOf(run.activities), /ELICIT-cancel/);
		const answer = sentRequests(run._logPath).find((r) => "_elicitationResponse" in r) as {
			_elicitationResponse: { action: string };
		};
		assert.equal(answer._elicitationResponse.action, "cancel");
	});

	test("elicitation mismatched sessionId fails closed without calling the handler", async () => {
		let calls = 0;
		const run = await tracked("elicitation-mismatch", {
			onElicitationRequest: async () => {
				calls += 1;
				return { action: "accept", content: { color: "red" } };
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(calls, 0);
		assert.match(textOf(run.activities), /ELICIT-cancel/);
	});

	test("a slow elicitation pauses the turn budget instead of eating it", async () => {
		const run = await tracked("elicitation", {
			prompt: "ask",
			timeoutMin: 0.01,
			onElicitationRequest: () => new Promise((r) => setTimeout(() => r({ action: "accept", content: { color: "blue" } }), 900)),
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.match(textOf(run.activities), /ELICIT-accept/);
	}, 20_000);

	test("abort cancels a parked elicitation without teardown", async () => {
		const controller = new AbortController();
		let aborted = false;
		const started = runDriver("elicitation", {
			prompt: "ask",
			signal: controller.signal,
			onElicitationRequest: (_req, signal) => {
				signal?.addEventListener("abort", () => {
					aborted = true;
				});
				return new Promise(() => {});
			},
		});
		await new Promise((r) => setTimeout(r, 400));
		controller.abort();
		const run = await started;
		const outcome = await run.handle.outcome;
		assert.equal(outcome.aborted, true);
		assert.equal(aborted, true);
		assert.equal(run.driver.snapshot().acp?.kills, 0);
		// Wait for the fake ACP child process to flush the cancel response to its log.
		const deadline = Date.now() + 2_000;
		let answer: { _elicitationResponse?: { action?: string } } | undefined;
		while (!answer && Date.now() < deadline) {
			answer = (sentRequests(run._logPath) as Array<{ _elicitationResponse?: { action?: string } }>).find(
				(r) => r._elicitationResponse !== undefined,
			);
			if (!answer) await new Promise((r) => setTimeout(r, 20));
		}
		assert.equal(answer?._elicitationResponse?.action, "cancel");
		run.cleanup();
	}, 15_000);

	test("connection death aborts an open elicitation form", async () => {
		let aborted = false;
		const run = await tracked("elicitation-then-die", {
			prompt: "ask",
			onElicitationRequest: (_req, signal) => {
				signal?.addEventListener("abort", () => {
					aborted = true;
				});
				return new Promise(() => {});
			},
		});
		const outcome = await run.handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.equal(aborted, true);
	});

	test("toggling elicitation recycles the idle connection for a fresh handshake", async () => {
		const dir = tmpDir();
		const logPath = path.join(dir, "log.jsonl");
		let enabled = true;
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: { ACP_FAKE_SCENARIO: "happy", ACP_FAKE_LOG: logPath },
			onElicitationRequest: async () => ({ action: "cancel" }),
			elicitationEnabled: () => enabled,
			log: () => {},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});
		const runOne = async () => {
			const handle = await driver.run({
				cwd: dir,
				model: "gemini-3.8-flash",
				effort: "low",
				mode: "accept-edits",
				skipPermissions: true,
				prompt: "hi",
			});
			assert.equal((await handle.outcome).status, "OK");
		};
		await runOne();
		enabled = false;
		await runOne();
		const inits = sentRequests(logPath).filter((r) => r.method === "initialize") as Array<{
			params: { clientCapabilities: { elicitation?: unknown } };
		}>;
		assert.equal(inits.length, 2);
		assert.deepEqual(inits[0]?.params.clientCapabilities.elicitation, { form: {} });
		assert.equal(inits[1]?.params.clientCapabilities.elicitation, undefined);
	});
});

describe("acp/driver session import serialization", () => {
	test("listSessions waits for the active turn instead of overlapping its updates", async () => {
		const run = await tracked("park", { prompt: "park me" });
		await new Promise((r) => setTimeout(r, 200));
		const sessions = await run.driver.listSessions(run.driver.snapshot().acp ? path.dirname(run._logPath) : "");
		assert.ok(sessions.length > 0);
		const requests = sentRequests(run._logPath);
		const promptIndex = requests.findIndex((r) => r.method === "session/prompt");
		const listIndex = requests.findIndex((r) => r.method === "session/list");
		assert.ok(promptIndex >= 0 && listIndex > promptIndex);
		assert.equal((await run.handle.outcome).status, "OK");
	}, 15_000);
});

describe("acp/driver prewarm and stagedHooksKey", () => {
	test("prewarm reuses the connection when stagedHooksKey is unchanged", async () => {
		const dir = tmpDir();
		const logPath = path.join(dir, "log.jsonl");
		let hookCalls = 0;
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: { ACP_FAKE_SCENARIO: "ok", ACP_FAKE_LOG: logPath },
			isolateHome: true,
			geminiHome: path.join(dir, "gemini"),
			stagedHooksKey: () => "policy-v1",
			extraStagedHooks: () => {
				hookCalls += 1;
			},
			log: () => {},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});
		await driver.prewarm(dir);
		assert.equal(driver.snapshot().stats.spawns, 1);
		assert.equal(hookCalls, 1);
		const handle = await driver.run({ prompt: "hi", model: "gemini-3.8-flash", cwd: dir, mode: "default", skipPermissions: true, signal: new AbortController().signal });
		assert.equal((await handle.outcome).status, "OK");
		assert.equal(driver.snapshot().stats.spawns, 1);
		assert.equal(hookCalls, 1);
	}, 15_000);

	test("stagedHooksKey drift recycles before turn 1 and drops old routing group when cleared", async () => {
		const dir = tmpDir();
		const logPath = path.join(dir, "log.jsonl");
		const geminiHome = path.join(dir, "gemini");
		fs.mkdirSync(path.join(geminiHome, "config"), { recursive: true });
		let key = "policy-v1";
		const stagedKeys: string[] = [];
		let lastHome = "";
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: { ACP_FAKE_SCENARIO: "ok", ACP_FAKE_LOG: logPath },
			isolateHome: true,
			geminiHome,
			stagedHooksKey: () => key,
			extraStagedHooks: (stagedHome) => {
				lastHome = stagedHome;
				stagedKeys.push(key);
				if (key !== "none") {
					const hooksDir = path.join(stagedHome, "config");
					fs.mkdirSync(hooksDir, { recursive: true });
					fs.writeFileSync(path.join(hooksDir, "hooks.json"), JSON.stringify({ routing: { key } }));
				}
			},
			log: () => {},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});
		await driver.prewarm(dir);
		assert.equal(driver.snapshot().stats.spawns, 1);
		assert.deepEqual(stagedKeys, ["policy-v1"]);

		key = "policy-v2";
		const t1 = await driver.run({ prompt: "first", model: "gemini-3.8-flash", cwd: dir, mode: "default", skipPermissions: true, signal: new AbortController().signal });
		assert.equal((await t1.outcome).status, "OK");
		assert.equal(driver.snapshot().stats.spawns, 2);
		assert.deepEqual(stagedKeys, ["policy-v1", "policy-v2"]);
		const hooksAfterV2 = JSON.parse(fs.readFileSync(path.join(lastHome, "config", "hooks.json"), "utf8"));
		assert.equal(hooksAfterV2.routing.key, "policy-v2");

		key = "none";
		const t2 = await driver.run({ prompt: "second", model: "gemini-3.8-flash", cwd: dir, mode: "default", skipPermissions: true, signal: new AbortController().signal });
		assert.equal((await t2.outcome).status, "OK");
		assert.equal(driver.snapshot().stats.spawns, 3);
		assert.deepEqual(stagedKeys, ["policy-v1", "policy-v2", "none"]);
		assert.equal(fs.existsSync(path.join(lastHome, "config", "hooks.json")), false);
	}, 15_000);

	test("prewarm queued behind an active turn does not spawn after close('recycle')", async () => {
		const run = await tracked("park", { prompt: "park me" });
		const spawnsBefore = run.driver.snapshot().stats.spawns;
		const p = run.driver.prewarm(path.dirname(run._logPath));
		await run.driver.close("recycle", "test shutdown");
		await p;
		assert.equal(run.driver.snapshot().stats.spawns, spawnsBefore);
	}, 15_000);

	test("second prewarm on a live connection does not spawn again", async () => {
		const dir = tmpDir();
		const logPath = path.join(dir, "log.jsonl");
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: { ACP_FAKE_SCENARIO: "ok", ACP_FAKE_LOG: logPath },
			log: () => {},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});
		await driver.prewarm(dir);
		await driver.prewarm(dir);
		assert.equal(driver.snapshot().stats.spawns, 1);
	}, 15_000);

	test("failed prewarm does not block a subsequent turn", async () => {
		const dir = tmpDir();
		const logPath = path.join(dir, "log.jsonl");
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: { ACP_FAKE_SCENARIO: "session-list-fails", ACP_FAKE_LOG: logPath },
			log: () => {},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});
		await assert.rejects(() => driver.prewarm(dir));
		const handle = await driver.run({
			prompt: "hi",
			model: "gemini-3.8-flash",
			cwd: dir,
			mode: "default",
			skipPermissions: true,
			signal: new AbortController().signal,
		});
		assert.equal((await handle.outcome).status, "OK");
	}, 15_000);

	test("close during prewarm initialize settles cleanly without blocking later turns", async () => {
		const dir = tmpDir();
		const logPath = path.join(dir, "log.jsonl");
		const hangOnceFile = path.join(dir, "init-hang-once");
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: { ACP_FAKE_SCENARIO: "ok", ACP_FAKE_LOG: logPath, ACP_FAKE_INIT_HANG_ONCE_FILE: hangOnceFile },
			log: () => {},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});
		const prewarmPromise = driver.prewarm(dir);
		const deadline = Date.now() + 3000;
		while (!fs.existsSync(hangOnceFile) && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.ok(fs.existsSync(hangOnceFile), "fake server entered hanging initialize");
		await driver.close("recycle", "test abort init");
		await assert.rejects(() => prewarmPromise);
		const handle = await driver.run({
			prompt: "after abort",
			model: "gemini-3.8-flash",
			cwd: dir,
			mode: "default",
			skipPermissions: true,
			signal: new AbortController().signal,
		});
		assert.equal((await handle.outcome).status, "OK");
		assert.equal(driver.snapshot().stats.spawns, 2);
	}, 15_000);

	test("stagedHooksKey drift after a completed turn recycles and resumes via session/load", async () => {
		const dir = tmpDir();
		const logPath = path.join(dir, "log.jsonl");
		let key = "policy-v1";
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: { ACP_FAKE_SCENARIO: "ok", ACP_FAKE_LOG: logPath },
			isolateHome: true,
			geminiHome: path.join(dir, "gemini"),
			stagedHooksKey: () => key,
			log: () => {},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});
		const t1 = await driver.run({
			prompt: "first",
			model: "gemini-3.8-flash",
			cwd: dir,
			mode: "default",
			skipPermissions: true,
			signal: new AbortController().signal,
		});
		const o1 = await t1.outcome;
		assert.equal(o1.status, "OK");
		assert.ok(o1.conversationId);
		assert.equal(driver.snapshot().stats.spawns, 1);

		key = "policy-v2";
		const t2 = await driver.run({
			prompt: "second",
			conversationId: o1.conversationId,
			model: "gemini-3.8-flash",
			cwd: dir,
			mode: "default",
			skipPermissions: true,
			signal: new AbortController().signal,
		});
		const o2 = await t2.outcome;
		assert.equal(o2.status, "OK");
		assert.equal(driver.snapshot().stats.spawns, 2);
		const methods = sentRequests(logPath).map((r) => r.method);
		assert.ok(methods.includes("session/load"), `expected session/load after drift recycle, got ${methods.join(",")}`);
	}, 15_000);
});

describe("acp/driver preempt", () => {
	function makePreemptFixture(scenario: string, extraEnv: Record<string, string> = {}) {
		const dir = tmpDir();
		const logPath = path.join(dir, "log.jsonl");
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: { ACP_FAKE_SCENARIO: scenario, ACP_FAKE_LOG: logPath, ...extraEnv },
			log: () => {},
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});
		const runTurn = (prompt: string, conversationId?: string) =>
			driver.run({
				cwd: dir,
				model: "gemini-3.8-flash",
				effort: "low",
				mode: "accept-edits",
				skipPermissions: true,
				conversationId,
				prompt,
			});
		const waitForPrompts = async (count: number) => {
			for (let i = 0; i < 100; i++) {
				if (sentRequests(logPath).filter((r) => r.method === "session/prompt").length >= count) return;
				await new Promise((r) => setTimeout(r, 25));
			}
			throw new Error(`timed out waiting for ${count} session/prompt request(s)`);
		};
		return { driver, logPath, runTurn, waitForPrompts };
	}

	test("cancels an active turn in-place via session/cancel and reuses the live session on the next turn", async () => {
		const { driver, logPath, runTurn, waitForPrompts } = makePreemptFixture("cancel");

		const handle = await runTurn("count");
		await waitForPrompts(1);
		const pidBefore = driver.snapshot().pid;
		assert.ok(pidBefore, "server should be running before preempt");

		await driver.preempt("compaction", { cancelTimeoutMs: 2_500 });
		const outcome = await handle.outcome;
		assert.equal(outcome.aborted, true);
		assert.equal(driver.state, "ready");
		assert.equal(driver.snapshot().pid, pidBefore);
		assert.equal(driver.snapshot().acp?.kills, 0);
		assert.equal(driver.snapshot().acp?.reconnects, 0);
		assert.equal(driver.snapshot().acp?.sessionsLoaded, 0);

		const followUp = await runTurn("summarize", outcome.conversationId);
		await waitForPrompts(2);
		await driver.preempt("compaction", { cancelTimeoutMs: 2_500 });
		await followUp.outcome;

		const requests = sentRequests(logPath);
		const cancels = requests.filter((r) => r.method === "session/cancel");
		const loads = requests.filter((r) => r.method === "session/load");
		const created = requests.filter((r) => r.method === "session/new");
		assert.equal(cancels.length, 2, "driver should have sent session/cancel for both preempts");
		assert.equal(loads.length, 0, "follow-up should reuse the live held session without session/load");
		assert.equal(created.length, 1, "follow-up must reuse the existing session rather than calling session/new again");
		assert.equal(driver.snapshot().stats.spawns, 1);
		assert.equal(driver.snapshot().acp?.kills, 0);
	}, 15_000);

	test("falls back to recycle when session/cancel times out without settling", async () => {
		const { driver, logPath, runTurn, waitForPrompts } = makePreemptFixture("slow", {
			ACP_FAKE_CANCEL_UNSUPPORTED: "1",
		});

		const handle = await runTurn("hang forever");
		await waitForPrompts(1);

		await driver.preempt("compaction", { cancelTimeoutMs: 150 });
		const outcome = await handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /recycled mid-turn \(compaction\)/);
		assert.equal(driver.state, "dead");
		const cancels = sentRequests(logPath).filter((r) => r.method === "session/cancel");
		assert.equal(cancels.length, 1, "driver should attempt session/cancel before recycling");
	}, 15_000);

	test("no-ops without killing an idle connection when no turn is active", async () => {
		const run = await tracked("happy", { prompt: "hi" });
		await run.handle.outcome;
		const pidBefore = run.driver.snapshot().pid;
		assert.equal(run.driver.state, "ready");

		await run.driver.preempt("compaction");
		assert.equal(run.driver.state, "ready");
		assert.equal(run.driver.snapshot().pid, pidBefore);
		assert.equal(run.driver.snapshot().acp?.kills, 0);
	}, 15_000);

	test("falls back to recycle when prompt rejects after session/cancel", async () => {
		const { driver, logPath, runTurn, waitForPrompts } = makePreemptFixture("cancel-error");

		const handle = await runTurn("fail on cancel");
		await waitForPrompts(1);

		await driver.preempt("compaction", { cancelTimeoutMs: 2_500 });
		await handle.outcome;
		assert.equal(driver.state, "dead", "errored cancel must recycle the connection");
		const cancels = sentRequests(logPath).filter((r) => r.method === "session/cancel");
		assert.equal(cancels.length, 1);
	}, 15_000);

	function makeHangingInitFixture(extraEnv: Record<string, string> = {}) {
		const dir = tmpDir();
		const logPath = path.join(dir, "acp.log");
		const hangMarker = path.join(dir, "init-hung-once");
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			isolateHome: true,
			extraEnv: {
				ACP_FAKE_SCENARIO: "happy",
				ACP_FAKE_LOG: logPath,
				ACP_FAKE_LOG_ARGV: "1",
				ACP_FAKE_INIT_HANG_ONCE_FILE: hangMarker,
				...extraEnv,
			},
			log: () => {},
		});
		const runTurn = (prompt: string, signal?: AbortSignal) =>
			driver.run({
				cwd: dir,
				model: "gemini-3.8-flash",
				effort: "low",
				mode: "accept-edits",
				skipPermissions: true,
				prompt,
				signal,
				timeoutMin: 5,
				inactivityMin: 5,
			});
		const waitForHang = async () => {
			const deadline = Date.now() + 5_000;
			while (!fs.existsSync(hangMarker) && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 20));
			}
			assert.equal(fs.existsSync(hangMarker), true, "initial connection must reach initialize");
		};
		const readGeminiDirs = () =>
			fs
				.readFileSync(logPath, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l) as { _argv?: string[] })
				.filter((e) => Array.isArray(e._argv))
				.map((e) => {
					const idx = e._argv!.indexOf("--gemini-dir");
					return idx >= 0 ? e._argv![idx + 1] : undefined;
				})
				.filter((d): d is string => Boolean(d));
		const cleanup = async () => {
			await driver.close("shutdown").catch(() => {});
			driver.releaseHome();
			fs.rmSync(dir, { recursive: true, force: true });
		};
		return { driver, runTurn, waitForHang, readGeminiDirs, cleanup };
	}

	test("pre-prompt preempt during initialize does not clobber queued replacement connection or shared stagedHome", async () => {
		const fixture = makeHangingInitFixture({ ACP_FAKE_SLOW_DEATH_MS: "250" });
		try {
			const stuckHandle = await fixture.runTurn("turn-1-stuck-in-init");
			const queuedTurnPromise = fixture.runTurn("turn-2-queued");

			await fixture.waitForHang();

			// Preempt Turn 1 pre-prompt: falls back to close("recycle"), unblocking Turn 2.
			await fixture.driver.preempt("compaction");
			const stuckOutcome = await stuckHandle.outcome;
			assert.equal(stuckOutcome.status, "ERROR");

			const replacementHandle = await queuedTurnPromise;
			const replacementOutcome = await replacementHandle.outcome;
			assert.equal(replacementOutcome.status, "OK");

			// Wait past connA's slow SIGTERM exit so any stale exit/catch handlers have run.
			await new Promise((r) => setTimeout(r, 400));

			assert.equal(fixture.driver.state, "ready", "stale connA startup rejection must not clobber connB state");
			const replacementPid = fixture.driver.snapshot().pid;
			assert.ok(replacementPid !== undefined, "replacement connB pid must remain tracked");

			const geminiDirs = fixture.readGeminiDirs();
			assert.equal(geminiDirs.length, 2);
			assert.equal(geminiDirs[0], geminiDirs[1]);
			assert.equal(fs.existsSync(geminiDirs[1]!), true, "shared stagedHome must survive connA exit");

			// Turn 3 must reuse live connB without cold-respawning.
			const reuseHandle = await fixture.runTurn("turn-3-reuses-connB");
			const reuseOutcome = await reuseHandle.outcome;
			assert.equal(reuseOutcome.status, "OK");
			assert.equal(fixture.driver.snapshot().pid, replacementPid);
			assert.equal(fixture.driver.snapshot().stats.spawns, 2);
		} finally {
			await fixture.cleanup();
		}
	}, 15_000);

	test("signal abort during initialize does not delete queued replacement stagedHome on delayed exit", async () => {
		const fixture = makeHangingInitFixture({ ACP_FAKE_SLOW_DEATH_MS: "250" });
		const abortCtl = new AbortController();
		try {
			const abortedHandle = await fixture.runTurn("turn-1-aborted-in-init", abortCtl.signal);
			const queuedTurnPromise = fixture.runTurn("turn-2-queued");

			await fixture.waitForHang();
			abortCtl.abort();

			const abortedOutcome = await abortedHandle.outcome;
			assert.equal(abortedOutcome.aborted, true);

			const replacementHandle = await queuedTurnPromise;
			const replacementOutcome = await replacementHandle.outcome;
			assert.equal(replacementOutcome.status, "OK");

			await new Promise((r) => setTimeout(r, 400));

			assert.equal(fixture.driver.state, "ready");
			assert.ok(fixture.driver.snapshot().pid !== undefined);
			const geminiDirs = fixture.readGeminiDirs();
			assert.equal(geminiDirs.length, 2);
			assert.equal(geminiDirs[0], geminiDirs[1]);
			assert.equal(fs.existsSync(geminiDirs[1]!), true, "aborted connA delayed exit must not delete connB stagedHome");
		} finally {
			await fixture.cleanup();
		}
	}, 15_000);

	test("shutdown during initialize with a queued replacement preserves the replacement stagedHome", async () => {
		const fixture = makeHangingInitFixture({ ACP_FAKE_SLOW_DEATH_MS: "250" });
		try {
			const shutdownHandle = await fixture.runTurn("turn-1-shutdown-in-init");
			const queuedTurnPromise = fixture.runTurn("turn-2-queued");

			await fixture.waitForHang();
			await fixture.driver.close("shutdown");
			const shutdownOutcome = await shutdownHandle.outcome;
			assert.equal(shutdownOutcome.status, "ERROR");

			const replacementHandle = await queuedTurnPromise;
			const replacementOutcome = await replacementHandle.outcome;
			assert.equal(replacementOutcome.status, "OK");

			await new Promise((r) => setTimeout(r, 400));

			assert.equal(fixture.driver.state, "ready");
			assert.ok(fixture.driver.snapshot().pid !== undefined);
			const geminiDirs = fixture.readGeminiDirs();
			assert.equal(geminiDirs.length, 2);
			assert.equal(geminiDirs[0], geminiDirs[1]);
			assert.equal(fs.existsSync(geminiDirs[1]!), true, "shutdown connA delayed exit must not delete queued connB stagedHome");
		} finally {
			await fixture.cleanup();
		}
	}, 15_000);

	test("shutdown during initialize still cleans up the stagedHome on exit when no replacement is queued", async () => {
		const fixture = makeHangingInitFixture();
		try {
			const shutdownHandle = await fixture.runTurn("shutdown-during-init");
			await fixture.waitForHang();

			const [stagedDir] = fixture.readGeminiDirs();
			assert.ok(stagedDir && fs.existsSync(stagedDir), "stagedHome must exist during initialize");

			await fixture.driver.close("shutdown");
			await shutdownHandle.outcome;

			const cleanDeadline = Date.now() + 3_000;
			while (fs.existsSync(stagedDir) && Date.now() < cleanDeadline) {
				await new Promise((r) => setTimeout(r, 25));
			}
			assert.equal(fs.existsSync(stagedDir), false, "shutdown during initialize must clean up stagedHome");
		} finally {
			await fixture.cleanup();
		}
	}, 15_000);
});
