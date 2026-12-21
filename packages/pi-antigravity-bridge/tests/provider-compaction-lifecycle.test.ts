// Compaction & silent-overflow lifecycle tests for pi-antigravity-bridge:
//
//   1. Phantom silent-overflow prevention (follow-up to issue #12):
//      pi-ai's isContextOverflow() Case 2 checks `usage.input + usage.cacheRead
//      > contextWindow` on stopReason === "stop". Multi-step billing sums can
//      exceed contextWindow even when live occupancy (totalTokens) is well
//      inside the window; clampOverflowUsage scales input + cacheRead down
//      proportionally while leaving normal turns and genuine overflows alone.
//   2. Ephemeral helper turn isolation (options.cacheRetention === "none"):
//      pi's compaction and branch summarization pass cacheRetention: "none".
//      Those calls must run in a fresh agy conversation without reading,
//      mutating, or deleting the live SessionStore binding, claiming stranded
//      tool results, or arming background-task watchers.
//   3. Post-compaction rotation & handoff:
//      rotateSessionOnCompaction drops the bound agy conversation so backend
//      context is freed alongside pi's transcript, guarantees a one-shot
//      compaction handoff even when config.digest is disabled, and handles
//      mid-tool-loop compacted tails (toolResult/assistant) via
//      COMPACTION_RESUME_PROMPT + includeLast instead of hard-erroring.
//
//   4. Issue #33: compaction must never lose a live parked turn's answer or
//      the handoff digest. An ephemeral pass (cacheRetention "none") never
//      resolves a pending park or reenters the live turn, and a post-rotation
//      handoff pass with no continuable turn dispatches the digest instead of
//      settling quietly over a stale escalated ack.
//
// Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, test } from "vitest";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import {
	normalizeContext,
	type Api,
	type AssistantMessage,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import {
	COMPACTION_RESUME_PROMPT,
	DIGEST_PREAMBLE,
	ToolRoundTrips,
	buildContextDigest,
	createStreamSimple,
	rotateSessionOnCompaction,
	sessionKey,
} from "../src/provider.js";
import { clampOverflowUsage } from "../src/stream-events.js";
import { SessionStore } from "../src/sessions.js";
import type { StreamDriver, DriverTurnRequest } from "../src/driver.js";
import type { DriverActivity, TurnHandle, TurnOutcome } from "../src/driver-types.js";

// Isolate loadConfig() from any live agent dir on the test runner's machine
// (matches tests/provider-streaming.test.ts).
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const fakeAgentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-compact-home-"));
process.env.PI_CODING_AGENT_DIR = path.join(fakeAgentRoot, ".pi", "agent");
afterAll(() => {
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	fs.rmSync(fakeAgentRoot, { recursive: true, force: true });
});

const COMP_PREFIX =
	"The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const COMP_SUFFIX = "\n</summary>";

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

function user(content: string, timestamp = 1000): Message {
	return { role: "user", content, timestamp };
}

function compaction(summary: string, timestamp = 2000): Message {
	return user(COMP_PREFIX + summary + COMP_SUFFIX, timestamp);
}

function assistantMsg(text: string, provider = "antigravity", timestamp = 3000): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "agy-bridge" as never,
		provider: provider as never,
		model: model.id,
		usage: zeroUsage(),
		stopReason: "stop",
		timestamp,
	};
}

function toolResultMsg(toolCallId: string, toolName: string, text: string, timestamp = 4000): Message {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		timestamp,
	};
}

interface TurnScript {
	outcome: TurnOutcome;
	activities?: DriverActivity[];
}

function makeFakeDriver(scripts: TurnScript[], requests: DriverTurnRequest[]): StreamDriver & { setActiveHandle(handle: TurnHandle | null): void } {
	let idx = 0;
	let liveHandle: TurnHandle | null = null;
	const driver = {
		get activeHandle() {
			return liveHandle;
		},
		setActiveHandle(handle: TurnHandle | null) {
			liveHandle = handle;
		},
		kickIdle: () => {},
		reentry: () => null,
		snapshot: () => ({ state: "ready", conversationId: undefined, stats: {} }),
		run: async (opts: DriverTurnRequest) => {
			requests.push(opts);
			const script = scripts[Math.min(idx, scripts.length - 1)]!;
			idx += 1;
			const activities = [...(script.activities ?? [])];
			return {
				id: `fake-turn-${idx}`,
				outcome: Promise.resolve(script.outcome),
				next: async () => activities.shift() ?? null,
				pushExternal: () => {},
			} satisfies TurnHandle as unknown as TurnHandle;
		},
	};
	return driver as unknown as StreamDriver & { setActiveHandle(handle: TurnHandle | null): void };
}

function okOutcome(conversationId: string | undefined, response = "ok"): TurnOutcome {
	return {
		status: "OK",
		response,
		finished: true,
		aborted: false,
		conversationId,
		modelOutputSeen: true,
		sawResult: true,
	};
}

async function drainTerminal(
	stream: ReturnType<ReturnType<typeof createStreamSimple>>,
): Promise<{ type: "done" | "error"; message: AssistantMessage }> {
	for await (const ev of stream) {
		if (ev.type === "done") return { type: "done", message: ev.message };
		if (ev.type === "error") return { type: "error", message: ev.error };
	}
	throw new Error("stream ended without a terminal event");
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

describe("clampOverflowUsage and pi-ai silent-overflow parity", () => {
	test("proportionally clamps multi-inference billing sums that exceed contextWindow", () => {
		const usage = { input: 400_000, output: 20_000, cacheRead: 3_600_000, totalTokens: 280_000 };
		clampOverflowUsage(usage, 1_000_000);

		assert.equal(usage.input, 26_000);
		assert.equal(usage.cacheRead, 234_000);
		assert.equal(usage.input + usage.cacheRead, 260_000);
		assert.equal(usage.input + usage.cacheRead + usage.output, 280_000);
		assert.equal(usage.totalTokens, 280_000);

		const msg = {
			role: "assistant",
			stopReason: "stop",
			usage: { ...zeroUsage(), ...usage },
		} as AssistantMessage;
		assert.equal(isContextOverflow(msg, 1_000_000), false);
	});

	test("leaves normal turns below contextWindow untouched", () => {
		const usage = { input: 1000, output: 50, cacheRead: 800, totalTokens: 1450 };
		clampOverflowUsage(usage, 1_000_000);
		assert.deepEqual(usage, { input: 1000, output: 50, cacheRead: 800, totalTokens: 1450 });
	});

	test("preserves genuine silent overflow when totalTokens exceeds contextWindow", () => {
		const usage = { input: 300_000, output: 10_000, cacheRead: 900_000, totalTokens: 1_150_000 };
		clampOverflowUsage(usage, 1_000_000);
		assert.deepEqual(usage, { input: 300_000, output: 10_000, cacheRead: 900_000, totalTokens: 1_150_000 });

		const msg = {
			role: "assistant",
			stopReason: "stop",
			usage: { ...zeroUsage(), ...usage },
		} as AssistantMessage;
		assert.equal(isContextOverflow(msg, 1_000_000), true);
	});

	test("handles exact boundary (totalTokens === contextWindow) without rounding overshoot", () => {
		const usage = { input: 333_333, output: 0, cacheRead: 1_666_667, totalTokens: 1_000_000 };
		clampOverflowUsage(usage, 1_000_000);
		assert.equal(usage.input + usage.cacheRead, 1_000_000);

		const msg = {
			role: "assistant",
			stopReason: "stop",
			usage: { ...zeroUsage(), ...usage },
		} as AssistantMessage;
		assert.equal(isContextOverflow(msg, 1_000_000), false);
	});

	test("handles output >= totalTokens without producing negative values", () => {
		const usage = { input: 800_000, output: 50_000, cacheRead: 800_000, totalTokens: 40_000 };
		clampOverflowUsage(usage, 1_000_000);
		assert.equal(usage.input, 20_000);
		assert.equal(usage.cacheRead, 20_000);
		assert.equal(usage.input + usage.cacheRead, 40_000);
	});

	test("provider clamps multi-step usage on finalized stop turns (ACP & stream-json)", async () => {
		for (const engine of ["acp", "stream-json"] as const) {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-overflow-"));
			try {
				const requests: DriverTurnRequest[] = [];
				const driver = makeFakeDriver(
					[
						{
							outcome: okOutcome("conv-1"),
							activities: [
								{
									type: "usage",
									usage: {
										input_tokens: 500_000,
										output_tokens: 15_000,
										cache_read_tokens: 4_500_000,
										total_tokens: 215_000,
									},
								},
								{ type: "text", delta: "done" },
							],
						},
					],
					requests,
				);
				const store = new SessionStore(path.join(dir, "sessions.json"));
				const streamSimple = createStreamSimple({
					entries: [{ id: model.id, full: "gemini-3.8-flash" }],
					store,
					driver,
					...(engine === "acp" ? { acpDriver: driver, engine } : { engine }),
					roundTrips: new ToolRoundTrips(driver),
				});
				const terminal = await drainTerminal(
					streamSimple(
						model,
						normalizeContext({ messages: [user("run tests")] }),
						{ cwd: dir, sessionId: "s-overflow" } as unknown as SimpleStreamOptions,
					),
				);
				assert.equal(terminal.type, "done");
				assert.equal(isContextOverflow(terminal.message, model.contextWindow), false);
				assert.equal(terminal.message.usage.totalTokens, 215_000);
				assert.equal(terminal.message.usage.input + terminal.message.usage.cacheRead, 200_000);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		}
	});
});

describe("ephemeral turn isolation (cacheRetention: 'none')", () => {
	test("does not persist throwaway summarization session IDs to SessionStore", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ephemeral-"));
		try {
			const requests: DriverTurnRequest[] = [];
			const driver = makeFakeDriver([{ outcome: okOutcome("conv-throwaway", "summary") }], requests);
			const store = new SessionStore(path.join(dir, "sessions.json"));
			const streamSimple = createStreamSimple({
				entries: [{ id: model.id, full: "gemini-3.8-flash" }],
				store,
				driver,
				acpDriver: driver,
				engine: "acp",
				roundTrips: new ToolRoundTrips(driver),
			});

			const terminal = await drainTerminal(
				streamSimple(
					model,
					normalizeContext({ systemPrompt: "Summarize conversation.", messages: [user("transcript")] }),
					{ cwd: dir, sessionId: "random-uuidv7", cacheRetention: "none" } as unknown as SimpleStreamOptions,
				),
			);
			assert.equal(terminal.type, "done");
			assert.equal(requests[0]?.conversationId, null);
			assert.equal(store.size, 0);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("runs fresh without reading, mutating, or deleting a live bound session or arming background watchers", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ephemeral-live-"));
		try {
			const requests: DriverTurnRequest[] = [];
			const backgroundArms: Array<{ conversationId: string; turnStartMs: number }> = [];
			const driver = makeFakeDriver(
				[
					{ outcome: okOutcome("conv-live", "turn 1") },
					{
						outcome: okOutcome("conv-summary", "compacted summary"),
						activities: [
							{
								type: "tool_start",
								name: "run_command",
								args: { CommandLine: "sleep 1", WaitMsBeforeAsync: 500 },
							},
							{ type: "text", delta: "compacted summary" },
						],
					},
					// Simulate an ephemeral silent-drop failure: must not delete the live binding.
					{
						outcome: {
							status: "OK",
							response: "",
							finished: true,
							aborted: false,
							conversationId: "conv-drop",
							modelOutputSeen: false,
							sawResult: true,
						},
					},
					{ outcome: okOutcome("conv-live", "turn 2") },
				],
				requests,
			);
			const store = new SessionStore(path.join(dir, "sessions.json"));
			const rt = new ToolRoundTrips(driver);
			const streamSimple = createStreamSimple({
				entries: [{ id: model.id, full: "gemini-3.8-flash" }],
				store,
				driver,
				acpDriver: driver,
				engine: "acp",
				roundTrips: rt,
				onNativeBackground: (info) => backgroundArms.push(info),
			});
			const baseOpts = { cwd: dir, sessionId: "live-sess" } as unknown as SimpleStreamOptions;
			const key = sessionKey(baseOpts, dir, "acp");

			// Turn 1 binds conv-live.
			await drainTerminal(streamSimple(model, normalizeContext({ messages: [user("hello")] }), baseOpts));
			assert.equal(store.get(key)?.conversationId, "conv-live");
			const originalWatermark = store.get(key)?.lastMessageCount;

			// Ephemeral summarization with the SAME sessionId must start fresh and leave the binding alone.
			const sumTerminal = await drainTerminal(
				streamSimple(
					model,
					normalizeContext({ systemPrompt: "Summarize", messages: [user("summarize this")] }),
					{ ...baseOpts, cacheRetention: "none" } as unknown as SimpleStreamOptions,
				),
			);
			assert.equal(sumTerminal.type, "done");
			assert.equal(requests[1]?.conversationId, null);
			assert.equal(store.get(key)?.conversationId, "conv-live");
			assert.equal(store.get(key)?.lastMessageCount, originalWatermark);
			assert.equal(backgroundArms.length, 0);

			// Ephemeral silent-drop (tested via disableContinuation: true) must NOT clear the live binding.
			const dropTerminal = await drainTerminal(
				streamSimple(
					model,
					normalizeContext({ messages: [user("huge summarization prompt")] }),
					{ ...baseOpts, disableContinuation: true } as unknown as SimpleStreamOptions,
				),
			);
			assert.equal(dropTerminal.type, "error");
			assert.equal(store.get(key)?.conversationId, "conv-live");

			// Next real turn still resumes conv-live cleanly.
			await drainTerminal(
				streamSimple(model, normalizeContext({ messages: [user("hello"), user("follow-up")] }), baseOpts),
			);
			assert.equal(requests[3]?.conversationId, "conv-live");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("ephemeral turn does not steal a live session's dead park tombstone or stranded escalation", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ephemeral-late-"));
		try {
			const requests: DriverTurnRequest[] = [];
			const activeHandle = {
				id: "parked-turn",
				outcome: new Promise<never>(() => {}),
				next: async () => null,
				pushExternal: () => {},
			};
			const driver = {
				get activeHandle() {
					return activeHandle;
				},
				kickIdle: () => {},
				reentry: () => null,
				snapshot: () => ({ state: "ready", conversationId: "conv-live", stats: {} }),
				run: async (opts: DriverTurnRequest) => {
					requests.push(opts);
					return {
						id: `fake-turn-${requests.length}`,
						outcome: Promise.resolve(okOutcome(opts.conversationId ?? "conv-new", "ok")),
						next: async () => null,
						pushExternal: () => {},
					} satisfies TurnHandle as unknown as TurnHandle;
				},
			} as unknown as StreamDriver;

			const store = new SessionStore(path.join(dir, "sessions.json"));
			const rt = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 1 });
			const opts = { cwd: dir, sessionId: "late-sess" } as unknown as SimpleStreamOptions;
			const key = sessionKey(opts, dir, "acp");
			store.set(key, { conversationId: "conv-live", lastStepIdx: -1, lastMessageCount: 1 });

			// Create a dead park tombstone (aborted/expired park whose tool result hasn't arrived yet).
			const deadSettled = rt
				.onToolCall("dead-call-1", "AskClaude", {}, new AbortController().signal)
				.then(
					() => "resolved",
					() => "rejected",
				);
			rt.failAll("expired");
			await deadSettled;
			assert.deepEqual(rt.deadIds, ["dead-call-1"]);

			// Create a done-but-undelivered escalated call.
			const esc = await rt.onToolCall("esc-call-1", "ask_user_question", {}, new AbortController().signal);
			assert.equal("escalated" in esc && esc.escalated, true);
			rt.stampConversation("conv-live");
			rt.resolve("esc-call-1", "user answered yes", false);

			const streamSimple = createStreamSimple({
				entries: [{ id: model.id, full: "gemini-3.8-flash" }],
				store,
				driver,
				acpDriver: driver,
				engine: "acp",
				roundTrips: rt,
			});

			// Ephemeral summarization turn must NOT claim either the dead tombstone or the stranded escalation.
			const ephTerminal = await drainTerminal(
				streamSimple(
					model,
					normalizeContext({
						systemPrompt: "Summarize",
						messages: [toolResultMsg("dead-call-1", "AskClaude", "LATE"), user("summarize")],
					}),
					{ ...opts, cacheRetention: "none" } as unknown as SimpleStreamOptions,
				),
			);
			assert.equal(ephTerminal.type, "done");
			assert.equal(requests[0]?.conversationId, null);
			assert.equal(requests[0]?.prompt.includes("Late tool delivery"), false);
			assert.deepEqual(rt.deadIds, ["dead-call-1"]);

			// The next real turn claims and delivers both cleanly into conv-live.
			const realTerminal = await drainTerminal(
				streamSimple(
					model,
					normalizeContext({
						messages: [toolResultMsg("dead-call-1", "AskClaude", "LATE"), user("continue")],
					}),
					opts,
				),
			);
			assert.equal(realTerminal.type, "done");
			assert.equal(requests[1]?.conversationId, "conv-live");
			assert.match(requests[1]?.prompt ?? "", /Late tool delivery/);
			assert.match(requests[1]?.prompt ?? "", /LATE/);
			assert.match(requests[1]?.prompt ?? "", /user answered yes/);
			assert.deepEqual(rt.deadIds, []);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("ephemeral summary parked-turn guard (issue #72)", () => {
	function makeGuardedDriver(requests: DriverTurnRequest[], closes: Array<{ reason: string; cause?: string }>) {
		let live: TurnHandle | null = {
			id: "parked-turn",
			outcome: new Promise<never>(() => {}),
			next: async () => null,
			pushExternal: () => {},
		};
		let idx = 0;
		const driver = {
			get activeHandle() {
				return live;
			},
			kickIdle: () => {},
			reentry: () => live,
			snapshot: () => ({ state: "ready", stats: {} }),
			close: async (reason: "recycle" | "shutdown", cause?: string) => {
				closes.push({ reason, cause });
				live = null;
			},
			run: async (opts: DriverTurnRequest) => {
				requests.push(opts);
				return {
					id: `fake-turn-${++idx}`,
					outcome: Promise.resolve(okOutcome("conv-summary", "summary")),
					next: async () => null,
					pushExternal: () => {},
				} satisfies TurnHandle;
			},
		} as unknown as StreamDriver;
		return driver;
	}

	test("cacheRetention none preempts a live parked turn before the summary dispatches", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ephemeral-guard-"));
		try {
			const requests: DriverTurnRequest[] = [];
			const closes: Array<{ reason: string; cause?: string }> = [];
			const driver = makeGuardedDriver(requests, closes);
			const rt = new ToolRoundTrips(driver);
			rt.track("rt-1", "bash");
			const store = new SessionStore(path.join(dir, "sessions.json"));
			const streamSimple = createStreamSimple({
				entries: [{ id: model.id, full: "gemini-3.8-flash" }],
				store,
				driver,
				acpDriver: driver,
				engine: "acp",
				roundTrips: rt,
			});
			const terminal = await drainTerminal(
				streamSimple(
					model,
					normalizeContext({ systemPrompt: "Summarize", messages: [user("transcript")] }),
					{ cwd: dir, sessionId: "summary-sess", cacheRetention: "none" } as unknown as SimpleStreamOptions,
				),
			);
			assert.equal(terminal.type, "done");
			assert.deepEqual(closes, [{ reason: "recycle", cause: "compaction" }]);
			assert.equal(requests.length, 1);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("disableContinuation alone does not preempt a live parked turn", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ephemeral-guard-warm-"));
		try {
			const requests: DriverTurnRequest[] = [];
			const closes: Array<{ reason: string; cause?: string }> = [];
			const driver = makeGuardedDriver(requests, closes);
			const rt = new ToolRoundTrips(driver);
			rt.track("rt-1", "bash");
			const store = new SessionStore(path.join(dir, "sessions.json"));
			const streamSimple = createStreamSimple({
				entries: [{ id: model.id, full: "gemini-3.8-flash" }],
				store,
				driver,
				acpDriver: driver,
				engine: "acp",
				roundTrips: rt,
			});
			const terminal = await drainTerminal(
				streamSimple(
					model,
					normalizeContext({ messages: [user("cache warm")] }),
					{ cwd: dir, sessionId: "warm-sess", disableContinuation: true } as unknown as SimpleStreamOptions,
				),
			);
			assert.equal(terminal.type, "done");
			assert.equal(closes.length, 0);
			assert.equal(requests.length, 1);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an ephemeral dispatch aborted while queued finalizes as aborted", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ephemeral-abort-"));
		try {
			const requests: DriverTurnRequest[] = [];
			const driver = {
				get activeHandle() {
					return null;
				},
				kickIdle: () => {},
				reentry: () => null,
				snapshot: () => ({ state: "ready", stats: {} }),
				run: (opts: DriverTurnRequest) => {
					requests.push(opts);
					return new Promise<never>((_resolve, reject) => {
						const signal = opts.signal;
						if (!signal) {
							reject(new Error("test request has no signal"));
							return;
						}
						if (signal.aborted) {
							reject(new Error("aborted before start"));
							return;
						}
						signal.addEventListener("abort", () => reject(new Error("aborted before start")), { once: true });
					});
				},
			} as unknown as StreamDriver;
			const store = new SessionStore(path.join(dir, "sessions.json"));
			const streamSimple = createStreamSimple({
				entries: [{ id: model.id, full: "gemini-3.8-flash" }],
				store,
				driver,
				acpDriver: driver,
				engine: "acp",
				roundTrips: new ToolRoundTrips(driver),
			});
			const ctl = new AbortController();
			const terminalPromise = drainTerminal(
				streamSimple(
					model,
					normalizeContext({ systemPrompt: "Summarize", messages: [user("transcript")] }),
					{ cwd: dir, sessionId: "abort-sess", cacheRetention: "none", signal: ctl.signal } as unknown as SimpleStreamOptions,
				),
			);
			await new Promise((r) => setTimeout(r, 20));
			ctl.abort();
			const terminal = await terminalPromise;
			assert.equal(terminal.type, "error");
			assert.equal(terminal.message.stopReason, "aborted");
			assert.equal(requests.length, 1);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("post-compaction session rotation and handoff", () => {
	test("rotateSessionOnCompaction clears bound key and returns rotated conversation id", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-rotate-"));
		try {
			const store = new SessionStore(path.join(dir, "sessions.json"));
			const handoff = new Set<string>();
			const key = "sid:s1@acp";

			assert.equal(rotateSessionOnCompaction(store, key, handoff), null);
			assert.equal(handoff.has(key), false);

			store.set(key, { conversationId: "conv-old", lastStepIdx: -1, lastMessageCount: 10 });
			assert.equal(rotateSessionOnCompaction(store, key, handoff), "conv-old");
			assert.equal(store.get(key), null);
			assert.equal(handoff.has(key), true);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("rotates to a fresh agy conversation and delivers compaction summary once even with AGY_DIGEST=0", async () => {
		await withEnv({ AGY_DIGEST: "0", AGY_SYSTEM_PROMPT: "off" }, async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-compact-handoff-"));
			try {
				const requests: DriverTurnRequest[] = [];
				const driver = makeFakeDriver(
					[
						{ outcome: okOutcome("conv-old", "before compact") },
						// First post-compaction attempt fails: handoff must survive for the retry.
						{
							outcome: {
								status: "ERROR",
								response: "",
								error: "transient failure",
								finished: true,
								aborted: false,
								conversationId: "conv-failed",
							},
						},
						{ outcome: okOutcome("conv-fresh", "after compact") },
						{ outcome: okOutcome("conv-fresh", "steady state") },
					],
					requests,
				);
				const store = new SessionStore(path.join(dir, "sessions.json"));
				const handoff = new Set<string>();
				const streamSimple = createStreamSimple({
					entries: [{ id: model.id, full: "gemini-3.8-flash" }],
					store,
					driver,
					acpDriver: driver,
					engine: "acp",
					roundTrips: new ToolRoundTrips(driver),
					pendingCompactionHandoff: handoff,
				});
				const opts = { cwd: dir, sessionId: "compact-sess" } as unknown as SimpleStreamOptions;
				const key = sessionKey(opts, dir, "acp");

				// Turn 1 binds conv-old.
				await drainTerminal(streamSimple(model, normalizeContext({ messages: [user("initial task")] }), opts));
				assert.equal(store.get(key)?.conversationId, "conv-old");

				// Simulate pi session_compact hook.
				assert.equal(rotateSessionOnCompaction(store, key, handoff), "conv-old");

				const compactedCtx: TranscriptContext = normalizeContext({
					messages: [compaction("Key decision: keep SQLite schema v2."), user("continue task")],
				});

				// Failed attempt starts fresh with the summary and preserves handoff for retry.
				const failed = await drainTerminal(streamSimple(model, compactedCtx, opts));
				assert.equal(failed.type, "error");
				assert.equal(requests[1]?.conversationId, null);
				assert.match(requests[1]?.contextBlock?.text ?? "", /keep SQLite schema v2/);
				assert.equal(handoff.has(key), true);

				// Retry succeeds in a fresh conversation, binds conv-fresh, and clears the one-shot handoff.
				const recovered = await drainTerminal(streamSimple(model, compactedCtx, opts));
				assert.equal(recovered.type, "done");
				assert.equal(requests[2]?.conversationId, null);
				assert.match(requests[2]?.contextBlock?.text ?? "", /keep SQLite schema v2/);
				assert.equal(store.get(key)?.conversationId, "conv-fresh");
				assert.equal(handoff.has(key), false);

				// Steady-state turn with AGY_DIGEST=0 resumes conv-fresh with no digest.
				await drainTerminal(
					streamSimple(
						model,
						normalizeContext({
							messages: [
								compaction("Key decision: keep SQLite schema v2."),
								user("continue task"),
								assistantMsg("after compact"),
								user("next question"),
							],
						}),
						opts,
					),
				);
				assert.equal(requests[3]?.conversationId, "conv-fresh");
				assert.equal(requests[3]?.contextBlock, undefined);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});
	});

	test("buildContextDigest with includeLast: true preserves trailing toolResult after compaction", () => {
		const msgs = [
			compaction("Finished step 1"),
			assistantMsg("Running build check"),
			toolResultMsg("call-9", "bash", "tests passed: 42"),
		];
		const digest = buildContextDigest(msgs, 0, { bound: false, includeLast: true });
		assert.match(digest, /Finished step 1/);
		assert.match(digest, /Running build check/);
		assert.match(digest, /\[tool result: bash\]/);
		assert.match(digest, /tests passed: 42/);
	});

	test("post-compaction mid-tool-loop tail resumes into a fresh conversation instead of hard-erroring", async () => {
		for (const engine of ["acp", "stream-json"] as const) {
			await withEnv({ AGY_DIGEST: "0", AGY_SYSTEM_PROMPT: "off" }, async () => {
				const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-compact-resume-"));
				try {
					const requests: DriverTurnRequest[] = [];
					const driver = makeFakeDriver(
						[{ outcome: okOutcome("conv-old") }, { outcome: okOutcome("conv-fresh") }],
						requests,
					);
					const store = new SessionStore(path.join(dir, "sessions.json"));
					const handoff = new Set<string>();
					const streamSimple = createStreamSimple({
						entries: [{ id: model.id, full: "gemini-3.8-flash" }],
						store,
						driver,
						...(engine === "acp" ? { acpDriver: driver, engine } : { engine }),
						roundTrips: new ToolRoundTrips(driver),
						pendingCompactionHandoff: handoff,
					});
					const opts = { cwd: dir, sessionId: `mid-loop-${engine}` } as unknown as SimpleStreamOptions;
					const key = sessionKey(opts, dir, engine);

					await drainTerminal(streamSimple(model, normalizeContext({ messages: [user("start")] }), opts));
					rotateSessionOnCompaction(store, key, handoff);

					const terminal = await drainTerminal(
						streamSimple(
							model,
							normalizeContext({
								messages: [
									compaction("Compacted progress up to tool call."),
									assistantMsg("Inspecting test output"),
									toolResultMsg("call-42", "bash", "3 failures in parser.test.ts"),
								],
							}),
							opts,
						),
					);
					assert.equal(terminal.type, "done");
					assert.equal(requests[1]?.conversationId, null);
					assert.equal(store.get(key)?.conversationId, "conv-fresh");
					assert.equal(handoff.has(key), false);

					if (engine === "acp") {
						assert.equal(requests[1]?.prompt, COMPACTION_RESUME_PROMPT);
						assert.match(requests[1]?.contextBlock?.text ?? "", /Compacted progress up to tool call/);
						assert.match(requests[1]?.contextBlock?.text ?? "", /3 failures in parser\.test\.ts/);
					} else {
						assert.ok(requests[1]?.prompt.includes(DIGEST_PREAMBLE));
						assert.ok(requests[1]?.prompt.includes("Compacted progress up to tool call"));
						assert.ok(requests[1]?.prompt.includes("3 failures in parser.test.ts"));
						assert.ok(requests[1]?.prompt.endsWith(COMPACTION_RESUME_PROMPT));
					}
				} finally {
					fs.rmSync(dir, { recursive: true, force: true });
				}
			});
		}
	});

	test("unbound toolResult tail WITHOUT compaction still errors with 'No user message to send to agy.'", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-unbound-tail-"));
		try {
			const requests: DriverTurnRequest[] = [];
			const driver = makeFakeDriver([{ outcome: okOutcome("conv-unused") }], requests);
			const store = new SessionStore(path.join(dir, "sessions.json"));
			const streamSimple = createStreamSimple({
				entries: [{ id: model.id, full: "gemini-3.8-flash" }],
				store,
				driver,
				acpDriver: driver,
				engine: "acp",
				roundTrips: new ToolRoundTrips(driver),
			});
			const terminal = await drainTerminal(
				streamSimple(
					model,
					normalizeContext({
						messages: [user("do task"), assistantMsg("calling"), toolResultMsg("call-1", "bash", "ok")],
					}),
					{ cwd: dir, sessionId: "never-bound" } as unknown as SimpleStreamOptions,
				),
			);
			assert.equal(terminal.type, "error");
			assert.equal(terminal.message.errorMessage, "No user message to send to agy.");
			assert.equal(requests.length, 0);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("rotation landing mid-park survives the continuation's completion (no rebind, latch kept)", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-rotate-midpark-"));
		try {
			const requests: DriverTurnRequest[] = [];
			// The parked agy turn lives in the OLD conversation and is still
			// running: a live activeHandle parks the bridge call, and a live
			// reentry handle whose outcome still reports that id is the mid-park
			// continuation shape.
			const parkedHandle = {
				id: "original-turn",
				outcome: new Promise<never>(() => {}),
				next: async () => null,
				pushExternal: () => {},
			};
			const reentryHandle = {
				id: "parked-turn",
				outcome: Promise.resolve(okOutcome("conv-old", "parked work finished")),
				next: async () => null,
				pushExternal: () => {},
			};
			const driver = {
				get activeHandle() {
					return parkedHandle;
				},
				kickIdle: () => {},
				reentry: () => reentryHandle,
				snapshot: () => ({ state: "ready", conversationId: "conv-old", stats: {} }),
				run: async (opts: DriverTurnRequest) => {
					// First run binds conv-old; later fresh runs land conv-fresh.
					const conv = requests.length === 0 ? "conv-old" : "conv-fresh";
					requests.push(opts);
					return {
						id: `fake-turn-${requests.length}`,
						outcome: Promise.resolve(okOutcome(conv, "ok")),
						next: async () => null,
						pushExternal: () => {},
					} satisfies TurnHandle as unknown as TurnHandle;
				},
			} as unknown as StreamDriver;
			const store = new SessionStore(path.join(dir, "sessions.json"));
			// Non-escalated parks at compaction are closed by the preempt handler
			// (issue #33); the reachable rotation-mid-park shape is the SPARED
			// escalated call, whose turn stays alive and re-enters after rotation.
			const rt = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 1 });
			const handoff = new Set<string>();
			const streamSimple = createStreamSimple({
				entries: [{ id: model.id, full: "gemini-3.8-flash" }],
				store,
				driver,
				acpDriver: driver,
				engine: "acp",
				roundTrips: rt,
				pendingCompactionHandoff: handoff,
			});
			const opts = { cwd: dir, sessionId: "midpark-sess" } as unknown as SimpleStreamOptions;
			const key = sessionKey(opts, dir, "acp");

			await drainTerminal(streamSimple(model, normalizeContext({ messages: [user("initial task")] }), opts));
			assert.equal(store.get(key)?.conversationId, "conv-old");

			// session_compact fires while the bridge call below is still parked.
			assert.equal(rotateSessionOnCompaction(store, key, handoff), "conv-old");
			const parkedPromise = rt
				.onToolCall("parked-call-1", "AskClaude", {}, new AbortController().signal)
				.then(
					() => "resolved",
					() => "rejected",
				);

			// The continuation pass completes the parked turn in conv-old; it must
			// not rebind the rotated-away conversation nor consume the handoff.
			const continuation = await drainTerminal(
				streamSimple(
					model,
					normalizeContext({
						messages: [user("initial task"), toolResultMsg("parked-call-1", "AskClaude", "late answer")],
					}),
					opts,
				),
			);
			assert.equal(await parkedPromise, "resolved");
			assert.equal(continuation.type, "done");
			assert.equal(store.get(key), null);
			assert.equal(handoff.has(key), true);

			// The surviving handoff still delivers: the next tail turn seeds a
			// fresh conversation with the compaction summary and consumes the latch.
			await drainTerminal(
				streamSimple(
					model,
					normalizeContext({
						messages: [
							compaction("Key decision: keep SQLite schema v2."),
							toolResultMsg("parked-call-1", "AskClaude", "late answer"),
						],
					}),
					opts,
				),
			);
			assert.equal(requests[1]?.conversationId, null);
			assert.match(requests[1]?.contextBlock?.text ?? "", /keep SQLite schema v2/);
			assert.equal(store.get(key)?.conversationId, "conv-fresh");
			assert.equal(handoff.has(key), false);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("rotation survives a strand redelivery into the old conversation (no rebind, latch kept)", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-rotate-strand-"));
		try {
			const requests: DriverTurnRequest[] = [];
			const parkedHandle = {
				id: "original-turn",
				outcome: new Promise<never>(() => {}),
				next: async () => null,
				pushExternal: () => {},
			};
			// Strand redelivery targets the OLD conversation (stampConversation);
			// the follow-up pass lands a fresh one.
			const convByRequest = ["conv-old", "conv-old", "conv-fresh"];
			const driver = {
				get activeHandle() {
					return parkedHandle;
				},
				kickIdle: () => {},
				reentry: () => null,
				snapshot: () => ({ state: "ready", conversationId: "conv-old", stats: {} }),
				run: async (opts: DriverTurnRequest) => {
					const conv = convByRequest[Math.min(requests.length, convByRequest.length - 1)];
					requests.push(opts);
					return {
						id: `fake-turn-${requests.length}`,
						outcome: Promise.resolve(okOutcome(conv, "ok")),
						next: async () => null,
						pushExternal: () => {},
					} satisfies TurnHandle as unknown as TurnHandle;
				},
			} as unknown as StreamDriver;
			const store = new SessionStore(path.join(dir, "sessions.json"));
			const rt = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 1 });
			const handoff = new Set<string>();
			const streamSimple = createStreamSimple({
				entries: [{ id: model.id, full: "gemini-3.8-flash" }],
				store,
				driver,
				acpDriver: driver,
				engine: "acp",
				roundTrips: rt,
				pendingCompactionHandoff: handoff,
			});
			const opts = { cwd: dir, sessionId: "strand-sess" } as unknown as SimpleStreamOptions;
			const key = sessionKey(opts, dir, "acp");

			await drainTerminal(streamSimple(model, normalizeContext({ messages: [user("initial task")] }), opts));
			assert.equal(store.get(key)?.conversationId, "conv-old");

			// A bridge call escalated, the model ended its turn without polling,
			// and the answer landed as a strand stamped with the old conversation.
			const esc = await rt.onToolCall("strand-call-1", "ask_user_question", {}, new AbortController().signal);
			assert.equal("escalated" in esc && esc.escalated, true);
			rt.stampConversation("conv-old");
			rt.resolve("strand-call-1", "user answered yes", false);

			// session_compact fires before the next user prompt.
			assert.equal(rotateSessionOnCompaction(store, key, handoff), "conv-old");

			// The next pass sweeps the strand and re-delivers it into the OLD
			// conversation; it must not rebind it nor consume the handoff.
			await drainTerminal(streamSimple(model, normalizeContext({ messages: [user("next question")] }), opts));
			assert.equal(requests[1]?.conversationId, "conv-old");
			assert.match(requests[1]?.prompt ?? "", /user answered yes/);
			assert.equal(store.get(key), null);
			assert.equal(handoff.has(key), true);

			// Strand consumed: the next prompt opens the fresh conversation,
			// binds it, and consumes the one-shot handoff.
			await drainTerminal(streamSimple(model, normalizeContext({ messages: [user("and one more")] }), opts));
			assert.equal(requests[2]?.conversationId, null);
			assert.equal(store.get(key)?.conversationId, "conv-fresh");
			assert.equal(handoff.has(key), false);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("issue #33: compaction vs parked turns", () => {
	for (const engine of ["stream-json", "acp"] as const) {
		test(`[${engine}] ephemeral pass preempts a parked turn instead of resolving its park or reentering`, async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agy-33-ephemeral-${engine}-`));
			try {
				const requests: DriverTurnRequest[] = [];
				const closeCalls: Array<{ reason: string; cause?: string }> = [];
				let parkedHandle: TurnHandle | null = {
					id: "parked-turn",
					outcome: Promise.resolve(okOutcome("conv-old", "hijacked summary")),
					next: async () => null,
					pushExternal: () => {},
				};
				const driver = {
					get activeHandle() {
						return parkedHandle;
					},
					kickIdle: () => {},
					reentry: () => parkedHandle,
					snapshot: () => ({ state: "ready", conversationId: "conv-old", stats: {} }),
					close: async (reason: "recycle" | "shutdown", cause?: string) => {
						closeCalls.push({ reason, cause });
						parkedHandle = null;
					},
					run: async (opts: DriverTurnRequest) => {
						requests.push(opts);
						return {
							id: `fake-turn-${requests.length}`,
							outcome: Promise.resolve(okOutcome(undefined, "fresh summary")),
							next: async () => null,
							pushExternal: () => {},
						} satisfies TurnHandle as unknown as TurnHandle;
					},
				} as unknown as StreamDriver;
				const rt = new ToolRoundTrips(driver);
				const streamSimple = createStreamSimple({
					entries: [{ id: model.id, full: "gemini-3.8-flash" }],
					store: new SessionStore(path.join(dir, "sessions.json")),
					driver,
					...(engine === "acp" ? { acpDriver: driver, engine } : { engine }),
					roundTrips: rt,
				});
				const opts = { cwd: dir, sessionId: "park-sess" } as unknown as SimpleStreamOptions;

				// A bridge call is parked against the live turn; pi's toolResult for
				// it rides in the summarizer's context (cache-warming-shaped caller).
				const parked = rt
					.onToolCall("park-1", "AskClaude", {}, new AbortController().signal)
					.then(
						() => "resolved" as const,
						() => "rejected" as const,
					);
				const raced = (): Promise<"resolved" | "rejected" | "pending"> =>
					Promise.race([parked, delay(50).then(() => "pending" as const)]);

				const terminal = await drainTerminal(
					streamSimple(
						model,
						normalizeContext({
							messages: [user("task"), toolResultMsg("park-1", "AskClaude", "tool result")],
						}),
						{ ...opts, cacheRetention: "none" } as unknown as SimpleStreamOptions,
					),
				);
				// The live parked turn is closed before the summary can queue behind
				// it (issue #72); the throwaway caller never resolves the park and
				// still errors visibly on the unbound toolResult tail.
				assert.deepEqual(closeCalls, [{ reason: "recycle", cause: "compaction" }]);
				assert.equal(terminal.type, "error");
				assert.equal(await raced(), "pending");
				assert.equal(requests.length, 0);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});

		test(`[${engine}] handoff pass with no continuable turn dispatches the digest instead of settling quietly`, async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agy-33-handoff-${engine}-`));
			try {
				const requests: DriverTurnRequest[] = [];
				let handle: TurnHandle | null = null;
				const driver = {
					get activeHandle() {
						return handle;
					},
					kickIdle: () => {},
					reentry: () => null,
					snapshot: () => ({ state: "ready", conversationId: undefined, stats: {} }),
					run: async (opts: DriverTurnRequest) => {
						requests.push(opts);
						return {
							id: `fake-turn-${requests.length}`,
							outcome: Promise.resolve(okOutcome(requests.length === 1 ? "conv-old" : "conv-fresh", "digest turn")),
							next: async () => null,
							pushExternal: () => {},
						} satisfies TurnHandle as unknown as TurnHandle;
					},
				} as unknown as StreamDriver;
				const store = new SessionStore(path.join(dir, "sessions.json"));
				const rt = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 1 });
				const handoff = new Set<string>();
				const streamSimple = createStreamSimple({
					entries: [{ id: model.id, full: "gemini-3.8-flash" }],
					store,
					driver,
					...(engine === "acp" ? { acpDriver: driver, engine } : { engine }),
					roundTrips: rt,
					pendingCompactionHandoff: handoff,
				});
				const opts = { cwd: dir, sessionId: "handoff-sess" } as unknown as SimpleStreamOptions;
				const key = sessionKey(opts, dir, engine);

				await drainTerminal(streamSimple(model, normalizeContext({ messages: [user("hello")] }), opts));
				assert.equal(store.get(key)?.conversationId, "conv-old");
				assert.equal(rotateSessionOnCompaction(store, key, handoff), "conv-old");

				// Escalation in flight when compaction lands: the bridge call was
				// answered with a poll handle, so its ack toolResult is in the
				// transcript while the park is still pending. The turn dies before
				// the post-rotation pass (the preempt shape).
				handle = {
					id: "old-turn",
					outcome: new Promise<never>(() => {}),
					next: async () => null,
					pushExternal: () => {},
				} satisfies TurnHandle as unknown as TurnHandle;
				const ack = rt.onToolCall("esc-1", "run_command", {}, new AbortController().signal);
				const settled = (await ack) as { escalated?: boolean };
				assert.equal(settled.escalated, true);
				handle = null;

				const terminal = await drainTerminal(
					streamSimple(
						model,
						normalizeContext({
							messages: [user("hello"), toolResultMsg("esc-1", "run_command", "escalated ack")],
						}),
						opts,
					),
				);
				assert.equal(terminal.type, "done");
				assert.equal(messageText(terminal.message), "digest turn");
				assert.equal(requests.length, 2);
				assert.equal(requests[1]?.conversationId, null);
				assert.equal(handoff.has(key), false);
				if (engine === "acp") {
					assert.equal(requests[1]?.prompt, COMPACTION_RESUME_PROMPT);
				} else {
					assert.ok(requests[1]?.prompt.includes(DIGEST_PREAMBLE));
					assert.ok(requests[1]?.prompt.endsWith(COMPACTION_RESUME_PROMPT));
				}
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});
	}
});

// The preempt (#33) tombstones the parked call and session_compact rotates
// the binding. The next pass then sees the tombstone's toolResult in the
// kept tail: its late delivery must reach the FRESH conversation together
// with the compaction digest, not as a context-free late prompt, and the
// handoff latch must be consumed by a pass that actually shipped it.
test.each(["stream-json", "acp"] as const)(`[%s] late tombstone delivery into a fresh conversation ships the digest and binds`, async (engine) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agy-33-late-fresh-${engine}-`));
	try {
		const requests: DriverTurnRequest[] = [];
		const driver = makeFakeDriver([{ outcome: okOutcome("conv-fresh", "late turn") }], requests);
		const store = new SessionStore(path.join(dir, "sessions.json"));
		const rt = new ToolRoundTrips(driver);
		driver.onTurnEnd = (outcome) => rt.failAll(`turn end (${outcome.status})`);
		const handoff = new Set<string>();
		const streamSimple = createStreamSimple({
			entries: [{ id: model.id, full: "gemini-3.8-flash" }],
			store,
			driver,
			...(engine === "acp" ? { acpDriver: driver, engine } : { engine }),
			roundTrips: rt,
			pendingCompactionHandoff: handoff,
		});
		const opts = { cwd: dir, sessionId: "late-fresh-sess" } as unknown as SimpleStreamOptions;
		const key = sessionKey(opts, dir, engine);

		// The preempt shape: a parked call tombstones (failAll via the turn-end
		// hook), then the rotation deletes the binding.
		const parkedHandle = {
			id: "parked-turn",
			outcome: new Promise<never>(() => {}),
			next: async () => null,
			pushExternal: () => {},
		} satisfies TurnHandle as unknown as TurnHandle;
		driver.setActiveHandle(parkedHandle);
		const parkedPromise = rt
			.onToolCall("park-1", "AskClaude", {}, new AbortController().signal)
			.then(
				() => "resolved" as const,
				() => "rejected" as const,
			);
		driver.setActiveHandle(null);
		rt.failAll("turn end (ERROR)");
		assert.equal(await parkedPromise, "rejected");
		assert.equal(rotateSessionOnCompaction(store, key, handoff), null);
		assert.deepEqual(rt.deadIds, ["park-1"]);

		await drainTerminal(
			streamSimple(
				model,
				normalizeContext({
					messages: [compaction("Key decision: keep SQLite schema v2."), toolResultMsg("park-1", "AskClaude", "the parked result")],
				}),
				opts,
			),
		);
		assert.equal(requests.length, 1);
		const prompt = requests[0]?.prompt ?? "";
		assert.ok(prompt.includes("the parked result"), "late tombstone result must ride the prompt");
		if (engine === "acp") {
			assert.match(requests[0]?.contextBlock?.text ?? "", /keep SQLite schema v2/, "digest must ship to the fresh conversation");
		} else {
			assert.ok(prompt.includes(DIGEST_PREAMBLE));
			assert.ok(prompt.includes("keep SQLite schema v2"));
		}
		assert.equal(store.get(key)?.conversationId, "conv-fresh");
		assert.equal(handoff.has(key), false, "latch consumed by the pass that shipped the digest");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// A stale escalated ack in the kept tail makes a post-rotation pass look
// like a continuation. The orphaned escalation must be redelivered into
// the fresh conversation (or a new one), never into the rotated-away id:
// settling there would destroy the fresh binding.
test.each(["stream-json", "acp"] as const)(`[%s] orphaned escalation redelivers into the fresh binding, not the rotated-away id`, async (engine) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agy-33-orphan-${engine}-`));
	try {
		const requests: DriverTurnRequest[] = [];
		// Request 0 binds conv-old; later dispatches land conv-fresh.
		const convByRequest = ["conv-old", "conv-fresh"];
		let orphanHandle: TurnHandle | null = null;
		const driver = {
			get activeHandle() {
				return orphanHandle;
			},
			kickIdle: () => {},
			reentry: () => null,
			snapshot: () => ({ state: "ready", conversationId: undefined, stats: {} }),
			run: async (opts: DriverTurnRequest) => {
				requests.push(opts);
				const idx = Math.min(requests.length - 1, convByRequest.length - 1);
				return {
					id: `fake-turn-${idx}`,
					outcome: Promise.resolve(okOutcome(convByRequest[idx]!, "orphan turn")),
					next: async () => null,
					pushExternal: () => {},
				} satisfies TurnHandle as unknown as TurnHandle;
			},
		} as unknown as StreamDriver;
		const store = new SessionStore(path.join(dir, "sessions.json"));
		const rt = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 1 });
		const handoff = new Set<string>();
		const streamSimple = createStreamSimple({
			entries: [{ id: model.id, full: "gemini-3.8-flash" }],
			store,
			driver,
			...(engine === "acp" ? { acpDriver: driver, engine } : { engine }),
			roundTrips: rt,
			pendingCompactionHandoff: handoff,
		});
		const opts = { cwd: dir, sessionId: "orphan-sess" } as unknown as SimpleStreamOptions;
		const key = sessionKey(opts, dir, engine);

		await drainTerminal(streamSimple(model, normalizeContext({ messages: [user("bind")] }), opts));
		assert.equal(store.get(key)?.conversationId, "conv-old");

		// Escalation stamped with the old conversation, then compaction
		// rotation: the ack toolResult stays in the kept tail while the
		// escalation stays pending (spared).
		orphanHandle = {
			id: "old-turn",
			outcome: new Promise<never>(() => {}),
			next: async () => null,
			pushExternal: () => {},
		} satisfies TurnHandle as unknown as TurnHandle;
		const ack = rt.onToolCall("esc-1", "run_command", {}, new AbortController().signal);
		await ack;
		rt.stampConversation("conv-old");
		orphanHandle = null;
		assert.equal(rotateSessionOnCompaction(store, key, handoff), "conv-old");

		// Gated handoff pass: the stale ack must not steer this into the old
		// conversation; the digest dispatches fresh and the orphan is claimed
		// for the fresh conversation.
		await drainTerminal(
			streamSimple(
				model,
				normalizeContext({ messages: [compaction("Key decision: keep SQLite schema v2."), toolResultMsg("esc-1", "run_command", "escalated ack")] }),
				opts,
			),
		);
		assert.equal(requests.length, 2, "digest dispatch, no quiet settle (request 0 = the bind pass)");
		assert.equal(requests[1]?.conversationId, null, "must not redeliver into the rotated-away conversation");
		assert.equal(store.get(key)?.conversationId, "conv-fresh");
		assert.equal(handoff.has(key), false);

		// A later user prompt over the stale ack must dispatch into the fresh
		// binding and leave it intact.
		const terminal = await drainTerminal(
			streamSimple(
				model,
				normalizeContext({ messages: [compaction("Key decision: keep SQLite schema v2."), toolResultMsg("esc-1", "run_command", "escalated ack"), user("now do the next step")] }),
				opts,
			),
			);
		assert.equal(terminal.type, "done");
		// One side trip into the conversation where the escalated question was
		// asked: the strand and the user run ship together in one prompt, and
		// the sweep must not repeat the user text the dispatch already carried.
		assert.equal(requests.length, 3);
		assert.equal(requests[2]?.conversationId, "conv-old");
		const redeliveryPrompt = requests[2]?.prompt ?? "";
		assert.match(redeliveryPrompt, /Late tool delivery/);
		assert.equal((redeliveryPrompt.match(/now do the next step/g) ?? []).length, 1);
		assert.equal(store.get(key)?.conversationId, "conv-fresh");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function messageText(message: AssistantMessage): string {
	return message.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join("");
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
