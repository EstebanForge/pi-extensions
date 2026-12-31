// Steering vs the park: a user message pi delivers into its context while an
// agy turn is parked on a bridge round-trip never reaches agy - the
// continuation pass re-attaches to the parked turn and sends no new user
// event, and pi's queue is already drained so nothing re-triggers. The
// transcript orders it [toolResult, user]; the model answers the pre-park
// work and the turn ends idle (Baluard session 2026-11-25 11:54:21). The
// provider must late-deliver those messages to agy after the parked turn
// ends, and hold the watermark when that delivery fails to start.
//
// Hardened against the round-2 review: the delivery floor is a per-session
// dispatch cursor, not the first-pending-toolResult anchor (a steer from an
// EARLIER park of a chain sits before the newer park's toolResult); the
// watermark hold also holds the boundary fingerprint; a steer leads a fresh
// dispatch when the parked turn is already gone; oversized steers are
// visibly truncated on stream-json (issue #2 silent drop).
//
// Issue #38: on ACP the steer prefers the CARRIER - it rides the parked
// call's HTTP response as extra content blocks, so the model sees it at its
// next inference. Escalated entries, stream-json, dead turns and unbound
// records fall back to the late delivery above. A steer that ships inside a
// fresh dispatch (own prompt or joined with stranded results) must ship
// exactly once: the post-outcome sweep stays off.
//
// Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { normalizeContext, type Api, type AssistantMessage, type Message, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import {
	STREAM_JSON_PROMPT_MARGIN,
	STREAM_JSON_PROMPT_CAP,
	ToolRoundTrips,
	boundaryFingerprint,
	createStreamSimple,
} from "../src/provider.ts";
import { SessionStore } from "../src/sessions.ts";
import { OUTBOUND_FRAME_BUDGET_BYTES, measurePromptFrame } from "../src/acp/frame-pack.ts";
import type { StreamDriver, DriverActivity, DriverTurnRequest } from "../src/driver.ts";
import type { TurnDriver } from "../src/driver-types.ts";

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

const ENTRIES = [{ full: "gemini-3.6-flash", id: "gemini-flash" }];

/** Isolated cwd per test: the provider's steering cursor and the session
 *  record are keyed by `cwd:<cwd>`, so tests must not share a key. */
function tmpWorkspace(): { cwd: string; key: string } {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agy-steer-"));
	return { cwd, key: `cwd:${cwd}` };
}

function stream(
	rtx: ToolRoundTrips,
	driver: StreamDriver,
	store: SessionStore,
	cwd: string,
	engine?: "stream-json" | "acp",
	extra?: { leanAgent?: boolean; canFoldLean?: () => boolean },
) {
	return createStreamSimple({
		entries: ENTRIES,
		store,
		driver,
		roundTrips: rtx,
		leanAgent: extra?.leanAgent,
		canFoldLean: extra?.canFoldLean,
		// The runtime engine label comes from selected === acpDriver, so an
		// "acp" test must mount the fake AS the acpDriver or deps.engine reads
		// stream-json and the carrier gate stays off.
		...(engine === "acp" ? { acpDriver: driver as unknown as TurnDriver, engine } : engine ? { engine } : {}),
	});
}

/** Fake driver: reentry() returns the live handle when liveReentry is set
 *  (model mid-turn on a parked bridge call); run() calls are recorded. The
 *  outcome conversation resolves at await time so tests can set it late. */
class RecordingDriver {
	seen: { opts?: DriverTurnRequest } = {};
	runCalls = 0;
	liveReentry = false;
	failRun = false;
	outcomeError = false;
	outcomeConv = "conv-fake";
	#handle() {
		return {
			id: "fake-turn",
			outcome: Promise.resolve().then(() => ({
				status: this.outcomeError ? ("ERROR" as const) : ("OK" as const),
				...(this.outcomeError ? { error: "boom" } : { response: "ok" }),
				finished: true,
				aborted: false,
				conversationId: this.outcomeConv,
			})),
			next: async (): Promise<DriverActivity | null> => null,
			pushExternal: (_a: DriverActivity) => {},
		};
	}
	get activeHandle() {
		return this.#handle();
	}
	kickIdle(): void {}
	reentry() {
		return this.liveReentry ? this.#handle() : null;
	}
	async run(opts: DriverTurnRequest) {
		if (this.failRun) throw new Error("boom");
		this.runCalls += 1;
		this.seen.opts = opts;
		return this.#handle();
	}
}

function toolResultMessage(callId: string, text: string): Message {
	return {
		role: "toolResult",
		toolCallId: callId,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: Date.now(),
	} as unknown as Message;
}

function toolUseMessage(callId: string): Message {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: callId, name: "bash", arguments: "{}" }],
		timestamp: Date.now(),
	} as unknown as Message;
}

function userMessage(text: string, images?: Array<{ data: string; mimeType: string }>): Message {
	const content: Array<Record<string, string>> = [{ type: "text", text }];
	for (const img of images ?? []) content.push({ type: "image", data: img.data, mimeType: img.mimeType });
	return { role: "user", content, timestamp: Date.now() } as unknown as Message;
}

async function drain(streamSimple: ReturnType<typeof createStreamSimple>, context: TranscriptContext, cwd: string): Promise<AssistantMessage[]> {
	const errors: AssistantMessage[] = [];
	const stream = streamSimple(model, context, { cwd } as unknown as SimpleStreamOptions);
	for await (const ev of stream) {
		if (ev.type === "error") errors.push(ev.error);
	}
	return errors;
}

const STEER = "And amend the spaces if they are missing";

function rtFor(d: RecordingDriver, escalateAfterMs = 5_000): ToolRoundTrips {
	return new ToolRoundTrips(d as unknown as StreamDriver, undefined, { escalateAfterMs });
}

test("steering: a user message landing mid-park is delivered to agy after the parked turn ends", async () => {
	const d = new RecordingDriver();
	d.liveReentry = true;
	d.outcomeConv = "conv-b";
	const { cwd, key } = tmpWorkspace();
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	const rt = rtFor(d);
	rt.onToolCall("c1", "bash", {}, new AbortController().signal);
	rt.stampConversation("conv-b");

	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "pushed to origin"), userMessage(STEER)],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, store, cwd), context, cwd);
	// The reentered parked turn settles without a run(); the steer is the
	// only late run, addressed to the conversation that was parked.
	assert.equal(d.runCalls, 1);
	assert.equal(d.seen.opts?.conversationId, "conv-b");
	assert.equal(d.seen.opts?.prompt, STEER);
	assert.equal(errors.length, 0);
	assert.equal(store.get(key)?.lastMessageCount, 2);
});

test("steering: a plain continuation without a user message starts no late run", async () => {
	const d = new RecordingDriver();
	d.liveReentry = true;
	const { cwd } = tmpWorkspace();
	const rt = rtFor(d);
	rt.onToolCall("c1", "bash", {}, new AbortController().signal);

	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "pushed to origin")],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, new SessionStore(path.join(cwd, "sessions.json")), cwd), context, cwd);
	assert.equal(d.runCalls, 0);
	assert.equal(errors.length, 0);
});

test("steering: image blocks ride the late delivery", async () => {
	const d = new RecordingDriver();
	d.liveReentry = true;
	d.outcomeConv = "conv-b";
	const { cwd } = tmpWorkspace();
	const rt = rtFor(d);
	rt.onToolCall("c1", "bash", {}, new AbortController().signal);
	rt.stampConversation("conv-b");
	const IMG = { data: "aWNvbg==", mimeType: "image/png" };

	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "pushed"), userMessage(STEER, [IMG])],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, new SessionStore(path.join(cwd, "sessions.json")), cwd), context, cwd);
	assert.equal(d.runCalls, 1);
	assert.deepEqual(d.seen.opts?.images, [IMG]);
	assert.equal(errors.length, 0);
});

test("steering: several steered messages join a single late prompt", async () => {
	const d = new RecordingDriver();
	d.liveReentry = true;
	d.outcomeConv = "conv-b";
	const { cwd } = tmpWorkspace();
	const rt = rtFor(d);
	rt.onToolCall("c1", "bash", {}, new AbortController().signal);
	rt.stampConversation("conv-b");

	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "pushed"), userMessage("first note"), userMessage(STEER)],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, new SessionStore(path.join(cwd, "sessions.json")), cwd), context, cwd);
	assert.equal(d.runCalls, 1);
	assert.equal(d.seen.opts?.prompt, `first note\n\n${STEER}`);
	assert.equal(errors.length, 0);
});

test("steering: a stranded escalated result and a steer combine into one late prompt", async () => {
	const d = new RecordingDriver();
	d.liveReentry = true;
	d.outcomeConv = "conv-b";
	const { cwd } = tmpWorkspace();
	const rt = rtFor(d, 30);
	const escalated = rt.onToolCall("c1", "ask_user_question", {}, new AbortController().signal);
	assert.deepEqual(await escalated, { escalated: true, callId: "c1", name: "ask_user_question" });
	rt.stampConversation("conv-b");

	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "USER ANSWER"), userMessage(STEER)],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, new SessionStore(path.join(cwd, "sessions.json")), cwd), context, cwd);
	assert.equal(d.runCalls, 1);
	const prompt = d.seen.opts?.prompt ?? "";
	assert.match(prompt, /Late tool delivery/);
	assert.match(prompt, /USER ANSWER/);
	assert.match(prompt, new RegExp(STEER));
	assert.equal(d.seen.opts?.conversationId, "conv-b");
	assert.equal(errors.length, 0);
});

test("steering: a failed late start holds the watermark and boundary so the digest re-offers the steer", async () => {
	const d = new RecordingDriver();
	d.liveReentry = true;
	d.failRun = true;
	d.outcomeConv = "conv-x";
	const { cwd, key } = tmpWorkspace();
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	store.set(key, { conversationId: "conv-x", lastStepIdx: -1, lastMessageCount: 1 });
	const rt = rtFor(d);
	rt.onToolCall("c1", "bash", {}, new AbortController().signal);

	const steerMsg = userMessage(STEER);
	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "pushed"), steerMsg],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, store, cwd), context, cwd);
	// The late run never started: the settle must not claim the steer, and
	// the held boundary must match the last claimed message or the next turn
	// misreads the transcript as mutated and resets the delta to full history.
	assert.equal(d.runCalls, 0);
	const rec = store.get(key);
	assert.ok(rec);
	assert.equal(rec.conversationId, "conv-x");
	assert.equal(rec.lastMessageCount, 1);
	const normalized = context.messages as Message[];
	assert.equal(rec.digestBoundary, boundaryFingerprint(normalized[0]));
	assert.equal(errors.length, 0);
});

test("steering: a steer from an earlier park of a chain is delivered on a later pass", async () => {
	const d = new RecordingDriver();
	d.outcomeConv = "conv-c";
	const { cwd, key } = tmpWorkspace();
	const store = new SessionStore(path.join(cwd, "sessions.json"));

	// Pass 0: the fresh dispatch that started the turn (prompt ends at index 1).
	const rt0 = rtFor(d);
	{
		const context: TranscriptContext = normalizeContext({
			systemPrompt: undefined,
			messages: [userMessage("remove the fingerprint from the footer")],
		});
		const errors = await drain(stream(rt0, d as unknown as StreamDriver, store, cwd), context, cwd);
		assert.equal(d.runCalls, 1);
		assert.equal(errors.length, 0);
	}
	assert.equal(store.get(key)?.lastMessageCount, 1);

	// Pass 2: the steer landed during the FIRST park (c1, already resolved
	// by its own earlier pass); c2 is the pending park this pass resolves.
	// The first-pending-toolResult anchor is c2's result, which sits AFTER
	// the steer - the dispatch cursor, not the anchor, must find it.
	d.liveReentry = true;
	const rt2 = rtFor(d);
	rt2.onToolCall("c2", "bash", {}, new AbortController().signal);
	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [
			userMessage("remove the fingerprint from the footer"),
			toolUseMessage("c1"),
			toolResultMessage("c1", "pushed"),
			userMessage(STEER),
			toolUseMessage("c2"),
			toolResultMessage("c2", "pushed again"),
		],
	});
	const errors = await drain(stream(rt2, d as unknown as StreamDriver, store, cwd), context, cwd);
	assert.equal(d.runCalls, 2);
	assert.equal(d.seen.opts?.prompt, STEER);
	assert.equal(d.seen.opts?.conversationId, "conv-c");
	assert.equal(errors.length, 0);
	// The steer reached agy before the settle: the record claims the tail.
	assert.equal(store.get(key)?.lastMessageCount, 6);
});

test("steering: a steer leads the fresh dispatch when the parked turn is already gone", async () => {
	const d = new RecordingDriver();
	d.outcomeConv = "conv-d";
	const { cwd, key } = tmpWorkspace();
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	store.set(key, { conversationId: "conv-d", lastStepIdx: -1, lastMessageCount: 1 });
	const rt = rtFor(d);
	rt.onToolCall("c1", "bash", {}, new AbortController().signal);

	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "pushed"), userMessage(STEER)],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, store, cwd), context, cwd);
	// No live turn to re-enter: the steer becomes the fresh dispatch's own
	// prompt against the bound conversation instead of an error stop.
	assert.equal(d.runCalls, 1);
	assert.equal(d.seen.opts?.prompt, STEER);
	assert.equal(d.seen.opts?.conversationId, "conv-d");
	assert.equal(errors.length, 0);
	assert.equal(store.get(key)?.lastMessageCount, 2);
});

test("steering: an oversized steer is visibly truncated on stream-json", async () => {
	const d = new RecordingDriver();
	d.liveReentry = true;
	d.outcomeConv = "conv-s";
	const { cwd } = tmpWorkspace();
	const rt = rtFor(d);
	rt.onToolCall("c1", "bash", {}, new AbortController().signal);
	rt.stampConversation("conv-s");
	const big = "y".repeat(STREAM_JSON_PROMPT_CAP + 8_192);

	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "pushed"), userMessage(big)],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, new SessionStore(path.join(cwd, "sessions.json")), cwd, "stream-json"), context, cwd);
	assert.equal(d.runCalls, 1);
	const prompt = d.seen.opts?.prompt ?? "";
	assert.match(prompt, /^\[truncated\]/);
	assert.ok(Buffer.byteLength(prompt, "utf8") <= STREAM_JSON_PROMPT_CAP - STREAM_JSON_PROMPT_MARGIN);
	assert.equal(errors.length, 0);
});

test("steering: an oversized steered redelivery packs under the frame budget on ACP", async () => {
	// Live park + a non-user tail: the carrier is off (willCarrySteer needs a
	// user tail) and the steer leads no fresh dispatch (the trailing run is
	// empty), so the post-outcome redelivery is the steer's only delivery
	// window. Its 3 MB image must move to disk instead of blowing the frame.
	const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-steer-pack-"));
	const prevTmpdir = process.env.TMPDIR;
	process.env.TMPDIR = stageRoot;
	const d = new RecordingDriver();
	d.liveReentry = true;
	d.outcomeConv = "conv-b";
	try {
		const { cwd } = tmpWorkspace();
		const store = new SessionStore(path.join(cwd, "sessions.json"));
		const rt = rtFor(d);
		rt.onToolCall("c1", "bash", {}, new AbortController().signal);
		rt.onToolCall("c2", "bash", {}, new AbortController().signal);
		rt.stampConversation("conv-b");
		const BIG = { data: Buffer.alloc(3 * 1024 * 1024, 7).toString("base64"), mimeType: "image/png" };

		const context: TranscriptContext = normalizeContext({
			systemPrompt: undefined,
			messages: [toolResultMessage("c1", "first result"), userMessage(STEER, [BIG]), toolResultMessage("c2", "second result")],
		});
		const errors = await drain(stream(rt, d as unknown as StreamDriver, store, cwd, "acp"), context, cwd);
		assert.equal(d.runCalls, 1, "the redelivery is the only run");
		assert.equal(d.seen.opts?.images, undefined, "the oversized steer image moved to disk");
		assert.match(d.seen.opts?.prompt ?? "", /read tool/i);
		assert.ok(
			measurePromptFrame({ prompt: d.seen.opts?.prompt ?? "", images: d.seen.opts?.images }) <= OUTBOUND_FRAME_BUDGET_BYTES,
			"the dispatched redelivery frame fits the budget",
		);
		assert.equal(errors.length, 0);
	} finally {
		if (prevTmpdir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = prevTmpdir;
		fs.rmSync(stageRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	}
});

test("steering: late redelivery preserves leanSystemPrompt on lean ACP (issue #96 item 2)", async () => {
	const prevOptIn = process.env.AGY_ACP_LEAN_AGENT_OPT_IN;
	const prevFold = process.env.AGY_ACP_LEAN_SYSTEM_PROMPT;
	const prevSys = process.env.AGY_SYSTEM_PROMPT;
	process.env.AGY_ACP_LEAN_AGENT_OPT_IN = "on";
	process.env.AGY_ACP_LEAN_SYSTEM_PROMPT = "on";
	process.env.AGY_SYSTEM_PROMPT = "on";
	const d = new RecordingDriver();
	d.outcomeConv = "conv-steer-fold";
	try {
		const { cwd } = tmpWorkspace();
		const store = new SessionStore(path.join(cwd, "sessions.json"));
		const rt = rtFor(d);
		const s = stream(rt, d as unknown as StreamDriver, store, cwd, "acp", { leanAgent: true, canFoldLean: () => true });
		const SYS = "Keep this folded system prompt across steered redelivery.";

		// Turn 1: fresh turn pins SYS in foldedSysPromptByConversation for conv-steer-fold.
		await drain(s, normalizeContext({ systemPrompt: SYS, messages: [userMessage("start")] }), cwd);
		assert.equal(d.seen.opts?.leanSystemPrompt, SYS);

		// Turn 2: parked live turn with a steer arriving mid-turn -> post-outcome redelivery.
		d.runCalls = 0;
		d.liveReentry = true;
		rt.onToolCall("c1", "bash", {}, new AbortController().signal);
		rt.onToolCall("c2", "bash", {}, new AbortController().signal);
		rt.stampConversation("conv-steer-fold");
		const errors = await drain(
			s,
			normalizeContext({
				systemPrompt: SYS,
				messages: [toolResultMessage("c1", "first"), userMessage(STEER), toolResultMessage("c2", "second")],
			}),
			cwd,
		);
		assert.equal(errors.length, 0);
		assert.equal(d.runCalls, 1, "the redelivery is the only run");
		assert.equal(d.seen.opts?.leanSystemPrompt, SYS, "redelivery must pass the pinned leanSystemPrompt");
	} finally {
		if (prevOptIn === undefined) delete process.env.AGY_ACP_LEAN_AGENT_OPT_IN;
		else process.env.AGY_ACP_LEAN_AGENT_OPT_IN = prevOptIn;
		if (prevFold === undefined) delete process.env.AGY_ACP_LEAN_SYSTEM_PROMPT;
		else process.env.AGY_ACP_LEAN_SYSTEM_PROMPT = prevFold;
		if (prevSys === undefined) delete process.env.AGY_SYSTEM_PROMPT;
		else process.env.AGY_SYSTEM_PROMPT = prevSys;
	}
});

function seedBound(store: SessionStore, key: string, conversation: string): void {
	// ACP tests pass the engine-scoped key (`${key}@acp`): sessionKey scopes
	// store records per engine, so an unsuffixed seed is invisible to an
	// acp-engine pass.
	store.set(key, { conversationId: conversation, lastStepIdx: -1, lastMessageCount: 1 });
}

function contentTexts(response: unknown): string[] {
	const blocks = (response as { content: Array<{ type: string; text?: string }> }).content;
	return blocks.filter((b) => b.type === "text").map((b) => b.text ?? "");
}

function contentImages(response: unknown): Array<{ data: string; mimeType: string }> {
	const blocks = (response as { content: Array<{ type: string; data?: string; mimeType?: string }> }).content;
	return blocks.filter((b) => b.type === "image").map((b) => ({ data: b.data ?? "", mimeType: b.mimeType ?? "" }));
}

test("steering: ACP carries the steer inside the resolved tool result", async () => {
	const d = new RecordingDriver();
	d.liveReentry = true;
	d.outcomeConv = "conv-b";
	const { cwd, key } = tmpWorkspace();
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	seedBound(store, `${key}@acp`, "conv-b");
	const rt = rtFor(d);
	const parked1 = rt.onToolCall("c1", "bash", {}, new AbortController().signal);

	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "pushed to origin"), userMessage(STEER)],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, store, cwd, "acp"), context, cwd);
	// The live turn absorbs the steer through the parked call's HTTP response:
	// no late run, and the settle claims the tail.
	assert.equal(d.runCalls, 0);
	const texts = contentTexts(await parked1);
	assert.equal(texts.length, 2);
	assert.equal(texts[0], "pushed to origin");
	assert.match(texts[1], /supersedes/);
	assert.match(texts[1], new RegExp(STEER));
	assert.equal(store.get(`${key}@acp`)?.lastMessageCount, 2);
	assert.equal(errors.length, 0);
});

test("steering: carrier joins several steers on the last carriable result of a batch", async () => {
	const d = new RecordingDriver();
	d.liveReentry = true;
	d.outcomeConv = "conv-b";
	const { cwd, key } = tmpWorkspace();
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	seedBound(store, `${key}@acp`, "conv-b");
	const rt = rtFor(d);
	const parked1 = rt.onToolCall("c1", "bash", {}, new AbortController().signal);
	const parked2 = rt.onToolCall("c2", "bash", {}, new AbortController().signal);

	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "first"), toolResultMessage("c2", "second"), userMessage("note one"), userMessage(STEER)],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, store, cwd, "acp"), context, cwd);
	assert.equal(d.runCalls, 0);
	// c1's response is untouched; c2 (the last carriable result) carries both
	// steers joined in one block.
	assert.deepEqual(contentTexts(await parked1), ["first"]);
	const texts = contentTexts(await parked2);
	assert.equal(texts.length, 2);
	assert.match(texts[1], /note one/);
	assert.match(texts[1], new RegExp(STEER));
	assert.equal(errors.length, 0);
});

test("steering: carrier rides steer image blocks on ACP", async () => {
	const d = new RecordingDriver();
	d.liveReentry = true;
	d.outcomeConv = "conv-b";
	const { cwd, key } = tmpWorkspace();
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	seedBound(store, `${key}@acp`, "conv-b");
	const rt = rtFor(d);
	const parked1 = rt.onToolCall("c1", "bash", {}, new AbortController().signal);
	const IMG = { data: "aWNvbg==", mimeType: "image/png" };

	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "pushed"), userMessage(STEER, [IMG])],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, store, cwd, "acp"), context, cwd);
	assert.equal(d.runCalls, 0);
	const response = await parked1;
	assert.deepEqual(contentImages(response), [IMG]);
	const texts = contentTexts(response);
	assert.equal(texts.length, 2);
	assert.match(texts[1], new RegExp(STEER));
	assert.equal(errors.length, 0);
});

test("steering: an escalated-only batch never carries; the steer falls back to late delivery", async () => {
	const d = new RecordingDriver();
	d.liveReentry = true;
	d.outcomeConv = "conv-b";
	const { cwd, key } = tmpWorkspace();
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	seedBound(store, `${key}@acp`, "conv-b");
	const rt = rtFor(d, 30);
	const escalated = rt.onToolCall("c1", "ask_user_question", {}, new AbortController().signal);
	assert.deepEqual(await escalated, { escalated: true, callId: "c1", name: "ask_user_question" });
	rt.stampConversation("conv-b");

	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "USER ANSWER"), userMessage(STEER)],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, store, cwd, "acp"), context, cwd);
	// Escalated entries settle through the poll registry: their HTTP response
	// was answered with the poll handle long ago, so the steer must arrive via
	// the late run, once.
	assert.equal(d.runCalls, 1);
	const prompt = d.seen.opts?.prompt ?? "";
	assert.match(prompt, /Late tool delivery/);
	assert.match(prompt, new RegExp(STEER));
	assert.equal(errors.length, 0);
});

test("steering: no bound conversation, no carry", async () => {
	const d = new RecordingDriver();
	d.liveReentry = true;
	d.outcomeConv = "conv-b";
	const { cwd } = tmpWorkspace();
	const rt = rtFor(d);
	const parked1 = rt.onToolCall("c1", "bash", {}, new AbortController().signal);
	rt.stampConversation("conv-b");

	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "pushed"), userMessage(STEER)],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, new SessionStore(path.join(cwd, "sessions.json")), cwd, "acp"), context, cwd);
	assert.deepEqual(contentTexts(await parked1), ["pushed"]);
	assert.equal(d.runCalls, 1);
	assert.equal(d.seen.opts?.prompt, STEER);
	assert.equal(errors.length, 0);
});

test("steering: a steer that is not the last message does not carry", async () => {
	const d = new RecordingDriver();
	d.liveReentry = true;
	d.outcomeConv = "conv-b";
	const { cwd, key } = tmpWorkspace();
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	seedBound(store, `${key}@acp`, "conv-b");
	const rt = rtFor(d);
	const parked1 = rt.onToolCall("c1", "bash", {}, new AbortController().signal);
	const parked2 = rt.onToolCall("c2", "bash", {}, new AbortController().signal);

	// The steer landed while the SECOND tool still ran: the transcript tail is
	// c2's result, not the steer, so the pass must not cut in ahead of it.
	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "first"), userMessage(STEER), toolResultMessage("c2", "second")],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, store, cwd, "acp"), context, cwd);
	assert.deepEqual(contentTexts(await parked1), ["first"]);
	assert.deepEqual(contentTexts(await parked2), ["second"]);
	assert.equal(d.runCalls, 1);
	assert.equal(d.seen.opts?.prompt, STEER);
	assert.equal(errors.length, 0);
});

test("steering: stream-json never carries the steer in the tool result", async () => {
	const d = new RecordingDriver();
	d.liveReentry = true;
	d.outcomeConv = "conv-b";
	const { cwd, key } = tmpWorkspace();
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	seedBound(store, `${key}@acp`, "conv-b");
	const rt = rtFor(d);
	const parked1 = rt.onToolCall("c1", "bash", {}, new AbortController().signal);
	rt.stampConversation("conv-b");

	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "pushed"), userMessage(STEER)],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, store, cwd, "stream-json"), context, cwd);
	assert.deepEqual(contentTexts(await parked1), ["pushed"]);
	assert.equal(d.runCalls, 1);
	assert.equal(d.seen.opts?.prompt, STEER);
	assert.equal(errors.length, 0);
});

test("steering: a steer leading a fresh dispatch with stranded results ships exactly once", async () => {
	const d = new RecordingDriver();
	d.outcomeConv = "conv-b";
	const { cwd, key } = tmpWorkspace();
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	seedBound(store, `${key}@acp`, "conv-b");
	const rt = rtFor(d, 30);
	const escalated = rt.onToolCall("c1", "ask_user_question", {}, new AbortController().signal);
	assert.deepEqual(await escalated, { escalated: true, callId: "c1", name: "ask_user_question" });
	rt.stampConversation("conv-b");

	// Dead parked turn + a stranded escalated result + a steer: the dispatch
	// prompt joins both, and the post-outcome sweep must not repeat the steer.
	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "USER ANSWER"), userMessage(STEER)],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, store, cwd, "acp"), context, cwd);
	assert.equal(d.runCalls, 1);
	const prompt = d.seen.opts?.prompt ?? "";
	assert.match(prompt, /Late tool delivery/);
	assert.match(prompt, /USER ANSWER/);
	assert.equal((prompt.match(new RegExp(STEER, "g")) ?? []).length, 1);
	assert.equal(d.seen.opts?.conversationId, "conv-b");
	assert.equal(store.get(`${key}@acp`)?.lastMessageCount, 2);
	assert.equal(errors.length, 0);
});

test("steering: an image-only steer ships once when the turn is already gone", async () => {
	const d = new RecordingDriver();
	d.outcomeConv = "conv-b";
	const { cwd, key } = tmpWorkspace();
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	seedBound(store, `${key}@acp`, "conv-b");
	const rt = rtFor(d);
	rt.onToolCall("c1", "bash", {}, new AbortController().signal);
	const IMG = { data: "aWNvbg==", mimeType: "image/png" };

	// The dispatch carries the image itself (prompt null, images non-empty):
	// the sweep must stay off or the same pixels ship twice.
	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "pushed"), userMessage("", [IMG])],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, store, cwd, "acp"), context, cwd);
	assert.equal(d.runCalls, 1);
	assert.deepEqual(d.seen.opts?.images, [IMG]);
	assert.equal(errors.length, 0);
});

test("steering: an earlier steer outside the trailing run still delivers", async () => {
	const d = new RecordingDriver();
	d.outcomeConv = "conv-b";
	const { cwd, key } = tmpWorkspace();
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	seedBound(store, `${key}@acp`, "conv-b");
	const rt = rtFor(d);
	rt.onToolCall("c1", "bash", {}, new AbortController().signal);
	rt.onToolCall("c2", "bash", {}, new AbortController().signal);
	const EARLY = "first: stop the server";

	// The watermark trim puts runStart at the LAST steer; the earlier one
	// sits outside the run, so the sweep must stay on and deliver it.
	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [
			toolUseMessage("c1"),
			toolResultMessage("c1", "done"),
			userMessage(EARLY),
			toolUseMessage("c2"),
			toolResultMessage("c2", "done again"),
			userMessage(STEER),
		],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, store, cwd, "acp"), context, cwd);
	assert.equal(d.runCalls, 2);
	const sweepPrompt = d.seen.opts?.prompt ?? "";
	assert.match(sweepPrompt, new RegExp(EARLY));
	assert.equal((sweepPrompt.match(new RegExp(EARLY, "g")) ?? []).length, 1);
	assert.equal(errors.length, 0);
});

test("steering: carry followed by an error holds the watermark", async () => {
	const d = new RecordingDriver();
	d.liveReentry = true;
	d.outcomeError = true;
	d.outcomeConv = "conv-b";
	const { cwd, key } = tmpWorkspace();
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	seedBound(store, `${key}@acp`, "conv-b");
	const rt = rtFor(d);
	const parked1 = rt.onToolCall("c1", "bash", {}, new AbortController().signal);

	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "pushed"), userMessage(STEER)],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, store, cwd, "acp"), context, cwd);
	// The steer reached the HTTP response, but the turn failed: the record
	// stays pre-turn so the digest re-offers the steer next turn.
	assert.deepEqual(contentTexts(await parked1).length, 2);
	assert.equal(d.runCalls, 0);
	const rec = store.get(`${key}@acp`);
	assert.ok(rec);
	assert.equal(rec.lastMessageCount, 1);
	assert.equal(errors.length, 1);
});

test("steering: an rt-kind pending park never carries", async () => {
	const d = new RecordingDriver();
	d.liveReentry = true;
	d.outcomeConv = "conv-b";
	const { cwd, key } = tmpWorkspace();
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	seedBound(store, `${key}@acp`, "conv-b");
	const rt = rtFor(d);
	rt.track("c1", "bash");

	const context: TranscriptContext = normalizeContext({
		systemPrompt: undefined,
		messages: [toolResultMessage("c1", "pushed"), userMessage(STEER)],
	});
	const errors = await drain(stream(rt, d as unknown as StreamDriver, store, cwd, "acp"), context, cwd);
	// No model-facing response body to carry on: the sweep keeps delivery.
	assert.equal(d.runCalls, 1);
	assert.equal(d.seen.opts?.prompt, STEER);
	assert.equal(errors.length, 0);
});
