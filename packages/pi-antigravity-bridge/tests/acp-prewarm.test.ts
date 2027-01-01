import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import factory from "../extensions/index.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Handler = (event: unknown, ctx: unknown) => void | Promise<void>;

const FAKE_SERVER = fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url));
const ENV_KEYS = [
	"PI_CODING_AGENT_DIR",
	"HOME",
	"AGY_BIN",
	"XDG_CONFIG_HOME",
	"APPDATA",
	"AGY_ENGINE",
	"AGY_BRIDGE_TOOLS",
	"AGY_CODEMODE_NATIVE_TOOLS",
	"ACP_FAKE_SCENARIO",
	"ACP_FAKE_LOG",
	"ACP_PREWARM_SPAWN_LOG",
] as const;

function nooped<T extends object>(base: T): T {
	return new Proxy(base, {
		get(target, prop, receiver) {
			if (prop in target) return Reflect.get(target, prop, receiver);
			return () => {};
		},
	}) as T;
}

async function waitForLines(file: string, count: number, timeoutMs = 4000): Promise<string[]> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fs.existsSync(file)) {
			const lines = fs
				.readFileSync(file, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean);
			if (lines.length >= count) return lines;
		}
		await new Promise((r) => setTimeout(r, 20));
	}
	return fs.existsSync(file)
		? fs
				.readFileSync(file, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
		: [];
}

function readSpawns(file: string): string[] {
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean);
}

async function setupPrewarmHarness() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-prewarm-"));
	const agentDir = path.join(dir, "agent");
	const home = path.join(dir, "home");
	const cwdA = path.join(dir, "cwd-a");
	const cwdB = path.join(dir, "cwd-b");
	const spawnLog = path.join(dir, "spawns.log");
	const fakeLog = path.join(dir, "acp.jsonl");
	fs.mkdirSync(path.join(agentDir, "antigravity-bridge"), { recursive: true });
	fs.mkdirSync(home);
	fs.mkdirSync(cwdA);
	fs.mkdirSync(cwdB);
	fs.writeFileSync(
		path.join(agentDir, "antigravity-bridge", "config.json"),
		JSON.stringify({
			engine: "acp",
			bridgeTools: "codemode",
			codemodeNativeTools: "deny",
			acp: { leanAgentOptIn: false },
		}),
	);
	const agy = path.join(dir, "agy");
	fs.writeFileSync(
		agy,
		`#!/bin/sh
if [ "$1" = "acp" ]; then
  printf '%s\\n' "$PWD" >> "$ACP_PREWARM_SPAWN_LOG"
  exec "${process.execPath}" "${FAKE_SERVER}"
fi
exit 1
`,
		{ mode: 0o755 },
	);

	const prevEnv = ENV_KEYS.map((k) => [k, process.env[k]] as const);
	const prevCwd = process.cwd();
	for (const k of ["XDG_CONFIG_HOME", "APPDATA", "AGY_ENGINE", "AGY_BRIDGE_TOOLS", "AGY_CODEMODE_NATIVE_TOOLS"]) {
		delete process.env[k];
	}
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HOME = home;
	process.env.AGY_BIN = agy;
	process.env.ACP_FAKE_SCENARIO = "ok";
	process.env.ACP_FAKE_LOG = fakeLog;
	process.env.ACP_PREWARM_SPAWN_LOG = spawnLog;
	process.chdir(cwdA);

	const handlers: Record<string, Handler[]> = {};
	const pi = nooped({
		getSettings: () => ({}),
		getAllTools: () => [],
		getActiveTools: () => ["read", "write", "edit", "bash"],
		on: (name: string, handler: Handler) => {
			(handlers[name] ??= []).push(handler);
		},
	}) as unknown as ExtensionAPI;

	const makeCtx = (cwd: string) =>
		nooped({
			hasUI: false,
			mode: "print",
			cwd,
			model: { provider: "antigravity", id: "gemini-flash" },
			isProjectTrusted: () => false,
			sessionManager: { getEntries: () => [] },
		});

	await factory(pi);

	const fireStart = async (cwd: string) => {
		for (const h of handlers["session_start"] ?? []) await h({ reason: "startup" }, makeCtx(cwd));
	};
	const fireShutdown = async (cwd: string) => {
		for (const h of handlers["session_shutdown"] ?? []) await h({ reason: "quit" }, makeCtx(cwd));
	};
	const cleanup = async () => {
		try {
			await fireShutdown(cwdA);
		} finally {
			process.chdir(prevCwd);
			for (const [k, prev] of prevEnv) {
				if (prev === undefined) delete process.env[k];
				else process.env[k] = prev;
			}
			fs.rmSync(dir, { recursive: true, force: true });
		}
	};

	return { cwdA, cwdB, spawnLog, fireStart, fireShutdown, cleanup };
}

test("acp prewarm: deny mode prewarms once after session_start", { timeout: 15_000 }, async () => {
	const h = await setupPrewarmHarness();
	try {
		await h.fireStart(h.cwdA);
		const spawns = await waitForLines(h.spawnLog, 1);
		assert.equal(spawns.length, 1);
		assert.equal(spawns[0], h.cwdA);
	} finally {
		await h.cleanup();
	}
});

test("acp prewarm: shutdown before setImmediate fires triggers no spawn", { timeout: 15_000 }, async () => {
	const h = await setupPrewarmHarness();
	try {
		await h.fireStart(h.cwdA);
		await h.fireShutdown(h.cwdA);
		await new Promise((r) => setTimeout(r, 150));
		assert.equal(readSpawns(h.spawnLog).length, 0);
	} finally {
		await h.cleanup();
	}
});

test("acp prewarm: two session_start calls coalesce to one spawn with the last cwd", { timeout: 15_000 }, async () => {
	const h = await setupPrewarmHarness();
	try {
		await h.fireStart(h.cwdA);
		await h.fireStart(h.cwdB);
		const spawns = await waitForLines(h.spawnLog, 1);
		await new Promise((r) => setTimeout(r, 150));
		assert.deepEqual(readSpawns(h.spawnLog), [h.cwdB]);
		assert.equal(spawns.length, 1);
	} finally {
		await h.cleanup();
	}
});
