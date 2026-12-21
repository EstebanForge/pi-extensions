// Both turn drivers serialize turns on a FIFO queue. A queued request whose
// caller aborts must reject at once instead of waiting for the active turn:
// the slot stays queued until its turn comes, then skips dispatch and releases.

export function raceQueuedRun<T>(pending: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return pending;
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		const onAbort = () => {
			if (settled) return;
			settled = true;
			reject(new Error("aborted before start"));
		};
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		pending.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				if (settled) return;
				settled = true;
				resolve(value);
			},
			(err: unknown) => {
				signal.removeEventListener("abort", onAbort);
				if (settled) return;
				settled = true;
				reject(err);
			},
		);
	});
}
