// Issue #61: while a quota reset window is live, pi's retry loop re-dispatches
// the same model against a quota that cannot recover within the retry budget.
// The memo lets the provider fail those attempts instantly with the same
// retryable wording instead of re-spawning agy per attempt. Keyed per model:
// third-party quota is per model, and a model switch must stay unblocked. A
// top-up lifting quota before expiry stays blocked until expiry or restart;
// accepted, because clearing on a later OK settle is unreachable (live-memo
// turns never reach agy).

const memo = new Map<string, number>();

/** Parse an agy reset interval ("153h38m14s", "2h5s", "45s") to ms. */
export function parseResetDuration(resetsIn: string): number | undefined {
	const match = /^(\d+h)?(\d+m)?(\d+s)?$/.exec(resetsIn.trim());
	if (!match || (!match[1] && !match[2] && !match[3])) return undefined;
	let ms = 0;
	if (match[1]) ms += Number.parseInt(match[1], 10) * 3_600_000;
	if (match[2]) ms += Number.parseInt(match[2], 10) * 60_000;
	if (match[3]) ms += Number.parseInt(match[3], 10) * 1_000;
	return ms;
}

/** Inverse of parseResetDuration, dropping zero components ("2h5s"). */
export function formatResetDuration(ms: number): string {
	const h = Math.floor(ms / 3_600_000);
	const m = Math.floor((ms % 3_600_000) / 60_000);
	const s = Math.floor((ms % 60_000) / 1_000);
	let out = "";
	if (h > 0) out += `${h}h`;
	if (m > 0) out += `${m}m`;
	if (s > 0 || out === "") out += `${s}s`;
	return out;
}

export function quotaMemoArm(modelId: string, resetsIn: string, now: number = Date.now()): void {
	const window = parseResetDuration(resetsIn);
	if (window === undefined || window <= 0) return;
	memo.set(modelId, now + window);
}

/** Remaining reset window for the model, formatted like agy's copy; sweeps
 *  the entry once expired. */
export function quotaMemoRemaining(modelId: string, now: number = Date.now()): string | undefined {
	const expiry = memo.get(modelId);
	if (expiry === undefined) return undefined;
	const remaining = expiry - now;
	if (remaining <= 0) {
		memo.delete(modelId);
		return undefined;
	}
	return formatResetDuration(remaining);
}

/** Test-only: wipe the process-wide memo between suites. */
export function _resetQuotaMemoForTesting(): void {
	memo.clear();
}
