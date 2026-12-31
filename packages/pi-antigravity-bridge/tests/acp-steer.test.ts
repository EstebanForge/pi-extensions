// Mid-turn user steering on ACP (issue #95): boundary-only cancel after
// active tools complete, hasPending guard, park guard, strict -32800/cancelled
// classification, crash/refusal preservation, F4 suppression, abort override.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, test } from "vitest";
import { AcpDriver } from "../src/acp/driver.ts";
import type { DriverActivity, DriverTurnRequest } from "../src/driver-types.ts";

const SERVER = fileURLToPath(new URL("./helpers/steer-server.mjs", import.meta.url));

const dirs: string[] = [];
const drivers: AcpDriver[] = [];

function tmpDir(): string {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "agy-steer-"));
	dirs.push(d);
	return d;
}

function readLog(file: string): Array<Record<string, unknown>> {
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function makeDriver(
	dir: string,
	mode: string,
	opts: { steerCancelTimeoutMs?: number } = {},
): { driver: AcpDriver; logFile: string } {
	const logFile = path.join(dir, "steer.log");
	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [SERVER],
		extraEnv: { STEER_MODE: mode, STEER_LOG: logFile },
		...opts,
	});
	drivers.push(driver);
	return { driver, logFile };
}

function req(cwd: string, prompt: string, extra: Partial<DriverTurnRequest> = {}): DriverTurnRequest {
	return {
		cwd,
		model: "gemini-helium",
		mode: "default",
		skipPermissions: true,
		prompt,
		...extra,
	};
}

async function waitForActivity(handle: { next(): Promise<DriverActivity | null> }, pred: (a: DriverActivity) => boolean): Promise<void> {
	while (true) {
		const a = await handle.next();
		if (a === null) return;
		if (pred(a)) return;
	}
}

afterEach(async () => {
	for (const d of drivers.splice(0)) {
		try {
			await d.close("shutdown");
		} catch {
			/* best effort */
		}
	}
	for (const d of dirs.splice(0)) {
		try {
			fs.rmSync(d, { recursive: true, force: true });
		} catch {
			/* best effort */
		}
	}
});

describe("ACP mid-turn steering (issue #95)", () => {
	test("defers cancel until WaitMsBeforeAsync tool finishes even after text delta, then reuses warm session", async () => {
		const dir = tmpDir();
		const { driver, logFile } = makeDriver(dir, "cancel-ok");
		const h1 = await driver.run(req(dir, "bg-shaped-text"));
		await waitForActivity(h1, (a) => a.type === "tool_start");

		assert.equal(driver.steerInterrupt({ expectedTurnId: h1.id, hasPending: () => true }), true);
		const o1 = await h1.outcome;
		assert.equal(o1.status, "OK");
		assert.equal(o1.aborted, false);
		assert.equal(o1.steered, true);
		assert.equal(o1.promptTerminal, true);

		const events = readLog(logFile);
		const textIdx = events.findIndex((e) => e.event === "text_during_tool");
		const doneIdx = events.findIndex((e) => e.event === "tool_done");
		const cancelIdx = events.findIndex((e) => e.event === "cancel");
		assert.ok(textIdx >= 0 && doneIdx > textIdx && cancelIdx > doneIdx, `expected text -> done -> cancel, got ${JSON.stringify(events)}`);

		const h2 = await driver.run(req(dir, "followup", { conversationId: o1.conversationId }));
		const o2 = await h2.outcome;
		assert.equal(o2.status, "OK");
		assert.equal(o2.response, "followup-ok");
		assert.equal(driver.snapshot().stats.spawns, 1);
	});

	test("waits until all concurrent tools finish before cancelling", async () => {
		const dir = tmpDir();
		const { driver, logFile } = makeDriver(dir, "cancel-ok");
		const h = await driver.run(req(dir, "concurrent"));
		await waitForActivity(h, (a) => a.type === "tool_start");

		assert.equal(driver.steerInterrupt({ expectedTurnId: h.id, hasPending: () => true }), true);
		const outcome = await h.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.steered, true);

		const events = readLog(logFile);
		const t2DoneIdx = events.findIndex((e) => e.event === "tool_done" && e.id === "t2");
		const cancelIdx = events.findIndex((e) => e.event === "cancel");
		assert.ok(t2DoneIdx >= 0 && cancelIdx > t2DoneIdx, `expected cancel after t2 done, got ${JSON.stringify(events)}`);
	});

	test("cancels after tool_error and suppresses Issue #18 F4 empty-output notice", async () => {
		const dir = tmpDir();
		const { driver } = makeDriver(dir, "cancel-ok");
		const h = await driver.run(req(dir, "tool-error"));
		await waitForActivity(h, (a) => a.type === "tool_start");

		assert.equal(driver.steerInterrupt({ expectedTurnId: h.id, hasPending: () => true }), true);
		const outcome = await h.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.aborted, false);
		assert.equal(outcome.steered, true);
		assert.equal(outcome.response, "");
	});

	test("does not cancel when hasPending() returns false (e.g. handled input)", async () => {
		const dir = tmpDir();
		const { driver, logFile } = makeDriver(dir, "complete-after-tool");
		const h = await driver.run(req(dir, "single"));
		await waitForActivity(h, (a) => a.type === "tool_start");

		assert.equal(driver.steerInterrupt({ expectedTurnId: h.id, hasPending: () => false }), true);
		const outcome = await h.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.steered, undefined);
		assert.equal(outcome.response, "normal-end");
		assert.equal(readLog(logFile).some((e) => e.event === "cancel"), false);
	});

	test("does not cancel while parked on a Pi-side bridge call", async () => {
		const dir = tmpDir();
		const { driver, logFile } = makeDriver(dir, "cancel-ok");
		const h = await driver.run(req(dir, "parked-tool"));
		await waitForActivity(h, (a) => a.type === "tool_start");

		h.pushExternal({ type: "bridge_call", callId: "b1", name: "bash", args: {} });
		assert.equal(driver.steerInterrupt({ expectedTurnId: h.id, hasPending: () => true }), true);

		const outcome = await h.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.steered, undefined);
		assert.equal(readLog(logFile).some((e) => e.event === "cancel"), false);
	});

	test("settles steered on RPC -32800 with promptTerminal false", async () => {
		const dir = tmpDir();
		const { driver } = makeDriver(dir, "cancel-32800");
		const h = await driver.run(req(dir, "single"));
		await waitForActivity(h, (a) => a.type === "tool_start");

		assert.equal(driver.steerInterrupt({ expectedTurnId: h.id, hasPending: () => true }), true);
		const outcome = await h.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.aborted, false);
		assert.equal(outcome.steered, true);
		assert.equal(outcome.promptTerminal, false);
	});

	test("treats connection crash during steer cancel as ERROR, not steered OK", async () => {
		const dir = tmpDir();
		const { driver } = makeDriver(dir, "cancel-crash");
		const h = await driver.run(req(dir, "single"));
		await waitForActivity(h, (a) => a.type === "tool_start");

		assert.equal(driver.steerInterrupt({ expectedTurnId: h.id, hasPending: () => true }), true);
		const outcome = await h.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.equal(outcome.steered, undefined);
	});

	test("preserves refusal stopReason when it races steer cancel", async () => {
		const dir = tmpDir();
		const { driver } = makeDriver(dir, "cancel-refusal");
		const h = await driver.run(req(dir, "single"));
		await waitForActivity(h, (a) => a.type === "tool_start");

		assert.equal(driver.steerInterrupt({ expectedTurnId: h.id, hasPending: () => true }), true);
		const outcome = await h.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.equal(outcome.steered, undefined);
	});

	test("tears down and settles ERROR when server ignores steer cancel", async () => {
		const dir = tmpDir();
		const { driver } = makeDriver(dir, "ignore-cancel", { steerCancelTimeoutMs: 120 });
		const h = await driver.run(req(dir, "single"));
		await waitForActivity(h, (a) => a.type === "tool_start");

		assert.equal(driver.steerInterrupt({ expectedTurnId: h.id, hasPending: () => true }), true);
		const outcome = await h.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.equal(outcome.steered, undefined);
	});

	test("explicit AbortSignal overrides armed steer", async () => {
		const dir = tmpDir();
		const { driver } = makeDriver(dir, "cancel-ok");
		const ac = new AbortController();
		const h = await driver.run(req(dir, "single", { signal: ac.signal }));
		await waitForActivity(h, (a) => a.type === "tool_start");

		assert.equal(driver.steerInterrupt({ expectedTurnId: h.id, hasPending: () => true }), true);
		ac.abort();
		const outcome = await h.outcome;
		assert.equal(outcome.aborted, true);
		assert.equal(outcome.steered, undefined);
	});
});
