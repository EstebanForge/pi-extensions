// AcpDriver: the ACP turn engine. Implements the same TurnDriver surface as
// the stream-json driver (see src/driver-types.ts) so provider.ts and
// the G9 round-trip store work unchanged.
//
// Engine differences vs stream-json, all verified live (docs/ACP-PROTOCOL-REFERENCE.md):
//   - no process recycle on profile drift: one server process, sessions
//     selected per turn via session/new / session/load
//   - model and thought_level are separate session/set_config_option calls
//   - config does NOT persist across server restarts: re-applied every turn
//   - session/load replays history as full-text notification pairs BEFORE its
//     response; the connection suppresses updates while loading
//   - session/cancel is a notification; teardown remains the safety net
//   - overall-timer pause uses remaining-budget semantics on G9 parks (never a
//     fresh cap); every park carries its own timeout (BRIDGE_TIMEOUT_MS)
//   - request_permission: skipPermissions turns answer the first allow option
//     synchronously; otherwise an optional human handler (extension dialog)
//     PARKS the request with the turn budget paused; no handler = deny
//     fail-closed. Approvals-mode parity: a permissionPolicy override maps
//     approvals.mode allow to the same synchronous auto path

import { randomUUID } from "node:crypto";
import type { UsageEstimate } from "../config.ts";
import { AcpConnection, type AcpMcpServer, type AcpPermissionRequest, type AcpSessionSummary } from "./connection.ts";
import { OutboundFrameBudgetError } from "./frame-pack.ts";
import type { AcpPermissionHandler } from "./connection.ts";
import type { AcpElicitationHandler, AcpElicitationRequest, AcpElicitationResponse } from "./elicitation.ts";
import { JsonRpcTimeoutError } from "./jsonrpc.ts";
import { KNOWN_STOP_REASONS, mapStopReason, mapUpdate, TextAccumulator, type AcpEditDiff } from "./events.ts";
import { redactText } from "../redact.ts";
import { raceQueuedRun } from "../turn-queue.ts";
import { removeStagedAgyHome } from "./home.ts";
import { estimateTokens, synthesizeUsage } from "./usage-estimate.ts";
import {
	effectiveIdleTimeoutMs,
	notificationStretchUntilMs,
	type AgyUsage,
	type DriverActivity,
	type DriverSnapshot,
	type DriverState,
	type DriverTurnRequest,
	type TurnDriver,
	type TurnHandle,
	type TurnOutcome,
} from "../driver-types.ts";

const LIFECYCLE_LIMIT = 24;
const DEFAULT_PREEMPT_CANCEL_TIMEOUT_MS = 2_500;
/** How long an idle stall waits for session/cancel to settle before killing agy (issue #90). */
const STALL_CANCEL_GRACE_MS = 2_500;

export interface AcpDriverOptions {
	/** agy CLI binary. Tests may substitute node with a fake-server script. */
	bin: string | (() => string);
	/** Extra argv (production: ["acp"]; tests: fake-server script). */
	binArgs?: string[] | (() => string[]);
	/** Native agy only: isolate inherited global MCP from other pi sessions. */
	isolateHome?: boolean;
	/** Sealed isolated completion (issue #92): no MCP servers, no gate hooks,
	 *  sealed home with a no-tools agent and deny-all hook. The factory that
	 *  creates this driver must set `binArgs` to include
	 *  `--agent pi-bridge-isolated`. Every run() is forced onto `sealedCwd`,
	 *  `mode: "default"`, `skipPermissions: false`, no conversation id and no
	 *  agent slot; permissions always deny. */
	sealed?: boolean;
	/** Scratch working directory for a sealed driver. */
	sealedCwd?: string;
	/** Test override for the isolated home's geminiHome. */
	geminiHome?: string;
	/** Lean agent mode, resolved once per spawn. When defined, the connection
	 *  stages the agent file into the isolated home and `--agent <name>` is
	 *  appended to the spawned argv. Undefined = off. Resolving HERE (not in
	 *  binArgs) keeps the agent name and body from one config read. The
	 *  optional systemPrompt folds into the lean body for fresh conversations
	 *  (config.acp.leanSystemPrompt). */
	leanAgent?: (systemPrompt?: string) => { name: string; body: string } | undefined;
	extraEnv?: Record<string, string>;
	/** Bridge registration for session/new AND session/load. */
	mcpServers?: () => AcpMcpServer[];
	/** Extra hook groups merged into the staged home at spawn (issue #86). */
	extraStagedHooks?: (stagedHome: string) => void;
	/** Pure fingerprint for extraStagedHooks; a live connection recycles when it drifts (issue #99). */
	stagedHooksKey?: () => string;
	/** Cumulative tools/list count served by the bridge (issue #87): the
	 *  driver compares it against a spawn-time baseline to detect a process
	 *  that skipped the MCP handshake (e.g. booted offline). */
	mcpListCount?: () => number;
	/** Gate B stopgap: how ACP turns synthesize usage while the server sends
	 *  none. A function is resolved per turn (follows live config, like bin).
	 *  Default "estimate". */
	usageEstimate?: UsageEstimate | (() => UsageEstimate);
	/** Human gate for ACP request_permission on non-skip turns. Forwarded to
	 *  the connection; the driver parks the turn budget around each call
	 *  (dialog time does not eat the deadline). */
	onPermissionRequest?: AcpPermissionHandler;
	/** Park budget for one permission dialog (tests shrink it). */
	permissionParkMs?: number;
	/** Opt-in ACP form elicitation handler. Absent = capability not advertised. */
	onElicitationRequest?: AcpElicitationHandler;
	/** Re-evaluated per spawn; false keeps the capability off the wire. */
	elicitationEnabled?: () => boolean;
	/** Park budget for one elicitation form (tests shrink it). */
	elicitationParkMs?: number;
	/** Grace after session/cancel on an idle stall before killing agy (tests shrink it). */
	stallCancelGraceMs?: number;
	/** Grace after session/cancel on a mid-turn steer before tearing down agy (tests shrink it). */
	steerCancelTimeoutMs?: number;
	/** Standing policy consulted when the turn is not skipPermissions, or
	 *  skipPermissions is overridden by gateActive: "auto" answers the first
	 *  allow option synchronously, "deny" consults the human handler or
	 *  fail-closes. Default deny. */
	permissionPolicy?: () => "auto" | "deny";
	/** True while the approval gate is staged: staged hooks do not stop
	 *  agy's own request_permission path, so skipPermissions must not bypass it. */
	gateActive?: () => boolean;
	/** Timeout in ms for session/new, session/load, set_config_option, and
	 *  session/close. Defaults to AcpConnection's 20000ms. */
	sessionOpTimeoutMs?: number | (() => number);
	/** Advanced: transparently retry session/new once on timeout while the
	 *  connection is still alive. Default false. */
	sessionRetryOnTimeout?: boolean | (() => boolean);
	log?: (msg: string, data?: unknown) => void;
}

interface ActiveTurn {
	id: string;
	request: DriverTurnRequest;
	sessionId: string;
	buffer: DriverActivity[];
	wake: (() => void)[];
	closed: boolean;
	resolve: (o: TurnOutcome) => void;
	outcome: Promise<TurnOutcome>;
	response: TextAccumulator;
	/** Usage-synthesis counters: per-delta token sums (estimate mode) and
	 *  delta counts (direct mode). Sums are taken per delta, never over the
	 *  joined text, so a word split across chunks stays two words. */
	textTokens: number;
	thoughtTokens: number;
	textDeltas: number;
	thoughtDeltas: number;
	/** Estimated once, not re-tokenized for every streaming delta. */
	estimatedInputTokens: number;
	/** Native tool_call batches seen this turn: parallel calls in one
	 *  inference collapse to one batch. A batch opens on the first tool_call
	 *  after model output (text/thought) and stays open until the next output
	 *  frame, so interleaved completions cannot split it. Proxies how many
	 *  times the model inferred; feeds the PromptResponse.usage context
	 *  correction (issue #12). */
	toolBatches: number;
	/** True between the first tool_call of an inference and the next model
	 *  output frame. tool-only inferences keep it open and merge into the
	 *  previous batch: the divisor shrinks, the total over-reads (safe). */
	toolBatchOpen: boolean;
	/** Last usage_update occupancy this turn. Authoritative over every
	 *  derived total; native agy 1.5.4 never sends it (probe 2026-11-10). */
	contextUsed: number | undefined;
	sawResult: boolean;
	/** True once the prompt RPC was issued. Abort before this point has
	 *  nothing to cancel: probing would risk a success-as-noop answer from a
	 *  future cancel-capable server stranding the turn in the safety-net
	 *  wait, so the driver tears down instead. */
	promptStarted: boolean;
	aborted: boolean;
	abortedBy: "signal" | "timer" | null;
	/** Idle-stall cancel in flight (issue #90): the message the turn must settle with as a retryable ERROR. */
	stalled?: string;
	/** Mid-turn steer armed on this turn; cancels at the next idle tool boundary (issue #95). */
	steerRequested: boolean;
	/** True once session/cancel has been dispatched for a steer. */
	steerCancelling: boolean;
	steerHasPending?: () => boolean;
	steerCancelTimeoutMs: number;
	steerCancelTimer?: ReturnType<typeof setTimeout>;
	cleanupSignal?: () => void;
	parks: number;
	/** Wall-clock deadline of the overall timer; null while paused. */
	overallDeadline: number | null;
	overallRemainingMs: number | null;
	overallTimer?: ReturnType<typeof setTimeout>;
	idleTimer?: ReturnType<typeof setTimeout>;
	/** Absolute deadline until which idleTimeoutMin is stretched for a native
	 *  `run_command` waiting on `NotificationTimeoutSeconds` (issue #64). */
	idleStretchUntilMs?: number;
	/** toolCallId → tool name + args + optional native diff (diff rides on
	 *  the pending tool_call frame; updates don't repeat it). */
	toolCalls: Map<string, { name: string; args: Record<string, unknown>; diff?: AcpEditDiff; mcpServer?: string; startedAt: number }>;
	/** Issue #18 F4: a native tool failed this turn. With an OK stop and no
	 *  model output the caller would otherwise receive an empty final report
	 *  (the reporter's stopReason "stop" after a failed run_command). */
	sawToolError: boolean;
	lastToolError: { name: string; message: string } | null;
}

/** Map our config knobs onto ACP session modes. skipPermissions=false also
 *  fail-closes the in-connection permission handler (reject options), so the
 *  modes keep their server-side meaning. Provider plan turns are refused
 *  because agy does not enforce review-only writes. */
export function acpMode(mode: string, skipPermissions: boolean): string {
	if (skipPermissions) return "accept-edits";
	return mode === "plan" ? "plan" : mode === "accept-edits" ? "accept-edits" : "default";
}

export class AcpDriver implements TurnDriver {
	#opts: AcpDriverOptions;
	#state: DriverState = "idle";
	#conn: AcpConnection | undefined;
	#connElicitation: boolean | undefined;
	/** Lean agent name the live connection spawned with; a turn requesting a
	 *  different name recycles the idle process (respawn recovery and
	 *  non-additive prompt rebuilds). */
	#connLeanName: string | undefined;
	#connStagedHooksKey: string | undefined;
	#closeCount = 0;
	#generation = 0;
	#active: ActiveTurn | undefined;
	#queueTail: Promise<void> = Promise.resolve();
	/** run() calls whose FIFO slot has not released (see turn-queued logging). */
	#queued = 0;
	#lifecycle: string[] = [];
	#onTurnEnd: ((outcome: TurnOutcome) => void) | undefined;
	#stats = {
		spawns: 0,
		turns: 0,
		sessionsCreated: 0,
		sessionsLoaded: 0,
		kills: 0,
	};
	#serverVersion: string | undefined;
	#lastSessionId: string | undefined;
	#agentInfo: { name?: string; title?: string } | undefined;
	#homeTag = randomUUID().slice(0, 12);
	#stagedHome: string | undefined;
	/** Issue #87: first prompted turn of the current connection gets one MCP
	 *  handshake check (spawn-time tools/list baseline). */
	#mcpCheck: { conn: AcpConnection; baseline: number; done: boolean } | undefined;
	#mcpRecycleSpent = false;

	constructor(opts: AcpDriverOptions) {
		this.#opts = opts;
		this.#log("driver-created", { bin: typeof opts.bin === "function" ? "(resolved per turn)" : opts.bin });
	}

	get state(): DriverState {
		return this.#state;
	}

	get activeHandle(): TurnHandle | null {
		const t = this.#active;
		// An idle-stall cancel (issue #90) or steer cancel (issue #95) in flight
		// is no live turn for bridge calls or approvals: a late call must be
		// refused, not parked into a turn that is settling.
		return t && !t.closed && t.stalled === undefined && !t.steerCancelling ? this.#makeHandle(t) : null;
	}

	/** Arm a mid-turn steer cancel on the active turn. Defers `session/cancel`
	 *  to the next `tool_done`/`tool_error` boundary where no tool is pending,
	 *  `parks === 0`, and `hasPending()` confirms a message is still queued. */
	steerInterrupt(opts?: { expectedTurnId?: string; cancelTimeoutMs?: number; hasPending?: () => boolean }): boolean {
		const turn = this.#active;
		if (!turn || turn.closed || turn.aborted || turn.sawResult || turn.stalled !== undefined) return false;
		if (opts?.expectedTurnId && turn.id !== opts.expectedTurnId) return false;
		if (opts?.cancelTimeoutMs !== undefined && opts.cancelTimeoutMs > 0) {
			turn.steerCancelTimeoutMs = opts.cancelTimeoutMs;
		}
		if (opts?.hasPending) turn.steerHasPending = opts.hasPending;
		turn.steerRequested = true;
		return true;
	}

	#maybeSteerCancel(turn: ActiveTurn): void {
		if (
			!turn.steerRequested ||
			turn.steerCancelling ||
			turn.closed ||
			turn.aborted ||
			turn.sawResult ||
			turn.stalled !== undefined ||
			!turn.promptStarted
		) {
			return;
		}
		if (turn.toolCalls.size > 0 || turn.parks > 0) return;
		if (turn.steerHasPending && !turn.steerHasPending()) return;
		this.#sendSteerCancel(turn);
	}

	#sendSteerCancel(turn: ActiveTurn): void {
		turn.steerCancelling = true;
		this.#clearIdle(turn);
		const conn = this.#conn;
		if (!conn?.alive || turn.sessionId === "") {
			this.#teardownSteerCancel(turn);
			return;
		}
		this.#log("steer-cancel", { turnId: turn.id, sessionId: turn.sessionId, timeoutMs: turn.steerCancelTimeoutMs });
		try {
			conn.cancel(turn.sessionId);
		} catch (err) {
			this.#log("steer-cancel-failed", { turnId: turn.id, message: describe(err) });
			this.#teardownSteerCancel(turn);
			return;
		}
		turn.steerCancelTimer = this.#startCancelGrace(turn, turn.steerCancelTimeoutMs, () => {
			if (turn.sawResult || turn.aborted) return;
			this.#log("steer-cancel-timeout", { turnId: turn.id, sessionId: turn.sessionId, timeoutMs: turn.steerCancelTimeoutMs });
			this.#teardownSteerCancel(turn);
		});
	}

	#teardownSteerCancel(turn: ActiveTurn): void {
		if (turn.closed) return;
		this.#stats.kills += 1;
		this.#log("teardown-steer-cancel", { turnId: turn.id, sessionId: turn.sessionId });
		this.#conn?.abortAll("steer-cancel: connection torn down");
		this.#conn?.kill();
	}

	#startCancelGrace(turn: ActiveTurn, timeoutMs: number, onTimeout: () => void): ReturnType<typeof setTimeout> {
		const timer = setTimeout(() => {
			if (turn.closed) return;
			onTimeout();
		}, timeoutMs);
		void turn.outcome.finally(() => clearTimeout(timer));
		return timer;
	}

	set onTurnEnd(fn: ((outcome: TurnOutcome) => void) | undefined) {
		this.#onTurnEnd = fn;
	}

	/** Inject a synthetic activity into the live turn (bridge inbox). Parks the
	 *  turn: suspends the idle timer and pauses the overall deadline. */
	pushExternal(activity: DriverActivity): void {
		const t = this.#active;
		if (!t || t.closed) return;
		if (activity.type === "bridge_call") {
			t.parks += 1;
			this.#clearIdle(t);
			this.#pauseOverall(t);
		}
		this.#emit(t, activity);
	}

	/** Run the human permission dialog with the turn parked: same budget
	 *  semantics as bridge parks (dialog time does not consume the deadline).
	 *  The finally unparks the CAPTURED turn, never whatever is active at
	 *  exit: the turn can close mid-dialog (abort, server death) and a new
	 *  turn must not inherit this park's accounting. */
	async #parkForPermission(req: AcpPermissionRequest): Promise<string | null | undefined> {
		const t = this.#active;
		const parked = t !== undefined && !t.closed;
		if (parked) {
			t.parks += 1;
			this.#clearIdle(t);
			this.#pauseOverall(t);
		}
		try {
			return await this.#opts.onPermissionRequest!(req);
		} finally {
			if (parked && !t.closed && t.parks > 0) {
				t.parks -= 1;
				if (t.parks === 0) {
					this.#armIdle(t);
					this.#resumeOverall(t);
					this.#log("unparked");
				}
			}
		}
	}

	async #parkForElicitation(req: AcpElicitationRequest, signal?: AbortSignal): Promise<AcpElicitationResponse> {
		const t = this.#active;
		const parked = t !== undefined && !t.closed;
		if (parked) {
			t.parks += 1;
			this.#clearIdle(t);
			this.#pauseOverall(t);
		}
		try {
			return await this.#opts.onElicitationRequest!(req, signal);
		} finally {
			if (parked && !t.closed && t.parks > 0) {
				t.parks -= 1;
				if (t.parks === 0) {
					this.#armIdle(t);
					this.#resumeOverall(t);
					this.#log("unparked");
				}
			}
		}
	}

	kickIdle(): void {
		const t = this.#active;
		if (!t || t.closed) return;
		if (t.parks > 0) t.parks -= 1;
		if (t.parks === 0) {
			this.#armIdle(t);
			this.#resumeOverall(t);
			this.#log("unparked");
		}
	}

	/** Turns are serialized; a parked turn stays open and the continuation
	 *  path uses reentry() (same contract as the stream-json driver). */
	run(request: DriverTurnRequest): Promise<TurnHandle> {
		// Sealed (issue #92): the nested completion owns none of the caller's
		// workspace, mode, permissions or conversation state.
		if (this.#opts.sealed) {
			request = {
				...request,
				cwd: this.#opts.sealedCwd ?? request.cwd,
				mode: "default",
				skipPermissions: false,
				conversationId: null,
				agent: undefined,
				leanSystemPrompt: undefined,
			};
		}
		let release!: () => void;
		const prev = this.#queueTail;
		this.#queueTail = new Promise<void>((r) => (release = r));
		// Queue-wait diagnostic (issue #92): a turn queued behind a parked turn
		// is indistinguishable from a silent model otherwise.
		const queuedAt = this.#nowMs();
		const behind = this.#queued > 0;
		this.#queued += 1;
		if (behind) this.#log("turn-queued", { queued: this.#queued });
		const done = (): void => {
			this.#queued -= 1;
			release();
		};
		const pending = prev
			.then(() => {
				if (behind) this.#log("turn-queue-wait", { waitedMs: this.#nowMs() - queuedAt });
				return this.#runExclusive(request);
			})
			.then((handle) => {
				void handle.outcome.catch(() => {}).then(done);
				return handle;
			})
			.catch((err) => {
				done();
				throw err;
			});
		return raceQueuedRun(pending, request.signal);
	}

	reentry(): TurnHandle | null {
		return this.activeHandle;
	}

	#runExclusive(request: DriverTurnRequest): Promise<TurnHandle> {
		// No shutdown latch here: pi fires session_shutdown on /new, /resume and
		// /fork (not only process exit), so a closed driver must respawn on the
		// next turn instead of rejecting forever. Regression 2026-09-07:
		// /compact after a model switch failed with "ACP driver is shut down."
		if (request.signal?.aborted) return Promise.reject(new Error("aborted before start"));

		const turn = this.#createTurn(request);
		this.#active = turn;
		this.#state = "running";
		this.#stats.turns += 1;
		this.#log("turn-start", {
			model: request.model,
			effort: request.effort,
			mode: request.mode,
			conversation: request.conversationId ?? null,
			images: request.images?.length ?? 0,
			contextBlock: request.contextBlock ? true : undefined,
		});

		// Abort wiring first: a kill during session setup must still settle the
		// turn (Gate D teardown applies from the first request).
		if (request.signal) {
			const sig = request.signal;
			const onAbort = () => void this.#abortTurn(turn);
			if (sig.aborted) {
				onAbort();
			} else {
				sig.addEventListener("abort", onAbort, { once: true });
				turn.cleanupSignal = () => sig.removeEventListener("abort", onAbort);
			}
		}

		// Execute asynchronously: the handle returns as soon as the prompt is
		// dispatched, and activities stream through next() (stream-json contract).
		void this.#executeTurn(turn).catch((err: unknown) => {
			this.#failTurn(turn, `ACP turn failed: ${describe(err)}`);
		});
		return Promise.resolve(this.#makeHandle(turn));
	}

	async #executeTurn(turn: ActiveTurn): Promise<void> {
		// Reassigned when a load failure applies the request's fresh-mode
		// fallback (issue #25): everything after session setup must read the
		// swapped variant.
		let request = turn.request;
		const conn = await this.#ensureConnection(request.cwd, request.leanSystemPrompt);
		let reused = false;

		// Session: load (resume) or create. Load failures fall back to a fresh
		// session — a missing conversation must not fail the turn (9.4).
		try {
			if (request.conversationId) {
				if (conn.reuseSession(request.conversationId)) {
					reused = true;
					this.#log("session-reuse", { sessionId: request.conversationId });
				} else {
					this.#log("session-load", { sessionId: request.conversationId });
					this.#stats.sessionsLoaded += 1;
					await conn.loadSession(request.conversationId, request.cwd);
				}
				turn.sessionId = request.conversationId;
			} else {
				const created = await this.#newSessionWithOptionalRetry(conn, turn);
				turn.sessionId = created.sessionId;
				this.#stats.sessionsCreated += 1;
				this.#log("session-new", { sessionId: created.sessionId });
			}
		} catch (err) {
			if (turn.aborted) {
				this.#settle(turn, {
					conversationId: turn.sessionId,
					status: "OK",
					response: turn.response.text,
					finished: true,
					aborted: true,
				});
				return;
			}
			if (request.conversationId) {
				this.#log("session-load-failed-creating-fresh", {
					sessionId: request.conversationId,
					message: err instanceof Error ? err.message : String(err),
				});
				// Sync hook BEFORE the fresh creation: the provider invalidates
				// and re-prepares without an orphaned session (a hook failure
				// after newSession would strand the created conversation).
				let rebuild: { prompt: string; contextBlock?: { uri: string; text: string }; images?: Array<{ data: string; mimeType: string }> } | undefined;
				try {
					rebuild = request.onSessionLoadFailed?.({ sessionId: request.conversationId, error: err }) || undefined;
				} catch (hookErr) {
					// A budget refusal is the provider's actionable contract message;
					// the hook-failure prefix would bury it.
					this.#failTurn(
						turn,
						hookErr instanceof OutboundFrameBudgetError ? describe(hookErr) : `ACP session-load hook failed: ${describe(hookErr)}`,
					);
					return;
				}
				try {
					const created = await conn.newSession(request.cwd);
					turn.sessionId = created.sessionId;
					this.#stats.sessionsCreated += 1;
				} catch (err2) {
					this.#recycleAfterSetupFailure(conn);
					this.#failTurn(turn, `ACP session failed: ${describe(err2)}`);
					return;
				}
				if (rebuild) {
					// The recreated conversation holds nothing: swap in the sync
					// rebuild input — a fresh conversation needs the full history
					// block and the complete image set.
					this.#log("session-load-fallback-applied", { sessionId: request.conversationId, source: "sync-rebuild" });
					request = {
						...request,
						prompt: rebuild.prompt,
						contextBlock: rebuild.contextBlock,
						// The hook owns the complete rebuild set: an offloaded or
						// dropped image set must not leave the stale request images
						// attached to the recreated conversation.
						images: rebuild.images,
					};
					turn.request = request;
				} else if (request.fallback) {
					// Digest mode: swap in the as-if-fresh variant the provider
					// prebuilt (system prompt + full bound:false digest) instead
					// of shipping the bound-mode prompt blind. Same image contract
					// as the rebuild: the fallback owns the complete set.
					this.#log("session-load-fallback-applied", { sessionId: request.conversationId, source: "digest-fallback" });
					request = {
						...request,
						prompt: request.fallback.prompt,
						contextBlock: request.fallback.contextBlock,
						images: request.fallback.images,
					};
					turn.request = request;
				}
			} else {
				this.#recycleAfterSetupFailure(conn);
				this.#failTurn(turn, `ACP session failed: ${describe(err)}`);
				return;
			}
		}
		if (turn.closed) return;

		// Binding hook before config apply: the provider persists the binding
		// before model config/prompt, so a later failure cannot leave state
		// that claims a session the transport never confirmed. fresh compares
		// ids, not request.conversationId: a load-failure fresh session must
		// report fresh despite the stale request id.
		try {
			await request.onSessionBound?.({ sessionId: turn.sessionId, reused, fresh: turn.sessionId !== request.conversationId });
		} catch (err) {
			this.#failTurn(turn, `ACP session-bound hook failed: ${describe(err)}`);
			return;
		}

		// Config: model + mode. Model failure fails the turn (wrong-model turns
		// are a parity break); mode failure is best-effort (auto policy makes
		// the modes converge anyway).
		try {
			await this.#sessionStep(conn, turn, reused, () => this.#applyTurnConfig(conn, turn));
		} catch (err) {
			// Issue #87: a process booted offline can stay permanently poisoned
			// (MCP handshake skipped); never reuse it after a setup failure.
			this.#recycleAfterSetupFailure(conn);
			this.#failTurn(turn, `ACP model selection failed: ${describe(err)}`);
			return;
		}
		if (turn.closed) return;

		// Timers: overall (turn deadline, pause-aware) + idle (inactivity).
		this.#armOverall(turn);
		this.#armIdle(turn);
		// Estimates cover servers without exact PromptResponse.usage. Native
		// agy replaces them with exact counts when the prompt completes.
		this.#emitLiveEstimate(turn);

		// Prompt. Updates stream through the connection's onUpdate callback.
		try {
			// Nothing to cancel before the prompt RPC exists; see promptStarted.
			// attempted stamps only after the write-ahead hook passed: a hook
			// failure means the prompt never went out (unconfirmed, not unknown).
			try {
				await request.onBeforePrompt?.({ sessionId: turn.sessionId });
			} catch (err) {
				this.#failTurn(turn, `ACP before-prompt hook failed: ${describe(err)}`);
				return;
			}
			turn.promptStarted = true;
			const result = await this.#sessionStep(
				conn,
				turn,
				reused,
				() => conn.prompt(turn.sessionId, request.prompt, request.images, request.contextBlock),
				// A load does not preserve config; re-apply before re-prompting.
				() => this.#applyTurnConfig(conn, turn),
			);
			if (turn.closed) return;
			turn.sawResult = true;
			// Exact PromptResponse.usage supersedes every partial estimate, but
			// its total is a billing sum over all inferences, not context (see
			// #derivedContextTokens): correct it before it reaches pi's gauge.
			let settleUsage: AgyUsage | undefined;
			if (result.usage) {
				settleUsage = this.#contextCorrectedUsage(turn, result.usage);
				this.#emit(turn, { type: "usage", usage: settleUsage });
			}
			const mapped = mapStopReason(result.stopReason);
			if (!KNOWN_STOP_REASONS.has(String(result.stopReason))) {
				// "stop" (issue #18 F4) is not an ACP enum value; silence would
				// hide exactly the server drift that produced the empty report.
				this.#log("acp-unknown-stop-reason", { stopReason: result.stopReason });
			}
			const explicitAbort = turn.aborted;
			const steerSettled = turn.steerCancelling && !explicitAbort && mapped.aborted;
			this.#settle(turn, {
				conversationId: turn.sessionId,
				status: explicitAbort || steerSettled ? "OK" : mapped.status,
				response: turn.response.text,
				usage: settleUsage,
				error: explicitAbort || steerSettled ? undefined : mapped.error,
				finished: true,
				aborted: explicitAbort ? true : steerSettled ? false : mapped.aborted,
				...(steerSettled ? { steered: true } : {}),
			});
			this.#checkMcpHandshake(conn);
		} catch (err) {
			if (turn.closed) return;
			const aborted = turn.aborted;
			const rpcCode = typeof (err as { code?: unknown })?.code === "number" ? (err as { code: number }).code : undefined;
			const steerSettled = turn.steerCancelling && !aborted && rpcCode === -32800;
			this.#settle(turn, {
				conversationId: turn.sessionId,
				status: aborted || steerSettled ? "OK" : "ERROR",
				response: turn.response.text,
				error: aborted || steerSettled ? undefined : `ACP prompt failed: ${describe(err)}`,
				finished: true,
				aborted,
				...(steerSettled ? { steered: true } : {}),
			});
		}
	}

	/** Model + thought level (parity-critical), then mode (best-effort: auto
	 *  policy converges the modes anyway). */
	#applyTurnConfig(conn: AcpConnection, turn: ActiveTurn): Promise<void> {
		const request = turn.request;
		return (async () => {
			await conn.setConfigOption(turn.sessionId, "model", request.model);
			if (request.effort) await conn.setConfigOption(turn.sessionId, "thought_level", request.effort);
			try {
				await conn.setConfigOption(turn.sessionId, "mode", acpMode(request.mode, request.skipPermissions));
			} catch (err) {
				this.#log("mode-apply-failed", { message: describe(err) });
			}
		})();
	}

	/** Reload-retry for reused sessions: agy may drop a held session, and the
	 *  reload is the only restore. Only quiet, live turns retry — a turn that
	 *  already streamed output or parks would double-run side effects, and a
	 *  closing turn (abort, timer, connection exit) must settle as-is. */
	async #sessionStep<T>(
		conn: AcpConnection,
		turn: ActiveTurn,
		reused: boolean,
		step: () => Promise<T>,
		onReload?: () => Promise<void>,
	): Promise<T> {
		const retryable = () =>
			reused &&
			!turn.closed &&
			!turn.aborted &&
			turn.abortedBy === null &&
			turn.stalled === undefined &&
			turn.textDeltas === 0 &&
			turn.thoughtDeltas === 0 &&
			turn.toolCalls.size === 0 &&
			turn.parks === 0;
		try {
			return await step();
		} catch (err) {
			if (!retryable()) throw err;
			this.#log("session-reload-retry", { sessionId: turn.sessionId, message: describe(err) });
			conn.dropSession(turn.sessionId);
			this.#stats.sessionsLoaded += 1;
			await conn.loadSession(turn.sessionId, turn.request.cwd);
			if (!retryable()) throw err;
			this.#armIdle(turn);
			if (onReload) await onReload();
			// A stall cancel during onReload must not re-prompt either.
			if (!retryable()) throw err;
			return await step();
		}
	}

	#makeHandle(turn: ActiveTurn): TurnHandle {
		return {
			id: turn.id,
			outcome: turn.outcome,
			next: () => this.#nextActivity(turn),
			pushExternal: (activity) => this.pushExternal(activity),
		};
	}

	async #nextActivity(turn: ActiveTurn): Promise<DriverActivity | null> {
		for (;;) {
			if (turn.buffer.length > 0) return turn.buffer.shift() ?? null;
			if (turn.closed) return null;
			await new Promise<void>((r) => turn.wake.push(r));
		}
	}

	#emit(turn: ActiveTurn, activity: DriverActivity): void {
		if (turn.closed) return;
		if (turn.wake.length > 0) turn.wake.shift()!();
		turn.buffer.push(activity);
	}

	#onConnectionUpdate(sessionId: string | null, update: unknown): void {
		const turn = this.#active;
		if (!turn || turn.closed) return;
		if (sessionId !== null && sessionId !== turn.sessionId) return;
		// Late frames during an idle-stall cancel must not re-arm or refresh the idle timer.
		if (turn.stalled === undefined) {
			if (turn.idleStretchUntilMs !== undefined) {
				if (this.#nowMs() >= turn.idleStretchUntilMs) turn.idleStretchUntilMs = undefined;
				this.#armIdle(turn);
			} else if (turn.idleTimer) {
				turn.idleTimer.refresh();
			}
		}
		const mapped = mapUpdate(update);
		if (!mapped) return;
		switch (mapped.kind) {
			case "text": {
				const emit = turn.response.append(mapped.delta);
				if (emit) {
					turn.textDeltas += 1;
					turn.textTokens += estimateTokens(emit);
					turn.toolBatchOpen = false;
					this.#emitLiveEstimate(turn);
					this.#emit(turn, { type: "text", delta: emit });
				}
				return;
			}
			case "thought": {
				if (!mapped.delta) return;
				turn.thoughtDeltas += 1;
				turn.thoughtTokens += estimateTokens(mapped.delta);
				turn.toolBatchOpen = false;
				this.#emitLiveEstimate(turn);
				this.#emit(turn, { type: "thought", delta: mapped.delta });
				return;
			}
			case "usage": {
				// Occupancy frames are real server data, not the Gate B synthetic:
				// surface them live so pi's gauge tracks the turn (toPiUsage only
				// overwrites the fields the activity carries).
				turn.contextUsed = mapped.used;
				this.#emit(turn, { type: "usage", usage: { total_tokens: mapped.used } });
				return;
			}
			case "tool_start": {
				// One inference can issue several calls in parallel (and complete
				// them out of order); the divisor must count inference batches, not
				// frames. A batch opens on the first tool_call after model output
				// and only model output closes it, so interleaved completions and
				// duplicate tool_call frames never split or re-open one.
				if (!turn.toolBatchOpen) {
					turn.toolBatches += 1;
					turn.toolBatchOpen = true;
				}
				const entry = { name: mapped.name, args: mapped.args, diff: mapped.diff, mcpServer: mapped.mcpServer, startedAt: this.#nowMs() };
				turn.toolCalls.set(mapped.toolCallId, entry);
				if (!mapped.mcpServer) {
					const stretchUntil = notificationStretchUntilMs(mapped.args, this.#nowMs());
					if (stretchUntil !== undefined) {
						turn.idleStretchUntilMs = Math.max(turn.idleStretchUntilMs ?? 0, stretchUntil);
						this.#armIdle(turn);
					}
				}
				this.#emit(turn, { type: "tool_start", name: mapped.name, args: mapped.args, mcpServer: mapped.mcpServer, toolCallId: mapped.toolCallId });
				return;
			}
			case "tool_done": {
				let entry = turn.toolCalls.get(mapped.toolCallId);
				if (!entry && turn.toolCalls.size === 1) {
					// The server can finish an approved tool under a different id.
					// Adopt only when exactly one call is pending: with concurrent
					// tools, guessing would attach an edit diff to the wrong file.
					// Residual: an unrelated done with an unknown id still pairs
					// with the pending entry; strictly better than guessing ANY id.
					entry = turn.toolCalls.values().next().value;
					turn.toolCalls.clear();
				}
				turn.toolCalls.delete(mapped.toolCallId);
				const name = entry?.name ?? "tool";
				const args = entry?.args ?? {};
				// Native diff from the stored tool_call frame; the update's own
				// diff (future builds) wins when present.
				const durationSeconds = entry ? Math.max(0, (this.#nowMs() - entry.startedAt) / 1000) : undefined;
				this.#emit(turn, { type: "tool_done", name, args, output: mapped.output, exitCode: mapped.exitCode, diff: mapped.diff ?? entry?.diff, mcpServer: mapped.mcpServer ?? entry?.mcpServer, toolCallId: mapped.toolCallId, durationSeconds });
				this.#maybeSteerCancel(turn);
				return;
			}
			case "tool_error": {
				let entry = turn.toolCalls.get(mapped.toolCallId);
				if (!entry && turn.toolCalls.size === 1) {
					entry = turn.toolCalls.values().next().value;
					turn.toolCalls.clear();
				}
				turn.toolCalls.delete(mapped.toolCallId);
				const name = entry?.name ?? "tool";
				// Only native failures feed the silent-failure note: bridge tool
				// errors are pi's own parking surface (the provider already surfaces
				// them), not an agy-native tool the model failed to recover from.
				// entry?.mcpServer covers lean update frames stripped of
				// name/rawInput: the start frame's unwrapped server decides.
				if (!(mapped.mcpServer ?? entry?.mcpServer)) {
					turn.sawToolError = true;
					turn.lastToolError = { name, message: mapped.message };
				}
				const durationSeconds = entry ? Math.max(0, (this.#nowMs() - entry.startedAt) / 1000) : undefined;
				this.#emit(turn, { type: "tool_error", name, args: entry?.args, message: mapped.message, exitCode: mapped.exitCode, mcpServer: mapped.mcpServer ?? entry?.mcpServer, toolCallId: mapped.toolCallId, durationSeconds });
				this.#maybeSteerCancel(turn);
				return;
			}
			case "replay_user":
				return; // load replay: history, never live text
		}
	}

	#onConnectionExit(conn: AcpConnection, info: { code: number | null; signal: string | null; stderrTail: string }): void {
		if (this.#conn !== conn) {
			// A replaced connection can report its death after the replacement
			// spawns: its turn is long gone and the new connection owns the
			// driver state. Clobbering #conn here would orphan the live one.
			this.#log("stale-connection-exited", { tail: info.stderrTail.slice(-200) });
			return;
		}
		const turn = this.#active;
		this.#detachConn(false);
		// Teardown exits (abort kill, shutdown, idle recycle) are deliberate:
		// their stderr tail must never reach the UI. Only a live turn dying
		// mid-flight is user-reportable, and it surfaces as a normal turn
		// error, not as raw console noise.
		const turnActive = Boolean(turn && !turn.closed && !turn.aborted && !turn.sawResult);
		this.#log("connection-exited", {
			expected: !turnActive,
			code: info.code,
			signal: info.signal,
			tail: info.stderrTail.slice(-200),
		});
		if (!turn || turn.closed) return;
		if (turn.aborted || turn.sawResult) {
			this.#settle(turn, {
				conversationId: turn.sessionId,
				status: turn.response.text.length > 0 || turn.sawResult ? "OK" : "UNKNOWN",
				response: turn.response.text,
				finished: true,
				aborted: turn.aborted,
			});
			return;
		}
		// A silent death (no stderr) leaves only the exit code/signal as a
		// clue; surface it so the failure is not a bare "exited unexpectedly".
		const where = info.signal ? ` (signal ${info.signal})` : info.code !== null ? ` (code ${info.code})` : "";
		this.#failTurn(turn, `Antigravity session exited unexpectedly${where}; it restarts on the next turn`);
	}

	/** Issue #87: after a setup failure, drop the connection so the next turn
	 *  spawns a fresh process (a process booted offline can stay poisoned:
	 *  its MCP handshake is skipped for its whole lifetime). Never kills a
	 *  replacement that another path already spawned. */
	#recycleAfterSetupFailure(conn: AcpConnection): void {
		if (this.#conn !== conn) return;
		this.#log("setup-failed-recycle", { pid: conn.pid });
		this.#detachConn(true)?.kill();
	}

	/** Issue #87: on the first prompted turn of a connection, compare the
	 *  bridge's tools/list count against the spawn-time baseline. No hit means
	 *  the engine never loaded our MCP server: log it and recycle once for the
	 *  next turn (capped until a later connection sees a hit, so a policy that
	 *  really disables MCP cannot cause a respawn every turn). */
	#checkMcpHandshake(conn: AcpConnection): void {
		const check = this.#mcpCheck;
		if (!check || check.done || check.conn !== conn || this.#conn !== conn) return;
		check.done = true;
		if ((this.#opts.mcpServers?.().length ?? 0) === 0) return;
		const now = this.#opts.mcpListCount?.() ?? 0;
		if (now > check.baseline) {
			this.#mcpRecycleSpent = false;
			return;
		}
		this.#log("mcp-handshake-missing", { pid: conn.pid, baseline: check.baseline, count: now });
		if (this.#mcpRecycleSpent) return;
		this.#mcpRecycleSpent = true;
		this.#log("setup-failed-recycle", { pid: conn.pid, reason: "mcp-handshake-missing" });
		this.#detachConn(true)?.kill();
	}

	#detachConn(preserveHome: boolean): AcpConnection | undefined {
		const conn = this.#conn;
		if (preserveHome && conn) {
			if (conn.stagedHome) this.#stagedHome = conn.stagedHome;
			conn.keepHomeOnExit();
		}
		this.#conn = undefined;
		this.#connElicitation = undefined;
		this.#connLeanName = undefined;
		this.#connStagedHooksKey = undefined;
		this.#state = "dead";
		return conn;
	}

	#ensureConnection(cwd: string, leanSystemPrompt?: string): Promise<AcpConnection> {
		// Sealed (issue #92) ignores every optional surface: no elicitation
		// capability, no lean agent, no MCP servers, no extra hooks, no
		// permission handler.
		const elicitationOn =
			!this.#opts.sealed && this.#opts.onElicitationRequest !== undefined && (this.#opts.elicitationEnabled?.() ?? true);
		let lean: { name: string; body: string } | undefined;
		let leanResolved = false;
		const resolveLean = (): { name: string; body: string } | undefined => {
			if (!leanResolved) {
				leanResolved = true;
				lean = this.#opts.sealed ? undefined : this.#opts.leanAgent?.(leanSystemPrompt);
			}
			return lean;
		};
		const stagedHooksKey = !this.#opts.sealed && this.#opts.stagedHooksKey ? this.#opts.stagedHooksKey() : undefined;
		if (this.#conn?.alive) {
			const elicitationDrift = !(this.#connElicitation === undefined || this.#connElicitation === elicitationOn);
			const hooksDrift = stagedHooksKey !== undefined && stagedHooksKey !== this.#connStagedHooksKey;
			if (!elicitationDrift && !hooksDrift) {
				const nextLean = resolveLean();
				if (nextLean?.name === this.#connLeanName) return Promise.resolve(this.#conn);
			}
			this.#detachConn(true)?.kill();
		}
		this.#generation += 1;
		this.#state = "starting";
		this.#stats.spawns += 1;
		const spawnLean = resolveLean();
		this.#connLeanName = spawnLean?.name;
		this.#connStagedHooksKey = stagedHooksKey;
		const binArgs = typeof this.#opts.binArgs === "function" ? this.#opts.binArgs() : this.#opts.binArgs;
		const conn: AcpConnection = new AcpConnection({
			bin: typeof this.#opts.bin === "function" ? this.#opts.bin() : this.#opts.bin,
			binArgs: spawnLean ? [...(binArgs ?? []), "--agent", spawnLean.name] : binArgs,
			isolateHome: this.#opts.isolateHome
				? {
					...(this.#opts.geminiHome ? { geminiHome: this.#opts.geminiHome } : {}),
					stableTag: this.#homeTag,
					keepOnExit: true,
					shouldKeepHome: (): boolean => this.#conn !== undefined && this.#conn !== conn,
				}
				: false,
			sealed: this.#opts.sealed,
			leanAgent: spawnLean,
			extraEnv: this.#opts.extraEnv,
			cwd,
			mcpServers: this.#opts.sealed ? undefined : this.#opts.mcpServers,
			extraStagedHooks: this.#opts.sealed ? undefined : this.#opts.extraStagedHooks,
			log: (msg, data) => this.#log(msg, data),
			// Fail-closed permissions: skipPermissions answers allow unless the
			// approval gate is active; then (and for non-skip turns) a standing
			// policy decides (approvals.mode allow widens to auto), everything
			// else goes to the human handler or denies.
			permissions: () =>
				this.#opts.sealed
					? "deny"
					: this.#active?.request.skipPermissions && !this.#opts.gateActive?.()
						? "auto"
						: (this.#opts.permissionPolicy?.() ?? "deny"),
			onPermissionRequest: this.#opts.sealed
				? undefined
				: this.#opts.onPermissionRequest
					? (req) => this.#parkForPermission(req)
					: undefined,
			permissionParkMs: this.#opts.permissionParkMs,
			onElicitationRequest: elicitationOn
				? (req, signal) => this.#parkForElicitation(req, signal)
				: undefined,
			elicitationParkMs: this.#opts.elicitationParkMs,
			sessionOpTimeoutMs: this.#opts.sessionOpTimeoutMs,
			onUpdate: (sessionId, update) => this.#onConnectionUpdate(sessionId, update),
			onExit: (info) => this.#onConnectionExit(conn, info),
		});
		this.#conn = conn;
		this.#connElicitation = elicitationOn;
		this.#mcpCheck = this.#opts.mcpListCount
			? { conn, baseline: this.#opts.mcpListCount(), done: false }
			: undefined;
		this.#log("spawn", { bin: typeof this.#opts.bin === "function" ? this.#opts.bin() : this.#opts.bin });
		return conn.start().then(
			() => {
				if (this.#conn !== conn) {
					conn.kill();
					this.#log("stale-start-superseded", { pid: conn.pid });
					throw new Error("ACP connection superseded during startup");
				}
				if (conn.stagedHome) this.#stagedHome = conn.stagedHome;
				this.#serverVersion = conn.serverVersion();
				const info = conn.agentInfo as { name?: unknown; title?: unknown } | undefined;
				this.#agentInfo = {
					name: typeof info?.name === "string" ? info.name : undefined,
					title: typeof info?.title === "string" ? info.title : undefined,
				};
				this.#state = "ready";
				return conn;
			},
			(err: unknown) => {
				// A server that spawned but failed the handshake (init timeout,
				// auth hang) must not leak: it is detached, so it outlives pi.
				if (this.#conn !== conn) {
					// Replaced by a newer connection or already torn down by close().
					// Never clobber replacement state or delete a shared staged home.
					conn.kill();
					this.#log("stale-start-failed", { message: describe(err) });
					throw err;
				}
				const failedHome = conn.stagedHome ?? this.#stagedHome;
				if (conn.exited) {
					conn.releaseHomeOnExit();
					if (failedHome) {
						removeStagedAgyHome(failedHome);
						if (this.#stagedHome === failedHome) this.#stagedHome = undefined;
					}
				} else {
					// Child is still running/exiting (even if kill() already flipped
					// alive=false). Let its exit handler decide via shouldKeepHome so
					// a queued replacement keeps the home while a solo failure cleans up.
					if (conn.stagedHome) this.#stagedHome = conn.stagedHome;
				}
				this.#detachConn(false);
				conn.kill();
				this.#log("start-failed", { message: describe(err) });
				throw err;
			},
		);
	}

	/** Send native cancellation, then wait for the prompt or tear down. */
	async #abortTurn(turn: ActiveTurn): Promise<void> {
		if (turn.closed) return;
		turn.aborted = true;
		turn.abortedBy = "signal";
		if (turn.steerCancelTimer) {
			clearTimeout(turn.steerCancelTimer);
			turn.steerCancelTimer = undefined;
		}
		const conn = this.#conn;
		// No session yet (killed during setup), no live connection, or a server
		// already known not to implement cancel: teardown directly.
		if (!conn?.alive || turn.sessionId === "" || !turn.promptStarted) {
			this.#teardownAbort(turn);
			return;
		}
		try {
			conn.cancel(turn.sessionId);
			// Cancel accepted: the prompt result (stopReason cancelled) settles
			// the turn through the normal path. Safety net below in case the
			// server never answers.
			const started = this.#nowMs();
			const check = setInterval(() => {
				if (turn.closed) {
					clearInterval(check);
					return;
				}
				if (this.#nowMs() - started > 10_000) {
					clearInterval(check);
					this.#teardownAbort(turn);
				}
			}, 250);
		} catch (err) {
			this.#log("cancel-failed", { message: describe(err) });
			this.#teardownAbort(turn);
		}
	}

	/** Gate D teardown: reject everything pending, kill the process. The turn
	 *  settles through the connection-exit path as aborted. */
	#teardownAbort(turn: ActiveTurn): void {
		this.#stats.kills += 1;
		this.#log("teardown-abort", { sessionId: turn.sessionId });
		turn.aborted = true;
		this.#conn?.abortAll("abort: connection torn down");
		this.#conn?.kill();
	}

	#createTurn(request: DriverTurnRequest): ActiveTurn {
		let resolve!: (o: TurnOutcome) => void;
		const outcome = new Promise<TurnOutcome>((r) => (resolve = r));
		const turn: ActiveTurn = {
			id: randomUUID().slice(0, 8),
			request,
			sessionId: "",
			buffer: [],
			wake: [],
			closed: false,
			resolve,
			outcome,
			response: new TextAccumulator(),
			textTokens: 0,
			thoughtTokens: 0,
			textDeltas: 0,
			thoughtDeltas: 0,
			estimatedInputTokens: estimateTokens(request.contextBlock?.text ? `${request.prompt}\n${request.contextBlock.text}` : request.prompt),
			toolBatches: 0,
			toolBatchOpen: false,
			contextUsed: undefined,
			sawResult: false,
			promptStarted: false,
			aborted: false,
			abortedBy: null,
			steerRequested: false,
			steerCancelling: false,
			steerCancelTimeoutMs: this.#opts.steerCancelTimeoutMs ?? DEFAULT_PREEMPT_CANCEL_TIMEOUT_MS,
			parks: 0,
			overallDeadline: null,
			overallRemainingMs: null,
			toolCalls: new Map(),
			sawToolError: false,
			lastToolError: null,
		};
		return turn;
	}

	// --- timers ----------------------------------------------------------------

	#overallBudgetMs(turn: ActiveTurn): number {
		return (turn.request.timeoutMin ?? 10) * 60_000;
	}

	#idleBudgetMs(turn: ActiveTurn): number {
		return (turn.request.inactivityMin ?? 10) * 60_000;
	}

	#nowMs(): number {
		return Date.now();
	}

	#armOverall(turn: ActiveTurn): void {
		const budget = this.#overallBudgetMs(turn);
		if (turn.overallTimer) clearTimeout(turn.overallTimer);
		// Parked before timers armed (setup-time park): the turn is PAUSED from
		// birth. Keep the pause invariant (deadline === null) and store the full
		// budget; kickIdle() resumes the timer on unpark. A stale non-null
		// deadline here would make the next #pauseOverall recompute the
		// remaining budget against a wall-clock instant that never ran.
		if (turn.parks > 0) {
			turn.overallDeadline = null;
			turn.overallRemainingMs = budget;
			return;
		}
		turn.overallRemainingMs = null;
		this.#startOverallTimer(turn, budget);
	}

	#startOverallTimer(turn: ActiveTurn, ms: number): void {
		// 0 disables the deadline (config turnTimeoutMin: 0). setTimeout(fn, 0)
		// would fire instantly and kill every turn, guard or not.
		if (ms <= 0) return;
		// The deadline lives HERE, not just in the callers: the running branch
		// of #armOverall never assigns it, and #pauseOverall keys off
		// `deadline !== null` to do anything at all. Without this line every
		// post-arm park is a silent no-op and the timer ticks through the park.
		turn.overallDeadline = this.#nowMs() + ms;
		turn.overallTimer = setTimeout(() => {
			if (turn.closed) return;
			turn.abortedBy = "timer";
			// The overall deadline is a hard cap, not a retryable stall: drop any
			// in-flight stall flag so the deadline error is the one that settles.
			turn.stalled = undefined;
			this.#log("timeout", { sessionId: turn.sessionId });
			this.#conn?.abortAll("turn deadline");
			this.#conn?.kill();
			this.#failTurn(turn, `ACP turn exceeded the ${(this.#overallBudgetMs(turn) / 60_000) | 0}m deadline`);
		}, ms);
	}

	/** Pause WITHOUT resetting the deadline (remaining-budget semantics: the
	 *  overall timer is a turn deadline, not an inactivity guard). */
	#pauseOverall(turn: ActiveTurn): void {
		if (turn.overallDeadline === null) return;
		if (turn.overallTimer) clearTimeout(turn.overallTimer);
		turn.overallTimer = undefined;
		turn.overallRemainingMs = Math.max(0, turn.overallDeadline - this.#nowMs());
		// Null the deadline: a nested park (parks > 1) must not recompute the
		// remaining budget against a stale wall-clock instant — parked time does
		// not consume budget.
		turn.overallDeadline = null;
	}

	#resumeOverall(turn: ActiveTurn): void {
		if (turn.overallRemainingMs === null) return;
		const remaining = turn.overallRemainingMs;
		turn.overallRemainingMs = null;
		this.#startOverallTimer(turn, remaining);
	}

	#armIdle(turn: ActiveTurn): void {
		if (turn.idleTimer) clearTimeout(turn.idleTimer);
		if (turn.parks > 0 || turn.stalled !== undefined || turn.steerCancelling || turn.aborted) return; // parked or cancelling
		const baseIdleMs = this.#idleBudgetMs(turn);
		// 0 disables the stall guard (config inactivityTimeoutMin: 0).
		if (baseIdleMs <= 0) return;
		const idleMs = effectiveIdleTimeoutMs(baseIdleMs, turn.idleStretchUntilMs, this.#nowMs());
		turn.idleTimer = setTimeout(() => {
			if (turn.closed || turn.stalled !== undefined) return;
			const message = `ACP stalled: timed out after ${Math.max(1, Math.round(idleMs / 60_000))}m with no output`;
			this.#log("stall", {
				sessionId: turn.sessionId,
				idleMs,
				textDeltas: turn.textDeltas,
				thoughtDeltas: turn.thoughtDeltas,
				toolCalls: turn.toolCalls.size,
				parks: turn.parks,
				model: turn.request.model,
				effort: turn.request.effort,
			});
			const conn = this.#conn;
			if (!conn?.alive || turn.sessionId === "" || !turn.promptStarted) {
				this.#killAndFailStall(turn, message);
				return;
			}
			// Cancel in place first: keeps the ACP process and conversation warm for
			// Pi's retry; a hung upstream may never answer, so a grace kill follows.
			turn.stalled = message;
			try {
				conn.cancel(turn.sessionId);
			} catch (err) {
				this.#log("stall-cancel-failed", { sessionId: turn.sessionId, message: describe(err) });
				this.#killAndFailStall(turn, message);
				return;
			}
			const graceMs = this.#opts.stallCancelGraceMs ?? STALL_CANCEL_GRACE_MS;
			this.#startCancelGrace(turn, graceMs, () => {
				if (turn.aborted) {
					// The person aborted during the grace: tear down as an abort, not a stall.
					this.#teardownAbort(turn);
					return;
				}
				this.#log("stall-cancel-timeout", { sessionId: turn.sessionId, graceMs });
				this.#killAndFailStall(turn, message);
			});
		}, idleMs);
	}

	/** Idle-stall fallback: tear the connection down and fail the turn with the retryable stall message. */
	#killAndFailStall(turn: ActiveTurn, message: string): void {
		this.#conn?.abortAll("idle stall");
		this.#conn?.kill();
		this.#failTurn(turn, message);
	}

	#clearIdle(turn: ActiveTurn): void {
		if (turn.idleTimer) clearTimeout(turn.idleTimer);
		turn.idleTimer = undefined;
	}

	// --- settling ----------------------------------------------------------------

	#settle(turn: ActiveTurn, outcome: TurnOutcome): void {
		if (turn.closed) return;
		// Idle stall (issue #90): a cancelled (or rejected/exited) turn settles as a
		// retryable ERROR with the stall message, never as an aborted turn, unless
		// the person aborted it during the cancel grace or the turn completed OK
		// (end_turn won the race with the cancel; its result must not be discarded).
		if (turn.stalled !== undefined && !turn.aborted && (outcome.aborted || outcome.status !== "OK")) {
			// Only a cancelled stopReason proves the conversation still holds the
			// turn (issue #91): a refusal or max_turn_requests racing the cancel
			// grace reaches this block with aborted false and keeps its own failure.
			const cancelled = outcome.aborted;
			outcome.status = "ERROR";
			outcome.error = turn.stalled;
			outcome.aborted = false;
			if (cancelled && turn.sawResult) outcome.deadline = "stall";
		}
		// Provenance for the sync settle contract, populated once here so the
		// failTurn, connection-exit and abort paths all carry it (??= keeps any
		// explicitly set value).
		outcome.promptAttempted ??= turn.promptStarted;
		outcome.promptTerminal ??= turn.sawResult;
		const flushed = turn.response.flush();
		if (flushed) {
			turn.textDeltas += 1;
			turn.textTokens += estimateTokens(flushed);
			this.#emit(turn, { type: "text", delta: flushed });
		}
		outcome.response = turn.response.text;
		// Issue #18 F4: a native tool failed, the model never spoke, and the
		// server still ended OK (its "stop" is not even an ACP enum value).
		// An empty final report hides the failure from the pi caller.
		if (outcome.status === "OK" && !outcome.aborted && !outcome.steered && !outcome.response.trim() && turn.sawToolError && turn.lastToolError) {
			// rawOutput rides unfiltered in the message; redact, collapse to one
			// line and cap - this text lands in the transcript and later in the
			// model's context digest.
			const detail = redactText(turn.lastToolError.message).replace(/\s+/g, " ").trim().slice(0, 300);
			outcome.response = `[bridge] The turn ended without model output. A native tool failed earlier in this turn: ${turn.lastToolError.name}${detail ? ` (${detail})` : ""}.`;
		}
		// Gate B stopgap: synthesize usage on clean turns while the server sends
		// none. Runs BEFORE close so the usage activity drains through the
		// normal #nextActivity loop (provider maps it onto partial.usage).
		if (outcome.status === "OK" && !outcome.aborted && outcome.usage === undefined) {
			const usage = this.#syntheticUsage(turn);
			if (usage) {
				outcome.usage = usage;
				this.#emit(turn, { type: "usage", usage });
			}
		}
		turn.closed = true;
		if (turn.overallTimer) clearTimeout(turn.overallTimer);
		if (turn.idleTimer) clearTimeout(turn.idleTimer);
		if (turn.steerCancelTimer) {
			clearTimeout(turn.steerCancelTimer);
			turn.steerCancelTimer = undefined;
		}
		turn.cleanupSignal?.();
		turn.cleanupSignal = undefined;
		this.#active = undefined;
		this.#state = this.#conn?.alive ? "ready" : "dead";
		if (outcome.conversationId) this.#lastSessionId = outcome.conversationId;
		for (const wake of turn.wake) wake();
		turn.wake = [];
		if (outcome.aborted && turn.abortedBy === null) turn.abortedBy = "signal";
		turn.resolve(outcome);
		try {
			this.#onTurnEnd?.(outcome);
		} catch {
			/* listener errors must not break settling */
		}
	}

	#failTurn(turn: ActiveTurn, message: string): void {
		this.#settle(turn, {
			conversationId: turn.sessionId,
			status: "ERROR",
			response: turn.response.text,
			error: message,
			finished: true,
			aborted: turn.aborted,
		});
	}

	#sessionRetryOnTimeout(): boolean {
		const opt = this.#opts.sessionRetryOnTimeout;
		return (typeof opt === "function" ? opt() : opt) === true;
	}

	async #newSessionWithOptionalRetry(conn: AcpConnection, turn: ActiveTurn): Promise<{ sessionId: string }> {
		try {
			return await conn.newSession(turn.request.cwd);
		} catch (err) {
			if (
				err instanceof JsonRpcTimeoutError &&
				!turn.aborted &&
				conn.alive &&
				this.#sessionRetryOnTimeout()
			) {
				this.#log("session-new-retry", { timeoutMs: err.timeoutMs });
				return await conn.newSession(turn.request.cwd);
			}
			throw err;
		}
	}

	/** Usage synthesis mode, resolved per turn (follows live config). */
	#usageMode(): UsageEstimate {
		const opt = this.#opts.usageEstimate;
		return (typeof opt === "function" ? opt() : opt) ?? "estimate";
	}

	/** Update Pi's partial usage before the next visible text/thought delta.
	 *  This is not provider-reported billing or an exact context-window count. */
	#emitLiveEstimate(turn: ActiveTurn): void {
		const usage = this.#syntheticUsage(turn);
		if (usage) this.#emit(turn, { type: "usage", usage });
	}

	#syntheticUsage(turn: ActiveTurn): AgyUsage | undefined {
		const mode = this.#usageMode();
		if (mode === "off") return undefined;
		// Superseded only by EXACT PromptResponse.usage. Diagnostic usage-shaped
		// frames (context windows, occupancy) must not silence the estimates:
		// the connection outlives turns and no exact data ever replaces them
		// on servers without PromptResponse.usage.
		if (this.#conn?.exactUsageSeen) return undefined;
		const usage = synthesizeUsage({
			mode,
			prompt: turn.request.prompt,
			contextText: turn.request.contextBlock?.text,
			inputTokens: turn.estimatedInputTokens,
			textTokens: turn.textTokens,
			thoughtTokens: turn.thoughtTokens,
			textDeltas: turn.textDeltas,
			thoughtDeltas: turn.thoughtDeltas,
		});
		// Observed occupancy outranks the synthetic gauge guess; the estimate's
		// in/out still feed the status line on servers without PromptResponse.usage.
		if (usage && turn.contextUsed !== undefined) return { ...usage, total_tokens: turn.contextUsed };
		return usage;
	}

	/** Keep PromptResponse.usage billing fields, replace only the context
	 *  total. Occupancy frames win; otherwise derive (issue #12, derivation
	 *  in AGENTS.md). */
	#contextCorrectedUsage(turn: ActiveTurn, usage: AgyUsage): AgyUsage {
		return { ...usage, total_tokens: turn.contextUsed ?? this.#derivedContextTokens(turn, usage) };
	}

	/** PromptResponse.usage sums input+cacheRead+output over EVERY inference
	 *  of the prompt, but pi reads Usage.totalTokens as the live context
	 *  length. Each inference's cacheRead is at least the warm prefix C0, so
	 *  the batch average lower-bounds C0 and added content reaches the total
	 *  through the Σinput term; exact at one batch (the raw aggregate). Full
	 *  derivation in AGENTS.md. */
	#derivedContextTokens(turn: ActiveTurn, usage: AgyUsage): number {
		const input = usage.input_tokens ?? 0;
		const output = usage.output_tokens ?? 0;
		const cacheRead = usage.cache_read_tokens ?? 0;
		return input + output + Math.ceil(cacheRead / (turn.toolBatches + 1));
	}

	#log(msg: string, data?: unknown): void {
		const line = `${new Date().toISOString().slice(11, 19)} ${msg}${data !== undefined ? ` ${JSON.stringify(data)}` : ""}`;
		this.#lifecycle.push(line);
		if (this.#lifecycle.length > LIFECYCLE_LIMIT) this.#lifecycle.shift();
		this.#opts.log?.(msg, data);
	}

	// --- TurnDriver surface ----------------------------------------------------

	/** Run a non-turn connection operation in the same FIFO slot as turns so
	 *  list/replay cannot overlap live session/update traffic. */
	#runSerialized<T>(op: () => Promise<T>): Promise<T> {
		let release!: () => void;
		const prev = this.#queueTail;
		this.#queueTail = new Promise<void>((r) => (release = r));
		return prev.then(
			() => op().finally(release),
			() => op().finally(release),
		);
	}

	/** List saved ACP sessions (session/list). Never reads local SQLite. */
	async listSessions(cwd: string): Promise<AcpSessionSummary[]> {
		return await this.#runSerialized(async () => {
			if (this.#active) throw new Error("wait for the current Antigravity turn to finish");
			const conn = await this.#ensureConnection(cwd);
			return await conn.listSessions(cwd);
		});
	}

	/** Boot the ACP connection ahead of turn 1; skips if closed or already alive (issue #99). */
	async prewarm(cwd: string): Promise<void> {
		const epoch = this.#closeCount;
		await this.#runSerialized(async () => {
			if (this.#closeCount !== epoch || this.#active || this.#conn?.alive) return;
			const conn = await this.#ensureConnection(cwd);
			await conn.listSessions(cwd);
		});
	}

	/** Replay a saved session through ACP session/load and fork it for import.
	 *  Returns the fork id so the next turn never appends to the original. */
	async replaySession(sessionId: string, cwd: string, onUpdate: (update: unknown) => void): Promise<string> {
		return await this.#runSerialized(async () => {
			if (this.#active) throw new Error("wait for the current Antigravity turn to finish");
			const conn = await this.#ensureConnection(cwd);
			try {
				await conn.replaySession(sessionId, cwd, onUpdate);
				const forked = await conn.forkSession(sessionId);
				if (!forked) throw new Error("ACP session/fork failed for the selected session; import cancelled");
				return forked;
			} finally {
				conn.dropSession(sessionId);
			}
		});
	}

	/** Fork a held session on the live connection without spawning one. */
	async fork(sessionId: string, timeoutMs = 5_000): Promise<string | undefined> {
		if (this.#active || !this.#conn?.alive || !this.#conn.holds(sessionId)) return undefined;
		return await this.#conn.forkSession(sessionId, timeoutMs);
	}

	/** Remove this driver's staged home once no live turn needs it (quit). */
	releaseHome(): void {
		if (this.#conn) {
			this.#conn.releaseHomeOnExit();
			if (!this.#conn.stagedHome && this.#stagedHome) {
				removeStagedAgyHome(this.#stagedHome);
			}
		} else if (this.#stagedHome) {
			removeStagedAgyHome(this.#stagedHome);
		}
		this.#stagedHome = undefined;
	}

	/** Preempt the active turn in-place via ACP `session/cancel` so the live
	 *  server process and its in-memory session/cache stay warm. Falls back to
	 *  `close("recycle", cause)` if no prompt is live yet, cancel throws, or
	 *  the server fails to settle within `cancelTimeoutMs`. */
	async preempt(cause: string, opts: { cancelTimeoutMs?: number } = {}): Promise<void> {
		const turn = this.#active;
		if (!turn || turn.closed) return;
		const conn = this.#conn;
		if (!conn?.alive || turn.sessionId === "" || !turn.promptStarted) {
			await this.close("recycle", cause);
			return;
		}
		const cancelTimeoutMs = opts.cancelTimeoutMs ?? DEFAULT_PREEMPT_CANCEL_TIMEOUT_MS;
		this.#log(`preempt:${cause}`, { sessionId: turn.sessionId, cancelTimeoutMs });
		turn.aborted = true;
		turn.abortedBy = "signal";
		try {
			conn.cancel(turn.sessionId);
		} catch (err) {
			this.#log("preempt-cancel-failed", { cause, message: describe(err) });
			await this.close("recycle", cause);
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const outcome = await Promise.race([
			turn.outcome,
			new Promise<"timeout">((resolve) => {
				timer = setTimeout(() => resolve("timeout"), cancelTimeoutMs);
			}),
		]);
		if (timer) clearTimeout(timer);
		// Re-read a concurrently closed turn before deciding to recycle.
		const result = outcome === "timeout" && turn.closed ? await turn.outcome : outcome;
		if (result === "timeout" || result.status !== "OK" || !result.promptTerminal) {
			this.#log(result === "timeout" ? "preempt-cancel-timeout" : "preempt-cancel-error", {
				cause,
				sessionId: turn.sessionId,
				cancelTimeoutMs,
			});
			await this.close("recycle", cause);
		}
	}

	async close(reason: "recycle" | "shutdown", cause?: string): Promise<void> {
		this.#closeCount += 1;
		this.#log(`close:${reason}${cause ? `:${cause}` : ""}`);
		const turn = this.#active;
		if (turn && !turn.closed) {
			// A close during the stall grace keeps its own recycle/shutdown error.
			turn.stalled = undefined;
			this.#settle(turn, {
				conversationId: turn.sessionId,
				status: "ERROR",
				response: turn.response.text,
				error: `ACP driver ${reason === "recycle" ? "recycled" : "shut down"} mid-turn${cause ? ` (${cause})` : ""}`,
				finished: true,
				aborted: false,
			});
		}
		this.#conn?.abortAll(`driver ${reason}`);
		if (reason === "shutdown") this.releaseHome();
		// Preserve the deterministic staged home on recycle even if the recycled
		// connection dies before initialize finished (when #keepStagedHome would
		// still be false); shutdown relies on shouldKeepHome if a queued turn spawns.
		this.#detachConn(reason !== "shutdown")?.kill();
	}

	snapshot(): DriverSnapshot {
		return {
			state: this.#state,
			pid: this.#conn?.pid,
			conversationId: this.#active?.sessionId ?? this.#lastSessionId,
			stats: {
				spawns: this.#stats.spawns,
				turns: this.#stats.turns,
				reused: 0,
				recycles: this.#stats.kills,
				lastRecycleReason: undefined,
				recycleReasons: {},
			},
			lifecycle: [...this.#lifecycle],
			engine: "acp",
			acp: {
				sessionId: this.#active?.sessionId ?? this.#lastSessionId,
				prompts: this.#stats.turns,
				sessionsCreated: this.#stats.sessionsCreated,
				sessionsLoaded: this.#stats.sessionsLoaded,
				kills: this.#stats.kills,
				serverVersion: this.#serverVersion,
				// Connections beyond the first are server restarts (Gate D kills,
				// stale-exit replacements) = reconnects.
				reconnects: Math.max(0, this.#stats.spawns - 1),
				agentName: this.#agentInfo?.name,
				agentTitle: this.#agentInfo?.title,
				usageSeen: this.#conn?.usageSeen ?? false,
			},
		};
	}
}

function describe(err: unknown): string {
	if (err instanceof Error) return err.message;
	return String(err);
}

// re-exported for the extension's doctor (server version display)
export type { AcpMcpServer } from "./connection.ts";
