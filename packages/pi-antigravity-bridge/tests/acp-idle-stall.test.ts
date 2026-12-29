// ACP idle stall (issue #90): retryable wording, cancel-in-place before kill,
// the reused-session no-reprompt guard, user abort during grace, stall log fields.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, test } from "vitest";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import { AcpDriver } from "../src/acp/driver.ts";

const SERVER = fileURLToPath(new URL("./helpers/idle-stall-server.mjs", import.meta.url));

const dirs: string[] = [];
const drivers: AcpDriver[] = [];
function tmpDir(): string {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "agy-idle-stall-"));
	dirs.push(d);
	return d;
}
function makeDriver(
	dir: string,
	extraEnv: Record<string, string>,
	logs?: Array<{ msg: string; data?: unknown }>,
	opts: { stallCancelGraceMs?: number } = {},
): AcpDriver {
	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [SERVER],
		extraEnv,
		log: (msg, data) => logs?.push({ msg, data }),
		...opts,
	});
	drivers.push(driver);
	return driver;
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

describe("ACP idle stall (issue #90)", () => {
	test("stall message is retryable by Pi and the old wording was not", () => {
		const retryable = (errorMessage: string) =>
			isRetryableAssistantError({ stopReason: "error", errorMessage } as never);
		assert.equal(retryable("ACP stalled: timed out after 10m with no output"), true);
		assert.equal(retryable("agy stalled: timed out after 10m with no output"), true);
		assert.equal(retryable("ACP stalled for 5m with no output"), false, "old wording bypassed Pi auto-retry");
	});

	test("idle stall cancels in place, settles as a retryable ERROR, keeps the connection warm and logs diagnostics", async () => {
		const dir = tmpDir();
		const cancelMarker = path.join(dir, "cancel.txt");
		const logs: Array<{ msg: string; data?: unknown }> = [];
		const driver = makeDriver(dir, { IDLE_MODE: "cancel-ok", CANCEL_MARKER: cancelMarker }, logs, { stallCancelGraceMs: 500 });
		const first = await driver.run({ cwd: dir, model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "stall-me", timeoutMin: 0, inactivityMin: 0.003 });
		const outcome = await first.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.equal(outcome.aborted, false);
		assert.match(outcome.error ?? "", /ACP stalled: timed out after/);
		assert.equal(outcome.promptAttempted, true);
		assert.equal(outcome.promptTerminal, true);
		assert.equal(outcome.deadline, "stall", "a clean cancelled stall is marked for warm sync retry (issue #91)");
		assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage: outcome.error } as never), true);
		assert.ok(fs.existsSync(cancelMarker), "session/cancel was sent before any kill");
		const stall = logs.find((l) => l.msg === "stall");
		assert.ok(stall, "stall logged");
		const data = stall?.data as Record<string, unknown>;
		assert.equal(data.model, "gemini-4-hydrogen");
		assert.equal(data.effort, "low");
		assert.equal(data.textDeltas, 0);
		assert.equal(data.thoughtDeltas, 0);
		assert.equal(data.toolCalls, 0);
		assert.equal(data.parks, 0);
		assert.equal(typeof data.idleMs, "number");
		assert.equal(logs.some((l) => l.msg === "kill" || l.msg === "stall-cancel-timeout"), false, "no kill on a clean cancel");
		// Connection and session stayed warm: the next turn reuses the same session.
		const second = await driver.run({ cwd: dir, conversationId: "s-1", model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "quick", timeoutMin: 0, inactivityMin: 0.003 });
		const next = await second.outcome;
		assert.equal(next.status, "OK");
		assert.match(next.response, /quick-ok/);
		assert.equal(driver.snapshot().stats.spawns, 1, "the connection stayed warm, no respawn");
		assert.equal(driver.snapshot().stats.recycles, 0, "no kill on a clean cancel");
	}, 10_000);

	test("cancel ignored: grace timeout kills agy and fails with the stall message", async () => {
		const dir = tmpDir();
		const logs: Array<{ msg: string; data?: unknown }> = [];
		const driver = makeDriver(dir, { IDLE_MODE: "ignore-cancel" }, logs, { stallCancelGraceMs: 200 });
		const handle = await driver.run({ cwd: dir, model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "stall-me", timeoutMin: 0, inactivityMin: 0.003 });
		// During the grace the stalled turn is no live turn for bridge calls or approvals.
		const deadline = Date.now() + 2_000;
		while (!logs.some((l) => l.msg === "stall") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
		assert.ok(logs.some((l) => l.msg === "stall"), "stall fired");
		assert.equal(driver.activeHandle, null, "a stalled turn exposes no active handle");
		const outcome = await handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.equal(outcome.aborted, false);
		assert.match(outcome.error ?? "", /ACP stalled: timed out after/);
		assert.equal(outcome.deadline, undefined, "a grace kill never answered the prompt: not resumable");
		assert.ok(logs.some((l) => l.msg === "stall-cancel-timeout"), "grace timeout logged");
		assert.ok(logs.some((l) => l.msg === "kill"), "process killed after the grace");
	}, 10_000);

	test("a cancelled prompt on a reused session is not re-prompted by the reload retry", async () => {
		const dir = tmpDir();
		const promptCountFile = path.join(dir, "prompts.txt");
		const driver = makeDriver(dir, { IDLE_MODE: "cancel-error", PROMPT_COUNT_FILE: promptCountFile }, undefined, { stallCancelGraceMs: 500 });
		const first = await driver.run({ cwd: dir, model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "first", timeoutMin: 0, inactivityMin: 0.003 });
		const firstOutcome = await first.outcome;
		assert.equal(firstOutcome.status, "OK");
		assert.match(firstOutcome.response, /first-ok/);
		const second = await driver.run({ cwd: dir, conversationId: "s-1", model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "stall-me", timeoutMin: 0, inactivityMin: 0.003 });
		const secondOutcome = await second.outcome;
		assert.equal(secondOutcome.status, "ERROR");
		assert.match(secondOutcome.error ?? "", /ACP stalled: timed out after/);
		assert.equal(fs.readFileSync(promptCountFile, "utf8"), "2", "no reload retry re-prompted after the stall cancel");
	}, 10_000);

	test("a refusal racing the cancel grace is not a clean stall", async () => {
		const dir = tmpDir();
		const logs: Array<{ msg: string; data?: unknown }> = [];
		const driver = makeDriver(dir, { IDLE_MODE: "cancel-refusal" }, logs, { stallCancelGraceMs: 500 });
		const handle = await driver.run({ cwd: dir, model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "stall-me", timeoutMin: 0, inactivityMin: 0.003 });
		const outcome = await handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.equal(outcome.aborted, false);
		assert.equal(outcome.promptTerminal, true);
		assert.equal(outcome.deadline, undefined, "only a cancelled stopReason proves the conversation holds the turn");
	}, 10_000);

	test("a person abort during the cancel grace stays aborted", async () => {
		const dir = tmpDir();
		const logs: Array<{ msg: string; data?: unknown }> = [];
		const driver = makeDriver(dir, { IDLE_MODE: "cancel-delay" }, logs, { stallCancelGraceMs: 1_000 });
		const controller = new AbortController();
		const handle = await driver.run({ cwd: dir, model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "stall-me", timeoutMin: 0, inactivityMin: 0.003, signal: controller.signal });
		const deadline = Date.now() + 2_000;
		while (!logs.some((l) => l.msg === "stall") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
		assert.ok(logs.some((l) => l.msg === "stall"), "stall fired");
		controller.abort();
		const outcome = await handle.outcome;
		assert.equal(outcome.aborted, true);
		assert.equal(outcome.error, undefined);
		assert.equal(outcome.deadline, undefined, "a person abort is never a clean stall");
	}, 10_000);

	test("a turn that completes just before the cancel wins (end_turn) and is not turned into an ERROR", async () => {
		const dir = tmpDir();
		const logs: Array<{ msg: string; data?: unknown }> = [];
		const driver = makeDriver(dir, { IDLE_MODE: "cancel-end-turn" }, logs, { stallCancelGraceMs: 500 });
		const handle = await driver.run({ cwd: dir, model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "stall-me", timeoutMin: 0, inactivityMin: 0.003 });
		const outcome = await handle.outcome;
		assert.equal(outcome.status, "OK");
		assert.equal(outcome.aborted, false);
		assert.equal(outcome.error, undefined);
		assert.equal(outcome.deadline, undefined, "a turn that completed OK is never marked stalled");
		assert.match(outcome.response, /late-ok/);
	});

	test("a person abort during an unanswered cancel grace settles aborted through teardown", async () => {
		const dir = tmpDir();
		const logs: Array<{ msg: string; data?: unknown }> = [];
		const driver = makeDriver(dir, { IDLE_MODE: "ignore-cancel" }, logs, { stallCancelGraceMs: 150 });
		const controller = new AbortController();
		const handle = await driver.run({ cwd: dir, model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "stall-me", timeoutMin: 0, inactivityMin: 0.003, signal: controller.signal });
		const deadline = Date.now() + 2_000;
		while (!logs.some((l) => l.msg === "stall") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
		assert.ok(logs.some((l) => l.msg === "stall"), "stall fired");
		controller.abort();
		const outcome = await handle.outcome;
		assert.equal(outcome.aborted, true);
		assert.equal(outcome.deadline, undefined);
	});
});

