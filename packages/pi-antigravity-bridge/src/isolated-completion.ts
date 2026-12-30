// Isolated nested completions (issue #92).
//
// A pi tool can call the Antigravity provider in-process while the parent
// turn is parked on that very tool. Sharing the parent's driver would queue
// the nested call behind the parked turn (a deadlock: the parent cannot
// finish until the tool returns, the tool cannot return until the nested call
// runs). The factory here builds one sealed, tool-less ACP driver per nested
// call: its own scratch workspace, sealed home (no global MCP, no hooks, no
// GEMINI.md), no-tools agent, deny-all hook, denied permissions and a fresh
// conversation. It is closed (and its scratch dir removed) when the call
// settles.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { UsageEstimate } from "./config.ts";
import { AcpDriver } from "./acp/driver.ts";
import { ISOLATED_AGENT_NAME } from "./acp/sealed.ts";
import type {
	DriverSnapshot,
	DriverState,
	DriverTurnRequest,
	TurnDriver,
	TurnHandle,
	TurnOutcome,
} from "./driver-types.ts";

export interface IsolatedCompletionFactoryOptions {
	/** agy CLI binary (same resolution as the main driver). */
	bin: string | (() => string);
	/** Base argv for `agy acp` (default ["acp"]); the isolated agent flag is appended. */
	binArgs?: string[] | (() => string[]);
	extraEnv?: Record<string, string>;
	usageEstimate?: UsageEstimate | (() => UsageEstimate);
	sessionOpTimeoutMs?: number | (() => number);
	sessionRetryOnTimeout?: boolean | (() => boolean);
	/** Test override for the sealed home's geminiHome. */
	geminiHome?: string;
	log?: (msg: string, data?: unknown) => void;
}

/** One nested call's driver. Wraps a sealed AcpDriver so close() also removes
 *  the per-call scratch workspace. */
class IsolatedTurnDriver implements TurnDriver {
	#driver: AcpDriver;
	#cwd: string;
	#onDispose: () => void;
	#disposed = false;

	constructor(driver: AcpDriver, cwd: string, onDispose: () => void) {
		this.#driver = driver;
		this.#cwd = cwd;
		this.#onDispose = onDispose;
	}

	get state(): DriverState {
		return this.#driver.state;
	}

	get activeHandle(): TurnHandle | null {
		return this.#driver.activeHandle;
	}

	set onTurnEnd(fn: ((outcome: TurnOutcome) => void) | undefined) {
		this.#driver.onTurnEnd = fn;
	}

	run(request: DriverTurnRequest): Promise<TurnHandle> {
		return this.#driver.run(request);
	}

	reentry(): TurnHandle | null {
		return this.#driver.reentry();
	}

	kickIdle(): void {
		this.#driver.kickIdle();
	}

	snapshot(): DriverSnapshot {
		return this.#driver.snapshot();
	}

	preempt(cause: string, opts?: { cancelTimeoutMs?: number }): Promise<void> {
		return this.#driver.preempt(cause, opts);
	}

	async close(reason: "recycle" | "shutdown", cause?: string): Promise<void> {
		try {
			await this.#driver.close(reason, cause);
		} finally {
			this.#dispose();
		}
	}

	#dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#onDispose();
		try {
			// POSIX: the detached child's cwd can be unlinked while it exits.
			// On Windows a still-running child holds the directory (EBUSY) and
			// the scratch dir would linger until cleanup; acceptable there.
			fs.rmSync(this.#cwd, { recursive: true, force: true });
		} catch {
			/* scratch cleanup is best effort */
		}
	}
}

export class IsolatedCompletionFactory {
	#opts: IsolatedCompletionFactoryOptions;
	#live = new Set<IsolatedTurnDriver>();

	constructor(opts: IsolatedCompletionFactoryOptions) {
		this.#opts = opts;
	}

	/** Build one sealed driver with its own scratch workspace. */
	create(): TurnDriver {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-isolated-"));
		const baseArgs = typeof this.#opts.binArgs === "function" ? this.#opts.binArgs() : (this.#opts.binArgs ?? ["acp"]);
		const driver = new AcpDriver({
			bin: this.#opts.bin,
			binArgs: [...baseArgs, "--agent", ISOLATED_AGENT_NAME],
			isolateHome: true,
			sealed: true,
			sealedCwd: cwd,
			geminiHome: this.#opts.geminiHome,
			extraEnv: this.#opts.extraEnv,
			usageEstimate: this.#opts.usageEstimate,
			sessionOpTimeoutMs: this.#opts.sessionOpTimeoutMs,
			sessionRetryOnTimeout: this.#opts.sessionRetryOnTimeout,
			permissionPolicy: () => "deny",
			log: this.#opts.log,
		});
		let wrapped!: IsolatedTurnDriver;
		wrapped = new IsolatedTurnDriver(driver, cwd, () => this.#live.delete(wrapped));
		this.#live.add(wrapped);
		this.#opts.log?.("isolated-driver-created", { cwd });
		return wrapped;
	}

	get liveCount(): number {
		return this.#live.size;
	}

	/** Close every live nested driver (session_shutdown). */
	async closeAll(cause: string): Promise<void> {
		const live = [...this.#live];
		this.#live.clear();
		await Promise.all(
			live.map((d) =>
				d.close("shutdown", cause).catch(() => {
					/* best effort */
				}),
			),
		);
	}
}
