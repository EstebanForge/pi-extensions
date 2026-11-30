// Compaction preempt (#33): closes the pi-blocked parked agy turn so the
// compaction summarizer can dispatch instead of queueing behind it forever.
// Tombstoned parks keep late delivery after the rotation; escalated calls
// are spared (agy holds their poll handle, the turn is not blocked on pi).

import type { TurnDriver } from "./driver-types.js";
import type { ToolRoundTrips } from "./provider.js";

/** close() cause recorded in the recycle stats and the settled outcome
 *  error, so a preempted turn is identifiable in the file log. */
export const COMPACTION_PREEMPT_CAUSE = "compaction";

const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;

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
	const log = opts.log;
	const closeTimeoutMs = opts.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
	// Both engines settle the active turn inside close("recycle") and stay
	// usable for the summarizer's fresh dispatch. The race bounds a hung
	// child teardown: compaction must proceed even if close cannot finish.
	const closed = driver
		.close("recycle", COMPACTION_PREEMPT_CAUSE)
		.then(
			() => true,
			(err: unknown) => {
				log?.(
					"compaction-preempt-close-error",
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
		log?.("compaction-preempt-close-timeout", { closeTimeoutMs }, "warn");
	}
	log?.("compaction-preempt", { cause: COMPACTION_PREEMPT_CAUSE }, "info");
	return true;
}
