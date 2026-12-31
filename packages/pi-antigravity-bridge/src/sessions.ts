// Persisted map: pi session key -> agy conversation id + last streamed step.
//
// agy holds its own conversation history in the DB keyed by conversation id.
// To resume a multi-turn pi conversation, we thread the same agy id across
// streamSimple calls and skip steps we already streamed last turn.
//
// The key is options.sessionId when pi provides it, else the cwd (single-
// conversation-per-process fallback). Stored at
// <agentDir>/antigravity-bridge/sessions.json with atomic rename.

import fs from "node:fs";
import path from "node:path";
import { bridgeDir } from "./config.ts";
import { narrowSessionSync, type SessionSyncState } from "./history-sync.ts";

function defaultStorePath(): string {
	return path.join(bridgeDir(), "sessions.json");
}

export interface AgySession {
	conversationId: string;
	lastStepIdx: number;
	/** pi context.messages length captured at the start of the last agy turn.
	 *  Used by the provider to compute a delta digest of pi-side context agy
	 *  was not spawned for (compaction summaries, other-provider turns). 0 on a
	 *  fresh or pre-watermark session. Optional for backward compat with older
	 *  persisted sessions that predate the watermark. */
	lastMessageCount?: number;
	/** role:timestamp fingerprint of messages[lastMessageCount - 1] at write
	 *  time. The provider compares it against the live boundary message: a
	 *  mismatch (branch, fork, context-hook rewrite) resets the digest window
	 *  to the full delta. Optional: absent on records predating the
	 *  fingerprint, which the provider treats as a mismatch. */
	digestBoundary?: string;
	/** Compaction index already delivered in a previous digest, so the
	 *  builder neither re-injects that summary nor restarts its window on
	 *  it. Optional/absent when no compaction existed at write time. */
	digestSummaryId?: string;
	/** SHA-256 of the pi system prompt last delivered to this conversation,
	 *  fresh block or update (issue #45). Absent on records predating the
	 *  field: the provider adopts the current prompt as the baseline instead
	 *  of re-shipping the block to every existing conversation. */
	systemPromptHash?: string;
	/** How many system prompt update blocks this conversation has accepted.
	 *  Gates the per-conversation update cap (prompt churn guard). */
	systemPromptUpdates?: number;
	/** True when the conversation's system prompt was folded into a lean
	 *  agent body instead of sent inline (issue #96). Lets the provider
	 *  re-send the prompt inline if folding turns off mid-conversation. */
	systemPromptFolded?: boolean;
	/** History-sync protocol journal (handoff = "sync"). Absent on digest
	 *  records and on records predating the sync mode. Zeroed digest
	 *  watermark fields accompany it (the sync persist contract), so a
	 *  later flip back to digest re-offers the backlog once, safely. */
	sync?: SessionSyncState;
}

export interface ForkGuardInput {
	compactionPending?: boolean;
	roundTripBusy?: boolean;
}

/** True when a parent binding is clean enough to clone via ACP `session/fork`
 *  (no unsettled sync journal, pending compaction rotation, or busy round-trip). */
export function canForkSession(
	parent: AgySession | null | undefined,
	guards: ForkGuardInput = {},
): parent is AgySession {
	if (!parent) return false;
	if (parent.sync?.inFlight || parent.sync?.invalidReason) return false;
	if (guards.compactionPending || guards.roundTripBusy) return false;
	return true;
}

/** Build the cloned binding for a tip `/clone` via ACP `session/fork`, or
 *  return null when the parent carries unsettled state. */
export function planForkRecord(
	parent: AgySession | null | undefined,
	forkedConversationId: string,
	guards: ForkGuardInput = {},
): AgySession | null {
	if (!forkedConversationId || !canForkSession(parent, guards)) return null;
	return { ...parent, conversationId: forkedConversationId };
}

type StoreMap = Record<string, AgySession>;

/** Narrow untrusted parsed JSON into a clean StoreMap, validating each entry's
 *  shape instead of trusting the whole structure (the cast previously let a
 *  hand-edited or corrupt file plant wrong-typed fields into the cache).
 *  Drops any entry whose `conversationId` isn't a string; falls back to -1 when
 *  `lastStepIdx` is missing or not a finite number. Returns {} for non-object
 *  input. */
function narrowStoreMap(parsed: unknown): StoreMap {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
	const clean: StoreMap = {};
	for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
		if (!value || typeof value !== "object") continue;
		const conversationId = (value as { conversationId?: unknown }).conversationId;
		if (typeof conversationId !== "string") continue;
		const idx = (value as { lastStepIdx?: unknown }).lastStepIdx;
		const mc = (value as { lastMessageCount?: unknown }).lastMessageCount;
		const db = (value as { digestBoundary?: unknown }).digestBoundary;
		const dci = (value as { digestSummaryId?: unknown }).digestSummaryId;
		const sph = (value as { systemPromptHash?: unknown }).systemPromptHash;
		const spu = (value as { systemPromptUpdates?: unknown }).systemPromptUpdates;
		const spf = (value as { systemPromptFolded?: unknown }).systemPromptFolded;
		// Malformed sync journals narrow to an invalid-sync-state marker
		// (never throws; self-heals via a named rebuild), so the field is
		// kept but flagged.
		const sync = narrowSessionSync((value as { sync?: unknown }).sync);
		clean[key] = {
			conversationId,
			lastStepIdx: typeof idx === "number" && Number.isFinite(idx) ? idx : -1,
			lastMessageCount: typeof mc === "number" && Number.isFinite(mc) ? mc : 0,
			...(typeof db === "string" ? { digestBoundary: db } : {}),
			...(typeof dci === "string" ? { digestSummaryId: dci } : {}),
			...(typeof sph === "string" ? { systemPromptHash: sph } : {}),
			...(typeof spu === "number" && Number.isFinite(spu) ? { systemPromptUpdates: spu } : {}),
			...(typeof spf === "boolean" ? { systemPromptFolded: spf } : {}),
			...(sync ? { sync } : {}),
		};
	}
	return clean;
}

/** Atomic-write JSON session store. Writes are serialized through a promise
 *  chain so two concurrent turns can't interleave renames.
 *
 *  Multi-process safety: persist() re-reads the file fresh and overlays only
 *  the keys this instance has dirtied since load, so two pi processes editing
 *  different sessions never clobber each other. (Whole-file overwrite from a
 *  stale in-memory snapshot was the previous behavior  -  last writer won.) */
export class SessionStore {
	private readonly path: string;
	private cache: StoreMap = {};
	private readonly dirty = new Set<string>();
	private readonly removed = new Set<string>();
	private writeChain: Promise<void> = Promise.resolve();

	constructor(storePath: string = defaultStorePath()) {
		this.path = storePath;
		this.load();
	}

	private load(): void {
		try {
			const raw = fs.readFileSync(this.path, "utf8");
			this.cache = narrowStoreMap(JSON.parse(raw));
		} catch {
			// missing or corrupt  -  start empty. The first set() will create it.
			this.cache = {};
		}
	}

	get(key: string): AgySession | null {
		const s = this.cache[key];
		if (!s || typeof s.conversationId !== "string") return null;
		return {
			conversationId: s.conversationId,
			lastStepIdx: s.lastStepIdx ?? -1,
			lastMessageCount: s.lastMessageCount ?? 0,
			...(s.digestBoundary !== undefined ? { digestBoundary: s.digestBoundary } : {}),
			...(s.digestSummaryId !== undefined ? { digestSummaryId: s.digestSummaryId } : {}),
			...(s.systemPromptHash !== undefined ? { systemPromptHash: s.systemPromptHash } : {}),
			...(s.systemPromptUpdates !== undefined ? { systemPromptUpdates: s.systemPromptUpdates } : {}),
			...(s.systemPromptFolded !== undefined ? { systemPromptFolded: s.systemPromptFolded } : {}),
			...(s.sync !== undefined ? { sync: structuredClone(s.sync) } : {}),
		};
	}

	/** Update one session and persist atomically (temp file + rename). The
	 *  write is queued; callers don't need to await it. */
	set(key: string, session: AgySession): void {
		this.cache[key] = session;
		this.dirty.add(key);
		this.removed.delete(key);
		// Serialize through a chain so concurrent sets don't interleave renames.
		this.writeChain = this.writeChain
			.then(() => this.persist())
			.catch(() => {
				/* swallow; next set() retries */
			});
	}

	/** Drop one session binding and persist the deletion. Used when the driver
	 *  recreated the conversation under us: the record's watermark claims
	 *  history the new conversation never saw, and its bound id keeps the
	 *  sysPrompt gate closed. Dropping resets the watermark to 0 AND re-arms
	 *  the gate on the next turn (issue #1). The write is queued. */
	delete(key: string): void {
		delete this.cache[key];
		this.dirty.delete(key);
		this.removed.add(key);
		this.writeChain = this.writeChain
			.then(() => this.persist())
			.catch(() => {
				/* swallow; next write retries */
			});
	}

	private async persist(): Promise<void> {
		const dir = path.dirname(this.path);
		await fs.promises.mkdir(dir, { recursive: true });

		// Re-read the current file so we merge against the latest on-disk state,
		// not our possibly-stale in-memory snapshot. Overlay only OUR dirty keys
		// so a concurrent process's writes to other keys survive.
		let disk: StoreMap = {};
		try {
			const raw = await fs.promises.readFile(this.path, "utf8");
			disk = narrowStoreMap(JSON.parse(raw));
		} catch {
			/* missing or corrupt  -  start from empty */
		}
		const merged: StoreMap = { ...disk };
		for (const key of this.dirty) {
			merged[key] = this.cache[key];
		}
		for (const key of this.removed) {
			delete merged[key];
		}

		const tmp = `${this.path}.${process.pid}.tmp`;
		await fs.promises.writeFile(tmp, JSON.stringify(merged, null, 2) + "\n", {
			mode: 0o600,
		});
		await fs.promises.rename(tmp, this.path);
		this.dirty.clear();
		// Mirror dirty: once the deletion is durable, stop re-asserting it. A
		// later unrelated persist must not destroy a record another process
		// wrote for that key after our delete landed.
		this.removed.clear();
	}

	/** Wipe all session bindings (forces fresh agy conversations on every
	 *  active session). Used by the /agy clear command. */
	clear(): void {
		this.cache = {};
		this.dirty.clear();
		this.removed.clear();
		this.writeChain = this.writeChain
			.then(async () => {
				const tmp = `${this.path}.${process.pid}.tmp`;
				await fs.promises.mkdir(path.dirname(this.path), { recursive: true });
				await fs.promises.writeFile(tmp, "{}\n", { mode: 0o600 });
				await fs.promises.rename(tmp, this.path);
			})
			.catch(() => {
				/* swallow; user can retry */
			});
	}

	/** Resolve once every queued write (set, delete, clear) has reached disk,
	 *  including writes queued while waiting. Never rejects: failed writes are
	 *  already swallowed by the chain. */
	async flush(): Promise<void> {
		let pending: Promise<void>;
		do {
			pending = this.writeChain;
			await pending;
		} while (pending !== this.writeChain);
	}

	/** Count persisted session bindings (for status display). */
	get size(): number {
		return Object.keys(this.cache).length;
	}
}
