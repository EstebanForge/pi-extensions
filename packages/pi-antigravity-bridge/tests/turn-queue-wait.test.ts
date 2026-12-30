// Queue-wait diagnostics (issue #92): a turn queued behind a busy turn logs
// turn-queued at enqueue and turn-queue-wait with the measured wait when it
// finally dispatches, so a nested-call deadlock is distinguishable from a
// silent model in the daily log.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { AcpDriver } from "../src/acp/driver.ts";
import { StreamDriver } from "../src/driver.ts";

const FAKE_SERVER = fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url));
const FAKE_BIN_DIR = fileURLToPath(new URL("./helpers/fake-agy-bin", import.meta.url));

test("AcpDriver logs turn-queued and turn-queue-wait for a queued turn", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-queue-wait-"));
	const events: Array<{ msg: string; data?: unknown }> = [];
	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [FAKE_SERVER],
		extraEnv: { ACP_FAKE_SCENARIO: "park" },
		log: (msg, data) => events.push({ msg, data }),
	});
	try {
		const req = { cwd: dir, model: "gemini-3.8-flash", mode: "default", skipPermissions: false, prompt: "hi" };
		const h1 = await driver.run(req);
		const secondRun = driver.run(req);
		// The second run queues behind the first until its outcome settles.
		assert.equal(events.filter((e) => e.msg === "turn-queued").length, 1);
		assert.equal((events.find((e) => e.msg === "turn-queued")!.data as { queued: number }).queued, 2);
		const h2 = await secondRun;
		assert.ok(events.some((e) => e.msg === "turn-queue-wait"));
		const wait = events.find((e) => e.msg === "turn-queue-wait")!.data as { waitedMs: number };
		assert.ok(wait.waitedMs >= 2000, `expected a measurable wait, got ${wait.waitedMs}ms`);
		await Promise.all([h1.outcome, h2.outcome]);
	} finally {
		await driver.close("shutdown", "test");
		fs.rmSync(dir, { recursive: true, force: true });
	}
}, 20_000);

test("StreamDriver logs turn-queued and turn-queue-wait for a queued turn", async () => {
	process.env.PATH = `${FAKE_BIN_DIR}:${process.env.PATH}`;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-queue-wait-stream-"));
	const events: Array<{ msg: string; data?: unknown }> = [];
	const driver = new StreamDriver();
	driver.log = (msg, data) => events.push({ msg, data });
	try {
		const req = { cwd: dir, model: "gemini-3.8-flash", mode: "accept-edits", skipPermissions: true, timeoutMin: 0.5, inactivityMin: 0.5, prompt: "hi" };
		const first = driver.run(req);
		const second = driver.run(req);
		assert.equal(events.filter((e) => e.msg === "turn-queued").length, 1);
		assert.equal((events.find((e) => e.msg === "turn-queued")!.data as { queued: number }).queued, 2);
		const [h1, h2] = await Promise.all([first, second]);
		await Promise.all([h1.outcome, h2.outcome]);
		assert.ok(events.some((e) => e.msg === "turn-queue-wait"), "wait logged when the queued turn dispatched");
		const wait = events.find((e) => e.msg === "turn-queue-wait")!.data as { waitedMs: number };
		assert.ok(wait.waitedMs >= 0);
	} finally {
		await driver.close("shutdown", "test");
		fs.rmSync(dir, { recursive: true, force: true });
	}
}, 20_000);
