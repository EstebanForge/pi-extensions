// Provider wiring for sync handoff mode (opt-in via AGY_HANDOFF=sync):
//
//   1. Sync dispatch shape: fresh conversations ride a gate-open prompt with
//      no context block and no digest fallback; warm conversations ride the
//      owed delta as the framed history block.
//   2. The sync settle persists the zeroed record (lastMessageCount 0, sync
//      snapshot, no digest watermark fields) and never emits digest events.
//   3. Digest mode stays byte-identical: no AGY_HANDOFF means the digest
//      flow, and stream-json never syncs even when the env asks for it.
//   4. The churn gate: a session latched digestFallback runs the digest flow
//      again, and three consecutive warm-session rebuilds latch it.
//
// Harness mirrors tests/provider-fallback.test.ts (fake driver + real store).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";
import {
	normalizeContext,
	type Api,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import { ToolRoundTrips, createStreamSimple, SYSTEM_PROMPT_PREAMBLE, SYSTEM_PROMPT_UPDATE_PREAMBLE, hashSysPrompt } from "../src/provider.ts";
import { SessionStore } from "../src/sessions.ts";
import { measurePromptFrame, OUTBOUND_FRAME_BUDGET_BYTES } from "../src/acp/frame-pack.ts";
import type { StreamDriver, DriverTurnRequest } from "../src/driver.ts";
import type { DriverActivity, TurnHandle, TurnOutcome } from "../src/driver-types.ts";

const SYS = "You are pi. Follow AGENTS.md.";

const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const fakeAgentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sync-home-"));
process.env.PI_CODING_AGENT_DIR = path.join(fakeAgentRoot, ".pi", "agent");
afterAll(() => {
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	fs.rmSync(fakeAgentRoot, { recursive: true, force: true });
});

const model: Model<Api> = {
	id: "gemini-flash",
	name: "Gemini 3.8 Flash",
	api: "agy-bridge" as Api,
	provider: "antigravity",
	baseUrl: "agy-bridge://antigravity",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function user(content: string, ts = 1000): Message {
	return { role: "user", content, timestamp: ts };
}

function foreignUser(content: string, ts: number): Message {
	return { role: "user", content, timestamp: ts };
}

function ownTurn(text: string, ts = 2000): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "agy-bridge" as never,
		provider: "antigravity",
		model: model.id,
		usage: zeroUsage(),
		stopReason: "stop",
		timestamp: ts,
	};
}

interface TurnScript {
	conversationId: string;
	response?: string;
	activities?: DriverActivity[];
	/** When set, the turn resolves as a failed outcome (ERROR, terminal). */
	failure?: string;
	/** The failure is a clean idle-stall cancel (deadline "stall", issue #91). */
	stalled?: boolean;
	/** Fire onSessionLoadFailed (ignore its rebuild input) before resolving. */
	fireLoadFail?: boolean;
	/** When set, the turn parks on a bridge tool call so the next pass runs as a live continuation. */
	parkCall?: { id: string; name: string; args?: Record<string, unknown> };
}

function makeFakeDriver(
	scripts: TurnScript[],
	requests: DriverTurnRequest[],
	roundTripsRef: { current?: ToolRoundTrips },
): StreamDriver {
	let idx = 0;
	let parkedHandle: TurnHandle | null = null;
	let lastConv: string | undefined;
	const driver = {
		get activeHandle() {
			return parkedHandle;
		},
		kickIdle: () => {},
		// Production reentry() is repeatable (returns the live handle without
		// clearing it): the steer-carry probe and the continuation branch both
		// consult it in one pass.
		reentry: () => parkedHandle,
		snapshot: () => ({ state: "ready", conversationId: lastConv, stats: {} }),
		run: async (opts: DriverTurnRequest) => {
			requests.push(opts);
			const script = scripts[Math.min(idx, scripts.length - 1)]!;
			idx += 1;
			lastConv = script.conversationId;
			if (script.fireLoadFail) opts.onSessionLoadFailed?.({ sessionId: script.conversationId, error: "session/load failed (fake)" });
			const outcome: TurnOutcome = script.failure
				? {
						status: "ERROR",
						response: "",
						finished: true,
						aborted: false,
						conversationId: script.conversationId,
						modelOutputSeen: false,
						sawResult: true,
						promptAttempted: true,
						promptTerminal: true,
						...(script.stalled ? { deadline: "stall" as const } : {}),
						error: script.failure,
					}
				: {
						status: "OK",
						response: script.response ?? "ok",
						finished: true,
						aborted: false,
						conversationId: script.conversationId,
						modelOutputSeen: true,
						sawResult: true,
						promptAttempted: true,
						promptTerminal: true,
					};
			const activities = [...(script.activities ?? [])];
			const external: DriverActivity[] = [];
			const handle: TurnHandle = {
				id: `fake-turn-${idx}`,
				outcome: Promise.resolve(outcome),
				next: async () => external.shift() ?? activities.shift() ?? null,
				pushExternal: (ev: DriverActivity) => {
					external.push(ev);
				},
			} as unknown as TurnHandle;
			if (script.parkCall) {
				parkedHandle = handle;
				const { id, name, args } = script.parkCall;
				void roundTripsRef.current?.onToolCall(id, name, args ?? {}, new AbortController().signal);
			}
			return handle;
		},
	};
	return driver as unknown as StreamDriver;
}

function withEnv(values: Record<string, string>, fn: () => Promise<void>): Promise<void> {
	const prev: Record<string, string | undefined> = {};
	for (const [k, v] of Object.entries(values)) {
		prev[k] = process.env[k];
		process.env[k] = v;
	}
	return fn().finally(() => {
		for (const [k, v] of Object.entries(prev)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});
}

interface Harness {
	requests: DriverTurnRequest[];
	logs: Array<{ event: string; data?: unknown; level?: string }>;
	store: SessionStore;
	dir: string;
	engine: "acp" | "stream-json";
	roundTrips: ToolRoundTrips;
}

function harness(scripts: TurnScript[], engine: "acp" | "stream-json" = "acp"): Harness {
	const requests: DriverTurnRequest[] = [];
	const logs: Harness["logs"] = [];
	const roundTripsRef: { current?: ToolRoundTrips } = {};
	const driver = makeFakeDriver(scripts, requests, roundTripsRef);
	const roundTrips = new ToolRoundTrips(driver);
	roundTripsRef.current = roundTrips;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sync-"));
	const store = new SessionStore(path.join(dir, "sessions.json"));
	const streamSimple = createStreamSimple({
		entries: [{ id: model.id, full: "gemini-3.8-flash" }],
		store,
		driver,
		...(engine === "acp" ? { acpDriver: driver, engine } : { engine }),
		roundTrips,
		log: (event, data, level) => logs.push({ event, data, level }),
	});
	const h: Harness = { requests, logs, store, dir, engine, roundTrips };
	(h as Harness & { stream: unknown }).stream = streamSimple;
	return h;
}

async function runTurn(h: Harness, messages: Message[], systemPrompt?: string): Promise<void> {
	const streamFn = (h as Harness & { stream: ReturnType<typeof createStreamSimple> }).stream;
	const ctx: TranscriptContext = normalizeContext({ systemPrompt, messages });
	const stream = streamFn(model, ctx, { cwd: h.dir, sessionId: "s-1" } as unknown as SimpleStreamOptions);
	for await (const ev of stream) void ev;
}

async function readRecord(h: Harness): Promise<Record<string, unknown>> {
	await h.store.flush();
	const raw = fs.readFileSync(path.join(h.dir, "sessions.json"), "utf8");
	const all = JSON.parse(raw) as Record<string, Record<string, unknown>>;
	const key = Object.keys(all)[0]!;
	return all[key] as Record<string, unknown>;
}

function cleanup(h: Harness): void {
	fs.rmSync(h.dir, { recursive: true, force: true });
}

const promptText = (req: DriverTurnRequest | undefined): string =>
	(req?.prompt ?? "");

test("sync mode: fresh conversation dispatches gate-open prompt without a context block", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const h = harness([{ conversationId: "conv-1" }]);
		try {
			await runTurn(h, [user("first task", 1)], SYS);
			const req = h.requests[0];
			assert.ok(req, "the turn dispatched");
			assert.equal(req.conversationId, null, "a fresh sync conversation binds nothing");
			assert.ok(promptText(req).includes("first task"), "the user run is the prompt");
			assert.equal(req.contextBlock, undefined, "no history exists on the first turn");
			assert.equal(req.fallback, undefined, "sync builds no digest fallback");
			assert.ok(h.logs.some((l) => l.event === "sync-plan"), "the sync plan is logged");
			assert.ok(!h.logs.some((l) => l.event === "digest"), "digest telemetry stays silent");
			const record = await readRecord(h);
			assert.equal(record.conversationId, "conv-1");
			assert.equal(record.lastMessageCount, 0, "the zeroed persist contract");
			assert.ok(record.sync && typeof record.sync === "object", "the sync snapshot persists");
			assert.equal(record.digestBoundary, undefined, "no digest watermark on sync records");
		} finally {
			cleanup(h);
		}
	});
});

test("sync mode: warm conversation re-binds and ships the foreign delta as history", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const h = harness([
			{ conversationId: "conv-1", response: "gamma-turn", activities: [{ type: "text", delta: "gamma-turn" } as DriverActivity] },
			{ conversationId: "conv-1" },
		]);
		try {
			// turn 1: [a] settles; turn 2 grows a foreign-provider exchange
			await runTurn(h, [user("alpha-root", 1)], SYS);
			await runTurn(
				h,
				[user("alpha-root", 1), ownTurn("gamma-turn", 2), foreignUser("from other agent", 3), ownTurn("foreign reply", 4), user("b", 5)],
				SYS,
			);
			assert.equal(h.requests.length, 2);
			const warm = h.requests[1]!;
			assert.equal(warm.conversationId, "conv-1", "the warm session re-binds");
			assert.ok(!promptText(warm).includes(SYS), "gate stays closed on a warm conversation");
			const block = warm.contextBlock as { uri: string; text: string } | undefined;
			assert.ok(block, "the owed delta ships as the history block");
			assert.equal(block.uri, "urn:pi-bridge:history:v1");
			assert.ok(block.text.includes("from other agent"), "the foreign exchange is the delta");
			assert.ok(!block.text.includes("alpha-root"), "checkpoint-covered history stays out");
			assert.ok(!block.text.includes("gamma-turn"), "the echoed assistant absorbed into the checkpoint");
		} finally {
			cleanup(h);
		}
	});
});

test("sync mode: a changed prompt on a warm conversation ships one update block (issue #45)", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const SYS2 = "You are pi in plan mode. Read-only until the plan is approved.";
		const h = harness([{ conversationId: "conv-1" }, { conversationId: "conv-1" }]);
		try {
			await runTurn(h, [user("alpha-root", 1)], SYS);
			await runTurn(
				h,
				[user("alpha-root", 1), ownTurn("gamma-turn", 2), user("b", 3)],
				SYS2,
			);
			const warm = h.requests[1]!;
			const text = promptText(warm);
			assert.ok(text.startsWith(SYSTEM_PROMPT_UPDATE_PREAMBLE), "the update block leads the warm prompt");
			assert.ok(text.includes(SYS2));
			assert.ok(!text.includes(SYSTEM_PROMPT_PREAMBLE), "the fresh preamble never rides an update");
			const block = warm.contextBlock as { uri: string; text: string } | undefined;
			assert.ok(block, "the history delta still ships beside the update");
			await h.store.flush();
			const record = await readRecord(h);
			assert.equal(record.systemPromptUpdates, 1, "the settle claims the update");
		} finally {
			cleanup(h);
		}
	});
});

test("sync mode: a load failure re-plans the prompt claim for the fresh conversation", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const SYS2 = "You are pi in plan mode. Read-only until the plan is approved.";
		const h = harness([
			{ conversationId: "conv-1", response: "gamma-turn", activities: [{ type: "text", delta: "gamma-turn" } as DriverActivity] },
			{ conversationId: "conv-2", fireLoadFail: true },
		]);
		try {
			await runTurn(h, [user("alpha-root", 1)], SYS);
			// A warm continue with a changed prompt plans an update ship, but
			// session/load dies: the swap dispatch is a fresh ship into conv-2
			// and the settle must claim THAT plan. Keeping the bound plan would
			// land the dead binding's update claim on the new conversation.
			await runTurn(h, [user("alpha-root", 1), ownTurn("gamma-turn", 2), user("b", 3)], SYS2);
			assert.equal(h.requests.length, 2, "one dispatch per turn (the fake ignores the swap input)");
			const settle = h.logs.find((l) => l.event === "sync-settle");
			assert.ok(settle, "the re-armed settle ran");
			await h.store.flush();
			const record = await readRecord(h);
			assert.equal(record.conversationId, "conv-2");
			assert.equal(record.systemPromptHash, hashSysPrompt(SYS2), "the settle claims the swap plan's hash");
			assert.equal(record.systemPromptUpdates, 0, "the dead binding's update claim never lands");
		} finally {
			cleanup(h);
		}
	});
});

test("sync mode: a rebuild (branch) reopens with the fresh preamble and the new prompt", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const SYS2 = "You are pi in plan mode. Read-only until the plan is approved.";
		const h = harness([{ conversationId: "conv-1" }, { conversationId: "conv-2" }]);
		try {
			await runTurn(h, [user("alpha-root", 1)], SYS);
			// A different root message moves the checkpoint prefix: rebuild into a
			// fresh conversation carrying the whole history.
			await runTurn(h, [user("branched-root", 1), user("b", 2)], SYS2);
			const rebuilt = h.requests[1]!;
			assert.ok(promptText(rebuilt).startsWith(SYSTEM_PROMPT_PREAMBLE), "a rebuild ships the fresh block");
			assert.ok(promptText(rebuilt).includes(SYS2));
			assert.ok(!promptText(rebuilt).includes(SYSTEM_PROMPT_UPDATE_PREAMBLE));
			await h.store.flush();
			const record = await readRecord(h);
			assert.equal(record.conversationId, "conv-2");
			assert.equal(record.systemPromptUpdates, 0, "a fresh conversation resets the update count");
		} finally {
			cleanup(h);
		}
	});
});

test("digest mode stays the default and writes the digest watermark", async () => {
	await withEnv({}, async () => {
		const h = harness([{ conversationId: "conv-1" }]);
		try {
			await runTurn(h, [user("first task", 1)], SYS);
			assert.ok(h.logs.some((l) => l.event === "digest"), "the digest telemetry runs");
			assert.ok(!h.logs.some((l) => l.event === "sync-plan"), "no sync plan is logged");
			const record = await readRecord(h);
			// the system prompt rides context.messages as a message, so the
			// digest watermark counts it: [system, user] = 2
			assert.equal(record.lastMessageCount, 2, "the digest watermark advances");
			assert.equal(record.sync, undefined, "no sync snapshot on digest records");
		} finally {
			cleanup(h);
		}
	});
});

test("stream-json never syncs even when AGY_HANDOFF=sync", async () => {
	await withEnv({ AGY_HANDOFF: "sync" }, async () => {
		const h = harness([{ conversationId: "conv-1" }], "stream-json");
		try {
			await runTurn(h, [user("first task", 1)], SYS);
			assert.ok(h.logs.some((l) => l.event === "digest"), "the digest flow ran");
			assert.ok(!h.logs.some((l) => l.event === "sync-plan"), "sync stays off on stream-json");
		} finally {
			cleanup(h);
		}
	});
});

test("a digestFallback latch forces the digest flow back on", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const h = harness([{ conversationId: "conv-d" }]);
		try {
			// Seed a warm record whose sync state carries the churn latch.
			await h.store.set("sid:s-1@acp", {
				conversationId: "conv-old",
				lastStepIdx: -1,
				lastMessageCount: 0,
				sync: { version: 1, epoch: 4, digestFallback: true },
			});
			await h.store.flush();
			await runTurn(h, [user("first task", 1)], SYS);
			assert.ok(h.logs.some((l) => l.event === "digest"), "the digest flow ran");
			assert.ok(!h.logs.some((l) => l.event === "sync-plan"), "the latch excludes sync");
			const req = h.requests[0]!;
			assert.equal(req.conversationId, "conv-old", "digest reuses the stored binding");
		} finally {
			cleanup(h);
		}
	});
});

test("three consecutive warm-session rebuilds latch digestFallback", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const h = harness([
			{ conversationId: "conv-1" },
			{ conversationId: "conv-2" },
			{ conversationId: "conv-3" },
			{ conversationId: "conv-3" },
		]);
		try {
			// Seed a warm record whose checkpoint matches NOTHING (simulating
			// per-turn context-hook rewrites), then rewrite the transcript's
			// first message text before every turn so every plan rebuilds.
			await h.store.set("sid:s-1@acp", {
				conversationId: "conv-0",
				lastStepIdx: -1,
				lastMessageCount: 0,
				sync: {
					version: 1,
					epoch: 0,
					checkpoint: { entryCount: 1, hash: "0".repeat(64) },
				},
			});
			await h.store.flush();
			for (let i = 1; i <= 3; i++) {
				await runTurn(h, [user(`rewritten ${i}`, 1)], SYS);
			}
			const latched = await readRecord(h);
			const syncState = latched.sync as { digestFallback?: boolean } | undefined;
			assert.equal(syncState?.digestFallback, true, "the churn gate latched after three rebuilds");
			assert.ok(!h.logs.some((l) => l.event === "digest"), "the first three turns stayed on sync");
			// The next turn falls back to digest, reusing the stored binding
			// (a mismatched id would hit the binding-diff delete instead).
			await runTurn(h, [user("rewritten 4", 1), ownTurn("x", 2), user("after", 3)], SYS);
			assert.ok(h.logs.some((l) => l.event === "digest"), "the fourth turn ran the digest flow");
			// The latch must survive the digest settle, or the gate re-opens on
			// the following turn and the session alternates rebuild/digest.
			const afterDigest = await readRecord(h);
			const latch = (afterDigest.sync as { digestFallback?: boolean } | undefined)?.digestFallback;
			assert.equal(latch, true, "the latch survives the digest turn");
		} finally {
			cleanup(h);
		}
	});
});

test("failure-induced rebuilds never latch the churn gate", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const h = harness([
			{ conversationId: "conv-1" },
			{ conversationId: "conv-e", failure: "boom" },
			{ conversationId: "conv-e", failure: "boom" },
			{ conversationId: "conv-e", failure: "boom" },
			{ conversationId: "conv-5" },
		]);
		try {
			// Turn 1 confirms a checkpoint; turn 2 continues warm but fails
			// (unconfirmed-turn invalidation); turns 3-4 rebuild over the
			// invalidReason. Those are failure-induced rebuilds: they must
			// never count toward the churn latch, or three transient errors
			// would pin the session to digest for its lifetime.
			for (let i = 1; i <= 5; i++) {
				await runTurn(h, [user("stable task", 1)], SYS);
			}
			assert.ok(!h.logs.some((l) => l.event === "sync-churn-fallback"), "no churn latch from failures");
			const plans = h.logs.filter((l) => l.event === "sync-plan");
			assert.equal(plans.length, 5, "every turn stayed on sync");
			const lastReq = h.requests[4]!;
			assert.equal(lastReq.conversationId, null, "the fifth turn still rebuilt fresh over the invalid state");
		} finally {
			cleanup(h);
		}
	});
});

test("a load failure re-arms and settles terminal on the fresh conversation", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const h = harness([{ conversationId: "conv-fresh", fireLoadFail: true }]);
		try {
			// The hook re-plans as a rebuild; the provider must re-arm the
			// settle (bound+dispatching) or the settle finds a non-settleable
			// coordinator and forces a second full rebuild next turn.
			await runTurn(h, [user("only task", 1)], SYS);
			const settle = h.logs.find((l) => l.event === "sync-settle");
			assert.equal((settle?.data as { settled?: string } | undefined)?.settled, "terminal", "the re-armed settle terminalized");
			const rec = await readRecord(h);
			assert.equal(rec.conversationId, "conv-fresh", "the fresh conversation was adopted");
			assert.ok((rec.sync as { checkpoint?: unknown } | undefined)?.checkpoint, "the fresh conversation was checkpointed");
		} finally {
			cleanup(h);
		}
	});
});

test("an over-budget history falls back to digest and latches instead of failing dispatch (issue #66)", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "off" }, async () => {
		const h = harness([{ conversationId: "conv-x" }]);
		try {
			await runTurn(h, [user("y".repeat(3 * 1024 * 1024 + 4000), 1), ownTurn("r", 2), user("question", 3)], "");
			assert.equal(h.requests.length, 1, "turn fell back to digest and dispatched");
			assert.ok(!h.logs.some((l) => l.event === "turn-error"), "no dispatch-failed error logged");
			assert.ok(h.logs.some((l) => l.event === "sync-budget-fallback" && l.level === "warn"), "logged sync-budget-fallback");
		} finally {
			cleanup(h);
		}
	});
});

test("an over-budget history fails visibly when digest is off instead of dropping history (issue #66)", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "off", AGY_DIGEST: "off" }, async () => {
		const h = harness([{ conversationId: "conv-x" }]);
		try {
			await runTurn(h, [user("y".repeat(3 * 1024 * 1024 + 4000), 1), ownTurn("r", 2), user("question", 3)], "");
			assert.equal(h.requests.length, 0, "did not fall back and drop history when digest is off");
			const terr = h.logs.find((l) => l.event === "turn-error");
			assert.ok(terr && (terr.data as { reason?: string })?.reason === "dispatch-failed", "logged dispatch-failed");
			assert.ok(String((terr.data as { error?: string })?.error).includes("prompt is too long:"), "surfaces OutboundFrameBudgetError");
			assert.ok(!h.logs.some((l) => l.event === "sync-budget-fallback"), "did not log sync-budget-fallback");
		} finally {
			cleanup(h);
		}
	});
});

test("an over-sized current prompt fails the dispatch with the budget refusal", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "off" }, async () => {
		// A lone oversized user message is CURRENT INPUT (no framed history);
		// inputFor counts the prompt bytes too and must refuse the same way.
		const h = harness([{ conversationId: "conv-x" }]);
		try {
			await runTurn(h, [user("y".repeat(3 * 1024 * 1024 + 4000), 1)], "");
			const terr = h.logs.find((l) => l.event === "turn-error");
			assert.ok(terr && (terr.data as { reason?: string })?.reason === "dispatch-failed", "the dispatch failure logged");
			assert.ok(String((terr.data as { error?: string })?.error).includes("outbound frame budget"), "the refusal names the budget");
			assert.ok(!h.requests.length, "the oversized frame never reached the driver");
		} finally {
			cleanup(h);
		}
	});
});

function toolUseTurn(callId: string, name: string, ts = 4000): Message {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: callId, name, arguments: {} }],
		api: "agy-bridge" as never,
		provider: "antigravity",
		model: model.id,
		usage: zeroUsage(),
		stopReason: "toolUse",
		timestamp: ts,
	} as unknown as Message;
}

function toolResultMsg(callId: string, toolName: string, text: string, ts = 5000): Message {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: ts,
	} as unknown as Message;
}

test("sync continuation: prefix trimmed mid-turn invalidates instead of checkpointing stale conversation", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const h = harness([
			{ conversationId: "conv-1", response: "saw alpha" },
			{ conversationId: "conv-1", response: "saw beta", parkCall: { id: "c1", name: "read", args: { path: "beta.txt" } } },
			{ conversationId: "conv-2", response: "fresh answer" },
		]);
		try {
			// Turn 1 establishes a warm sync session on conv-1.
			await runTurn(h, [user("read alpha", 1)], SYS);
			// Turn 2 parks on a bridge tool call (read beta.txt) inside conv-1.
			await runTurn(h, [user("read alpha", 1), ownTurn("saw alpha", 2), user("read beta", 3)], SYS);

			// Before the continuation settles, a context-paging extension trims
			// Turn 1 out of context.messages and inserts a paging notice.
			const trimmedContinuation: Message[] = [
				user("[Context paging notice: older turns evicted]", 3500),
				user("read beta", 3),
				toolUseTurn("c1", "read", 4000),
				toolResultMsg("c1", "read", "beta contents", 5000),
			];
			await runTurn(h, trimmedContinuation, SYS);

			const settles = h.logs.filter((l) => l.event === "sync-settle");
			const contSettle = settles[settles.length - 1]?.data as { settled?: string; reason?: string } | undefined;
			assert.equal(contSettle?.settled, "invalidated", "diverged continuation must invalidate, not terminalize");
			assert.equal(contSettle?.reason, "changed-inflight-prefix");

			const recAfterCont = await readRecord(h);
			assert.equal(
				(recAfterCont.sync as { invalidReason?: string } | undefined)?.invalidReason,
				"changed-inflight-prefix",
				"invalidReason persists for the next user turn",
			);

			// Turn 3 must rebuild a fresh ACP conversation from the trimmed
			// transcript instead of continuing warm on the stale conv-1.
			await runTurn(h, [...trimmedContinuation, ownTurn("saw beta", 6000), user("next question", 7000)], SYS);

			assert.equal(h.requests.length, 3, "turn 3 dispatched a fresh run");
			const turn3Req = h.requests[2]!;
			assert.equal(turn3Req.conversationId, null, "turn 3 rebuilt a fresh conversation");
			assert.ok(turn3Req.contextBlock?.text.includes("read beta"), "trimmed history includes beta turn");
			assert.ok(!turn3Req.contextBlock?.text.includes("read alpha"), "evicted alpha turn is absent from rebuilt history");
			assert.ok(!h.logs.some((l) => l.event === "sync-churn-fallback"), "changed-inflight-prefix does not trip churn gate");

			const recAfterTurn3 = await readRecord(h);
			assert.equal(recAfterTurn3.conversationId, "conv-2", "session adopted the rebuilt conversation");
		} finally {
			cleanup(h);
		}
	});
});

test("sync continuation: intact prefix still settles terminal and continues warm", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const h = harness([
			{ conversationId: "conv-1", response: "saw alpha" },
			{ conversationId: "conv-1", response: "saw beta", parkCall: { id: "c1", name: "read", args: { path: "beta.txt" } } },
			{ conversationId: "conv-1", response: "warm answer" },
		]);
		try {
			await runTurn(h, [user("read alpha", 1)], SYS);
			await runTurn(h, [user("read alpha", 1), ownTurn("saw alpha", 2), user("read beta", 3)], SYS);

			const intactContinuation: Message[] = [
				user("read alpha", 1),
				ownTurn("saw alpha", 2),
				user("read beta", 3),
				toolUseTurn("c1", "read", 4000),
				toolResultMsg("c1", "read", "beta contents", 5000),
			];
			await runTurn(h, intactContinuation, SYS);

			const settles = h.logs.filter((l) => l.event === "sync-settle");
			const contSettle = settles[settles.length - 1]?.data as { settled?: string } | undefined;
			assert.equal(contSettle?.settled, "terminal", "intact continuation settles terminal");

			await runTurn(h, [...intactContinuation, ownTurn("saw beta", 6000), user("next question", 7000)], SYS);

			assert.equal(h.requests.length, 3);
			assert.equal(h.requests[2]!.conversationId, "conv-1", "turn 3 continues warm on conv-1");
		} finally {
			cleanup(h);
		}
	});
});

test("sync continuation: a mid-park steer still settles terminal and stays warm", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const h = harness([
			{ conversationId: "conv-1", response: "saw alpha" },
			{ conversationId: "conv-1", response: "saw beta", parkCall: { id: "c1", name: "read", args: { path: "beta.txt" } } },
			{ conversationId: "conv-1", response: "steered answer" },
		]);
		try {
			await runTurn(h, [user("read alpha", 1)], SYS);
			await runTurn(h, [user("read alpha", 1), ownTurn("saw alpha", 2), user("read beta", 3)], SYS);

			// A steer typed mid-park lands right after the tool result (pi's
			// steering poll) and the steering carrier delivered it into the
			// same conversation, so a new-user-during-turn plan is not
			// divergence: settlement must stay terminal and warm.
			const steeredContinuation: Message[] = [
				user("read alpha", 1),
				ownTurn("saw alpha", 2),
				user("read beta", 3),
				toolUseTurn("c1", "read", 4000),
				toolResultMsg("c1", "read", "beta contents", 5000),
				user("also read gamma", 5200),
			];
			await runTurn(h, steeredContinuation, SYS);

			const settles = h.logs.filter((l) => l.event === "sync-settle");
			const contSettle = settles[settles.length - 1]?.data as { settled?: string; reason?: string } | undefined;
			assert.equal(contSettle?.settled, "terminal", "steered continuation must stay terminal, not invalidate");

			const recAfterCont = await readRecord(h);
			assert.equal(recAfterCont.conversationId, "conv-1", "steered continuation keeps the conversation binding");
			assert.equal((recAfterCont.sync as { invalidReason?: string } | undefined)?.invalidReason, undefined, "no invalidation is persisted");

			await runTurn(h, [...steeredContinuation, ownTurn("steered answer", 6000), user("next question", 7000)], SYS);

			assert.equal(h.requests.length, 3);
			assert.equal(h.requests[2]!.conversationId, "conv-1", "turn 3 continues warm on conv-1 after the steer");
		} finally {
			cleanup(h);
		}
	});
});

test("sync mode: an image-heavy history packs under the frame budget instead of failing", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "off" }, async () => {
		const h = harness([{ conversationId: "conv-1" }]);
		const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pack-stage-"));
		const prevTmpdir = process.env.TMPDIR;
		process.env.TMPDIR = stageRoot;
		try {
			const messages: Message[] = [];
			for (let i = 0; i < 15; i++) {
				messages.push({
					role: "user",
					content: [{ type: "image", data: Buffer.alloc(300 * 1024, i + 1).toString("base64"), mimeType: "image/png" }],
					timestamp: i + 1,
				} as Message);
				messages.push(ownTurn(`r${i}`, i + 2));
			}
			messages.push(user("question", 9000));
			await runTurn(h, messages, "");
			const req = h.requests[0];
			assert.ok(req, "the turn dispatched instead of refusing on the budget");
			assert.ok(
				measurePromptFrame({ prompt: req.prompt, images: req.images, contextBlock: req.contextBlock }) <= OUTBOUND_FRAME_BUDGET_BYTES,
				"the dispatched frame fits the budget",
			);
			assert.ok((req.images?.length ?? 0) > 0, "the newest screenshots still ride inline");
			assert.ok(req.contextBlock?.text.includes("stagedPath"), "offloaded history images point at their staged file");
			assert.ok(!h.logs.some((l) => l.event === "turn-error"), "no budget refusal was logged");
		} finally {
			if (prevTmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = prevTmpdir;
			fs.rmSync(stageRoot, { recursive: true, force: true });
			cleanup(h);
		}
	});
});

test("sync mode: text-only rebuild over 3 MiB falls back to digest, latches, and skips sync next turn (issue #66)", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "off" }, async () => {
		const h = harness([{ conversationId: "conv-1" }, { conversationId: "conv-2" }]);
		try {
			// Build a text-only transcript whose sync rebuild exceeds OUTBOUND_FRAME_BUDGET_BYTES (3 MiB).
			const bigText = "x".repeat(400_000);
			const messages: Message[] = [];
			for (let i = 0; i < 9; i++) {
				messages.push(user(`turn ${i}: ${bigText}`, i * 2 + 1));
				messages.push(ownTurn(`reply ${i}: ${bigText}`, i * 2 + 2));
			}
			messages.push(user("wake up after preempt", 10_000));

			await runTurn(h, messages, "");

			// Turn 1 should have fallen back to digest (fresh) instead of erroring.
			assert.equal(h.requests.length, 1, "turn 1 dispatched via digest fallback");
			assert.equal(h.requests[0]!.conversationId, null, "rebuild fallback treats conversation as fresh");
			assert.ok(!h.logs.some((l) => l.event === "turn-error"), "no turn-error on sync budget fallback");
			assert.ok(
				h.logs.some((l) => l.event === "sync-budget-fallback" && l.level === "warn"),
				"logs sync-budget-fallback at warn",
			);

			const rec = await readRecord(h);
			assert.equal((rec.sync as { digestFallback?: boolean } | undefined)?.digestFallback, true, "digestFallback latch persisted");

			// Turn 2 must skip sync altogether and run on digest.
			await runTurn(h, [...messages, ownTurn("ok", 10_001), user("next", 10_002)], "");
			assert.equal(h.requests.length, 2, "turn 2 dispatched");
			assert.equal(
				h.logs.filter((l) => l.event === "sync-plan").length,
				1,
				"turn 2 skipped sync-plan because digestFallback is latched",
			);
		} finally {
			cleanup(h);
		}
	});
});

test("sync mode: onSessionLoadFailed over 3 MiB returns a digest-shaped swap prompt instead of throwing (issue #66)", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "off" }, async () => {
		const h = harness([{ conversationId: "conv-2", fireLoadFail: true }]);
		try {
			const bigText = "y".repeat(400_000);
			const messages: Message[] = [];
			for (let i = 0; i < 9; i++) {
				messages.push(user(`turn ${i}: ${bigText}`, i * 2 + 1));
				messages.push(ownTurn(`reply ${i}: ${bigText}`, i * 2 + 2));
			}
			const { sessionKey } = await import("../src/provider.ts");
			const { AcpHistorySync } = await import("../src/acp/history-sync.ts");
			const key = sessionKey({ sessionId: "s-1" } as unknown as SimpleStreamOptions, h.dir, "acp");
			const seedTurn = new AcpHistorySync(messages, undefined, {});
			seedTurn.bound(key);
			seedTurn.dispatching();
			seedTurn.terminal(messages, ownTurn("ok", 9999), "conv-1");
			const recSeed = seedTurn.record();
			h.store.set(key, { ...recSeed, conversationId: recSeed.conversationId! });

			await runTurn(h, [...messages, user("small delta", 10_000)], "");

			assert.equal(h.requests.length, 1, "warm turn dispatched");
			assert.ok(!h.logs.some((l) => l.event === "turn-error"), "onSessionLoadFailed did not throw OutboundFrameBudgetError");
			assert.ok(
				h.logs.some((l) => l.event === "sync-budget-fallback" && (l.data as { reason?: string } | undefined)?.reason === "session-load-failed" && l.level === "warn"),
				"logged sync-budget-fallback on load-failed oversize",
			);
			const rec = await readRecord(h);
			assert.equal((rec.sync as { digestFallback?: boolean } | undefined)?.digestFallback, true, "digestFallback latched after load-failed oversize");
		} finally {
			cleanup(h);
		}
	});
});

// --- Issue #91: warm conversation across clean idle-stall retries ---

const STALL_ERROR = "ACP stalled: timed out after 10m with no output";

test("sync clean-stall retry (Case A): a parked continuation stall retries warm and keeps sync", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const h = harness([
			{ conversationId: "conv-1", response: "saw alpha", activities: [{ type: "text", delta: "saw alpha" } as DriverActivity] },
			{ conversationId: "conv-1", response: "saw beta", failure: STALL_ERROR, stalled: true, parkCall: { id: "c1", name: "read", args: { path: "beta.txt" } } },
			{ conversationId: "conv-1", response: "recovered", activities: [{ type: "text", delta: "recovered" } as DriverActivity] },
			{ conversationId: "conv-1", response: "next" },
		]);
		try {
			await runTurn(h, [user("read alpha", 1)], SYS);
			await runTurn(h, [user("read alpha", 1), ownTurn("saw alpha", 2), user("read beta", 3)], SYS);
			const cont: Message[] = [
				user("read alpha", 1),
				ownTurn("saw alpha", 2),
				user("read beta", 3),
				toolUseTurn("c1", "read", 4000),
				toolResultMsg("c1", "read", "beta contents", 5000),
			];
			await runTurn(h, cont, SYS);
			const stallSettle = h.logs.filter((l) => l.event === "sync-settle").pop()?.data as { reason?: string } | undefined;
			assert.equal(stallSettle?.reason, "clean-stall", "a clean stall records clean-stall, not a hard invalidation");

			// Pi auto-retry drops the failed attempt: same transcript, toolResult tail.
			await runTurn(h, cont, SYS);
			const retry = h.requests[2]!;
			assert.equal(retry.conversationId, "conv-1", "the retry reuses the warm conversation");
			assert.ok(promptText(retry).includes("previous attempt of this turn failed"), "a synthetic resume prompt, not a rebuild");
			assert.equal(retry.contextBlock, undefined, "no history block on the warm retry");
			const retrySettle = h.logs.filter((l) => l.event === "sync-settle").pop()?.data as { settled?: string } | undefined;
			assert.equal(retrySettle?.settled, "terminal", "the warm retry settles through the sync contract");
			const rec = await readRecord(h);
			const sync = rec.sync as { checkpoint?: unknown; invalidReason?: string } | undefined;
			assert.ok(sync?.checkpoint, "the retry checkpointed the conversation");
			assert.equal(sync?.invalidReason, undefined, "the clean-stall reason was consumed");

			// The next fresh user turn stays warm on conv-1 instead of rebuilding.
			await runTurn(h, [...cont, ownTurn("recovered", 6000), user("next question", 7000)], SYS);
			assert.equal(h.requests[3]!.conversationId, "conv-1", "the next turn continues warm");
			assert.equal(h.requests[3]!.contextBlock, undefined, "no rebuild history re-injected");
		} finally {
			cleanup(h);
		}
	});
});

test("sync clean-stall retry (Case B): a user-turn stall retries on the same conversation", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const h = harness([
			{ conversationId: "conv-1", response: "ok1", activities: [{ type: "text", delta: "ok1" } as DriverActivity] },
			{ conversationId: "conv-1", failure: STALL_ERROR, stalled: true },
			{ conversationId: "conv-1", response: "recovered", activities: [{ type: "text", delta: "recovered" } as DriverActivity] },
			{ conversationId: "conv-1", response: "next" },
		]);
		try {
			await runTurn(h, [user("task one", 1)], SYS);
			const messages: Message[] = [user("task one", 1), ownTurn("ok1", 2), user("task two", 3)];
			await runTurn(h, messages, SYS);
			const stallSettle = h.logs.filter((l) => l.event === "sync-settle").pop()?.data as { reason?: string } | undefined;
			assert.equal(stallSettle?.reason, "clean-stall");

			await runTurn(h, messages, SYS);
			const retry = h.requests[2]!;
			assert.equal(retry.conversationId, "conv-1", "the retry reuses the warm conversation instead of rebuilding");
			assert.ok(promptText(retry).includes("task two"), "the trailing user run is re-sent");
			assert.equal(retry.contextBlock, undefined, "no history block: the checkpoint already covers the conversation");
			const retrySettle = h.logs.filter((l) => l.event === "sync-settle").pop()?.data as { settled?: string } | undefined;
			assert.equal(retrySettle?.settled, "terminal");

			await runTurn(h, [...messages, ownTurn("recovered", 4), user("task three", 5)], SYS);
			assert.equal(h.requests[3]!.conversationId, "conv-1", "the next turn continues warm");
		} finally {
			cleanup(h);
		}
	});
});

test("sync clean-stall retry fails closed to rebuild when the transcript changed", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const h = harness([
			{ conversationId: "conv-1", response: "ok1", activities: [{ type: "text", delta: "ok1" } as DriverActivity] },
			{ conversationId: "conv-1", failure: STALL_ERROR, stalled: true },
			{ conversationId: "conv-2", response: "fresh" },
		]);
		try {
			await runTurn(h, [user("task one", 1)], SYS);
			await runTurn(h, [user("task one", 1), ownTurn("ok1", 2), user("task two", 3)], SYS);
			// The user edited the stalled turn before retrying.
			await runTurn(h, [user("task one", 1), ownTurn("ok1", 2), user("task two edited", 3)], SYS);
			const retry = h.requests[2]!;
			assert.equal(retry.conversationId, null, "a diverged retry rebuilds fresh");
			assert.ok(retry.contextBlock, "the rebuild re-ships history");
			assert.equal(h.logs.some((l) => l.event === "sync-churn-fallback"), false, "a stall mismatch never trips the churn gate");
		} finally {
			cleanup(h);
		}
	});
});

test("sync clean-stall retry: an undelivered mid-park steer invalidates instead of checkpointing past it", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const h = harness([
			{ conversationId: "conv-1", response: "saw alpha", activities: [{ type: "text", delta: "saw alpha" } as DriverActivity] },
			{ conversationId: "conv-1", response: "saw beta", failure: STALL_ERROR, stalled: true, parkCall: { id: "c1", name: "read", args: { path: "beta.txt" } } },
			{ conversationId: "conv-2", response: "fresh" },
		]);
		try {
			await runTurn(h, [user("read alpha", 1)], SYS);
			await runTurn(h, [user("read alpha", 1), ownTurn("saw alpha", 2), user("read beta", 3)], SYS);
			// A steer that cannot ride the carrier (a park with no carriable
			// response) must never be checkpointed past by a warm retry.
			const steered: Message[] = [
				user("read alpha", 1),
				ownTurn("saw alpha", 2),
				user("read beta", 3),
				toolUseTurn("c1", "read", 4000),
				user("also read gamma", 4500),
				toolResultMsg("c1", "read", "beta contents", 5000),
			];
			await runTurn(h, steered, SYS);
			const stallSettle = h.logs.filter((l) => l.event === "sync-settle").pop()?.data as { reason?: string } | undefined;
			assert.equal(stallSettle?.reason, "unconfirmed-turn", "an undelivered steer must not be checkpointed past");
			// The next fresh turn rebuilds and re-ships the steer in its history.
			await runTurn(h, [...steered, ownTurn("recovered", 6000), user("next question", 7000)], SYS);
			assert.equal(h.requests[2]!.conversationId, null, "the rebuild starts a fresh conversation");
			assert.ok(h.requests[2]!.contextBlock?.text.includes("also read gamma"), "the undelivered steer is re-shipped as history");
		} finally {
			cleanup(h);
		}
	});
});

test("sync clean-stall retry: a second clean stall on the retry rebuilds instead of looping", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		const h = harness([
			{ conversationId: "conv-1", response: "ok1", activities: [{ type: "text", delta: "ok1" } as DriverActivity] },
			{ conversationId: "conv-1", failure: STALL_ERROR, stalled: true },
			{ conversationId: "conv-1", failure: STALL_ERROR, stalled: true },
			{ conversationId: "conv-2", response: "fresh" },
		]);
		try {
			await runTurn(h, [user("task one", 1)], SYS);
			const messages: Message[] = [user("task one", 1), ownTurn("ok1", 2), user("task two", 3)];
			await runTurn(h, messages, SYS);
			await runTurn(h, messages, SYS); // warm retry, stalls again
			const reasons = h.logs.filter((l) => l.event === "sync-settle").map((l) => (l.data as { reason?: string }).reason);
			assert.deepEqual(reasons.slice(1), ["clean-stall", "unconfirmed-turn"], "the second stall invalidates");
			await runTurn(h, messages, SYS);
			assert.equal(h.requests[3]!.conversationId, null, "the third attempt rebuilds fresh");
		} finally {
			cleanup(h);
		}
	});
});
