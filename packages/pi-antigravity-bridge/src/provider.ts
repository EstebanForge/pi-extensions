// The pi provider: streamSimple(model, context, options) -> AssistantMessageEventStream.
//
// For each turn pi calls streamSimple. We:
//   1. extract the latest user message (agy keeps its own history, so we send
//      only the new prompt, not pi's full transcript)
//   2. resolve the pi model id to the exact agy model string
//   3. look up the stored agy conversation id + last streamed step for this
//      pi session (resume) or start fresh
//   4. spawn agy via runAgyTurn, mapping decoded AgyEvents to pi stream events
//   5. persist the conversation id + final step idx for the next turn
//
// Event mapping (close-on-switch: at most one content block open at a time,
// matching pi-claude-bridge's lifecycle):
//   agy text     -> pi text block  (text_start / text_delta / text_end)
//   agy thinking -> pi thinking block
//   agy tool     -> pi thinking block, labelled "[agy tool: <name>]"
// We do NOT emit toolCall blocks: agy runs its OWN closed tool loop, so there
// is no toolUse stopReason and no tool-result delivery path back to pi.

import {
	calculateCost,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	getCurrentTools,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type JsonValue,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type ThinkingLevel,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import { createHash } from "node:crypto";
import fs from "node:fs";
import type { Api } from "@earendil-works/pi-ai";
import type { DriverActivity, TurnDriver, TurnHandle } from "./driver-types.ts";
import { looksBackgroundNativeCall } from "./background-watch.ts";
import { SubagentRoster } from "./subagent-roster.ts";
import { clampOverflowUsage, toPiUsage } from "./stream-events.ts";
import { mapAgyToolToNative } from "./native-tools.ts";
import { ACP_MUTATING_TOOLS } from "./native-fileops.ts";
import { COMPACT_RETURN_SENTENCE } from "./lean-agent.ts";
import { PI_DEFAULT_TOOL_NAMES } from "./builtin-tools.ts";
import { PROMPT_APPEND_CAP, readPromptAppendix } from "./prompt-append.ts";
import { toAgyEffort, type AgyModelEntry } from "./models.ts";
import { AcpHistorySync } from "./acp/history-sync.ts";
import { OutboundFrameBudgetError, packPromptFrame, toFrameImages } from "./acp/frame-pack.ts";
import { SessionStore, type AgySession } from "./sessions.ts";
import { detectQuotaNotice, detectStrictQuotaNotice, quotaErrorMessage, STRICT_SIGNATURE } from "./quota-notice.ts";
import { quotaMemoArm, quotaMemoRemaining } from "./quota-memo.ts";
import { authErrorMessage, detectAuthNotice, detectStrictAuthNotice, isAuthErrorMessage } from "./auth-state.ts";
import { detectExecutorNotice, executorErrorMessage } from "./executor-notice.ts";
import { redactText } from "./redact.ts";
import { DEFAULT_ACP_DIGEST_MAX_CHARS, loadConfig } from "./config.ts";
import { GATE_MARKER, gateToolName, mapNativeToGate, stripMarkerFields } from "./approval-gate.ts";
import type { ApprovalDecision, ApprovalPayload, ApprovalParkApi } from "./mcp-server.ts";
import path from "node:path";
import { TurnDiffContext, createExecGitOps, formatInlineDiff, parseEditToolInput } from "./diff-render.ts";
import { carrierScrubInfo, stageSyspromptAgent } from "./sysprompt-agent.ts";
import { buildImageNote, stagePromptImages } from "./prompt-images.ts";
import { FAIL_REASON_AGENT_END, preemptParkedTurnForEphemeral } from "./compaction-preempt.ts";
import { codemodeAllowanceNote } from "./codemode-policy.ts";

const DEFAULT_TIMEOUT_MIN = 10;

/** Warned once per process: config.agent set while the system prompt needs
 *  the staged carrier agent (issue #2 inline-block fallback). */
let warnedUserAgentConflict = false;

/** Set of caller-scoped tool names declared by pi-observational-memory background workers.
 *  Antigravity models run a closed tool loop on the backend CLI/ACP process and do not
 *  support caller-scoped local tools. */
export const OM_WORKER_TOOL_NAMES = new Set([
	"record_observations",
	"record_reflections",
	"drop_observations",
]);

/** Detect if a turn belongs to a pi-observational-memory background worker. */
export function isObservationalMemoryContext(context: TranscriptContext): boolean {
	const currentTools = getCurrentTools(context.messages);
	return currentTools.some((t) => OM_WORKER_TOOL_NAMES.has(t.name));
}

/** Track whether we have warned about observational-memory tool mismatch in this process. */
let warnedObservationalMemoryMismatch = false;

/** Reset latch for unit testing. */
export function _resetObservationalMemoryWarnedForTesting(): void {
	warnedObservationalMemoryMismatch = false;
}

/** conversationId -> staged carrier agent name. Gate-closed turns look the
 *  name up here so a conversation's agent field never flips: a change would
 *  recycle the agy process mid-conversation (profile drift), and a respawn
 *  must reload THAT conversation's own staged instructions. Content-addressed
 *  staging (one dir per body) keeps sibling conversations from overwriting
 *  each other's files. */
const stagedAgentByConversation = new Map<string, string>();
/** Bounded LRU of the last composed system prompt delivered per ACP
 *  conversation (feeds sysPromptSuffixDelta; cleared on conversation drop). */
const DELIVERED_SYS_PROMPT_MAX = 64;
const deliveredSysPromptByConversation = new Map<string, string>();
/** Bounded LRU of the scrubbed native system prompt currently pinned to each
 *  folded lean ACP conversation. Re-sent on every bound fold turn so respawns
 *  and sibling-turn recycles restore the exact carrier agent hash. */
const foldedSysPromptByConversation = new Map<string, string>();

function lruSet(map: Map<string, string>, key: string | undefined, value: string | undefined): void {
	if (!key || !value) return;
	map.delete(key);
	map.set(key, value);
	if (map.size > DELIVERED_SYS_PROMPT_MAX) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined) map.delete(oldest);
	}
}

function rememberDeliveredSysPrompt(conversationId: string | undefined, prompt: string | undefined): void {
	lruSet(deliveredSysPromptByConversation, conversationId, prompt);
}

function rememberFoldedSysPrompt(conversationId: string | undefined, prompt: string | undefined): void {
	lruSet(foldedSysPromptByConversation, conversationId, prompt);
}

function forgetConversationSysPrompts(conversationId: string | undefined): void {
	if (!conversationId) return;
	deliveredSysPromptByConversation.delete(conversationId);
	foldedSysPromptByConversation.delete(conversationId);
}

/** Reset delivered/folded prompt caches for unit testing. */
export function _resetDeliveredSysPromptsForTests(): void {
	deliveredSysPromptByConversation.clear();
	foldedSysPromptByConversation.clear();
}
// Update-cap churn warns once per session key (a warn toasts in the pi UI).
// Never cleared: a compaction rotation keeps the same key, so a second churn
// episode in the rotated conversation stays silent (the first warn already
// told the user the prompt is churning).
const sysCapWarned = new Set<string>();
let promptAppendCapWarned = false;

/** Per-session mid-park steering cursor: the context length the current turn
 *  was dispatched with, and the transcript index past the last steer actually
 *  delivered to agy. The moving first-pending-toolResult anchor alone misses
 *  a steer that landed during an EARLIER park of a park chain: the anchor
 *  moves to the newer park's toolResult, which sits after the steer, and the
 *  settle claims it undelivered. Absent (pi restart mid-turn) the provider
 *  falls back to the anchor rule. */
const steerCursors = new Map<string, { dispatchedAt: number; deliveredThrough: number }>();

/** Zero-usage helper: the starting usage of every turn. Token counts arrive
 *  later from agy's usage frames and the model's `cost` prices them on landing
 *  (e.g. pi's `modelOverrides.<id>.cost`); a zero-priced model stays zero. */
function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** Flatten one message's text + image blocks (pi-ai ImageContent: base64
 *  data + mimeType). The pre-#24 extraction shape, kept for the untrusted-
 *  boundary fallback and the single-message resume paths. */
function lastMessageParts(m: Message | undefined): { text: string | null; images: Array<{ data: string; mimeType: string }> } {
	if (!m || m.role !== "user") return { text: null, images: [] };
	if (typeof m.content === "string") return { text: m.content.trim() || null, images: [] };
	const images: Array<{ data: string; mimeType: string }> = [];
	const texts: string[] = [];
	for (const b of m.content) {
		if (b.type === "text") texts.push(b.text);
		else if (b.type === "image") images.push({ data: b.data, mimeType: b.mimeType });
	}
	return { text: texts.join("\n").trim() || null, images };
}

/** pi-side history shapes that can sit inside a trailing user run; a run
 *  member matching one truncates the run to the messages after it. */
function isBacklogUserShape(text: string): boolean {
	return text.includes(COMPACTION_MARKER) || text.startsWith(BRANCH_SUMMARY_PREFIX) || text.startsWith(BASH_RUN_PREFIX);
}

/** The trailing run of role:"user" messages is the active turn: pi stacks
 *  the prompt, queued nextTurn messages, and before_agent_start notes as
 *  consecutive user messages, so reading only the LAST one dropped every
 *  earlier prompt text and image (issue #24). The run is left-bounded by
 *  the validated watermark: messages at or before it belong to turns agy
 *  already saw (a failed pass never advances the watermark, so joining them
 *  could re-execute a half-run task; they stay digest/continuity context).
 *  A mismatched boundary fingerprint makes the count untrustworthy, so the
 *  run collapses to the last message - the pre-#24 behavior - instead of
 *  guessing. `texts` feeds the stream-json per-member truncation guard. */
function extractTrailingUserRun(
	messages: Message[],
	watermark: number,
	boundaryTrusted: boolean,
): { prompt: string | null; images: Array<{ data: string; mimeType: string }>; runStart: number; texts: string[] } {
	const last = messages.length - 1;
	const empty = { prompt: null, images: [], runStart: messages.length, texts: [] };
	if (last < 0 || messages[last].role !== "user") return empty;
	if (!boundaryTrusted) {
		const only = lastMessageParts(messages[last]);
		return { prompt: only.text, images: only.images, runStart: last, texts: only.text ? [only.text] : [] };
	}
	let start = last;
	while (start > 0 && messages[start - 1].role === "user") start--;
	for (let i = start; i < messages.length; i++) {
		if (isBacklogUserShape(blocksToText(messages[i].content))) start = i + 1;
	}
	if (watermark > start) start = watermark;
	if (start > last) {
		// The stored count reaches past the run (a transcript that shrank
		// under a matching or stale boundary - pi's retry re-emits look
		// exactly like this): the pre-#24 read is the only safe one.
		const only = lastMessageParts(messages[last]);
		return { prompt: only.text, images: only.images, runStart: last, texts: only.text ? [only.text] : [] };
	}
	const texts: string[] = [];
	const images: Array<{ data: string; mimeType: string }> = [];
	for (let i = start; i <= last; i++) {
		const m = messages[i];
		if (typeof m.content === "string") {
			if (m.content.trim()) texts.push(m.content);
			continue;
		}
		for (const b of m.content) {
			if (b.type === "text") {
				if (b.text.trim()) texts.push(b.text);
			} else if (b.type === "image") {
				images.push({ data: b.data, mimeType: b.mimeType });
			}
		}
	}
	const prompt = texts.join("\n\n").trim() || null;
	return { prompt, images, runStart: start, texts };
}

// --- G1: pi-side context digest --------------------------------------------------
//
// agy keeps its OWN conversation history (resumed via --conversation), so it
// already holds every turn it produced. What it lacks is pi-side context it was
// never spawned for: pi's compaction summaries and turns handled by OTHER
// providers (or pi's own tools). pi materializes all of that into
// context.messages every turn (verified: session-manager.js -> convertToLlm),
// so we build a DELTA digest from those messages and prepend it to the prompt.
// No pi patch, no new MCP tool. See docs/PI-BRIDGE-GAPS.md (G1).

const COMPACTION_MARKER = "compacted into the following summary";

/** pi's convertToLlm maps branch summaries and bash runs to role:"user", so
 *  a watermark-0 transcript can hold them as backlog inside a trailing user
 *  run. Neither contains COMPACTION_MARKER, so the run scan (issue #24)
 *  needs their shapes too (core/messages.js BRANCH_SUMMARY_PREFIX /
 *  bashExecutionToText). */
const BRANCH_SUMMARY_PREFIX = "The following is a summary of a branch";
const BASH_RUN_PREFIX = "Ran `";

/** Synthetic prompt for a resume turn (issue #8): pi's retry dropped the
 *  failed attempt from the projected context (_omitRecoveryAttempt), leaving
 *  a toolResult or assistant tail with no live agy turn. The bound
 *  conversation already holds the task history, so re-open it with this
 *  instead of the unretryable "no user message" hard error (which stalled
 *  an unattended session for ~6 hours). The wording must stress not
 *  repeating actions: the discarded attempt may have half-run with side
 *  effects agy saw but pi never recorded. */
export const RESUME_PROMPT =
	"[The previous attempt of this turn failed and was discarded. Check your conversation history for the last step you completed, then continue the task from there. Do not repeat completed actions.]";

/** Synthetic prompt for resuming into a fresh agy conversation right after pi
 *  compacts mid-tool-loop (transcript ends in a toolResult or assistant
 *  message after the bound conversation was rotated on session_compact). */
export const COMPACTION_RESUME_PROMPT =
	"[The conversation was compacted into a summary and moved to a fresh Antigravity session. Continue the task from the compaction summary and any recent context above without repeating completed actions.]";

export const DIGEST_PREAMBLE =
	"[The following is context from the broader pi session that this Antigravity turn was not directly spawned for: compaction summaries and turns handled by other providers or pi's own tools. Your own prior turns are already in your conversation history. Use this for continuity only.]";

// --- pi system prompt (G10) ----------------------------------------------------
//
// pi normalizes the system prompt into the transcript every turn (read via
// getCurrentSystemPrompt): its own operating instructions
// plus every AGENTS.md/CLAUDE.md it loaded (global agent dir first, then
// ancestors). The provider used to drop it, so agy models never saw the user's
// machine-level or project-level instructions. agy has no system-prompt flag
// (verified against `agy --help`), so the only delivery path is the prompt
// text. We prepend it as a delimited block on the FIRST prompt of a fresh
// conversation; on ACP a bound conversation whose prompt CHANGED mid-session
// (plan-mode switches, context-hook rewrites, issue #45) ships one update
// block, hashed on the session record so each change delivers exactly once.
// agy history is append-only, so the update leaves the server-side prompt
// cache prefix intact; stream-json keeps the fresh-only gate (its delivery is
// a staged agent file fixed per process, and an inline block risks the
// ~25KB silent drop).

export const SYSTEM_PROMPT_PREAMBLE =
	"[The following is the system prompt of the pi session that spawned this conversation: operating instructions plus project context (AGENTS.md files). Apply it for this whole conversation.]";

export const SYSTEM_PROMPT_UPDATE_PREAMBLE =
	"[The pi session's system prompt has changed. The block below supersedes every earlier pi system prompt block in this conversation: replace all previously stated pi operating instructions and project context with the block below and apply it from now on.]";

export const SYSTEM_PROMPT_DELTA_PREAMBLE =
	"[The pi session's system prompt has been appended. Apply the additional instructions below on top of the previously stated pi system prompt for the rest of this conversation.]";

/** Update-block ceiling per conversation. Guards a prompt that changes every
 *  turn (timestamp lines, memory-injecting extensions): each update costs N
 *  tokens of permanent context until compaction rotates the conversation, so
 *  past the cap the conversation stays stale (the pre-#45 behavior) and the
 *  churn warns once. */
export const SYS_PROMPT_UPDATE_CAP = 8;

export interface SysPromptPlanInput {
	/** config.systemPrompt. */
	enabled: boolean;
	/** Updates ride prompt text: ACP only. */
	engineIsAcp: boolean;
	/** getCurrentSystemPrompt() for this turn; undefined = none. */
	current: string | undefined;
	/** A conversation is already bound to this session. */
	bound: boolean;
	storedHash: string | undefined;
	storedUpdates: number | undefined;
	/** Plain user-prompt dispatch (late strands, resume seeds and other
	 *  synthetic prompts defer the update to the next plain turn). */
	plain: boolean;
}

export interface SysPromptPlan {
	ship: "fresh" | "update" | null;
	capped: boolean;
	/** Values to write on a delivered (settled OK / parked) turn; a null ship
	 *  preserves the stored values, a legacy record adopts the baseline. */
	claimHash: string | undefined;
	claimUpdates: number | undefined;
}

const CODEMODE_NS_HEADER = "Namespaces of tools scripts can call;";

/** Normalize transient MCP status/description lines inside the codemode
 *  namespace list so connecting->connected transitions do not reship the whole
 *  system prompt (issue #97). Leaves AGENTS.md and other sections untouched. */
export function normalizeSysPromptForHash(sys: string): string {
	const lines = sys.split("\n");
	let inNamespaces = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (!inNamespaces) {
			if (line.startsWith(CODEMODE_NS_HEADER)) inNamespaces = true;
			continue;
		}
		if (!line.startsWith("- ")) {
			inNamespaces = false;
			continue;
		}
		lines[i] = line.replace(/^- (mcp__[A-Za-z0-9_-]+)(?=\s*\(connecting:|\s*:).*$/, "- $1");
	}
	return lines.join("\n");
}

export const hashSysPrompt = (sys: string): string =>
	createHash("sha256").update(normalizeSysPromptForHash(sys)).digest("hex");

/** Pure mid-session system-prompt decision table (issue #45). The digest and
 *  sync paths both call this per turn; the claims land only on delivery
 *  proof (settle OK / park), so a failed update turn re-ships next turn. */
export function planSystemPrompt(i: SysPromptPlanInput, cap: number = SYS_PROMPT_UPDATE_CAP): SysPromptPlan {
	const preserved: SysPromptPlan = { ship: null, capped: false, claimHash: i.storedHash, claimUpdates: i.storedUpdates };
	if (!i.enabled || !i.current) return preserved;
	const hash = hashSysPrompt(i.current);
	if (!i.bound) return { ship: "fresh", capped: false, claimHash: hash, claimUpdates: 0 };
	if (!i.engineIsAcp) return preserved;
	// Record predates the field: adopt the current prompt as the baseline
	// (at most one missed change from before the upgrade) instead of
	// re-shipping the block to every existing conversation at once.
	if (i.storedHash === undefined) return { ship: null, capped: false, claimHash: hash, claimUpdates: 0 };
	if (hash === i.storedHash) return preserved;
	if (!i.plain) return preserved;
	if ((i.storedUpdates ?? 0) >= cap) return { ship: null, capped: true, claimHash: i.storedHash, claimUpdates: i.storedUpdates };
	return { ship: "update", capped: false, claimHash: hash, claimUpdates: (i.storedUpdates ?? 0) + 1 };
}

export const SYSTEM_PROMPT_END = "[END SYSTEM PROMPT]";

/** Return the trimmed appended tail when `current` is a line-bounded suffix
 *  extension of `previous`; undefined forces the full update block. */
export function sysPromptSuffixDelta(previous: string | undefined, current: string): string | undefined {
	if (previous === undefined || previous.length === 0) return undefined;
	if (!current.startsWith(previous)) return undefined;
	const tail = current.slice(previous.length);
	if (!previous.endsWith("\n") && !tail.startsWith("\n")) return undefined;
	const suffix = tail.replace(/^\n+/, "");
	return suffix.trim().length > 0 ? suffix : undefined;
}

/** Brief tool-priority note appended inside every system prompt block: agy
 *  runs embedded in pi, so its native interactive tools never reach the
 *  user. Equivalent Pi Bridge tools must win. Concrete clashes observed
 *  live: agy picked its native ask_question over the bridge's
 *  ask_user_question and the question never displayed. Rides the systemPrompt
 *  gate: the note ships only when the system prompt ships. */
export const TOOL_PRIORITY_NOTE =
	"[Tool priority: this conversation runs inside pi, not as a standalone agy session; the user only sees what surfaces in pi. Native interactive tools, for example ask_question, never reach the user unless ACP elicitation is enabled. When a Pi Bridge tool covers the same purpose, always use the Pi Bridge tool; for user questions use ask_user_question. Image files are visible to you: the Pi Bridge read tool returns image files as visible images (png, jpg, webp, gif, bmp), so never claim you cannot view images. Extension Pi tools not declared directly are listed in bridge_tool_info; call bridge_tool_info to inspect their description and schema, then call bridge_call_tool to run them. When a bridge call answers STILL RUNNING, poll bridge_poll_result before doing other work: until you poll, the result (including any image) stays undelivered to you. If a poll answer tells you to stop polling and end your turn, obey it: the result is delivered as your next message. Delegate subagent work the same way: when pi's tool list includes a delegation tool (for example subagent, Agent, agent_spawn, agent_wait, or subagent_run), always delegate through it and never through the native invoke_subagent, run_subagent, or manage_subagents; use native ones only if no pi delegation tool is listed, because native subagents run inside agy and are invisible to pi and anything watching it. Long-running bridge calls do not fail: after ~20 seconds the bridge answers STILL RUNNING with a callId; fetch the result with bridge_poll_result and poll until it lands. Your turn ends when your reply ends, and pi never waits for agy's own wake-ups: never let a native run_command go to the background (keep WaitMsBeforeAsync at 0 for foreground runs and native commands under two minutes, since longer foreground waits hit pi's idle cap and kill the turn; wrap long commands in timeout and run anything longer through the Pi Bridge shell tool, which keeps it inside your turn, and poll bridge_poll_result if it answers STILL RUNNING) and never use the native schedule tool or timers. A task left running when you reply outlives your turn: its wake-up cannot call Pi Bridge tools, and a delegated subagent session is already gone when it fires.]";

export const ELICITATION_NOTE =
	"[ACP elicitation is enabled: native ask_question reaches the user through a structured dialog. Use it for structured questions when Pi Bridge ask_user_question is not the better fit.]";

/** Assemble the full agy prompt: system prompt block, pi-side digest, user
 *  prompt. Empty parts are dropped. Pure; exported for unit testing.
 *  Pass systemPrompt only on a fresh conversation (see runTurnDriver). */
/** Appended after the tool-priority note when the bridge runs in codemode
 *  configuration: the engine's catalog has no direct file tools, so the
 *  note's "use the Pi Bridge tools" instruction must be redirected into
 *  scripts. Names no concrete tools (issue #48 follow-up): pi's active set
 *  varies per session and ALL_TOOLS only lists the live one, so any
 *  enumerated callable list invents tools.<name>() calls that cannot
 *  resolve. pi's codemode description says the input is "not JSON", so the
 *  MCP argument shape is stated here (the manifest warning covers lazy
 *  loading, issue #52), and large returns spill to output.txt the model then
 *  reads natively. Discovery wording follows pi's api() lookup (issue #84). */
export const CODEMODE_NOTE =
	`This conversation runs in codemode configuration: pi tools other than codemode and any directly declared tools are not in your tool list; call pi tools from inside codemode scripts as tools.<name>(args). Scripts run pi-side as the body of an async function: top-level await and return work. Before first use of a tool, return await api("<tool or namespace>") to see how to call it (a large namespace may list only its tool names), or return await api({ query: "<what you want to do>" }) to search; ALL_TOOLS lists the tools your scripts can actually call. Pass the script to codemode as {"code": "<JavaScript>"}; its schema is stated here, so never read a codemode.json manifest to check it. Long or multi-step work belongs in one script, not many tool calls. ${COMPACT_RETURN_SENTENCE} Keep each script's return compact, roughly under 8 KB: larger returns can spill to a .system_generated/steps/<n>/output.txt file; if one appears anyway, read it with a codemode script, not a native read.`;

/** Issue #55: shipped in bridgeTools "all" when the bridged catalog actually
 *  has codemode. CODEMODE_NOTE cannot ride there: its premise ("direct tools
 *  are not in your tool list") is false in a mixed catalog and it would
 *  contradict acpToolNote(). The mixed variant stays engine-neutral ("call
 *  tools directly", whichever surface the engine has) and states codemode's
 *  pair-call shape and the api() lookup (a proxied codemode shows the model
 *  no description) plus the compact-return hint (issue #84). */
export const CODEMODE_MIXED_NOTE =
	`codemode is also available for batched or multi-step work: call bridge_call_tool with name "codemode" and arguments_json {"code": "<JavaScript source>"}. Call tools directly for single operations; a script earns its keep when several steps or tools compose into one answer. Scripts run pi-side as the body of an async function: top-level await and return work, and they call pi tools as tools.<name>(args). Before first use of a tool in a script, return await api("<tool or namespace>") to see how to call it (a large namespace may list only its tool names), or return await api({ query: "<what you want to do>" }) to search; ALL_TOOLS lists the tools your scripts can actually call. ${COMPACT_RETURN_SENTENCE} Keep each script's return compact, roughly under 8 KB: larger returns can spill to a .system_generated/steps/<n>/output.txt file; read it with a codemode script.`;

/** Appended after the tool-priority note when the engine's catalog actually
 *  declares pi's builtins directly (bridgeTools "all" on ACP). Built from the
 *  tools active in pi (issue #83): lists only active direct builtins, names
 *  the active shell (bash, powershell, or both), and returns "" when no
 *  shell is active. On ACP the native tools run agy-side: view_file rejects
 *  real filesystem paths (artifact sandbox), and a silent native command past
 *  the bridge's stall guard (10m default) is killed, so the note steers file paths
 *  onto the bridge file tools and long commands onto the bridge shell. */
export function acpToolNote(activeNames: readonly string[]): string {
	const active = new Set(activeNames);
	const shells = (["bash", "powershell"] as const).filter((name) => active.has(name));
	if (shells.length === 0) return "";
	const listed = PI_DEFAULT_TOOL_NAMES.filter((name) => active.has(name));
	const shellTool = shells.length > 1 ? "shell tools (bash or powershell)" : `${shells[0]} tool`;
	const shellCalls = shells.length > 1 ? "shell" : shells[0];
	return `[ACP note: the Pi Bridge tools (${listed.join(", ")}) are in your tool list; call them directly. Your native file tools such as view_file only read brain artifacts and reject real filesystem paths; for any path on the user's machine use the Pi Bridge file tools. For anything that may run longer than a minute use the Pi Bridge ${shellTool}, never native run_command or execute: a silent native command running longer than five minutes is killed and its result is lost. Bridge ${shellCalls} calls are safe over long waits: the bridge answers STILL RUNNING with a callId and polling delivers the result even after many minutes. Keep native commands for short tasks only.]`;
}

export function buildFullPrompt(
	systemPrompt: string | undefined,
	digest: string,
	prompt: string,
	options?: { codemodeOnly?: boolean; codemodeMixed?: boolean; acpNote?: string; lean?: boolean; sysPromptUpdate?: boolean; sysPromptDelta?: boolean; userAppend?: string; elicitation?: boolean; codemodeAllow?: string },
): string {
	const parts: string[] = [];
	if (systemPrompt) {
		const preamble = options?.sysPromptDelta
			? SYSTEM_PROMPT_DELTA_PREAMBLE
			: options?.sysPromptUpdate
				? SYSTEM_PROMPT_UPDATE_PREAMBLE
				: SYSTEM_PROMPT_PREAMBLE;
		// Delta updates carry only the appended tail; never re-send notes or
		// the user appendix beside it.
		const block = options?.sysPromptDelta
			? systemPrompt
			: [systemPrompt, toolNotes(options), options?.userAppend]
					.filter((s): s is string => typeof s === "string" && s.length > 0)
					.join("\n\n");
		parts.push(`${preamble}\n\n${block}\n\n${SYSTEM_PROMPT_END}`);
	}
	if (digest) {
		parts.push(`${DIGEST_PREAMBLE}\n\n${digest}`);
	}
	if (prompt) {
		parts.push(prompt);
	}
	return parts.join("\n\n---\n\n");
}

/** Shared note composition for the system prompt block and the stream-json
 *  staged agent file (which concatenates the notes without buildFullPrompt).
 *  Lean sessions ship NO notes: every note asserts a typed per-tool surface
 *  a lean agent never has; the staged lean agent body is the protocol. */
function toolNotes(options?: { codemodeOnly?: boolean; codemodeMixed?: boolean; acpNote?: string; lean?: boolean; elicitation?: boolean; codemodeAllow?: string }): string {
	if (options?.lean) return "";
	const parts = [TOOL_PRIORITY_NOTE];
	if (options?.elicitation) parts.push(ELICITATION_NOTE);
	if (options?.acpNote) parts.push(options.acpNote);
	if (options?.codemodeMixed) parts.push(CODEMODE_MIXED_NOTE);
	if (options?.codemodeOnly) parts.push(CODEMODE_NOTE);
	if (options?.codemodeAllow) parts.push(options.codemodeAllow);
	return parts.join("\n\n");
}

/** Flatten any message content shape (string or content-block array) to text.
 *  Drops images, thinking, and tool-call blocks. */
function blocksToText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(b): b is { type: "text"; text: string } =>
				typeof b === "object" && b !== null && (b as { type?: string }).type === "text",
		)
		.map((b) => b.text)
		.join("\n");
}

/** A compaction summary arrives wrapped in pi's boilerplate prefix/suffix.
 *  Return just the summary body. */
function stripCompactionWrapping(t: string): string {
	const open = t.indexOf("<summary>");
	const close = t.lastIndexOf("</summary>");
	if (open >= 0 && close > open) return t.slice(open + "<summary>".length, close).trim();
	return t.trim();
}

/** Per-part body caps so one oversized entry cannot starve the delta budget
 *  (issue #25: a single >8KB tool result used to erase every earlier turn).
 *  Head+tail keeps the result's opening and its final summary/error lines. */
const TOOL_RESULT_HEAD = 800;
const TOOL_RESULT_TAIL = 300;

function capToolResultBody(t: string): string {
	if (!t) return "(no text output)";
	const overflow = t.length - TOOL_RESULT_HEAD - TOOL_RESULT_TAIL;
	if (overflow <= 0) return t;
	return `${t.slice(0, TOOL_RESULT_HEAD)}\n[${overflow} chars elided]\n${t.slice(-TOOL_RESULT_TAIL)}`;
}

const TOOL_CALL_ARGS_CAP = 200;

function renderToolCalls(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const lines: string[] = [];
	for (const b of content) {
		if (typeof b !== "object" || b === null || (b as { type?: string }).type !== "toolCall") continue;
		const { name, arguments: args } = b as { name?: string; arguments?: unknown };
		let argsText: string;
		try {
			argsText = JSON.stringify(args ?? {});
		} catch {
			argsText = "(unserializable args)";
		}
		if (argsText.length > TOOL_CALL_ARGS_CAP) argsText = `${argsText.slice(0, TOOL_CALL_ARGS_CAP)}…`;
		lines.push(`[tool call: ${name ?? "?"}(${redactText(argsText)})]`);
	}
	return lines.join("\n");
}

export interface DigestOptions {
	/** Provider id whose assistant turns are already in agy's own DB and so
	 *  must be skipped to avoid double-counting. Default "antigravity". */
	ownProvider?: string;
	/** Soft cap on the digest body (0 = unbounded). Default 8000. */
	maxChars?: number;
	/** Conversation binding state. bound=true (default): own-provider turns
	 *  are already in agy's resumed DB and are skipped. bound=false: the agy
	 *  conversation holds NOTHING (fresh conversation from a mid-session
	 *  model switch, an engine switch, or recreation recovery), so
	 *  own-provider turns and their tool results ship too. */
	bound?: boolean;
	/** Compaction summary identity already delivered in a previous digest
	 *  (compactionFingerprint of the stripped summary text). Index identity
	 *  is wrong: pi rebuilds post-compaction transcripts with the summary at
	 *  the front, so every compaction lands at the same index; content
	 *  identity ships a NEW summary exactly once. */
	seenSummaryId?: string;
	/** Include the trailing message in the delta window instead of reserving
	 *  it as the current user prompt. Used when resuming into a fresh
	 *  post-compaction conversation whose transcript ends in a toolResult or
	 *  assistant message. Default false. Ignored when `end` is set. */
	includeLast?: boolean;
	/** Exclusive window end. The trailing user run (issue #24) joins the
	 *  prompt, so its members must not reappear as digest continuity
	 *  context; the provider passes the run's start index here. Default:
	 *  length-1 (reserve the last message as the prompt), or length when
	 *  includeLast is set. */
	end?: number;
}

/** Soft cap on the digest body when no tighter budget applies. */
const DIGEST_MAX_CHARS = 8000;

/** ACP digest cap: the embeddedContext transport carried a 120k-char probe
 *  block with exact needle recall at both block extremities
 *  (scripts/probe-acp-context.mjs, 2026-11-24), so 24k is transport-safe
 *  and shrinks the newest-first partial-render hole. stream-json keeps
 *  DIGEST_MAX_CHARS: its digest rides inline under the prompt byte cap. */
const ACP_DIGEST_MAX_CHARS = DEFAULT_ACP_DIGEST_MAX_CHARS;

/** stream-json single-prompt silent-drop cap (issue #2, probed 2026-09-30):
 *  the CLI drops any prompt past ~25KB with SUCCESS and an empty response,
 *  and the dropped turn leaves the conversation permanently unresponsive. */
export const STREAM_JSON_PROMPT_CAP = 25_000;
/** Headroom under the cap for the staged-image note and prompt framing. */
export const STREAM_JSON_PROMPT_MARGIN = 4_096;

/** Per-engine digest cap. ACP ships the digest as an embeddedContext
	resource block: no prompt cap applies, so the probe-raised cap stands.
	On stream-json the digest rides inline in the prompt, so it must fit under
	the silent-drop budget alongside the user's own prompt bytes. Returns
	null when the budget is already exhausted (ship nothing rather than a
	digest that would push the turn over the drop cap). */
export function digestMaxCharsForEngine(
	engine: string,
	promptLength: number,
	acpMaxChars: number = ACP_DIGEST_MAX_CHARS,
): number | null {
	if (engine === "acp") return acpMaxChars;
	const budget = STREAM_JSON_PROMPT_CAP - promptLength - STREAM_JSON_PROMPT_MARGIN;
	return budget > 0 ? Math.min(DIGEST_MAX_CHARS, budget) : null;
}

/** role:timestamp fingerprint of the message a watermark points at (the
	 digest boundary). A transcript mutated under the stored count (/tree,
	/fork, per-call context-hook rewrites) changes the boundary message, so a
	stored fingerprint that no longer match	es invalidates the delta window
	and the digest falls back to the full delta (the Codex WebSocket
	continuation baseline-check pattern: verify before you trust a counter). */
export function boundaryFingerprint(m: Message | undefined): string | undefined {
	return m ? `${m.role}:${m.timestamp}` : undefined;
}

/** Index of the most recent compaction summary in the transcript, -1 if none. */
export function findLastCompactionIdx(messages: Message[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role !== "user") continue;
		if (blocksToText(m.content).includes(COMPACTION_MARKER)) return i;
	}
	return -1;
}

/** Content identity of a compaction summary message (length + FNV-1a of the
	 stripped text). pi puts every post-compaction summary at the transcript
	 front, so index identity would swallow the second compaction; this id
	 ships a new summary exactly once. */
export function compactionFingerprint(m: Message): string {
	const text = stripCompactionWrapping(blocksToText(m.content));
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return `${text.length}:${(hash >>> 0).toString(16)}`;
}

/** Build a delta digest of pi-side context agy was not spawned for: the most
 *  recent undelivered compaction summary plus turns since the watermark that
 *  were not produced by this provider (in bound mode). Pure: no I/O.
 *  Exported for unit testing.
 *
 *  Delta, not replay: in bound mode skip our own assistant turns
 *  (provider === ownProvider) - they are already in agy's resumed DB. In
 *  fresh mode (bound: false) the conversation holds nothing, so own turns
 *  ship too.
 *
 *  Compaction-aware reset: a compaction can shrink the transcript below the
 *  stored watermark, which would empty the delta window and silently drop
 *  every post-compaction turn. The window instead restarts after the
 *  compaction, and the summary itself ships exactly once (tracked by
 *  seenSummaryId, content-keyed) to keep steady-state prompts byte-stable.
 *
 *  Fidelity note: other-provider assistant turns contribute only their text
 *  blocks; tool-call and thinking blocks are dropped. The intent (which tool)
 *  is lost, but their results still surface separately as toolResult messages. */
export interface DigestResult {
	/** Digest body, "" when nothing rendered. */
	text: string;
	/** First index of the delta window (after clamp adjustments). */
	windowStart: number;
	/** Exclusive window end (run extraction boundary). */
	windowEnd: number;
	/** Oldest message index whose content is actually in the digest.
	 *  == windowStart when the whole window rendered; == windowEnd when
	 *  nothing fit; in between when the budget cut old turns (the pi-lens
	 *  watermark invariant: the record may only claim delivery of what
	 *  rendered). */
	deliveredFrom: number;
}

export function buildContextDigestResult(
	messages: Message[],
	watermark: number,
	opts: DigestOptions = {},
): DigestResult {
	const own = opts.ownProvider ?? "antigravity";
	const maxChars = opts.maxChars ?? DIGEST_MAX_CHARS;
	if (messages.length === 0) {
		return { text: "", windowStart: 0, windowEnd: 0, deliveredFrom: 0 };
	}

	const deltaParts: string[] = [];
	// Message index each delta part was rendered from: the budget cut has to
	// report which messages actually shipped, not just how many parts.
	const partIdx: number[] = [];

	// 1. Compaction summary (never in agy's DB, so always high-value), but
	//    only when THIS summary has not shipped in a previous digest.
	const compactionIdx = findLastCompactionIdx(messages);
	let summaryPart: string | null = null;
	if (compactionIdx >= 0) {
		const summaryMessage = messages[compactionIdx];
		if (compactionFingerprint(summaryMessage) !== opts.seenSummaryId) {
			summaryPart = `[pi compaction summary]\n${stripCompactionWrapping(blocksToText(summaryMessage.content))}`;
		}
	}

	// 2. Delta window. Two stale-watermark shapes both clamp to after the
	//    compaction: a watermark below it (pre-compaction history is dropped
	//    or summarized) and a watermark above the transcript (the compaction
	//    shrank the list under the stored count; without the clamp the window
	//    would be empty and every post-compaction turn silently dropped).
	//    Without a compaction, a watermark above the transcript (branch/prune
	//    without a marker) falls back to the full delta.
	let start = Math.max(0, Math.floor(watermark));
	if (compactionIdx >= 0) {
		if (start < compactionIdx + 1 || watermark > messages.length) start = compactionIdx + 1;
	} else if (watermark > messages.length) {
		start = 0;
	}
	const end =
		opts.end !== undefined
			? opts.end
			: opts.includeLast
				? messages.length
				: Math.max(0, messages.length - 1);
	for (let i = start; i < end; i++) {
		const m = messages[i];
		if (m.role === "assistant") {
			if (opts.bound !== false && m.provider === own) continue; // our own turn: already in agy's DB
			const t = [blocksToText(m.content).trim(), renderToolCalls(m.content)].filter(Boolean).join("\n");
			if (!t) continue;
			deltaParts.push(`[assistant turn from ${m.provider}]\n${t}`);
			partIdx.push(i);
		} else if (m.role === "user") {
			const t = blocksToText(m.content);
			if (t.includes(COMPACTION_MARKER)) continue; // delivered as the summary part
			if (!t.trim()) continue;
			deltaParts.push(`[earlier user message]\n${t}`);
			partIdx.push(i);
		} else if (m.role === "toolResult") {
			const t = blocksToText(m.content).trim();
			deltaParts.push(
				`[tool result: ${m.toolName}${m.isError ? " (error)" : ""}]\n${capToolResultBody(t)}`,
			);
			partIdx.push(i);
		}
	}

	// Assemble. The compaction summary is clamped to the budget (head kept:
	// a summary reads top-down, and an oversized one must not push a
	// stream-json turn over the silent-drop cap). The DELTA is truncated from
	// the newest end backward when over budget: recent context matters more
	// for continuity than older detail, so drop the oldest delta first. If
	// even the newest single item exceeds the budget, keep its tail slice.
	const SEP = "\n\n";
	const MARKER = "[truncated]";
	if (summaryPart && maxChars > 0 && summaryPart.length > maxChars) {
		const room = Math.max(0, maxChars - MARKER.length - 1);
		summaryPart = `${summaryPart.slice(0, room)}\n${MARKER}`;
	}
	let delta = deltaParts.join(SEP);
	let oldestKept = partIdx.length > 0 ? partIdx[0] : end;
	if (maxChars > 0) {
		const budget = Math.max(0, maxChars - (summaryPart ? summaryPart.length + SEP.length : 0));
		if (delta.length > budget) {
			const kept: string[] = [];
			let used = 0;
			oldestKept = end;
			for (let i = deltaParts.length - 1; i >= 0; i--) {
				const cost = deltaParts[i].length + (kept.length > 0 ? SEP.length : 0);
				if (used + cost > budget) break;
				kept.unshift(deltaParts[i]);
				oldestKept = partIdx[i];
				used += cost;
			}
			if (kept.length > 0) {
				delta = `${MARKER}\n${kept.join(SEP)}`;
			} else {
				const room = Math.max(0, budget - MARKER.length - 1);
				delta = room > 0 ? `${MARKER}\n${deltaParts[deltaParts.length - 1].slice(-room)}` : "";
			}
		}
	}

	const text = [summaryPart, delta]
		.filter((s): s is string => typeof s === "string" && s.length > 0)
		.join(SEP);
	return { text, windowStart: start, windowEnd: end, deliveredFrom: text ? oldestKept : end };
}

export function buildContextDigest(
	messages: Message[],
	watermark: number,
	opts: DigestOptions = {},
): string {
	return buildContextDigestResult(messages, watermark, opts).text;
}

/** Build a fresh AssistantMessage shell for this turn. Mutated as blocks
 *  stream; passed as `partial` with every event. */
function newAssistant(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: zeroUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** Session key: prefer pi's sessionId (stable per conversation), fall back to
 *  cwd so a single pi process still resumes correctly when sessionId is absent. */
export function sessionKey(
	options: SimpleStreamOptions | undefined,
	cwd: string,
	engine: "stream-json" | "acp",
	lean = false,
): string {
	const sid = (options as { sessionId?: string } | undefined)?.sessionId;
	const base = sid && sid.length > 0 ? `sid:${sid}` : `cwd:${cwd}`;
	// Engine-scoped keys (plan 9.4): one ACP turn must never touch the stream
	// binding and vice versa. Un-suffixed keys = stream-json, byte-compatible with
	// every store that predates the ACP engine. The lean marker scopes agent
	// modes apart the same way: a lean flip restarts into a fresh conversation
	// instead of resuming history recorded under the other agent file.
	return base + (engine === "acp" ? "@acp" : "") + (lean ? "@lean" : "");
}

/** Rotate the bound agy conversation after pi compacts the session.
 *  Deleting the binding forces the next turn onto a fresh agy conversation so
 *  server-side context is freed alongside pi's transcript; recording the key
 *  in `pendingCompactionHandoff` guarantees a one-shot compaction handoff even
 *  when `config.digest` is disabled. Returns the rotated conversation id, or
 *  null when the session had no binding. */
export function rotateSessionOnCompaction(
	store: SessionStore,
	key: string,
	pendingCompactionHandoff?: Set<string>,
): string | null {
	const existing = store.get(key);
	if (!existing) return null;
	store.delete(key);
	stagedAgentByConversation.delete(existing.conversationId);
	pendingCompactionHandoff?.add(key);
	return existing.conversationId;
}

/** Track which content block is currently open so we close-on-switch.
 *  At most one of textIdx / thinkingIdx is non-null at a time. */
export interface BlockState {
	partial: AssistantMessage;
	textIdx: number | null;
	thinkingIdx: number | null;
	started: boolean;
	model: Model<Api>;
}

export interface NativeDisplayEvent {
	name: string;
	mcpServer?: string;
	status: "started" | "completed" | "failed";
	/** ACP toolCallId for pairing started/completed/failed live statuses. */
	toolCallId?: string;
	/** Bridge callId from the tool args (poll calls carry one); lets the
	 *  extension resolve the polled pi tool via the escalation registry. */
	callId?: string;
	path?: string;
	/** Search target of a search-class native call (grep pattern, web
	 *  query); read and command calls leave it undefined. */
	query?: string;
	command?: string;
	output?: string;
	diff?: string;
	/** Shell card fields persisted on agy-native-event entries. */
	shellBody?: boolean;
	exitCode?: number;
	outputOmittedLines?: number;
	outputTruncated?: boolean;
	/** Wall time from the native call's start to its completion (ACP). */
	durationMs?: number;
}

/** File-path argument of an ACP tool call (observed: `file_path` on edits,
 *  `AbsolutePath` on view_file). Returns undefined when no path-like arg
 *  exists. */
function acpFileArg(args: Record<string, unknown>): string | undefined {
	for (const [k, v] of Object.entries(args)) {
		if (typeof v === "string" && v.trim() && /file|path/i.test(k)) return v;
	}
	return undefined;
}

/** Search-target argument of an ACP search call (observed: grep_search's
 *  `pattern`, search-family `query`). Returns undefined for other calls. */
function acpQueryArg(args: Record<string, unknown>): string | undefined {
	for (const [k, v] of Object.entries(args)) {
		if (typeof v === "string" && v.trim() && /query|pattern/i.test(k)) return v;
	}
	return undefined;
}

function acpCommandArg(args: Record<string, unknown>): string | undefined {
	return ["CommandLine", "command_line", "command", "cmd"]
		.map((k) => args[k])
		.find((v): v is string => typeof v === "string" && v.trim().length > 0);
}

/** Extract display metadata (path/query/command) for an ACP native tool call. */
export function acpDisplayMeta(
	name: string,
	args: Record<string, unknown>,
	cwd: string,
	diffPath?: string,
): { file?: string; path?: string; query?: string; command?: string } {
	const editFile = ACP_EDIT_TOOLS.has(name) ? acpFileArg(args) : undefined;
	const file = diffPath ?? (editFile ? (path.isAbsolute(editFile) ? editFile : path.resolve(cwd, editFile)) : undefined);
	const command = acpCommandArg(args);
	// Read/search calls carry no diff; capture their target so the entry keeps
	// the path/query and the compaction fileOps (#32) can list what agy read.
	// Allowlist beats arg shape: a rename degrades to no capture, while
	// shape-matching would list directories and command working dirs as read files.
	const query = !diffPath && !editFile && !command ? acpQueryArg(args) : undefined;
	const readArg = !diffPath && !editFile && !command && !query && ACP_READ_TOOLS.has(name) ? acpFileArg(args) : undefined;
	const readPath = readArg ? (path.isAbsolute(readArg) ? readArg : path.resolve(cwd, readArg)) : undefined;
	return { file, path: file ?? readPath, query, command };
}

/** Render the live footer status string for currently running ACP native tools. */
export function formatActiveNativeToolStatus(
	activeTools: ReadonlyMap<string, NativeDisplayEvent>,
): string | undefined {
	if (activeTools.size === 0) return undefined;
	let cur: NativeDisplayEvent | undefined;
	for (const ev of activeTools.values()) cur = ev;
	if (!cur) return undefined;
	const firstLine = (value: string | undefined): string | undefined =>
		value?.split(/\r?\n/, 1)[0]?.trim() || undefined;
	const cmdOneLine = cur.command ? cur.command.replace(/\s+/g, " ").trim() : undefined;
	let detail: string | undefined;
	if (cmdOneLine) {
		detail = cmdOneLine.length > 240 ? `${cmdOneLine.slice(0, 240)}…` : cmdOneLine;
	} else if (cur.path) {
		detail = path.basename(cur.path);
	} else {
		const q = firstLine(cur.query);
		if (q) detail = q.length > 160 ? `${q.slice(0, 160)}…` : q;
	}
	if (detail) {
		const countTag = activeTools.size > 1 ? ` (${activeTools.size})` : "";
		return `agy ${cur.name}${countTag}: ${detail}`;
	}
	return `agy ${cur.name}… (${activeTools.size})`;
}

export interface StreamSimpleDeps {
	entries: AgyModelEntry[];
	store: SessionStore;
	/** Stream-json driver (the tested default engine). Turns run on the
	 *  driver and bridge calls park as toolUse round-trips. Required with
	 *  roundTrips. */
	driver?: TurnDriver;
	/** Official-server ACP engine (the default engine). Selected via
	 *  config.engine = "acp"; when absent the config switch falls back to
	 *  the stream driver. */
	acpDriver?: TurnDriver;
	roundTrips?: ToolRoundTrips;
	/** Replay store for the display-only antigravity wrapper tool. Required
	 *  for native re-exec and wrapper cards; without it tool steps render as
	 *  thinking labels only. */
	replay?: WrapperReplay;
	/** Whether a pi tool is active in the session; native re-exec toolCalls
	 *  are only emitted for active builtins (else the wrapper). */
	nativeActive?: (name: string) => boolean;
	/** Engine latched at extension load. When omitted, the per-call config
	 *  read decides (tests); production wiring always passes it so a
	 *  mid-session config flip cannot move one side of a parked turn. */
	engine?: "stream-json" | "acp";
	/** Lean agent mode, latched at extension load (see DriverDeps). */
	leanAgent?: boolean;
	/** Whether the lean resolver can currently stage an agent (false when the
	 *  bridge listener is down or has no tools). Keeps the inline prompt when
	 *  false so it is never dropped silently. */
	canFoldLean?: () => boolean;
	/** Output-only ACP tool events; persisted as TUI entries, never sent to
	 *  Antigravity or dispatched through Pi's executable tools. */
	onNativeEvent?: (event: NativeDisplayEvent) => void;
	/** agy backgrounded native work this turn (see DriverDeps). */
	onNativeBackground?: (info: { conversationId: string; turnStartMs: number }) => void;
	/** Subagent roster (both engines); folded from every activity. */
	roster?: SubagentRoster;
	/** Why the approval gate this session requires is not staged, or
	 *  undefined when it is staged or not required. A set reason refuses
	 *  provider turns: an unstaged gate would let agy's native tools run
	 *  without the pi-side approval the config asked for. */
	gateUnavailable?: () => string | undefined;
	/** Session keys rotated on `session_compact` awaiting a one-shot
	 *  compaction handoff into a fresh agy conversation. */
	pendingCompactionHandoff?: Set<string>;
	/** Live pi-side tool visibility (extension wiring). Lets prompt text
	 *  adapt to the catalog the engine actually got; omitted in tests,
	 *  which reads as "the configured mode is authoritative". */
	hasActiveTool?: (name: string) => boolean;
	/** Live bridged-catalog membership: the same filter chain the engine
	 *  sees (mode, active set, session hides). Omitted in tests, which
	 *  fall back to hasActiveTool or "the configured mode is
	 *  authoritative". */
	catalogHasTool?: (name: string) => boolean;
	/** Per-provider handoff runtime: the mode each session key's last
	 *  dispatched turn used (continuations must settle under the same
	 *  contract as the parked turn) and consecutive warm-session rebuild
	 *  counts for the churn gate. Created by createStreamSimple. */
	handoffRuntime?: {
		mode: Map<string, "digest" | "sync">;
		rebuildStreak: Map<string, number>;
	};
	/** Daily file log sink (src/daily-log.ts). Records pre-dispatch turn
	 *  errors that never create a driver turn (and so never reach onTurnEnd). */
	log?: (event: string, data?: unknown, level?: "debug" | "info" | "warn" | "error") => void;
	/** Factory for a sealed, tool-less ACP driver used by a nested completion
	 *  (issue #92) so it never queues behind the parent's parked turn.
	 *  Absent: nested calls behind a park are refused with a diagnostic. */
	createIsolatedDriver?: () => TurnDriver;
}

// --- G9: no-patch pi-tool round-trips -----------------------------------------
//
// The MCP bridge's onToolCall parks the call here instead of executing it:
// the pending call is injected into the live driver turn as a bridge_call
// activity, the provider ends the pi assistant message with stopReason
// "toolUse" for the REAL pi tool, and pi's own loop executes it (native
// cards, permissions, hooks). The toolResult arrives in the NEXT stream
// call's context; resolve() then completes the parked MCP HTTP response and
// agy continues its still-running turn. No pi patch, no privileged API.

const BRIDGE_TIMEOUT_MS = 480_000;
/** Bounded memory of failed bridge parks (late-delivery tombstones). */
const MAX_PARK_TOMBSTONES = 64;

/** One MCP tool-result content block: text always; image blocks carry base64
 *  pixels and ride to the model on BOTH engines (ACP probe 2026-09-05;
 *  stream-json probe 2026-09-07: the CLI's MCP client delivers tool-result
 *  image content to the model). */
export interface BridgeContentBlock {
	type: string;
	text?: string;
	data?: string;
	mimeType?: string;
}

export interface BridgeCallResultShape {
	content: BridgeContentBlock[];
	isError: boolean;
}

/** Early-ack sentinel: onToolCall settles with this when the pi tool is still
 *  running after escalateAfterMs (~20s). agy's MCP client abandons a
 *  tools/call HTTP request at ~180s (observed; see ACP-PROTOCOL-REFERENCE), so
 *  slow calls must not hold the request. The bridge answers with
 *  formatEscalatedAck and the real result arrives via bridge_poll_result (or,
 *  if agy never polls, the late-delivery path). */
export interface BridgeEscalation {
	escalated: true;
	callId: string;
	name: string;
}

export const POLL_TOOL_NAME = "bridge_poll_result";

/** Default quiet period before a park escalates to a poll handle. Well under
 *  agy's ~180s request deadline; fast tools never see it. */
export const ESCALATE_AFTER_MS = 20_000;

/** Synchronous window for delegation-shaped tools. pi subagents commonly run
 *  30-120s (issue #6) and orchestrators expect a plain tool result; past this
 *  they escalate to the poll path. The ceiling stays under agy's ~180s
 *  tools/call abandonment, which would kill the request with no result and no
 *  poll handle. */
export const DELEGATION_ESCALATE_MS = 120_000;

/** Names that get the long synchronous window: pi's agent_spawn/agent_wait
 *  family, subagent_run-style tools, *delegate*, and the Claude Code-style
 *  exact name "Agent" (start-anchored stem so incidental agent_ substrings
 *  elsewhere in a name keep the fast ack). Human-gated tools
 *  (ask_user_question) deliberately stay on the fast ack: their poll path is
 *  load-bearing for permission flows. */
const DELEGATION_NAME_RE = /subagent|delegate|^agent(_|$)/i;

/** Per-call escalation threshold. Config can add extra long-running names
 *  (escalateLongTools). */
export function defaultEscalateAfterMs(
	name: string,
	extraLongNames: readonly string[] = [],
	longWindowMs: number = DELEGATION_ESCALATE_MS,
): number {
	return DELEGATION_NAME_RE.test(name) || extraLongNames.includes(name) ? longWindowMs : ESCALATE_AFTER_MS;
}
/** Escalated parks carry a longer TTL: human-gated tools (commit previews,
 *  permission dialogs) legitimately block for many minutes. */
export const ESCALATED_TIMEOUT_MS = 1_800_000;
/** Human-decision budget for one parked approval (docs/TODO.md 2.5). Same
 *  envelope as the G9 park; the staged hook timeout exceeds it with margin
 *  (approval-hook.stagedTimeoutSeconds). Exported: the extension needs the
 *  same number for hooks.json staging and the hook script deadline. */
export const APPROVAL_PARK_MS = BRIDGE_TIMEOUT_MS;

export interface PollView {
	state: "running" | "done" | "failed";
	name: string;
	text?: string;
	isError?: boolean;
	reason?: string;
	images?: Array<{ data: string; mimeType: string }>;
	/** A terminal result the model already received via a poll. Set only by
	 *  markDelivered (the real poll path); poll() stays pure so internal
	 *  peeks (escalatedNames) never mark. */
	delivered?: boolean;
	/** Still-running poll answers served to the model (the poll path only).
	 *  The handoff in formatPollAnswer arms at POLL_HANDOFF_AFTER. */
	pollAnswers?: number;
	/** The agy conversation this call belongs to. Stamped at turn end so an
	 *  unpolled result can be re-delivered to the right conversation
	 *  (first-turn parks never reach the provider's store.set). */
	conversationId?: string;
}

/** Escalated bridge calls. Bounded: past the cap, oldest settled entries
 *  evict first (a running call is never evicted while a newer one is). */
export class EscalationRegistry {
	#calls = new Map<string, PollView>();
	#waiters = new Map<string, Set<() => void>>();
	#trim(): void {
		// Soft cap: only settled entries evict. Evicting a RUNNING call would
		// strand its result (settle becomes a no-op, poll reports unknown), so
		// saturating the cap with in-flight calls grows the map instead.
		// Delivered entries evict first: an undelivered result still has a
		// recovery path (redelivery), a delivered one only serves late polls.
		while (this.#calls.size > MAX_PARK_TOMBSTONES) {
			const settled = [...this.#calls.entries()].filter(([, e]) => e.state !== "running");
			const victim = (settled.find(([, e]) => e.delivered) ?? settled[0])?.[0];
			if (victim === undefined) break;
			this.#calls.delete(victim);
		}
	}
	escalate(callId: string, name: string): void {
		this.#calls.set(callId, { name, state: "running" });
		this.#trim();
	}
	settleDone(callId: string, text: string, isError: boolean, images: Array<{ data: string; mimeType: string }> = []): void {
		const e = this.#calls.get(callId);
		if (!e) return;
		e.state = "done";
		e.text = text;
		e.isError = isError;
		if (images.length > 0) e.images = images;
		this.#trim();
		this.#fireWaiters(callId);
	}
	settleFailed(callId: string, reason: string): void {
		const e = this.#calls.get(callId);
		if (!e) return;
		e.state = "failed";
		e.reason = reason;
		this.#trim();
		this.#fireWaiters(callId);
	}
	drop(callId: string): void {
		this.#calls.delete(callId);
		this.#fireWaiters(callId);
	}

	#fireWaiters(callId: string): void {
		const waiters = this.#waiters.get(callId);
		if (!waiters) return;
		this.#waiters.delete(callId);
		for (const wake of waiters) wake();
	}

	/** Resolve when the call settles, the window elapses, or signal aborts.
	 *  Turn end and shutdown do not settle escalated entries (failAll spares
	 *  them), so the abort listener and the window are the wake-up paths for
	 *  abandoned polls. The caller re-reads through poll(), which stays the
	 *  single pure read path. */
	waitForSettle(callId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
		const entry = this.#calls.get(callId);
		if (!entry || entry.state !== "running" || signal?.aborted) return Promise.resolve();
		return new Promise<void>((resolve) => {
			let done = false;
			const waiters = this.#waiters.get(callId) ?? new Set<() => void>();
			this.#waiters.set(callId, waiters);
			const finish = () => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				waiters.delete(finish);
				if (waiters.size === 0 && this.#waiters.get(callId) === waiters) this.#waiters.delete(callId);
				if (signal) signal.removeEventListener("abort", finish);
				resolve();
			};
			waiters.add(finish);
			const timer = setTimeout(finish, timeoutMs);
			timer.unref?.();
			if (signal) signal.addEventListener("abort", finish, { once: true });
		});
	}
	poll(callId: string): PollView | undefined {
		const e = this.#calls.get(callId);
		return e ? { ...e } : undefined;
	}

	/** Record that the model received this terminal result (the real poll
	 *  path calls this when the view is not running). Running entries and
	 *  unknown ids are a no-op. */
	markDelivered(callId: string): boolean {
		const e = this.#calls.get(callId);
		if (!e || e.state === "running") return false;
		e.delivered = true;
		return true;
	}

	/** Count a STILL RUNNING answer served to the model (the poll path only).
	 *  formatPollAnswer turns the count into a turn-end handoff at
	 *  POLL_HANDOFF_AFTER; the settled result then reaches the model through
	 *  the strand sweep instead of further polls. */
	noteStillRunningPoll(callId: string): void {
		const e = this.#calls.get(callId);
		if (!e || e.state !== "running") return;
		e.pollAnswers = (e.pollAnswers ?? 0) + 1;
	}

	/** Single-use claim of a done-but-undelivered result: returns the view
	 *  and marks it delivered in one step, so a later pass can never deliver
	 *  it twice. The entry stays pollable for a late model poll. Failed
	 *  escalations are excluded: their pending entry is gone, so the
	 *  tombstone path is their single delivery channel. */
	claimUndelivered(callId: string): (PollView & { callId: string }) | undefined {
		const e = this.#calls.get(callId);
		if (!e || e.state !== "done" || e.delivered) return undefined;
		e.delivered = true;
		return { ...e, callId };
	}

	/** Registry-wide sweep: claim every done-but-undelivered result. A
	 *  toolResult is consumed by its own pass (resolve deletes the pending
	 *  entry), so a strand that survives its first pass can only be found
	 *  here, not in a later pass's results. Failed escalations stay with the
	 *  tombstone path. */
	claimAllUndelivered(): Array<PollView & { callId: string }> {
		const out: Array<PollView & { callId: string }> = [];
		for (const [callId, e] of this.#calls) {
			const claimed = e.state === "done" && !e.delivered ? { ...e, callId } : undefined;
			if (claimed) {
				e.delivered = true;
				out.push(claimed);
			}
		}
		return out;
	}

	/** Release a claim whose delivery failed to start (driver.run threw): the
	 *  result returns to the undelivered pool for the next recovery pass. */
	unclaim(callId: string): void {
		const e = this.#calls.get(callId);
		if (e && e.state === "done") e.delivered = false;
	}

	/** Stamp every running escalation with the ended turn's conversation id
	 *  (extensions fire this from onTurnEnd). First stamp wins: the ended
	 *  turn is the conversation the call was made in; a later turn-end (the
	 *  call can outlive several turns while a human answers) must not
	 *  re-route the delivery. Entries that escalate later stay unstamped. */
	stampConversation(conversationId: string): void {
		for (const e of this.#calls.values()) {
			if (e.state === "running") e.conversationId ??= conversationId;
		}
	}
}

export function formatEscalatedAck(
	e: BridgeEscalation,
	opts: { immediateHandoff?: boolean } = {},
): BridgeCallResultShape {
	if (opts.immediateHandoff) {
		return {
			content: [
				{
					type: "text",
					text: [
						`STILL RUNNING: the pi tool "${e.name}" (callId "${e.callId}") has not finished yet.`,
						"Stop polling: end your turn now, and the bridge will deliver the result as your next message in this conversation once it finishes.",
					].join("\n"),
				},
			],
			isError: false,
		};
	}
	return {
		content: [
			{
				type: "text",
				text: [
					`STILL RUNNING: the pi tool "${e.name}" has not finished yet.`,
					`Call ${POLL_TOOL_NAME} with callId "${e.callId}" to get the result. Call it again immediately after each answer: each poll now blocks up to 110 seconds and returns the moment the call settles. Do other work between polls only when that work is genuinely useful.`,
					"Keep polling until the call reports done or failed. If a poll answer tells you to stop polling and end your turn, obey it: the bridge delivers the result as your next message in this conversation. Ending the turn on your own initiative, without that instruction, strands the result.",
				].join("\n"),
			},
		],
		isError: false,
	};
}

/** Long-waiting bridge_poll_result (issue #29): a running call holds the
 *  request up to POLL_WAIT_MS for an instant settle, because every early
 *  STILL RUNNING costs agy a full LLM turn (quota + context). Settle wakes
 *  the waiter immediately, so the window only bounds still-running holds;
 *  110s stays under agy's ~180s request deadline with the 120s delegation
 *  hold as production precedent, and a poll killed by that deadline is
 *  harmless (abort skips the delivered mark). Turn end and shutdown do not
 *  settle escalated entries (failAll spares them), so the abort and the
 *  window are the wake-up paths for abandoned polls. An abort skips
 *  markDelivered: marking a result the client never received would strand
 *  it away from the redelivery paths. Accepted gap (unchanged): the mark
 *  fires when the poll ANSWERS, not when the HTTP response lands. */
export const POLL_WAIT_MS = 110_000;

/** Still-running poll answers served before the poll answer switches to the
 *  turn-end handoff. Every poll answer costs agy a full inference, so a
 *  30-minute human-gated park costs roughly this constant plus the ack
 *  instead of one call per minute; the settled result then reaches the
 *  model through the dead-turn strand sweep (claimAllUndelivered is
 *  registry-wide, so sibling parks ride the same handoff). */
export const POLL_HANDOFF_AFTER = 3;

export async function answerPoll(
	roundTrips: Pick<ToolRoundTrips, "poll" | "markDelivered" | "waitForSettle" | "noteStillRunningPoll">,
	callId: string,
	signal: AbortSignal,
	log?: (event: string, data?: unknown) => void,
	opts: { handoffAfter?: number } = {},
): Promise<BridgeCallResultShape> {
	const handoffAfter = opts.handoffAfter ?? POLL_HANDOFF_AFTER;
	if (roundTrips.poll(callId)?.state === "running") {
		await roundTrips.waitForSettle(callId, POLL_WAIT_MS, signal);
	}
	const view = roundTrips.poll(callId);
	if (view && view.state === "running" && !signal.aborted) {
		if ((view.pollAnswers ?? 0) >= handoffAfter) log?.("poll-handoff", { callId, name: view.name });
		roundTrips.noteStillRunningPoll(callId);
	}
	if (view && view.state !== "running" && !signal.aborted) roundTrips.markDelivered(callId);
	return formatPollAnswer(callId, view, handoffAfter);
}

export function formatPollAnswer(
	callId: string,
	view: PollView | undefined,
	handoffAfter: number = POLL_HANDOFF_AFTER,
): BridgeCallResultShape {
	if (!view) {
		return {
			content: [
				{
					type: "text",
					text: `Error: no escalated bridge call "${callId}". It either finished within the first seconds (its result is in your original tool result) or the callId is wrong.`,
				},
			],
			isError: true,
		};
	}
	if (view.state === "running") {
		const handoff = (view.pollAnswers ?? 0) >= handoffAfter;
		return {
			content: [
				{
					type: "text",
					text: handoff
						? `STILL RUNNING: "${view.name}" (callId ${callId}) is taking long. Stop polling: end your turn now, and the bridge will deliver the result as your next message in this conversation. Do not call ${POLL_TOOL_NAME} again for this callId.`
						: `STILL RUNNING: "${view.name}" (callId ${callId}) has not finished. Call ${POLL_TOOL_NAME} again now: it blocks up to 110 seconds and returns the moment the call settles.`,
				},
			],
			isError: false,
		};
	}
	if (view.state === "failed") {
		return {
			content: [{ type: "text", text: `Error: bridge call "${view.name}" (callId ${callId}) failed: ${view.reason}` }],
			isError: true,
		};
	}
	return {
		content: [
			...(view.images ?? []).map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType })),
			{ type: "text", text: view.text || "(no output)" },
		],
		isError: view.isError ?? false,
	};
}

interface PendingRoundTrip {
	/** "bridge": parked MCP HTTP call; resolve() completes it.
	 *  "rt": native re-exec / wrapper round-trip; pi already executed, the
	 *  toolResult only confirms continuation, nothing remote to settle.
	 *  "approval": parked approval gate decision; resolve() maps the shadow
	 *  tool result to allow/deny and completes the /approval ticket. */
	kind: "bridge" | "rt" | "approval";
	name: string;
	/** Approval entries only: the agy native tool this decision is for. */
	nativeName?: string;
	/** Approval entries only: park start, for the latency audit field. */
	started?: number;
	resolve?: (r: BridgeCallResultShape | BridgeEscalation) => void;
	reject?: (e: Error) => void;
	timer?: NodeJS.Timeout;
	/** Set when the early-ack fired: the HTTP request was answered with a poll
	 *  handle, so the settling value must go to the registry, not the socket. */
	escalated?: boolean;
	escalateTimer?: NodeJS.Timeout;
	onAbort?: () => void;
	signal?: AbortSignal;
}

/** Replay store for the display-only `antigravity` wrapper tool. The
 *  provider records each mutating agy step's output before emitting the
 *  toolUse; the wrapper tool's execute() returns it, so pi renders a real
 *  toolCall/toolResult pair without re-running anything. */
export class WrapperReplay {
	#map = new Map<string, string>();
	set(key: string, output: string): void {
		this.#map.set(key, output);
	}
	get(key: string): string | undefined {
		return this.#map.get(key);
	}
	/** Single-use consume: wrapper execute() takes the entry so stale outputs
	 *  cannot be enumerated by later callers and the map cannot grow unbounded. */
	take(key: string): string | undefined {
		const v = this.#map.get(key);
		this.#map.delete(key);
		return v;
	}
	get size(): number {
		return this.#map.size;
	}
}

export class ToolRoundTrips {
	#pending = new Map<string, PendingRoundTrip>();
	/** Failed bridge parks: the pi tool keeps running and its toolResult will
	 *  arrive with the park already gone. Bounded; consumed by the
	 *  late-delivery path (see buildLateResultPrompt). */
	#dead = new Map<string, { name: string; reason: string }>();
	#escalations = new EscalationRegistry();
	#escalateAfterMs: number | ((name: string) => number);
	#escalatedTimeoutMs: number | (() => number);
	#getDriver: () => TurnDriver;
	#log: (s: string, d?: unknown, level?: "debug" | "info" | "warn" | "error") => void;
	/** Approval park controls (mcp-server handle). Assigned by the extension
	 *  only after at least one shadow tool is registered, so an approval
	 *  toolUse can never dispatch to the REAL builtin and execute locally. */
	#approvalPark?: ApprovalParkApi;
	#approvalGateMode: "shadow" | "dedicated" = "shadow";
	#approvalGateTools: "changes" | "all" = "changes";

	/** Accepts a driver or a getter: with two engines wired, the ACTIVE driver
	 *  is resolved at call time from config (plan §9.5). */
	constructor(
		driver: TurnDriver | (() => TurnDriver),
		log?: (s: string, d?: unknown, level?: "debug" | "info" | "warn" | "error") => void,
		opts: { escalateAfterMs?: number | ((name: string) => number); escalatedTimeoutMs?: number | (() => number) } = {},
	) {
		this.#getDriver = typeof driver === "function" ? driver : () => driver;
		this.#log = log ?? (() => {});
		this.#escalateAfterMs = opts.escalateAfterMs ?? defaultEscalateAfterMs;
		this.#escalatedTimeoutMs = opts.escalatedTimeoutMs ?? ESCALATED_TIMEOUT_MS;
	}

	get pendingIds(): string[] {
		return [...this.#pending.keys()];
	}

	/** True while the call holds an unescalated bridge park: its HTTP response
	 *  is still open and can carry extra content blocks (steering carrier).
	 *  Escalated entries answered with a poll handle long ago; "rt" and
	 *  "approval" entries have no model-facing response body at all. */
	canCarry(toolCallId: string): boolean {
		const entry = this.#pending.get(toolCallId);
		return entry?.kind === "bridge" && entry.escalated !== true;
	}

	/** Call ids whose park already failed (tombstones). */
	get deadIds(): string[] {
		return [...this.#dead.keys()];
	}

	/** Take and clear the tombstone for a failed park, if any. */
	consumeDead(toolCallId: string): { name: string; reason: string } | undefined {
		const dead = this.#dead.get(toolCallId);
		if (!dead) return undefined;
		this.#dead.delete(toolCallId);
		return dead;
	}

	/** Poll view for an escalated call (undefined when the id never escalated:
	 *  fast calls settle synchronously and need no handle). */
	poll(callId: string): PollView | undefined {
		return this.#escalations.poll(callId);
	}

	/** Mark a terminal escalated result as received by the model. Only the
	 *  real poll path (extensions) calls this; poll() stays pure. */
	markDelivered(callId: string): boolean {
		return this.#escalations.markDelivered(callId);
	}

	waitForSettle(callId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
		return this.#escalations.waitForSettle(callId, timeoutMs, signal);
	}

	/** Single-use claim of a settled-but-undelivered escalated result (the
	 *  model ended its turn instead of polling). */
	claimUndelivered(callId: string): (PollView & { callId: string }) | undefined {
		return this.#escalations.claimUndelivered(callId);
	}

	/** Count a STILL RUNNING answer served to the model (the poll path only);
	 *  formatPollAnswer turns the count into a turn-end handoff at
	 *  POLL_HANDOFF_AFTER. */
	noteStillRunningPoll(callId: string): void {
		return this.#escalations.noteStillRunningPoll(callId);
	}

	/** Registry-wide sweep for done-but-undelivered results: a toolResult is
	 *  consumed by its own pass, so multi-pass strands are only findable
	 *  here. */
	claimAllUndelivered(): Array<PollView & { callId: string }> {
		return this.#escalations.claimAllUndelivered();
	}

	/** Release a claim whose delivery failed to start. */
	unclaim(callId: string): void {
		this.#escalations.unclaim(callId);
	}

	/** Stamp running escalations with the ended turn's conversation id so an
	 *  unpolled result can be re-delivered to the right conversation. */
	stampConversation(conversationId: string): void {
		this.#escalations.stampConversation(conversationId);
	}

	/** Wire the approval park (mcp-server handle.approvals). The extension
	 *  assigns this AFTER the shadow tools are registered; see onApproval. */
	set approvalPark(api: ApprovalParkApi | undefined) {
		this.#approvalPark = api;
	}

	/** Active approval-gate tool naming mode for parked calls. */
	set approvalGateMode(mode: "shadow" | "dedicated") {
		this.#approvalGateMode = mode;
	}

	/** Active approval-gate tool coverage (approvals.gateTools). */
	set approvalGateTools(gateTools: "changes" | "all") {
		this.#approvalGateTools = gateTools;
	}

	/** Approval gate (docs/TODO.md 2.5): a PreToolUse hook parked a native agy
	 *  tool call. Interrupt the pi-side view of the still-running agy turn
	 *  with a toolUse for the SHADOW tool (same bridge_call mechanism as G9,
	 *  so both drivers pause their turn timers); pi's permission extensions
	 *  gate it, the shadow execute() consults the fallback policy, and the
	 *  arriving toolResult maps to the terminal decision (resolve()).
	 *  Every failure path denies fail-closed: an approval must never be
	 *  granted by accident. */
	onApproval(ticket: string, payload: ApprovalPayload): void {
		const deny = (reason: string): void => {
			this.#log("approval-denied-pre-park", { ticket, reason });
			this.#approvalPark?.resolve(ticket, { allow: false, reason });
		};
		if (!this.#approvalPark) return deny("shadow tools are not registered");
		const native = payload?.toolCall?.name;
		if (typeof native !== "string" || native.length === 0) return deny("approval payload has no tool name");
		const handle = this.#getDriver().activeHandle;
		if (!handle) return deny("no active antigravity turn");
		const args = (payload.toolCall.args && typeof payload.toolCall.args === "object"
			? payload.toolCall.args
			: {}) as Record<string, unknown>;
		const mapped = mapNativeToGate(native, args, this.#approvalGateTools);
		if (!mapped) return deny(`tool ${native} did not map to a gate tool call (ungated or unresolved target path)`);
		const gateTool = gateToolName(mapped.kind, this.#approvalGateMode);
		const entry: PendingRoundTrip = {
			kind: "approval",
			name: gateTool,
			nativeName: native,
			started: Date.now(),
			timer: setTimeout(() => {
				this.#failApproval(
					ticket,
					`approval gate timed out after ${Math.round(APPROVAL_PARK_MS / 1000)}s`,
					"timeout",
				);
			}, APPROVAL_PARK_MS),
		};
		this.#pending.set(ticket, entry);
		handle.pushExternal({
			type: "bridge_call",
			callId: ticket,
			name: gateTool,
			args: {
				...mapped.input,
				[GATE_MARKER]: true,
				__agyTicket: ticket,
				__agyTool: native,
			},
		});
		this.#log("approval-parked", { ticket, native, shadow: gateTool });
	}

	/** Settle a parked approval with a deny. Used by the park timeout and
	 *  failAll; the ticket is answered (fail closed) and the pending entry
	 *  dropped, so the late shadow tool result logs as approval-late. */
	#failApproval(ticket: string, reason: string, cause: "timeout" | "shutdown"): void {
		const entry = this.#pending.get(ticket);
		this.#pending.delete(ticket);
		if (entry?.timer) clearTimeout(entry.timer);
		const resolved = this.#approvalPark?.resolve(ticket, { allow: false, reason }) ?? false;
		this.#log(
			resolved ? `approval-${cause}` : "approval-late",
			{ ticket, native: entry?.nativeName, shadow: entry?.name, reason },
			resolved && cause === "timeout" ? "warn" : "debug",
		);
		this.#getDriver().kickIdle();
	}

	/** Clear pending calls without recording #dead tombstones (used when Pi's
	 *  agent loop terminates via `terminate: true` / `agent_end` so
	 *  already-finished tools do not re-trigger a spurious late delivery). */
	dropPending(reason: string = FAIL_REASON_AGENT_END, opts: { includeEscalated?: boolean } = {}): number {
		let dropped = 0;
		for (const id of [...this.#pending.keys()]) {
			const entry = this.#pending.get(id);
			if (!entry) continue;
			if (entry.kind === "approval") {
				this.#failApproval(id, reason, "shutdown");
				dropped++;
				continue;
			}
			if (entry.kind === "bridge" && entry.escalated && !opts.includeEscalated) continue;
			this.#fail(id, reason, { tombstone: false });
			dropped++;
		}
		return dropped;
	}

	/** Fail all pending calls (driver recycle/shutdown path). Escalated bridge
	 *  calls are skipped: their HTTP request was already answered with a poll
	 *  handle, and the agy turn ending does NOT make the still-running pi tool
	 *  a failure. They settle through resolve(), their own 30m timer, or an
	 *  abort signal on the pi tool call. */
	failAll(reason: string): void {
		for (const id of [...this.#pending.keys()]) {
			const entry = this.#pending.get(id);
			if (entry?.kind === "approval") {
				this.#failApproval(id, reason, "shutdown");
				continue;
			}
			if (entry?.kind === "bridge" && entry.escalated) continue;
			this.#fail(id, reason);
		}
	}

	#fail(callId: string, reason: string, { tombstone = true }: { tombstone?: boolean } = {}): void {
		const entry = this.#pending.get(callId);
		if (!entry) return;
		if (entry.kind === "rt") {
			// Nothing to reject, but the entry must not leak past turn death.
			this.#pending.delete(callId);
			return;
		}
		this.#pending.delete(callId);
		clearTimeout(entry.timer);
		if (entry.escalateTimer) clearTimeout(entry.escalateTimer);
		if (entry.onAbort && entry.signal) entry.signal.removeEventListener("abort", entry.onAbort);
		if (tombstone) {
			this.#dead.set(callId, { name: entry.name, reason });
			while (this.#dead.size > MAX_PARK_TOMBSTONES) {
				const oldest = this.#dead.keys().next().value;
				if (oldest === undefined) break;
				this.#dead.delete(oldest);
			}
		}
		if (entry.escalated) {
			if (tombstone) this.#escalations.settleFailed(callId, reason);
			else this.#escalations.drop(callId);
		}
		entry.reject!(new Error(reason));
		this.#getDriver().kickIdle();
		this.#log("round-trip-fail", { callId, name: entry.name, reason }, tombstone ? undefined : "debug");
	}

	/** Park the MCP call: inject into the live agy turn. Fast calls settle
	 *  with the real BridgeCallResultShape. Calls still running after
	 *  escalateAfterMs settle with a BridgeEscalation sentinel instead: the
	 *  bridge answers the HTTP request with a poll handle while pi keeps
	 *  executing, so agy's ~180s request deadline is never hit. The real
	 *  result reaches agy via bridge_poll_result, or via the late-delivery
	 *  path if agy never polls. Fail-closed: timeout/abort still reject. */
	onToolCall = (
		callId: string,
		name: string,
		args: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<BridgeCallResultShape | BridgeEscalation> => {
		const handle = this.#getDriver().activeHandle;
		if (!handle) {
			return Promise.reject(
				new Error(
					"no active antigravity turn; the pi tool bridge only works while an antigravity model is streaming",
				),
			);
		}
		return new Promise<BridgeCallResultShape | BridgeEscalation>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#fail(callId, `pi tool round-trip timed out after ${BRIDGE_TIMEOUT_MS / 1000}s`);
			}, BRIDGE_TIMEOUT_MS);
			const onAbort = () => this.#fail(callId, "agy disconnected before the tool result arrived");
			signal.addEventListener("abort", onAbort, { once: true });
			const entry: PendingRoundTrip = { kind: "bridge", name, resolve, reject, timer, onAbort, signal };
			const escalateAfterMs = typeof this.#escalateAfterMs === "function" ? this.#escalateAfterMs(name) : this.#escalateAfterMs;
			if (escalateAfterMs > 0) {
				entry.escalateTimer = setTimeout(() => {
					const e = this.#pending.get(callId);
					// Resolved (or failed) between arm and fire: nothing to escalate.
					if (!e || e.kind !== "bridge") return;
					e.escalated = true;
					// Human-gated calls (commit previews, permission dialogs) can
					// block far longer than the standard park TTL; re-arm generously.
					if (e.timer) {
						clearTimeout(e.timer);
						const ttlMs = typeof this.#escalatedTimeoutMs === "function" ? this.#escalatedTimeoutMs() : this.#escalatedTimeoutMs;
						e.timer = setTimeout(() => {
							const mins = Math.round(ttlMs / 60_000);
							this.#fail(callId, `escalated bridge call timed out after ${mins} minute${mins === 1 ? "" : "s"}`);
						}, ttlMs);
					}
					this.#escalations.escalate(callId, e.name);
					resolve({ escalated: true, callId, name: e.name });
				}, escalateAfterMs);
			}
			this.#pending.set(callId, entry);
			// Strip the internal marker fields from model-supplied args (peer
			// review 2026-09-07): a real bridge call must never arrive at the
			// shadow's gate branch with a forged __agyGate/__agyTicket.
			handle.pushExternal({ type: "bridge_call", callId, name, args: stripMarkerFields(args) });
		});
	};

	/** Track a native re-exec or wrapper round-trip: pi executes the tool in
	 *  its own loop; the arriving toolResult only confirms continuation. */
	track(id: string, name: string): void {
		this.#pending.set(id, { kind: "rt", name });
	}

	/** Complete a parked call from a pi toolResult message. Returns false when
	 *  the id matches nothing pending. Image blocks ride the result on both
	 *  engines (probe-verified on each); the late-delivery prompt stays
	 *  text-only and its images re-attach through driver.run (native blocks on
	 *  ACP, staged files on stream-json). */
	resolve(
		toolCallId: string,
		text: string,
		isError: boolean,
		images: Array<{ data: string; mimeType: string }> = [],
		steer?: { text: string; images: Array<{ data: string; mimeType: string }> },
	): boolean {
		const entry = this.#pending.get(toolCallId);
		if (!entry) return false;
		this.#pending.delete(toolCallId);
		clearTimeout(entry.timer);
		if (entry.escalateTimer) clearTimeout(entry.escalateTimer);
		if (entry.onAbort && entry.signal) entry.signal.removeEventListener("abort", entry.onAbort);
		if (entry.kind === "rt") {
			this.#log("round-trip-rt-done", { callId: toolCallId, name: entry.name, isError });
			return true;
		}
		if (entry.kind === "approval") {
			clearTimeout(entry.timer);
			this.#pending.delete(toolCallId);
			// Decision mapping (docs/TODO.md 2.5): block/error -> deny with the
			// text (pi turns a tool_call block into an error tool result, so both
			// paths land here); synthetic success -> allow.
			const decision: ApprovalDecision = isError
				? { allow: false, reason: text || `blocked by approval gate (${entry.nativeName})` }
				: { allow: true };
			const delivered = this.#approvalPark?.resolve(toolCallId, decision) ?? false;
			// Audit trail (docs/TODO.md 2.7): decision, source, latency.
			this.#log(
				delivered ? "approval-decision" : "approval-late",
				{
					ticket: toolCallId,
					native: entry.nativeName,
					shadow: entry.name,
					decision: decision.allow ? "allow" : "deny",
					source: isError ? "extension-block" : "policy",
					reason: decision.allow ? undefined : decision.reason,
					latencyMs: Date.now() - (entry.started ?? 0),
				},
				delivered ? "info" : "debug",
			);
			this.#getDriver().kickIdle();
			return true;
		}
		// Escalated call: the HTTP response already carried the poll handle, so
		// the result lands in the registry for the next bridge_poll_result. The
		// original promise settled with the sentinel; re-resolving is a silent
		// no-op, so gate it to keep that explicit.
		if (entry.escalated) {
			this.#escalations.settleDone(toolCallId, text, isError, images);
		} else {
			entry.resolve!({
				content: [
					...images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType })),
					{ type: "text", text },
					...(steer ? steer.images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType })) : []),
					...(steer ? [{ type: "text", text: buildSteerCarryText(steer.text) }] : []),
				],
				isError,
			});
		}
		this.#getDriver().kickIdle();
		this.#log("round-trip-resolved", { callId: toolCallId, name: entry.name, isError });
		return true;
	}
}

/** Image blocks of a tool result (pi's read on an image file, screenshots).
 *  Forwarded to agy as MCP image content (see BridgeContentBlock) on both
 *  engines. Size relies on pi's own inline-image resize cap upstream; no
 *  second cap here. */
function extractResultImages(content: unknown): Array<{ data: string; mimeType: string }> {
	if (!Array.isArray(content)) return [];
	return content
		.filter(
			(b): b is { type: "image"; data: string; mimeType: string } =>
				typeof b === "object" && b !== null && (b as { type?: string }).type === "image",
		)
		.map((b) => ({ data: b.data, mimeType: b.mimeType }))
		.filter((i) => typeof i.mimeType === "string" && typeof i.data === "string" && i.data.length > 0);
}

/** Extract toolResult messages whose toolCallId is still parked, as text plus
 *  any image blocks (forwarded as MCP image content on both engines). */
export function collectToolResults(
	messages: Message[],
	pendingIds: readonly string[],
): Array<{ toolCallId: string; text: string; isError: boolean; images: Array<{ data: string; mimeType: string }> }> {
	if (pendingIds.length === 0) return [];
	const pending = new Set(pendingIds);
	const out: Array<{ toolCallId: string; text: string; isError: boolean; images: Array<{ data: string; mimeType: string }> }> = [];
	for (const m of messages) {
		if (m.role !== "toolResult") continue;
		const id = (m as { toolCallId?: string }).toolCallId;
		if (!id || !pending.has(id)) continue;
		out.push({
			toolCallId: id,
			text: blocksToText(m.content).trim(),
			isError: m.isError === true,
			images: extractResultImages(m.content),
		});
	}
	return out;
}

export interface LateToolResult {
	/** Escalated results only: the registry callId, so a failed delivery can
	 *  unclaim it. Tombstone-borne results have none (already consumed). */
	callId?: string;
	name: string;
	reason: string;
	text: string;
	isError: boolean;
	/** Image blocks of the stranded result (read on an image file). The
	 *  redelivery prompt is text-only, so they ride driver.run images. */
	images?: Array<{ data: string; mimeType: string }>;
}

export interface SteeredUserMessage {
	/** Transcript index of the message; the watermark hold on a failed
	 *  delivery claims up to this index. */
	index: number;
	text: string;
	images: Array<{ data: string; mimeType: string }>;
}

/** User messages pi delivered into the context after the steering floor: pi's
 *  steering poll runs right after tool results, so a message typed while agy
 *  was parked joins the transcript but the continuation pass re-attaches to
 *  the parked turn and sends no new user event (Baluard 2026-11-25: the
 *  message sat in the transcript, agy never saw it, and pi's drained queue
 *  never re-triggered - the turn just ended). The floor is the session's
 *  steering cursor (dispatch length + delivered-through); without one (pi
 *  restart mid-turn) it falls back to the first still-pending toolResult's
 *  index, whose everything-before belongs to the parked turn's dispatched
 *  prompt. Backlog shapes (compaction/branch/bash runs) never count as
 *  steering. Pure; exported for tests. */
export function collectSteeredUserMessages(messages: Message[], pendingIds: readonly string[], floor?: number): SteeredUserMessage[] {
	if (pendingIds.length === 0) return [];
	let start: number;
	if (floor !== undefined) {
		start = floor;
	} else {
		const pending = new Set(pendingIds);
		let anchor = -1;
		for (let i = 0; i < messages.length; i++) {
			const m = messages[i];
			if (m.role !== "toolResult") continue;
			const id = (m as { toolCallId?: string }).toolCallId;
			if (id && pending.has(id)) {
				anchor = i;
				break;
			}
		}
		if (anchor < 0) return [];
		start = anchor + 1;
	}
	const out: SteeredUserMessage[] = [];
	for (let i = start; i < messages.length; i++) {
		const m = messages[i];
		if (m.role !== "user") continue;
		if (isBacklogUserShape(blocksToText(m.content))) continue;
		const parts = lastMessageParts(m);
		if (!parts.text && parts.images.length === 0) continue;
		out.push({ index: i, text: parts.text ?? "", images: parts.images });
	}
	return out;
}

/** Frame a steer carried inside a tool result so agy reads it as the user's
 *  mid-turn message, not as tool output: it supersedes the pre-park plan.
 *  Image-only steers get the variant so the block never dangles empty. */
export function buildSteerCarryText(text: string): string {
	return text
		? `[pi] The user sent this message while the tool ran; it supersedes the current plan. Answer it first:\n${text}`
		: "[pi] The user sent an image while this tool ran; it supersedes the current plan.";
}

/** Frame late tool results so agy treats them as the results its bridge calls
 *  never received: a park whose round-trip died while the pi tool ran, or an
 *  escalated result the model never polled. The reason carries the framing. */
export function buildLateResultPrompt(late: LateToolResult[], userPrompt?: string): string {
	const blocks = late.map((r) =>
		[
			`pi tool "${r.name}": ${r.reason}.`,
			r.isError ? "The tool reported an error:" : "Result:",
			r.text.trim() || "(no output)",
		].join("\n"),
	);
	const header = "Late tool delivery: treat the following as the results of your earlier tool calls.";
	const body = [header, ...blocks].join("\n\n");
	return userPrompt ? `${body}\n\n${userPrompt}` : body;
}

// --- stream-json engine -------------------------------------------------------

export interface DriverDeps {
	driver: TurnDriver;
	roundTrips: ToolRoundTrips;
	replay?: WrapperReplay;
	nativeActive?: (name: string) => boolean;
	onNativeEvent?: (event: NativeDisplayEvent) => void;
	/** agy backgrounded native work this turn (WaitMsBeforeAsync arg seen).
	 *  Fired once at the settled OK end of the turn so the extension can arm
	 *  its task watcher (src/background-watch.ts); never on abort or error. */
	onNativeBackground?: (info: { conversationId: string; turnStartMs: number }) => void;
	/** Subagent roster fold target (both engines; best-effort telemetry). */
	roster?: SubagentRoster;
	/** Session keys rotated on `session_compact` awaiting a one-shot
	 *  compaction handoff into a fresh agy conversation. */
	pendingCompactionHandoff?: Set<string>;
	/** Active engine (config), for engine-scoped session keys. */
	engine: "stream-json" | "acp";
	/** Lean agent mode, LATCHED at provider construction: the spawned process
	 *  only sees the flag at spawn, so notes/catalog/session keys must follow
	 *  the latched value, not a live config read (a mid-session flip is
	 *  restart-applies). */
	leanAgent?: boolean;
	/** Live check whether the lean resolver can stage an agent right now. */
	canFoldLean?: () => boolean;
	/** Live pi-side tool visibility (see StreamSimpleDeps). */
	hasActiveTool?: (name: string) => boolean;
	/** Live bridged-catalog membership (mode + active set + session hides).
	 *  Prompt notes must match the catalog the engine actually got; omitted
	 *  in tests, which fall back to hasActiveTool or "authoritative". */
	catalogHasTool?: (name: string) => boolean;
	/** Per-provider handoff runtime (see StreamSimpleDeps). */
	handoffRuntime?: {
		mode: Map<string, "digest" | "sync">;
		rebuildStreak: Map<string, number>;
	};
	/** Daily file log sink for pre-dispatch errors (see StreamSimpleDeps). */
	log?: (event: string, data?: unknown, level?: "debug" | "info" | "warn" | "error") => void;
	/** Isolated nested completion (issue #92): force ephemeral (no store
	 *  reads/writes, no continuation, no preemption), always ship the caller's
	 *  system prompt, suppress the prompt appendix and notes, and treat the
	 *  engine as tool-less. */
	isolated?: boolean;
}

/** Map one DriverActivity onto the open pi stream. Returns "parked" when the
 *  activity ended the pi call with a toolUse round-trip. */
export interface ActivityFeatures {
	replay?: WrapperReplay;
	nativeActive?: (name: string) => boolean;
	roundTrips?: ToolRoundTrips;
	engine?: "stream-json" | "acp";
	onNativeEvent?: (event: NativeDisplayEvent) => void;
	/** Set by runTurnDriver: latches the background arg shape for the arm
	 *  decision at turn end. */
	onBackgroundArg?: (args: Record<string, unknown>) => void;
	roster?: SubagentRoster;
	log?: (event: string, data?: unknown, level?: "debug" | "info" | "warn" | "error") => void;
}

/** Process-wide counter: round-trip ids must never repeat across turns in
 *  one session transcript. */
let RT_SEQ = 0;
function nextRtId(kind: "nat" | "wrap"): string {
	return `${kind}-${++RT_SEQ}`;
}

/** Emit a complete toolCall block and end the pi call with toolUse.
 *  pi 0.86 restricts ToolCall.arguments to JSON-compatible values. */
function emitToolUse(
	stream: AssistantMessageEventStream,
	blocks: BlockState,
	id: string,
	name: string,
	args: Record<string, JsonValue>,
): void {
	const partial = blocks.partial;
	closeThinking(stream, blocks);
	closeText(stream, blocks);
	const toolCall = { type: "toolCall" as const, id, name, arguments: args };
	partial.content.push(toolCall);
	const contentIndex = partial.content.length - 1;
	stream.push({ type: "toolcall_start", contentIndex, partial });
	stream.push({ type: "toolcall_end", contentIndex, toolCall, partial });
	partial.stopReason = "toolUse";
	stream.push({ type: "done", reason: "toolUse", message: partial });
	stream.end();
}

/** ACP tool names that carry a file-path arg and land the file on disk.
 *  Shared with the compaction fileOps classification (native-fileops.ts),
 *  so the diff gate and the <modified-files> list agree on what an edit is. */
const ACP_EDIT_TOOLS = ACP_MUTATING_TOOLS;

/** agy ACP tools that read a file's content; the only native calls whose
 *  path belongs in the compaction read list (#32). */
const ACP_READ_TOOLS = new Set(["read_file", "view_file"]);

export function consumeActivity(
	stream: AssistantMessageEventStream,
	blocks: BlockState,
	activity: DriverActivity,
	diffCtx: TurnDiffContext,
	cwd: string,
	feats: ActivityFeatures,
): "parked" | "continue" {
	const partial = blocks.partial;
	// Subagent roster folds BEFORE any rendering branch: pure in-memory
	// telemetry over the same activities both engines emit, and it must see
	// spawn/message/manage steps regardless of how they render.
	feats.roster?.fold(activity);
	switch (activity.type) {
		case "text":
			appendText(stream, blocks, activity.delta);
			return "continue";
		case "thought":
			// Stream-json: token count only (no body). ACP: thought TEXT deltas —
			// rendered through the same thinking block pipeline (9.2).
			if (typeof activity.delta === "string" && activity.delta.length > 0) {
				appendThinking(stream, blocks, activity.delta);
			}
			return "continue";
		case "usage":
			toPiUsage(activity.usage, partial.usage);
			calculateCost(blocks.model, partial.usage);
			return "continue";
		case "tool_start":
			// Transient status while Antigravity executes; no Pi tool call or
			// model-facing result is produced. Persist a card only on completion.
			if (feats.engine === "acp" && feats.onNativeEvent) {
				try {
					const meta = acpDisplayMeta(activity.name, activity.args, cwd);
					feats.onNativeEvent({
						name: activity.name,
						mcpServer: activity.mcpServer,
						status: "started",
						toolCallId: activity.toolCallId,
						callId: callIdArg(activity.args),
						path: meta.path,
						query: meta.query,
						command: meta.command,
					});
				} catch { /* UI failure must not fail the generation. */ }
			}
			if (looksBackgroundNativeCall(activity.args)) feats.onBackgroundArg?.(activity.args);
			return "continue";
/** Bridge callId arg of an MCP tool call (bridge_poll_result requires it). */
function callIdArg(args: Record<string, unknown>): string | undefined {
	const v = args.callId;
	return typeof v === "string" && v.length > 0 ? v : undefined;
}

		case "tool_done": {
			// Gate C (ACP): the server already executed the tool; nothing parks.
			// Edit display has TWO paths on ACP:
			//   a) native diff in tool_call content[] (future builds / the
			//      permission-request flow carries it; phase-2 probe shape);
			//   b) auto-approved edits can send NO content: the file simply
			//      lands on disk. Read it and diff against git HEAD - the same
			//      output the stream-json engine produces, one readFileSync.
			if (feats.engine === "acp") {
				const d = activity.diff;
				const { file, path: displayPath, query, command } = acpDisplayMeta(activity.name, activity.args, cwd, d?.path);
				let diffText = d ? formatInlineDiff(d.oldText ?? "", d.newText) : undefined;
				if (!d && file) {
					let disk = "";
					try {
						disk = fs.readFileSync(file, "utf8");
					} catch {
						/* deleted or unreadable: diffEdit degrades to a summary */
					}
					diffText = diffCtx.diffEdit(file, disk).text;
				}
				let displayed = false;
				try {
					if (feats.onNativeEvent) {
						feats.onNativeEvent({ name: activity.name, mcpServer: activity.mcpServer, status: "completed", toolCallId: activity.toolCallId, path: displayPath, query, command, output: activity.output, exitCode: activity.exitCode, diff: diffText, callId: callIdArg(activity.args), durationMs: activity.durationSeconds === undefined ? undefined : Math.round(activity.durationSeconds * 1000) });
						displayed = true;
					}
				} catch { /* A stale renderer must never fail the model turn. */ }
				if (displayed) return "continue";
				if (file) {
					appendThinking(stream, blocks, `[agy edit: ${path.basename(file)}]\n`);
					if (diffText) appendThinking(stream, blocks, `${diffText}\n`);
				} else {
					appendThinking(stream, blocks, `[agy tool: ${activity.name}]\n`);
				}
				return "continue";
			}
			// G8 (stream-json): agy file edits surface a git-sourced diff in a
			// thinking block. The server sends no diff here, so OLD comes from git.
			let inputJson: string | undefined;
			try {
				inputJson = JSON.stringify(activity.args);
			} catch {
				inputJson = undefined;
			}
			const edit = inputJson ? parseEditToolInput(inputJson) : null;
			if (edit) {
				const absFile = path.isAbsolute(edit.file) ? edit.file : path.resolve(cwd, edit.file);
				const outcome = diffCtx.diffEdit(absFile, edit.content);
				const label = edit.description ?? path.basename(absFile);
				appendThinking(stream, blocks, `[agy edit: ${label}]\n`);
				if (outcome.text) appendThinking(stream, blocks, `${outcome.text}\n`);
			} else {
				appendThinking(stream, blocks, `[agy tool: ${activity.name}]\n`);
			}
			// Native re-exec: read-only agy tools re-run as REAL pi builtins so
			// their cards render natively. Everything else replays through the
			// display-only wrapper tool. Both end the pi call with toolUse and
			// resume on the toolResult continuation. Without a replay store
			// (feature off) keep the label-only behavior.
			if (!feats.replay || !feats.roundTrips) return "continue";
			if (activity.name === "call_mcp_tool") return "continue";
			const mapped = mapAgyToolToNative(activity.name, activity.args);
			if (mapped && (!feats.nativeActive || feats.nativeActive(mapped.tool))) {
				const id = nextRtId("nat");
				feats.roundTrips.track(id, mapped.tool);
				// pi requires a reasoning argument on read/edit-class builtin calls
				// (validated against the wrapped schema); harmless where absent.
				emitToolUse(stream, blocks, id, mapped.tool, {
					reasoning: `re-exec of agy ${activity.name} for display`,
					...mapped.args,
				} as Record<string, JsonValue>);
				return "parked";
			}
			if (feats.nativeActive && !feats.nativeActive("antigravity")) {
				// Subagent sessions whitelist tools and drop the display wrapper;
				// emitting here would fail every card with "not found".
				feats.log?.("wrap-skip", { tool: activity.name }, "debug");
				return "continue";
			}
			{
				const id = nextRtId("wrap");
				feats.replay.set(id, activity.output ?? "(agy recorded no output)");
				feats.roundTrips.track(id, activity.name);
				emitToolUse(stream, blocks, id, "antigravity", { tool: activity.name, key: id });
				return "parked";
			}
		}
		case "tool_error":
			if (feats.engine === "acp" && feats.onNativeEvent) {
				try {
					const args = activity.args ?? {};
					const meta = acpDisplayMeta(activity.name, args, cwd);
					feats.onNativeEvent({ name: activity.name, mcpServer: activity.mcpServer, status: "failed", toolCallId: activity.toolCallId, path: meta.path, query: meta.query, command: meta.command, output: activity.message, exitCode: activity.exitCode, callId: callIdArg(args), durationMs: activity.durationSeconds === undefined ? undefined : Math.round(activity.durationSeconds * 1000) });
					return "continue";
				} catch { /* Fall back to a thinking label. */ }
			}
			appendThinking(stream, blocks, `[agy tool: ${activity.name} failed: ${activity.message}]\n`);
			return "continue";
		case "bridge_call": {
			// Park the pi call: real tool name + args, toolUse stopReason. pi
			// executes; the toolResult returns on the next stream call.
			// Driver args are JSON-decoded off the agy wire, so the JsonValue
			// cast is sound.
			emitToolUse(stream, blocks, activity.callId, activity.name, activity.args as Record<string, JsonValue>);
			return "parked";
		}
	}
}

/** The stream-json engine: persistent driver + toolUse round-trips. */
async function runTurnDriver(
	stream: AssistantMessageEventStream,
	model: Model<Api>,
	context: TranscriptContext,
	options: SimpleStreamOptions | undefined,
	entries: AgyModelEntry[],
	store: SessionStore,
	deps: DriverDeps,
): Promise<void> {
	const partial = newAssistant(model);
	const blocks: BlockState = { partial, textIdx: null, thinkingIdx: null, started: false, model };

	const cwd = (options as { cwd?: string } | undefined)?.cwd ?? process.cwd();
	const key = sessionKey(options, cwd, deps.engine, deps.leanAgent === true);
	// Ephemeral helper calls (pi compaction / branch summarization set
	// cacheRetention: "none"; cache warming / replay callers set
	// disableContinuation: true) must run in a fresh, isolated agy
	// conversation: never reuse or mutate the live session's SessionStore
	// binding, never claim dead/stranded tool results, and never arm
	// background watchers for throwaway turns.
	const ephemeral =
		deps.isolated === true || options?.cacheRetention === "none" || options?.disableContinuation === true;
	if (!deps.isolated && options?.cacheRetention === "none" && !options.signal?.aborted) {
		await preemptParkedTurnForEphemeral(deps.driver, deps.roundTrips, { log: deps.log });
	}
	const existing = ephemeral ? null : store.get(key);
	const compactionHandoff =
		!ephemeral && !existing?.conversationId && Boolean(deps.pendingCompactionHandoff?.has(key));
	const messageCount = context.messages.length;
	// Re-read for the LATE-delivery path below: the fresh-pass `config` above
	// may predate a steer that landed mid-turn, and the late run wants the
	// then-current mode/timeout values.
	const config = loadConfig();
	// Settle bookkeeping shared by both store.set paths: the boundary
	// fingerprint validates next turn's delta window, and the compaction
	// index suppresses summary re-injection once this turn delivered it.
	const settleBoundary = boundaryFingerprint(context.messages[messageCount - 1]);
	// Summary id carried forward from the record; the gate below overwrites it
	// only when a digest actually ships, so skipped turns never lose it.
	let settleSummaryId = existing?.digestSummaryId;
	// Settle writes (both store.set paths) use these: they default to normal
	// advance semantics and the digest build overrides them when a wanted
	// digest failed to ship (see the delivery invariant at the build site).
	let nextCount = messageCount;
	let nextBoundary: string | undefined = settleBoundary;

	// Continuation: resolve parked round-trips from pi's toolResult messages,
	// then re-attach to the still-running agy turn. No new user event is sent:
	// agy receives the result via the bridge's MCP HTTP response.
	// Ephemeral passes (summaries, cache warming) and handoff passes with no
	// live turn to reattach to never continue (#33): a stale pending
	// toolResult would let a throwaway caller consume the live turn, or let
	// the digest dispatch settle quietly over a stale escalated ack instead
	// of shipping the handoff.
	const collectibleIds = ephemeral || (compactionHandoff && !deps.driver.activeHandle)
		? []
		: deps.roundTrips.pendingIds;
	const results = collectToolResults(context.messages, collectibleIds);
	const isContinuation = results.length > 0;
	// Scanned before the resolve loop: the pending set must still contain the
	// parks being resolved. The steering floor is the session's dispatch
	// cursor when one exists (dispatch length + delivered-through), else the
	// first-pending-toolResult anchor fallback.
	const steerCursor = steerCursors.get(key);
	let steered = ephemeral
		? []
		: collectSteeredUserMessages(
				context.messages,
				deps.roundTrips.pendingIds,
				steerCursor ? Math.max(steerCursor.dispatchedAt, steerCursor.deliveredThrough) : undefined,
		  );
	// Set when a steer ships inside the dead-turn dispatch's prompt (its own
	// trailing run, or joined with late strands): the post-outcome sweep must
	// stay off (and its stranded-claim re-sweep with it).
	let steerLedFresh = false;
	// Escalated calls answer through bridge_poll_result, not through an agy
	// turn waiting on the park, so note them before resolving.
	const escalatedNames = results
		.map((r) => deps.roundTrips.poll(r.toolCallId)?.name)
		.filter((n): n is string => Boolean(n));
	// Images ride tool results on BOTH engines (ACP probe 2026-09-05;
	// stream-json probe 2026-09-07: the CLI's MCP client delivers tool-result
	// image content to the model — two-tone PNG named from the result alone,
	// no decoders in the frame trail). The late-delivery PROMPT stays
	// text-only: image blocks ride driver.run images instead, so both
	// engines deliver them (ACP native prompt blocks; stream-json staged
	// files).
	// Steering carrier (issue #38): on ACP a steer that landed while a bridge
	// park was pending rides that call's still-open HTTP response as extra
	// content blocks, so the model sees it at its next inference instead of
	// after the whole turn ends. The last carriable result of the batch
	// carries; escalated entries settled through the poll registry and dead
	// turns have no socket to carry on. Needs the record's bound conversation:
	// on a post-carry failure the held watermark re-offers the steer through
	// the digest instead of losing it. stream-json keeps late-only delivery.
	// The carry counts as delivered when the HTTP response is written; a
	// socket dying right after is not detectable here, and pi's retry-resume
	// path skips the digest - a steer agy never absorbed is lost in that one
	// narrow tail. Accepted: verifying absorption would need a protocol
	// round-trip the bridge does not have.
	const engine = deps.engine ?? config.engine;
	const steerText = steered.map((s) => s.text).filter(Boolean).join("\n\n");
	const steerImages = steered.flatMap((s) => s.images);
	const willCarrySteer =
		!ephemeral &&
		isContinuation &&
		steered.length > 0 &&
		engine === "acp" &&
		Boolean(existing?.conversationId) &&
		context.messages[context.messages.length - 1]?.role === "user" &&
		// reentry(), not activeHandle: it is the exact live-turn signal the
		// continuation branch consults below, so the carry can never ride a
		// socket the branch is about to declare dead.
		deps.driver.reentry() !== null;
	const carrierId = willCarrySteer
		? [...results].reverse().find((r) => deps.roundTrips.canCarry(r.toolCallId))?.toolCallId
		: undefined;
	let steerCarried = false;
	for (const r of results) {
		const settled = deps.roundTrips.resolve(
			r.toolCallId,
			r.text,
			r.isError,
			r.images,
			r.toolCallId === carrierId ? { text: steerText, images: steerImages } : undefined,
		);
		if (r.toolCallId === carrierId) steerCarried = settled;
	}
	if (steerCarried) {
		// Same accounting as an accepted late run: the cursor must claim the
		// steer or the next park of the chain would carry it again.
		const cursor = steerCursors.get(key);
		if (cursor) cursor.deliveredThrough = steered[steered.length - 1].index + 1;
		deps.log?.("steer-carried", { callId: carrierId, count: steered.length }, "info");
		steered = [];
	}

	// Late delivery: a toolResult whose park already failed (the abort/timeout
	// path failed the park while the pi tool kept running). The work is done,
	// so re-route the result to agy as a new prompt in the same conversation
	// instead of dropping it. Both drivers serialize run(), so delivery queues
	// behind agy's own salvaged turn when one is still active.
	// A pass that anchors a still-pending park (isContinuation) has nowhere to
	// put a late result: it can neither ride the pending call's HTTP response
	// nor start a new prompt. Leave the tombstone for the next fresh pass
	// instead of consuming it blind.
	const late: LateToolResult[] = [];
	if (!ephemeral && !isContinuation) {
		for (const r of collectToolResults(context.messages, deps.roundTrips.deadIds)) {
			const dead = deps.roundTrips.consumeDead(r.toolCallId);
			if (dead)
				late.push({
					name: dead.name,
					reason: dead.reason,
					text: r.text,
					isError: r.isError,
					images: r.images.length > 0 ? r.images : undefined,
				});
		}
		if (late.length > 0) {
			deps.log?.("late-result", { tools: late.map((l) => l.name), freshConversation: !existing?.conversationId }, "info");
		}
	} else if (!ephemeral && deps.roundTrips.deadIds.length > 0) {
		deps.log?.("late-result-deferred", { count: deps.roundTrips.deadIds.length }, "info");
	}

	// Stranded escalated results: done but never delivered — the model ended
	// its turn instead of polling bridge_poll_result (observed live 2026-10:
	// the model stopped after the STILL RUNNING ack on an ask_user_question
	// and the user's answer stranded in the registry). The sweep is
	// registry-wide: a toolResult is consumed by its own pass, so a strand
	// that survives its first pass is only findable here. Claims are
	// single-use; entries stay pollable for a late model poll.
	let redeliveryConversation: string | undefined;
	// A strand redelivery into a conversation other than the current binding
	// is a side trip: the answer belongs where the question was asked. The
	// settle must keep the fresh record - the recreate check below must not
	// read this as a mid-turn conversation recreation (#33).
	let redeliverySideTrip = false;
	const collectStranded = (): LateToolResult[] =>
		deps.roundTrips.claimAllUndelivered().map((view) => {
			redeliveryConversation ??= view.conversationId;
			deps.log?.("escalated-redelivery", { tool: view.name, callId: view.callId }, "info");
			return {
				callId: view.callId,
				name: view.name,
				reason: "the call settled after your turn ended; the result is delivered here so the work is not lost",
				text: view.text ?? "(no output)",
				isError: view.isError ?? false,
				images: view.images,
			};
		});
	// A rotation that lands mid-turn must win over any bind of a PRE-ROTATION
	// conversation: continuations and strand redeliveries both target the old
	// conversation id, so binding their outcomes would restore the
	// rotated-away binding and swallow the handoff. Evaluated at bind time:
	// the latch may arm after turn start.
	const rotationGuardArmed = (): boolean =>
		(isContinuation || redeliveryConversation !== undefined) &&
		deps.pendingCompactionHandoff?.has(key) === true;
	/** Stream-json has no image channel in the turn input: stage the blocks
	 *  to temp files and let the note point the model at the bridge read
	 *  tool, whose result images the CLI delivers (probe 2026-09-07). ACP
	 *  rides native content blocks; no staging there. */
	const stageImageNote = (imgs: Array<{ data: string; mimeType: string }>): string => {
		if (deps.engine === "acp" || imgs.length === 0) return "";
		const staged = stagePromptImages(imgs);
		if (!staged) {
			deps.log?.("turn-warning", { reason: "image-staging-failed", count: imgs.length }, "warn");
			// Silence would strand the pixels forever: on a redelivery the claim
			// is already consumed, so the model must at least learn the image
			// existed and re-request it.
			return `\n\n[${imgs.length} image(s) could not be delivered to this turn; ask the user to re-attach or re-read the original path.]`;
		}
		return `\n\n${buildImageNote(staged.paths)}`;
	};
	// An oversized ACP frame offloads images to disk and points the model at
	// them; with no bridged tools nobody can read a staged path (issue #56).
	const canReadFiles = deps.isolated !== true && config.bridgeTools !== "none";

	const entry = entries.find((e) => e.id === model.id) ?? null;
	const agyModel = entry?.full ?? model.id;
	const effort = entry?.efforts?.length ? toAgyEffort(options?.reasoning, entry.efforts) : undefined;

	let handle: TurnHandle | undefined;
	// True when THIS pass dispatched a fresh driver.run on the digest flow
	// (the sync dispatch and live re-attaches leave it false): it keys the
	// settle contract below so a digest redelivery over a sync-latched
	// session settles digest-shaped.
	let digestDispatched = false;
	// A codemode note ships only when the engine's catalog actually has the
	// tool: pi registers codemode inactive by default, and the note would
	// otherwise point at scripts the engine cannot call. The probe reads the
	// LIVE bridged catalog (active AND not session-hidden); hasActiveTool
	// alone misses /agy tools hide codemode. No probe dep (tests) reads as
	// "the configured mode is authoritative".
	let codemodeBridged = true;
	if (deps.catalogHasTool || deps.hasActiveTool) {
		try {
			codemodeBridged = deps.catalogHasTool?.("codemode") ?? deps.hasActiveTool?.("codemode") ?? true;
		} catch {
			codemodeBridged = true;
		}
	}
	const codemodeNote = config.bridgeTools === "codemode" && codemodeBridged;
	// Issue #55: bridgeTools "all" ships the short mixed variant, never
	// CODEMODE_NOTE (its "no direct tools" premise is false there). The two
	// notes are mutually exclusive by config: bridgeTools is one value. The
	// mixed note requires a probe dep: without one the catalog is unknown,
	// and a note for a tool the engine cannot call is worse than none.
	const codemodeMixedNote =
		config.bridgeTools === "all" && (deps.catalogHasTool || deps.hasActiveTool) && codemodeBridged;
	// The ACP note ships only when the engine's catalog actually declares
	// pi's builtins: bridgeTools "all" on ACP AND an active shell (bash or
	// powershell, issue #83; pi can start with a narrowed toolset, and a
	// hidden shell means there is no bridge shell to steer commands to). It
	// lists only the active direct builtins; a throwing probe falls back to
	// the full list. Same staleness window as codemodeNote: a /agy bridge flip
	// re-reads on the next conversation, the held one keeps its note until then.
	// Fallback when the probe is absent or throws: every core builtin, minus
	// powershell off Windows (it only exists there).
	const fallbackDirect: readonly string[] = PI_DEFAULT_TOOL_NAMES.filter(
		(name) => name !== "powershell" || process.platform === "win32",
	);
	let activeDirect: readonly string[] = fallbackDirect;
	try {
		if (deps.hasActiveTool) {
			const probe = deps.hasActiveTool;
			activeDirect = PI_DEFAULT_TOOL_NAMES.filter((name) => probe(name));
		}
	} catch {
		activeDirect = fallbackDirect;
	}
	const acpNote = deps.engine === "acp" && config.bridgeTools === "all" ? acpToolNote(activeDirect) : "";
	// Lean agent mode: notes suppressed (see toolNotes); latched at factory
	// time because the spawned process only saw the flag at spawn.
	const lean = deps.leanAgent === true;
	// Issue #93: when the codemode routing policy carries argument-aware
	// exemptions, the prompt must state them (the base tool-priority note tells
	// the model to never use native invoke_subagent when pi has a delegation
	// tool). Scope mirrors the policy itself: ACP + codemode bridgeTools + deny
	// + lean off.
	// The policy gates on pi's ACTIVE tools (activeCodemodePolicy(pi.getActiveTools())),
	// not on bridged-catalog membership: under bridgeTools "codemode" the
	// catalog excludes core builtins like `read`, so catalogHasTool("read")
	// is false while the base read_file deny is active. codemode itself is
	// gated on the live catalog probe (codemodeBridged).
	const codemodeAllowNote =
		deps.engine === "acp" && config.bridgeTools === "codemode" && config.codemodeNativeTools === "deny" && !lean
			? codemodeAllowanceNote(config.codemodeNativeRules, (name) => {
					if (name === "codemode") return codemodeBridged;
					try {
						return deps.hasActiveTool?.(name) ?? true;
					} catch {
						return true;
					}
				})
			: undefined;
	// User prompt appendix (issue #59): rides the system prompt block after
	// the bridge notes; lean skips it (the lean body is the protocol). Read
	// per dispatch: an edit applies on the next shipped block, gated by the
	// systemPrompt hash like any other prompt change.
	// Isolated nested completions (issue #92) always ship the caller's system
	// prompt (they have no bound conversation to inherit it from) and never
	// read the pi prompt appendix.
	const includeSystemPrompt = deps.isolated === true || Boolean(config.systemPrompt);
	const userAppend = lean || deps.isolated ? { text: "", truncated: false } : readPromptAppendix();
	if (userAppend.truncated && !promptAppendCapWarned) {
		promptAppendCapWarned = true;
		deps.log?.("prompt-append-capped", { cap: PROMPT_APPEND_CAP }, "warn");
	}
	const sysWithAppend = (raw: string | undefined): string | undefined =>
		raw !== undefined && userAppend.text ? `${raw}\n\n${userAppend.text}` : raw;
	// The sync orchestrator for THIS pass when the sync gate dispatched; the
	// settle (and the park persist) sit outside the fresh-pass block, so the
	// binding is function-level (the round-1 settle scope trap).
	let syncTurn: AcpHistorySync | undefined;
	let syncBudgetFallbackSync: AgySession["sync"] | undefined;
	let syncBudgetFresh = false;
	// The mid-session system-prompt decision for THIS dispatching pass (issue
	// #45). Set by the sync gate or the digest gate below; read by the settle
	// and park writes, which claim hash+count only on delivery proof.
	let sysPlan: SysPromptPlan | undefined;
	let deliveredSysPrompt: string | undefined;
	let leanSystemPrompt: string | undefined;
	let foldedSysPromptToPin: string | undefined;
	let foldedSysPromptState: boolean | undefined;
	// Isolated nested completions run on a sealed tool-less driver that strips
	// leanSystemPrompt; never fold there or when the lean resolver would skip.
	const leanFoldEnabled =
		lean &&
		!deps.isolated &&
		engine === "acp" &&
		includeSystemPrompt &&
		config.acp.leanSystemPrompt &&
		(deps.canFoldLean?.() ?? true);
	const resolveFoldedSys = (
		ship: SysPromptPlan["ship"],
		composed: string | undefined,
		rawSys: string | undefined,
		targetConvId: string | undefined,
		priorFolded: boolean | undefined,
	): { inline: string | undefined; delta: boolean; folded: string | undefined; pin: string | undefined; foldedState: boolean | undefined } => {
		if (!leanFoldEnabled) {
			if (ship === "fresh" || ship === "update") {
				return { inline: rawSys, delta: false, folded: undefined, pin: undefined, foldedState: false };
			}
			// A folded conversation lost folding mid-session (canFoldLean turned
			// false or leanSystemPrompt flipped off): ship inline once so the
			// instructions are not silently dropped on the next respawn.
			if (priorFolded && rawSys) {
				return { inline: rawSys, delta: false, folded: undefined, pin: undefined, foldedState: false };
			}
			return { inline: undefined, delta: false, folded: undefined, pin: undefined, foldedState: priorFolded };
		}
		const pinned = targetConvId ? foldedSysPromptByConversation.get(targetConvId) : undefined;
		const scrubComposed = (): string | undefined => {
			if (!composed) return undefined;
			const scrub = carrierScrubInfo(composed);
			if (scrub.text.trim().length === 0) return undefined;
			deps.log?.("sysprompt-scrub", { opening: scrub.opening, docsLine: scrub.docsLine }, "info");
			return scrub.text;
		};
		if (ship === "fresh") {
			const scrubbed = scrubComposed();
			if (scrubbed) return { inline: undefined, delta: false, folded: scrubbed, pin: scrubbed, foldedState: true };
			return { inline: rawSys, delta: false, folded: undefined, pin: undefined, foldedState: false };
		}
		if (ship === "update") {
			const prev = targetConvId ? deliveredSysPromptByConversation.get(targetConvId) : undefined;
			const tail = sysPromptSuffixDelta(prev, composed ?? "");
			if (tail !== undefined) {
				// Additive append: keep the pinned native carrier to preserve the
				// server prefix cache and avoid recycling agy acp.
				const keepFolded = pinned ?? scrubComposed();
				return { inline: tail, delta: true, folded: keepFolded, pin: keepFolded, foldedState: keepFolded ? true : false };
			}
			// Non-additive edit (including reverting a delta back to BASE):
			// replace the native carrier AND ship the full update block inline
			// so prior inline deltas or rules are explicitly superseded.
			const scrubbed = scrubComposed();
			return {
				inline: rawSys,
				delta: false,
				folded: scrubbed,
				pin: scrubbed,
				foldedState: scrubbed ? true : false,
			};
		}
		// Continuation: re-send and re-pin the folded prompt so respawns and
		// restarts/LRU evictions do not recycle on every changing prompt.
		const nextFolded = pinned ?? (composed ? carrierScrubInfo(composed).text || undefined : undefined);
		return {
			inline: undefined,
			delta: false,
			folded: nextFolded,
			pin: nextFolded,
			foldedState: nextFolded ? true : priorFolded,
		};
	};
	// Record fields for the settle/park writes: plan claims on delivery proof,
	// otherwise preserve whatever the record holds (store.set replaces the
	// whole record - dropping the fields would silently reset the baseline
	// and the update count on turns that never read them, e.g. continuations).
	const sysRecordFields = (delivered: boolean): Pick<AgySession, "systemPromptHash" | "systemPromptUpdates" | "systemPromptFolded"> => {
		const hash = delivered && sysPlan?.claimHash !== undefined ? sysPlan.claimHash : existing?.systemPromptHash;
		const updates = delivered && sysPlan?.claimUpdates !== undefined ? sysPlan.claimUpdates : existing?.systemPromptUpdates;
		const folded = delivered && foldedSysPromptState !== undefined ? foldedSysPromptState : existing?.systemPromptFolded;
		return {
			...(hash !== undefined ? { systemPromptHash: hash } : {}),
			...(updates !== undefined ? { systemPromptUpdates: updates } : {}),
			...(folded !== undefined ? { systemPromptFolded: folded } : {}),
		};
	};
	// Name of the carrier agent staged for THIS turn's fresh conversation, if
	// any. Recorded into stagedAgentByConversation once the outcome binds the
	// conversation id, so later gate-closed turns pass the same agent.
	let stagedAgentName: string | undefined;
	const active = isContinuation ? deps.driver.reentry() : null;
	if (active) {
		handle = active;
	} else {
		// Dead turn: claim NOW (single-use). A live turn claims after outcome
		// instead — claiming here would eat the post-outcome recovery.
		if (!ephemeral) late.push(...collectStranded());
		redeliverySideTrip = redeliveryConversation !== undefined && redeliveryConversation !== existing?.conversationId;
		// A steer with a bound conversation leads the fresh dispatch instead of
		// stopping quietly: the trailing user run becomes the prompt, so the
		// message is answered rather than dropped or left to the digest window.
		// The sweep below must not re-deliver what that dispatch just shipped.
		const steerCanLead = steered.length > 0 && Boolean(existing?.conversationId);
		if (isContinuation && late.length === 0 && !steerCanLead) {
			if (escalatedNames.length === 0) {
				deps.log?.("turn-error", { reason: "tool-result-no-active-turn" }, "warn");
				finalize(stream, blocks, "error", "tool result arrived but no antigravity turn is running");
				return;
			}
			// Escalated results, all already delivered through polls: the model
			// has them in context. Settle quietly instead of erroring.
			appendText(stream, blocks, `[bridge] ${escalatedNames.join(", ")} finished; the result is available via ${POLL_TOOL_NAME}.`);
			finalize(stream, blocks, "stop");
			return;
		}
		if (isContinuation && late.length > 0 && redeliveryConversation === undefined && !existing?.conversationId) {
			// The owning turn ended before binding a conversation (no stamp, no
			// store record): a context-free late prompt would hit a brand-new
			// agy conversation that never asked the question. Release the
			// claims and settle quietly; the result stays pollable and a later
			// pass with a bound conversation can still sweep it.
			for (const l of late) if (l.callId) deps.roundTrips.unclaim(l.callId);
			appendText(stream, blocks, `[bridge] ${escalatedNames.join(", ")} finished, but no conversation is bound to re-deliver into; the result stays available via ${POLL_TOOL_NAME}.`);
			finalize(stream, blocks, "stop");
			return;
		}
		// Fresh pass, or a stranded escalated result being re-delivered.
		// Watermark first: the trailing user run is left-bounded by it, so
		// failed-turn backlog never joins the prompt (issue #24 / issue #1).
		const rawWatermark = existing?.lastMessageCount ?? 0;
		// Boundary fingerprint check (see boundaryFingerprint): a transcript
		// mutated under the stored count (/tree, /fork, context-hook rewrites)
		// resets the delta to the full digest instead of a silently wrong one.
		// Records written before the fingerprint existed (digestBoundary unset)
		// trust the count: the old code advanced it the same way, so reseting
		// would dump a one-time full delta of history agy already holds.
		const storedBoundary = existing?.digestBoundary;
		const boundaryTrusted =
			rawWatermark === 0 ||
			storedBoundary === undefined ||
			storedBoundary === boundaryFingerprint(context.messages[rawWatermark - 1]);
		const watermark = rawWatermark > 0 && boundaryTrusted ? rawWatermark : 0;
		const run = extractTrailingUserRun(context.messages, watermark, boundaryTrusted);
		const userPrompt = run.prompt;
		const images = run.images;
		// Set only when the steer actually ships inside THIS dispatch: a
		// trailing user run carries it (own prompt or images, or joined with
		// late strands by the late-delivery framing). Image-only runs ship with
		// prompt null, so the run counts by images too. Every collected steer
		// must sit inside the run - a steer stranded before runStart (watermark
		// trim, untrusted-boundary fallback) would be lost when the settle
		// advances the watermark past it, so the sweep stays its deliverer and
		// the in-run steer duplicates instead (one duplicate beats a loss).
		// Gating on the run, not on late.length, keeps the sweep off when
		// stranded results ship beside the steer, and keeps it on for
		// late-only synthetic dispatches where the sweep is the steer's only
		// delivery window.
		if (
			isContinuation &&
			steerCanLead &&
			(run.prompt !== null || run.images.length > 0) &&
			steered[0].index >= run.runStart
		)
			steerLedFresh = true;
		// Resume pass (issue #8): pi's retry dropped the failed attempt from the
		// projected context, so the transcript ends in a toolResult or assistant
		// message and there is no user prompt, no pending park, and nothing
		// late. With a bound conversation, agy holds the task history: re-open
		// it with a synthetic resume prompt instead of the hard error below
		// (pi does not retry that error; it stalls unattended sessions). The
		// binding is required: "continue" into a brand-new conversation has no
		// task to continue. Restricted to the two retry tails: an empty
		// transcript (lastRole undefined) and a user tail both keep their
		// existing behavior.
		const lastRole = context.messages[context.messages.length - 1]?.role;
		const hasCompactionSummary = findLastCompactionIdx(context.messages) >= 0;
		const resume =
			!userPrompt &&
			images.length === 0 &&
			late.length === 0 &&
			Boolean(existing?.conversationId) &&
			(lastRole === "toolResult" || lastRole === "assistant");
		// Post-compaction mid-tool-loop resume: session_compact rotated the old
		// agy conversation (so existing is null), and pi's compacted transcript
		// ends in a toolResult or assistant message. Seed a fresh agy
		// conversation with the compaction summary + trailing messages instead
		// of failing with the unretryable "No user message" error.
		const compactionResume =
			!ephemeral &&
			!userPrompt &&
			images.length === 0 &&
			late.length === 0 &&
			!existing?.conversationId &&
			(compactionHandoff || hasCompactionSummary) &&
			(lastRole === "toolResult" || lastRole === "assistant");
		const prompt = resume ? RESUME_PROMPT : compactionResume ? COMPACTION_RESUME_PROMPT : userPrompt;
		if (resume) deps.log?.("resume-turn", { conversation: existing?.conversationId }, "error");
		if (compactionResume) deps.log?.("compaction-resume-turn", { key, handoff: compactionHandoff }, "info");
		// An image-only message (no text) is valid on the ACP engine; only fail
		// when there is nothing at all to send (no text, no images, no late
		// tool results to deliver).
		if (!prompt && images.length === 0 && late.length === 0) {
			deps.log?.("turn-error", { reason: "no-user-message" }, "error");
			finalize(stream, blocks, "error", "No user message to send to agy.");
			return;
		}
		// Late and resume turns re-open the conversation with a synthetic
		// prompt; the digest would re-send context agy already holds (against a
		// stale watermark: a failed pass never advances it), so skip it.
		// Post-compaction handoff / compactionResume always ships the digest
		// once even if config.digest is false, because the old agy conversation
		// was rotated and the fresh conversation has no prior history.
		// A joined run can outgrow the stream-json silent-drop cap on its own
		// (issue #24): the digest budget used to absorb these bytes. Truncate
		// oldest-first, keeping the newest run members; synthetic resume
		// prompts have no run behind them and keep their existing behavior.
		let deliveredPrompt = prompt ?? "";
		let runTruncated = false;
		if (engine !== "acp" && run.texts.length > 0) {
			const budget = STREAM_JSON_PROMPT_CAP - STREAM_JSON_PROMPT_MARGIN;
			if (Buffer.byteLength(deliveredPrompt, "utf8") > budget) {
				const kept: string[] = [];
				let used = 0;
				for (let i = run.texts.length - 1; i >= 0; i--) {
					const cost = Buffer.byteLength(run.texts[i], "utf8") + 2;
					if (used + cost > budget - 16) break;
					kept.unshift(run.texts[i]);
					used += cost;
				}
				runTruncated = true;
				if (kept.length > 0) {
					deliveredPrompt = `[truncated]\n${kept.join("\n\n")}`;
				} else {
					// A single member bigger than the whole budget: hard-slice it
					// (visible truncation) rather than ship a silently dropped
					// turn (issue #2) or an empty prompt.
					const head = Buffer.from(run.texts[run.texts.length - 1], "utf8").subarray(0, Math.max(0, budget - 32));
					deliveredPrompt = `[truncated]\n${head.toString("utf8")}`;
				}
			}
		}
		// --- sync handoff mode (opt-in via AGY_HANDOFF=sync, ACP-only) ---
		// The checkpoint/plan owns continuity instead of the digest: history
		// ships as a framed resource block, the record persists the zeroed
		// contract, and the settle bypasses the digest store writes. Legacy
		// paths (late/strand redelivery, retry-dropped resume, post-compaction
		// resume) and the churn latch stay on the digest flow.
		// A fresh dispatch of the trailing user run opens a new steering window:
		// everything up to here is the prompt the turn carries, so mid-park
		// steers must land strictly after this index. Synthetic prompts (late
		// strands, resume, compaction seeding) do NOT open one - their context
		// may still hold undelivered steers. A steerLedFresh dispatch joins the
		// steer into its prompt even with strands, so it owns a window too:
		// the sweep that would normally claim the steer stays off.
		if ((!resume && !compactionResume && late.length === 0) || steerLedFresh) {
			// Ephemeral passes key a synthetic id; a cursor for it would leak.
			if (!ephemeral) steerCursors.set(key, { dispatchedAt: messageCount, deliveredThrough: 0 });
		}
		const wantDigest = (config.digest || compactionHandoff || compactionResume) && !runTruncated;
		const buildFreshDigestSwap = (imgs: Array<{ data: string; mimeType: string }>) => {
			const fbSys = includeSystemPrompt ? getCurrentSystemPrompt(context.messages) || undefined : undefined;
			const freshDigest = wantDigest
				? buildContextDigestResult(context.messages, 0, {
						bound: false,
						maxChars: config.acp.digestMaxChars,
						end: run.runStart,
						includeLast: compactionResume,
					})
				: null;
			if (!fbSys && !freshDigest?.text) return undefined;
			return {
				prompt: buildFullPrompt(fbSys, "", deliveredPrompt, { codemodeOnly: codemodeNote, codemodeMixed: codemodeMixedNote, acpNote, codemodeAllow: codemodeAllowNote, lean, userAppend: userAppend.text, elicitation: config.acp.elicitation }) + stageImageNote(imgs),
				contextBlock: freshDigest?.text
					? {
							uri: `urn:pi-bridge:context-digest/fresh/${messageCount}`,
							text: `${DIGEST_PREAMBLE}\n\n${freshDigest.text}`,
						}
					: undefined,
			};
		};
		const handoffRuntime = deps.handoffRuntime;
		const syncTurnRequested = config.handoff === "sync" && engine === "acp";
		if (
			syncTurnRequested &&
			!ephemeral &&
			!isContinuation &&
			late.length === 0 &&
			!compactionResume &&
			!redeliveryConversation &&
			!existing?.sync?.digestFallback
		) {
			const candidate = new AcpHistorySync(context.messages, existing, { isBacklogShape: isBacklogUserShape, canReadFiles });
			// A retry-dropped resume (issue #8) stays on the digest flow unless
			// the sync planner recognized it as a clean-stall retry (issue #91).
			if (!resume || candidate.plan.kind === "resume") syncTurn = candidate;
		}
		if (syncTurn) {
			const turn = syncTurn;
			deps.log?.(
				"sync-plan",
				{ key, kind: turn.plan.kind, reason: turn.plan.reason, fresh: turn.freshConversation, history: turn.plan.history.length },
				"info",
			);
			if (existing && turn.plan.kind === "rebuild" && turn.plan.reason === "changed-prefix") {
				// Count ONLY transcript churn (the checkpoint exists but the
				// prefix moved: per-turn context-hook rewrites). Failure-induced
				// rebuilds (invalidReason, unsettled submissions, first-enable
				// missing checkpoints) are transient and must never pin the
				// session to digest.
				const streak = (handoffRuntime?.rebuildStreak.get(key) ?? 0) + 1;
				handoffRuntime?.rebuildStreak.set(key, streak);
				if (streak >= 3 && !existing.sync?.digestFallback) {
					turn.markDigestFallback();
					deps.log?.("sync-churn-fallback", { key, streak }, "warn");
				}
			} else if (turn.plan.kind !== "rebuild") {
				handoffRuntime?.rebuildStreak.delete(key);
			}
			// Sync dispatches are plain except a clean-stall resume retry, which
			// defers a pending prompt update to the next plain turn.
			const syncSys = includeSystemPrompt ? getCurrentSystemPrompt(context.messages) || undefined : undefined;
			const syncComposed = sysWithAppend(syncSys);
			sysPlan = planSystemPrompt({
				enabled: includeSystemPrompt,
				engineIsAcp: true,
				current: syncComposed,
				bound: !turn.freshConversation,
				storedHash: existing?.systemPromptHash,
				storedUpdates: existing?.systemPromptUpdates,
				plain: !resume,
			});
			if (sysPlan.capped && !sysCapWarned.has(key)) {
				sysCapWarned.add(key);
				deps.log?.("sysprompt-update-capped", { key, updates: existing?.systemPromptUpdates }, "warn");
			}
			if (sysPlan.ship === "fresh" || sysPlan.ship === "update") {
				deliveredSysPrompt = syncComposed;
			}
			const resolved = resolveFoldedSys(
				sysPlan.ship,
				syncComposed,
				syncSys,
				turn.boundConversationId ?? undefined,
				turn.freshConversation ? undefined : existing?.systemPromptFolded,
			);
			const sys = resolved.inline;
			const syncDelta = resolved.delta;
			leanSystemPrompt = resolved.folded;
			foldedSysPromptToPin = resolved.pin;
			foldedSysPromptState = resolved.foldedState;
			const syncImages = [...images, ...late.flatMap((l) => l.images ?? [])];
			let syncInput: ReturnType<AcpHistorySync["inputFor"]> | undefined;
			try {
				syncInput = turn.inputFor({
					prompt: buildFullPrompt(sys, "", deliveredPrompt, { codemodeOnly: codemodeNote, codemodeMixed: codemodeMixedNote, acpNote, codemodeAllow: codemodeAllowNote, lean, userAppend: userAppend.text, sysPromptUpdate: sysPlan.ship === "update" && !syncDelta, sysPromptDelta: syncDelta, elicitation: config.acp.elicitation }) + stageImageNote(syncImages),
					images: syncImages,
				});
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (err instanceof OutboundFrameBudgetError && wantDigest && turn.plan.history.length > 0) {
					turn.markDigestFallback();
					syncBudgetFallbackSync = turn.record().sync;
					syncBudgetFresh = turn.freshConversation;
					syncTurn = undefined;
					deps.log?.("sync-budget-fallback", { key, reason: turn.plan.reason, error: msg }, "warn");
				} else {
					deps.log?.("turn-error", { reason: "dispatch-failed", error: msg }, "error");
					finalize(stream, blocks, "error", err instanceof OutboundFrameBudgetError ? msg : isAuthErrorMessage(msg) ? authErrorMessage() : `agy failed to start: ${msg}`);
					return;
				}
			}
			if (syncInput) {
				try {
					turn.bound(key);
					turn.dispatching();
					handle = await deps.driver.run({
						cwd,
						model: agyModel,
						effort,
						mode: config.mode,
						skipPermissions: config.skipPermissions,
						timeoutMin: config.turnTimeoutMin,
						inactivityMin: config.inactivityTimeoutMin,
						conversationId: turn.boundConversationId,
						leanSystemPrompt,
						prompt: syncInput.prompt,
						images: syncInput.images,
						agent: config.agent,
						contextBlock: syncInput.contextBlock,
						onSessionBound: ({ sessionId }) => {
							turn.adoptBinding(sessionId);
							if (!rotationGuardArmed()) {
								const rec = turn.record();
								if (rec.conversationId) store.set(key, { ...rec, conversationId: rec.conversationId, ...sysRecordFields(false) });
							}
						},
						onSessionLoadFailed: () => {
							// session/load died: re-plan as a rebuild and ship the whole
							// history to a fresh conversation; the gate re-opens there.
							// The swap prompt is a fresh block into a NEW conversation:
							// re-plan so the settle claims that decision. Keeping the
							// bound plan would land the dead binding's update claim on
							// the new conversation (inflated update count, or a capped
							// plan pinning the new conversation to the old hash).
							sysPlan = planSystemPrompt({
								enabled: includeSystemPrompt,
								engineIsAcp: true,
								current: syncComposed,
								bound: false,
								storedHash: undefined,
								storedUpdates: undefined,
								plain: true,
							});
							deliveredSysPrompt = syncComposed;
							leanSystemPrompt = undefined;
							foldedSysPromptToPin = undefined;
							foldedSysPromptState = false;
							try {
								const fresh = turn.loadFailed({
									prompt:
										buildFullPrompt(includeSystemPrompt ? getCurrentSystemPrompt(context.messages) || undefined : undefined, "", deliveredPrompt, { codemodeOnly: codemodeNote, codemodeMixed: codemodeMixedNote, acpNote, codemodeAllow: codemodeAllowNote, lean, userAppend: userAppend.text, elicitation: config.acp.elicitation }) +
										stageImageNote(syncImages),
									images: syncImages,
								});
								// Re-arm the settle: loadFailed invalidated and re-planned
								// (phase syncing), and the swap prompt below is the turn's
								// real dispatch — without this the settle finds a
								// non-settleable coordinator and forces a second rebuild.
								turn.bound(key);
								turn.dispatching();
								return { prompt: fresh.prompt, contextBlock: fresh.contextBlock, images: fresh.images };
							} catch (err) {
								if (!(err instanceof OutboundFrameBudgetError) || !wantDigest) throw err;
								const swap = buildFreshDigestSwap(syncImages);
								if (!swap) throw err;
								turn.markDigestFallback();
								deps.log?.("sync-budget-fallback", { key, reason: "session-load-failed", error: err.message }, "warn");
								const packedSwap = packPromptFrame(
									{ prompt: swap.prompt, images: toFrameImages(syncImages, "request"), contextBlock: swap.contextBlock },
									{ canReadFiles },
								);
								turn.bound(key);
								turn.dispatching();
								return {
									prompt: packedSwap.prompt,
									...(packedSwap.images.length ? { images: packedSwap.images } : {}),
									...(packedSwap.contextBlock ? { contextBlock: packedSwap.contextBlock } : {}),
								};
							}
						},
						signal: options?.signal,
					});
					handoffRuntime?.mode.set(key, "sync");
				} catch (err) {
					if (options?.signal?.aborted) {
						finalize(stream, blocks, "aborted", "Operation aborted");
						return;
					}
					const msg = err instanceof Error ? err.message : String(err);
					deps.log?.("turn-error", { reason: "dispatch-failed", error: msg }, "error");
					finalize(stream, blocks, "error", err instanceof OutboundFrameBudgetError ? msg : isAuthErrorMessage(msg) ? authErrorMessage() : `agy failed to start: ${msg}`);
					return;
				}
			}
		}
		const promptBytes = Buffer.byteLength(deliveredPrompt, "utf8");
		// A truncated run ships alone: the digest budget is spent, and a
		// marker-only digest beside a sliced prompt is noise that also breaks
		// agy's server-side prompt cache.
		const digestBound = !syncBudgetFresh && Boolean(existing?.conversationId);
		const maxChars = digestMaxCharsForEngine(engine, promptBytes, config.acp.digestMaxChars);
		// A late delivery into a conversation agy already holds stays digest-less
		// (the digest would re-send context agy has); into a fresh conversation
		// (post-preempt rotation, #33) the late prompt is the FIRST thing agy
		// sees, so the digest must ship with it.
		const digestSkipsLate = late.length > 0 && Boolean(existing?.conversationId);
		const digestRes =
			!syncTurn &&
			wantDigest && maxChars !== null && !digestSkipsLate && !resume
				? buildContextDigestResult(context.messages, syncBudgetFresh ? 0 : watermark, {
						bound: digestBound,
						seenSummaryId: syncBudgetFresh ? undefined : existing?.digestSummaryId,
						maxChars,
						end: run.runStart,
						includeLast: compactionResume,
					})
				: undefined;
		const digest = digestRes?.text ?? "";
		// Byte-level fail closed (issue #2): the char budget over-reserves for
		// ASCII but a multibyte digest can still exceed the remaining byte
		// room. ACP carries no prompt cap, so the check is stream-json only.
		const digestFinal =
			digest &&
			engine !== "acp" &&
			promptBytes + STREAM_JSON_PROMPT_MARGIN + Buffer.byteLength(digest, "utf8") > STREAM_JSON_PROMPT_CAP
				? ""
				: digest;
		// Watermark delivery invariant (issue #25 follow-up): the record may
		// only claim what reached agy. When a built digest failed the byte
		// check, nothing shipped, so the settle write HOLDS the pre-turn
		// watermark - the whole window re-offers next turn, duplicating
		// nothing because nothing arrived. (maxChars null is defensive: a
		// spent budget co-occurs with runTruncated, which skips the digest
		// deliberately.) Partial renders (budget cut the oldest turns) still
		// advance: the hole can never re-fit under the newest-first budget,
		// and re-offering it every turn would re-embed cap-sized duplicate
		// blocks into agy's DB; the hole is logged instead.
		const digestDropped = wantDigest && (maxChars === null || (digest !== "" && !digestFinal));
		if (digestDropped) {
			nextCount = existing?.lastMessageCount ?? watermark;
			nextBoundary = existing?.digestBoundary;
		}
		if (!syncTurn)
			deps.log?.(
				"digest",
				{
					engine,
					bound: Boolean(existing?.conversationId),
					maxChars,
					bytes: digestFinal ? Buffer.byteLength(digestFinal, "utf8") : 0,
					windowStart: digestRes?.windowStart,
					windowEnd: digestRes?.windowEnd,
					deliveredFrom: digestRes?.deliveredFrom,
					shipped: Boolean(digestFinal),
				},
				digestDropped ? "warn" : "info",
			);
		// The delivered summary id persists only when a digest actually shipped:
		// late/resume/budget-skipped turns carry the previous id forward so the
		// summary is not lost to a turn that never delivered it.
		if (digestFinal) {
			const deliveredIdx = findLastCompactionIdx(context.messages);
			settleSummaryId = deliveredIdx >= 0 ? compactionFingerprint(context.messages[deliveredIdx]) : undefined;
		}
		// G1 delivery per engine. stream-json: digest rides inline in the prompt
		// (the CLI has no context channel). ACP: the server advertises
		// `embeddedContext`, so the digest ships as a native resource block
		// instead of prompt text (plan phase 3). The preamble framing goes INTO
		// the block: an unlabeled blob of other-agent turns is a mild injection
		// surface, and the model needs the use-for-continuity-only instruction.
		// The uri is suffixed per turn so a deduping server cannot serve stale
		// content on turn 2+.
		const embeddedDigest = deps.engine === "acp" && digestFinal ? digestFinal : undefined;
		// G10: fresh conversations ship the block; on ACP a bound conversation
		// whose prompt changed mid-session ships one update block (issue #45).
		// stream-json stays fresh-only: its delivery is a staged agent file
		// fixed per process, and an inline block risks the ~25KB silent drop
		// that leaves a conversation permanently unresponsive (issue #2, probed
		// 2026-09-30). ACP keeps the inline block (JSON-RPC transport; --agent
		// is a CLI feature). A user-configured agent always wins: never clobber.
		const rawSysPrompt = includeSystemPrompt ? getCurrentSystemPrompt(context.messages) || undefined : undefined;
		const rawComposed = sysWithAppend(rawSysPrompt);
		if (!syncTurn) {
			sysPlan = planSystemPrompt({
				enabled: includeSystemPrompt,
				engineIsAcp: deps.engine === "acp",
				current: rawComposed,
				bound: digestBound,
				storedHash: syncBudgetFresh ? undefined : existing?.systemPromptHash,
				storedUpdates: syncBudgetFresh ? undefined : existing?.systemPromptUpdates,
				// Late strands, resume seeds and compaction tails are synthetic
				// prompts: the update waits for the next plain user turn.
				plain: !resume && !compactionResume && late.length === 0,
			});
			if (sysPlan.capped && !sysCapWarned.has(key)) {
				sysCapWarned.add(key);
				deps.log?.("sysprompt-update-capped", { key, updates: existing?.systemPromptUpdates }, "warn");
			}
		}
		const digestTargetConvId = syncBudgetFresh ? undefined : (redeliveryConversation ?? existing?.conversationId ?? undefined);
		let sysPrompt: string | undefined;
		let digestDelta = false;
		if (!syncTurn && sysPlan !== undefined) {
			if (sysPlan.ship === "fresh" || sysPlan.ship === "update") {
				deliveredSysPrompt = rawComposed;
			}
			const resolved = resolveFoldedSys(
				sysPlan.ship,
				rawComposed,
				rawSysPrompt,
				digestTargetConvId,
				syncBudgetFresh ? undefined : existing?.systemPromptFolded,
			);
			sysPrompt = resolved.inline;
			digestDelta = resolved.delta;
			leanSystemPrompt = resolved.folded;
			foldedSysPromptToPin = resolved.pin;
			foldedSysPromptState = resolved.foldedState;
		}
		let agent = config.agent;
		if (deps.engine !== "acp") {
			if (sysPrompt && !config.agent) {
				const stagedBody = [
					SYSTEM_PROMPT_PREAMBLE,
					rawSysPrompt,
					toolNotes({ codemodeOnly: codemodeNote, codemodeMixed: codemodeMixedNote, acpNote, lean }),
					...(userAppend.text ? [userAppend.text] : []),
				].join("\n\n");
				const stagedName = stageSyspromptAgent(stagedBody);
				if (stagedName) {
					// Issue #30 telemetry: separates "scrub ran, still 429" from
					// "pi reworded upstream and the scrub no longer matches".
					const scrub = carrierScrubInfo(stagedBody);
					deps.log?.("sysprompt-scrub", { opening: scrub.opening, docsLine: scrub.docsLine }, "info");
					agent = stagedName;
					sysPrompt = undefined;
					stagedAgentName = stagedName;
				}
				// Staging failed: inline fallback. The silent-drop guard below
				// keeps the resulting cap failure visible instead of quiet.
			} else if (sysPrompt && config.agent && !warnedUserAgentConflict) {
				warnedUserAgentConflict = true;
				deps.log?.(
					"sysprompt-agent-conflict",
					{ agent: config.agent, effect: "system prompt ships inline in the prompt (over-cap drop risk)" },
					"warn",
				);
			} else if (!sysPrompt && !config.agent && existing?.conversationId) {
				// Gate closed (bound conversation): pass the carrier staged for
				// THIS conversation, if any, so the driver profile never drifts on
				// "agent" and a respawned process reloads its own instructions.
				agent = stagedAgentByConversation.get(existing.conversationId);
			}
		}
		// Late/stranded image results ride driver.run images (the redelivery
		// prompt is text-only); user-message images ride them on ACP natively
		// and staged files on stream-json.
		const runImages = [...images, ...late.flatMap((l) => l.images ?? [])];
		// Issue #25: an ACP session/load failure silently creates a fresh agy
		// conversation mid-turn, and the bound-mode prompt (G10 gate closed by
		// the binding, bound:true digest skipping own turns) would ship blind.
		// This variant is built as-if-fresh; the driver swaps it in only when
		// the load actually fails. stream-json cannot detect that drop, so it
		// is ACP-only.
		const requestConversation = syncBudgetFresh ? null : (redeliveryConversation ?? existing?.conversationId ?? null);
		const acpFallback =
			!syncTurn && engine === "acp" && requestConversation && !resume && late.length === 0
				? buildFreshDigestSwap(runImages)
				: undefined;
		// Late delivery keeps the context-free framing only when agy already
		// holds the conversation; a fresh conversation gets the full composition
		// (system prompt + digest) with the late results appended (#33).
		const freshLate = late.length > 0 && !existing?.conversationId;
		const fullPrompt =
			(late.length > 0 && !freshLate
				? buildLateResultPrompt(late, deliveredPrompt || undefined)
				: buildFullPrompt(sysPrompt, embeddedDigest ? "" : digestFinal, deliveredPrompt, {
						codemodeOnly: codemodeNote,
						codemodeMixed: codemodeMixedNote,
						acpNote,
						codemodeAllow: codemodeAllowNote,
						lean,
						userAppend: userAppend.text,
						elicitation: config.acp.elicitation,
						// Inert unless sysPrompt is set (update ship): the preamble
						// swap only applies inside a shipped block.
						sysPromptUpdate: sysPlan?.ship === "update" && !digestDelta,
						sysPromptDelta: digestDelta,
					}) + (freshLate ? `\n\n${buildLateResultPrompt(late)}` : "")) +
			stageImageNote(runImages);
		if (!syncTurn) {
			try {
				// ACP frames over the budget offload images instead of silently
				// hitting the engine truncation band (issue #56). The fallback is
				// packed on its own: its prompt differs, so it cannot share a result.
				const digestContextBlock = embeddedDigest
					? { uri: `urn:pi-bridge:context-digest/${messageCount}`, text: `${DIGEST_PREAMBLE}\n\n${embeddedDigest}` }
					: undefined;
				const packedMain =
					engine === "acp"
						? packPromptFrame(
								{ prompt: fullPrompt, images: toFrameImages(runImages, "request"), contextBlock: digestContextBlock },
								{ canReadFiles },
							)
						: undefined;
				const fallback = acpFallback
					? (() => {
							const packed = packPromptFrame(
								{
									prompt: acpFallback.prompt,
									images: toFrameImages(runImages, "request"),
									contextBlock: acpFallback.contextBlock,
								},
								{ canReadFiles },
							);
							return { prompt: packed.prompt, contextBlock: packed.contextBlock, images: packed.images.length > 0 ? packed.images : undefined };
						})()
					: undefined;
				handle = await deps.driver.run({
					cwd,
					model: agyModel,
					effort,
					mode: config.mode,
					skipPermissions: config.skipPermissions,
					timeoutMin: config.turnTimeoutMin,
					inactivityMin: config.inactivityTimeoutMin,
					conversationId: redeliveryConversation ?? existing?.conversationId ?? null,
					leanSystemPrompt,
					prompt: packedMain?.prompt ?? fullPrompt,
					images: packedMain ? (packedMain.images.length > 0 ? packedMain.images : undefined) : runImages.length > 0 ? runImages : undefined,
					agent,
					fallback,
					contextBlock: packedMain ? packedMain.contextBlock : digestContextBlock,
					signal: options?.signal,
				});
				if (!ephemeral) handoffRuntime?.mode.set(key, "digest");
				digestDispatched = true;
			} catch (err) {
				// Release stranded claims: the delivery never started, so the next
				// pass must find them undelivered (tombstone-borne items have no
				// callId and stay consumed, as before).
				for (const l of late) if (l.callId) deps.roundTrips.unclaim(l.callId);
				if (options?.signal?.aborted) {
					finalize(stream, blocks, "aborted", "Operation aborted");
					return;
				}
				const msg = err instanceof Error ? err.message : String(err);
				deps.log?.("turn-error", { reason: "driver-start-failed", error: msg }, "error");
				finalize(
					stream,
					blocks,
					"error",
					err instanceof OutboundFrameBudgetError ? msg : isAuthErrorMessage(msg) ? authErrorMessage() : `agy failed to start: ${msg}`,
				);
				return;
			}
		}
	}

	if (!handle) {
		// Unreachable in practice: every non-finalized path above dispatched a
		// turn. Fail visibly instead of arguing with the type checker.
		finalize(stream, blocks, "error", "agy turn was not dispatched");
		return;
	}

	ensureStarted(stream, blocks);
	const diffCtx = new TurnDiffContext(createExecGitOps());
	// Background latch: one WaitMsBeforeAsync-shaped native call this turn is
	// enough; the watcher arms at the settled end, filtered by turnStartMs so
	// the cumulative task dir never re-reports older turns' logs.
	const turnStartMs = Date.now();
	let nativeBackgroundSeen = false;
	// Issue #16 guard: after thought/tool activity only the strict agy notice
	// signature reclassifies, checked against the text emitted after the last
	// non-text activity (tailText); text-only turns keep the loose detection.
	let sawToolOrThought = false;
	let tailText = "";
	const feats: ActivityFeatures = {
		replay: deps.replay,
		nativeActive: deps.nativeActive,
		roundTrips: deps.roundTrips,
		engine: deps.engine,
		onNativeEvent: deps.onNativeEvent,
		onBackgroundArg: () => {
			nativeBackgroundSeen = true;
		},
		roster: deps.roster,
		log: deps.log,
	};

	const drainTurn = async (h: TurnHandle): Promise<"parked" | undefined> => {
		for (;;) {
			const activity = await h.next();
			if (!activity) break;
			if (activity.type === "text") {
				tailText += activity.delta;
			} else if (activity.type !== "usage") {
				sawToolOrThought = true;
				tailText = "";
			}
			if (consumeActivity(stream, blocks, activity, diffCtx, cwd, feats) === "parked") return "parked";
		}
	};
	if ((await drainTurn(handle)) === "parked") {
		// A park proves agy got the prompt and is working in this conversation.
		// Persist a first-turn binding now: otherwise a first-ever turn that
		// parks and then dies (failed continuation, process restart) leaves no
		// record, and the retry-dropped tail (issue #8) has nothing to resume
		// into. Only when no record exists: an unbound run() cannot have
		// recreated a conversation, so the snapshot id is the real one, and
		// the staged agent must move with the binding or a stream-json resume
		// re-runs without its carrier-agent profile. A bound ACP turn that
		// shipped an update block also claims its hash here: the park proves
		// the prompt reached the conversation (issue #45).
		if (!ephemeral && !rotationGuardArmed()) {
			const parkedConv = deps.driver.snapshot().conversationId;
			if (parkedConv) {
				if (syncTurn) {
					// Sync persists the zeroed contract with the adopted binding;
					// a rebuild that parked already carried the compaction summary
					// as history, so the latch has no second consumer.
					syncTurn.adoptBinding(parkedConv);
					const rec = syncTurn.record();
					if (rec.conversationId) {
						store.set(key, { ...rec, conversationId: rec.conversationId, ...sysRecordFields(true) });
						rememberDeliveredSysPrompt(rec.conversationId, deliveredSysPrompt);
						rememberFoldedSysPrompt(rec.conversationId, foldedSysPromptToPin);
					}
					if (syncTurn.freshConversation) deps.pendingCompactionHandoff?.delete(key);
				} else if (!existing) {
					store.set(key, {
						conversationId: parkedConv,
						lastStepIdx: -1,
						lastMessageCount: nextCount,
						digestBoundary: nextBoundary,
						digestSummaryId: settleSummaryId,
						...sysRecordFields(true),
					});
					rememberDeliveredSysPrompt(parkedConv, deliveredSysPrompt);
					rememberFoldedSysPrompt(parkedConv, foldedSysPromptToPin);
					deps.pendingCompactionHandoff?.delete(key);
					if (stagedAgentName) stagedAgentByConversation.set(parkedConv, stagedAgentName);
				} else if (sysPlan?.ship === "update" && parkedConv === existing.conversationId) {
					// A park proves the prompt reached the conversation: claim the
					// update so the continuation settle never re-ships it.
					store.set(key, { ...existing, conversationId: parkedConv, ...sysRecordFields(true) });
					rememberDeliveredSysPrompt(parkedConv, deliveredSysPrompt);
					rememberFoldedSysPrompt(parkedConv, foldedSysPromptToPin);
				}
			}
		}
		return;
	}

	let outcome = await handle.outcome;
	// Issue #2 recovery paths. agy's stream-json prompt path silently drops an
	// over-cap turn (SUCCESS, empty response, zero usage, NO model step) and a
	// dropped turn leaves the conversation permanently unresponsive, so both
	// failures clear the binding instead of settling a quiet empty reply —
	// settling OK here would persist a dead conversation for every later turn
	// (probe 2026-09-30: resume of a dropped-turn conversation never returns
	// a result frame). stream-json only: the ACP driver leaves the evidence
	// fields undefined. modelOutputSeen === false keeps deadline kills of a
	// turn that demonstrably worked (it parked, so a model step arrived) on
	// the plain retryable error path: "conversation is dead" would be wrong
	// for a first turn, and deleting a park-time binding (issue #8) would
	// strip the retry of its conversation.
	const silentDrop = outcome.status === "OK" && outcome.modelOutputSeen === false;
	const poisonedResume =
		outcome.status === "ERROR" &&
		outcome.deadline !== undefined &&
		outcome.sawResult === false &&
		outcome.modelOutputSeen === false &&
		Boolean(existing?.conversationId);
	if (silentDrop || poisonedResume) {
		if (!ephemeral && (existing?.conversationId || outcome.conversationId)) {
			store.delete(key);
			if (outcome.conversationId) stagedAgentByConversation.delete(outcome.conversationId);
		}
		deps.log?.(
			"turn-error",
			{
				reason: silentDrop ? "silent-overcap-drop" : "poisoned-conversation",
				conversation: outcome.conversationId ?? null,
			},
			"error",
		);
		// A deadline with no model output is a stall/timeout, not the over-cap
		// signature: label it by its real cause (the deadline guard's recovered-
		// answer probe can settle OK with an empty response after the kill).
		const dropCause = outcome.deadline
			? "the turn hit its time limit and produced no model output"
			: "the prompt was silently dropped (agy discards prompts past ~25KB with no error)";
		finalize(
			stream,
			blocks,
			"error",
			silentDrop
				? `agy returned success but produced no model output: ${dropCause}. Common cause: a very large pasted prompt. The conversation binding was cleared; retry with a smaller prompt.`
				: "agy stopped responding on the resumed conversation (no response frame before the deadline; the conversation is dead). The binding was cleared, so the next antigravity turn starts a fresh conversation.",
		);
		return;
	}
	// Issue #16: agy streams the account quota notice as agent text and ends
	// the turn OK; settle it as a retryable error so provider failover fires.
	// Loose detection on text-only turns, strict signature after thought/tool
	// activity; the full response backs up tailText when a stray activity
	// wiped it. Accepted limit: a notice preceded by prose on the same
	// post-activity text run leaves the start anchor unmet and stays a reply
	// (scanning for the signature anywhere would reclassify real quota
	// prose). The binding is untouched below: the conversation itself is
	// healthy, unlike the silentDrop signature above.
	if (outcome.status === "OK" && !outcome.aborted) {
		const quota = sawToolOrThought
			? detectStrictQuotaNotice(tailText) || detectStrictQuotaNotice(outcome.response)
			: detectQuotaNotice(outcome.response);
		if (quota) {
			// Arming requires the agy signature (shared by every known agy copy):
			// a loose shape match that is really quoted prose must settle as the
			// old one-turn error, not block the model for the quoted window.
			if (quota.resetsIn && STRICT_SIGNATURE.test(`${tailText}\n${outcome.response}`)) {
				quotaMemoArm(model.id, quota.resetsIn);
			}
			deps.log?.("turn-error", { reason: "quota-exhausted", resetsIn: quota.resetsIn ?? null }, "error");
			finalize(stream, blocks, "error", quotaErrorMessage(quota));
			return;
		}
		// Same strand as the quota notice: agy can settle a logged-out account
		// as notice text with end_turn instead of a driver error. Post-activity
		// detection adds a vendor-marker gate (work reports legitimately start
		// with the same phrases); auth settles fail-fast (login is a human
		// action, no failover).
		const auth = sawToolOrThought
			? detectStrictAuthNotice(tailText) || detectStrictAuthNotice(outcome.response)
			: detectAuthNotice(outcome.response);
		if (auth) {
			deps.log?.("turn-error", { reason: "auth-expired" }, "error");
			finalize(stream, blocks, "error", authErrorMessage());
			return;
		}
		// Same strand: a transient agy executor/backend failure settles as ⚠
		// notice text with end_turn instead of a driver error (issue #50), so
		// unattended sessions would publish the error line as a successful reply.
		// The start-anchored shape never occurs in real prose, so one gate covers
		// text-only and post-activity turns. Known limits: the early return skips
		// the background-watch arm (same as quota/auth), and pi's retry re-prompts
		// the bound conversation, so a post-tool failure can redo side effects.
		if (detectExecutorNotice(tailText) || detectExecutorNotice(outcome.response)) {
			deps.log?.("turn-error", { reason: "backend-notice", notice: (outcome.response || tailText).trim().slice(0, 200) }, "error");
			finalize(stream, blocks, "error", executorErrorMessage());
			return;
		}
	}
	// Gap closer: the result landed while the turn was still live (reentry
	// above), the turn ended, and the model never polled. Same strand, same
	// fix: sweep and deliver as a late run in the same conversation. Single
	// shot: claims are single-use, so a re-delivered strand cannot reappear
	// here; a late run that parks hands recovery to the next pi pass.
	// A late-start failure must invalidate the sync contract below: its
	// checkpoint would claim the steer agy never received.
	let lateStartFailed = false;
	// A late/steered redelivery run owns the settle outcome when it starts; its
	// stall must not be read as a clean stall of the original turn (issue #91).
	let lateDispatched = false;
	if (!ephemeral && isContinuation && outcome.status === "OK" && !outcome.aborted && !outcome.steered) {
		const more = steerLedFresh ? [] : collectStranded();
		// Steered messages join the same late run: pi delivered them into the
		// context while the turn was parked and the reentry pass sent nothing
		// to agy, so this sweep is the only delivery window left.
		if (!steerLedFresh && (more.length > 0 || steered.length > 0)) {
			const conv = redeliveryConversation ?? outcome.conversationId ?? existing?.conversationId ?? null;
			const steerText = steered.map((s) => s.text).filter(Boolean).join("\n\n");
			const latePrompt = more.length > 0 ? buildLateResultPrompt(more, steerText || undefined) : steerText;
			// stream-json silently drops any prompt past the cap (issue #2) and
			// the dropped turn leaves the conversation unresponsive: slice the
			// steer visibly instead of killing it.
			const lateBudget = STREAM_JSON_PROMPT_CAP - STREAM_JSON_PROMPT_MARGIN;
			let deliveredLatePrompt = latePrompt;
			if ((deps.engine ?? config.engine) !== "acp" && Buffer.byteLength(latePrompt, "utf8") > lateBudget) {
				deliveredLatePrompt = `[truncated]\n${Buffer.from(latePrompt, "utf8").subarray(0, Math.max(0, lateBudget - 32)).toString("utf8")}`;
				deps.log?.(
					"turn-warning",
					{ reason: "steer-prompt-truncated", bytes: Buffer.byteLength(latePrompt, "utf8"), budget: lateBudget },
					"warn",
				);
			}
			const moreImages = [...more.flatMap((s) => s.images ?? []), ...steered.flatMap((s) => s.images)];
			deps.log?.(
				"steered-redelivery-turn",
				{ tools: more.map((s) => s.name), steered: steered.length, conversation: conv },
				"info",
			);
			if (!conv) {
				// Unbindable: a brand-new conversation would answer the steer with
				// zero context. Release the claims and hold the watermark - the
				// digest re-offers the steer once a conversation is bound.
				for (const l of more) if (l.callId) deps.roundTrips.unclaim(l.callId);
				lateStartFailed = true;
				if (steered.length > 0) {
					nextCount = steered[0].index;
					nextBoundary = boundaryFingerprint(context.messages[steered[0].index - 1]);
				}
				deps.log?.("turn-warning", { reason: "steer-redelivery-unbound", steered: steered.length }, "warn");
			} else {
				try {
					// Same budget contract as the digest dispatch: the steered
					// redelivery frame is measured and packed on ACP, images
					// offloading to disk instead of riding the truncation band.
					const packedLate =
						engine === "acp"
							? packPromptFrame({ prompt: deliveredLatePrompt, images: toFrameImages(moreImages, "request") }, { canReadFiles })
							: undefined;
					const lateHandle = await deps.driver.run({
						cwd,
						model: agyModel,
						effort,
						mode: config.mode,
						skipPermissions: config.skipPermissions,
						timeoutMin: config.turnTimeoutMin,
						inactivityMin: config.inactivityTimeoutMin,
						conversationId: conv,
						prompt: packedLate ? packedLate.prompt : deliveredLatePrompt + stageImageNote(moreImages),
						images: packedLate ? (packedLate.images.length > 0 ? packedLate.images : undefined) : moreImages.length > 0 ? moreImages : undefined,
						agent: config.agent ?? (conv ? stagedAgentByConversation.get(conv) : undefined),
						leanSystemPrompt: leanFoldEnabled && conv ? (foldedSysPromptByConversation.get(conv) ?? leanSystemPrompt) : undefined,
						signal: options?.signal,
					});
					lateDispatched = true;
					// Accepted by agy from here on: a parked late run hands
					// recovery to the next pass, which must not re-collect it.
					const cursor = steerCursors.get(key);
					if (cursor && steered.length > 0) cursor.deliveredThrough = steered[steered.length - 1].index + 1;
					if ((await drainTurn(lateHandle)) === "parked") return;
					outcome = await lateHandle.outcome;
				} catch (err) {
					// Release the claims so the next pass can retry the delivery.
					for (const l of more) if (l.callId) deps.roundTrips.unclaim(l.callId);
					if (options?.signal?.aborted) {
						finalize(stream, blocks, "aborted", "Operation aborted");
						return;
					}
					// A steer has no registry to re-arm, only the digest window: hold
					// the watermark AND the boundary fingerprint at the first
					// undelivered message, or the next turn reads the mismatched
					// boundary as a mutated transcript and resets to full history.
					lateStartFailed = true;
					if (steered.length > 0) {
						nextCount = steered[0].index;
						nextBoundary = boundaryFingerprint(context.messages[steered[0].index - 1]);
					}
					deps.log?.(
						"turn-error",
						{ reason: "redelivery-start-failed", error: err instanceof Error ? err.message : String(err) },
						"error",
					);
				}
			}
		}
	}
	// Sync settle: the orchestrator owns the record write (zeroed contract),
	// so the digest settle below is bypassed entirely. A continuation of a
	// parked sync turn reconstructs the coordinator from the record (the
	// live re-attach fires no hooks) and marks it dispatched so the two-step
	// settle can terminal. A digest redelivery over a sync-latched session
	// (dead handle, deadIds) settles digest-shaped instead.
	const syncContract =
		syncTurn !== undefined ||
		(isContinuation && !digestDispatched && !ephemeral && deps.handoffRuntime?.mode.get(key) === "sync");
	if (syncContract && !ephemeral) {
		try {
			const recon = syncTurn
				? undefined
				: new AcpHistorySync(context.messages, existing, {
						continuation: isContinuation,
						isBacklogShape: isBacklogUserShape,
					});
			// Only a moved prefix (context-hook rewrite mid-park) means the old
			// conversation can no longer match the transcript. A steered
			// continuation (new-user-during-turn) is NOT divergence: the steering
			// carrier already delivered the steer into this conversation, so the
			// terminal checkpoint stays correct and warm continuation survives.
			// issue #40: patch by @rochecompaan, landed with the predicate
			// narrowed from plan.kind !== resume to this single reason.
			const divergedContinuation = recon !== undefined && recon.plan.reason === "changed-inflight-prefix";
			let settleSync: AcpHistorySync;
			let result: { settled: "terminal" } | { settled: "invalidated"; reason: string };
			if (divergedContinuation) {
				// The transcript diverged while the turn was parked (for example,
				// a context-paging extension trimmed older turns before the
				// continuation). This continuation still ran on the old ACP
				// conversation, so stamping a terminal checkpoint for the trimmed
				// transcript would pin subsequent turns to that stale conversation.
				// Invalidate instead so the next user turn rebuilds fresh.
				recon.invalidate(recon.plan.reason);
				const convId = outcome.conversationId ?? existing?.conversationId ?? null;
				if (convId) recon.adoptBinding(convId);
				settleSync = recon;
				result = { settled: "invalidated", reason: recon.plan.reason };
			} else {
				if (recon) {
					recon.bound(key);
					recon.dispatching();
					settleSync = recon;
				} else {
					settleSync = syncTurn!;
				}
				result = settleSync.finish(
					{
						// A late-start failure leaves the steer undelivered: a terminal
						// checkpoint would claim it. Invalidate so the next turn re-plans
						// and the rebuild re-ships the steer as the newest user entry.
						ok: outcome.status === "OK" && !lateStartFailed,
						conversationId: outcome.conversationId ?? null,
						aborted: outcome.aborted,
						promptAttempted: outcome.promptAttempted,
						promptTerminal: outcome.promptTerminal,
						// A steer that was never carried has no delivery on a failed turn
						// (the sweep runs only on OK): a warm retry would checkpoint past
						// it. Fail closed to the rebuild, which re-ships it as newest.
						stalled: outcome.deadline === "stall" && steered.length === 0 && !lateDispatched,
					},
					blocks.partial,
					context.messages,
					existing?.conversationId,
				);
			}
			deps.log?.(
				"sync-settle",
				{
					key,
					settled: result.settled,
					...("reason" in result ? { reason: result.reason } : {}),
					conversation: outcome.conversationId,
				},
				"info",
			);
			const record = settleSync.record();
			if (record.conversationId && !rotationGuardArmed()) {
				const delivered = outcome.status === "OK" && !outcome.aborted;
				store.set(key, { ...record, conversationId: record.conversationId, ...sysRecordFields(delivered) });
				if (delivered) {
					rememberDeliveredSysPrompt(record.conversationId, deliveredSysPrompt);
					rememberFoldedSysPrompt(record.conversationId, foldedSysPromptToPin);
				}
				// A rebuild shipped the compaction summary as history; the one-shot
				// latch has no second consumer.
				if (settleSync.freshConversation) deps.pendingCompactionHandoff?.delete(key);
			}
		} catch (err) {
			// A settle invariant failure must not surface as an unhandled
			// rejection (the caller is void): dropping the record forces a
			// named rebuild next turn, the safe direction.
			deps.log?.("sync-settle-failed", { key, error: err instanceof Error ? err.message : String(err) }, "error");
			store.delete(key);
		}
	} else if (!ephemeral && outcome.conversationId) {
		// A different id than the stored one means the driver recreated the
		// conversation under us (ACP session-load fallback, stream-json CLI
		// dropping a stale --conversation). The recreated conversation has seen
		// NOTHING, so the record's watermark would starve the digest forever and
		// its bound id would keep the sysPrompt gate closed. Drop the record:
		// the next turn resumes from watermark 0 with the gate re-armed (issue
		// #1). The recreation turn itself is past the gate, so it is the
		// documented residual; recovery starts on the next turn.
		if (existing?.conversationId && outcome.conversationId !== existing.conversationId) {
			if (redeliverySideTrip) {
				deps.log?.("redelivery-side-trip", { conversation: outcome.conversationId, key }, "info");
			} else {
				store.delete(key);
				stagedAgentByConversation.delete(existing.conversationId);
				forgetConversationSysPrompts(existing.conversationId);
			}
		} else if (outcome.status === "OK" && !outcome.aborted) {
			if (rotationGuardArmed()) {
				deps.log?.("rotation-binding-deferred", { conversation: outcome.conversationId, key }, "info");
			} else {
				store.set(key, {
					conversationId: outcome.conversationId,
					lastStepIdx: -1,
					lastMessageCount: nextCount,
					digestBoundary: nextBoundary,
					digestSummaryId: settleSummaryId,
					...sysRecordFields(true),
					// The churn / budget latch must survive digest turns (store.set
					// replaces the record), or the gate re-opens next turn and
					// the session alternates rebuild/digest forever.
					...(syncBudgetFallbackSync ? { sync: syncBudgetFallbackSync } : existing?.sync?.digestFallback ? { sync: existing.sync } : {}),
				});
				rememberDeliveredSysPrompt(outcome.conversationId, deliveredSysPrompt);
				rememberFoldedSysPrompt(outcome.conversationId, foldedSysPromptToPin);
				deps.pendingCompactionHandoff?.delete(key);
				if (stagedAgentName) stagedAgentByConversation.set(outcome.conversationId, stagedAgentName);
			}
		}
		// A failed or aborted turn on the SAME conversation keeps the pre-turn
		// record: whether the prompt actually landed in agy's DB is not
		// observable from here. Keeping the watermark re-delivers the missed
		// turn in the next digest (bounded by the digest cap); advancing it
		// would starve the conversation of context it may never have received.
	}
	if (outcome.aborted) {
		finalize(stream, blocks, "aborted", "Operation aborted");
		return;
	}
	if (outcome.status === "ERROR") {
		finalize(stream, blocks, "error", (outcome.error && isAuthErrorMessage(outcome.error)) ? authErrorMessage() : outcome.error ?? "agy turn failed");
		return;
	}
	if (blocks.textIdx === null && outcome.response) {
		appendText(stream, blocks, outcome.response);
	}
	if (blocks.textIdx === null && blocks.thinkingIdx === null) {
		ensureTextOpen(stream, blocks);
	}
	if (!ephemeral && nativeBackgroundSeen && outcome.conversationId) {
		deps.onNativeBackground?.({ conversationId: outcome.conversationId, turnStartMs });
		deps.log?.("native-background-arm", { conversation: outcome.conversationId, turnStartMs }, "info");
	}
	// Multi-inference billing sums in usage.input + usage.cacheRead can exceed
	// model.contextWindow even when live occupancy (totalTokens) is well under
	// the window. Clamp before emitting stop so pi-ai's isContextOverflow()
	// Case 2 does not trigger a phantom overflow compaction on a healthy turn.
	clampOverflowUsage(blocks.partial.usage, model.contextWindow);
	// The clamp rescaled the counts; the price must stay derivable from the
	// emitted usage, not the raw billing sums.
	calculateCost(blocks.model, blocks.partial.usage);
	finalize(stream, blocks, "stop");
}

/** Build the streamSimple closure. Captures the model catalog + session store
 *  resolved at extension load. When a driver is provided, turns run on the
 *  persistent stream-json engine (config.engine selects; stream remains as
 *  fallback). */
export function createStreamSimple(
	deps: StreamSimpleDeps,
): (
	model: Model<Api>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
	route?: { foreign?: boolean },
) => AssistantMessageEventStream {
	const { entries, store, roundTrips } = deps;
	// Per-provider handoff runtime: the park-time mode latch (continuations
	// must settle under the same contract as the parked turn) and the churn
	// gate's consecutive-rebuild counter, both keyed by session key.
	const handoffRuntime = {
		mode: new Map<string, "digest" | "sync">(),
		rebuildStreak: new Map<string, number>(),
	};

	return function streamSimple(model, context, options, route) {
		const stream = createAssistantMessageEventStream();
		// Nested completion behind a parked turn (issue #92): a foreign session
		// id (or an unclaimed call with no session id - pi always stamps the
		// live session id on its turns) while this session holds a pending
		// bridge park would queue behind the very turn waiting on the caller.
		// Isolate it on its own sealed driver instead. A call that carries a
		// toolResult for a pending park is a continuation (legacy hosts without
		// session ids) and keeps the normal path, as does any call without a
		// park.
		const pendingIds = roundTrips?.pendingIds ?? [];
		const isolate =
			route?.foreign === true &&
			pendingIds.length > 0 &&
			collectToolResults(context.messages, pendingIds).length === 0;

		// Short-circuit pi-observational-memory background workers.
		// Observational memory workers declare caller-scoped tools (record_observations,
		// record_reflections, drop_observations). Antigravity models run in a closed backend
		// process with their own tool execution loop and do not support caller-scoped tools.
		// If dispatched to agy, the model sees tool instructions without tools and enters
		// an autonomous loop searching the disk for their implementation.
		// Returning a clean stop with empty content triggers OM's empty-observer backoff,
		// preventing high-frequency retries on subsequent turns.
		if (isObservationalMemoryContext(context)) {
			if (!warnedObservationalMemoryMismatch) {
				warnedObservationalMemoryMismatch = true;
				deps.log?.(
					"turn-warning",
					{
						reason: "observational-memory-unsupported",
						message:
							"Observational memory background workers cannot run against Antigravity models (caller-scoped tools unsupported). Configure a dedicated model under 'observational-memory.model' in settings.json.",
					},
					"warn",
				);
			}
			const partial = newAssistant(model);
			const blocks: BlockState = { partial, textIdx: null, thinkingIdx: null, started: false, model };
			finalize(stream, blocks, "stop");
			return stream;
		}

		// Nested completion refusal checks: a tool-less isolated run cannot
		// honour caller-supplied tools (the answer would silently miss them),
		// and without an isolated-driver factory there is no safe lane.
		if (isolate) {
			const callerTools = getCurrentTools(context.messages);
			if (callerTools.length > 0) {
				const names = callerTools.map((t) => t.name).join(", ");
				deps.log?.("turn-error", { reason: "nested-completion-tools-unsupported", count: callerTools.length }, "warn");
				const partial = newAssistant(model);
				const blocks: BlockState = { partial, textIdx: null, thinkingIdx: null, started: false, model };
				finalize(
					stream,
					blocks,
					"error",
					`Nested Antigravity completion cannot run with tools (${names}): it runs in an isolated, tool-less context while the parent turn is parked. Call it with a user prompt and no tools.`,
				);
				return stream;
			}
			if (!deps.createIsolatedDriver) {
				deps.log?.("turn-error", { reason: "nested-completion-unsupported" }, "warn");
				const partial = newAssistant(model);
				const blocks: BlockState = { partial, textIdx: null, thinkingIdx: null, started: false, model };
				finalize(
					stream,
					blocks,
					"error",
					"Nested Antigravity completion is unsupported here: no isolated driver is configured, so the request would deadlock behind the parent's parked turn.",
				);
				return stream;
			}
		}

		// Issue #61: a live quota-reset memo fails the attempt before any agy
		// spawn, with the identical retryable wording so pi's retry
		// classification and provider failover are unchanged. Pending parks
		// bypass the memo: their toolResult continuations must reach agy to
		// resolve, or the park strands until its timeout. Isolated nested calls
		// are fresh conversations with no park to resolve: they honour it.
		const memoReset = isolate || (deps.roundTrips?.pendingIds.length ?? 0) === 0 ? quotaMemoRemaining(model.id) : undefined;
		if (memoReset) {
			deps.log?.("turn-error", { reason: "quota-exhausted", resetsIn: memoReset }, "error");
			const partial = newAssistant(model);
			const blocks: BlockState = { partial, textIdx: null, thinkingIdx: null, started: false, model };
			finalize(stream, blocks, "error", `${quotaErrorMessage({ resetsIn: memoReset })}; restart pi to force a fresh attempt`);
			return stream;
		}

		// Fire the async turn; return the stream synchronously per pi's contract.
		// Engine selection: the latched load-time engine when the extension
		// provides one, else the per-call config read (tests). One loadConfig()
		// read per turn, shared with the session key below.
		const config = loadConfig();
		const engine = deps.engine ?? config.engine;
		const selected = engine === "acp" && deps.acpDriver ? deps.acpDriver : deps.driver;
		// Plan-shaped provider turns are fail-closed on BOTH engines because
		// agy does not enforce review-only writes. Stream-json, probed
		// 2026-10-07: the engine WARNS that --mode plan is a no-op while
		// --disable-slash-commands is set, executes file writes even with
		// slash expansion left on (it stages a plan.md and still writes in the
		// same turn), ignores --agent toolset restrictions, and file writes
		// bypass the permission system entirely. A plan-labeled turn here is
		// write-capable, so refuse visibly instead of running false safety.
		if (config.readOnly || config.mode === "plan") {
			const partial = newAssistant(model);
			const blocks: BlockState = { partial, textIdx: null, thinkingIdx: null, started: false, model };
			if (config.readOnly) {
				deps.log?.("turn-error", { reason: "readonly-refused" }, "warn");
				finalize(
					stream,
					blocks,
					"error",
					"readOnly cannot be enforced on provider turns: the agy CLI has no review-only enforcement on any path. Plan mode stages a plan and executes the write in the same turn (probed 2026-10-07, google-antigravity/antigravity-cli#1181). Enforce read-only in the host (pi tool restrictions or the approval gate), then /agy readonly off.",
				);
				return stream;
			}
			deps.log?.("turn-error", { reason: "plan-refused" }, "warn");
			finalize(
				stream,
				blocks,
				"error",
				"Plan mode cannot be enforced on provider turns: the agy CLI stages a plan and executes writes in the same turn (probed 2026-10-07, google-antigravity/antigravity-cli#1181), and provider plan turns are disabled on ACP too. /agy mode accept-edits, and enforce review-only in the host.",
			);
			return stream;
		}
		const gateMissing = deps.gateUnavailable?.();
		if (gateMissing) {
			const partial = newAssistant(model);
			const blocks: BlockState = { partial, textIdx: null, thinkingIdx: null, started: false, model };
			deps.log?.("turn-error", { reason: "approval-gate-unavailable" }, "warn");
			finalize(
				stream,
				blocks,
				"error",
				`The approval gate is required but not active (${gateMissing}), so agy's native tools would run without pi-side approval. Restart pi; /agy doctor shows the bridge state.`,
			);
			return stream;
		}
		if (selected && roundTrips) {
			if (isolate) {
				// One sealed driver per nested call: no queue share with the
				// parent, fresh ToolRoundTrips, no parent callbacks, no store
				// reads/writes. Closed when the turn settles.
				let isoDriver: TurnDriver;
				try {
					isoDriver = deps.createIsolatedDriver!();
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					deps.log?.("turn-error", { reason: "isolated-driver-failed", error: msg }, "error");
					const partial = newAssistant(model);
					const blocks: BlockState = { partial, textIdx: null, thinkingIdx: null, started: false, model };
					finalize(stream, blocks, "error", `Isolated Antigravity driver failed to start: ${msg}`);
					return stream;
				}
				const isoRoundTrips = new ToolRoundTrips(() => isoDriver, deps.log);
				void runTurnDriver(stream, model, context, options, entries, store, {
					driver: isoDriver,
					roundTrips: isoRoundTrips,
					engine: "acp",
					leanAgent: true,
					isolated: true,
					log: deps.log,
				})
					.catch((err) => {
						const msg = err instanceof Error ? err.message : String(err);
						deps.log?.("turn-error", { reason: "isolated-run-failed", error: msg }, "error");
						// An unexpected rejection must still settle the caller's
						// stream; an already-ended stream ignores the extra events.
						const partial = newAssistant(model);
						const blocks: BlockState = { partial, textIdx: null, thinkingIdx: null, started: false, model };
						finalize(stream, blocks, "error", `Isolated Antigravity turn failed: ${msg}`);
					})
					.finally(() => {
						void isoDriver.close("shutdown", "isolated completion").catch(() => {});
					});
			} else {
				void runTurnDriver(stream, model, context, options, entries, store, {
					driver: selected,
					roundTrips,
					replay: deps.replay,
					nativeActive: deps.nativeActive,
					onNativeEvent: deps.onNativeEvent,
					onNativeBackground: deps.onNativeBackground,
					roster: deps.roster,
					pendingCompactionHandoff: deps.pendingCompactionHandoff,
					handoffRuntime,
					hasActiveTool: deps.hasActiveTool,
					catalogHasTool: deps.catalogHasTool,
					// Record the engine of the driver that will ACTUALLY run: if the
					// ACP driver is absent, the config switch falls back to stream,
					// and keying the session as @acp would store a stream
					// conversationId under the wrong engine scope.
					engine: selected === deps.acpDriver ? "acp" : "stream-json",
					// Lean rides the ACP driver only: on the stream fallback the
					// default-agent carrier surface is the contract.
					leanAgent: selected === deps.acpDriver ? deps.leanAgent : undefined,
					canFoldLean: selected === deps.acpDriver ? deps.canFoldLean : undefined,
					log: deps.log,
				});
			}
		} else {
			// Miswired extension: no driver means no engine. Fail the turn visibly
			// instead of silently producing an empty assistant message.
			const partial = newAssistant(model);
			const blocks: BlockState = { partial, textIdx: null, thinkingIdx: null, started: false, model };
			deps.log?.("turn-error", { reason: "driver-not-configured" }, "warn");
			finalize(stream, blocks, "error", "antigravity driver not configured");
		}
		return stream;
	};
}

/** Signal the start of the assistant turn exactly once. `start` is
 *  turn-level (analogous to Anthropic's message_start), not per-block  -  the
 *  per-block signals are text_start / thinking_start. */
function ensureStarted(stream: AssistantMessageEventStream, b: BlockState): void {
	if (b.started) return;
	b.started = true;
	stream.push({ type: "start", partial: b.partial });
}

/** Append a text delta (opens the block on first use). Module-level so both
 *  engines share it. */
function appendText(stream: AssistantMessageEventStream, b: BlockState, delta: string): void {
	ensureTextOpen(stream, b);
	textAt(b.partial, b.textIdx!).text += delta;
	stream.push({ type: "text_delta", contentIndex: b.textIdx!, delta, partial: b.partial });
}

/** Append a thinking delta (opens the block on first use). */
function appendThinking(stream: AssistantMessageEventStream, b: BlockState, delta: string): void {
	ensureThinkingOpen(stream, b);
	thinkingAt(b.partial, b.thinkingIdx!).thinking += delta;
	stream.push({ type: "thinking_delta", contentIndex: b.thinkingIdx!, delta, partial: b.partial });
}

/** Open the text block, closing the thinking block first if it's open. */
function ensureTextOpen(stream: AssistantMessageEventStream, b: BlockState): void {
	if (b.textIdx !== null) return;
	closeThinking(stream, b);
	ensureStarted(stream, b);
	b.partial.content.push({ type: "text", text: "" });
	b.textIdx = b.partial.content.length - 1;
	stream.push({ type: "text_start", contentIndex: b.textIdx, partial: b.partial });
}

/** Open the thinking block, closing the text block first if it's open. */
function ensureThinkingOpen(stream: AssistantMessageEventStream, b: BlockState): void {
	if (b.thinkingIdx !== null) return;
	closeText(stream, b);
	ensureStarted(stream, b);
	b.partial.content.push({ type: "thinking", thinking: "" });
	b.thinkingIdx = b.partial.content.length - 1;
	stream.push({ type: "thinking_start", contentIndex: b.thinkingIdx, partial: b.partial });
}

function closeText(stream: AssistantMessageEventStream, b: BlockState): void {
	if (b.textIdx === null) return;
	const idx = b.textIdx;
	b.textIdx = null;
	stream.push({ type: "text_end", contentIndex: idx, content: textAt(b.partial, idx).text, partial: b.partial });
}

function closeThinking(stream: AssistantMessageEventStream, b: BlockState): void {
	if (b.thinkingIdx === null) return;
	const idx = b.thinkingIdx;
	b.thinkingIdx = null;
	stream.push({ type: "thinking_end", contentIndex: idx, content: thinkingAt(b.partial, idx).thinking, partial: b.partial });
}

// Typed accessors: AssistantMessage.content is a discriminated union, but we
// always know which slot holds which block (we just pushed it). The cast is
// sound and keeps every mutation site free of scattered `as` expressions.
function textAt(p: AssistantMessage, idx: number): { type: "text"; text: string } {
	return p.content[idx] as { type: "text"; text: string };
}

function thinkingAt(p: AssistantMessage, idx: number): { type: "thinking"; thinking: string } {
	return p.content[idx] as { type: "thinking"; thinking: string };
}

/** Close any open block and push the terminal event. */
function finalize(
	stream: AssistantMessageEventStream,
	b: BlockState,
	reason: "stop" | "error" | "aborted",
	message?: string,
): void {
	closeText(stream, b);
	closeThinking(stream, b);
	if (reason === "stop") {
		b.partial.stopReason = "stop";
		stream.push({ type: "done", reason: "stop", message: b.partial });
	} else {
		b.partial.stopReason = reason;
		if (message) b.partial.errorMessage = message;
		stream.push({ type: "error", reason, error: b.partial });
	}
	stream.end();
}
