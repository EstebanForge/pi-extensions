/** Warn-to-toast text classifier (pure): maps a driver/bridge warn event to
 *  the toast copy shown in the pi UI, or null when the UI must stay silent.
 *  Both drivers feed it: the ACP driver logs bare "stall"/"timeout", the
 *  stream-json driver logs suffixed "stall:<turnId>"/"timeout:<turnId>" — both spellings
 *  must reach the friendly copy (the bare names previously fell to the generic
 *  branch, issue #67). Null events are surfaced elsewhere already: aborts (pi
 *  shows "Operation aborted"), connection exits and turn-end (the turn's own
 *  error block carries the failure), and auth-metadata (checkAgySetup emits
 *  its own friendly hint in TUI and stderr otherwise, issue #69). */

export function warnToastText(event: string, data?: unknown): string | null {
	if (event.startsWith("abort:") || event === "connection-exited" || event === "turn-end" || event === "auth-metadata") return null;
	const d = (data ?? {}) as Record<string, unknown>;
	if (event === "round-trip-fail") {
		return `Bridge tool call failed: ${String(d.name ?? "tool")} (${String(d.reason ?? "unknown")})`;
	}
	if (event === "stall" || event.startsWith("stall:")) {
		return "Antigravity stalled with no output; the turn was stopped";
	}
	if (event === "timeout" || event.startsWith("timeout:")) {
		return "Antigravity turn timed out";
	}
	if (event.startsWith("exit:") && event !== "exit:0") {
		return "Antigravity process exited unexpectedly";
	}
	if (event === "turn-error") {
		return `Antigravity turn issue: ${String(d.reason ?? "unknown")}`;
	}
	if (event === "codemode-policy-staging-failed") {
		return `Codemode native-tool policy could not be staged: ${String(d.error ?? "unknown error")}`;
	}
	return `Antigravity warning: ${event}`;
}
