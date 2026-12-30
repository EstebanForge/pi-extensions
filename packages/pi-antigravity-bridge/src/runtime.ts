// Realm-wide bridge runtime for multi-session pi processes (e.g. subagents).
//
// When multiple sessions bind the extension factory in the same JS realm,
// module state is shared, pi-ai's provider registry is process-global (the last
// registerProvider wins), and each session fires its own session_start and
// session_shutdown. Left uncoordinated, a child session overwrites the parent's
// provider and its shutdown deletes process.pid-keyed artifacts (bridge dir,
// approval hook script, global MCP entry) while the parent still runs.
//
// One realm per JS realm (globalThis) owns the shared pieces:
//   - SessionStore (single writer per sessions.json);
//   - one stable streamSimple that routes each call by options.sessionId;
//   - one MCP listener with per-session route tokens (sessions use their own
//     token in ACP mcpServers / isolated stream-json home; shared per-realm
//     artifacts carry realmToken and resolve to the active streaming session);
//   - refcounted teardown of per-realm artifacts when the last session leaves.

import fs from "node:fs";
import path from "node:path";
import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { logsDir } from "./config.ts";
import type { CodemodePolicyState } from "./codemode-policy.ts";
import { removeRoutingHookScripts } from "./approval-hook.ts";
import { unregisterBridgeServer } from "./mcp-registration.ts";
import { startMcpServer, type McpBridgeDeps, type McpServerHandle, type McpStartResult } from "./mcp-server.ts";
import { SessionStore, type AgySession } from "./sessions.ts";

const REALM_KEY = Symbol.for("pi-antigravity-bridge.runtime");
const REALM_BRAND = Symbol.for("pi-antigravity-bridge.realm.brand");
const PENDING_FORK_TTL_MS = 30_000;

interface PendingForkEntry {
	record: AgySession;
	entryCount: number;
	createdAt: number;
}

/** The approval hook script of this realm (one per process, realmToken embedded). */
export function approvalHookScriptPath(): string {
	return path.join(logsDir(), `approval-hook-${process.pid}.js`);
}

/** Read the session manager's current session id live (changes across /new and /resume). */
export function liveSessionId(sessionManager: unknown): string | undefined {
	if (typeof sessionManager !== "object" || sessionManager === null || !("getSessionId" in sessionManager)) {
		return undefined;
	}
	const read = (sessionManager as { getSessionId?: unknown }).getSessionId;
	if (typeof read !== "function") return undefined;
	try {
		const id: unknown = read.call(sessionManager);
		return typeof id === "string" && id.length > 0 ? id : undefined;
	} catch {
		return undefined;
	}
}

/** Internal routing marker passed by the realm to the matched member's
 *  streamSimple. `foreign` means the call carried a session id that belongs
 *  to no member (a nested in-process completion, issue #92), so the member
 *  must not treat it as its own session's turn. Never set by external callers. */
export interface BridgeRoute {
	foreign?: boolean;
}

export type BridgeStreamSimple = (
	model: Model<Api>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
	route?: BridgeRoute,
) => AssistantMessageEventStream;

export interface SessionPort {
	sessionId(): string | undefined;
	streamSimple: BridgeStreamSimple;
	hasActiveTurn(): boolean;
	conversationId(): string | undefined;
}

/** A session's view of the bridge listener. `token` is the session's own
 *  route; `realmToken` is the listener token carried by per-realm artifacts. */
export type BridgeEndpoint = Omit<McpServerHandle, "addRoute"> & {
	realmToken: string;
};

export interface BridgeAttachResult {
	ok: boolean;
	reason?: string;
	handle?: BridgeEndpoint;
	first: boolean;
}

export interface RealmSession {
	attachBridge(deps: McpBridgeDeps, log: (event: string, data?: unknown) => void): Promise<BridgeAttachResult>;
	/** Attribute a summarizer call (compaction, branch summary) to this session: pi mints a fresh routing id, but its AbortSignal reaches streamSimple unchanged. */
	claim(signal: AbortSignal): void;
	leave(): Promise<void>;
}

export interface BridgeRealm {
	readonly store: SessionStore;
	readonly streamSimple: BridgeStreamSimple;
	join(port: SessionPort): RealmSession;
	/** Stash a native ACP `session/fork` binding across Pi's reload for tip `/clone`. */
	stashFork(previousSessionFile: string, entryCount: number, record: AgySession): void;
	/** Consume a stashed fork binding once when `entryCount` matches and the TTL holds. */
	consumeFork(
		previousSessionFile: string,
		entryCount: number,
	): { record?: AgySession; miss?: "expired" | "entry-count-mismatch" };
	/** Drop any stashed fork for one session file (e.g. a non-tip `/fork`). */
	clearForkFor(previousSessionFile: string): void;
	/** Drop all stashed forks (e.g. any non-`fork` `session_start`). */
	clearForks(): void;
	/** Tool coverage latched when this process last staged the gate hooks.
	 *  The approval server and AskAntigravity read this, not live config: a
	 *  mid-session gateTools change must not drift from the staged matcher. */
	setApprovalGateTools(gateTools: "changes" | "all"): void;
	approvalGateTools(): "changes" | "all";
	/** Codemode native-tool routing policy latched for this session (issue
	 *  #86); null when inactive. The approval server short-circuits covered
	 *  tools with this instead of parking them. */
	setCodemodeNativePolicy(state: CodemodePolicyState | null): void;
	codemodeNativePolicy(): CodemodePolicyState | null;
}

interface Member {
	port: SessionPort;
	bridge?: McpBridgeDeps;
	log?: (event: string, data?: unknown) => void;
	route?: { token: string; remove(): void; toolsListed(): number };
}

const NO_TURN = "no active antigravity turn; the pi tool bridge only works while an antigravity model is streaming";
const SEVERAL_TURNS =
	"several antigravity sessions are streaming in this process and this request carries no session token";

class Realm implements BridgeRealm {
	readonly [REALM_BRAND] = true;
	#store: SessionStore | undefined;
	readonly #members = new Set<Member>();
	readonly #claims = new WeakMap<AbortSignal, Member>();
	readonly #pendingForks = new Map<string, PendingForkEntry>();
	#starting: Promise<McpStartResult> | null = null;
	#server: McpServerHandle | null = null;
	#closing: Promise<void> = Promise.resolve();
	#approvalGateTools: "changes" | "all" = "changes";
	#codemodeNativePolicy: CodemodePolicyState | null = null;

	setApprovalGateTools(gateTools: "changes" | "all"): void {
		this.#approvalGateTools = gateTools;
	}

	approvalGateTools(): "changes" | "all" {
		return this.#approvalGateTools;
	}

	setCodemodeNativePolicy(state: CodemodePolicyState | null): void {
		this.#codemodeNativePolicy = state;
	}

	codemodeNativePolicy(): CodemodePolicyState | null {
		return this.#codemodeNativePolicy;
	}

	get store(): SessionStore {
		this.#store ??= new SessionStore();
		return this.#store;
	}

	readonly streamSimple: BridgeStreamSimple = (model, context, options, route) => {
		const resolved = this.#memberFor(options?.sessionId, options?.signal);
		if (!resolved) return refusedStream(model, "Antigravity bridge: no live session in this process");
		return resolved.member.port.streamSimple(model, context, options, route ?? { foreign: resolved.foreign });
	};

	join(port: SessionPort): RealmSession {
		const member: Member = { port };
		this.#members.add(member);
		let left = false;
		return {
			attachBridge: (deps, log) => this.#attach(member, deps, log),
			claim: (signal) => {
				this.#claims.set(signal, member);
			},
			leave: async () => {
				if (left) return;
				left = true;
				member.route?.remove();
				this.#members.delete(member);
				if (this.#members.size === 0) await this.#teardown();
			},
		};
	}

	stashFork(previousSessionFile: string, entryCount: number, record: AgySession): void {
		this.#pendingForks.set(previousSessionFile, { record, entryCount, createdAt: Date.now() });
	}

	consumeFork(
		previousSessionFile: string,
		entryCount: number,
	): { record?: AgySession; miss?: "expired" | "entry-count-mismatch" } {
		const entry = this.#pendingForks.get(previousSessionFile);
		if (!entry) return {};
		this.#pendingForks.delete(previousSessionFile);
		if (Date.now() - entry.createdAt > PENDING_FORK_TTL_MS) return { miss: "expired" };
		if (entry.entryCount !== entryCount) return { miss: "entry-count-mismatch" };
		return { record: entry.record };
	}

	clearForkFor(previousSessionFile: string): void {
		this.#pendingForks.delete(previousSessionFile);
	}

	clearForks(): void {
		this.#pendingForks.clear();
	}

	async dispose(): Promise<void> {
		this.#pendingForks.clear();
		this.#members.clear();
		await this.#teardown();
	}

	#memberFor(sessionId: string | undefined, signal?: AbortSignal): { member: Member; foreign: boolean } | undefined {
		const members = [...this.#members];
		if (sessionId) {
			// Prefer newest member when a reload temporarily overlaps two sessions with the same id.
			for (let i = members.length - 1; i >= 0; i--) {
				if (members[i].port.sessionId() === sessionId) return { member: members[i], foreign: false };
			}
			for (let i = members.length - 1; i >= 0; i--) {
				const id = members[i].port.sessionId();
				if (id !== undefined && sessionId.startsWith(`${id}:`)) return { member: members[i], foreign: false };
			}
		}
		// pi's summarizers mint a synthetic routing id that matches no member; the
		// claimed AbortSignal is the only identity that survives into those calls.
		if (signal) {
			const claimed = this.#claims.get(signal);
			if (claimed && this.#members.has(claimed)) return { member: claimed, foreign: false };
		}
		if (members.length !== 1) return undefined;
		// A foreign session id means a nested completion minted its own id (issue
		// #92). pi's agent loop always stamps the live session id on its turns
		// (pi-agent-core agent.js), so an unclaimed call with NO session id is a
		// nested in-process call too. The sole member still answers it, but
		// flagged so the provider can keep it off the shared turn queue instead
		// of deadlocking behind a park.
		const own = members[0].port.sessionId();
		const foreign = own !== undefined && (sessionId === undefined || (sessionId !== own && !sessionId.startsWith(`${own}:`)));
		return { member: members[0], foreign };
	}

	async #attach(
		member: Member,
		deps: McpBridgeDeps,
		log: (event: string, data?: unknown) => void,
	): Promise<BridgeAttachResult> {
		member.bridge = deps;
		member.log = log;
		const first = this.#starting === null;
		const starting = (this.#starting ??= this.#closing.then(() =>
			startMcpServer(this.#router, {
				log: (event, data) => this.#log(event, data),
				addDirConfig: false,
				approvalGateTools: () => this.#approvalGateTools,
				codemodeNativePolicy: () => this.#codemodeNativePolicy,
			}),
		));
		let started: McpStartResult;
		try {
			started = await starting;
		} catch (err) {
			if (this.#starting === starting) this.#starting = null;
			throw err;
		}
		if (!started.ok || !started.handle) {
			if (this.#starting === starting) this.#starting = null;
			return { ok: false, reason: started.reason, first };
		}
		if (!this.#members.has(member)) {
			return { ok: false, reason: "session ended before the bridge started", first };
		}
		const server = started.handle;
		this.#server = server;
		member.route?.remove();
		const route = server.addRoute(deps);
		member.route = route;
		return {
			ok: true,
			first,
			handle: {
				port: server.port,
				token: route.token,
				realmToken: server.token,
				approvals: server.approvals,
				toolsListed: () => route.toolsListed(),
				close: async () => route.remove(),
			},
		};
	}

	async #teardown(): Promise<void> {
		const starting = this.#starting;
		this.#starting = null;
		this.#server = null;
		if (!starting) return;
		this.#closing = (async () => {
			const started = await starting;
			await started.handle?.close();
			fs.rmSync(approvalHookScriptPath(), { force: true });
			removeRoutingHookScripts();
			unregisterBridgeServer(process.pid);
		})().catch(() => {
			/* best effort */
		});
		await this.#closing;
	}

	readonly #router: McpBridgeDeps = {
		listTools: () => {
			const attached = [...this.#members].filter((m) => m.bridge);
			const target = this.#streaming() ?? (attached.length === 1 ? attached[0] : undefined);
			if (target?.bridge) return target.bridge.listTools();
			this.#log("list-tools-refused", { reason: this.#unattributed(), sessions: attached.length });
			return [];
		},
		onToolCall: (callId, name, args, signal) => {
			const target = this.#streaming();
			if (!target?.bridge) return Promise.reject(new Error(this.#unattributed()));
			return target.bridge.onToolCall(callId, name, args, signal);
		},
		onApproval: (ticket, payload) => {
			const conversationId = typeof payload.conversationId === "string" ? payload.conversationId : undefined;
			const onApproval = this.#streaming(conversationId)?.bridge?.onApproval;
			if (onApproval) {
				onApproval(ticket, payload);
				return;
			}
			this.#server?.approvals.resolve(ticket, { allow: false, reason: this.#unroutableApproval() });
		},
	};

	#streaming(conversationId?: string): Member | undefined {
		const open = [...this.#members].filter((m) => m.bridge && m.port.hasActiveTurn());
		if (open.length === 1) return open[0];
		if (conversationId === undefined) return undefined;
		const owners = open.filter((m) => m.port.conversationId() === conversationId);
		return owners.length === 1 ? owners[0] : undefined;
	}

	#unattributed(): string {
		const open = [...this.#members].filter((m) => m.bridge && m.port.hasActiveTurn());
		return open.length > 1 ? SEVERAL_TURNS : NO_TURN;
	}

	// The deny reaches delegated `agy -p` runs too once they carry the staged
	// gate dir, so this text is written for that reader, not the provider.
	#unroutableApproval(): string {
		const open = [...this.#members].filter((m) => m.bridge && m.port.hasActiveTurn());
		return open.length > 1
			? `approval gate: ${SEVERAL_TURNS}`
			: "approval gate: no antigravity turn is streaming, so this delegated run's tool call cannot reach a pi-side approval and is denied; run the work inside an antigravity turn, or set approvals.gateMode off";
	}

	#log(event: string, data?: unknown): void {
		const sink = [...this.#members].find((m) => m.log)?.log;
		if (!sink) return;
		try {
			sink(event, data);
		} catch {
			/* a dead session UI must never break the shared listener */
		}
	}
}

function refusedStream(model: Model<Api>, message: string): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const error: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: message,
		timestamp: Date.now(),
	};
	stream.push({ type: "error", reason: "error", error });
	stream.end();
	return stream;
}

function isRealm(value: unknown): value is Realm {
	return typeof value === "object" && value !== null && Reflect.get(value, REALM_BRAND) === true;
}

/** This realm's bridge runtime, created on first use. */
export function bridgeRealm(): BridgeRealm {
	const existing: unknown = Reflect.get(globalThis, REALM_KEY);
	if (isRealm(existing)) return existing;
	const realm = new Realm();
	Reflect.set(globalThis, REALM_KEY, realm);
	return realm;
}

/** Drop the realm (closing its listener) so each test starts clean. */
export async function __resetRealmForTests(): Promise<void> {
	const existing: unknown = Reflect.get(globalThis, REALM_KEY);
	Reflect.deleteProperty(globalThis, REALM_KEY);
	if (isRealm(existing)) await existing.dispose();
}
