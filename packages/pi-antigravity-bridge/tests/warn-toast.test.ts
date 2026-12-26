import assert from "node:assert/strict";
import { test } from "vitest";
import { warnToastText } from "../src/warn-toast.ts";

// The warn-to-toast wrapper must classify BOTH drivers' event names: the ACP
// driver logs bare "stall"/"timeout" (src/acp/driver.ts) while the stream-json
// driver logs suffixed "stall:<turnId>"/"timeout:<turnId>" (src/driver.ts). The bare
// names fell to the generic branch and shipped raw toasts (issue #67). The
// silent set lists events whose failure the pi UI already surfaces another
// way; warnToastText returns null for them.

test("stall: bare ACP name and suffixed stream-json name share the friendly copy", () => {
	assert.equal(warnToastText("stall"), "Antigravity stalled with no output; the turn was stopped");
	assert.equal(warnToastText("stall:t1"), "Antigravity stalled with no output; the turn was stopped");
	// Loose prefix matching would swallow unrelated warn names.
	assert.equal(warnToastText("stalled-x"), "Antigravity warning: stalled-x");
});

test("timeout: bare ACP name and suffixed stream-json name share the friendly copy", () => {
	assert.equal(warnToastText("timeout"), "Antigravity turn timed out");
	assert.equal(warnToastText("timeout:t1"), "Antigravity turn timed out");
});

test("timeout-shaped names that are neither stall nor timeout stay generic", () => {
	assert.equal(warnToastText("session-op-timeout", { method: "session/prompt" }), "Antigravity warning: session-op-timeout");
});

test("exit: nonzero exits toast, clean exit stays generic", () => {
	assert.equal(warnToastText("exit:1"), "Antigravity process exited unexpectedly");
	assert.equal(warnToastText("exit:0"), "Antigravity warning: exit:0");
});

test("silent set: aborts, connection exits, turn-end and auth-metadata are surfaced elsewhere", () => {
	assert.equal(warnToastText("abort:manual"), null);
	assert.equal(warnToastText("abort:stall"), null);
	assert.equal(warnToastText("connection-exited", { code: 1 }), null);
	// onTurnEnd logs warn for every failed turn, but the turn already
	// finalizes with an error block in pi; the toast duplicated it (issue #67).
	assert.equal(warnToastText("turn-end", { status: "ERROR", error: "ACP stalled" }), null);
	// checkAgySetup emits its own friendly hint in TUI and stderr otherwise;
	// the warn log duplicated it as a generic toast (issue #69).
	assert.equal(warnToastText("auth-metadata", { found: false }), null);
});

test("turn-error keeps its reason copy", () => {
	assert.equal(warnToastText("turn-error", { reason: "dispatch-failed" }), "Antigravity turn issue: dispatch-failed");
	assert.equal(warnToastText("turn-error"), "Antigravity turn issue: unknown");
});

test("round-trip-fail names the bridge tool and reason", () => {
	assert.equal(warnToastText("round-trip-fail", { name: "bash", reason: "escalation expired" }), "Bridge tool call failed: bash (escalation expired)");
	assert.equal(warnToastText("round-trip-fail"), "Bridge tool call failed: tool (unknown)");
});

test("codemode-policy-staging-failed names the error", () => {
	assert.equal(
		warnToastText("codemode-policy-staging-failed", { error: "EACCES" }),
		"Codemode native-tool policy could not be staged: EACCES",
	);
});

test("unknown events keep the generic shape", () => {
	assert.equal(warnToastText("auth-required"), "Antigravity warning: auth-required");
});
