// ACP connection: owns the agy acp process, the JSON-RPC session over its
// stdio, and the protocol methods the driver needs.
//
// Verified live against agy 1.5.3:
//   - initialize: {protocolVersion:1, clientCapabilities{fs:false,terminal:false}}
//   - model and thought_level are separate session config options
//   - session/cancel is a notification; the prompt settles with stopReason cancelled
//   - session/request_permission: skipPermissions turns answer the first
//     allow option synchronously; otherwise a wired human handler PARKS the
//     request (the JSON-RPC reply waits for the decision), and everything
//     else fail-closes to the first reject option
//   - session/load replays history as notifications BEFORE its response; the
//     driver suppresses updates while the load is in flight
//   - mcpServers entries: {name, type:"http", url, headers:[]} — headers is a
//     LIST; a dead URL is accepted at session time (lazy connect)

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { frameCarriesUsage } from "./events.ts";
import { buildPromptBlocks } from "./frame-pack.ts";
import type { AgyUsage } from "../driver-types.ts";
import { redactText } from "../redact.ts";
import { JsonRpcResponseError, JsonRpcSession, JsonRpcTimeoutError } from "./jsonrpc.ts";
import { mergeGateGroupIntoAcpHome } from "../approval-hook.ts";
import { stageLeanAgentInHome } from "../lean-agent.ts";
import { removeStagedAgyHome, stageAgyHome } from "./home.ts";
import { stageSealedHome } from "./sealed.ts";
import { withLoopbackNoProxy } from "../proxy-env.ts";
import { normalizeElicitationResponse, parseElicitationRequest, type AcpElicitationHandler, type AcpElicitationResponse } from "./elicitation.ts";

const PACKAGE_VERSION = (() => {
	try {
		const parsed = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown };
		return typeof parsed.version === "string" ? parsed.version : "0.0.0";
	} catch {
		return "0.0.0";
	}
})();

export interface AcpMcpServer {
	name: string;
	type: "http" | "sse";
	url: string;
	headers: Array<{ name: string; value: string }>;
}

export interface AcpSessionInfo {
	sessionId: string;
}

export interface AcpSessionSummary {
	sessionId: string;
	cwd?: string;
	title?: string;
	updatedAt?: string;
}

/** Auth failed (-32000 family). Message carries the remediation the server
 *  provided plus the /agy auth-manual pointer. */
export class AcpAuthError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AcpAuthError";
	}
}

export interface AcpConnectionOptions {
	/** Process working directory for the spawned server. */
	cwd: string;
	/** Resolved server binary (or node executable when binArgs carries the
	 *  fake-server script for tests). */
	bin: string;
	binArgs?: string[];
	/** Native agy only: filter per-pid bridges out of inherited global MCP. */
	isolateHome?: boolean | { geminiHome?: string; parentDir?: string; stableTag?: string; keepOnExit?: boolean; shouldKeepHome?: () => boolean };
	/** Sealed isolated completion (issue #92): sealed home (no global MCP,
	 *  no global hooks/agents/instructions), no gate hooks, no extra hooks,
	 *  a no-tools agent file and a deny-all PreToolUse hook. Requires
	 *  isolateHome. */
	sealed?: boolean;
	/** Lean agent mode: stage this agent file into the isolated home and run
	 *  agy with `--agent <name>`. Undefined = off (the default agent). The
	 *  file must exist before spawn (an unknown --agent makes session/new
	 *  hang), so it is staged here, never lazily. */
	leanAgent?: { name: string; body: string };
	extraEnv?: Record<string, string>;
	log: (msg: string, data?: unknown) => void;
	/** Verified `session/update` payloads (post-suppression). */
	onUpdate: (sessionId: string | null, update: unknown) => void;	/** Process exit. Fires exactly once. */
	onExit: (info: { code: number | null; signal: string | null; stderrTail: string }) => void;
	/** mcpServers entries for session/new AND session/load (run 6: load takes
	 *  the same param). Evaluated lazily per call. */
	mcpServers?: () => AcpMcpServer[];
	/** Extra hook groups to merge into the staged home at spawn (issue #86:
	 *  the codemode routing policy). A throw is logged and ignored: it is a
	 *  routing preference, never a fail-closed gate. */
	extraStagedHooks?: (stagedHome: string) => void;
	/** Permission policy for session/request_permission, evaluated per request:
	 *  "auto" selects the first allow option; "deny" consults the human
	 *  handler (parking) or fail-closes to the first reject option. Absent =
	 *  deny (fail closed). */
	permissions?: () => "auto" | "deny";
	/** Human gate for "deny"-policy turns. The request is PARKED: the JSON-RPC
	 *  reply waits until the handler settles. The returned optionId is
	 *  validated against the server's options; undefined/null deny. Absent =
	 *  synchronous deny (fail closed). */
	onPermissionRequest?: AcpPermissionHandler;
	/** Park budget for one permission dialog. Tests shrink it. */
	permissionParkMs?: number;
	/** Opt-in ACP form elicitation handler. Undefined = capability not advertised. */
	onElicitationRequest?: AcpElicitationHandler;
	/** Park budget for one elicitation form. Tests shrink it. */
	elicitationParkMs?: number;
	/** Timeout in ms for session/new, session/load, set_config_option, and
	 *  session/close. Defaults to SESSION_OP_TIMEOUT_MS (20000). */
	sessionOpTimeoutMs?: number | (() => number);
}

const INIT_TIMEOUT_MS = 30_000;
const SESSION_OP_TIMEOUT_MS = 20_000;

/** Human-decision budget for one parked permission request. Mirrors the
 *  approval-gate park budget (APPROVAL_PARK_TIMEOUT_MS): the dialog must
 *  deny by itself, never hold the agy prompt open forever. */
const PERMISSION_PARK_MS = 480_000;
const ELICITATION_PARK_MS = 480_000;
const MAX_SESSION_LIST_PAGES = 10;

/** One session/request_permission option block (the subset we consume). */
export interface AcpPermissionOption {
	optionId?: string;
	kind?: string;
	name?: string;
}

/** Payload handed to the permission handler when the server asks for a human
 *  decision. Options are server-defined data; the handler returns the chosen
 *  optionId, or undefined/null to deny. */
export interface AcpPermissionRequest {
	sessionId?: string;
	options: AcpPermissionOption[];
	toolCall?: {
		toolCallId?: string;
		kind?: string;
		title?: string;
		rawInput?: unknown;
		locations?: unknown;
	};
}

export type AcpPermissionHandler = (req: AcpPermissionRequest) => Promise<string | null | undefined>;

/** Tool identity of a permission request for the log: kind, redacted title,
 *  toolCallId and field names only (no raw input, so no file contents). */
function permissionToolIdentity(params: AcpPermissionRequest | undefined): Record<string, string | string[]> {
	const tc = params?.toolCall;
	const out: Record<string, string | string[]> = {};
	if (tc && typeof tc === "object") out.fields = Object.keys(tc);
	if (typeof tc?.kind === "string") out.kind = tc.kind;
	if (typeof tc?.title === "string") out.title = redactText(tc.title).slice(0, 200);
	if (typeof tc?.toolCallId === "string") out.toolCallId = tc.toolCallId;
	return out;
}


function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, item]) => item !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`);
		return `{${entries.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

/** Memory identity for an allow_always/reject_always answer: kind, title, and
 *  a digest of the request input/locations so identical titles over different
 *  arguments cannot inherit a prior answer. */
export function permissionMemoryKey(toolCall: AcpPermissionRequest["toolCall"]): string | undefined {
	if (!toolCall || typeof toolCall.title !== "string" || toolCall.title.length === 0) return undefined;
	const detail = createHash("sha256")
		.update(stableJson({ rawInput: toolCall.rawInput, locations: toolCall.locations }))
		.digest("hex")
		.slice(0, 16);
	return `${toolCall.kind ?? ""}|${toolCall.title}|${detail}`;
}

export class AcpConnection {
	#opts: AcpConnectionOptions;
	#child: ChildProcess | undefined;
	#rpc: JsonRpcSession | undefined;
	#stderrTail = "";
	#stagedHome: string | undefined;
	#keepStagedHome = false;
	#shouldKeepHome: (() => boolean) | undefined;
	#usageSeen = false;
	/** Set ONLY by a parsed PromptResponse.usage; this gates estimate
	 *  suppression. #usageSeen stays diagnostic: any usage-shaped frame trips
	 *  it, and the connection outlives turns. */
	#exactUsageSeen = false;
	#exited = false;
	#killed = false;
	#suppressUpdates = false;
	#updateSessionId: string | null = null;
	/** Replay collector used only during session/load import. */
	#replayUpdates: ((update: unknown) => void) | undefined;
	/** Sessions this server process created or loaded and may reuse without session/load (issue #21). */
	#heldSessions = new Set<string>();
	/** Server-reported config values per session for cacheable options (model, thought_level). */
	#configValues = new Map<string, Map<string, string>>();
	agentInfo: Record<string, unknown> | undefined;
	/** Last known mode/model config echo from set_config_option results. */
	lastConfigOptions: unknown = undefined;
	/** Parked permission dialogs: each entry settles its own request as
	 *  cancelled. Cancellation and connection death drain the set. */
	#permissionPending = new Set<() => void>();
	/** Active elicitation forms: each entry aborts its handler and answers cancel. */
	#elicitationPending = new Set<() => void>();
	/** allow_always / reject_always answers, keyed by toolCall kind|title|input
	 *  digest for the life of this connection: identical requests skip the dialog. */
	#permissionMemory = new Map<string, string>();

	constructor(opts: AcpConnectionOptions) {
		this.#opts = opts;
	}

	get alive(): boolean {
		return this.#child !== undefined && !this.#exited && !this.#killed;
	}

	get exited(): boolean {
		return this.#exited;
	}

	get pid(): number | undefined {
		return this.#child?.pid;
	}

	get stderrTail(): string {
		// Redacted at the boundary: the raw tail stays internal, every consumer
		// (doctor display, driver exit logs, failure messages) sees redacted text.
		return redactText(this.#stderrTail);
	}

	/** Gate B watch: latched true once any session/update frame carried
	 *  usage/token fields. /agy doctor surfaces it the day upstream starts
	 *  sending token counts; silent until then. */
	get usageSeen(): boolean {
		return this.#usageSeen;
	}

	/** True once the server sent real per-turn usage (PromptResponse.usage). */
	get exactUsageSeen(): boolean {
		return this.#exactUsageSeen;
	}

	/** While true, session/update notifications are dropped: they are the
	 *  full-text history replay that precedes a session/load response, never
	 *  live generation (run 6). */
	set updateSuppression(flag: boolean) {
		this.#suppressUpdates = flag;
	}

	/** Spawn the server and perform the initialize handshake. Idempotent per
	 *  instance: call once. */
	async start(): Promise<void> {
		if (this.#child) return;
		const args = [...(this.#opts.binArgs ?? [])];
		// The lean agent file can only be staged into a home we own. Without
		// isolation --agent would name a file that does not exist, and agy
		// hangs session/new forever on an unknown agent (fail closed instead).
		if (this.#opts.leanAgent && !this.#opts.isolateHome) {
			throw new Error("lean agent mode requires an isolated home (isolateHome)");
		}
		if (this.#opts.sealed && this.#opts.leanAgent) {
			throw new Error("sealed mode cannot stage a lean agent");
		}
		let keepOnExit = false;
		if (this.#opts.isolateHome) {
			const isoOpts = typeof this.#opts.isolateHome === "object" ? this.#opts.isolateHome : {};
			keepOnExit = isoOpts.keepOnExit === true;
			this.#shouldKeepHome = isoOpts.shouldKeepHome;
			const sealed = this.#opts.sealed === true;
			this.#stagedHome = stageAgyHome({ ...isoOpts, sealed });
			if (sealed) {
				try {
					stageSealedHome(this.#stagedHome);
				} catch (err) {
					this.#releaseHome();
					throw err;
				}
			} else {
				// Deliver this session's approval gate group into the staged home:
				// the ACP server honors hooks from config/hooks.json there (issue
				// #18). No-op when the gate is off. A merge failure must not leak
				// the staged home: release it and rethrow so the turn fails closed
				// the same way a spawn failure does.
				try {
					mergeGateGroupIntoAcpHome(this.#stagedHome);
				} catch (err) {
					this.#releaseHome();
					throw err;
				}
				if (this.#opts.extraStagedHooks) {
					try {
						this.#opts.extraStagedHooks(this.#stagedHome);
					} catch (err) {
						this.#opts.log("extra-staged-hooks-failed", { error: err instanceof Error ? err.message : String(err) });
					}
				}
			}
			if (this.#opts.leanAgent) {
				try {
					stageLeanAgentInHome({
						stagedHome: this.#stagedHome,
						name: this.#opts.leanAgent.name,
						body: this.#opts.leanAgent.body,
						geminiHome: typeof this.#opts.isolateHome === "object" ? this.#opts.isolateHome.geminiHome : undefined,
					});
				} catch (err) {
					this.#releaseHome();
					throw err;
				}
			}
			args.push("--gemini-dir", this.#stagedHome);
		} else if (this.#opts.sealed) {
			throw new Error("sealed mode requires an isolated home (isolateHome)");
		}
		let child: ChildProcess;
		try {
			child = spawn(this.#opts.bin, args, {
				cwd: this.#opts.cwd,
				stdio: ["pipe", "pipe", "pipe"],
				detached: process.platform !== "win32",
				windowsHide: true,
				env: withLoopbackNoProxy({ ...process.env, ...this.#opts.extraEnv }),
			});
		} catch (err) {
			this.#releaseHome();
			throw err;
		}
		this.#child = child;
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		// Pipe failures arrive asynchronously as stream 'error' events; the sync
		// try/catch in #write cannot see them. Without this listener an EPIPE
		// (server died mid-handshake) is uncaught and kills pi.
		child.stdin?.on("error", (err) => {
			this.#opts.log("stdin-error", { message: redactText(err.message) });
			if (!this.#exited && !this.#killed) this.#finish(redactText(err.message));
		});

		const rpc = new JsonRpcSession({
			send: (frame) => this.#write(frame),
			onRequest: (method, params) => this.#onServerRequest(method, params),
			onNotification: (method, params) => this.#onNotification(method, params),
			onParseError: (line) => this.#opts.log("parse-error", { line }),
			onOverflow: (detail) => {
				// The session already aborted its pending requests with the typed
				// reason; finish so later events are ignored, then take the whole
				// process GROUP down: a flooder is broken or hostile, and the
				// binary may be a wrapper script with live descendants.
				this.#opts.log("frame-overflow", { detail });
				this.#finish(`stdout frame overflow: ${detail}`);
				const child = this.#child;
				try {
					if (child?.pid && process.platform !== "win32") {
						process.kill(-child.pid, "SIGKILL");
					} else {
						child?.kill("SIGKILL");
					}
				} catch {
					/* already gone */
				}
			},
		});
		this.#rpc = rpc;

		child.stdout?.on("data", (chunk: string) => rpc.feed(chunk));
		child.stderr?.on("data", (chunk: string) => {
			this.#stderrTail = (this.#stderrTail + chunk).slice(-8192);
		});
		child.on("error", (err) => {
			this.#opts.log("spawn-error", { message: redactText(err.message) });
			this.#finish(redactText(err.message));
		});
		child.on("exit", (code, signal) => {
			this.#opts.log("exit", { code: code ?? signal ?? "?" });
			// The reason rides into pending-request rejections, so it must be
			// redacted here (server stderr can carry auth material). When the
			// server dies with no output the exit code/signal is the only clue,
			// so it goes into the reason ahead of the stderr tail.
			const where = signal ? `signal ${signal}` : code !== null ? `code ${code}` : "";
			const tail = redactText(this.#stderrTail.trim());
			const detail = [where, tail || "process gone"].filter(Boolean).join(": ");
			this.#finish(detail, code, signal);
		});

		const elicitation = this.#opts.onElicitationRequest !== undefined;
		const result = (await this.request(
			"initialize",
			{
				protocolVersion: 1,
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
					...(elicitation ? { elicitation: { form: {} } } : {}),
				},
				clientInfo: {
					name: "pi-antigravity-bridge",
					title: "Pi Antigravity Bridge",
					version: PACKAGE_VERSION,
				},
			},
			INIT_TIMEOUT_MS,
		)) as Record<string, unknown> | undefined;
		const info = result?.agentInfo;
		if (typeof info === "object" && info !== null) this.agentInfo = info as Record<string, unknown>;
		this.#keepStagedHome = keepOnExit;
		this.#opts.log("initialized", { version: this.serverVersion() });
	}

	serverVersion(): string | undefined {
		const v = this.agentInfo?.version;
		return typeof v === "string" ? v : undefined;
	}

	#sessionOpTimeoutMs(): number {
		const opt = this.#opts.sessionOpTimeoutMs;
		const resolved = typeof opt === "function" ? opt() : opt;
		return typeof resolved === "number" && Number.isFinite(resolved) && resolved > 0
			? resolved
			: SESSION_OP_TIMEOUT_MS;
	}

	async newSession(cwd: string): Promise<AcpSessionInfo> {
		const result = (await this.guarded(
			"session/new",
			{ cwd, mcpServers: this.#mcpServers() },
			this.#sessionOpTimeoutMs(),
		)) as Record<string, unknown>;
		const sessionId = result.sessionId;
		if (typeof sessionId !== "string" || sessionId.length === 0) {
			throw new Error("ACP session/new returned no sessionId");
		}
		this.#updateSessionId = sessionId;
		this.#heldSessions.add(sessionId);
		this.lastConfigOptions = result.configOptions;
		return { sessionId };
	}

	/** Select a session this process already holds, without session/load.
	 *  Re-loading a held session restarts agy's update stream, and the old
	 *  stream's completion signal can land after the next session/prompt and
	 *  end it early with replayed history (agy 1.5.13, issue #21). */
	reuseSession(sessionId: string): boolean {
		if (!this.#heldSessions.has(sessionId)) return false;
		this.#updateSessionId = sessionId;
		return true;
	}

	/** Forget a held session after a failure; the next touch reloads it. */
	dropSession(sessionId: string): void {
		this.#heldSessions.delete(sessionId);
		this.#configValues.delete(sessionId);
	}

	/** True when this process already created or loaded `sessionId`. */
	holds(sessionId: string): boolean {
		return this.#heldSessions.has(sessionId);
	}

	/** Fork a held session via ACP `session/fork` (returns a fresh id persisted
	 *  synchronously by agy). Never throws and never alters the selected session. */
	async forkSession(sessionId: string, timeoutMs = 5_000): Promise<string | undefined> {
		if (!this.alive || !this.#rpc || !this.#heldSessions.has(sessionId)) return undefined;
		try {
			const result = (await this.guarded("session/fork", { sessionId }, timeoutMs)) as
				| Record<string, unknown>
				| undefined;
			const forked = result?.sessionId;
			return typeof forked === "string" && forked.length > 0 ? forked : undefined;
		} catch (err) {
			this.#opts.log("session-fork-failed", {
				sessionId,
				error: err instanceof Error ? err.message : String(err),
			});
			return undefined;
		}
	}

	async loadSession(sessionId: string, cwd: string): Promise<void> {
		this.#configValues.delete(sessionId);
		this.#updateSessionId = sessionId;
		this.updateSuppression = true;
		try {
			// History replay arrives as notifications BEFORE this resolves; the
			// suppression flag drops it (never live text).
			const result = (await this.request(
				"session/load",
				{ sessionId, cwd, mcpServers: this.#mcpServers() },
				this.#sessionOpTimeoutMs(),
			)) as Record<string, unknown> | undefined;
			this.lastConfigOptions = result?.configOptions;
			this.#heldSessions.add(sessionId);
		} finally {
			this.updateSuppression = false;
		}
	}

	async listSessions(cwd: string): Promise<AcpSessionSummary[]> {
		const byId = new Map<string, AcpSessionSummary>();
		const seenCursors = new Set<string>();
		let cursor: string | undefined;
		try {
			for (let page = 0; page < MAX_SESSION_LIST_PAGES; page++) {
				const result = (await this.request(
					"session/list",
					{ cwd, ...(cursor ? { cursor } : {}) },
					this.#sessionOpTimeoutMs(),
				)) as Record<string, unknown> | undefined;
				const raw = Array.isArray(result?.sessions) ? result.sessions : [];
				for (const item of raw) {
					if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
					const s = item as Record<string, unknown>;
					if (typeof s.sessionId !== "string" || s.sessionId.length === 0) continue;
					const candidate: AcpSessionSummary = {
						sessionId: s.sessionId,
						...(typeof s.cwd === "string" && s.cwd.length > 0 ? { cwd: s.cwd } : {}),
						...(typeof s.title === "string" && s.title.length > 0 ? { title: s.title } : {}),
						...(typeof s.updatedAt === "string" && s.updatedAt.length > 0 ? { updatedAt: s.updatedAt } : {}),
					};
					const previous = byId.get(s.sessionId);
					const prevTime = previous?.updatedAt ? Date.parse(previous.updatedAt) : Number.NaN;
					const nextTime = candidate.updatedAt ? Date.parse(candidate.updatedAt) : Number.NaN;
					if (!previous || (Number.isFinite(nextTime) && (!Number.isFinite(prevTime) || nextTime > prevTime))) {
						byId.set(s.sessionId, candidate);
					}
				}
				const next = typeof result?.nextCursor === "string" && result.nextCursor.length > 0 ? result.nextCursor : undefined;
				if (!next || seenCursors.has(next)) break;
				seenCursors.add(next);
				cursor = next;
			}
		} catch (err) {
			if (err instanceof JsonRpcResponseError && err.code === -32601) {
				throw new Error("ACP session/list is not supported by this agy version");
			}
			throw err;
		}
		return [...byId.values()].sort((a, b) => {
			const at = a.updatedAt ? Date.parse(a.updatedAt) : Number.NaN;
			const bt = b.updatedAt ? Date.parse(b.updatedAt) : Number.NaN;
			const av = Number.isFinite(at) ? at : 0;
			const bv = Number.isFinite(bt) ? bt : 0;
			if (av !== bv) return bv - av;
			return a.sessionId.localeCompare(b.sessionId);
		});
	}

	/** Load a session to collect its history replay. The caller forks and
	 *  drops it; the next normal turn loads the fork with bridge MCP servers. */
	async replaySession(sessionId: string, cwd: string, onUpdate: (update: unknown) => void): Promise<void> {
		this.#configValues.delete(sessionId);
		const prevSessionId = this.#updateSessionId;
		const prevSuppression = this.#suppressUpdates;
		this.#updateSessionId = sessionId;
		this.updateSuppression = true;
		this.#replayUpdates = onUpdate;
		try {
			await this.request(
				"session/load",
				{ sessionId, cwd, mcpServers: [] },
				this.#sessionOpTimeoutMs(),
			);
			this.#heldSessions.add(sessionId);
		} finally {
			this.#configValues.delete(sessionId);
			this.#replayUpdates = undefined;
			this.#updateSessionId = prevSessionId;
			this.updateSuppression = prevSuppression;
		}
	}

	#recordConfigOptions(sessionId: string, configOptions: unknown): void {
		if (!Array.isArray(configOptions)) return;
		const next = new Map<string, string>();
		for (const item of configOptions) {
			if (typeof item !== "object" || item === null) continue;
			const entry = item as { id?: unknown; currentValue?: unknown };
			if (typeof entry.id === "string" && typeof entry.currentValue === "string") {
				next.set(entry.id, entry.currentValue);
			}
		}
		this.#configValues.set(sessionId, next);
	}

	async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
		// mode stays uncached because current_mode_update is ignored and could drift silently.
		if (
			(configId === "model" || configId === "thought_level") &&
			this.#configValues.get(sessionId)?.get(configId) === value
		) {
			return;
		}
		const result = (await this.guarded(
			"session/set_config_option",
			{ sessionId, configId, value },
			this.#sessionOpTimeoutMs(),
		)) as Record<string, unknown> | undefined;
		this.lastConfigOptions = result?.configOptions;
		this.#recordConfigOptions(sessionId, result?.configOptions);
	}

	/** No request timeout on purpose: the driver's overall/idle timers govern
	 *  the turn and fire abortAll on breach. */
	async prompt(
		sessionId: string,
		text: string,
		images: Array<{ data: string; mimeType: string }> = [],
		contextBlock?: { uri: string; text: string },
	): Promise<{ stopReason: string; usage?: AgyUsage }> {
		// Block order and the resource wrapper live in frame-pack so the byte
		// budget measures exactly what goes on the wire.
		const blocks = buildPromptBlocks(text, images, contextBlock);
		const result = (await this.request("session/prompt", {
			sessionId,
			prompt: blocks,
		})) as Record<string, unknown> | undefined;
		const stopReason = result?.stopReason;
		if (typeof stopReason !== "string") {
			throw new Error("ACP session/prompt returned no stopReason");
		}
		// Exact PromptResponse.usage is distinct from context-window occupancy
		// updates; never infer token counts from {used,size}.
		const usage = parseAcpTurnUsage(result?.usage);
		if (usage) {
			this.#usageSeen = true;
			this.#exactUsageSeen = true;
		}
		return { stopReason, ...(usage ? { usage } : {}) };
	}

	cancel(sessionId: string): void {
		if (!this.#rpc || !this.alive) throw new Error("ACP connection is not running");
		this.#rpc.notify("session/cancel", { sessionId });
		for (const cancel of [...this.#permissionPending]) cancel();
		for (const cancel of [...this.#elicitationPending]) cancel();
	}

	async closeSession(sessionId: string): Promise<void> {
		await this.guarded("session/close", { sessionId }, this.#sessionOpTimeoutMs());
	}

	/** Protocol-level permission answering: policy "auto" selects the first
	 *  allow option synchronously; "deny" consults the parked human handler
	 *  (#answerPermission) or fail-closes. See there for the full matrix. */
	#onServerRequest(method: string, params: unknown): Promise<unknown> {
		if (method === "session/request_permission") {
			return this.#answerPermission(params as AcpPermissionRequest);
		}
		if (method === "elicitation/create") {
			return this.#answerElicitation(params);
		}
		// fs/* and terminal/* are declined: our client capabilities are off and
		// agy keeps executing its own tools (plan §8 capability posture).
		this.#opts.log("unsupported-server-request", { method });
		return Promise.reject(new Error(`client capability not enabled: ${method}`));
	}

	/** Answer session/request_permission. "auto" (skipPermissions turns)
	 *  selects the first allow option synchronously. Otherwise a wired handler
	 *  parks the request — the reply waits for the human — while every other
	 *  path fail-closes synchronously: no handler, esc, throw, timeout,
	 *  connection death. A chosen *_always option is remembered per connection
	 *  for identical later requests (same toolCall kind+title+input digest). */
	#answerPermission(params: AcpPermissionRequest): Promise<unknown> {
		const options = Array.isArray(params?.options) ? params.options : [];
		const allow = options.find((o) => typeof o.kind === "string" && o.kind.startsWith("allow"));
	const denyId = options.find((o) => typeof o.kind === "string" && o.kind.startsWith("reject"))?.optionId;
		const policy = this.#opts.permissions?.() ?? "deny";
		if (policy === "auto") {
			const chosen = (allow ?? options[0])?.optionId;
			this.#opts.log("permission", { optionId: chosen, policy, tool: permissionToolIdentity(params) });
			return Promise.resolve({ outcome: { outcome: "selected", optionId: chosen } });
		}
		const handler = this.#opts.onPermissionRequest;
		if (!handler) {
			this.#opts.log("permission", { optionId: denyId, policy, tool: permissionToolIdentity(params) });
			return Promise.resolve(
				denyId !== undefined
					? { outcome: { outcome: "selected", optionId: denyId } }
					: { outcome: { outcome: "cancelled" } },
			);
		}
		// Always-memory needs a stable identity: title plus the request input.
		// Without a title every untitled call would collapse onto one key.
		const memKey = permissionMemoryKey(params?.toolCall);
		const remembered = memKey !== undefined ? this.#permissionMemory.get(memKey) : undefined;
		if (remembered !== undefined && options.some((o) => o.optionId === remembered)) {
			this.#opts.log("permission", { optionId: remembered, policy: "memory", tool: permissionToolIdentity(params) });
			return Promise.resolve({ outcome: { outcome: "selected", optionId: remembered } });
		}
		const parkMs = this.#opts.permissionParkMs ?? PERMISSION_PARK_MS;
		return new Promise((resolve) => {
			let timer: NodeJS.Timeout | undefined;
			// First settle wins: a late dialog answer after a timeout/deny must
			// not re-log or record an always-memory from a dead request.
			let settled = false;
			const settle = (optionId: string | undefined, why: string): void => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				this.#permissionPending.delete(settleCancel);
				this.#opts.log("permission", { optionId, policy: why, tool: permissionToolIdentity(params) });
				// undefined optionId (no reject option on the table) cancels
				// instead of selecting nothing.
				resolve(
					optionId !== undefined
						? { outcome: { outcome: "selected", optionId } }
						: { outcome: { outcome: "cancelled" } },
				);
			};
			const settleDeny = (): void => settle(denyId, "dialog-deny");
			const settleCancel = (): void => settle(undefined, "cancel");
			timer = setTimeout(() => {
				this.#opts.log("permission-timeout", { parkMs });
				settleDeny();
			}, parkMs);
			this.#permissionPending.add(settleCancel);
			Promise.resolve()
				.then(() => handler(params))
				.then((picked) => {
					if (settled) return;
					const chosen = picked != null ? options.find((o) => o.optionId === picked) : undefined;
					if (!chosen?.optionId) {
						settle(denyId, "dialog-deny");
						return;
					}
					if (chosen.kind === "allow_always" || chosen.kind === "reject_always") {
						if (memKey !== undefined) this.#permissionMemory.set(memKey, chosen.optionId);
					}
					settle(chosen.optionId, "dialog");
				})
				.catch((err: unknown) => {
					this.#opts.log("permission-error", { message: err instanceof Error ? err.message : String(err) });
					settle(denyId, "dialog-error");
				});
		});
	}

	#answerElicitation(params: unknown): Promise<AcpElicitationResponse> {
		const req = parseElicitationRequest(params);
		const handler = this.#opts.onElicitationRequest;
		if (!req || !handler) {
			this.#opts.log("elicitation", { action: "cancel", reason: req ? "no-handler" : "invalid-request" });
			return Promise.resolve({ action: "cancel" });
		}
		if (req.sessionId && this.#updateSessionId && req.sessionId !== this.#updateSessionId) {
			this.#opts.log("elicitation", { action: "cancel", reason: "session-mismatch", sessionId: req.sessionId });
			return Promise.resolve({ action: "cancel" });
		}
		const parkMs = this.#opts.elicitationParkMs ?? ELICITATION_PARK_MS;
		return new Promise((resolve) => {
			let settled = false;
			const controller = new AbortController();
			let timer: NodeJS.Timeout | undefined;
			const finish = (value: unknown): void => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				this.#elicitationPending.delete(cancel);
				const normalized = normalizeElicitationResponse(value);
				this.#opts.log("elicitation", {
					action: normalized.action,
					...(req.sessionId ? { sessionId: req.sessionId } : {}),
					fields: Object.keys((req.requestedSchema.properties as Record<string, unknown> | undefined) ?? {}).length,
				});
				resolve(normalized);
			};
			const cancel = (): void => {
				controller.abort();
				finish({ action: "cancel" });
			};
			this.#elicitationPending.add(cancel);
			timer = setTimeout(() => {
				this.#opts.log("elicitation-timeout", { parkMs });
				cancel();
			}, parkMs);
			Promise.resolve()
				.then(() => handler(req, controller.signal))
				.then((response) => finish(response))
				.catch((err: unknown) => {
					this.#opts.log("elicitation-error", { message: err instanceof Error ? err.message : String(err) });
					finish({ action: "cancel" });
				});
		});
	}

	#onNotification(method: string, params: unknown): void {
		if (method === "session/update") {
			// Latched before the suppression gate: history-replay frames are the
			// server's payloads too, and they are the cheapest signal source.
			if (!this.#usageSeen && frameCarriesUsage(params)) this.#usageSeen = true;
			const p = typeof params === "object" && params !== null ? (params as Record<string, unknown>) : {};
			const sessionId = typeof p.sessionId === "string" ? p.sessionId : this.#updateSessionId;
			if (this.#suppressUpdates) {
				if (this.#replayUpdates && sessionId === this.#updateSessionId) this.#replayUpdates(p.update);
				return; // load replay: history, not live text
			}
			this.#opts.onUpdate(sessionId, p.update);
			return;
		}
		if (method === "auth_required") {
			this.#opts.log("auth-required", params);
			return;
		}
		this.#opts.log("notification", { method });
	}

	/** Wrap a request: -32000 family becomes AcpAuthError with the remediation
	 *  the server provided. */
	private async guarded(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
		return await this.request(method, params, timeoutMs);
	}

	async request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
		if (!this.#rpc || !this.alive) throw new Error("ACP connection is not running");
		try {
			return await this.#rpc.request(method, params, timeoutMs);
		} catch (err) {
			if (err instanceof JsonRpcTimeoutError) {
				this.#opts.log("session-op-timeout", { method, timeoutMs: err.timeoutMs });
			}
			throw translateError(method, err);
		}
	}

	#mcpServers(): AcpMcpServer[] {
		try {
			return this.#opts.mcpServers?.() ?? [];
		} catch {
			return [];
		}
	}

	#write(frame: string): void {
		const stdin = this.#child?.stdin;
		if (!stdin || !stdin.writable || this.#exited) {
			this.abortAll("connection closed");
			return;
		}
		try {
			stdin.write(frame + "\n");
		} catch (err) {
			this.#opts.log("write-failed", { message: err instanceof Error ? err.message : String(err) });
			this.abortAll("connection closed");
		}
	}

	/** Gate D teardown: reject every pending request, then kill the process.
	 *  Nothing is ever written to the dying transport; no promise survives. */
	abortAll(reason: string): void {
		this.#rpc?.abortAll(reason);
	}
	kill(): void {
		if (this.#killed) return;
		this.#killed = true;
		this.abortAll("connection killed");
		const child = this.#child;
		if (!child || this.#exited) return;
		this.#opts.log("kill", { pid: child.pid ?? "?" });
		try {
			if (child.pid && process.platform !== "win32") {
				process.kill(-child.pid, "SIGTERM");
				setTimeout(() => {
					try {
						if (!this.#exited && child.pid) process.kill(-child.pid, "SIGKILL");
					} catch {
						/* already gone */
					}
				}, 750);
			} else {
				child.kill("SIGTERM");
			}
		} catch {
			/* already gone */
		}
	}

	#finish(reason: string, code: number | null = null, signal: NodeJS.Signals | null = null): void {
		if (this.#exited) return;
		this.#exited = true;
		// Pending permission dialogs must not outlive the connection: cancel them
		// so their replies race the teardown instead of hanging the server.
		const pendings = [...this.#permissionPending];
		this.#permissionPending.clear();
		for (const deny of pendings) deny();
		const elicit = [...this.#elicitationPending];
		this.#elicitationPending.clear();
		for (const cancel of elicit) cancel();
		this.abortAll(`connection exited: ${reason || "process gone"}`);
		this.#releaseHome();
		this.#opts.onExit({ code, signal, stderrTail: redactText(this.#stderrTail) });
	}

	get stagedHome(): string | undefined {
		return this.#stagedHome;
	}

	keepHomeOnExit(): void {
		this.#keepStagedHome = true;
	}

	releaseHomeOnExit(): void {
		this.#keepStagedHome = false;
	}

	#releaseHome(): void {
		const keep = this.#keepStagedHome || (this.#shouldKeepHome?.() ?? false);
		if (this.#stagedHome && !keep) removeStagedAgyHome(this.#stagedHome);
		this.#stagedHome = undefined;
	}
}

/** ACP's optional (unstable) per-turn PromptResponse.usage, not the
 *  session/usage_update context-window occupancy notification. */
export function parseAcpTurnUsage(value: unknown): AgyUsage | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const u = value as Record<string, unknown>;
	const count = (v: unknown): number | undefined =>
		typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
	const input = count(u.inputTokens);
	const output = count(u.outputTokens);
	const total = count(u.totalTokens);
	const thought = count(u.thoughtTokens);
	const cacheRead = count(u.cachedReadTokens);
	if (input === undefined || output === undefined || total === undefined) return undefined;
	return {
		input_tokens: input,
		output_tokens: output,
		total_tokens: total,
		...(thought === undefined ? {} : { thinking_tokens: thought }),
		...(cacheRead === undefined ? {} : { cache_read_tokens: cacheRead }),
	};
}

export function translateError(method: string, err: unknown): Error {
	if (err instanceof AcpAuthError) return err;
	if (err instanceof JsonRpcTimeoutError) {
		if (method === "session/new" || method === "session/load") {
			const hint = "initialize succeeded, so agy acp is running; check network/proxy reachability to Google APIs or agy sign-in";
			if (err.message.includes(hint)) return err;
			return new JsonRpcTimeoutError(err.method, err.timeoutMs, `${err.message} (${hint})`);
		}
		return err;
	}
	if (err instanceof JsonRpcResponseError) {
		if (err.code === -32000) {
			const detail = typeof err.data === "object" && err.data !== null ? (err.data as { message?: unknown }).message : undefined;
			const detailText = typeof detail === "string" ? `: ${detail}` : `: ${err.message}`;
			return new AcpAuthError(`ACP authentication required for ${method}${detailText}. Run agy in your terminal and complete Google sign-in, then restart pi.`);
		}
		// Typed protocol errors survive: callers inspect .code for parameter
		// and capability failures. The method prefix is lost — describe()
		// callers that need it log the method at the call site.
		return err;
	}
	if (err instanceof Error) return err;
	return new Error(`ACP ${method} failed: ${String(err)}`);
}
