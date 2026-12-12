// Issue #16: agy streams the account quota notice as agent text and ends the
// turn OK, so a text-only notice turn must settle as a RETRYABLE pi error
// (the provider-failover signal) instead of a successful reply. Turns that
// ran tools or produced thinking keep the normal reply. The session binding
// is untouched: the conversation itself is healthy, unlike the issue #2
// silent-drop signature.
// Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, beforeEach, vi } from "vitest";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import type { AssistantMessage, Api, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai";
import { ToolRoundTrips, createStreamSimple } from "../src/provider.js";
import { quotaMemoArm, _resetQuotaMemoForTesting } from "../src/quota-memo.js";
import { SessionStore } from "../src/sessions.js";
import type { StreamDriver, DriverTurnRequest, TurnOutcome } from "../src/driver.js";
import type { DriverActivity, TurnHandle } from "../src/driver-types.js";

beforeEach(_resetQuotaMemoForTesting);

const model: Model<Api> = {
	id: "gemini-flash",
	name: "Gemini 3.6 Flash (Medium)",
	api: "agy-bridge" as Api,
	provider: "antigravity",
	baseUrl: "agy-bridge://antigravity",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

function contextWith(prompt: string): TranscriptContext {
	return normalizeContext({
		messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
	});
}

const NOTICE = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 153h38m14s";

const QUOTA_OUTCOME: TurnOutcome = {
	status: "OK",
	response: NOTICE,
	finished: true,
	aborted: false,
	conversationId: "conv-q",
	modelOutputSeen: true,
	sawResult: true,
};

const OK_CONV = (conversationId: string): TurnOutcome => ({
	status: "OK",
	response: "ok",
	finished: true,
	aborted: false,
	conversationId,
	modelOutputSeen: true,
	sawResult: true,
});

interface TurnScript {
	outcome: TurnOutcome;
	activities?: DriverActivity[];
}

interface Harness {
	seen: { opts?: DriverTurnRequest };
	streamSimple: ReturnType<typeof createStreamSimple>;
	dir: string;
	callCount: () => number;
	roundTrips: ToolRoundTrips;
}

function harness(scripted: TurnScript[]): Harness {
	let call = 0;
	const seen: { opts?: DriverTurnRequest } = {};
	let calls = 0;
	const driver: StreamDriver = {
		run: async (opts: DriverTurnRequest) => {
			seen.opts = opts;
			const script = scripted[Math.min(call, scripted.length - 1)];
			call += 1;
			calls += 1;
			const activities = [...(script.activities ?? [])];
			return {
				id: "fake-turn",
				outcome: Promise.resolve(script.outcome),
				next: async () => activities.shift() ?? null,
				pushExternal: () => {},
			} satisfies TurnHandle as unknown as TurnHandle;
		},
	} as unknown as StreamDriver;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-quota-"));
	const store = new SessionStore(path.join(dir, "sessions.json"));
	const roundTrips = new ToolRoundTrips(driver);
	const streamSimple = createStreamSimple({
		entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
		store,
		driver,
		roundTrips,
	});
	return { seen, streamSimple, dir, callCount: () => calls, roundTrips };
}

interface Terminal {
	type: string;
	reason?: string;
	message?: string;
}

async function runTurn(h: Harness, prompt: string, withModel: Model<Api> = model): Promise<Terminal> {
	const stream = h.streamSimple(withModel, contextWith(prompt), { cwd: h.dir } as unknown as SimpleStreamOptions);
	let last: Terminal = { type: "none" };
	for await (const ev of stream) {
		if (ev.type === "done" || ev.type === "error") {
			const evt = ev as { reason?: string; message?: { errorMessage?: string }; error?: { errorMessage?: string } };
			last = { type: ev.type, reason: evt.reason, message: (evt.error ?? evt.message)?.errorMessage };
		}
	}
	return last;
}

function assertRetryable(terminal: Terminal): void {
	assert.equal(terminal.type, "error");
	const message = { stopReason: "error", errorMessage: terminal.message } as AssistantMessage;
	assert.equal(isRetryableAssistantError(message), true);
}

// Auth errors are deliberately fail-fast: login is a human action, so no
// retry loop and no provider failover (see auth-state.test.ts).
function assertFastFail(terminal: Terminal): void {
	assert.equal(terminal.type, "error");
	const message = { stopReason: "error", errorMessage: terminal.message } as AssistantMessage;
	assert.equal(isRetryableAssistantError(message), false);
}

test("quota notice settles as a retryable error with the reset interval", async () => {
	const h = harness([{ outcome: QUOTA_OUTCOME }]);
	try {
		const t = await runTurn(h, "hello");
		assertRetryable(t);
		assert.match(t.message ?? "", /153h38m14s/);
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("quota notice on a bound conversation keeps the binding", async () => {
	const h = harness([{ outcome: OK_CONV("conv-a") }, { outcome: { ...QUOTA_OUTCOME, conversationId: "conv-a" } }, { outcome: OK_CONV("conv-a") }]);
	try {
		assert.equal((await runTurn(h, "turn one")).type, "done");
		assertRetryable(await runTurn(h, "turn two"));
		// The quota turn must not have touched the binding: turn three resumes.
		await runTurn(h, "turn three");
		assert.equal(h.seen.opts?.conversationId, "conv-a");
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("first-turn quota notice never stores a binding", async () => {
	const h = harness([{ outcome: QUOTA_OUTCOME }, { outcome: OK_CONV("conv-next") }]);
	try {
		assertRetryable(await runTurn(h, "first"));
		await runTurn(h, "second");
		assert.equal(h.seen.opts?.conversationId ?? null, null);
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("a normal OK reply still settles as done", async () => {
	const h = harness([{ outcome: OK_CONV("conv-ok") }]);
	try {
		assert.equal((await runTurn(h, "hello")).type, "done");
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

const LOOSE_NOTICE = "Daily quota reached for this model. Try again tomorrow.";
const THIRD_PARTY = "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 40h2m16s.";
const S1_NOTICE = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h41m42s.";
const TOOL_ACTIVITIES: DriverActivity[] = [
	{ type: "tool_start", name: "view_file", args: { file_path: "/tmp/x" } },
	{ type: "tool_done", name: "view_file", args: { file_path: "/tmp/x" }, output: "x" },
];
const AUTH_NOTICE = "⚠ Authentication required. Please run `agy acp --login` and retry.";

test("S3: loose notice after thinking activity is not reclassified", async () => {
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response: LOOSE_NOTICE }, activities: [{ type: "thought", tokens: 12 }] }]);
	try {
		assert.equal((await runTurn(h, "hello")).type, "done");
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("S3: loose notice after a tool activity is not reclassified", async () => {
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response: LOOSE_NOTICE }, activities: [{ type: "tool_start", name: "view_file", args: { file_path: "/tmp/x" } }] }]);
	try {
		assert.equal((await runTurn(h, "hello")).type, "done");
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("S1: Individual notice after thought activity is a retryable error keeping the reset", async () => {
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response: S1_NOTICE }, activities: [{ type: "thought", tokens: 12 }] }]);
	try {
		const t = await runTurn(h, "hello");
		assertRetryable(t);
		assert.match(t.message ?? "", /3h41m42s/);
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("S1: Individual notice after tool activity is a retryable error keeping the reset", async () => {
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response: S1_NOTICE }, activities: TOOL_ACTIVITIES }]);
	try {
		const t = await runTurn(h, "hello");
		assertRetryable(t);
		assert.match(t.message ?? "", /3h41m42s/);
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("S2: Third-party notice after tool activity is retryable", async () => {
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response: THIRD_PARTY }, activities: TOOL_ACTIVITIES }]);
	try {
		const t = await runTurn(h, "hello");
		assertRetryable(t);
		assert.match(t.message ?? "", /40h2m16s/);
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("S2: notice emitted as text after the last tool activity is detected despite earlier text", async () => {
	const response = `Let me check that file.${S1_NOTICE}`;
	const h = harness([
		{
			outcome: { ...QUOTA_OUTCOME, response },
			activities: [
				{ type: "text", delta: "Let me check that file." },
				...TOOL_ACTIVITIES,
				{ type: "text", delta: "⚠ Individual quota reached. " },
				{ type: "text", delta: "Please upgrade your subscription to increase your limits. Resets in 3h41m42s." },
			],
		},
	]);
	try {
		const t = await runTurn(h, "hello");
		assertRetryable(t);
		assert.match(t.message ?? "", /3h41m42s/);
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("S3: a normal answer after tool activity stays done", async () => {
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response: "The file contains x." }, activities: [...TOOL_ACTIVITIES, { type: "text", delta: "The file contains x." }] }]);
	try {
		assert.equal((await runTurn(h, "hello")).type, "done");
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("notice as text followed by a stray tool activity falls back to the full response", async () => {
	const h = harness([
		{
			outcome: { ...QUOTA_OUTCOME, response: S1_NOTICE },
			activities: [{ type: "text", delta: S1_NOTICE }, { type: "tool_done", name: "view_file", args: { file_path: "/tmp/x" }, output: "x" }],
		},
	]);
	try {
		const t = await runTurn(h, "hello");
		assertRetryable(t);
		assert.match(t.message ?? "", /3h41m42s/);
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("usage activity does not reset the post-activity text", async () => {
	const response = `Finished the edits.${S1_NOTICE}`;
	const h = harness([
		{
			outcome: { ...QUOTA_OUTCOME, response },
			activities: [
				{ type: "tool_done", name: "view_file", args: { file_path: "/tmp/x" }, output: "x" },
				{ type: "text", delta: S1_NOTICE },
				{ type: "usage", usage: { total_tokens: 42 } },
			],
		},
	]);
	try {
		const t = await runTurn(h, "hello");
		assertRetryable(t);
		assert.match(t.message ?? "", /3h41m42s/);
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("auth notice on a text-only turn settles as a fail-fast error", async () => {
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response: AUTH_NOTICE } }]);
	try {
		const t = await runTurn(h, "hello");
		assertFastFail(t);
		assert.match(t.message ?? "", /agy acp --login/);
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("auth notice after thinking activity settles as a fail-fast error", async () => {
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response: AUTH_NOTICE }, activities: [{ type: "thought", tokens: 12 }] }]);
	try {
		const t = await runTurn(h, "hello");
		assertFastFail(t);
		assert.match(t.message ?? "", /agy acp --login/);
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("auth notice after tool activity settles as a fail-fast error", async () => {
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response: AUTH_NOTICE }, activities: TOOL_ACTIVITIES }]);
	try {
		const t = await runTurn(h, "hello");
		assertFastFail(t);
		assert.match(t.message ?? "", /agy acp --login/);
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("an answer that merely mentions auth errors after tool activity stays done", async () => {
	const response = "I hit an authentication required error mid-task, retried once, and the job completed.";
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response }, activities: [...TOOL_ACTIVITIES, { type: "text", delta: response }] }]);
	try {
		assert.equal((await runTurn(h, "hello")).type, "done");
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("a work report starting with token expired after tool activity stays done", async () => {
	const response = "The token expired, so I refreshed it and reran the tests.";
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response }, activities: [...TOOL_ACTIVITIES, { type: "text", delta: response }] }]);
	try {
		assert.equal((await runTurn(h, "hello")).type, "done");
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("a work report starting with authentication required after tools stays done", async () => {
	const response = "Authentication required for that endpoint; I added middleware.";
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response }, activities: [...TOOL_ACTIVITIES, { type: "text", delta: response }] }]);
	try {
		assert.equal((await runTurn(h, "hello")).type, "done");
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

// Executor/backend failure notices (issue #50): transient agy errors settle as
// ⚠ notice text with end_turn, so they must reclassify as retryable pi errors
// (pi retry + provider failover), not successful replies.
const EXECUTOR_404 = "⚠ NOT_FOUND (code 404): Requested entity was not found.";
const EXECUTOR_503 = `⚠ agent executor error: generating and executing: request failed: Post "https://dailycloudcode-pa.googleapis.com/v1internal:generateContent": Service Unavailable`;

test("executor 404 notice on a text-only turn settles as a retryable error (issue #50)", async () => {
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response: EXECUTOR_404 } }]);
	try {
		assertRetryable(await runTurn(h, "hello"));
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("executor 503 notice after tool activity settles as a retryable error (issue #50)", async () => {
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response: EXECUTOR_503 }, activities: TOOL_ACTIVITIES }]);
	try {
		assertRetryable(await runTurn(h, "hello"));
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("executor 503 notice as the post-activity text run settles via tailText (issue #50)", async () => {
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response: EXECUTOR_503 }, activities: [...TOOL_ACTIVITIES, { type: "text", delta: EXECUTOR_503 }] }]);
	try {
		assertRetryable(await runTurn(h, "hello"));
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("a text-only ⚠ UNAUTHENTICATED grpc notice keeps the auth fail-fast path (ordering pin)", async () => {
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response: "⚠ UNAUTHENTICATED (code 401): Requested entity requires an authenticated session." } }]);
	try {
		const t = await runTurn(h, "hello");
		assertFastFail(t);
		assert.match(t.message ?? "", /agy acp --login/);
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("grpc 429 notice without quota copy falls to the backend notice path as retryable", async () => {
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response: "⚠ RESOURCE_EXHAUSTED (code 429): The backend reported capacity exhaustion." } }]);
	try {
		assertRetryable(await runTurn(h, "hello"));
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("a ⚠ Warning answer after tool activity stays done", async () => {
	const response = "⚠ Warning: this will delete files in the target directory. Continue?";
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response }, activities: [...TOOL_ACTIVITIES, { type: "text", delta: response }] }]);
	try {
		assert.equal((await runTurn(h, "hello")).type, "done");
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("aborted outcome with notice text is not reclassified", async () => {
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, aborted: true } }]);
	try {
		const t = await runTurn(h, "hello");
		// An abort arrives as an error event with reason "aborted" (finalize).
		assert.equal(t.type, "error");
		assert.equal(t.reason, "aborted");
		assert.equal(t.message, "Operation aborted");
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

// Issue #61: after a quota settle, pi's retry loop re-dispatches the same
// model. The memo must fail those attempts instantly with the identical
// retryable wording, without spawning agy again.
const PRO_MODEL: Model<Api> = { ...model, id: "gemini-pro", name: "Gemini 3.6 Pro" };

function assertMemoMessage(terminal: Terminal): void {
	assertRetryable(terminal);
	assert.match(terminal.message ?? "", /^agy rate limit \(ResourceExhausted\): Antigravity quota exhausted; resets in /);
	assert.match(terminal.message ?? "", /restart pi to force a fresh attempt/);
}

test("quota settle memoizes the model: the next attempt fails without a driver call (issue #61)", async () => {
	const h = harness([{ outcome: QUOTA_OUTCOME }]);
	try {
		assertRetryable(await runTurn(h, "turn one"));
		assert.equal(h.callCount(), 1);
		assertMemoMessage(await runTurn(h, "turn two"));
		assert.equal(h.callCount(), 1);
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("memo is keyed per model: another model still reaches the driver (issue #61)", async () => {
	const h = harness([{ outcome: QUOTA_OUTCOME }, { outcome: OK_CONV("conv-pro") }]);
	try {
		assertRetryable(await runTurn(h, "turn one"));
		assert.equal((await runTurn(h, "turn two", PRO_MODEL)).type, "done");
		assert.equal(h.callCount(), 2);
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("a quota notice without a reset clause does not arm the memo (issue #61)", async () => {
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response: "Daily quota reached for this model. Try again tomorrow." } }, { outcome: OK_CONV("conv-next") }]);
	try {
		assertRetryable(await runTurn(h, "turn one"));
		assert.equal((await runTurn(h, "turn two")).type, "done");
		assert.equal(h.callCount(), 2);
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("a text-only loose notice without the agy signature settles as an error but never arms (issue #61)", async () => {
	const h = harness([{ outcome: { ...QUOTA_OUTCOME, response: "Quota reached for this model. Resets in 40h0m0s." } }, { outcome: OK_CONV("conv-next") }]);
	try {
		assertRetryable(await runTurn(h, "turn one"));
		assert.equal((await runTurn(h, "turn two")).type, "done");
		assert.equal(h.callCount(), 2);
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("a pending park bypasses the memo: the next dispatch reaches agy (issue #61)", async () => {
	const h = harness([{ outcome: OK_CONV("conv-live") }]);
	try {
		quotaMemoArm("gemini-flash", "40h");
		h.roundTrips.track("call-1", "bash");
		assert.equal((await runTurn(h, "next prompt")).type, "done");
		assert.equal(h.callCount(), 1);
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});

test("the memo expires: the model reaches agy again after the reset window (issue #61)", async () => {
	const h = harness([{ outcome: QUOTA_OUTCOME }, { outcome: OK_CONV("conv-after") }]);
	try {
		assertRetryable(await runTurn(h, "turn one"));
		assertMemoMessage(await runTurn(h, "turn two"));
		assert.equal(h.callCount(), 1);
		vi.useFakeTimers();
		vi.setSystemTime(Date.now() + 154 * 60 * 60 * 1000);
		try {
			assert.equal((await runTurn(h, "turn three")).type, "done");
			assert.equal(h.callCount(), 2);
		} finally {
			vi.useRealTimers();
		}
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
	}
});
