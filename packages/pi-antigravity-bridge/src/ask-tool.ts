// The AskAntigravity tool: delegate a self-contained sub-task to Google
// Antigravity's `agy` CLI. Ported from pi-ask-antigravity v1.1.0 so this
// extension (pi-antigravity-bridge) provides BOTH the streaming provider AND
// the one-shot delegation tool - the same shape as pi-claude-bridge.
//
// One self-contained tool. Spawns `agy -p`, streams its stdout as partial
// output, returns the final response. agy runs its OWN tool loop (read,
// write, edit, exec) inside the workspace.
//
// When both pi-antigravity-bridge and pi-ask-antigravity are installed, the
// bridge wins: pi-ask-antigravity detects the bridge package and registers
// nothing (see its defer guard). This module is the single source of truth.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildSessionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { contentText, type ThinkingLevel } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
	BackgroundRunRegistry,
	backgroundFlagText,
	buildAgyArgs,
	buildFinalPrompt,
	buildTimeBudgetNotice,
	createStopHandler,
	createWakeSender,
	createKillTree,
	MAX_TIMEOUT_MINUTES,
	CONVERSATIONS_DIR,
	CONV_ID_RE,
	filterHiddenModels,
	mergeCatalog,
	newConversationId,
	parseModelLine,
	resolveAgyModel,
	snapshotConversations,
	summarizePrompt,
	type ModelEntry,
	type Mode,
} from "@estebanforge/pi-ask-shared";
import { extensionsDataDir, loadConfig, type AgyMode, type ThinkingTier } from "./config.ts";
import { detectPermissionGateExtensions, resolveGateMode } from "./approval-detect.ts";
import { gateHooksStaged } from "./approval-hook.ts";
import { bridgeMcpConfigDir } from "./mcp-server.ts";
import { redactText } from "./redact.ts";
import { acquireBridgeSuppression } from "./mcp-registration.ts";
import { agySpawnDetached } from "./agy-spawn.ts";
import { withLoopbackNoProxy } from "./proxy-env.ts";
import { AGY_EFFORT_ORDER, spawnAgyModelsRaw, toAgyEffort } from "./models.ts";
import { sweepStaleWebAgents, webAgentsRoot } from "./web-tools.ts";

// --- Constants -------------------------------------------------------------

const AGY_DESCRIPTION = `Delegate a self-contained sub-task to Google Antigravity. agy is the CLI for Gemini, so this tool is reached under three equivalent names the user may use interchangeably: **gemini**, **antigravity**, and **agy**. When the user says "ask gemini", "ask antigravity", "ask agy", or otherwise refers to any of these, call THIS tool. agy runs its OWN tool loop: it can read, write, edit, and execute inside the workspace, then returns its final answer. Use for a second opinion from a different model family, Gemini-specific reasoning, or isolated sub-tasks you do not need to drive step-by-step. Provide a complete, self-contained task description; agy will not see this conversation.

TWO MODES (you choose):
- **One-shot (isolated)**: omit conversationId. agy starts fresh with no memory of prior calls. Use for independent questions.
- **Continued conversation**: pass the conversationId returned in the PREVIOUS call's details (details.conversationId). agy resumes that conversation with full context intact.

EXECUTION MODES (param: mode):
- **plan**: agy proposes a plan for review-shaped tasks. NOT a security boundary: the CLI does not gate writes under plan mode (upstream google-antigravity/antigravity-cli#1181, probed 2026-10-07: the write can execute in the same turn). The run additionally stages a temporary restricted agent whose toolset has no file-editing tools, as a damper, and the skip-permissions flag is never passed. Inline the material to review - a plan run cannot fetch it.
- **accept-edits**: agy applies edits directly inside the workspace. Default unless the configured mode is plan.

COMPACT OUTPUT (param: digest): when true, the prompt is prefixed to request compact digests instead of full file contents. Defaults on for plan, off for accept-edits.

THINKING LEVEL (params: thinking, effort - SYNONYMS for one knob):
- pi calls it thinking, agy calls it effort. Same thing. Pass ONE of the two.
- Values (pi vocabulary): minimal|low|medium|high|xhigh|max. Clamped to agy's low|medium|high; unknown values fall back to low. "peer review on high thinking" -> thinking: "high".
- An explicit level beats a tier embedded in model ("gemini-4-carbon-high") and the configured default. Omit both for the configured default.`;

// Delegations legitimately run long (research, review, analysis); a short
// default kills the run mid-task and the caller re-pays the whole prompt.
const DEFAULT_TIMEOUT_MIN = 30;
const STATUS_INTERVAL_MS = 1000;
const STATUS_TAIL_CHARS = 160;

// renderCall / renderResult preview limits (match pi-claude-bridge).
const PREVIEW_MAX_CHARS = 1000;
const PREVIEW_MAX_LINES = 6;
const DISCOVERY_POLL_ATTEMPTS = 5;
const DISCOVERY_POLL_MS = 100;

/** Parse raw `agy models` text into tool-catalog entries: the shared line
 *  grammar + hidden-family filter + static sonnet/opus overlay. Pure: no
 *  spawn. */
export function toolModelsFromRaw(raw: string): ModelEntry[] {
	return mergeCatalog(
		filterHiddenModels(
			raw
				.split("\n")
				.map(parseModelLine)
				.filter((e): e is ModelEntry => e !== null),
		),
	);
}

/** Query `agy models` and return tool-catalog entries. Returns [] on failure.
 *  Kept for standalone use; the extension entry spawns once and parses via
 *  toolModelsFromRaw to avoid a second `agy models` invocation. */
export async function discoverToolModels(binary: string): Promise<ModelEntry[]> {
	return toolModelsFromRaw(await spawnAgyModelsRaw(binary));
}

function extraArgs(): string[] {
	const raw = process.env.AGY_EXTRA_ARGS;
	return raw ? raw.split(/\s+/).filter((s) => s.length > 0) : [];
}

// --- Prompt assembly: shared peer adapter ----------------------------------
// PLAN_HEADLESS_GUARD / AGENT_REVIEW_GUARD / buildFinalPrompt live in
// pi-ask-shared (peers/antigravity.ts); the bridge inherits the identical
// guard discipline. Re-exported for the bridge's own tests.
export { AGENT_REVIEW_GUARD, buildFinalPrompt, PLAN_HEADLESS_GUARD } from "@estebanforge/pi-ask-shared";

// --- Plan-mode reviewer agent ----------------------------------------------

/** Temp agent dirs share the ~/.gemini/config/agents discovery root with the
 *  web delegates; AGY_AGENTS_ROOT overrides for tests and sandboxes. */
export function askAgentsRoot(): string {
	return process.env.AGY_AGENTS_ROOT ?? webAgentsRoot();
}

const ASK_AGENT_PREFIX = "pi-bridge-ask-";
const ASK_AGENT_TOOLS = ["view_file", "run_command"];

/** agent.md for the plan-mode reviewer. The tools list is a damper, not a
 *  guarantee: with no file-editing tool present the model has no edit tool in
 *  its menu (probed 2026-09-28 on agy 1.2.12: the toolset reports "none" for
 *  edits; re-verify on 1.3.x), but the CLI itself does not enforce
 *  review-only under plan mode (upstream google-antigravity/antigravity-cli
 *  #1181, probed 2026-10-07: the write can execute in the same turn).
 *  commandExecutionPolicy auto is what lets read commands run headless with
 *  no user allow rules. Never add a write-capable tool here. */
export function reviewerAgentMd(name: string): string {
	return [
		"---",
		`name: ${name}`,
		"description: Temporary Pi plan-mode reviewer",
		"mainAgent: true",
		"subagent: false",
		"model: inherit",
		"excludeDefaultComponents: true",
		"inheritCustomizations: false",
		"inheritMcp: false",
		"commandExecutionPolicy: auto",
		"tools:",
		...ASK_AGENT_TOOLS.map((t) => `  - ${t}`),
		"skills: []",
		"rules: []",
		"agents: []",
		"mcpServers: []",
		"---",
		"",
		"You are a strict read-only code reviewer. Review, analyze, and plan; never modify anything.",
		"",
	].join("\n");
}

/** Stage one unique reviewer agent (agent.md + pid marker) under root. Same
 *  hygiene doctrine as the web delegates: nonce-named, cleaned in finally,
 *  orphans swept by pid marker at registration. */
export function stageReviewerAgent(root: string): { name: string; dir: string } {
	fs.mkdirSync(root, { recursive: true });
	const name = `${ASK_AGENT_PREFIX}${process.pid}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	fs.writeFileSync(path.join(dir, "agent.md"), reviewerAgentMd(name), { mode: 0o600 });
	fs.writeFileSync(path.join(dir, ".pid"), `${process.pid}\n`, { mode: 0o600 });
	return { name, dir };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// --- One-shot agy run -------------------------------------------------------

type AskLogFn = (event: string, data?: unknown, level?: "debug" | "info" | "warn" | "error") => void;

/** Terminal result of one `agy -p` lifecycle. */
interface AgyOutcome {
	exitCode: number;
	aborted: boolean;
	timedOut: boolean;
	/** Full stdout, trimmed. Empty means the headless auto-deny failure mode. */
	answerText: string;
}

/** Tool-result shape the execute path returns; keeps the background helper's literals narrow. */
interface AskToolResult {
	content: Array<{ type: "text"; text: string }>;
	details: AgyDetails;
}

/**
 * Spawns `agy -p` and resolves when the process tree closes. Blocking and
 * background runs share this lifecycle. Owns the delegation-suppression
 * window for the WHOLE run: agy watches the global mcp_config and
 * hot-reloads it, so a mid-run re-enable pokes the live delegation
 * (observed live 2026-09-09). Background runs outlive execute()'s return,
 * which is why the window lives here and not in the caller's finally.
 */
async function runAgyProcess(o: {
	binary: string;
	args: string[];
	cwd: string;
	timeoutMin: number;
	startAt: number;
	/** Mutated in place: conversationId discovery, stderr, outcome fields. */
	details: AgyDetails;
	isContinuation: boolean;
	snapshot: ReturnType<typeof snapshotConversations> | null;
	background: boolean;
	/** Blocking passes pi's per-run signal; background passes none on purpose: a later Esc must not kill a detached run. */
	signal?: AbortSignal;
	/** Blocking only: throttled progress partials. */
	onPartial?: (text: string) => void;
	/** Background only: hands over the tree-kill switch as soon as it exists. */
	registerKill?: (kill: () => void) => void;
	/** Background only: the child closed; discovery/classification still running. Arms the stop handler's finishing guard. */
	onClose?: () => void;
	log?: AskLogFn;
}): Promise<AgyOutcome> {
	const restoreBridge = acquireBridgeSuppression();
	let bridgeReleased = false;
	const releaseBridge = () => {
		if (bridgeReleased) return;
		bridgeReleased = true;
		restoreBridge();
	};
	let out = "";
	// Local: o.snapshot narrowing does not survive into the bind-poll closure.
	const snapshot = o.snapshot;
	const statusInterval = o.onPartial
		? setInterval(() => {
				const elapsed = Math.floor((Date.now() - o.startAt) / 1000);
				const tail = out.slice(-STATUS_TAIL_CHARS);
				const text = tail ? `(running ${elapsed}s)\n…${tail}` : `(running ${elapsed}s)`;
				o.onPartial!(text);
			}, STATUS_INTERVAL_MS)
		: null;

	try {
		// Bind the conversation id DURING the run (agy is alive then) so the
		// pid-based /proc FD resolver can disambiguate when a concurrent agy
		// also drops a new .db. Awaited after the run; the post-exit loop
		// below is the fallback for runs that exit before the poll binds.
		let bindDuringRun: Promise<void> = Promise.resolve();
		const outcome = await new Promise<{ exitCode: number; aborted: boolean; timedOut: boolean }>((resolveP, rejectP) => {
			const proc = spawn(o.binary, o.args, {
				cwd: o.cwd,
				stdio: ["ignore", "pipe", "pipe"],
				shell: false,
				detached: agySpawnDetached,
				// win32: prevent conhost flash in console-less hosts (issue #42, @JsonSong89).
				windowsHide: true,
				env: withLoopbackNoProxy(process.env),
			});
			proc.stdout?.setEncoding("utf8");
			proc.stderr?.setEncoding("utf8");
			// Valve: a runaway child must not grow these without bound over a
			// detached run's lifetime (timeouts can reach days).
			proc.stdout?.on("data", (d: string) => {
				if (out.length < 1_000_000) out += d;
			});
			proc.stderr?.on("data", (d: string) => {
				if (o.details.stderr.length < 65_536) o.details.stderr += d;
			});

			if (!o.isContinuation && snapshot && proc.pid) {
				bindDuringRun = (async () => {
					for (let attempt = 0; attempt < DISCOVERY_POLL_ATTEMPTS; attempt++) {
						if (o.details.conversationId) return;
						if (proc.exitCode !== null) return; // agy gone: scan useless now
						const found = newConversationId(CONVERSATIONS_DIR, snapshot, {
							pid: proc.pid,
						});
						if (found) {
							o.details.conversationId = found;
							return;
						}
						await sleep(DISCOVERY_POLL_MS);
					}
				})().catch(() => {
					/* best-effort: a bind error must never fail an otherwise-OK turn */
				});
			}

			let watchdog: ReturnType<typeof setTimeout> | undefined;
			let settled = false;
			let timedOut = false;
			const killHandle = createKillTree(proc);
			const killTree = () => killHandle.kill();

			// Hand the tree-kill switch to the background registry before the
			// watchdog arms, so /agy-stop can land the moment the run exists.
			o.registerKill?.(killTree);

			const cleanup = () => {
				if (watchdog) clearTimeout(watchdog);
				killHandle.dispose();
				if (o.signal) o.signal.removeEventListener("abort", onAbort);
				releaseBridge();
				o.onClose?.();
			};
			const onAbort = () => killTree();

			watchdog = setTimeout(() => {
				timedOut = true;
				killTree();
			}, o.timeoutMin * 60_000);

			if (o.signal) {
				if (o.signal.aborted) killTree();
				else o.signal.addEventListener("abort", onAbort, { once: true });
			}

			const finish = (code: number | null) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolveP({ exitCode: code ?? 0, aborted: !!o.signal?.aborted, timedOut });
			};

			proc.on("error", (err) => {
				cleanup();
				rejectP(err);
			});
			// Settle on close, never exit: exit can strand unread stdout
			// (truncated answer) and would clear the SIGKILL escalation while
			// group members are still dying.
			proc.on("close", finish);
		});

		// Let the during-run bind poll finish (it bails immediately once agy
		// has exited, so this rarely blocks).
		await bindDuringRun;

		o.details.exitCode = outcome.exitCode;
		o.details.aborted = outcome.aborted;
		o.details.timedOut = outcome.timedOut;
		// details ride the tool result and are persisted in session files;
		// stderr can carry auth material, so it is scrubbed at this boundary.
		o.details.stderr = redactText(o.details.stderr);
		o.details.durationMs = Date.now() - o.startAt;
		o.log?.(
			"ask-end",
			{ exitCode: outcome.exitCode, aborted: outcome.aborted, timedOut: outcome.timedOut, empty: !out.trim(), background: o.background, durationMs: o.details.durationMs, conversationId: o.details.conversationId },
			outcome.exitCode !== 0 || outcome.aborted || outcome.timedOut || !out.trim() ? "warn" : "info",
		);

		if (!o.isContinuation && !o.details.conversationId && snapshot) {
			for (let attempt = 0; attempt < DISCOVERY_POLL_ATTEMPTS; attempt++) {
				const found = newConversationId(CONVERSATIONS_DIR, snapshot);
				if (found) {
					o.details.conversationId = found;
					break;
				}
				await sleep(DISCOVERY_POLL_MS);
			}
		}

		return { ...outcome, answerText: out.trim() };
	} finally {
		if (statusInterval) clearInterval(statusInterval);
		// Belt and braces: cleanup() already releases on close/error; this
		// covers paths that never reached the process (sync spawn throw).
		releaseBridge();
	}
}

/**
 * Builds the model/user-facing answer text for every terminal outcome.
 * Pure except the empty-output marker it stamps on details. Blocking and
 * background share it so both surfaces read identically.
 */
function shapeFinalText(details: AgyDetails, outcome: AgyOutcome, timeoutMin: number): string {
	const text = outcome.answerText;

	if (outcome.aborted) {
		return text ? `agy was aborted. Partial output:\n\n${text}` : "agy was aborted before producing output.";
	}

	if (outcome.timedOut) {
		const note = `agy exceeded the ${timeoutMin}m timeout and was killed`;
		return text ? `${text}\n\n[${note}]` : note;
	}

	if (outcome.exitCode !== 0) {
		// stderr can carry auth material; the note is chat-visible.
		const stderr = redactText(details.stderr.trim());
		const note = stderr
			? `agy exited with status ${outcome.exitCode}: ${stderr}`
			: `agy exited with status ${outcome.exitCode}`;
		return text ? `${text}\n\n[${note}]` : note;
	}

	// Exit 0 with nothing on stdout is still a failure for the
	// delegator: headless agy auto-denies a permission-gated tool call
	// (e.g. the command gate in plan mode), prints the reason only to
	// stderr, and ends cleanly. Falling through to the success path here
	// returned just the conversation footer, which read as an empty
	// success (silent-failure bug found 2026-09-25).
	if (!text) {
		details.empty = true;
		const stderr = redactText(details.stderr.trim());
		const note = [
			"agy exited cleanly but produced no output.",
			stderr ? `stderr: ${stderr}` : null,
			"Common cause: a tool call needed a permission that headless mode cannot prompt for (typically the command gate in plan mode), so it was auto-denied and the turn ended with no answer. Recovery: retry in plan mode with all needed content inlined in the prompt - plan runs cannot fetch it, commands are denied. Or rerun outside plan mode with skipPermissions, or add your own permissions.allow rules in ~/.gemini/antigravity-cli/settings.json.",
		]
			.filter(Boolean)
			.join(" ");
		return note;
	}

	const footer = details.conversationId
		? `\n\n[agy conversationId: ${details.conversationId} - pass as conversationId to continue this conversation]`
		: "";
	return text + footer;
}

// --- Registration ----------------------------------------------------------

/** Register the AskAntigravity tool. Call once from the extension entry.
 *  `entries` is the merged live+overlay catalog discovered at load. */
export async function registerAskAntigravityTool(
	pi: ExtensionAPI,
	entries: ModelEntry[],
	/** Daily file log sink (src/daily-log.ts). Records lifecycle, never
	 *  prompt text. Level matches DailyLogger: debug is the AGY_DEBUG-only
	 *  verbose tier; info/warn/error always land. */
	log?: (event: string, data?: unknown, level?: "debug" | "info" | "warn" | "error") => void,
	getGateUnavailable?: () => string | undefined,
	/** Tool coverage latched at gate staging; defaults to live config. */
	getGateTools?: () => "changes" | "all",
): Promise<void> {
	// Orphan sweep for the plan-mode reviewer agents (SIGKILL can skip the
	// run's finally): same pid-marker doctrine as the web delegates.
	try {
		sweepStaleWebAgents(askAgentsRoot(), Date.now(), ASK_AGENT_PREFIX);
	} catch {
		// a sweep failure must never block registration
	}

	// --- Background-run state (one set per registration/load) ----------------
	// Pi wipes module state on /new, /resume, /fork and /reload: an in-flight
	// background run is killed and its result is never delivered. Accepted
	// trade-off, same as the standalone pi-ask-antigravity extension.
	const registry = new BackgroundRunRegistry({ toolName: "ask-antigravity" });
	const kills = new Map<string, () => void>();
	// Staged-artifact cleanup (contextFile + reviewer agent dir), keyed by run:
	// the session_shutdown backstop runs these when a hard exit would skip the
	// close-path cleanup.
	const cleanups = new Map<string, () => void>();
	// One run per conversationId at a time: two runs resuming the same
	// conversation interleave their turns inside agy's SQLite state.
	const busyHandles = new Set<string>();
	// The child closed but the answer is not settled yet (discovery +
	// classification): a stop in this window must refuse instead of settling
	// failed and discarding a computed answer.
	const finishing = new Set<string>();
	// The wake is chat-visible and persisted: run it through the bridge's
	// secret redactor like every other reassembled-output boundary.
	const sendWake = createWakeSender(pi, {
		customType: "ask-antigravity-result",
		isDisposed: () => registry.isDisposed(),
		redact: redactText,
	});
	const stopBackground = createStopHandler(registry, {
		kill: (run) => kills.get(run.runId)?.(),
		onStopped: (run) =>
			sendWake({
				toolLabel: "agy",
				runId: run.runId,
				ok: false,
				elapsedS: Math.round((Date.now() - run.startedAt) / 1000),
				error: "stopped via /agy-stop",
			}),
		// The guard keeps /agy-stop from discarding an answer that already
		// finished computing and is riding discovery to its wake.
		guard: (run) =>
			finishing.has(run.runId) ? `Run ${run.runId} already finished; its result is being delivered.` : null,
	});
	pi.on("session_shutdown", () => {
		// Latch first so close-handler wakes stay silent, then kill children,
		// then sweep staged artifacts (a hard exit would skip the close path).
		for (const run of registry.dispose()) kills.get(run.runId)?.();
		for (const fn of cleanups.values()) fn();
		cleanups.clear();
		kills.clear();
	});
	pi.registerCommand("agy-stop", {
		description: "Stop a background AskAntigravity run (id prefix, or the only running one). Usage: /agy-stop [runId]",
		handler: async (args, ctx) => {
			const message = await stopBackground(args ?? "");
			if (ctx.hasUI) ctx.ui.notify(message, "info");
		},
	});

	/** Fire-and-forget background run: registry slot, detached agy, wake on
	 *  settle. Mirrors the standalone pi-ask-antigravity extension call for
	 *  call; only the suppression window and the redaction are bridge-local. */
	const startBackgroundRun = (o: {
		summary: string;
		binary: string;
		args: string[];
		workdir: string;
		timeoutMin: number;
		startAt: number;
		details: AgyDetails;
		contextFile: string | null;
		reviewerAgent: { name: string; dir: string } | null;
		modelLabel: string;
		isContinuation: boolean;
		snapshot: ReturnType<typeof snapshotConversations> | null;
		conversationId?: string;
	}): AskToolResult => {
		const cleanupStaging = () => {
			// Both staged artifacts must outlive the execute() return in
			// background mode: agy reads them mid-run.
			if (o.contextFile) {
				try {
					fs.unlinkSync(o.contextFile);
				} catch {}
			}
			if (o.reviewerAgent) {
				try {
					fs.rmSync(o.reviewerAgent.dir, { recursive: true, force: true });
				} catch {}
			}
		};
		registry.sweep();
		if (o.conversationId && busyHandles.has(o.conversationId)) {
			cleanupStaging();
			return {
				content: [
					{
						type: "text",
						text: `background refused: conversation ${o.conversationId} already has a background run. Wait for its wake message, or use blocking mode.`,
					},
				],
				details: { ...o.details, refused: true },
			};
		}
		if (o.conversationId) busyHandles.add(o.conversationId);
		let run;
		try {
			run = registry.start(summarizePrompt(o.summary));
		} catch (err) {
			if (o.conversationId) busyHandles.delete(o.conversationId);
			cleanupStaging();
			const msg = err instanceof Error ? err.message : String(err);
			return {
				content: [
					{
						type: "text",
						text: `background refused: ${msg}. Use blocking (omit background) or free a slot with /agy-stop.`,
					},
				],
				details: { ...o.details, refused: true },
			};
		}
		const runId = run.runId;
		cleanups.set(runId, cleanupStaging);
		log?.(
			"ask-start",
			{ model: o.details.resolvedModel, thinking: o.details.thinking, mode: o.details.mode, digest: o.details.digest, continue: o.isContinuation, timeoutMin: o.timeoutMin, background: true },
			"info",
		);
		void runAgyProcess({
			binary: o.binary,
			args: o.args,
			cwd: o.workdir,
			timeoutMin: o.timeoutMin,
			startAt: o.startAt,
			details: o.details,
			isContinuation: o.isContinuation,
			snapshot: o.snapshot,
			background: true,
			registerKill: (kill) => {
				kills.set(runId, kill);
			},
			onClose: () => finishing.add(runId),
			log,
		})
			.then((outcome) => {
				kills.delete(runId);
				const finalText = shapeFinalText(o.details, outcome, o.timeoutMin);
				const elapsedS = Math.round((Date.now() - o.startAt) / 1000);
				const handle = o.details.conversationId ? `conversationId=${o.details.conversationId}` : undefined;
				const failed = outcome.timedOut || outcome.exitCode !== 0 || !outcome.answerText;
				// The settle latch makes /agy-stop and shutdown win races
				// against this handler: a false return means their wake went out.
				const settled = registry.settle(runId, {
					status: failed ? "failed" : "done",
					output: finalText,
					handle,
					error: outcome.timedOut
						? `timeout after ${o.timeoutMin}m`
						: outcome.exitCode !== 0
							? `exit status ${outcome.exitCode}`
							: !outcome.answerText
								? "agy exited cleanly but produced no output"
								: undefined,
				});
				if (!settled) return;
				if (outcome.timedOut) {
					const partial = outcome.answerText
						? ` Partial output: ${redactText(outcome.answerText).slice(0, 400)}`
						: "";
					sendWake({ toolLabel: "agy", runId, ok: false, elapsedS, error: `timeout after ${o.timeoutMin}m.${partial}`, handle });
				} else if (outcome.exitCode !== 0) {
					// stderr can carry auth material; the reason is chat-visible.
					const reason = redactText(o.details.stderr.trim()).slice(0, 400) || `exit status ${outcome.exitCode}`;
					sendWake({ toolLabel: "agy", runId, ok: false, elapsedS, error: reason, handle });
				} else if (!outcome.answerText) {
					sendWake({ toolLabel: "agy", runId, ok: false, elapsedS, error: "agy exited cleanly but produced no output (headless auto-deny?)", handle });
				} else {
					sendWake({ toolLabel: "agy", runId, ok: true, elapsedS, handle }, finalText);
				}
			})
			.catch((err) => {
				kills.delete(runId);
				const msg = err instanceof Error ? err.message : String(err);
				// Settle first: an /agy-stop that won the race owns the wake.
				const settled = registry.settle(runId, { status: "failed", error: msg });
				if (!settled) return;
				sendWake({ toolLabel: "agy", runId, ok: false, error: `failed to run agy: ${msg}` });
			})
			.finally(() => {
				cleanups.delete(runId);
				finishing.delete(runId);
				cleanupStaging();
				if (o.conversationId) busyHandles.delete(o.conversationId);
			});
		return {
			content: [
				{
					type: "text",
					text: `Background run ${runId} started (model=${o.modelLabel}). The result arrives as a message when agy finishes; the resume handle (conversationId) comes with it when agy reports one. Do not poll. Continue with other work or end the turn.`,
				},
			],
			details: { ...o.details },
		};
	};

	pi.registerTool({
		name: "AskAntigravity",
		label: "Ask Antigravity",
		description: AGY_DESCRIPTION,
		parameters: Type.Object({
			prompt: Type.String({
				description:
					"Self-contained task for agy. Include all context agy needs; it cannot see this conversation.",
			}),
			cwd: Type.Optional(
				Type.String({
					description: "Absolute workspace path agy runs in. Defaults to the current project root.",
				}),
			),
			model: Type.Optional(
				Type.String({
					description:
						"Model alias or exact id. Omit for the configured default (gemini-helium, fast all-rounder). Gemini lines: 'gemini-helium' (default), 'gemini-4-hydrogen' (previous line), 'gemini-4-neon' (more capable), 'gemini-4-carbon' (most capable). Tier via suffix: 'gemini-helium-xhigh'. Legacy 'flash'/'pro' resolve to the deprecated 3.x era.",
				}),
			),
			thinking: Type.Optional(
				Type.String({
					description:
						"Thinking level (= agy effort tier). pi vocabulary: minimal|low|medium|high|xhigh|max; passes through when the target model lists the tier (the Gemini 4 line ships xhigh) and clamps to the nearest tier below otherwise. Overrides a tier embedded in `model`. Omit for the configured default.",
				}),
			),
			effort: Type.Optional(
				Type.String({
					description:
						"Alias for `thinking` (agy's own name for the same knob). Pass ONE of the two; different values on both is an error.",
				}),
			),
			mode: Type.Optional(
				Type.Union([Type.Literal("plan"), Type.Literal("accept-edits")], {
					description:
						"agy execution mode. 'plan' = plan-shaped run: the CLI does not enforce review-only (see the tool description); the staged reviewer agent's toolset omits file-editing tools as a damper. 'accept-edits' = agy applies edits. Omit to follow the configured default (plan when config mode is plan, else accept-edits).",
				}),
			),
			digest: Type.Optional(
				Type.Boolean({
					description:
						"Request compact digests instead of full file contents. Defaults on for plan, off for accept-edits.",
				}),
			),
			conversationId: Type.Optional(
				Type.String({
					description:
						"Omit for a one-shot. To CONTINUE a previous agy conversation, pass the conversationId returned in that call's details.",
				}),
			),
			timeoutMinutes: Type.Optional(
				Type.Number({ description: `Hard cap on the agy run in minutes. Default ${DEFAULT_TIMEOUT_MIN}. Fractional minutes allowed; must be above 0 and at most ${MAX_TIMEOUT_MINUTES}. The prompt carries a matching [TIME BUDGET] notice.` }),
			),
			includeContext: Type.Optional(
				Type.Boolean({
					description:
						"When true, export the current pi conversation (resolved, as markdown) to a temp file inside the workspace and tell agy to read it first. Default false (isolated one-shot). Opt in only when the user explicitly wants agy to see the full conversation; it costs agy tokens to read.",
				}),
			),
			background: Type.Optional(
				Type.Boolean({
					description: backgroundFlagText("conversationId"),
					default: false,
				}),
			),
		}),
		renderCall(args, theme, _context) {
			// Show RESOLVED model/thinking/mode (config defaults applied) so the
			// row identifies what will actually run, not just explicit args.
			const cfg = loadConfig();
			const requestedModel = (args.model as string | undefined)?.trim() || cfg.defaultModel;
			const thinkingArg = (args.thinking as string | undefined) ?? (args.effort as string | undefined);
			const resolved =
				resolveAgyModel(
					requestedModel,
					entries,
					cfg.defaultThinking,
					thinkingArg ? toAgyEffort(thinkingArg as ThinkingLevel, AGY_EFFORT_ORDER) : undefined,
				) ?? { model: requestedModel };
			const thinking: ThinkingTier = resolved.effort ?? cfg.defaultThinking;
			// Same default rule as execute: plan when the configured mode is
			// plan, so the row always names what will actually run.
			const mode: AgyMode =
				(args.mode as AgyMode | undefined) ?? (cfg.mode === "plan" ? "plan" : "accept-edits");
			const useDigest = typeof args.digest === "boolean" ? args.digest : mode === "plan";
			const isContinue =
				typeof args.conversationId === "string" && CONV_ID_RE.test(args.conversationId);

			const tags: string[] = [`model=${resolved.model}`, `thinking=${thinking}`];
			if (mode !== "accept-edits") tags.push(`mode=${mode}`);
			if (useDigest) tags.push("digest");
			if (isContinue) tags.push("continue");
			if (args.includeContext) tags.push("context=full");
			if (args.background) tags.push("bg");

			let text = theme.fg("success", theme.bold("AskAntigravity "));
			text += `${theme.fg("accent", `[${tags.join(", ")}]`)} `;

			const prompt = String(args.prompt ?? "");
			const truncated = prompt.length > PREVIEW_MAX_CHARS ? prompt.slice(0, PREVIEW_MAX_CHARS) : prompt;
			const lines = truncated.split("\n").slice(0, PREVIEW_MAX_LINES);
			text += theme.fg("muted", `"${lines.join("\n")}"`);
			if (prompt.length > PREVIEW_MAX_CHARS || prompt.split("\n").length > PREVIEW_MAX_LINES) {
				text += theme.fg("dim", " …");
			}
			return new Text(text, 0, 0);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			const d = result.details as AgyDetails | undefined;
			if (isPartial) {
				const status = result.content[0]?.type === "text" ? result.content[0].text : "working...";
				return new Text(theme.fg("success", "◉ AskAntigravity ") + theme.fg("muted", status), 0, 0);
			}

			const body = result.content[0]?.type === "text" ? result.content[0].text : "";
			const errored =
			!!d?.refused || d?.exitCode !== 0 || !!d?.aborted || !!d?.timedOut || !!d?.empty;

			let text = errored
				? theme.fg("error", "✗ AskAntigravity error")
				: theme.fg("success", "✓ AskAntigravity");

			const rTags: string[] = [];
			if (d?.resolvedModel || d?.model) rTags.push(`model=${d?.resolvedModel ?? d?.model}`);
			if (d?.thinking) rTags.push(`thinking=${d.thinking}`);
			if (d?.mode && d.mode !== "accept-edits") rTags.push(`mode=${d.mode}`);
			if (d?.includeContext) rTags.push("context=full");
			if (rTags.length) text += ` ${theme.fg("accent", `[${rTags.join(", ")}]`)}`;
			if (d?.durationMs) text += ` ${theme.fg("dim", `${(d.durationMs / 1000).toFixed(1)}s`)}`;

			if (expanded) {
				if (body) text += `\n${theme.fg("toolOutput", body)}`;
			} else {
				const truncated = body.length > PREVIEW_MAX_CHARS ? body.slice(0, PREVIEW_MAX_CHARS) : body;
				const lines = truncated.split("\n").slice(0, PREVIEW_MAX_LINES);
				if (lines.length) text += `\n${theme.fg("toolOutput", lines.join("\n"))}`;
				if (body.length > PREVIEW_MAX_CHARS || body.split("\n").length > PREVIEW_MAX_LINES) {
					text += `\n${theme.fg("dim", `… (${context.keyHint("app.tools.expand", "to expand")})`)}`;
				}
			}
			return new Text(text, 0, 0);
		},
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			// Circular-delegation guard: refuse if already running through the
			// antigravity provider.
			if (ctx.model?.provider === "antigravity" || ctx.model?.provider === "agy") {
				return {
					content: [
						{
							type: "text",
							text: "Error: AskAntigravity cannot be used when the active provider is already antigravity - you're already running through it.",
						},
					],
					details: emptyDetails(),
				};
			}

			const config = loadConfig();
			// readOnly refusal (fail-closed): the kill switch covers this tool too.
			// It must not be bypassable with an explicit mode param: the CLI has no
			// review-only enforcement (upstream google-antigravity/antigravity-cli
			// #1181), so a plan-labeled run here is not read-only.
			if (config.readOnly) {
				return {
					content: [
						{
							type: "text",
							text: 'readOnly is on: AskAntigravity is refused (fail-closed; the agy CLI has no review-only enforcement, google-antigravity/antigravity-cli#1181). Run /agy readonly off to use this tool.',
						},
					],
					details: emptyDetails(),
				};
			}
			// Provider-parity gate wiring: the delegated spawn must ride the staged gate (driver.ts adds it to every turn) or AskAntigravity is an ungated spawn path around it; gateHooksStaged implies a live listener (a failed listener never stages).
			const gateWanted =
				resolveGateMode(config.approvals.gateMode, detectPermissionGateExtensions()) !== "off";
			const gateProblem = getGateUnavailable?.();
			if (gateWanted && (gateProblem || !gateHooksStaged())) {
				const detail = gateProblem
					? `${gateProblem}. Check /agy doctor; if the problem persists, set approvals.gateMode to off.`
					: "Restart pi and check /agy doctor; if the problem persists, set approvals.gateMode to off.";
				return {
					content: [
						{
							type: "text",
							text: `Error: the approval gate is required but not staged for this session, so a delegated agy run would bypass it. ${detail}`,
						},
					],
					details: emptyDetails(),
				};
			}
			// gateTools "all" parks every native call, including reads; a consult
			// without a streaming antigravity turn has no approval surface, so it
			// would fail on its first tool. Refuse instead of degrading.
			if (gateWanted && (getGateTools?.() ?? config.approvals.gateTools) === "all") {
				return {
					content: [
						{
							type: "text",
							text: "Error: approvals.gateTools is \"all\", so a delegated run's every native tool call must reach a pi-side approval, which AskAntigravity cannot provide. Set approvals.gateTools to \"changes\" (or /agy settings: Check every tool call off) or run the work in an antigravity turn.",
						},
					],
					details: emptyDetails(),
				};
			}
			const requestedModel = (params.model as string | undefined) ?? config.defaultModel;
			if (typeof params.model === "string" && params.model.trim().startsWith("-")) {
				return {
					content: [
						{
							type: "text",
							text: `model value "${params.model}" starts with "-" - not a valid model id.`,
						},
					],
					details: emptyDetails(requestedModel),
				};
			}
			if (
				typeof params.thinking === "string" &&
				typeof params.effort === "string" &&
				params.thinking !== params.effort
			) {
				return {
					content: [
						{
							type: "text",
							text: "thinking and effort are synonyms for the same knob - pass one, not both with different values.",
						},
					],
					details: emptyDetails(requestedModel),
				};
			}
			const thinkingArg = (params.thinking as string | undefined) ?? (params.effort as string | undefined);
			const preferredTier = thinkingArg
				? toAgyEffort(thinkingArg as ThinkingLevel, AGY_EFFORT_ORDER)
				: undefined;
			const resolved =
				resolveAgyModel(requestedModel, entries, config.defaultThinking, preferredTier) ?? {
					model: requestedModel,
				};

			const start = Date.now();
			const cwd = params.cwd || ctx.cwd || process.cwd();
			try {
				const stat = fs.statSync(cwd);
				if (!stat.isDirectory()) {
					return {
						content: [{ type: "text", text: `cwd is not a directory: ${cwd}` }],
						details: emptyDetails(requestedModel, resolved.model),
					};
				}
			} catch {
				return {
					content: [{ type: "text", text: `cwd does not exist: ${cwd}` }],
					details: emptyDetails(requestedModel, resolved.model),
				};
			}

			const timeoutMin = params.timeoutMinutes ?? DEFAULT_TIMEOUT_MIN;
			if (!(timeoutMin > 0 && Number.isFinite(timeoutMin) && timeoutMin <= MAX_TIMEOUT_MINUTES)) {
				// timeoutMinutes: 0 would arm runProcess's watchdog with a 0ms
				// timeout (Node clamps to 1ms) and kill the peer instantly.
				return {
					content: [{ type: "text", text: `timeoutMinutes must be a positive number of minutes up to ${MAX_TIMEOUT_MINUTES} (for example 0.5 for 30 seconds).` }],
					details: emptyDetails(requestedModel, resolved.model),
				};
			}

			const rawConvId = params.conversationId;
			const isContinuation =
				typeof rawConvId === "string" && rawConvId.length > 0 && CONV_ID_RE.test(rawConvId);
			const snapshot = isContinuation ? null : snapshotConversations(CONVERSATIONS_DIR);

			const mode: AgyMode =
				(params.mode as AgyMode | undefined) ?? (config.mode === "plan" ? "plan" : "accept-edits");
			// Plan runs stage a restricted reviewer agent: its tools list has NO
			// file-editing tool, a toolset-level damper on edits (the prompt
			// guard alone was observed failing once - a sub-agent still edited
			// files; the CLI itself does not enforce review-only, upstream
			// #1181).
			// Staging failure degrades to the legacy fallback: no agent, no skip
			// flag, the stricter command-forbidding guard.
			let reviewerAgent: { name: string; dir: string } | null = null;
			if (mode === "plan") {
				try {
					reviewerAgent = stageReviewerAgent(askAgentsRoot());
				} catch {
					reviewerAgent = null;
				}
			}
			const useDigest: boolean =
				typeof params.digest === "boolean" ? params.digest : mode === "plan";
			// Budget notice into the prompt BEFORE buildFinalPrompt: the plan-mode
			// guard banners must stay the final text (last-read recency), so the
			// notice can't go after them. The builder itself stays notice-free so
			// callers can't double-wrap.
			const budget = buildTimeBudgetNotice(timeoutMin * 60_000);
			const finalPrompt: string = buildFinalPrompt(
				budget ? `${params.prompt}\n\n${budget}` : params.prompt,
				mode,
				useDigest,
				reviewerAgent !== null,
			);

			// Opt-in full-context export (isolated stays the default).
			let contextFile: string | null = null;
			if (params.includeContext) {
				try {
					const { messages } = buildSessionContext(ctx.sessionManager.getBranch());
					if (messages.length) {
						const md = renderAgentMessagesMarkdown(messages);
						const ctxDir = askContextDir();
						fs.mkdirSync(ctxDir, { recursive: true });
						contextFile = path.join(
							ctxDir,
							`.ask-context-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.md`,
						);
						fs.writeFileSync(contextFile, md, { mode: 0o600 });
					}
				} catch {
					contextFile = null;
				}
			}
			const effectivePrompt = contextFile
				? `The full pi conversation context (as markdown) is at: ${contextFile}\nRead that file first for context, then do the task below.\n\n---\n\n${finalPrompt}`
				: finalPrompt;

			log?.(
				"ask-start",
				{ model: resolved.model, thinking: resolved.effort ?? config.defaultThinking, mode, digest: useDigest, continue: isContinuation, timeoutMin, background: false },
				"info",
			);
			// Build argv via the shared peer adapter (see buildAgyArgs there for
			// the flag-order contract and the fail-closed plan-run rules). The
			// bridge's permissions gate is truthy (`!== false`), so an unset
			// config counts as enabled - same knob as the provider.
			const args = buildAgyArgs({
				cwd,
				resolved,
				mode,
				reviewerAgentName: reviewerAgent?.name ?? null,
				skipPermissions: config.skipPermissions !== false,
				conversationId: isContinuation ? (rawConvId as string) : null,
				timeoutMinutes: timeoutMin,
				addDirs: [
					...(contextFile ? [askContextDir()] : []),
					...(gateWanted ? [bridgeMcpConfigDir()] : []),
				],
				extraArgs: extraArgs(),
				prompt: effectivePrompt,
			});

			const details: AgyDetails = {
				model: requestedModel,
				resolvedModel: resolved.model,
				thinking: resolved.effort ?? config.defaultThinking,
				mode,
				digest: useDigest,
				conversationId: isContinuation ? (rawConvId as string) : null,
				includeContext: contextFile !== null,
				exitCode: 0,
				aborted: false,
				timedOut: false,
				durationMs: 0,
				stderr: "",
			};

			const binary = process.env.AGY_BIN || "agy";

			const cleanupStaging = () => {
				if (contextFile) {
					try {
						fs.unlinkSync(contextFile);
					} catch {}
				}
				if (reviewerAgent) {
					try {
						fs.rmSync(reviewerAgent.dir, { recursive: true, force: true });
					} catch {}
				}
			};

			// Background: hand the run to the registry and return at once. The
			// result travels back through sendMessage (wake), not this call.
			if (params.background) {
				if (ctx.mode === "print" || ctx.mode === "json") {
					cleanupStaging();
					return {
						content: [
							{
								type: "text",
								text: "background is not available in print/json mode: the process exits before the result message can arrive. Call again without background.",
							},
						],
						details: { ...details, refused: true },
					};
				}
				return startBackgroundRun({
					summary: params.prompt,
					binary,
					args,
					workdir: cwd,
					timeoutMin,
					startAt: start,
					details,
					contextFile,
					reviewerAgent,
					modelLabel: resolved.model ?? requestedModel,
					isContinuation,
					snapshot,
					conversationId: isContinuation ? (rawConvId as string) : undefined,
				});
			}

			// One run per conversationId at a time, blocking included: a blocking
			// resume and a background resume of the same conversation would
			// interleave turns inside agy's session state. Declared out here so
			// the finally can see it; set only when THIS call takes the lock.
			let lockAcquired = false;
			try {
				if (isContinuation && busyHandles.has(rawConvId as string)) {
					cleanupStaging();
					return {
						content: [
							{
								type: "text",
								text: `conversation ${rawConvId} already has a run in flight. Wait for its result; if it is a background run, /agy-stop can stop it.`,
							},
						],
						details: emptyDetails(requestedModel, resolved.model),
					};
				}
				lockAcquired = isContinuation;
				if (lockAcquired) busyHandles.add(rawConvId as string);

				const outcome = await runAgyProcess({
					binary,
					args,
					cwd,
					timeoutMin,
					startAt: start,
					details,
					isContinuation,
					snapshot,
					background: false,
					signal,
					onPartial: onUpdate
						? (text) => {
								onUpdate({
									content: [{ type: "text", text }],
									details: { ...details, durationMs: Date.now() - start },
								});
							}
						: undefined,
					log,
				});

				const finalText = shapeFinalText(details, outcome, timeoutMin);

				if (outcome.aborted || outcome.timedOut || outcome.exitCode !== 0) {
					return { content: [{ type: "text", text: finalText }], details };
				}

				// Exit 0 with no output keeps its dedicated failure result
				// (headless auto-deny); see shapeFinalText for the note.
				if (!outcome.answerText) {
					return { content: [{ type: "text", text: finalText }], details };
				}

				// Clear the last partial status line (claude-bridge idiom) so the
				// running-tail preview doesn't linger under the final answer.
				onUpdate?.({
					content: [{ type: "text", text: "" }],
					details: { ...details },
				});

				return {
					content: [{ type: "text", text: finalText }],
					details,
				};
			} catch (err) {
				details.durationMs = Date.now() - start;
				const msg = err instanceof Error ? err.message : String(err);
				log?.("ask-fail", { error: msg, durationMs: details.durationMs }, "error");
				return { content: [{ type: "text", text: `failed to run agy: ${msg}` }], details };
			} finally {
				if (lockAcquired) busyHandles.delete(rawConvId as string);
				cleanupStaging();
			}
		},
	});
}

// --- Full-context export (opt-in includeContext) --------------------------
// NOTE: duplicated per pi-ask-* / bridge package (each is self-contained).
// Duck-typed over role/content to tolerate AgentMessage's union + custom types.

// Tool-call inputs and tool-result bodies are clamped so the exported
// transcript stays reviewable; the agent can re-read any source file by path.
// User/assistant prose is kept in full (that IS the conversation).
const CONTEXT_BLOCK_MAX_CHARS = 2000;

function clampBlock(text: unknown, limit = CONTEXT_BLOCK_MAX_CHARS): string {
	const t = String(text ?? "");
	return t.length > limit ? `${t.slice(0, limit)}\n…[truncated, ${t.length - limit} more chars]` : t;
}

/** Render resolved pi AgentMessages to a readable markdown transcript.
 *  Pure: no IO. Caller writes the returned string to a temp file. */
function renderAgentMessagesMarkdown(messages: readonly unknown[]): string {
	const lines: string[] = [
		"# Pi conversation context",
		"",
		`_Exported for full-context delegation. ${messages.length} message(s)._`,
		"",
	];
	for (const raw of messages) {
		const m = raw as { role?: string; content?: unknown };
		const role = m.role ?? "message";
		const content = m.content;
		if (role === "assistant") {
			const blocks = (Array.isArray(content) ? content : []) as ReadonlyArray<{
				type: string;
				text?: string;
				name?: string;
				input?: unknown;
			}>;
			const text = blocks
				.filter((b) => b.type === "text")
				.map((b) => b.text ?? "")
				.join("\n");
			if (text.trim()) lines.push("## Assistant", "", text, "");
			for (const b of blocks) {
				if (b.type === "toolCall" || b.type === "tool_use") {
					const input = clampBlock(
						typeof b.input === "string" ? b.input : JSON.stringify(b.input ?? ""),
						500,
					);
					lines.push(`> tool call: ${b.name ?? "(unknown)"}(${input})`, "");
				}
			}
		} else if (role === "toolResult" || role === "tool_result" || role === "tool") {
			const text = contentText(content as any);
			if (text.trim()) lines.push("## Tool result", "", clampBlock(text), "");
		} else {
			const text = contentText(content as any);
			if (text.trim()) lines.push(`## ${role}`, "", clampBlock(text), "");
		}
	}
	return lines.join("\n");
}

/** Centralized scratch dir for full-context exports (see src/config.ts
 *  extensionsDataDir). */
function askContextDir(): string {
	return extensionsDataDir();
}

interface AgyDetails {
	model: string | null;
	resolvedModel: string | null;
	thinking: ThinkingTier | null;
	mode: AgyMode;
	digest: boolean;
	conversationId: string | null;
	includeContext: boolean;
	exitCode: number;
	aborted: boolean;
	timedOut: boolean;
	// Exit 0 with no answer on stdout (the empty-output failure branch).
	// renderResult flips to the error glyph on it.
	empty?: boolean;
	// The call was refused before any spawn (validation, lock, cap, kill
	// switch). renderResult flips to the error glyph on it.
	refused?: boolean;
	durationMs: number;
	stderr: string;
}

function emptyDetails(
	model: string | null = null,
	resolvedModel: string | null = null,
	thinking: ThinkingTier | null = null,
	includeContext: boolean = false,
): AgyDetails {
	return {
		model,
		resolvedModel,
		thinking,
		mode: "accept-edits",
		digest: false,
		includeContext,
		conversationId: null,
		exitCode: 0,
		aborted: false,
		timedOut: false,
		durationMs: 0,
		stderr: "",
		// Every emptyDetails caller is a refusal path.
		refused: true,
	};
}
