// Issue #33: compaction preempt helper. When pi's auto-compaction fires while
// an agy turn is parked on a pi tool round-trip, the summarizer's driver turn
// queues behind the parked turn and can only be unparked by the very
// continuation compaction itself blocks - a hard stall. The helper closes the
// pi-blocked parked turn (fail-closed parks, tombstones kept for late
// delivery) so the summarizer can dispatch. Escalated calls are spared: agy
// answered them with a poll handle and the turn is not blocked on pi.
//
// Run: npm test

import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { ToolRoundTrips } from "../src/provider.js";
import { COMPACTION_PREEMPT_CAUSE, preemptParkedTurnForCompaction } from "../src/compaction-preempt.js";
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

	test("no-ops when only escalated calls are pending (turn not blocked on pi)", async () => {
		const h = makeHarness(true);
		const ack = h.rt.onToolCall("esc-1", "run_command", {}, new AbortController().signal);
		await delay(20);
		const settled = (await ack) as { escalated?: boolean };
		assert.equal(settled.escalated, true);
		const preempted = await preemptParkedTurnForCompaction(h.driver, h.rt, { closeTimeoutMs: 100 });
		assert.equal(preempted, false);
		assert.equal(h.closeCalls.length, 0);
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
