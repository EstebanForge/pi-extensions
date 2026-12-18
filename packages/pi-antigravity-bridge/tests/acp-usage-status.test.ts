// ACP footer usage & cache percentage tracking:
// `agy acp` delivers exact PromptResponse.usage (including cachedReadTokens ->
// cacheRead) only when a turn finishes (message_end), whereas mid-turn
// streaming (message_update) only sees synthetic estimates with cacheRead: 0.
// Runs the real factory's ACP event handlers against an isolated temp agent dir
// (pre-seeded model cache, isolated HOME/AGY_BIN so `agy` is never spawned).

import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import factory from "../extensions/index.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Handler = (event: unknown, ctx: unknown) => void | Promise<void>;
type UsageCounts = Pick<Usage, "input" | "output" | "cacheRead">;

function nooped<T extends object>(base: T): T {
	return new Proxy(base, {
		get(target, prop, receiver) {
			if (prop in target) return Reflect.get(target, prop, receiver);
			return () => {};
		},
	}) as T;
}

function tempAgentDir(config: Record<string, unknown>): { rootDir: string; agentDir: string } {
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-usage-status-"));
	const agentDir = path.join(rootDir, "agent");
	const bridgeDir = path.join(agentDir, "antigravity-bridge");
	fs.mkdirSync(bridgeDir, { recursive: true });
	fs.writeFileSync(path.join(bridgeDir, "config.json"), JSON.stringify(config));
	// Pre-seed a fresh models cache so loadModelCatalogRaw never spawns `agy models`.
	fs.writeFileSync(
		path.join(bridgeDir, "models-cache.json"),
		JSON.stringify({ raw: "", savedAt: Date.now() }),
	);
	return { rootDir, agentDir };
}

interface TurnUsageLogEntry {
	calls: number;
	input: number;
	output: number;
	cacheRead: number;
	cachePct: number;
}

interface Harness {
	emit(name: string, event?: unknown): Promise<void>;
	statuses: Array<string | undefined>;
	readTurnUsageLogs(): Promise<TurnUsageLogEntry[]>;
	cleanup(): Promise<void>;
}

async function createHarness(
	config: Record<string, unknown> = { engine: "acp" },
	opts: { hasUI?: boolean } = {},
): Promise<Harness> {
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevHome = process.env.HOME;
	const prevAgyBin = process.env.AGY_BIN;
	const prevDebug = process.env.AGY_DEBUG;
	const { rootDir, agentDir } = tempAgentDir(config);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HOME = rootDir;
	process.env.AGY_BIN = path.join(rootDir, "nonexistent-agy");
	process.env.AGY_DEBUG = "1";

	const statuses: Array<string | undefined> = [];
	const handlers: Record<string, Handler[]> = {};
	const pi = nooped({
		registerTool: () => {},
		on: (name: string, handler: Handler) => {
			(handlers[name] ??= []).push(handler);
		},
	}) as unknown as ExtensionAPI;

	await factory(pi);

	const ctx = nooped({
		hasUI: opts.hasUI ?? true,
		mode: opts.hasUI === false ? "print" : "tui",
		ui: nooped({
			theme: { fg: (_color: string, text: string) => text },
			setStatus: (key: string, value: string | undefined) => {
				if (key === "agy-usage") statuses.push(value);
			},
		}),
		sessionManager: { getEntries: () => [] },
	});

	const emit = async (name: string, event: unknown = {}) => {
		for (const h of handlers[name] ?? []) await h(event, ctx);
	};

	const logsDir = path.join(rootDir, "extensions-data", "estebanforge", "pi-antigravity-bridge", "logs");

	const readTurnUsageLogs = async (): Promise<TurnUsageLogEntry[]> => {
		// fileLog writes fire-and-forget via fs.promises.appendFile; give pending writes a tick.
		await new Promise((r) => setTimeout(r, 30));
		if (!fs.existsSync(logsDir)) return [];
		const entries: TurnUsageLogEntry[] = [];
		for (const file of fs.readdirSync(logsDir)) {
			if (!file.endsWith(".ndjson")) continue;
			const lines = fs.readFileSync(path.join(logsDir, file), "utf8").split("\n").filter(Boolean);
			for (const line of lines) {
				const rec = JSON.parse(line) as { event?: string; data?: TurnUsageLogEntry };
				if (rec.event === "turn-usage" && rec.data) entries.push(rec.data);
			}
		}
		return entries;
	};

	return {
		emit,
		statuses,
		readTurnUsageLogs,
		async cleanup() {
			await emit("session_shutdown");
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			if (prevHome === undefined) delete process.env.HOME;
			else process.env.HOME = prevHome;
			if (prevAgyBin === undefined) delete process.env.AGY_BIN;
			else process.env.AGY_BIN = prevAgyBin;
			if (prevDebug === undefined) delete process.env.AGY_DEBUG;
			else process.env.AGY_DEBUG = prevDebug;
			fs.rmSync(rootDir, { recursive: true, force: true });
		},
	};
}

function assistantMsg(
	timestamp: number,
	usage: UsageCounts,
	opts: { provider?: string; stopReason?: string } = {},
) {
	return {
		message: {
			role: "assistant",
			provider: opts.provider ?? "antigravity",
			stopReason: opts.stopReason ?? "stop",
			timestamp,
			usage,
		},
	};
}

test("shows cache placeholder before any exact cacheRead arrives, records turn-usage, and persists across turns", async () => {
	const h = await createHarness();
	try {
		await h.emit("agent_start");
		// Turn 1 streaming: two synthetic toolUse steps before PromptResponse.usage arrives.
		await h.emit("message_update", assistantMsg(1001, { input: 4233, output: 50, cacheRead: 0 }, { stopReason: "toolUse" }));
		await h.emit("message_end", assistantMsg(1001, { input: 4233, output: 50, cacheRead: 0 }, { stopReason: "toolUse" }));
		await h.emit("message_update", assistantMsg(1002, { input: 4233, output: 100, cacheRead: 0 }, { stopReason: "toolUse" }));
		await h.emit("message_end", assistantMsg(1002, { input: 4233, output: 100, cacheRead: 0 }, { stopReason: "toolUse" }));

		// Before any exact cacheRead, footer must not falsely claim cache 0%.
		const turn1Streaming = h.statuses.filter((s): s is string => typeof s === "string");
		assert.ok(turn1Streaming.length > 0);
		assert.ok(turn1Streaming.every((s) => s.includes("cache —")), `expected 'cache —', got: ${turn1Streaming.join(" | ")}`);

		// Turn 1 finishes: exact PromptResponse.usage arrives on message_end.
		// Exact cachePct = 62607 / (6647 + 62607) = 90.4% -> 90% (not diluted by the 2x 4233 synthetic estimates).
		await h.emit("message_end", assistantMsg(1003, { input: 6647, output: 14459, cacheRead: 62607 }, { stopReason: "stop" }));
		await h.emit("agent_end");
		assert.equal(h.statuses[h.statuses.length - 1], undefined, "agent_end should clear status");

		// Turn 2 streams with 0s (exactUsageSeen disables synthetic estimates): footer must retain Turn 1's 90% cache.
		h.statuses.length = 0;
		await h.emit("agent_start");
		await h.emit("message_update", assistantMsg(2001, { input: 0, output: 0, cacheRead: 0 }, { stopReason: "toolUse" }));
		assert.equal(h.statuses.length, 1);
		assert.match(h.statuses[0] ?? "", /cache 90%/);

		// Turn 2 finishes with 330532 cacheRead -> cumulative (62607 + 330532) / (6647 + 14847 + 62607 + 330532) = 95%.
		await h.emit("message_end", assistantMsg(2002, { input: 14847, output: 2641, cacheRead: 330532 }, { stopReason: "stop" }));
		await h.emit("agent_end");

		h.statuses.length = 0;
		await h.emit("agent_start");
		await h.emit("message_update", assistantMsg(3001, { input: 0, output: 0, cacheRead: 0 }, { stopReason: "toolUse" }));
		assert.equal(h.statuses.length, 1);
		assert.match(h.statuses[0] ?? "", /cache 95%/);

		// Verify turn-usage logs captured accurate per-turn cachePct (90% for Turn 1, 96% for Turn 2).
		const logs = await h.readTurnUsageLogs();
		assert.equal(logs.length, 2);
		assert.deepEqual(logs[0], { calls: 1, input: 6647, output: 14459, cacheRead: 62607, cachePct: 90 });
		assert.deepEqual(logs[1], { calls: 1, input: 14847, output: 2641, cacheRead: 330532, cachePct: 96 });
	} finally {
		await h.cleanup();
	}
});

test("queued warm follow-up in the same agent run does not erase an earlier completed cold prompt", async () => {
	const h = await createHarness();
	try {
		await h.emit("agent_start");
		// Prompt 1 completes cold (stop, cacheRead: 0, input: 10000).
		await h.emit("message_update", assistantMsg(1001, { input: 10000, output: 100, cacheRead: 0 }, { stopReason: "stop" }));
		await h.emit("message_end", assistantMsg(1001, { input: 10000, output: 100, cacheRead: 0 }, { stopReason: "stop" }));
		// Prompt 2 (queued follow-up in same agent run) completes warm (stop, cacheRead: 10000, input: 0).
		await h.emit("message_end", assistantMsg(1002, { input: 0, output: 100, cacheRead: 10000 }, { stopReason: "stop" }));
		await h.emit("agent_end");

		// Combined cachePct across both completed prompts must be 10000 / (10000 + 10000) = 50%, not 100%.
		const logs = await h.readTurnUsageLogs();
		assert.equal(logs.length, 1);
		assert.deepEqual(logs[0], { calls: 2, input: 10000, output: 200, cacheRead: 10000, cachePct: 50 });
	} finally {
		await h.cleanup();
	}
});

test("resets session usage accumulator on session_compact, session_start, and session_shutdown", async () => {
	const h = await createHarness();
	try {
		await h.emit("agent_start");
		await h.emit("message_end", assistantMsg(1001, { input: 5000, output: 500, cacheRead: 95000 }));
		await h.emit("agent_end");

		// Compaction rotates the ACP conversation, so previous cache stats reset.
		await h.emit("session_compact");
		h.statuses.length = 0;
		await h.emit("agent_start");
		await h.emit("message_update", assistantMsg(2001, { input: 1000, output: 20, cacheRead: 0 }));
		assert.match(h.statuses[0] ?? "", /cache —/);

		// Populate again, then verify session_start resets.
		await h.emit("message_end", assistantMsg(2002, { input: 1000, output: 100, cacheRead: 9000 }));
		await h.emit("agent_end");
		await h.emit("session_start", { reason: "new" });
		h.statuses.length = 0;
		await h.emit("agent_start");
		await h.emit("message_update", assistantMsg(3001, { input: 1000, output: 20, cacheRead: 0 }));
		assert.match(h.statuses[0] ?? "", /cache —/);

		// Populate again, then verify session_shutdown resets (and doesn't double-log after agent_end).
		await h.emit("message_end", assistantMsg(3002, { input: 1000, output: 100, cacheRead: 9000 }));
		await h.emit("agent_end");
		await h.emit("session_shutdown");
		h.statuses.length = 0;
		await h.emit("agent_start");
		await h.emit("message_update", assistantMsg(4001, { input: 1000, output: 20, cacheRead: 0 }));
		assert.match(h.statuses[0] ?? "", /cache —/);

		const logs = await h.readTurnUsageLogs();
		assert.equal(logs.length, 3, "session_shutdown after agent_end must not double-log turn-usage");
	} finally {
		await h.cleanup();
	}
});

test("ignores non-antigravity messages when usageEstimate is enabled", async () => {
	const h = await createHarness({ engine: "acp" });
	try {
		await h.emit("agent_start");
		await h.emit("message_update", assistantMsg(1001, { input: 1000, output: 50, cacheRead: 5000 }, { provider: "openai" }));
		await h.emit("message_end", assistantMsg(1001, { input: 1000, output: 50, cacheRead: 5000 }, { provider: "openai" }));
		await h.emit("agent_end");
		assert.equal(h.statuses.filter(Boolean).length, 0);
		assert.equal((await h.readTurnUsageLogs()).length, 0);
	} finally {
		await h.cleanup();
	}
});

test("suppresses collection and turn-usage logging when usageEstimate=off or headless", async () => {
	const off = await createHarness({ engine: "acp", acp: { usageEstimate: "off" } });
	try {
		await off.emit("agent_start");
		await off.emit("message_update", assistantMsg(1001, { input: 1000, output: 50, cacheRead: 5000 }));
		await off.emit("message_end", assistantMsg(1001, { input: 1000, output: 50, cacheRead: 5000 }));
		await off.emit("agent_end");
		assert.equal(off.statuses.filter(Boolean).length, 0);
		assert.equal((await off.readTurnUsageLogs()).length, 0);
	} finally {
		await off.cleanup();
	}

	const headless = await createHarness({ engine: "acp" }, { hasUI: false });
	try {
		await headless.emit("agent_start");
		await headless.emit("message_update", assistantMsg(2001, { input: 1000, output: 50, cacheRead: 5000 }));
		await headless.emit("message_end", assistantMsg(2001, { input: 1000, output: 50, cacheRead: 5000 }));
		await headless.emit("agent_end");
		assert.equal(headless.statuses.length, 0);
		assert.equal((await headless.readTurnUsageLogs()).length, 0);
	} finally {
		await headless.cleanup();
	}
});
