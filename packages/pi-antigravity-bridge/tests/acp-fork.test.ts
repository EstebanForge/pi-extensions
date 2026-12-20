// Tests for tip `/clone` native ACP `session/fork`:
// pure fork-record guards, realm pending-fork stash, and AcpDriver.fork()
// against tests/helpers/fake-acp-server.mjs.

import { afterEach, describe, expect, test, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AcpDriver } from "../src/acp/driver.js";
import { __resetRealmForTests, bridgeRealm } from "../src/runtime.js";
import { canForkSession, planForkRecord, type AgySession } from "../src/sessions.js";

const FAKE_SERVER = fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url));
const SESSION_ID = "fake-session-0001";

function tmpDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-fork-"));
}

function makeParent(overrides: Partial<AgySession> = {}): AgySession {
	return {
		conversationId: SESSION_ID,
		lastStepIdx: 3,
		lastMessageCount: 6,
		digestBoundary: "user:1234",
		systemPromptHash: "abc123",
		...overrides,
	};
}

function makeDriver(scenario: string, dir: string): { driver: AcpDriver; logPath: string } {
	const logPath = path.join(dir, "fake-log.jsonl");
	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [FAKE_SERVER],
		extraEnv: { ACP_FAKE_SCENARIO: scenario, ACP_FAKE_LOG: logPath },
		log: () => {},
	});
	return { driver, logPath };
}

async function runSimpleTurn(driver: AcpDriver, cwd: string, conversationId: string | null = null): Promise<void> {
	const handle = await driver.run({
		cwd,
		model: "gemini-3.8-flash",
		effort: "low",
		mode: "accept-edits",
		skipPermissions: true,
		conversationId,
		prompt: "hi",
		signal: new AbortController().signal,
	});
	while ((await handle.next()) !== null) {
		// drain
	}
	await handle.outcome;
}

function readLog(logPath: string): Array<Record<string, unknown>> {
	if (!fs.existsSync(logPath)) return [];
	return fs
		.readFileSync(logPath, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as Record<string, unknown>);
}

afterEach(async () => {
	vi.useRealTimers();
	await __resetRealmForTests();
});

describe("canForkSession / planForkRecord", () => {
	test("clones clean parent record with fresh conversationId", () => {
		const parent = makeParent();
		expect(canForkSession(parent)).toBe(true);
		const cloned = planForkRecord(parent, "forked-123");
		expect(cloned).toEqual({ ...parent, conversationId: "forked-123" });
		expect(cloned).not.toBe(parent);
	});

	test("refuses missing parent or empty forked conversationId", () => {
		expect(canForkSession(undefined)).toBe(false);
		expect(planForkRecord(undefined, "forked-123")).toBeNull();
		expect(planForkRecord(makeParent(), "")).toBeNull();
	});

	test("refuses parent with in-flight or invalid sync state", () => {
		const inFlight = makeParent({
			sync: {
				version: 1,
				epoch: 1,
				inFlight: {
					turnId: "tx-1",
					target: { entryCount: 1, hash: "h1" },
					submission: "dispatching",
				},
			},
		});
		expect(canForkSession(inFlight)).toBe(false);
		expect(planForkRecord(inFlight, "forked-123")).toBeNull();

		const invalid = makeParent({
			sync: { version: 1, epoch: 1, invalidReason: "corrupt" },
		});
		expect(canForkSession(invalid)).toBe(false);
		expect(planForkRecord(invalid, "forked-123")).toBeNull();
	});

	test("refuses when compaction handoff or round-trip is busy", () => {
		const parent = makeParent();
		expect(canForkSession(parent, { compactionPending: true })).toBe(false);
		expect(planForkRecord(parent, "forked-123", { compactionPending: true })).toBeNull();
		expect(canForkSession(parent, { roundTripBusy: true })).toBe(false);
		expect(planForkRecord(parent, "forked-123", { roundTripBusy: true })).toBeNull();
	});
});

describe("BridgeRealm pending fork stash", () => {
	test("consumes once when file and entryCount match", () => {
		const realm = bridgeRealm();
		const record = makeParent({ conversationId: "forked-1" });
		realm.stashFork("/tmp/a.jsonl", 10, record);
		expect(realm.consumeFork("/tmp/a.jsonl", 10)).toEqual({ record });
		expect(realm.consumeFork("/tmp/a.jsonl", 10)).toEqual({});
	});

	test("rejects mismatched entryCount and drops the stale entry", () => {
		const realm = bridgeRealm();
		realm.stashFork("/tmp/a.jsonl", 10, makeParent({ conversationId: "forked-1" }));
		expect(realm.consumeFork("/tmp/a.jsonl", 9)).toEqual({ miss: "entry-count-mismatch" });
		expect(realm.consumeFork("/tmp/a.jsonl", 10)).toEqual({});
	});

	test("expires stashed fork after TTL", () => {
		vi.useFakeTimers();
		const realm = bridgeRealm();
		realm.stashFork("/tmp/a.jsonl", 10, makeParent({ conversationId: "forked-1" }));
		vi.advanceTimersByTime(31_000);
		expect(realm.consumeFork("/tmp/a.jsonl", 10)).toEqual({ miss: "expired" });
	});

	test("clearForkFor removes only that session file; clearForks removes all", () => {
		const realm = bridgeRealm();
		realm.stashFork("/tmp/a.jsonl", 10, makeParent({ conversationId: "forked-a" }));
		realm.stashFork("/tmp/b.jsonl", 5, makeParent({ conversationId: "forked-b" }));
		realm.clearForkFor("/tmp/a.jsonl");
		expect(realm.consumeFork("/tmp/a.jsonl", 10)).toEqual({});
		expect(realm.consumeFork("/tmp/b.jsonl", 5).record?.conversationId).toBe("forked-b");

		realm.stashFork("/tmp/c.jsonl", 2, makeParent({ conversationId: "forked-c" }));
		realm.clearForks();
		expect(realm.consumeFork("/tmp/c.jsonl", 2)).toEqual({});
	});
});

describe("AcpDriver.fork()", () => {
	test("returns undefined without spawning when driver has no live connection", async () => {
		const dir = tmpDir();
		const { driver, logPath } = makeDriver("happy", dir);
		try {
			expect(await driver.fork(SESSION_ID)).toBeUndefined();
			expect(readLog(logPath)).toEqual([]);
			expect(driver.snapshot().stats.spawns).toBe(0);
		} finally {
			await driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("forks a held session and returns undefined for an unheld session", async () => {
		const dir = tmpDir();
		const { driver, logPath } = makeDriver("happy", dir);
		try {
			await runSimpleTurn(driver, dir);
			expect(await driver.fork("unheld-session-id")).toBeUndefined();
			const forked = await driver.fork(SESSION_ID);
			expect(forked).toBe(`forked-${SESSION_ID}`);
			const forkReqs = readLog(logPath).filter((m) => m.method === "session/fork");
			expect(forkReqs).toHaveLength(1);
			expect(forkReqs[0]?.params).toEqual({ sessionId: SESSION_ID });
		} finally {
			await driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("returns undefined on RPC error without tearing down the live connection", async () => {
		const dir = tmpDir();
		const { driver } = makeDriver("fork-fails", dir);
		try {
			await runSimpleTurn(driver, dir);
			expect(await driver.fork(SESSION_ID)).toBeUndefined();
			// Connection stays usable for subsequent turns.
			await runSimpleTurn(driver, dir, SESSION_ID);
			expect(driver.snapshot().stats.spawns).toBe(1);
		} finally {
			await driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("returns undefined on timeout without throwing or tearing down the connection", async () => {
		const dir = tmpDir();
		const { driver } = makeDriver("fork-hang", dir);
		try {
			await runSimpleTurn(driver, dir);
			expect(await driver.fork(SESSION_ID, 80)).toBeUndefined();
			await runSimpleTurn(driver, dir, SESSION_ID);
			expect(driver.snapshot().stats.spawns).toBe(1);
		} finally {
			await driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
