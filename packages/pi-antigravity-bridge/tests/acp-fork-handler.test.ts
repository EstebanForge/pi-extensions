// Factory-level handler tests for tip `/clone` ACP `session/fork`:
// drives the real extension factory's session_before_fork -> session_shutdown
// -> session_start(reason: "fork") handoff with a fake ACP shim as AGY_BIN.

import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import factory from "../extensions/index.ts";
import { __resetRealmForTests, bridgeRealm, type BridgeStreamSimple } from "../src/runtime.ts";
import { sessionKey } from "../src/provider.ts";

type Handler = (event: unknown, ctx: unknown) => void | Promise<void>;

const FAKE_SERVER = fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url));
const ENV_KEYS = ["PI_CODING_AGENT_DIR", "HOME", "AGY_BIN", "AGY_ENGINE", "AGY_BRIDGE_TOOLS", "ACP_FAKE_SCENARIO", "ACP_FAKE_LOG"] as const;

const probeModel: Model<Api> = {
	id: "gemini-3.8-flash",
	name: "Gemini Flash",
	api: "agy-bridge" as Api,
	provider: "antigravity",
	baseUrl: "agy-bridge://antigravity",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

function nooped<T extends object>(base: T): T {
	return new Proxy(base, {
		get(target, prop, receiver) {
			if (prop in target) return Reflect.get(target, prop, receiver);
			return () => {};
		},
	}) as T;
}

interface FakeSessionCtx {
	sessionId: string;
	sessionFile: string;
	leafId: string;
	branchLen: number;
	entriesLen?: number;
}

function makeCtx(workspace: string, s: FakeSessionCtx) {
	return nooped({
		hasUI: false,
		mode: "print",
		cwd: workspace,
		isProjectTrusted: () => false,
		sessionManager: {
			getSessionId: () => s.sessionId,
			getSessionFile: () => s.sessionFile,
			getLeafId: () => s.leafId,
			getBranch: () => Array.from({ length: s.branchLen }, (_, i) => ({ id: `b-${i}` })),
			getEntries: () => Array.from({ length: s.entriesLen ?? s.branchLen }, (_, i) => ({ id: `e-${i}` })),
		},
	});
}

async function setupHarness() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fork-handler-"));
	const agentDir = path.join(dir, "agent");
	const home = path.join(dir, "home");
	const workspace = path.join(dir, "workspace");
	const logPath = path.join(dir, "fake-acp.jsonl");
	fs.mkdirSync(path.join(agentDir, "antigravity-bridge"), { recursive: true });
	fs.mkdirSync(home);
	fs.mkdirSync(workspace);
	fs.writeFileSync(
		path.join(agentDir, "antigravity-bridge", "config.json"),
		JSON.stringify({ engine: "acp", bridgeTools: "none", approvals: { gateMode: "off" } }),
	);
	const shim = path.join(dir, "agy-shim");
	fs.writeFileSync(
		shim,
		`#!/bin/sh\nif [ "$1" = "acp" ]; then\n  exec "${process.execPath}" "${FAKE_SERVER}"\nfi\nexit 1\n`,
		{ mode: 0o755 },
	);

	const prevEnv = ENV_KEYS.map((k) => [k, process.env[k]] as const);
	const prevCwd = process.cwd();
	for (const k of ENV_KEYS) delete process.env[k];
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HOME = home;
	process.env.AGY_BIN = shim;
	process.env.AGY_ENGINE = "acp";
	process.env.AGY_BRIDGE_TOOLS = "none";
	process.env.ACP_FAKE_SCENARIO = "happy";
	process.env.ACP_FAKE_LOG = logPath;
	process.chdir(workspace);

	const restore = () => {
		process.chdir(prevCwd);
		for (const [k, v] of prevEnv) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	};

	const mount = async () => {
		const handlers: Record<string, Handler[]> = {};
		const commands = new Map<string, (args: string, ctx: unknown) => Promise<void> | void>();
		let streamSimple: BridgeStreamSimple | undefined;
		const pi = nooped({
			registerProvider: (_name: string, def: { streamSimple?: BridgeStreamSimple }) => {
				streamSimple = def.streamSimple;
			},
			registerCommand: (name: string, opts: { handler: (args: string, ctx: unknown) => Promise<void> | void }) => {
				commands.set(name, opts.handler);
			},
			getSettings: () => ({}),
			getAllTools: () => [],
			getActiveTools: () => [],
			on: (name: string, handler: Handler) => {
				(handlers[name] ??= []).push(handler);
			},
		}) as unknown as ExtensionAPI;
		await factory(pi);
		return {
			handlers,
			commands,
			streamSimple: streamSimple!,
			emit: async (name: string, event: unknown, ctx: unknown) => {
				for (const h of handlers[name] ?? []) await h(event, ctx);
			},
		};
	};

	const runTurn = async (streamSimple: BridgeStreamSimple, sessionId: string) => {
		const stream = streamSimple(
			probeModel,
			normalizeContext({
				systemPrompt: "test",
				messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() }],
			}),
			{ sessionId },
		);
		let text = "";
		for await (const ev of stream) {
			if (ev.type === "text_delta") text += ev.delta;
		}
		return text;
	};

	const cleanup = async () => {
		await __resetRealmForTests();
		restore();
		fs.rmSync(dir, { recursive: true, force: true });
	};

	return { dir, workspace, logPath, mount, runTurn, cleanup };
}

let activeCleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
	if (activeCleanup) {
		await activeCleanup();
		activeCleanup = undefined;
	} else {
		await __resetRealmForTests();
	}
});

describe("tip /clone handler handoff", () => {
	test("binds cloned session across session_before_fork -> session_shutdown -> session_start using branch length", async () => {
		const h = await setupHarness();
		activeCleanup = h.cleanup;
		const parentFile = path.join(h.dir, "parent.jsonl");
		const cloneFile = path.join(h.dir, "clone.jsonl");
		const parentCtx = makeCtx(h.workspace, {
			sessionId: "parent-sid",
			sessionFile: parentFile,
			leafId: "leaf-tip",
			branchLen: 3,
			entriesLen: 7, // side branches from prior /tree jumps
		});
		const cloneCtx = makeCtx(h.workspace, {
			sessionId: "clone-sid",
			sessionFile: cloneFile,
			leafId: "leaf-tip",
			branchLen: 3,
			entriesLen: 3,
		});

		const inst1 = await h.mount();
		await inst1.emit("session_start", { reason: "startup" }, parentCtx);
		await h.runTurn(inst1.streamSimple, "parent-sid");

		await inst1.emit("session_before_fork", { position: "at", entryId: "leaf-tip" }, parentCtx);
		await inst1.emit("session_shutdown", { reason: "fork" }, parentCtx);

		const inst2 = await h.mount();
		await inst2.emit("session_start", { reason: "fork", previousSessionFile: parentFile }, cloneCtx);

		const cloneKey = sessionKey({ sessionId: "clone-sid" }, h.workspace, "acp", false);
		expect(bridgeRealm().store.get(cloneKey)?.conversationId).toBe("forked-fake-session-0001");
		await inst2.emit("session_shutdown", { reason: "quit" }, cloneCtx);
	});

	test("position before is a no-op and clears any stale stash for that file", async () => {
		const h = await setupHarness();
		activeCleanup = h.cleanup;
		const parentFile = path.join(h.dir, "parent.jsonl");
		const cloneFile = path.join(h.dir, "clone.jsonl");
		const parentCtx = makeCtx(h.workspace, {
			sessionId: "parent-sid",
			sessionFile: parentFile,
			leafId: "leaf-tip",
			branchLen: 3,
		});
		const cloneCtx = makeCtx(h.workspace, {
			sessionId: "clone-sid",
			sessionFile: cloneFile,
			leafId: "leaf-tip",
			branchLen: 3,
		});

		const inst1 = await h.mount();
		await inst1.emit("session_start", { reason: "startup" }, parentCtx);
		await h.runTurn(inst1.streamSimple, "parent-sid");
		bridgeRealm().stashFork(parentFile, 3, { conversationId: "stale-fork", lastStepIdx: -1 });

		await inst1.emit("session_before_fork", { position: "before", entryId: "leaf-tip" }, parentCtx);
		await inst1.emit("session_shutdown", { reason: "fork" }, parentCtx);

		const inst2 = await h.mount();
		await inst2.emit("session_start", { reason: "fork", previousSessionFile: parentFile }, cloneCtx);

		const cloneKey = sessionKey({ sessionId: "clone-sid" }, h.workspace, "acp", false);
		expect(bridgeRealm().store.get(cloneKey)).toBeNull();
		await inst2.emit("session_shutdown", { reason: "quit" }, cloneCtx);
	});

	test("non-fork session_start clears only that session file's stash", async () => {
		const h = await setupHarness();
		activeCleanup = h.cleanup;
		const parentFile = path.join(h.dir, "parent.jsonl");
		const otherFile = path.join(h.dir, "other.jsonl");
		const parentCtx = makeCtx(h.workspace, {
			sessionId: "parent-sid",
			sessionFile: parentFile,
			leafId: "leaf-tip",
			branchLen: 3,
		});

		bridgeRealm().stashFork(parentFile, 3, { conversationId: "cancelled-fork", lastStepIdx: -1 });
		bridgeRealm().stashFork(otherFile, 4, { conversationId: "other-fork", lastStepIdx: -1 });

		const inst = await h.mount();
		await inst.emit("session_start", { reason: "new" }, parentCtx);

		expect(bridgeRealm().consumeFork(parentFile, 3)).toEqual({});
		expect(bridgeRealm().consumeFork(otherFile, 4).record?.conversationId).toBe("other-fork");
		await inst.emit("session_shutdown", { reason: "quit" }, parentCtx);
	});

	test("branch entry count mismatch does not bind and drops the stash", async () => {
		const h = await setupHarness();
		activeCleanup = h.cleanup;
		const parentFile = path.join(h.dir, "parent.jsonl");
		const cloneFile = path.join(h.dir, "clone.jsonl");
		const parentCtx = makeCtx(h.workspace, {
			sessionId: "parent-sid",
			sessionFile: parentFile,
			leafId: "leaf-tip",
			branchLen: 3,
		});
		const cloneCtx = makeCtx(h.workspace, {
			sessionId: "clone-sid",
			sessionFile: cloneFile,
			leafId: "leaf-tip",
			branchLen: 4,
		});

		const inst1 = await h.mount();
		await inst1.emit("session_start", { reason: "startup" }, parentCtx);
		await h.runTurn(inst1.streamSimple, "parent-sid");

		await inst1.emit("session_before_fork", { position: "at", entryId: "leaf-tip" }, parentCtx);
		await inst1.emit("session_shutdown", { reason: "fork" }, parentCtx);

		const inst2 = await h.mount();
		await inst2.emit("session_start", { reason: "fork", previousSessionFile: parentFile }, cloneCtx);

		const cloneKey = sessionKey({ sessionId: "clone-sid" }, h.workspace, "acp", false);
		expect(bridgeRealm().store.get(cloneKey)).toBeNull();
		expect(bridgeRealm().consumeFork(parentFile, 3)).toEqual({});
		await inst2.emit("session_shutdown", { reason: "quit" }, cloneCtx);
	});
});

describe("/agy sessions import handler", () => {
	test("imports a replayed session, binds the fork id, and writes messages", async () => {
		const h = await setupHarness();
		activeCleanup = h.cleanup;
		process.env.ACP_FAKE_SCENARIO = "load-replay-rich";
		const ctx = makeCtx(h.workspace, { sessionId: "cur-sid", sessionFile: path.join(h.dir, "cur.jsonl"), leafId: "leaf", branchLen: 0 });
		const inst = await h.mount();
		await inst.emit("session_start", { reason: "startup" }, ctx);
		const notes: string[] = [];
		const appended: unknown[] = [];
		const info: string[] = [];
		let replacedSessionId: string | undefined;
		const cmdCtx = {
			cwd: h.workspace,
			model: undefined,
			ui: {
				hasUI: true,
				select: async (_title: string, options: string[]) => options[0],
				input: async () => undefined,
				notify: (message: string) => notes.push(message),
			},
			newSession: async (opts: {
				setup?: (sm: { appendMessage: (m: unknown) => void; appendSessionInfo: (t: string) => void }) => Promise<void>;
				withSession?: (replacedCtx: unknown) => Promise<void>;
			}) => {
				const sm = {
					appendMessage: (m: unknown) => appended.push(m),
					appendSessionInfo: (t: string) => info.push(t),
				};
				await opts.setup?.(sm);
				replacedSessionId = "new-sid";
				await opts.withSession?.({
					cwd: h.workspace,
					sessionManager: { getSessionId: () => replacedSessionId },
					ui: { notify: (message: string) => notes.push(message) },
				});
				return { cancelled: false };
			},
		};
		await inst.commands.get("agy")!("sessions", cmdCtx);
		expect(appended.length).toBe(4);
		expect(info).toEqual(["Saved Session"]);
		expect(notes.some((n) => n.includes("forked copy"))).toBe(true);
		const key = sessionKey({ sessionId: "new-sid" }, h.workspace, "acp", false);
		expect(bridgeRealm().store.get(key)?.conversationId).toBe("forked-saved-session-0001");
		const requests = fs.readFileSync(h.logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
		expect(requests.some((r) => r.method === "session/fork")).toBe(true);
		await inst.emit("session_shutdown", { reason: "quit" }, ctx);
	});
});

describe("/agy elicitation guards", () => {
	test("config off cancels an unsolicited elicitation request", async () => {
		const h = await setupHarness();
		activeCleanup = h.cleanup;
		process.env.ACP_FAKE_SCENARIO = "elicitation";
		const ctx = makeCtx(h.workspace, { sessionId: "cur-sid", sessionFile: path.join(h.dir, "cur.jsonl"), leafId: "leaf", branchLen: 0 });
		const inst = await h.mount();
		await inst.emit("session_start", { reason: "startup" }, ctx);
		const text = await h.runTurn(inst.streamSimple, "cur-sid");
		expect(text).toContain("ELICIT-cancel");
		await inst.emit("session_shutdown", { reason: "quit" }, ctx);
	});

	test("config on without a Pi UI still cancels fail-closed", async () => {
		const h = await setupHarness();
		activeCleanup = h.cleanup;
		const cfgPath = path.join(h.dir, "agent", "antigravity-bridge", "config.json");
		const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
		cfg.acp = { ...(cfg.acp ?? {}), elicitation: true };
		fs.writeFileSync(cfgPath, JSON.stringify(cfg));
		process.env.ACP_FAKE_SCENARIO = "elicitation";
		const ctx = makeCtx(h.workspace, { sessionId: "cur-sid", sessionFile: path.join(h.dir, "cur.jsonl"), leafId: "leaf", branchLen: 0 });
		const inst = await h.mount();
		await inst.emit("session_start", { reason: "startup" }, ctx);
		const text = await h.runTurn(inst.streamSimple, "cur-sid");
		expect(text).toContain("ELICIT-cancel");
		await inst.emit("session_shutdown", { reason: "quit" }, ctx);
	});
});
