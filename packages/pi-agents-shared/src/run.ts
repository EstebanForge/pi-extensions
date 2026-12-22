import { spawn, type ChildProcess } from "node:child_process";

/**
 * Child-process lifecycle for @estebanforge agent packages, starting with
 * pi-egm's fresh-session Goldfish reviewers. Zero domain knowledge: no
 * prompts, no model families, no session semantics. Callers map tasks to
 * argv and own all output parsing; this module owns process mechanics only.
 *
 * Settles on stream `close`, never on process `exit`: buffered stdout
 * flushes at close, and settling early would truncate trailing output.
 * Spawned detached on POSIX so the whole process group can be signalled (peers
 * spawn their own subprocesses; a direct kill would orphan grandchildren).
 * win32 stays attached: detached opens a new console window there, and
 * windowsHide suppresses the console.
 */

export const GRACE_AFTER_KILL_MS = 5000;
export const DEFAULT_STDERR_CAP_CHARS = 64_000;
/** Safety valve for pathological no-newline output; keeps the tail. */
export const DEFAULT_LINE_BUF_MAX_CHARS = 1_000_000;

export interface RunProcessOptions {
	binary: string;
	args: string[];
	/** Written to stdin then ended. Presence switches stdin to "pipe";
	 *  absence leaves it "ignore". Large payloads must travel here, never
	 *  in argv (E2BIG). */
	stdin?: string;
	cwd?: string;
	/** Hard ceiling; expiry kills the process group. */
	timeoutMs: number;
	signal?: AbortSignal;
	/** Newline-delimited output handler (JSONL peers). When set, stdout is
	 *  line-split, a trailing partial line is flushed at close, and raw
	 *  stdout is not retained. When absent, stdout accumulates into
	 *  `stdoutRaw` (plain-text peers). */
	onLine?: (line: string) => void;
	/** Raw stdout chunk stream, delivered as bytes arrive (both modes).
	 *  Raw-mode peers use this for live status tails without waiting for
	 *  close; line-mode peers can ignore it. */
	onChunk?: (chunk: string) => void;
	/** Hands over the kill switch plus the live child handle before any
	 *  terminal event can fire, so the background registry can stop the run
	 *  on session shutdown and raw peers can poll process state (pid,
	 *  exitCode) while the tree is alive. */
	onSpawn?: (killTree: () => void, proc: ChildProcess) => void;
	/** Max stderr chars retained; the chunk crossing the cap is kept whole, so retention can exceed the cap by one read chunk. */
	stderrCapChars?: number;
	lineBufMaxChars?: number;
}

export interface RunProcessOutcome {
	exitCode: number | null;
	/** Termination signal when the child was killed externally (OOM
	 *  supervisor, manual kill); null on a normal exit. Callers that accept
	 *  only completed work must treat this as failure even though exitCode is
	 *  null, not 0. */
	signal: NodeJS.Signals | null;
	aborted: boolean;
	timedOut: boolean;
	stderr: string;
	/** Raw stdout in raw mode (no onLine handler); empty in line mode. */
	stdoutRaw: string;
}

/** Spawn-level failure (binary missing, permissions). Carries whatever
 *  stderr was captured for diagnostics. */
export class RunSpawnError extends Error {
	readonly stderr: string;
	constructor(message: string, stderr: string) {
		super(message);
		this.stderr = stderr;
	}
}

/** setTimeout's hard ceiling: Node clamps anything above 2^31-1 ms to 1ms,
 * which would kill the peer instantly. */
export const MAX_TIMEOUT_MS = 2_147_483_647;
/** The same ceiling expressed in minutes for callers that think in minutes. */
export const MAX_TIMEOUT_MINUTES = Math.floor(MAX_TIMEOUT_MS / 60_000);

export interface KillTreeHandle {
	/** Terminate the process tree. Safe to call more than once. */
	kill(): void;
	/** Drop the pending SIGKILL fallback timer when the run settles before
	 *  it fires; without this the timer holds the event loop for the grace
	 *  period and signals an already-dead (possibly reused) pgid. */
	dispose(): void;
}

export type KillTreeProc = Pick<ChildProcess, "pid" | "kill">;
type SpawnFn = typeof spawn;

/** Build the kill switch for one spawned peer. POSIX signals the detached
 *  process group (SIGTERM, then SIGKILL after the grace period, armed once).
 *  Windows has no POSIX groups: process.kill(-pid) always fails there, so the
 *  tree dies via taskkill /T /F (windowsHide so no console flashes), falling
 *  back to the direct child if taskkill itself cannot run. */
export function createKillTree(
	proc: KillTreeProc,
	platform: NodeJS.Platform = process.platform,
	spawnFn: SpawnFn = spawn,
): KillTreeHandle {
	if (platform === "win32") {
		return {
			kill: () => {
				if (!proc.pid) return;
				const fallback = () => {
					try {
						proc.kill("SIGKILL");
					} catch {}
				};
				try {
					spawnFn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", fallback);
				} catch {
					fallback();
				}
			},
			dispose: () => {},
		};
	}
	let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
	return {
		kill: () => {
			try {
				if (proc.pid) process.kill(-proc.pid, "SIGTERM");
			} catch {}
			if (!sigkillTimer) {
				sigkillTimer = setTimeout(() => {
					try {
						if (proc.pid) process.kill(-proc.pid, "SIGKILL");
					} catch {}
				}, GRACE_AFTER_KILL_MS);
				// Never hold the host's shutdown for the grace period.
				sigkillTimer.unref?.();
			}
		},
		dispose: () => {
			if (sigkillTimer) {
				clearTimeout(sigkillTimer);
				sigkillTimer = undefined;
			}
		},
	};
}

export function runProcess(opts: RunProcessOptions): Promise<RunProcessOutcome> {
	// Arm nothing on an impossible timeout: values above setTimeout's 2^31-1 ms
	// ceiling clamp to 1ms and kill the peer instantly.
	if (!(Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 && opts.timeoutMs <= MAX_TIMEOUT_MS)) {
		throw new Error(
			`runProcess: timeoutMs must be a positive finite number up to ${MAX_TIMEOUT_MS} (got ${opts.timeoutMs})`,
		);
	}
	const {
		binary,
		args,
		stdin,
		cwd,
		timeoutMs,
		signal,
		onLine,
		onChunk,
		onSpawn,
		stderrCapChars = DEFAULT_STDERR_CAP_CHARS,
		lineBufMaxChars = DEFAULT_LINE_BUF_MAX_CHARS,
	} = opts;

	let stdoutRaw = "";
	let stderrBuf = "";

	return new Promise<RunProcessOutcome>((resolveP, rejectP) => {
		const proc = spawn(binary, args, {
			cwd,
			stdio: [stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
			shell: false,
			detached: process.platform !== "win32",
			windowsHide: true,
		});

		if (stdin !== undefined) {
			// Write then end so the peer proceeds immediately. Ignore EPIPE:
			// the child may exit before reading its stdin.
			proc.stdin?.on("error", () => {});
			proc.stdin?.write(stdin);
			proc.stdin?.end();
		}

		// Decode at the stream level so multibyte UTF-8 split across pipe
		// chunks doesn't corrupt (peer output is frequently non-ASCII).
		proc.stdout?.setEncoding("utf8");
		proc.stderr?.setEncoding("utf8");

		let lineBuf = "";
		proc.stdout?.on("data", (d: string) => {
			onChunk?.(d);
			if (onLine) {
				lineBuf += d;
				if (lineBuf.length > lineBufMaxChars) lineBuf = lineBuf.slice(-100_000);
				let nl: number;
				while ((nl = lineBuf.indexOf("\n")) >= 0) {
					onLine(lineBuf.slice(0, nl));
					lineBuf = lineBuf.slice(nl + 1);
				}
			} else {
				stdoutRaw += d;
				if (stdoutRaw.length > lineBufMaxChars) stdoutRaw = stdoutRaw.slice(-100_000);
			}
		});
		proc.stderr?.on("data", (d: string) => {
			if (stderrBuf.length < stderrCapChars) stderrBuf += d;
		});

		let watchdog: ReturnType<typeof setTimeout> | undefined;
		let settled = false;
		let timedOut = false;
		const killHandle = createKillTree(proc);
		const killTree = () => killHandle.kill();

		// Hand the kill switch (and the live child handle) to the background
		// registry before any terminal event can fire.
		onSpawn?.(killTree, proc);

		const cleanup = () => {
			if (watchdog) clearTimeout(watchdog);
			killHandle.dispose();
			if (signal) signal.removeEventListener("abort", onAbort);
		};

		const onAbort = () => killTree();

		// Enforce the timeout cap ourselves; never trust the peer CLI to
		// honor its own timeout flags.
		watchdog = setTimeout(() => {
			timedOut = true;
			killTree();
		}, timeoutMs);

		if (signal) {
			if (signal.aborted) killTree();
			else signal.addEventListener("abort", onAbort, { once: true });
		}

		const finish = (code: number | null, termSignal: NodeJS.Signals | null) => {
			if (settled) return;
			settled = true;
			cleanup();
			// Flush any trailing line without a newline.
			if (onLine && lineBuf.trim()) onLine(lineBuf);
			resolveP({
				exitCode: code,
				signal: termSignal,
				aborted: !!signal?.aborted,
				timedOut,
				stderr: stderrBuf,
				stdoutRaw,
			});
		};

		proc.on("error", (err) => {
			cleanup();
			rejectP(new RunSpawnError(err.message, stderrBuf));
		});
		proc.on("close", finish);
	});
}
