// Issue #33: compaction preempt helper. When pi's auto-compaction fires while
// an agy turn is parked on a pi tool round-trip, the summarizer's driver turn
// queues behind the parked turn and can only be unparked by the very
// continuation compaction itself blocks - a hard stall. The helper closes the
// parked turn (fail-closed parks, tombstones kept for late delivery) so the
// summarizer can dispatch. Escalated calls are closed too: their results can
// only reach agy through the continuation compaction blocks.
//
// Run: npm test

import assert from "node:assert/strict";
import { describe, test, vi } from "vitest";
import {
	ToolRoundTrips,
	answerPoll,
	defaultEscalateAfterMs,
	formatEscalatedAck,
	formatPollAnswer,
} from "../src/provider.js";
import {
	AGENT_END_PREEMPT_CAUSE,
	COMPACTION_PREEMPT_CAUSE,
	preemptParkedTurnForCompaction,
	preemptParkedTurnForEphemeral,
	preemptParkedTurnOnAgentEnd,
} from "../src/compaction-preempt.js";
import type { StreamDriver } from "../src/driver.js";
import type { DriverActivity, TurnHandle, TurnOutcome } from "../src/driver-types.js";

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

interface PreemptHarness {
	driver: StreamDriver;
	rt: ToolRoundTrips;
	closeCalls: Array<{ reason: string; cause?: string }>;
	closeReleases: Array<() => void>;
}

/** Fake driver with an optionally-live handle whose close() mirrors the real
 *  contract: settle the turn, then fire the onTurnEnd hook (which the
 *  extension wires to failAll). The close promise is held open until a
 *  closeReleases entry fires, for the hang test. */
function makeHarness(active: boolean): PreemptHarness {
	const closeCalls: Array<{ reason: string; cause?: string }> = [];
	const closeReleases: Array<() => void> = [];
	let activeHandle: TurnHandle | null = null;
	let onTurnEnd: ((outcome: TurnOutcome) => void) | undefined;
	let settleActive: (outcome: TurnOutcome) => void = () => {};
	if (active) {
		let settle!: (outcome: TurnOutcome) => void;
		activeHandle = {
			id: "parked-turn",
			outcome: new Promise<TurnOutcome>((r) => (settle = r)),
			next: async () => null as DriverActivity | null,
			pushExternal: () => {},
		};
		settleActive = settle;
	}
	const driver = {
		get activeHandle() {
			return activeHandle;
		},
		kickIdle: () => {},
		reentry: () => activeHandle,
		snapshot: () => ({ state: "ready", stats: {} }),
		set onTurnEnd(fn: ((outcome: TurnOutcome) => void) | undefined) {
			onTurnEnd = fn;
		},
		run: async () => {
			throw new Error("not expected in preempt tests");
		},
		close: async (reason: "recycle" | "shutdown", cause?: string) => {
			closeCalls.push({ reason, cause });
			const handle = activeHandle;
			if (handle) {
				activeHandle = null;
				const outcome: TurnOutcome = {
					conversationId: "conv-old",
					status: "ERROR",
					response: "",
					error: `driver ${reason} mid-turn (${cause})`,
					finished: true,
					aborted: false,
				};
				settleActive(outcome);
				onTurnEnd?.(outcome);
			}
			await new Promise<void>((r) => closeReleases.push(r));
		},
	} as unknown as StreamDriver;
	return { driver, rt: new ToolRoundTrips(driver, undefined, { escalateAfterMs: 1 }), closeCalls, closeReleases };
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("preemptParkedTurnForCompaction", () => {
	test("no-ops without an active turn", async () => {
		const h = makeHarness(false);
		const preempted = await preemptParkedTurnForCompaction(h.driver, h.rt);
		assert.equal(preempted, false);
		assert.equal(h.closeCalls.length, 0);
	});

	test("closes an escalated-only parked turn and spares the escalation for late delivery", async () => {
		const h = makeHarness(true);
		const ack = h.rt.onToolCall("esc-1", "run_command", {}, new AbortController().signal);
		await delay(20);
		const settled = (await ack) as { escalated?: boolean };
		assert.equal(settled.escalated, true);
		const preempted = await preemptParkedTurnForCompaction(h.driver, h.rt, { closeTimeoutMs: 100 });
		assert.equal(preempted, true);
		assert.equal(h.closeCalls.length, 1);
		assert.ok(h.rt.poll("esc-1"), "escalated entry must stay pollable");
		for (const release of h.closeReleases) release();
	});

	test("closes a pi-blocked parked turn and tombstones its parks for late delivery", async () => {
		const h = makeHarness(true);
		h.driver.onTurnEnd = (outcome) => h.rt.failAll(`turn end (${outcome.status})`);
		const parked = h.rt.onToolCall("park-1", "AskClaude", {}, new AbortController().signal).then(
			() => "resolved" as const,
			() => "rejected" as const,
		);
		const preempted = await preemptParkedTurnForCompaction(h.driver, h.rt, { closeTimeoutMs: 200 });
		assert.equal(preempted, true);
		assert.deepEqual(h.closeCalls, [{ reason: "recycle", cause: COMPACTION_PREEMPT_CAUSE }]);
		assert.equal(await parked, "rejected");
		assert.deepEqual(h.rt.deadIds, ["park-1"]);
		for (const release of h.closeReleases) release();
	});

	test("mixed pending: preempts, tombstones the bridge park, spares the escalated one", async () => {
		const h = makeHarness(true);
		h.driver.onTurnEnd = (outcome) => h.rt.failAll(`turn end (${outcome.status})`);
		const ack = h.rt.onToolCall("esc-1", "run_command", {}, new AbortController().signal).then(
			(s) => s as { escalated?: boolean },
			() => ({ escalated: false }),
		);
		const parked = h.rt.onToolCall("park-1", "AskClaude", {}, new AbortController().signal).then(
			() => "resolved" as const,
			() => "rejected" as const,
		);
		assert.equal((await ack).escalated, true);
		await preemptParkedTurnForCompaction(h.driver, h.rt, { closeTimeoutMs: 200 });
		assert.equal(h.closeCalls.length, 1);
		assert.equal(await parked, "rejected");
		assert.deepEqual(h.rt.deadIds, ["park-1"]);
		assert.ok(h.rt.poll("esc-1"), "escalated entry must stay pollable");
		for (const release of h.closeReleases) release();
	});

	test("denies an approval park fail-closed", async () => {
		const h = makeHarness(true);
		h.driver.onTurnEnd = (outcome) => h.rt.failAll(`turn end (${outcome.status})`);
		const decisions: Array<{ ticket: string; allow: boolean }> = [];
		const pending = new Set<string>(["approval-1"]);
		h.rt.approvalPark = {
			has: (ticket) => pending.has(ticket),
			resolve: (ticket, d) => {
				if (!pending.has(ticket)) return false;
				pending.delete(ticket);
				decisions.push({ ticket, allow: d.allow });
				return true;
			},
		};
		h.rt.onApproval(
			"approval-1",
			JSON.parse(JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "ls" } } })) as never,
		);
		assert.equal(pending.has("approval-1"), true, "approval parked");
		await preemptParkedTurnForCompaction(h.driver, h.rt, { closeTimeoutMs: 200 });
		assert.deepEqual(decisions, [{ ticket: "approval-1", allow: false }]);
		for (const release of h.closeReleases) release();
	});

	test("returns true when close rejects, and logs the error", async () => {
		const logs: Array<{ msg: string; level?: string }> = [];
		const closeCalls: string[] = [];
		let onTurnEnd: ((outcome: TurnOutcome) => void) | undefined;
		let settle!: (outcome: TurnOutcome) => void;
		const handle: TurnHandle = {
			id: "parked-turn",
			outcome: new Promise<TurnOutcome>((r) => (settle = r)),
			next: async () => null,
			pushExternal: () => {},
		};
		const driver = {
			get activeHandle() {
				return handle;
			},
			kickIdle: () => {},
			reentry: () => handle,
			snapshot: () => ({ state: "ready", stats: {} }),
			set onTurnEnd(fn: ((outcome: TurnOutcome) => void) | undefined) {
				onTurnEnd = fn;
			},
			run: async () => {
				throw new Error("not expected");
			},
			close: async (reason: string) => {
				closeCalls.push(reason);
				settle({
					conversationId: "conv-old",
					status: "ERROR",
					response: "",
					error: "close failed",
					finished: true,
					aborted: false,
				});
				onTurnEnd?.({ conversationId: "conv-old", status: "ERROR", response: "", error: "close failed", finished: true, aborted: false });
				throw new Error("child kill failed");
			},
		} as unknown as StreamDriver;
		const rt = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 1 });
		const parked = rt.onToolCall("park-1", "AskClaude", {}, new AbortController().signal).then(() => "resolved" as const, () => "rejected" as const);
		const preempted = await preemptParkedTurnForCompaction(driver, rt, {
			closeTimeoutMs: 200,
			log: (msg, _d, level) => logs.push({ msg, level }),
		});
		assert.equal(preempted, true);
		assert.ok(logs.some((l) => l.msg === "compaction-preempt-close-error" && l.level === "warn"));
		assert.equal(await parked, "resolved");
	});

	test("returns even when the driver close hangs, bounded by the timeout", async () => {
		const h = makeHarness(true);
		const logs: string[] = [];
		h.driver.onTurnEnd = () => h.rt.failAll("turn end");
		const parked = h.rt.onToolCall("park-1", "AskClaude", {}, new AbortController().signal).then(() => "resolved" as const, () => "rejected" as const);
		const started = Date.now();
		const preempted = await preemptParkedTurnForCompaction(h.driver, h.rt, {
			closeTimeoutMs: 30,
			log: (msg) => logs.push(msg),
		});
		assert.equal(preempted, true);
		assert.ok(Date.now() - started < 2_000);
		assert.ok(logs.includes("compaction-preempt-close-timeout"));
		assert.equal(await parked, "rejected");
		for (const release of h.closeReleases) release();
	});
});

describe("preemptParkedTurnOnAgentEnd (issue #63)", () => {
	test("drops non-escalated pending calls without tombstones and closes the parked turn", async () => {
		const h = makeHarness(true);
		const logs: string[] = [];
		h.driver.onTurnEnd = () => h.rt.failAll("turn end");
		const parked = h.rt.onToolCall("goal-1", "goal_wait", {}, new AbortController().signal).then(
			() => "resolved" as const,
			() => "rejected" as const,
		);
		const preemptPromise = preemptParkedTurnOnAgentEnd(h.driver, h.rt, {
			closeTimeoutMs: 200,
			log: (msg) => logs.push(msg),
		});
		for (const release of h.closeReleases) release();
		const preempted = await preemptPromise;
		assert.equal(preempted, true);
		assert.equal(h.closeCalls.length, 1);
		assert.equal(h.closeCalls[0].cause, AGENT_END_PREEMPT_CAUSE);
		assert.equal(await parked, "rejected");
		// No #dead tombstone: already-finished terminate:true tools must not trigger late delivery.
		assert.deepEqual(h.rt.deadIds, []);
		assert.ok(logs.includes("agent-end-preempt"));
	});

	test("returns false when no turn is blocked on pi", async () => {
		const h = makeHarness(false);
		assert.equal(await preemptParkedTurnOnAgentEnd(h.driver, h.rt), false);
		assert.equal(h.closeCalls.length, 0);
	});

	test("preempts escalated terminate:true calls on active turn and clears orphaned escalations when inactive", async () => {
		// Active turn: escalated goal_wait polling bridge_poll_result -> agent_end must close turn & drop escalation.
		const hActive = makeHarness(true);
		const rtActive = new ToolRoundTrips(hActive.driver, undefined, { escalateAfterMs: 5 });
		const escPromise = rtActive.onToolCall("goal-esc", "goal_wait", {}, new AbortController().signal);
		await new Promise((r) => setTimeout(r, 20));
		const escResult = await escPromise;
		assert.ok("escalated" in escResult && escResult.escalated);
		assert.equal(rtActive.poll("goal-esc")?.state, "running");

		const preemptPromise = preemptParkedTurnOnAgentEnd(hActive.driver, rtActive, { closeTimeoutMs: 200 });
		for (const release of hActive.closeReleases) release();
		assert.equal(await preemptPromise, true);
		assert.equal(hActive.closeCalls.length, 1);
		assert.equal(rtActive.poll("goal-esc"), undefined);
		assert.deepEqual(rtActive.deadIds, []);

		// Inactive turn (already handed off): drops orphaned escalation without calling close().
		const hIdle = makeHarness(true);
		const rtIdle = new ToolRoundTrips(hIdle.driver, undefined, { escalateAfterMs: 5 });
		await rtIdle.onToolCall("goal-idle", "goal_wait", {}, new AbortController().signal);
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(rtIdle.poll("goal-idle")?.state, "running");
		// Simulate turn already ended (activeHandle === null) while escalation was still running.
		const closeFirst = hIdle.driver.close("recycle", "earlier-turn-end");
		for (const release of hIdle.closeReleases) release();
		await closeFirst;
		assert.equal(await preemptParkedTurnOnAgentEnd(hIdle.driver, rtIdle), false);
		assert.equal(rtIdle.poll("goal-idle"), undefined);
		assert.deepEqual(rtIdle.deadIds, []);
	});

	test("dropPending handles mixed escalated/non-escalated, rt, and approval entries without tombstones", async () => {
		const h = makeHarness(true);
		const rt = new ToolRoundTrips(h.driver, undefined, { escalateAfterMs: 5 });
		const approvals: Array<{ ticket: string; allow: boolean }> = [];
		rt.approvalPark = {
			has: () => true,
			resolve: (ticket, decision) => {
				approvals.push({ ticket, allow: decision.allow });
				return true;
			},
		};
		rt.track("rt-1", "bash");
		rt.onApproval("app-1", { toolCall: { name: "run_command", args: { CommandLine: "ls" } } } as never);
		await rt.onToolCall("esc-1", "goal_wait", {}, new AbortController().signal);
		await new Promise((r) => setTimeout(r, 20));
		const nonEsc = rt.onToolCall("park-1", "read", {}, new AbortController().signal).then(
			() => "resolved" as const,
			() => "rejected" as const,
		);

		// Default (includeEscalated: false) spares esc-1, drops rt-1, app-1, park-1.
		assert.equal(rt.dropPending("agent end"), 3);
		assert.equal(await nonEsc, "rejected");
		assert.deepEqual(approvals, [{ ticket: "app-1", allow: false }]);
		assert.deepEqual(rt.pendingIds, ["esc-1"]);
		assert.deepEqual(rt.deadIds, []);

		// Subsequent failAll still spares esc-1 and leaves zero tombstones.
		rt.failAll("turn end");
		assert.deepEqual(rt.deadIds, []);
		assert.deepEqual(rt.pendingIds, ["esc-1"]);

		// includeEscalated: true drops esc-1 as well.
		assert.equal(rt.dropPending("agent end", { includeEscalated: true }), 1);
		assert.deepEqual(rt.pendingIds, []);
		assert.equal(rt.poll("esc-1"), undefined);
		assert.deepEqual(rt.deadIds, []);
	});
});

describe("configurable escalation and handoff helpers (issue #63)", () => {
	test("formatEscalatedAck supports immediateHandoff without suggesting bridge_poll_result", () => {
		const immediate = formatEscalatedAck(
			{ escalated: true, callId: "c-1", name: "bg_wait" },
			{ immediateHandoff: true },
		);
		const text = immediate.content[0].text ?? "";
		assert.match(text, /Stop polling: end your turn now/);
		assert.doesNotMatch(text, /Call bridge_poll_result/);
	});

	test("formatPollAnswer respects custom handoffAfter threshold", () => {
		const view = { state: "running" as const, name: "bg_wait", pollAnswers: 1 };
		const keepPolling = formatPollAnswer("c-1", view, 2);
		assert.match(keepPolling.content[0].text ?? "", /Call bridge_poll_result again/);
		const handoff = formatPollAnswer("c-1", view, 1);
		assert.match(handoff.content[0].text ?? "", /Stop polling: end your turn now/);
	});

	test("answerPoll with handoffAfter: 0 hands off immediately and claimAllUndelivered delivers late result", async () => {
		vi.useFakeTimers();
		try {
			const h = makeHarness(true);
			const rt = new ToolRoundTrips(h.driver, undefined, { escalateAfterMs: 10 });
			const callPromise = rt.onToolCall("c-zero", "bg_wait", {}, new AbortController().signal);
			await vi.advanceTimersByTimeAsync(15);
			const esc = await callPromise;
			assert.ok("escalated" in esc && esc.escalated);

			const pollPromise = answerPoll(rt, "c-zero", new AbortController().signal, undefined, { handoffAfter: 0 });
			await vi.advanceTimersByTimeAsync(110_000);
			const pollRes = await pollPromise;
			assert.match(pollRes.content[0].text ?? "", /Stop polling: end your turn now/);

			// Tool later settles in Pi -> claimAllUndelivered still delivers it.
			rt.resolve("c-zero", "late-ok", false);
			const claimed = rt.claimAllUndelivered();
			assert.equal(claimed.length, 1);
			assert.equal(claimed[0].callId, "c-zero");
			assert.equal(claimed[0].text, "late-ok");
		} finally {
			vi.useRealTimers();
		}
	});

	test("escalatedTimeoutMs re-arms the escalation TTL timer", async () => {
		vi.useFakeTimers();
		try {
			const h = makeHarness(true);
			const rt = new ToolRoundTrips(h.driver, undefined, {
				escalateAfterMs: 10,
				escalatedTimeoutMs: 60_000,
			});
			const callPromise = rt.onToolCall("c-ttl", "bg_wait", {}, new AbortController().signal);
			await vi.advanceTimersByTimeAsync(15);
			await callPromise;
			assert.equal(rt.poll("c-ttl")?.state, "running");

			await vi.advanceTimersByTimeAsync(60_000);
			const view = rt.poll("c-ttl");
			assert.equal(view?.state, "failed");
			assert.match(view?.reason ?? "", /timed out after 1 minute$/);
		} finally {
			vi.useRealTimers();
		}
	});

	test("defaultEscalateAfterMs uses custom longWindowMs for delegation and extra tools", () => {
		assert.equal(defaultEscalateAfterMs("subagent_run", [], 90_000), 90_000);
		assert.equal(defaultEscalateAfterMs("bg_wait", ["bg_wait"], 140_000), 140_000);
		assert.equal(defaultEscalateAfterMs("read", [], 140_000), 20_000);
	});

	test("dropPending logs round-trip-fail at debug rather than warn (issue #66)", async () => {
		const logs: Array<{ event: string; level?: string; data?: unknown }> = [];
		const h = makeHarness(true);
		const rt = new ToolRoundTrips(h.driver, (event, data, level) => logs.push({ event, data, level }));
		const p = rt.onToolCall("c-drop", "goal_wait", {}, new AbortController().signal).catch((err: Error) => err.message);
		const dropped = rt.dropPending(undefined, { includeEscalated: true });
		assert.equal(dropped, 1);
		assert.equal(await p, "pi agent turn ended");
		const failLog = logs.find((l) => l.event === "round-trip-fail");
		assert.ok(failLog, "round-trip-fail logged");
		assert.equal(failLog.level, "debug", "routine dropPending must log at debug, not warn");
	});

	test("isRoutinePreemptError matches agent-end and compaction recycles only (issue #66)", async () => {
		const { isRoutinePreemptError } = await import("../src/compaction-preempt.js");
		assert.equal(isRoutinePreemptError("ACP driver recycled mid-turn (agent-end)"), true);
		assert.equal(isRoutinePreemptError("agy driver recycled mid-turn (compaction)"), true);
		assert.equal(isRoutinePreemptError("spawn ENOENT"), false);
		assert.equal(isRoutinePreemptError("ACP driver shut down mid-turn"), false);
		assert.equal(isRoutinePreemptError(undefined), false);
	});
});

describe("in-place driver.preempt routing", () => {
	function makePreemptCapableHarness(hangPreempt = false) {
		const preemptCalls: Array<{ cause: string; cancelTimeoutMs?: number }> = [];
		const closeCalls: Array<{ reason: string; cause?: string }> = [];
		const releases: Array<() => void> = [];
		let onTurnEnd: ((outcome: TurnOutcome) => void) | undefined;
		let settle!: (outcome: TurnOutcome) => void;
		let activeHandle: TurnHandle | null = {
			id: "acp-parked",
			outcome: new Promise<TurnOutcome>((r) => (settle = r)),
			next: async () => null,
			pushExternal: () => {},
		};
		const driver = {
			get activeHandle() {
				return activeHandle;
			},
			kickIdle: () => {},
			reentry: () => activeHandle,
			snapshot: () => ({ state: "ready", stats: {} }),
			set onTurnEnd(fn: ((outcome: TurnOutcome) => void) | undefined) {
				onTurnEnd = fn;
			},
			run: async () => {
				throw new Error("not expected");
			},
			preempt: async (cause: string, opts?: { cancelTimeoutMs?: number }) => {
				preemptCalls.push({ cause, cancelTimeoutMs: opts?.cancelTimeoutMs });
				if (hangPreempt) {
					await new Promise<void>((r) => releases.push(r));
					return;
				}
				const handle = activeHandle;
				if (handle) {
					activeHandle = null;
					const outcome: TurnOutcome = {
						conversationId: "conv-acp",
						status: "OK",
						response: "",
						finished: true,
						aborted: true,
					};
					settle(outcome);
					onTurnEnd?.(outcome);
				}
			},
			close: async (reason: "recycle" | "shutdown", cause?: string) => {
				closeCalls.push({ reason, cause });
			},
		} as unknown as StreamDriver;
		return {
			driver,
			rt: new ToolRoundTrips(driver, undefined, { escalateAfterMs: 1 }),
			preemptCalls,
			closeCalls,
			releases,
		};
	}

	test("compaction prefers driver.preempt over close('recycle') and preserves tombstones and escalations", async () => {
		const h = makePreemptCapableHarness();
		h.driver.onTurnEnd = (outcome) => h.rt.failAll(`turn end (${outcome.status})`);
		const escAck = h.rt.onToolCall("esc-1", "run_command", {}, new AbortController().signal);
		await delay(20);
		assert.equal(((await escAck) as { escalated?: boolean }).escalated, true);
		const parked = h.rt.onToolCall("park-1", "edit", {}, new AbortController().signal).then(
			() => "resolved" as const,
			() => "rejected" as const,
		);

		const preempted = await preemptParkedTurnForCompaction(h.driver, h.rt, { closeTimeoutMs: 200 });
		assert.equal(preempted, true);
		assert.equal(h.preemptCalls.length, 1);
		assert.equal(h.preemptCalls[0]?.cause, COMPACTION_PREEMPT_CAUSE);
		assert.equal(h.closeCalls.length, 0, "must not recycle when driver.preempt succeeds");
		assert.equal(await parked, "rejected");
		assert.deepEqual(h.rt.deadIds, ["park-1"]);
		assert.ok(h.rt.poll("esc-1"), "escalated entry stays pollable");
	});

	test("ephemeral and agent_end preempts also route through driver.preempt without close('recycle')", async () => {
		const hEph = makePreemptCapableHarness();
		hEph.driver.onTurnEnd = (outcome) => hEph.rt.failAll(`turn end (${outcome.status})`);
		const pEph = hEph.rt.onToolCall("eph-1", "read", {}, new AbortController().signal).catch(() => "rejected");
		assert.equal(await preemptParkedTurnForEphemeral(hEph.driver, hEph.rt, { closeTimeoutMs: 200 }), true);
		assert.equal(hEph.preemptCalls[0]?.cause, COMPACTION_PREEMPT_CAUSE);
		assert.equal(hEph.closeCalls.length, 0);
		assert.equal(await pEph, "rejected");
		assert.deepEqual(hEph.rt.deadIds, ["eph-1"]);

		const hEnd = makePreemptCapableHarness();
		hEnd.driver.onTurnEnd = (outcome) => hEnd.rt.failAll(`turn end (${outcome.status})`);
		const pEnd = hEnd.rt.onToolCall("end-1", "read", {}, new AbortController().signal).catch(() => "rejected");
		assert.equal(await preemptParkedTurnOnAgentEnd(hEnd.driver, hEnd.rt, { closeTimeoutMs: 200 }), true);
		assert.equal(hEnd.preemptCalls[0]?.cause, AGENT_END_PREEMPT_CAUSE);
		assert.equal(hEnd.closeCalls.length, 0);
		assert.equal(await pEnd, "rejected");
		assert.deepEqual(hEnd.rt.deadIds, [], "agent_end drops pending without tombstones");
	});

	test("bounds a hung driver.preempt with closeTimeoutMs and logs timeout", async () => {
		const logs: Array<{ msg: string; level?: string }> = [];
		const h = makePreemptCapableHarness(true);
		const p = h.rt.onToolCall("park-hang", "edit", {}, new AbortController().signal).catch(() => "rejected");
		const preempted = await preemptParkedTurnForCompaction(h.driver, h.rt, {
			closeTimeoutMs: 40,
			log: (msg, _data, level) => logs.push({ msg, level }),
		});
		assert.equal(preempted, true);
		assert.equal(h.preemptCalls.length, 1);
		assert.equal(h.closeCalls.length, 0);
		assert.ok(logs.some((l) => l.msg === "compaction-preempt-close-timeout" && l.level === "warn"));
		for (const release of h.releases) release();
		h.rt.dropPending("cleanup", { includeEscalated: true });
		await p;
	});
});
