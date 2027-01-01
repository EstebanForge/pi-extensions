// Subprocess tests for detached agy child tracking (src/agy-spawn.ts, issue #98).
//
// Each scenario spawns a real Node parent process so process.exit(), listener
// cleanup, call-site wiring, and non-interference with signal-exit /
// registerExitCleanup() are verified end to end against a detached child that
// spawns its own grandchild. Requires Node with built-in TS type stripping (22.18+).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";

const agySpawnUrl = new URL("../src/agy-spawn.ts", import.meta.url).href;
const mcpServerUrl = new URL("../src/mcp-server.ts", import.meta.url).href;
const modelsUrl = new URL("../src/models.ts", import.meta.url).href;
const isPosix = process.platform !== "win32";

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

async function waitForDead(pid: number, timeoutMs = 3_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!pidAlive(pid)) return true;
		await new Promise((r) => setTimeout(r, 25));
	}
	return !pidAlive(pid);
}

function makeTempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "agy-spawn-test-"));
}

function readPidsIfReady(pidFile: string): [number, number] | null {
	if (!fs.existsSync(pidFile)) return null;
	const raw = fs.readFileSync(pidFile, "utf8").trim();
	const parts = raw.split(/\s+/).map(Number);
	if (parts.length !== 2 || !(parts[0] > 0) || !(parts[1] > 0)) return null;
	return [parts[0], parts[1]];
}

function cleanupPids(pids: number[]): void {
	for (const pid of pids) {
		if (!pid || !pidAlive(pid)) continue;
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				/* already gone */
			}
		}
	}
}

/** Fake detached agy: spawns a sleeping grandchild, writes both PIDs, then sleeps. */
function makeFakeAgy(dir: string): { bin: string; pidFile: string } {
	const pidFile = path.join(dir, "pids.txt");
	const bin = path.join(dir, "fake-agy.sh");
	fs.writeFileSync(
		bin,
		[
			"#!/bin/sh",
			"sleep 60 &",
			"grand=$!",
			`printf '%s %s\\n' "$$" "$grand" > ${JSON.stringify(pidFile)}`,
			"wait",
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	return { bin, pidFile };
}

test.skipIf(!isPosix)("trackAgy: kills detached child and grandchild on process.exit(0)", async () => {
	const dir = makeTempDir();
	const pids: number[] = [];
	try {
		const { bin, pidFile } = makeFakeAgy(dir);
		const parent = path.join(dir, "parent.ts");
		fs.writeFileSync(
			parent,
			[
				'import { spawn } from "node:child_process";',
				'import fs from "node:fs";',
				`import { agySpawnDetached, trackAgy } from ${JSON.stringify(agySpawnUrl)};`,
				`const child = spawn(${JSON.stringify(bin)}, [], { detached: agySpawnDetached, stdio: "ignore" });`,
				"trackAgy(child);",
				"const timer = setInterval(() => {",
				`	if (fs.existsSync(${JSON.stringify(pidFile)}) && fs.readFileSync(${JSON.stringify(pidFile)}, "utf8").trim().split(/\\s+/).length === 2) {`,
				"		clearInterval(timer);",
				"		process.exit(0);",
				"	}",
				"}, 25);",
				"",
			].join("\n"),
		);
		const res = spawnSync(process.execPath, [parent], { encoding: "utf8", timeout: 8_000, killSignal: "SIGKILL" });
		const parsed = readPidsIfReady(pidFile);
		if (parsed) pids.push(...parsed);
		assert.equal(res.error, undefined, String(res.error));
		assert.equal(res.status, 0, res.stderr || `unexpected status ${res.status}`);
		assert.ok(parsed, "expected fake agy to write child and grandchild pids");
		assert.equal(await waitForDead(parsed[0]), true, `child ${parsed[0]} survived process.exit`);
		assert.equal(await waitForDead(parsed[1]), true, `grandchild ${parsed[1]} survived process.exit`);
	} finally {
		cleanupPids(pids);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test.skipIf(!isPosix)("spawnAgyRaw: kills detached child and grandchild on process.exit(0)", async () => {
	const dir = makeTempDir();
	const pids: number[] = [];
	try {
		const { bin, pidFile } = makeFakeAgy(dir);
		const parent = path.join(dir, "parent-raw.ts");
		fs.writeFileSync(
			parent,
			[
				'import fs from "node:fs";',
				`import { spawnAgyRaw } from ${JSON.stringify(modelsUrl)};`,
				`void spawnAgyRaw(${JSON.stringify(bin)}, [], 30_000);`,
				"const timer = setInterval(() => {",
				`	if (fs.existsSync(${JSON.stringify(pidFile)}) && fs.readFileSync(${JSON.stringify(pidFile)}, "utf8").trim().split(/\\s+/).length === 2) {`,
				"		clearInterval(timer);",
				"		process.exit(0);",
				"	}",
				"}, 25);",
				"",
			].join("\n"),
		);
		const res = spawnSync(process.execPath, [parent], { encoding: "utf8", timeout: 8_000, killSignal: "SIGKILL" });
		const parsed = readPidsIfReady(pidFile);
		if (parsed) pids.push(...parsed);
		assert.equal(res.error, undefined, String(res.error));
		assert.equal(res.status, 0, res.stderr || `unexpected status ${res.status}`);
		assert.ok(parsed, "expected fake agy to write child and grandchild pids");
		assert.equal(await waitForDead(parsed[0]), true, `child ${parsed[0]} survived process.exit`);
		assert.equal(await waitForDead(parsed[1]), true, `grandchild ${parsed[1]} survived process.exit`);
	} finally {
		cleanupPids(pids);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test.skipIf(!isPosix)("trackAgy: does not swallow SIGTERM when mcp-server (signal-exit) is loaded", async () => {
	const dir = makeTempDir();
	const pids: number[] = [];
	try {
		const { bin, pidFile } = makeFakeAgy(dir);
		const parent = path.join(dir, "parent-sig.ts");
		fs.writeFileSync(
			parent,
			[
				'import assert from "node:assert/strict";',
				'import { spawn } from "node:child_process";',
				'import fs from "node:fs";',
				`import { agySpawnDetached, trackAgy } from ${JSON.stringify(agySpawnUrl)};`,
				`import { registerExitCleanup } from ${JSON.stringify(mcpServerUrl)};`,
				"registerExitCleanup(() => {});",
				'assert.ok(process.listenerCount("SIGTERM") > 0, "expected signal-exit SIGTERM listener");',
				`const child = spawn(${JSON.stringify(bin)}, [], { detached: agySpawnDetached, stdio: "ignore" });`,
				"trackAgy(child);",
				"const timer = setInterval(() => {",
				`	if (fs.existsSync(${JSON.stringify(pidFile)}) && fs.readFileSync(${JSON.stringify(pidFile)}, "utf8").trim().split(/\\s+/).length === 2) {`,
				"		clearInterval(timer);",
				'		process.kill(process.pid, "SIGTERM");',
				"	}",
				"}, 25);",
				"",
			].join("\n"),
		);
		const res = spawnSync(process.execPath, [parent], { encoding: "utf8", timeout: 8_000, killSignal: "SIGKILL" });
		const parsed = readPidsIfReady(pidFile);
		if (parsed) pids.push(...parsed);
		assert.equal(res.error, undefined, String(res.error));
		assert.equal(res.signal, "SIGTERM", `expected SIGTERM, got status=${res.status} signal=${res.signal} stderr=${res.stderr}`);
		assert.ok(parsed, "expected fake agy to write child and grandchild pids");
	} finally {
		cleanupPids(pids);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test.skipIf(!isPosix)("trackAgy: keeps exit listener until last tracked child closes", async () => {
	const dir = makeTempDir();
	try {
		const script = path.join(dir, "unhook.ts");
		fs.writeFileSync(
			script,
			[
				'import { spawn } from "node:child_process";',
				'import assert from "node:assert/strict";',
				`import { agySpawnDetached, trackAgy } from ${JSON.stringify(agySpawnUrl)};`,
				'const beforeExit = process.listenerCount("exit");',
				'const first = spawn(process.execPath, ["-e", "setTimeout(() => {}, 50)"], { detached: agySpawnDetached, stdio: "ignore" });',
				'const second = spawn(process.execPath, ["-e", "setTimeout(() => {}, 200)"], { detached: agySpawnDetached, stdio: "ignore" });',
				"trackAgy(first);",
				"trackAgy(second);",
				'assert.equal(process.listenerCount("exit"), beforeExit + 1);',
				'await new Promise((resolve) => first.once("close", resolve));',
				'assert.equal(process.listenerCount("exit"), beforeExit + 1, "hook must remain while second child lives");',
				'await new Promise((resolve) => second.once("close", resolve));',
				'assert.equal(process.listenerCount("exit"), beforeExit);',
				"",
			].join("\n"),
		);
		const res = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 8_000, killSignal: "SIGKILL" });
		assert.equal(res.error, undefined, String(res.error));
		assert.equal(res.status, 0, res.stderr || `unexpected status ${res.status}`);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
