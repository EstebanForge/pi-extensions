// Compaction preempt (#33): closes the pi-blocked parked agy turn so the
// compaction summarizer can dispatch instead of queueing behind it forever.
// Tombstoned parks keep late delivery after the rotation; escalated calls
// are spared (agy holds their poll handle, the turn is not blocked on pi).

import type { TurnDriver } from "./driver-types.js";
import type { ToolRoundTrips } from "./provider.js";

/** close() cause recorded in the recycle stats and the settled outcome
 *  error, so a preempted turn is identifiable in the file log. */
export const COMPACTION_PREEMPT_CAUSE = "compaction";
export const AGENT_END_PREEMPT_CAUSE = "agent-end";
export const FAIL_REASON_AGENT_END = "pi agent turn ended";

const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;

/** True when a turn outcome error came from a deliberate compaction or
 *  agent_end preempt, so onTurnEnd logs the recycle at info instead of warn. */
export function isRoutinePreemptError(error?: string): boolean {
	if (!error) return false;
	return (
		error.includes(`recycled mid-turn (${AGENT_END_PREEMPT_CAUSE})`) ||
		error.includes(`recycled mid-turn (${COMPACTION_PREEMPT_CAUSE})`)
	);
}

export interface PreemptOpts {
	/** Bounds driver.close(): a stuck child teardown must not stall pi's
	 *  compaction flow, which awaits this handler. */
	closeTimeoutMs?: number;
	log?: (msg: string, data?: unknown, level?: "debug" | "info" | "warn" | "error") => void;
}

/** True when the active turn is waiting on pi: any pending park that is not
 *  an escalated bridge call (approvals and native rt round-trips included -
 *  all of them settle only via a pi toolResult). */
export function turnBlockedOnPi(roundTrips: ToolRoundTrips): boolean {
	return roundTrips.pendingIds.some((id) => !roundTrips.poll(id));
}

async function closeParkedTurn(
	driver: TurnDriver,
	cause: string,
	eventName: string,
	opts: PreemptOpts = {},
): Promise<boolean> {
	const log = opts.log;
	const closeTimeoutMs = opts.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
	const closed = driver
		.close("recycle", cause)
		.then(
			() => true,
			(err: unknown) => {
				log?.(
					`${eventName}-close-error`,
					{ error: err instanceof Error ? err.message : String(err) },
					"warn",
				);
				return true;
			},
		);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), closeTimeoutMs);
	});
	const result = await Promise.race([closed, timedOut]);
	if (timer) clearTimeout(timer);
	if (result === "timeout") {
		log?.(`${eventName}-close-timeout`, { closeTimeoutMs }, "warn");
	}
	log?.(eventName, { cause }, "info");
	return true;
}

/** Close the pi-blocked parked turn so the compaction summarizer can
 *  dispatch. Returns false when there is nothing to preempt (no active
 *  turn, or every pending park is escalated). The existing onTurnEnd hook
 *  denies approval parks and moves bridge parks to tombstones; late
 *  delivery re-prompts agy with the results after the rotation. */
export async function preemptParkedTurnForCompaction(
	driver: TurnDriver,
	roundTrips: ToolRoundTrips,
	opts: PreemptOpts = {},
): Promise<boolean> {
	if (!driver.activeHandle || !turnBlockedOnPi(roundTrips)) return false;
	return closeParkedTurn(driver, COMPACTION_PREEMPT_CAUSE, "compaction-preempt", opts);
}

/** Close a parked turn when Pi's agent loop ends without a follow-up
 *  streamSimple() (e.g. a tool returned `terminate: true`). Drops all pending
 *  calls (including escalated ones, whose 30m timers would otherwise outlive
 *  the ended Pi turn) without tombstones first so onTurnEnd's failAll sees
 *  an empty pending map and later wake-ups do not re-deliver finished calls. */
export async function preemptParkedTurnOnAgentEnd(
	driver: TurnDriver,
	roundTrips: ToolRoundTrips,
	opts: PreemptOpts = {},
): Promise<boolean> {
	if (roundTrips.pendingIds.length === 0) return false;
	roundTrips.dropPending(FAIL_REASON_AGENT_END, { includeEscalated: true });
	if (!driver.activeHandle) return false;
	return closeParkedTurn(driver, AGENT_END_PREEMPT_CAUSE, "agent-end-preempt", opts);
}
