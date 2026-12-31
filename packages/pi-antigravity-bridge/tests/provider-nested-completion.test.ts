// Nested completions behind a parked turn (issue #92): a foreign session id
// arriving while this session holds a pending bridge park must run on an
// isolated driver (its own queue, sealed, no store state) instead of queueing
// behind the parent's parked turn - and the parent must continue exactly once
// afterwards. Without a park the normal path is unchanged; caller-supplied
// tools and a missing isolated-driver factory fail promptly with a diagnostic.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";
import {
	normalizeContext,
	type Api,
	type AssistantMessage,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ToolRoundTrips, createStreamSimple, sessionKey } from "../src/provider.ts";
import { SessionStore } from "../src/sessions.ts";
import type { DriverActivity, DriverSnapshot, DriverTurnRequest, TurnDriver, TurnHandle, TurnOutcome } from "../src/driver-types.ts";

const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const fakeAgentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-nested-home-"));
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

const ENTRIES = [{ full: "gemini-3.8-flash", id: "gemini-flash" }];

function userMessage(text: string): Message {
	return { role: "user", content: text, timestamp: 1000 } as unknown as Message;
}

function toolResultMessage(callId: string, text: string): Message {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName: "bash",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 2000,
	} as unknown as Message;
}

function okOutcome(response: string, conversationId?: string): TurnOutcome {
	return { status: "OK", response, finished: true, aborted: false, conversationId };
}

interface FakeTurn {
	handle: TurnHandle;
	finish(outcome?: TurnOutcome): void;
}

/** A driver whose run() hands out a controllable handle. `live` models a
 *  parked parent turn: activeHandle/reentry return it. */
class FakeDriver implements TurnDriver {
	runCalls: DriverTurnRequest[] = [];
	reentryCalls = 0;
	closeCalls: Array<{ reason: string; cause?: string }> = [];
	live = false;
	response = "ok";
	activities: DriverActivity[] = [];
	#liveHandle: TurnHandle | null = null;
	#finishLive: (() => void) | null = null;

	constructor(opts: { live?: boolean; response?: string; activities?: DriverActivity[] } = {}) {
		this.live = opts.live === true;
		this.response = opts.response ?? "ok";
		this.activities = opts.activities ?? [];
	}

	installLiveHandle(): TurnHandle {
		const turn = this.#makeTurn(this.response, this.activities);
		this.#liveHandle = turn.handle;
		this.#finishLive = () => turn.finish(okOutcome(this.response));
		this.live = true;
		return turn.handle;
	}

	finishLive(): void {
		this.#finishLive?.();
	}

	#makeTurn(response: string, activities: DriverActivity[]): FakeTurn {
		const queue = [...activities];
		let settle!: (o: TurnOutcome) => void;
		const outcome = new Promise<TurnOutcome>((r) => {
			settle = r;
		});
		const handle: TurnHandle = {
			id: "fake-turn",
			outcome,
			next: async () => queue.shift() ?? null,
			pushExternal: () => {},
		};
		return { handle, finish: (o = okOutcome(response)) => settle(o) };
	}

	get state() {
		return "ready" as const;
	}

	get activeHandle(): TurnHandle | null {
		return this.live ? this.#liveHandle : null;
	}

	set onTurnEnd(_fn: ((outcome: TurnOutcome) => void) | undefined) {}

	async run(request: DriverTurnRequest): Promise<TurnHandle> {
		this.runCalls.push(request);
		const turn = this.#makeTurn(this.response, this.activities);
		queueMicrotask(() => turn.finish(okOutcome(this.response)));
		return turn.handle;
	}

	reentry(): TurnHandle | null {
		this.reentryCalls += 1;
		return this.live ? this.#liveHandle : null;
	}

	kickIdle(): void {}
	snapshot(): DriverSnapshot {
		return { state: "ready", stats: { spawns: 0, turns: 0, reused: 0, recycles: 0, recycleReasons: {} }, lifecycle: [] };
	}
	async close(reason: "recycle" | "shutdown", cause?: string): Promise<void> {
		this.closeCalls.push({ reason, cause });
	}
}

interface Harness {
	cwd: string;
	store: SessionStore;
	parent: FakeDriver;
	roundTrips: ToolRoundTrips;
	isolatedCreated: FakeDriver[];
	streamSimple: ReturnType<typeof createStreamSimple>;
	abortPark: () => void;
}

function harness(engine: "stream-json" | "acp", opts: { withFactory?: boolean; isolatedResponse?: string } = {}): Harness {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agy-nested-"));
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	const parent = new FakeDriver({ live: true, response: "parent ok" });
	parent.installLiveHandle();
	const roundTrips = new ToolRoundTrips(parent);
	const isolatedCreated: FakeDriver[] = [];
	const streamSimple = createStreamSimple({
		entries: ENTRIES,
		store,
		driver: parent,
		...(engine === "acp" ? { acpDriver: parent, engine: "acp" as const } : {}),
		roundTrips,
		...(opts.withFactory === false
			? {}
			: {
					createIsolatedDriver: () => {
						const d = new FakeDriver({ response: opts.isolatedResponse ?? "NESTED ANSWER" });
						isolatedCreated.push(d);
						return d;
					},
				}),
	});
	const controller = new AbortController();
	const parked = roundTrips.onToolCall("c1", "bash", {}, controller.signal);
	parked.catch(() => {});
	return { cwd, store, parent, roundTrips, isolatedCreated, streamSimple, abortPark: () => controller.abort() };
}

async function drain(stream: ReturnType<ReturnType<typeof createStreamSimple>>): Promise<AssistantMessage> {
	for await (const ev of stream) {
		if (ev.type === "done") return ev.message;
		if (ev.type === "error") return ev.error;
	}
	throw new Error("stream ended without terminal event");
}

function foreignCall(
	h: Harness,
	messages: Message[],
	extra: { systemPrompt?: string; tools?: unknown[] } = {},
): ReturnType<ReturnType<typeof createStreamSimple>> {
	const context = normalizeContext({
		systemPrompt: extra.systemPrompt,
		tools: extra.tools as never,
		messages,
	});
	return h.streamSimple(model, context, { cwd: h.cwd, sessionId: "review-abc-123" } as unknown as SimpleStreamOptions, {
		foreign: true,
	});
}

function textOf(msg: AssistantMessage): string {
	return msg.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map((b) => b.text)
		.join("");
}

for (const engine of ["stream-json", "acp"] as const) {
	test(`nested completion behind a parked turn runs isolated and leaves the park intact (${engine})`, async () => {
		const h = harness(engine);
		try {
			const msg = await drain(foreignCall(h, [userMessage("review this diff")]));
			assert.equal(msg.stopReason, "stop");
			assert.equal(textOf(msg), "NESTED ANSWER");
			// The parent driver was never touched by the nested call.
			assert.equal(h.parent.runCalls.length, 0);
			assert.equal(h.parent.reentryCalls, 0);
			// One isolated driver ran the nested prompt and was closed after settle.
			assert.equal(h.isolatedCreated.length, 1);
			const iso = h.isolatedCreated[0]!;
			assert.equal(iso.runCalls.length, 1);
			assert.match(iso.runCalls[0]!.prompt, /review this diff/);
			assert.deepEqual(iso.closeCalls.map((c) => c.reason), ["shutdown"]);
			// The parent's park was not consumed by the nested call.
			assert.deepEqual(h.roundTrips.pendingIds, ["c1"]);
			// No store record for the synthetic session key.
			const key = sessionKey({ sessionId: "review-abc-123" } as never, h.cwd, "acp", true);
			assert.equal(h.store.get(key), null);
		} finally {
			h.abortPark();
		}
	});

	test(`parent continuation after the nested completion attaches exactly once (${engine})`, async () => {
		const h = harness(engine);
		try {
			const nested = await drain(foreignCall(h, [userMessage("review this diff")]));
			assert.equal(textOf(nested), "NESTED ANSWER");
			assert.equal(h.parent.reentryCalls, 0);

			const live = h.parent.activeHandle;
			assert.ok(live, "parent turn is still live");
			const pending = drain(
				h.streamSimple(
					model,
					normalizeContext({ messages: [toolResultMessage("c1", "the review result")] }),
					{ cwd: h.cwd, sessionId: "sess-parent" } as unknown as SimpleStreamOptions,
				),
			);
			setTimeout(() => h.parent.finishLive(), 10);
			const continuation = await pending;
			assert.equal(continuation.stopReason, "stop");
			assert.equal(textOf(continuation), "parent ok");
			assert.equal(h.parent.reentryCalls, 1);
			assert.equal(h.parent.runCalls.length, 0);
		} finally {
			h.abortPark();
		}
	});
}

test("nested completion: without a pending park the call keeps the normal path", async () => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agy-nested-"));
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	const parent = new FakeDriver({ response: "parent ok" });
	const roundTrips = new ToolRoundTrips(parent);
	let created = 0;
	const streamSimple = createStreamSimple({
		entries: ENTRIES,
		store,
		driver: parent,
		roundTrips,
		createIsolatedDriver: () => {
			created += 1;
			return new FakeDriver();
		},
	});
	const msg = await drain(
		streamSimple(
			model,
			normalizeContext({ messages: [userMessage("plain prompt")] }),
			{ cwd, sessionId: "review-abc-123" } as unknown as SimpleStreamOptions,
			{ foreign: true },
		),
	);
	assert.equal(textOf(msg), "parent ok");
	assert.equal(parent.runCalls.length, 1);
	assert.equal(created, 0);
});

test("nested completion: caller-supplied tools are refused before any driver runs", async () => {
	const h = harness("stream-json");
	try {
		const msg = await drain(foreignCall(h, [userMessage("use the tools")], { tools: [{ name: "bash" }] }));
		assert.equal(msg.stopReason, "error");
		assert.match(msg.errorMessage ?? "", /cannot run with tools \(bash\)/);
		assert.equal(h.isolatedCreated.length, 0);
		assert.equal(h.parent.runCalls.length, 0);
	} finally {
		h.abortPark();
	}
});

test("nested completion: missing isolated-driver factory fails promptly with a diagnostic", async () => {
	const h = harness("stream-json", { withFactory: false });
	try {
		const msg = await drain(foreignCall(h, [userMessage("review")]));
		assert.equal(msg.stopReason, "error");
		assert.match(msg.errorMessage ?? "", /no isolated driver is configured/);
		assert.equal(h.parent.runCalls.length, 0);
	} finally {
		h.abortPark();
	}
});

test("nested completion: the caller's system prompt ships even when config.systemPrompt is off", async () => {
	const prev = process.env.AGY_SYSTEM_PROMPT;
	process.env.AGY_SYSTEM_PROMPT = "0";
	const h = harness("stream-json");
	try {
		const msg = await drain(foreignCall(h, [userMessage("review")], { systemPrompt: "REVIEWER SYSTEM PROMPT" }));
		assert.equal(msg.stopReason, "stop");
		const iso = h.isolatedCreated[0]!;
		assert.match(iso.runCalls[0]!.prompt, /REVIEWER SYSTEM PROMPT/);
	} finally {
		h.abortPark();
		if (prev === undefined) delete process.env.AGY_SYSTEM_PROMPT;
		else process.env.AGY_SYSTEM_PROMPT = prev;
	}
});

test("nested completion: an isolated-driver factory throw settles the stream with an error", async () => {
	const h = harness("stream-json", { withFactory: false });
	try {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agy-nested-"));
		const store = new SessionStore(path.join(cwd, "sessions.json"));
		const parent = new FakeDriver({ live: true, response: "parent ok" });
		parent.installLiveHandle();
		const roundTrips = new ToolRoundTrips(parent);
		const controller = new AbortController();
		const parked = roundTrips.onToolCall("c1", "bash", {}, controller.signal);
		parked.catch(() => {});
		const streamSimple = createStreamSimple({
			entries: ENTRIES,
			store,
			driver: parent,
			roundTrips,
			createIsolatedDriver: () => {
				throw new Error("mkdtemp exploded");
			},
		});
		const msg = await drain(
			streamSimple(
				model,
				normalizeContext({ messages: [userMessage("review")] }),
				{ cwd, sessionId: "review-abc-123" } as unknown as SimpleStreamOptions,
				{ foreign: true },
			),
		);
		assert.equal(msg.stopReason, "error");
		assert.match(msg.errorMessage ?? "", /Isolated Antigravity driver failed to start: mkdtemp exploded/);
		assert.equal(parent.runCalls.length, 0);
		controller.abort();
	} finally {
		h.abortPark();
	}
});

test("nested completion: a foreign call carrying a pending toolResult stays a continuation", async () => {
	// Legacy hosts that omit sessionId on continuations: the route says
	// foreign, but a toolResult matching a pending park proves it is the
	// parent's continuation and must re-enter, not isolate.
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agy-nested-"));
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	const parent = new FakeDriver({ live: true, response: "parent continued" });
	parent.installLiveHandle();
	const roundTrips = new ToolRoundTrips(parent);
	const controller = new AbortController();
	const parked = roundTrips.onToolCall("c1", "bash", {}, controller.signal);
	parked.catch(() => {});
	let created = 0;
	const streamSimple = createStreamSimple({
		entries: ENTRIES,
		store,
		driver: parent,
		roundTrips,
		createIsolatedDriver: () => {
			created += 1;
			return new FakeDriver();
		},
	});
	const pending = drain(
		streamSimple(
			model,
			normalizeContext({ messages: [toolResultMessage("c1", "done")] }),
			{ cwd } as unknown as SimpleStreamOptions,
			{ foreign: true },
		),
	);
	setTimeout(() => parent.finishLive(), 10);
	const msg = await pending;
	assert.equal(textOf(msg), "parent continued");
	assert.equal(created, 0, "no isolated driver for a continuation");
	assert.equal(parent.reentryCalls, 1);
	assert.equal(parent.runCalls.length, 0);
	controller.abort();
});

test("isolated nested completion never folds systemPrompt even when lean fold is enabled (issue #96 bug 1)", async () => {
	const prevOptIn = process.env.AGY_ACP_LEAN_AGENT_OPT_IN;
	const prevFold = process.env.AGY_ACP_LEAN_SYSTEM_PROMPT;
	const prevSys = process.env.AGY_SYSTEM_PROMPT;
	process.env.AGY_ACP_LEAN_AGENT_OPT_IN = "on";
	process.env.AGY_ACP_LEAN_SYSTEM_PROMPT = "on";
	process.env.AGY_SYSTEM_PROMPT = "on";
	const h = harness("acp");
	try {
		const sys = "Isolated nested system prompt rule.";
		const msg = await drain(foreignCall(h, [userMessage("review")], { systemPrompt: sys }));
		assert.equal(msg.stopReason, "stop");
		assert.equal(h.isolatedCreated.length, 1);
		const req = h.isolatedCreated[0]!.runCalls[0]!;
		assert.equal(req.leanSystemPrompt, undefined, "isolated lane must never fold systemPrompt");
		assert.ok(req.prompt.includes(sys), "isolated lane must keep systemPrompt inline");
	} finally {
		h.abortPark();
		if (prevOptIn === undefined) delete process.env.AGY_ACP_LEAN_AGENT_OPT_IN;
		else process.env.AGY_ACP_LEAN_AGENT_OPT_IN = prevOptIn;
		if (prevFold === undefined) delete process.env.AGY_ACP_LEAN_SYSTEM_PROMPT;
		else process.env.AGY_ACP_LEAN_SYSTEM_PROMPT = prevFold;
		if (prevSys === undefined) delete process.env.AGY_SYSTEM_PROMPT;
		else process.env.AGY_SYSTEM_PROMPT = prevSys;
	}
});
