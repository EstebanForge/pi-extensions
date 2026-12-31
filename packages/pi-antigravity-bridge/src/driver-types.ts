// Engine-agnostic turn-driver contract.
//
// Both turn engines (stream-json driver in `driver.ts`, ACP driver in
// `acp/driver.ts`) implement `TurnDriver`, and everything above them — the
// provider's stream loop, the G9 round-trip store, the extension wiring —
// depends on this interface only. Types live here so the stream module can be
// deleted (phase 4) without breaking imports.
//
// The ACP driver implements the same surface with protocol-native mechanics:
// no process recycle on profile drift, notification cancel with teardown
// fallback, and `session/load` resume. See docs/ACP-ADOPTION-PLAN.md section 9.

export type DriverState = "idle" | "starting" | "ready" | "running" | "dead";

export interface DriverProfile {
	cwd: string;
	model: string;
	effort?: string;
	mode: string;
	skipPermissions: boolean;
	/** Custom agy agent (stream-json `--agent`). ACP has no agent slot in the
	 *  per-turn agent selection and ignores it; the /agy agent command refuses to set
	 *  one while the ACP engine is active. */
	agent?: string;
}

export interface DriverTurnRequest extends DriverProfile {
	/** Existing conversation/session to resume. Stream-json: agy conversation id via
	 *  `--conversation`. ACP: sessionId via `session/load` (falls back to
	 *  `session/new` when the server no longer knows it). */
	conversationId?: string | null;
	/** ACP lean native-prompt fold (config.acp.leanSystemPrompt): scrubbed pi
	 *  system prompt folded into the staged lean agent body for a fresh
	 *  conversation. Ignored for bound conversations and on stream-json. */
	leanSystemPrompt?: string;
	prompt: string;
	/** Image blocks riding with the prompt. ACP forwards them as typed
	 *  content blocks (probe 2026-09-03: 64x64 two-tone PNG answered
	 *  correctly); on stream-json the provider stages them to files, so the
	 *  driver itself ignores this field. */
	images?: Array<{ data: string; mimeType: string }>;
	/** ACP only: pi-side context delivered as a native `embeddedContext`
	 *  resource block instead of inline prompt text (G1 on ACP). Stream-json
	 *  embeds the digest in the prompt string and ignores this. */
	contextBlock?: { uri: string; text: string };
	/** Fresh-session variant for the ACP load-failure path (issue #25): when
	 *  session/load fails and the driver falls back to a new session, it
	 *  swaps prompt/contextBlock for this, so the fresh conversation still
	 *  receives the system prompt and the full bound:false digest instead of
	 *  answering blind. The provider prebuilds it for bound turns; the
	 *  stream-json driver ignores it (the CLI drops stale ids silently and
	 *  the swap point is undetectable). */
	fallback?: {
		prompt: string;
		contextBlock?: { uri: string; text: string };
		/** Complete image set for the fresh conversation; undefined keeps the
		 *  request images, an empty array drops them. */
		images?: Array<{ data: string; mimeType: string }>;
	};
	/** History-sync lifecycle hooks (ACP only; optional). onSessionBound
	 *  fires after the session is established (new, loaded, reused, or the
	 *  load-failure fresh creation) and before config apply, so the provider
	 *  can persist the binding first. onBeforePrompt fires just before the
	 *  prompt RPC (write-ahead dispatch signal). Both fail the turn when they
	 *  throw: a silent hook failure would checkpoint state the transport
	 *  never confirmed. */
	onSessionBound?: (info: { sessionId: string; reused: boolean; fresh: boolean }) => void | Promise<void>;
	onBeforePrompt?: (info: { sessionId: string }) => void | Promise<void>;
	/** Fired when session/load fails, BEFORE the fresh-session creation, so
	 *  the provider can invalidate and re-prepare without an orphaned
	 *  session. Returning a rebuild input swaps it in as the fresh
	 *  conversation's prompt/contextBlock/images (replacing the fix-3
	 *  fallback swap, which digest mode uses instead); images must carry the
	 *  full rebuild set, since a fresh conversation holds no history. */
	onSessionLoadFailed?: (info: {
		sessionId: string;
		error: unknown;
	}) => { prompt: string; contextBlock?: { uri: string; text: string }; images?: Array<{ data: string; mimeType: string }> } | void;
	signal?: AbortSignal;
	/** Overall turn cap in minutes (default 10). Fractional values are valid
	 *  (tests use sub-minute caps). 0 disables the cap. */
	timeoutMin?: number;
	/** Stdout-inactivity cap in minutes (default 10). 0 disables the cap. */
	inactivityMin?: number;
}

export type AgyUsage = {
	input_tokens?: number;
	output_tokens?: number;
	thinking_tokens?: number;
	cache_read_tokens?: number;
	total_tokens?: number;
};

export type DriverActivity =
	| { type: "text"; delta: string }
	/** Stream-json emits a token count only; ACP carries the actual thought text in
	 *  `delta`. The provider renders whichever is present. */
	| { type: "thought"; tokens?: number; delta?: string }
	| { type: "tool_start"; stepId?: number; name: string; args: Record<string, unknown>; mcpServer?: string; /** ACP only: the protocol toolCallId (stream-json carries numeric stepId instead). */ toolCallId?: string }
	| {
			type: "tool_done";
			stepId?: number;
			name: string;
			args: Record<string, unknown>;
			mcpServer?: string;
			/** ACP only: the protocol toolCallId; pairs done/error with their start. */
			toolCallId?: string;
			output?: string;
			exitCode?: number;
			durationSeconds?: number;
			/** ACP only: the server's native edit diff from `tool_call`
			 *  content[] ({type:"diff", path, oldText?, newText}). Stream-json never
			 *  sets it; the provider renders it without any git subprocess. */
			diff?: { path: string; oldText?: string; newText: string };
	  }
	| { type: "tool_error"; stepId?: number; name: string; args?: Record<string, unknown>; message: string; exitCode?: number; mcpServer?: string; toolCallId?: string; durationSeconds?: number }
	| { type: "usage"; usage: AgyUsage }
	/** Synthetic: injected by the provider when the MCP bridge receives a call
	 *  (G9). Parks the turn: output is expected to stall while pi executes the
	 *  tool, so the driver suspends its idle/overall timers. */
	| { type: "bridge_call"; callId: string; name: string; args: Record<string, unknown> };

export interface TurnOutcome {
	conversationId?: string;
	status: "OK" | "ERROR" | "UNKNOWN";
	response: string;
	error?: string;
	usage?: AgyUsage;
	finished: boolean;
	aborted: boolean;
	/** True when the turn was cancelled cleanly at a safe tool boundary for
	 *  mid-turn user steering so Pi drains the queued steer on the next turn. */
	steered?: boolean;
	/** The model demonstrably produced output this turn: an agent_response
	 *  or tool step was observed, or the settled response/usage is non-empty.
	 *  Stream-json sets it on every outcome; ACP leaves it undefined.
	 *  false + status OK is agy's silent over-cap drop signature (issue #2:
	 *  prompts past ~25KB are discarded with SUCCESS, no error). */
	modelOutputSeen?: boolean;
	/** Stream-json only: a result frame arrived for this turn. Undefined on
	 *  ACP. A deadline kill or process exit before the result frame means the
	 *  turn never committed. */
	sawResult?: boolean;
	/** The turn ended via the overall/inactivity deadline guard (not a user
	 *  abort, not a process crash). Stream-json: with sawResult false on a
	 *  resumed conversation this marks the conversation as poisoned. ACP sets
	 *  "stall" only on a clean idle-stall cancel whose cancelled result arrived
	 *  (issue #91); poisonedResume/silentDrop stay stream-json-only (they need
	 *  sawResult/modelOutputSeen false, undefined on ACP). */
	deadline?: "timeout" | "stall";
	/** ACP provenance, populated in #settle from the turn flags (??=) so
	 *  every path - failTurn, connection exit, abort - carries them. The
	 *  weaker meaning is documented: attempted = the driver invoked the
	 *  prompt call, not that the transport wrote it. Stream-json leaves
	 *  both undefined (nothing consumes them there). */
	promptAttempted?: boolean;
	promptTerminal?: boolean;
}

export interface TurnHandle {
	id: string;
	/** Resolves when the turn settles (result event, exit, abort, recycle). */
	outcome: Promise<TurnOutcome>;
	/** Pull the next activity. Resolves null once the activity stream closes. */
	next(): Promise<DriverActivity | null>;
	/** Inject a synthetic activity (bridge inbox). No-op after settle. */
	pushExternal(activity: DriverActivity): void;
}

export interface DriverSnapshot {
	state: DriverState;
	pid?: number;
	conversationId?: string;
	stats: {
		spawns: number;
		turns: number;
		reused: number;
		recycles: number;
		lastRecycleReason?: string;
		recycleReasons: Record<string, number>;
	};
	lifecycle: string[];
	/** Present on ACP snapshots; absent on stream-json. */
	engine?: "acp";
	acp?: {
		sessionId?: string;
		prompts: number;
		sessionsCreated: number;
		sessionsLoaded: number;
		kills: number;
		serverVersion?: string;
		/** Connections beyond the first this driver process made = server
		 *  restarts (Gate D kills + stale-exit replacements). */
		reconnects: number;
		/** From the initialize handshake agentInfo block. */
		agentName?: string;
		agentTitle?: string;
		/** Gate B watch: true once this server process sent usage/token fields
		 *  in any session/update frame. /agy doctor surfaces it when true and
		 *  stays silent otherwise. */
		usageSeen: boolean;
	};
}

/** The engine contract. Everything above the driver depends on this interface
 *  only; `StreamDriver` and `AcpDriver` both implement it. */
export interface TurnDriver {
	readonly state: DriverState;
	readonly activeHandle: TurnHandle | null;
	run(request: DriverTurnRequest): Promise<TurnHandle>;
	/** Re-attach to the active turn (pi toolUse continuation). */
	reentry(): TurnHandle | null;
	/** Resume turn timers after a parked G9 round-trip settles. */
	kickIdle(): void;
	set onTurnEnd(fn: ((outcome: TurnOutcome) => void) | undefined);
	snapshot(): DriverSnapshot;
	/** Optional in-place preemption of the active turn without recycling the
	 *  underlying server process (ACP `session/cancel` with teardown fallback).
	 *  Drivers without protocol cancellation omit this; callers fall back to
	 *  `close("recycle", cause)`. */
	preempt?(cause: string, opts?: { cancelTimeoutMs?: number }): Promise<void>;
	/** Arm a mid-turn steer cancel on the active turn. Cancels via
	 *  `session/cancel` at the next `tool_done`/`tool_error` boundary once
	 *  all pending tools finish, `parks === 0`, and `hasPending()` is true. */
	steerInterrupt?(opts?: { expectedTurnId?: string; cancelTimeoutMs?: number; hasPending?: () => boolean }): boolean;
	close(reason: "recycle" | "shutdown", cause?: string): Promise<void>;
}

// 30s grace covers agy's post-notification turn close; 30m cap prevents a
// huge timeout from disabling the stall guard indefinitely.
const NOTIFICATION_GRACE_MS = 30_000;
const MAX_NOTIFICATION_STRETCH_MS = 30 * 60_000;

/** Stretch deadline (epoch ms) when a native `run_command` schedules a
 *  `NotificationTimeoutSeconds` background wakeup, or undefined when the
 *  tool args carry no positive notification window. */
export function notificationStretchUntilMs(
	args: Record<string, unknown>,
	nowMs: number,
): number | undefined {
	const raw = args.NotificationTimeoutSeconds;
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
	const stretchMs = Math.min(raw * 1000 + NOTIFICATION_GRACE_MS, MAX_NOTIFICATION_STRETCH_MS);
	return nowMs + stretchMs;
}

/** Effective idle timeout (ms), honoring any active notification stretch
 *  deadline until it elapses, then decaying back to baseIdleMs. */
export function effectiveIdleTimeoutMs(
	baseIdleMs: number,
	stretchUntilMs: number | undefined,
	nowMs: number,
): number {
	if (baseIdleMs <= 0) return 0;
	if (stretchUntilMs === undefined) return baseIdleMs;
	return Math.max(baseIdleMs, stretchUntilMs - nowMs);
}
