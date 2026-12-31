// Runtime config for the antigravity provider. Persisted at
// <agentDir>/antigravity-bridge/config.json so the /agy command can
// toggle settings that take effect on the next turn.
//
// Knobs today:
//   mode            "accept-edits" (default) or "plan". Drives agy's --mode.
//   skipPermissions true (default). Passes --dangerously-skip-permissions so
//                   commands don't hang on an unanswerable prompt in -p mode.
//
// Env overrides (AGY_MODE, AGY_SKIP_PERMISSIONS) win over the file so tests
// and one-off runs can force a setting without editing the file.

import fs from "node:fs";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { normalizeAgyAgentName } from "./agents.ts";
import { type CodemodeNativeRules, parseCodemodeNativeRules } from "./codemode-policy.ts";
import { writeJsonAtomic } from "./atomic-write.ts";

/** pi's agent dir (env override PI_CODING_AGENT_DIR, else ~/.pi/agent); every
 *  bridge-owned path derives from it so isolated or rebranded pi homes keep
 *  their state together (issue #17). */
export function bridgeDir(agentDir: string = getAgentDir()): string {
	return path.join(agentDir, "antigravity-bridge");
}

export function configPath(agentDir: string = getAgentDir()): string {
	return path.join(bridgeDir(agentDir), "config.json");
}

/** Scoped extensions-data convention shared with other EstebanForge
 *  extensions: <configRoot>/extensions-data/<author>/<name>, anchored at
 *  dirname(getAgentDir()) so it relocates with the agent dir too. */
export function extensionsDataDir(agentDir: string = getAgentDir()): string {
	return path.join(path.dirname(agentDir), "extensions-data", "estebanforge", "pi-antigravity-bridge");
}

/** Daily debug logs land here, sorted by day, for post-mortems and user
 *  support (see src/daily-log.ts). */
export function logsDir(agentDir: string = getAgentDir()): string {
	return path.join(extensionsDataDir(agentDir), "logs");
}

/** Native `agy acp` is the default for new installs; stream-json remains
 *  a fully supported fallback. */
export type Engine = "stream-json" | "acp";

/** The engine a fresh install runs when nothing is configured (no file key,
 *  no AGY_ENGINE): the official ACP server. Unknown/stale stored values also
 *  fall back here. Startup checks that the required agy CLI is available. */
export const DEFAULT_ENGINE: Engine = "acp";
export type AgyMode = "accept-edits" | "plan";
export type ThinkingTier = "low" | "medium" | "high" | "xhigh";
export type BridgeTools = "none" | "mcp" | "all" | "codemode";

/** How ACP turns report token usage while Gate B stands (agy sends none).
 *  "estimate" (default): word-boundary regex over prompt/response/thought
 *  text (1 match = 1 token). "direct": 1 token per streamed delta.
 *  "off": keep zero-usage. Real server usage (usageSeen latch) always wins. */
export type UsageEstimate = "estimate" | "direct" | "off";

/** How the approval gate activates (docs/TODO.md section 2.5).
 *
 *  "auto" (default): OFF until a third-party pi permission extension is
 *  detected (src/approval-detect.ts). When one is found, the gate runs in
 *  "shadow" mode so that extension gates agy's native tool calls with zero
 *  configuration on its side.
 *
 *  "shadow" / "dedicated": force the gate on in that shape. "dedicated"
 *  registers hidden agy_bash/agy_write/agy_edit tools that never replace
 *  pi's builtins and never execute locally (third-party extensions matching
 *  bash/write/edit do not gate them, so approvals.mode is the sole policy).
 *  "off": never gate, even when a permission extension is installed. */
export type GateMode = "auto" | "shadow" | "dedicated" | "off";

/** Fallback decision when no extension blocked a gated call: "ask" uses
 *  ctx.ui.confirm (headless = deny, fail-closed), "allow" auto-approves,
 *  "deny" auto-rejects. */
export type GateAskMode = "ask" | "allow" | "deny";

/** Which agy native tools the gate covers (issue #79).
 *  "changes" (default): commands, writes, edits (GATED_AGY_TOOLS).
 *  "all": every native tool call, including reads and unknown tools; the
 *  bridge's own MCP tools stay excluded server-side. Opt-in: adds one round
 *  trip per native call. */
export type GateTools = "changes" | "all";

export interface GateConfig {
	gateMode: GateMode;
	mode: GateAskMode;
	gateTools: GateTools;
}

export interface AcpConfig {
	/** Gate B stopgap: client-side token estimates for ACP turns so pi's
	 *  usage surfaces show nonzero numbers. Estimates are labeled as such in
	 *  /agy doctor and auto-disable when the server sends real usage. */
	usageEstimate: UsageEstimate;
	/** Timeout in ms for ACP session operations (session/new, session/load,
	 *  session/set_config_option, session/close). Default 20000 (20s); valid
	 *  range 1000..300000. Env AGY_ACP_SESSION_TIMEOUT_MS wins over the file. */
	sessionTimeoutMs: number;
	/** Advanced: transparently retry session/new once when it times out while
	 *  the ACP server is still alive. Default false. Warning: doubles the wait
	 *  on genuinely dead networks (e.g. 40s at default 20s timeout) and may not
	 *  recover if the server process itself has a wedged socket.
	 *  Env AGY_ACP_SESSION_RETRY wins over the file. */
	sessionRetryOnTimeout: boolean;
	/** Max characters for ACP context-continuity digests (embeddedContext
	 *  resource block). Default 24000; valid range 4000..120000 (120k verified
	 *  by scripts/probe-acp-context.mjs). Raise when sessions keep a large
	 *  post-compaction tail (e.g. keepRecentTokens >= 40k) so recent turns are
	 *  not starved after compaction rotation. Env AGY_ACP_DIGEST_MAX_CHARS wins
	 *  over the file. Stream-json ignores this and keeps its 8k / 25KB cap. */
	digestMaxChars: number;
	/** Lean agent opt-in: spawn the ACP engine with a staged lean agent file
	 *  (default components excluded) so the model's tools are the bridge MCP
	 *  surface plus native read_file (issue #89). Default false; changing it requires a pi restart (the
	 *  agent file stages at spawn). Env AGY_ACP_LEAN_AGENT_OPT_IN wins over
	 *  the file. Config/env only, no UI surface: a tools-minimal custom agent
	 *  sits in a gray area of the Antigravity Additional Terms §6 (README,
	 *  Lean agent mode section). */
	leanAgentOptIn: boolean;
	/** Fold pi's system prompt (carrier-scrubbed, issue #30) into the staged
	 *  lean agent file so it survives AGY compaction instead of riding turn-1
	 *  user text. Active only when both acp.leanAgentOptIn and systemPrompt
	 *  are enabled; non-lean ACP is untouched. Default false. Env
	 *  AGY_ACP_LEAN_SYSTEM_PROMPT wins over the file. Config/env only. */
	leanSystemPrompt: boolean;
	/** Opt-in ACP form elicitation: advertise the client capability and answer
	 *  agy's structured questions through pi dialogs. Default false. Env
	 *  AGY_ACP_ELICITATION wins over the file. */
	elicitation: boolean;
}

export interface AgyConfig {
	/** Engine. Switching requires a pi restart (drivers wire at load). */
	engine: Engine;
	/** Official-server ACP engine options (used when engine = "acp"). */
	acp: AcpConfig;
	mode: AgyMode;
	/** Fresh-conversation handoff style. "digest" (default) ships the bounded
	 *  context digest; "sync" ships canonical history checkpoints (ACP only —
	 *  stream-json keeps the digest path regardless). AGY_HANDOFF=sync opts in. */
	handoff: "digest" | "sync";
	/** Fail-closed kill switch for provider turns. ON = every provider turn
	 *  is refused visibly: the agy CLI has no review-only enforcement on any
	 *  path (probed 2026-10-07, upstream #1181: plan mode stages a plan and
	 *  executes the write in the same turn on -p and stream-json alike; the
	 *  provider plan turns are refused on ACP too). Built for callers like
	 *  `pi -p --no-tools` health checks that must never mutate a workspace
	 *  and prefer a visible refusal over a write-capable turn. Wins over
	 *  `mode`; the AskAntigravity delegation tool is refused while this is on
	 *  (the CLI has no review-only enforcement, so nothing here can run
	 *  read-only). Env AGY_READONLY wins over the file.
	 *  Default false. */
	readOnly: boolean;
	/** Auto-approve all agy tool permission requests (--dangerously-skip-permissions).
	 *  Required for non-interactive use: without it, any `run_command` triggers an
	 *  interactive y/n prompt that hangs forever in `-p` mode. Defaults true.
	 *  DANGEROUS: lets agy run arbitrary commands (including destructive ones)
	 *  without review. The ask tool withholds the flag on plan runs;
	 *  accept-edits runs need it to avoid hanging on the unanswerable prompt. */
	skipPermissions: boolean;
	/** AskAntigravity tool: default model (exact slug or bare base slug). */
	defaultModel: string;
	/** AskAntigravity tool: default thinking tier when the model names none. */
	defaultThinking: ThinkingTier;
	/** Register the AskAntigravity one-shot delegation tool. Default on.
	 *  off removes the tool entirely for users who want only the provider
	 *  and models (no delegation tool in the model's window context).
	 *  Takes effect at pi start (or /reload). */
	askTool: boolean;
	/** Register the agy_web_search + agy_read_url Pi tools. Default OFF:
	 *  inside Antigravity sessions the model already has native web tools;
	 *  these exist for NON-Antigravity provider sessions and every call
	 *  spends Antigravity quota. Takes effect at pi start (or /reload). */
	webTools: boolean;
	/** Native background-task watcher (run_command with WaitMsBeforeAsync):
	 *  watches the conversation's task logs after a settled turn and wakes
	 *  the model when they go quiet. Default ON. Turn OFF for long-lived
	 *  headless RPC orchestrators (issue #53): every wake is a triggerTurn
	 *  follow-up, so even a genuine completion notice starts a new turn that
	 *  replaces the orchestrator's canonical reply — and RPC hosts that exit
	 *  at agent_settled lose the notice anyway. Read live per arm and per
	 *  wake, so /agy config edits apply without a restart: off also silences
	 *  an already-running watch's wake. Env AGY_BACKGROUND_WATCH wins over
	 *  the file. */
	backgroundWatch: boolean;
	/** Set after the one-time notice about a leftover legacy invokeTool patch
	 *  on the installed pi. The notice never repeats; /agy patch-cleanup is
	 *  always available. */
	patchCleanupNotified?: boolean;
	/** Consent record for the stream-json warning modal (google-antigravity/
	 *  antigravity-cli#1890: the staged prompt rides `--agent`, so turns bill
	 *  as custom-agent requests; Google weighted those at 4x quota on agy
	 *  1.5.17 and reverted it server-side on 2026-11-30). The modal is PAUSED
	 *  (no call site shows it), so this flag is written by nothing today and
	 *  kept only for the rewire. */
	streamJsonAcknowledged?: boolean;
	/** config.json values that were present but unparseable and fell back or
	 *  failed closed (issue #23). Surfaced by /agy doctor; undefined when
	 *  every value parsed. Computed per load, never persisted by saveConfig. */
	parseWarnings?: string[];
	/** Custom agy agent for stream-json turns (`--agent`, /agy agent).
	 *  Absent = agy's default agent. ACP turns ignore it (no protocol slot). */
	agent?: string;
	/** Which pi tools the MCP bridge exposes to agy: "none" (bridge off),
	 *  "all" (every registered non-core-builtin tool incl. other Ask*
	 *  delegations; pi 1.x builtin MCP/discovery tools ride the proxied pair on
	 *  both engines, and ACP declares pi's core file and shell builtins (incl. powershell) directly;
	 *  default - users expect the bridge working out of the box, and the
	 *  "mcp" surface serves an empty catalog on installs without
	 *  pi-mcp-adapter), "mcp" (pi-mcp-adapter tools, pi 1.x builtin MCP and
	 *  tool_search tools + skills bridge only). */
	bridgeTools: BridgeTools;
	/** Extra pi tool names that get the long synchronous escalation window
	 *  (`escalateLongToolsMs`, default 120s), in addition to delegation-shaped
	 *  names (subagent_run, agent_spawn/agent_wait, *delegate*; issue #6). */
	escalateLongTools?: string[];
	/** Still-running `bridge_poll_result` answers before switching to the
	 *  turn-end handoff. Default 3; 0 emits the handoff immediately on
	 *  escalation without polling. Valid range 0..20. Env
	 *  AGY_POLL_HANDOFF_AFTER wins over the file. */
	pollHandoffAfter: number;
	/** Synchronous wait window (ms) before delegation-shaped tools and
	 *  `escalateLongTools` entries escalate to a poll/handoff. Default 120000
	 *  (2m); valid range 5000..150000 (capped under agy's ~180s MCP HTTP
	 *  deadline). Env AGY_ESCALATE_LONG_TOOLS_MS wins over the file. */
	escalateLongToolsMs: number;
	/** TTL (ms) for escalated bridge calls before the bridge times them out.
	 *  Default 1800000 (30m); valid range 60000..14400000 (1m..4h). Env
	 *  AGY_ESCALATED_TIMEOUT_MS wins over the file. */
	escalatedTimeoutMs: number;
	/** Inject a delta digest of pi-side context (compaction summaries, turns
	 *  handled by other providers or pi's own tools) into agy prompts.
	 *
	 *  Default ON. The digest is self-gating: it ships only when the delta
	 *  window is non-empty (a fresh agy conversation from a mid-session model
	 *  switch or engine switch, another provider's turns, pi-side tool runs,
	 *  or a compaction summary), and each piece ships once. Pure antigravity
	 *  sessions get an empty delta, byte-stable prompts, and an intact
	 *  server-side prompt cache.
	 *
	 *  Turn off for agy-native behavior: prompts then contain only your
	 *  message, and a conversation opened mid-session starts without prior
	 *  pi-side context. */
	digest: boolean;
	/** Migration marker (issue #25): set once when a stale persisted
	 *  digest:false from the pre-default-flip era is upgraded to the ON
	 *  default. Presence keeps later deliberate `/agy digest off` choices
	 *  from being re-migrated. */
	digestMigrated?: boolean;
	/** Prepend pi's composed system prompt (pi tool guidance + the global
	 *  agent-dir AGENTS.md and ancestor AGENTS.md/CLAUDE.md) to the FIRST
	 *  prompt of each fresh agy conversation.
	 *
	 *  Default ON: agy keeps its own history, so the prefix is sent once per
	 *  conversation and stays byte-identical afterwards - agy's server-side
	 *  prompt cache keeps hitting. This is why it is safe here while the G1
	 *  digest (per-turn) is not. Turn off for agy-native behavior (agy's own
	 *  system prompt only). */
	systemPrompt: boolean;
	/** Overall cap on ONE agy turn in minutes, both engines. When it fires, the
	 *  bridge kills the agy process mid-task ("ACP turn exceeded the Xm
	 *  deadline" / "agy exceeded the Xm turn timeout"). The ACP server binary
	 *  exposes no timeout flag of its own (--helpfull: debug/notices only), so
	 *  this bridge cap is the only knob.
	 *
	 *  Default is TTY-aware: 0 (no cap) on an interactive pi - the user aborts
	 *  with Esc and is the better backstop - and 20 on headless runs, where
	 *  nobody can abort and one runaway turn blocks the drivers' serialized
	 *  turn queue. Explicit values opt into the gate: 1..1440 valid, 0
	 *  disables, anything else (garbage, negative, >1440) falls back to the
	 *  TTY-aware default. The inactivity stall guard (10m silence) still bounds
	 *  a hung server either way. Next-turn effect. Env AGY_TURN_TIMEOUT_MIN
	 *  wins over the file. */
	turnTimeoutMin: number;
	/** Silence cap in minutes, both engines: no stream-json stdout / no ACP
	 *  session/update for this long fails the turn as a stall. Default 10;
	 *  0 disables the guard. Next-turn effect.
	 *  Env AGY_INACTIVITY_TIMEOUT_MIN wins over the file. */
	inactivityTimeoutMin: number;
	/** Approval gate over agy NATIVE tool calls (create_file, run_command,
	 *  ...). pi tools agy calls already pass through pi's gates via the G9
	 *  round-trip; this covers the rest. Default auto (off until a
	 *  third-party permission extension is detected). See docs/TODO.md 2.5. */
	approvals: GateConfig;
	/** Routing preference for agy native file/shell tools under ACP +
	 *  bridgeTools "codemode" (issue #86). "allow" (default): native tools
	 *  behave as before. "deny": a session-scoped PreToolUse hook rejects the
	 *  overlapping native tools (read_file, write_file, edit_file,
	 *  run_command and legacy aliases) when the matching pi capability and
	 *  codemode are active, telling the model to do the work through Pi
	 *  codemode. It controls execution only (not tool visibility) and fails
	 *  open on hook errors/timeouts: a routing preference, not a sandbox.
	 *  Env AGY_CODEMODE_NATIVE_TOOLS wins over the file. */
	codemodeNativeTools: CodemodeNativeTools;
	/** Extra native tools the codemode routing policy denies (issue #88), as
	 *  native tool name -> Pi tool name (denied only while that Pi tool is
	 *  active) or true (always denied while the policy is active). A rule
	 *  object adds an argument-aware exemption (issue #93): `read_file` with
	 *  `allowExtensions` passes files with those extensions, `invoke_subagent`
	 *  with `allowTypes` passes only those TypeName values (plus optional
	 *  `piTool` on extra tools). Only used while codemodeNativeTools is
	 *  "deny"; default {} (no change). */
	codemodeNativeRules: CodemodeNativeRules;
}

/** See AgyConfig.codemodeNativeTools (issue #86). */
export type CodemodeNativeTools = "allow" | "deny";

export const DEFAULT_POLL_HANDOFF_AFTER = 3;
export const MIN_POLL_HANDOFF_AFTER = 0;
export const MAX_POLL_HANDOFF_AFTER = 20;

export const DEFAULT_ESCALATE_LONG_TOOLS_MS = 120_000;
export const MIN_ESCALATE_LONG_TOOLS_MS = 5_000;
export const MAX_ESCALATE_LONG_TOOLS_MS = 150_000;

export const DEFAULT_ESCALATED_TIMEOUT_MS = 1_800_000;
export const MIN_ESCALATED_TIMEOUT_MS = 60_000;
export const MAX_ESCALATED_TIMEOUT_MS = 14_400_000;

const DEFAULTS: AgyConfig = {
	engine: DEFAULT_ENGINE,
	mode: "accept-edits",
	handoff: "digest",
	readOnly: false,
	skipPermissions: true,
	defaultModel: "gemini-helium",
	defaultThinking: "medium",
	askTool: true,
	webTools: false,
	backgroundWatch: true,
	bridgeTools: "all",
	pollHandoffAfter: DEFAULT_POLL_HANDOFF_AFTER,
	escalateLongToolsMs: DEFAULT_ESCALATE_LONG_TOOLS_MS,
	escalatedTimeoutMs: DEFAULT_ESCALATED_TIMEOUT_MS,
	digest: true,
	systemPrompt: true,
	turnTimeoutMin: 0, // placeholder: the real default is resolved per loadConfig call (defaultTurnTimeoutMin)
	inactivityTimeoutMin: 10,
	approvals: { gateMode: "auto", mode: "ask", gateTools: "changes" },
	codemodeNativeTools: "allow",
	codemodeNativeRules: {},
	acp: {
		usageEstimate: "estimate",
		sessionTimeoutMs: 20_000,
		sessionRetryOnTimeout: false,
		digestMaxChars: 24_000,
		leanAgentOptIn: false,
		leanSystemPrompt: false,
		elicitation: false,
	},
};

const MIN_ACP_SESSION_TIMEOUT_MS = 1_000;
const MAX_ACP_SESSION_TIMEOUT_MS = 300_000;

// issue #41, patch by @pechhe: 120k is the probe-verified extremity-recall
// ceiling (scripts/probe-acp-context.mjs); below the floor the digest clamps
// to summary-head-only.
export const DEFAULT_ACP_DIGEST_MAX_CHARS = 24_000;
export const MIN_ACP_DIGEST_MAX_CHARS = 4_000;
export const MAX_ACP_DIGEST_MAX_CHARS = 120_000;

function parseSessionTimeoutMs(raw: unknown, fallback: number): number {
	if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
	const n = typeof raw === "number" ? raw : Number(String(raw).trim());
	if (!Number.isSafeInteger(n)) return fallback;
	return n >= MIN_ACP_SESSION_TIMEOUT_MS && n <= MAX_ACP_SESSION_TIMEOUT_MS ? n : fallback;
}

function parseBoundedInt(
	raw: unknown,
	fallback: number,
	min: number,
	max: number,
	label?: string,
	warnings?: string[],
): number {
	if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return fallback;
	let n = Number.NaN;
	if (typeof raw === "number") {
		n = raw;
	} else if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (/^-?\d+$/.test(trimmed)) n = Number(trimmed);
	}
	if (Number.isSafeInteger(n) && n >= min && n <= max) {
		return n;
	}
	if (label && warnings) {
		warnings.push(`${label}: ${JSON.stringify(raw)} is not an integer in ${min}..${max}; using default ${fallback}`);
	}
	return fallback;
}

function parseAcpDigestMaxChars(
	raw: unknown,
	fallback: number,
	label?: string,
	warnings?: string[],
): number {
	return parseBoundedInt(raw, fallback, MIN_ACP_DIGEST_MAX_CHARS, MAX_ACP_DIGEST_MAX_CHARS, label, warnings);
}

/** Hard ceiling for a free-typed turn cap: one day, in minutes. */
export const MAX_TURN_CAP_MIN = 1440;

/** TTY-aware default for the overall turn cap. An interactive user aborts
 *  with Esc and is the better backstop; the wall clock only earns its keep
 *  where nobody can abort (headless runs: one runaway turn also blocks the
 *  drivers' serialized turn queue). */
export function defaultTurnTimeoutMin(): number {
	return process.stdout.isTTY || process.stdin.isTTY ? 0 : 20;
}

/** Explicit cap minutes: 0 keeps (disable), 1..MAX_TURN_CAP_MIN keeps;
 *  garbage, negative, or out-of-range falls back to the caller's default.
 *  Pass Number.NaN as the fallback to detect rejection via isNaN. */
export function parseCapMinutes(raw: string | number | undefined, fallback: number): number {
	if (raw === undefined || String(raw).trim() === "") return fallback;
	const n = typeof raw === "number" ? raw : Number(String(raw).trim());
	if (!Number.isFinite(n)) return fallback;
	if (n === 0) return 0;
	return n >= 1 && n <= MAX_TURN_CAP_MIN ? n : fallback;
}

/** Boolean spellings shared by the AGY_* env grammar and config.json (issue
 *  #23): the /agy UI's on/off vocabulary plus the JSON literals and digits. */
const BOOLISH_TRUE = new Set(["1", "true", "on"]);
const BOOLISH_FALSE = new Set(["0", "false", "off"]);

/** The literal boolean grammar shared by parseBoolish, parseReadOnlyValue,
 *  and saveConfig's pass-through: JSON booleans, the /agy vocabulary as
 *  strings (case/whitespace tolerated), and the JSON numbers 0/1. Returns
 *  undefined for anything outside the grammar. */
function parseBoolishLiteral(raw: unknown): boolean | undefined {
	if (typeof raw === "boolean") return raw;
	if (raw === 0 || raw === 1) return raw === 1;
	if (typeof raw === "string") {
		const v = raw.trim().toLowerCase();
		if (BOOLISH_TRUE.has(v)) return true;
		if (BOOLISH_FALSE.has(v)) return false;
	}
	return undefined;
}

/** Parse a config.json boolean that a hand editor may have written as a
 *  string ("off", "false", "0" - the README and /agy vocabulary) or as the
 *  JSON numbers 0/1. Present but unparseable values fall back to the given
 *  default and warn; the silence is what made issue #23 invisible. */
function parseBoolish(raw: unknown, label: string, fallback: boolean, warnings: string[]): boolean {
	const v = parseBoolishLiteral(raw);
	if (v !== undefined) return v;
	if (raw === undefined || raw === null) return fallback;
	warnings.push(`${label}: ${JSON.stringify(raw)} is not a recognized boolean (true/false, on/off, 1/0); using default ${fallback}`);
	return fallback;
}

/** File-path readOnly parse: the AGY_READONLY env grammar mirrored (issue
 *  #23). Explicit blanks and spelled-out falsities are OFF, every other
 *  present value counts as ON so a typo can never disable the safety knob. */
function parseReadOnlyValue(raw: unknown, warnings: string[]): boolean {
	const failClosed = (rawValue: unknown): boolean => {
		warnings.push(`readOnly: ${JSON.stringify(rawValue)} is not a recognized boolean (true/false, on/off, 1/0); failing closed to true`);
		return true;
	};
	const v = parseBoolishLiteral(raw);
	if (v !== undefined) return v;
	if (typeof raw === "string" && raw === "") return false;
	if (raw === undefined || raw === null) return DEFAULTS.readOnly;
	return failClosed(raw);
}

/** One-line startup/doctor summary for config warnings (issue #23). The
 *  toast points at /agy doctor because the per-value detail (label, raw
 *  value, fallback) lives in the parseWarnings row list. Retired-name
 *  pointers are counted separately: they are not fallbacks. */
export function configWarningsMessage(warnings: string[]): string {
	const retired = warnings.filter((w) => w.includes("is retired")).length;
	const unparseable = warnings.length - retired;
	const parts: string[] = [];
	if (unparseable > 0) parts.push(`${unparseable} unparseable value${unparseable === 1 ? "" : "s"} fell back to defaults (readOnly fails closed)`);
	if (retired > 0) parts.push(`${retired} retired config name${retired === 1 ? "" : "s"} ignored`);
	return `config.json: ${parts.join("; ")}; run /agy doctor for details.`;
}

/** Read the raw config file (no defaults, no env). Shared by loadConfig and
 *  saveConfig so persisted writes can never bake env overrides into the file. */
function readConfigFile(configPath: string): Partial<AgyConfig> {
	try {
		const raw = fs.readFileSync(configPath, "utf8");
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Partial<AgyConfig>;
		}
	} catch {
		/* missing or corrupt  -  fall back to empty */
	}
	return {};
}

/** Strip the retired acp.bin key from the raw config file; returns true when
 *  removed. Raw passthrough on purpose (no defaults merge): users keep their
 *  minimal hand-edited shape instead of gaining the full default set. */
export function removeLegacyAcpBin(configFile: string = configPath()): boolean {
	const file = readConfigFile(configFile) as Record<string, unknown>;
	if (!file.acp || typeof file.acp !== "object" || Array.isArray(file.acp)) return false;
	const acp = file.acp as Record<string, unknown>;
	if (!("bin" in acp)) return false;
	delete acp.bin;
	writeJsonAtomic(configFile, file);
	return true;
}

/** One-time handoff for upgraders from the digest-off default era (issue
 *  #25): pre-flip saves baked digest:false into config.json as a bare
 *  default, and silently keeping it makes mid-session handoffs lose
 *  history. Runs at session_start (loadConfig stays side-effect free);
 *  AGY_DIGEST env wins; the marker key keeps a deliberate post-migration
 *  `/agy digest off` from being flipped back. Returns whether a stale
 *  false was rewritten (caller warns once). */
export function migrateStaleDigestDefault(configFile: string = configPath()): { migrated: boolean } {
	const file = readConfigFile(configFile);
	if (process.env.AGY_DIGEST !== undefined) return { migrated: false };
	if (file.digestMigrated) return { migrated: false };
	if (file.digest !== false) return { migrated: false };
	saveConfig({ digest: true, digestMigrated: true }, configFile);
	return { migrated: true };
}

/** Load config merged over defaults. Env vars override the file when set. */
export function loadConfig(configFile: string = configPath()): AgyConfig {
	let file: Partial<AgyConfig> = readConfigFile(configFile);
	const parseWarnings: string[] = [];

	// Env overrides file (matches the skipPermissions pattern).
	// The naive OR `env === "plan" || file.mode === "plan"` would ignore an
	// explicit AGY_MODE=accept-edits when the file says plan, violating the
	// documented precedence. Check env first.
	// Engine: narrow to the known set; anything else (incl. the pre-1.3.2
	// "sqlite" value) falls back to the default engine, same as an absent key.
	// One absence exception: a config file WITHOUT an engine key belongs to an
	// existing install (saveConfig persists the resolved legacy engine), and
	// the acp default is for new installs only - an existing install keeps
	// the legacy stream-json engine. existsSync is false on EACCES too, which reads as fresh
	// and picks acp; an unreadable config dir is a broken install either way.
	const freshInstall = !fs.existsSync(configFile);
	const engineFallback = freshInstall || file.engine !== undefined ? DEFAULT_ENGINE : "stream-json";
	const engine = narrowEngine(String(process.env.AGY_ENGINE ?? file.engine ?? engineFallback).toLowerCase());

	const mode: AgyMode =
		process.env.AGY_MODE !== undefined
			? process.env.AGY_MODE === "plan"
				? "plan"
				: "accept-edits"
			: file.mode === "plan"
				? "plan"
				: "accept-edits";

	const handoffRaw = (process.env.AGY_HANDOFF ?? file.handoff ?? DEFAULTS.handoff).toString().toLowerCase();
	const handoff: "digest" | "sync" = handoffRaw === "sync" ? "sync" : handoffRaw === "digest" ? "digest" : (() => {
		parseWarnings.push(`handoff: ${String(handoffRaw)} is not digest|sync; using ${DEFAULTS.handoff}`);
		return DEFAULTS.handoff;
	})();

	const envPerm = process.env.AGY_SKIP_PERMISSIONS;
	const skipPermissions =
		envPerm !== undefined
			? envPerm === "1" || envPerm.toLowerCase() === "true"
			: parseBoolish(file.skipPermissions, "skipPermissions", DEFAULTS.skipPermissions, parseWarnings);

	const envReadOnly = process.env.AGY_READONLY;
	// Fail-closed parse for a safety knob: empty string means the user
	// explicitly blanked it (off), but ANY other set value that is not a
	// spelled-out falsity counts as ON. " 1", "yes", typos: all refuse.
	const readOnly =
		envReadOnly !== undefined
			? envReadOnly === ""
				? false
				: !["0", "false", "off"].includes(envReadOnly.trim().toLowerCase())
			: parseReadOnlyValue(file.readOnly, parseWarnings);

	const defaultModelRaw =
		process.env.AGY_DEFAULT_MODEL ?? file.defaultModel ?? DEFAULTS.defaultModel;
	const defaultModel =
		typeof defaultModelRaw === "string" ? defaultModelRaw.trim() || DEFAULTS.defaultModel : DEFAULTS.defaultModel;

	const envThink = process.env.AGY_DEFAULT_THINKING;
	const thinkRaw = String(envThink ?? file.defaultThinking ?? DEFAULTS.defaultThinking).toLowerCase();
	const defaultThinking: ThinkingTier =
		thinkRaw === "low" || thinkRaw === "high" || thinkRaw === "xhigh" ? thinkRaw : "medium";

	const askTool = process.env.AGY_ASK_TOOL !== undefined
		? ["1", "true", "on"].includes(process.env.AGY_ASK_TOOL.toLowerCase())
		: parseBoolish(file.askTool, "askTool", DEFAULTS.askTool, parseWarnings);

	const webTools = process.env.AGY_WEB_TOOLS !== undefined
		? ["1", "true", "on"].includes(process.env.AGY_WEB_TOOLS.toLowerCase())
		: parseBoolish(file.webTools, "webTools", DEFAULTS.webTools, parseWarnings);

	const envBackgroundWatch = process.env.AGY_BACKGROUND_WATCH;
	const backgroundWatch = envBackgroundWatch !== undefined
		? (() => {
			const v = parseBoolishLiteral(envBackgroundWatch);
			if (v !== undefined) return v;
			parseWarnings.push(`AGY_BACKGROUND_WATCH: ${JSON.stringify(envBackgroundWatch)} is not a recognized boolean (true/false, on/off, 1/0); using default ${DEFAULTS.backgroundWatch}`);
			return DEFAULTS.backgroundWatch;
		})()
		: parseBoolish(file.backgroundWatch, "backgroundWatch", DEFAULTS.backgroundWatch, parseWarnings);

	const bridgeRaw = String(process.env.AGY_BRIDGE_TOOLS ?? file.bridgeTools ?? DEFAULTS.bridgeTools).toLowerCase();
	const bridgeTools: BridgeTools =
		bridgeRaw === "none" || bridgeRaw === "all" || bridgeRaw === "mcp" || bridgeRaw === "codemode"
			? bridgeRaw
			: (() => {
				parseWarnings.push(`bridgeTools: ${bridgeRaw} is not all|mcp|codemode|none; using ${DEFAULTS.bridgeTools}`);
				return DEFAULTS.bridgeTools;
			})();

	// Extra long-window tool names for the bridge escalation (issue #6).
	// Comma-separated in the env; junk entries and junk shapes are dropped,
	// not fatal - loadConfig runs per bridge call and must never throw.
	const longToolsRaw: unknown =
		process.env.AGY_ESCALATE_LONG_TOOLS ?? file.escalateLongTools;
	const longToolsParts: unknown[] = typeof longToolsRaw === "string"
		? longToolsRaw.split(",")
		: Array.isArray(longToolsRaw) ? longToolsRaw : [];
	const escalateLongTools = longToolsParts
		.filter((s): s is string => typeof s === "string")
		.map((s) => s.trim())
		.filter((s) => s.length > 0)
		.slice(0, 32);

	const envPollHandoff = process.env.AGY_POLL_HANDOFF_AFTER?.trim() || undefined;
	const pollHandoffAfter = parseBoundedInt(
		envPollHandoff ?? file.pollHandoffAfter,
		DEFAULTS.pollHandoffAfter,
		MIN_POLL_HANDOFF_AFTER,
		MAX_POLL_HANDOFF_AFTER,
		envPollHandoff !== undefined ? "AGY_POLL_HANDOFF_AFTER" : "pollHandoffAfter",
		parseWarnings,
	);
	const envEscalateLongMs = process.env.AGY_ESCALATE_LONG_TOOLS_MS?.trim() || undefined;
	const escalateLongToolsMs = parseBoundedInt(
		envEscalateLongMs ?? file.escalateLongToolsMs,
		DEFAULTS.escalateLongToolsMs,
		MIN_ESCALATE_LONG_TOOLS_MS,
		MAX_ESCALATE_LONG_TOOLS_MS,
		envEscalateLongMs !== undefined ? "AGY_ESCALATE_LONG_TOOLS_MS" : "escalateLongToolsMs",
		parseWarnings,
	);
	const envEscalatedTimeoutMs = process.env.AGY_ESCALATED_TIMEOUT_MS?.trim() || undefined;
	const escalatedTimeoutMs = parseBoundedInt(
		envEscalatedTimeoutMs ?? file.escalatedTimeoutMs,
		DEFAULTS.escalatedTimeoutMs,
		MIN_ESCALATED_TIMEOUT_MS,
		MAX_ESCALATED_TIMEOUT_MS,
		envEscalatedTimeoutMs !== undefined ? "AGY_ESCALATED_TIMEOUT_MS" : "escalatedTimeoutMs",
		parseWarnings,
	);

	const digest = process.env.AGY_DIGEST !== undefined
		? ["1", "true", "on"].includes(process.env.AGY_DIGEST.toLowerCase())
		: parseBoolish(file.digest, "digest", DEFAULTS.digest, parseWarnings);

	const envSys = process.env.AGY_SYSTEM_PROMPT;
	const systemPrompt = envSys !== undefined
		? ["1", "true", "on"].includes(envSys.toLowerCase())
		: parseBoolish(file.systemPrompt, "systemPrompt", DEFAULTS.systemPrompt, parseWarnings);

	// Turn caps, minutes. Env wins over the file (same pattern as mode).
	const turnTimeoutMin = parseCapMinutes(
		process.env.AGY_TURN_TIMEOUT_MIN ?? file.turnTimeoutMin,
		defaultTurnTimeoutMin(),
	);
	const inactivityTimeoutMin = parseCapMinutes(
		process.env.AGY_INACTIVITY_TIMEOUT_MIN ?? file.inactivityTimeoutMin,
		DEFAULTS.inactivityTimeoutMin,
	);

	// Approval gate (docs/TODO.md 2.5). Unknown values fall back to "auto"
	// so a typo can never silently force the gate on.
	const gateRaw = String(process.env.AGY_APPROVALS ?? file.approvals?.gateMode ?? DEFAULTS.approvals.gateMode).toLowerCase();
	const gateMode: GateMode =
		gateRaw === "shadow" || gateRaw === "dedicated" || gateRaw === "off"
			? gateRaw
			: "auto";
	const askRaw = String(process.env.AGY_APPROVALS_MODE ?? file.approvals?.mode ?? DEFAULTS.approvals.mode).toLowerCase();
	const gateAskMode: GateAskMode =
		askRaw === "allow" || askRaw === "deny"
			? askRaw
			: "ask";
	// Unknown values fall back to "changes": a typo must never silently
	// gate every native call. A present-but-unparseable value warns so the
	// user does not believe reads are gated when they are not.
	const gateToolsValue = process.env.AGY_APPROVALS_GATE_TOOLS ?? file.approvals?.gateTools;
	const gateToolsRaw = String(gateToolsValue ?? DEFAULTS.approvals.gateTools).toLowerCase();
	let gateTools: GateTools;
	if (gateToolsRaw === "all" || gateToolsRaw === "changes") {
		gateTools = gateToolsRaw;
	} else {
		gateTools = "changes";
		if (gateToolsValue !== undefined) {
			parseWarnings.push(
				`approvals.gateTools: ${JSON.stringify(gateToolsValue)} is not "changes" or "all"; using default changes`,
			);
		}
	}

	// Issue #86: unknown values fall back to "allow" (never silently start
	// rejecting native tools); a present-but-unparseable value warns.
	const codemodeNativeRawValue = process.env.AGY_CODEMODE_NATIVE_TOOLS ?? file.codemodeNativeTools;
	const codemodeNativeRaw = String(codemodeNativeRawValue ?? DEFAULTS.codemodeNativeTools).toLowerCase();
	let codemodeNativeTools: CodemodeNativeTools;
	if (codemodeNativeRaw === "allow" || codemodeNativeRaw === "deny") {
		codemodeNativeTools = codemodeNativeRaw;
	} else {
		codemodeNativeTools = "allow";
		if (codemodeNativeRawValue !== undefined) {
			parseWarnings.push(
				`codemodeNativeTools: ${JSON.stringify(codemodeNativeRawValue)} is not "allow" or "deny"; using default allow`,
			);
		}
	}

	// Issue #88: extra routing rules; invalid entries are dropped with a
	// warning and never disable the base policy.
	const codemodeNativeRules = parseCodemodeNativeRules(file.codemodeNativeRules, (message) => parseWarnings.push(message));
	if (Object.keys(codemodeNativeRules).length > 0 && codemodeNativeTools !== "deny") {
		parseWarnings.push('codemodeNativeRules: ignored while codemodeNativeTools is not "deny"');
	}

	const fileAcp = (typeof file.acp === "object" && file.acp !== null ? file.acp : {}) as Partial<AcpConfig>;
	// Unknown values fall back to "estimate" (same narrow-parse pattern as
	// gateMode: a typo must never silently change behavior).
	const usageRaw = String(
		process.env.AGY_USAGE_ESTIMATE ?? fileAcp.usageEstimate ?? DEFAULTS.acp.usageEstimate,
	).toLowerCase();
	const usageEstimate: UsageEstimate =
		usageRaw === "direct" || usageRaw === "off" ? usageRaw : "estimate";
	const sessionTimeoutMs = parseSessionTimeoutMs(
		process.env.AGY_ACP_SESSION_TIMEOUT_MS ?? fileAcp.sessionTimeoutMs,
		DEFAULTS.acp.sessionTimeoutMs,
	);
	const envSessionRetry = process.env.AGY_ACP_SESSION_RETRY;
	const sessionRetryOnTimeout = envSessionRetry !== undefined
		? ["1", "true", "on"].includes(envSessionRetry.toLowerCase())
		: parseBoolish(fileAcp.sessionRetryOnTimeout, "acp.sessionRetryOnTimeout", DEFAULTS.acp.sessionRetryOnTimeout, parseWarnings);
	const envDigestMax = process.env.AGY_ACP_DIGEST_MAX_CHARS;
	const digestMaxChars =
		envDigestMax !== undefined
			? parseAcpDigestMaxChars(envDigestMax, DEFAULTS.acp.digestMaxChars, "AGY_ACP_DIGEST_MAX_CHARS", parseWarnings)
			: parseAcpDigestMaxChars(fileAcp.digestMaxChars, DEFAULTS.acp.digestMaxChars, "acp.digestMaxChars", parseWarnings);
	// Retired 1.21.x lean names: never read, only pointed at, and only a
	// TRUTHY value warns (saveConfig persisted leanAgent:false for everyone,
	// so warning on false would nag every untouched install). No migration:
	// a pre-rename enablement must land disabled until the user opts in again
	// knowing the Antigravity ToS gray area (README, §6).
	if (parseBoolishLiteral((file.acp as Record<string, unknown> | undefined)?.leanAgent) === true) {
		parseWarnings.push("acp.leanAgent is retired and ignored; set acp.leanAgentOptIn to enable lean (gray area under the Antigravity ToS, see the README)");
	}
	const envLeanOptIn = process.env.AGY_ACP_LEAN_AGENT_OPT_IN;
	const leanAgentOptIn =
		envLeanOptIn === undefined
			? parseBoolish(fileAcp.leanAgentOptIn, "acp.leanAgentOptIn", DEFAULTS.acp.leanAgentOptIn, parseWarnings)
			: (parseBoolishLiteral(envLeanOptIn) ?? (() => {
				// Issue #23 convention: junk falls back to the default AND warns.
				parseWarnings.push(`AGY_ACP_LEAN_AGENT_OPT_IN: ${JSON.stringify(envLeanOptIn)} is not a recognized boolean (true/false, on/off, 1/0); using default ${DEFAULTS.acp.leanAgentOptIn}`);
				return DEFAULTS.acp.leanAgentOptIn;
			})());
	if (parseBoolishLiteral(process.env.AGY_ACP_LEAN_AGENT) === true) {
		parseWarnings.push("AGY_ACP_LEAN_AGENT is retired and ignored; unset it, or set AGY_ACP_LEAN_AGENT_OPT_IN to enable lean");
	}
	const envLeanSystemPrompt = process.env.AGY_ACP_LEAN_SYSTEM_PROMPT;
	const leanSystemPrompt =
		envLeanSystemPrompt === undefined
			? parseBoolish(fileAcp.leanSystemPrompt, "acp.leanSystemPrompt", DEFAULTS.acp.leanSystemPrompt, parseWarnings)
			: (parseBoolishLiteral(envLeanSystemPrompt) ?? (() => {
				// Issue #23 convention: junk falls back to the default AND warns.
				parseWarnings.push(`AGY_ACP_LEAN_SYSTEM_PROMPT: ${JSON.stringify(envLeanSystemPrompt)} is not a recognized boolean (true/false, on/off, 1/0); using default ${DEFAULTS.acp.leanSystemPrompt}`);
				return DEFAULTS.acp.leanSystemPrompt;
			})());
	if (leanSystemPrompt && !leanAgentOptIn) {
		parseWarnings.push("acp.leanSystemPrompt: ignored unless acp.leanAgentOptIn is enabled (lean ACP mode)");
	}
	const envElicitation = process.env.AGY_ACP_ELICITATION;
	const elicitation =
		envElicitation === undefined
			? parseBoolish(fileAcp.elicitation, "acp.elicitation", DEFAULTS.acp.elicitation, parseWarnings)
			: (parseBoolishLiteral(envElicitation) ?? (() => {
				parseWarnings.push(`AGY_ACP_ELICITATION: ${JSON.stringify(envElicitation)} is not a recognized boolean (true/false, on/off, 1/0); using default ${DEFAULTS.acp.elicitation}`);
				return DEFAULTS.acp.elicitation;
			})());
	const acp: AcpConfig = { usageEstimate, sessionTimeoutMs, sessionRetryOnTimeout, digestMaxChars, leanAgentOptIn, leanSystemPrompt, elicitation };

	// Custom agent for stream-json turns (--agent). Env wins over the file
	// (same pattern as mode). Normalized (trim/cap/control-strip); an empty
	// result means agy's default agent.
	const agentRaw: unknown = process.env.AGY_AGENT ?? file.agent;
	const agent = normalizeAgyAgentName(typeof agentRaw === "string" ? agentRaw : undefined);

	return {
		engine,
		acp,
		mode,
		handoff,
		readOnly,
		skipPermissions,
		defaultModel,
		defaultThinking,
		askTool,
		webTools,
		backgroundWatch,
		bridgeTools,
		escalateLongTools,
		pollHandoffAfter,
		escalateLongToolsMs,
		escalatedTimeoutMs,
		digest,
		systemPrompt,
		turnTimeoutMin,
		inactivityTimeoutMin,
		agent,
		approvals: { gateMode, mode: gateAskMode, gateTools },
		codemodeNativeTools,
		codemodeNativeRules,
		patchCleanupNotified: file.patchCleanupNotified === true,
		streamJsonAcknowledged: file.streamJsonAcknowledged === true,
		parseWarnings: parseWarnings.length > 0 ? parseWarnings : undefined,
	};
}

/** Narrow a raw engine string to the known set; anything unknown (incl. the
 *  pre-1.3.2 "sqlite" value) falls to the default engine. Shared by
 *  loadConfig's effective-engine resolution and saveConfig's persistence so
 *  the two can never drift. */
function narrowEngine(raw: string): Engine {
	return raw === "acp" || raw === "stream-json" ? raw : DEFAULT_ENGINE;
}

/** Atomically persist a config patch (temp + rename). Merges onto the RAW
 *  FILE values, never loadConfig(): env overrides must not be baked into the
 *  file (AGY_READONLY=1 in the env would otherwise persist readOnly: true to
 *  disk on any unrelated save, outliving the env var). Nested objects are
 *  re-normalized to their known keys: a raw passthrough would resurrect
 *  legacy keys (acp.permissions) that loadConfig normalization drops. */
export type ConfigPatch = Partial<Omit<AgyConfig, "acp" | "parseWarnings">> & { acp?: Partial<AcpConfig> };

export function saveConfig(patch: ConfigPatch, configFile: string = configPath()): AgyConfig {
	const file = readConfigFile(configFile);
	// Null-safe on nested objects: a hand-edited or legacy file can carry
	// "acp": null; loadConfig tolerates it, so must saveConfig. Key presence
	// triggers normalization (a null becomes the default shape, never null).
	const fileAcp: Partial<AcpConfig> = file.acp && typeof file.acp === "object" ? file.acp : {};
	const fileApprovals: Partial<GateConfig> = file.approvals && typeof file.approvals === "object" ? file.approvals : {};
	// Engine persistence follows loadConfig's continuity rule minus env (env
	// must never be baked into the file). A legacy file without an engine key
	// persists "stream-json": the bare DEFAULTS spread below would otherwise
	// write the acp default into an existing install's file on any unrelated
	// save, switching an existing install to ACP on the next start.
	const persistedEngine = patch.engine ?? file.engine
		?? (fs.existsSync(configFile) ? "stream-json" : DEFAULT_ENGINE);
	const { acp: patchAcp, ...restPatch } = patch;
	const mergedAcp: AcpConfig = {
		usageEstimate: patchAcp?.usageEstimate ?? fileAcp.usageEstimate ?? DEFAULTS.acp.usageEstimate,
		sessionTimeoutMs: parseSessionTimeoutMs(
			patchAcp?.sessionTimeoutMs ?? fileAcp.sessionTimeoutMs,
			DEFAULTS.acp.sessionTimeoutMs,
		),
		// Silent literal-grammar pass-through (saveConfig has no warning
		// channel; loadConfig already reports junk at startup / /agy doctor).
		sessionRetryOnTimeout:
			patchAcp?.sessionRetryOnTimeout
				?? parseBoolishLiteral(fileAcp.sessionRetryOnTimeout)
				?? DEFAULTS.acp.sessionRetryOnTimeout,
		digestMaxChars: parseAcpDigestMaxChars(
			patchAcp?.digestMaxChars ?? fileAcp.digestMaxChars,
			DEFAULTS.acp.digestMaxChars,
		),
		leanAgentOptIn:
			patchAcp?.leanAgentOptIn
				?? parseBoolishLiteral(fileAcp.leanAgentOptIn)
				?? DEFAULTS.acp.leanAgentOptIn,
		leanSystemPrompt:
			patchAcp?.leanSystemPrompt
				?? parseBoolishLiteral(fileAcp.leanSystemPrompt)
				?? DEFAULTS.acp.leanSystemPrompt,
		elicitation:
			patchAcp?.elicitation
				?? parseBoolishLiteral(fileAcp.elicitation)
				?? DEFAULTS.acp.elicitation,
	};
	// The DEFAULTS 0 is a load-time placeholder (defaultTurnTimeoutMin resolves
	// per TTY state); persisting it would flip absence into "cap disabled"
	// (parseCapMinutes reads 0 as off) on the next load.
	const { turnTimeoutMin: _placeholder, ...defaultsOnDisk } = DEFAULTS;
	// On-disk shape, not AgyConfig: turnTimeoutMin is written only when the
	// file or the patch carries it, and a blanket cast would drop checking
	// for every other key in the literal.
	const next: Omit<AgyConfig, "turnTimeoutMin"> & Partial<Pick<AgyConfig, "turnTimeoutMin">> = {
		...defaultsOnDisk,
		...file,
		...(file.approvals !== undefined
			? {
					approvals: {
						gateMode: fileApprovals.gateMode ?? DEFAULTS.approvals.gateMode,
						mode: fileApprovals.mode ?? DEFAULTS.approvals.mode,
						gateTools: fileApprovals.gateTools ?? DEFAULTS.approvals.gateTools,
					},
				}
			: {}),
		...restPatch,
		acp: mergedAcp,
		engine: narrowEngine(String(persistedEngine).toLowerCase()),
		// Computed per load; a raw file spread must never persist it.
		parseWarnings: undefined,
	};
	writeJsonAtomic(configFile, next);
	return next as AgyConfig;
}
