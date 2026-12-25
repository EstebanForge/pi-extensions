// Compaction preempt (#33): closes a parked agy turn so an ephemeral summary
// can dispatch instead of queueing behind it forever. Tombstoned parks keep
// late delivery after the rotation; escalated calls stay pollable for late
// delivery too, since their result can only reach agy through the continuation
// the summary blocks.

import type { TurnDriver } from "./driver-types.ts";
import type { ToolRoundTrips } from "./provider.ts";

/** close() cause recorded in the recycle stats and the settled outcome
 *  error, so a preempted turn is identifiable in the file log. */
export const COMPACTION_PREEMPT_CAUSE = "compaction";
export const AGENT_END_PREEMPT_CAUSE = "agent-end";
export const FAIL_REASON_AGENT_END = "pi agent turn ended";

const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
const MAX_CANCEL_TIMEOUT_MS = 2_500;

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

async function preemptParkedTurn(
	driver: TurnDriver,
	cause: string,
	eventName: string,
	opts: PreemptOpts = {},
): Promise<boolean> {
	const log = opts.log;
	const closeTimeoutMs = opts.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
	const cancelTimeoutMs = Math.min(MAX_CANCEL_TIMEOUT_MS, Math.max(1, Math.floor(closeTimeoutMs / 2)));
	const action = driver.preempt
		? driver.preempt(cause, { cancelTimeoutMs })
		: driver.close("recycle", cause);
	const settled = action.then(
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
	const result = await Promise.race([settled, timedOut]);
	if (timer) clearTimeout(timer);
	if (result === "timeout") {
		log?.(`${eventName}-close-timeout`, { closeTimeoutMs }, "warn");
	}
	log?.(eventName, { cause }, "info");
	return true;
}

/** Preempt a parked turn before an ephemeral summary dispatches. Returns false
 *  when there is no active turn or no pending park. The existing onTurnEnd
 *  hook denies approval parks, moves bridge parks to tombstones, and spares
 *  escalated entries for late delivery after the rotation. */
export async function preemptParkedTurnForEphemeral(
	driver: TurnDriver,
	roundTrips: ToolRoundTrips,
	opts: PreemptOpts = {},
): Promise<boolean> {
	if (!driver.activeHandle || roundTrips.pendingIds.length === 0) return false;
	return preemptParkedTurn(driver, COMPACTION_PREEMPT_CAUSE, "ephemeral-preempt", opts);
}

/** Preempt the parked turn from the compaction handler so the summarizer can
 *  dispatch and the user gets the warning notice. */
export async function preemptParkedTurnForCompaction(
	driver: TurnDriver,
	roundTrips: ToolRoundTrips,
	opts: PreemptOpts = {},
): Promise<boolean> {
	if (!driver.activeHandle || roundTrips.pendingIds.length === 0) return false;
	return preemptParkedTurn(driver, COMPACTION_PREEMPT_CAUSE, "compaction-preempt", opts);
}

/** Preempt a parked turn when Pi's agent loop ends without a follow-up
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
	return preemptParkedTurn(driver, AGENT_END_PREEMPT_CAUSE, "agent-end-preempt", opts);
}
