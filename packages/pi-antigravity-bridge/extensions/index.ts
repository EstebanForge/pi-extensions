// pi-antigravity-bridge - extension entry point.
//
// Registers Gemini (via the agy CLI) as a pi model provider so it shows up in
// the /model picker as antigravity/gemini-*. When selected, pi routes each turn
// through streamSimple, which feeds the persistent stream-json driver process
// and streams the agent text back into pi's TUI.
//
// Architectural wall (cannot be worked around - see PLAN.md):
//   agy runs its OWN closed tool loop against --add-dir. pi's read/write/edit/
//   bash tools never fire. Tool activity is surfaced as thinking events
//   ("[agy tool: editing foo.ts]") for visibility, but the edits already landed
//   on disk and pi's inline diff review does not engage.
//
// /agy command: full runtime config surface (engine, mode, permissions,
// bridge tools, model, thinking, digest, system prompt) plus doctor,
// authentication instructions, patch-cleanup, and session clear. Config persists to
// <agentDir>/antigravity-bridge/config.json so toggles survive restarts.

import { createHash } from "node:crypto";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionUIContext,
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { DIALOG_OPTIONS, DialogMenu, dialogBlocked, type DialogRow } from "@estebanforge/pi-tui-dialogs";
import { warnToastText } from "../src/warn-toast.ts";
import {
	entriesFromRaw,
	FALLBACK_MODELS,
	loadModelCatalogRaw,
	toPiModel,
	type AgyModelEntry,
} from "../src/models.ts";
import { canForkSession, planForkRecord, type SessionStore } from "../src/sessions.ts";
import {
	APPROVAL_PARK_MS,
	POLL_TOOL_NAME,
	ToolRoundTrips,
	WrapperReplay,
	formatActiveNativeToolStatus,
	createStreamSimple,
	defaultEscalateAfterMs,
	formatEscalatedAck,
	answerPoll,
	boundaryFingerprint,
	rotateSessionOnCompaction,
	sessionKey,
	type NativeDisplayEvent,
} from "../src/provider.ts";
import { SessionReplayImporter } from "../src/session-import.ts";
import { answerElicitationForm, type ElicitationUi } from "../src/elicitation-ui.ts";
import { handoffToast } from "../src/handoff-toast.ts";
import { hasAntigravityAuthMetadata } from "../src/auth-state.ts";
import { collectNativeFileOps } from "../src/native-fileops.ts";
import {
	FAIL_REASON_AGENT_END,
	isRoutinePreemptError,
	preemptParkedTurnForCompaction,
	preemptParkedTurnOnAgentEnd,
} from "../src/compaction-preempt.ts";
import { PollRunFolder, type PollRunData } from "../src/poll-fold.ts";
import { formatToolDuration, parseShellOutput, SHELL_PREVIEW_LINES, tailShellOutput } from "../src/shell-display.ts";
import {
	DEDICATED_GATE_TOOLS,
	DEDICATED_ONLY_GATE_KINDS,
	GATE_TOOL_KINDS,
	createDedicatedGateTool,
	createShadowTool,
	findToolCollisions,
	stripMarkerFields,
	bashSettingsOptions,
	type AnyToolDefinition,
	type GateAllKind,
	type GatePolicy,
	type GateToolKind,
} from "../src/approval-gate.ts";
import { detectPermissionGateExtensions, resolveGateMode } from "../src/approval-detect.ts";
import { buildRoutingGroup, hookScriptSource, mergeHookGroupIntoAcpHome, removeGateHooks, routingGroupKey, routingHookScriptPath, stageGateHooks, sweepWorkspaceGateGroups } from "../src/approval-hook.ts";
import { activeCodemodePolicy, routingHookScriptSource, routingMatcher, type CodemodePolicyState } from "../src/codemode-policy.ts";
import { StreamDriver } from "../src/driver.ts";
import { AcpDriver } from "../src/acp/driver.ts";
import { IsolatedCompletionFactory } from "../src/isolated-completion.ts";
import { removeStagedAgyHome, stageAgyHome, sweepStagedAgyHomes, writeOwnBridgeEntry } from "../src/acp/home.ts";
import { cleanupManagedAcpInstall } from "../src/acp/setup.ts";
import { agyAuthenticationMessage } from "../src/agy-install.ts";
import { createAgySetupOffer } from "../src/agy-setup.ts";
import { ensureQueuedMessagesDefaults } from "../src/queued-messages.ts";
import type { TurnDriver, TurnOutcome } from "../src/driver-types.ts";
import { configPath, configWarningsMessage, loadConfig, logsDir, MAX_TURN_CAP_MIN, migrateStaleDigestDefault, parseCapMinutes, removeLegacyAcpBin, saveConfig, type AcpConfig, type AgyMode, type BridgeTools, type Engine, type GateConfig, type GateTools, type ThinkingTier } from "../src/config.ts";
import { agyMissingMessage, ENGINE_SETTINGS_ROW_ID, engineSettingsRow, isAgyInstalled, savedEngineMessage, shouldOfferEnginePicker, showEnginePicker } from "../src/engine-picker.ts";
import { agyVersionVerdict, agyUpdateMessage, checkAgyCliVersion, describeAgyVersionCheck, MIN_AGY_ACP_VERSION, MIN_AGY_VERSION, MIN_GEMINI_DIR_VERSION, probeGeminiDirFlag, resolveStreamHomeMode } from "../src/agy-version.ts";
import { isValidAgyAgentName, listAgyAgents } from "../src/agents.ts";
import { formatSubagentRoster, SubagentRoster } from "../src/subagent-roster.ts";
import { spawn } from "node:child_process";
import { fetchAgyQuota, formatAgyQuotaReport } from "../src/usage.ts";
import { fetchAgyAccount, formatAgyAccountLine, probeLoginStatus } from "../src/account.ts";
import { artifactOpenCommand, listAgyArtifacts } from "../src/artifacts.ts";
import { showArtifactsBrowser } from "../src/artifacts-ui.ts";
import { listAgyTasks, tailAgyTaskLog } from "../src/tasks.ts";
import { showTasksBrowser } from "../src/tasks-ui.ts";
import { agyConversationDir } from "../src/agy-paths.ts";
import { armBackgroundWatch, rearmPlansFromEntries, type BackgroundWatchEntry, type BackgroundWatchHandle } from "../src/background-watch.ts";
import { redactText } from "../src/redact.ts";
import { leanAgentBody, LEAN_AGENT_NAME, leanAgentWithSystemPrompt } from "../src/lean-agent.ts";
import { createDailyLogger, type DailyLogger } from "../src/daily-log.ts";
import { registerAskAntigravityTool, toolModelsFromRaw } from "../src/ask-tool.ts";
import { registerWebTools } from "../src/web-tools.ts";
import { bridgeMcpConfigDir, sweepStaleBridgeDirs, TOKEN_HEADER } from "../src/mcp-server.ts";
import {
	registerBridgeServer,
	healBridgeSuppression,
	sweepStaleBridgeServers,
} from "../src/mcp-registration.ts";
import {
	approvalHookScriptPath,
	bridgeRealm,
	liveSessionId,
	type BridgeEndpoint,
	type RealmSession,
} from "../src/runtime.ts";
import {
	ACTIVATE_SKILL_TOOL_NAME,
	activateSkillSchema,
	catalogSummary,
	findSkillByName,
	readSkillBody,
	scanSkills,
	type SkillLite,
} from "../src/skills.ts";
import { mapAgyToolToNative } from "../src/native-tools.ts";
import {
	CALL_TOOL_NAME,
	TOOL_INFO_TOOL_NAME,
	type McpToolDef,
	READ_ONLY_ANNOTATIONS,
	bridgeCallToolDef,
	bridgeToolInfoDef,
	bridgeCatalogSplit,
	bridgedPiTools,
	formatBridgeToolInfo,
	parseBridgeCallRequest,
} from "../src/bridge-catalog.ts";
import { DIRECT_TOOLS_FILE, readDirectTools, resolveDirectToolExtras } from "../src/direct-tools.ts";
import { Type } from "typebox";
import { patchStatus, restorePatch } from "../src/patch-cleanup.ts";
import { withDialogLock } from "../src/dialog-lock.ts";

function codemodePolicyFingerprint(state: CodemodePolicyState | null | undefined): string {
	return state ? `${routingMatcher(state)}\n${routingHookScriptSource(state)}` : "none";
}

function resolveAgyBinary(): string {
	return process.env.AGY_BIN || "agy";
}

export default async function (pi: ExtensionAPI): Promise<void> {
	// Per-factory UI reference so child session_shutdown never clears the
	// parent's UI context.
	let activeUi: ExtensionUIContext | null = null;
	ensureQueuedMessagesDefaults({ onlyIfDirExists: true });

	// Claim the AskAntigravity tool for this process. pi-ask-antigravity (if also
	// installed) checks this in-process flag OR the bridge's package.json on disk
	// and defers. See that extension's isBridgeInstalled().
	(globalThis as Record<symbol, unknown>)[Symbol.for("pi-antigravity-bridge:active")] = true;

	const binary = resolveAgyBinary();

	// Discover once at load. Failure is non-fatal: FALLBACK_MODELS keeps the
	// picker populated so the user gets a clear runtime error from agy rather
	// than an empty model list. /reload re-runs this and refreshes after an
	// `agy update`.
	// loadModelCatalogRaw serves a short-TTL cache (<agentDir>/antigravity-bridge/
	// models-cache.json) so reloads are instant and only re-spawn in the
	// background when stale. Derive both catalogs from the same raw text
	// (provider's slugified Gemini entries + the tool's family/version/tier
	// entries).
	const raw = await loadModelCatalogRaw(binary);
	const discovered = entriesFromRaw(raw);
	const toolModels = toolModelsFromRaw(raw);
	const usingFallback = discovered.length === 0;
	const entries: AgyModelEntry[] = usingFallback ? FALLBACK_MODELS : discovered;
	// Engine latched at load: /agy engine takes effect on the next pi start
	// (documented). Everything below resolves from THIS value - per-call
	// config reads would let a mid-session flip leave ToolRoundTrips,
	// kickIdle, and reentry pointing at the other engine (round-7 finding).
	const engine: Engine = loadConfig().engine;
	// Lean agent mode, LATCHED like the engine: the spawned agy process only
	// sees the flag at spawn (agent file + --agent), so every lean-dependent
	// surface (notes, catalog, session keys, the driver resolver) follows
	// this value, never a live config read. Changing it is restart-applies.
	const leanAgent = engine === "acp" && loadConfig().acp.leanAgentOptIn;
	// Engine switching requires a restart, so the catalog-time engine read is
	// authoritative for input advertising. Both engines accept images: ACP
	// rides native content blocks; stream-json stages user attachments to
	// temp files and the prompt points the model at them (prompt-images.ts).
	const modelInput: Array<"text" | "image"> = ["text", "image"];
	const models = entries.map((e) => toPiModel(e, modelInput));

	// failAll reasons the bridge treats as routine (turn end / shutdown
	// sweep), not faults. Shared by the emitters below and the mcpLog
	// classifier so the substring match cannot drift from the text.
	const FAIL_REASON_TURN_END = "antigravity turn ended with an unresolved pi tool call";
	const FAIL_REASON_SHUTDOWN = "antigravity session shut down";

	// Daily file log: every sink below feeds <configRoot>/extensions-data/
	// estebanforge/pi-antigravity-bridge/logs/<YYYY-MM-DD>.ndjson, where
	// configRoot is dirname(getAgentDir()) (see
	// src/daily-log.ts). Fire-and-forget, secrets redacted, old days pruned.
	// Support flow: "attach the last days' files from that dir".
	const fileLog = createDailyLogger({ dir: logsDir() });
	// Warn tier = user-facing: the default file log keeps ONLY errors (zero
	// routine disk traffic), so a warn that never reaches the UI is lost.
	// Every warn toasts here instead; AGY_DEBUG=1 restores the full file
	// trail. Event classification and the silent set live in warnToastText.
	// No UI (headless): warn text falls back to stderr.
	const rawFileLog = fileLog.log.bind(fileLog);
	fileLog.log = (event, data, level) => {
		rawFileLog(event, data, level);
		if (level !== "warn") return;
		const text = warnToastText(event, data);
		if (text === null) return;
		if (activeUi) activeUi.notify(text, "warning");
		else console.error(`[antigravity-bridge] ${text}`);
	};
	fileLog.log(
		"extension-load",
		{ engine, models: models.length, fallback: usingFallback, bridge: loadConfig().bridgeTools, askTool: loadConfig().askTool, webTools: loadConfig().webTools },
		"info",
	);

	const realm = bridgeRealm();
	const store = realm.store;
	// MCP bridge handle, declared early: the ACP engine reads the bridge port
	// at session/new / session/load time.
	let mcpHandle: BridgeEndpoint | null = null;
	let currentSessionManager: unknown;
	let lastConversationId: string | undefined;
	let realmSession: RealmSession | null = null;
	// Session-only visibility overrides; never change either application's MCP config.
	const hiddenBridgeTools = new Set<string>();
	const getBridgeTools = () => bridgedPiTools(pi.getAllTools(), pi.getActiveTools(), loadConfig().bridgeTools, hiddenBridgeTools, engine);
	// Staged gate hooks do not stop agy's own request_permission path, so when
	// true the ACP driver stops letting skipPermissions auto-allow it.
	let gateActive = false;
	// Set while a required approval gate is not staged; provider turns are
	// refused until the shadows are registered (fail closed).
	let gateUnavailable: string | undefined;
	// Track shadow names registered by this extension instance so /new, /resume,
	// and /fork re-running session_start do not flag our own tools as collisions.
	const registeredShadowTools = new Set<string>();
	let managedAcpCleanupRan = false;
	let legacyConfigCleanupRan = false;
	let digestMigrationRan = false;
	let legacyConfigCleanupFailed = false;
	let legacyEnvAcpWarningShown = false;
	let legacyFileAcpWarningShown = false;
	let agySetupOffer: (() => Promise<void>) | null = null;
	let agyMissingWarned = false;
	// --- Codemode native-tool routing policy (issue #86, extra rules #88) ---
	let codemodePolicyWarned = false;
	let codemodeStagingFailed = false;
	// The policy state whose routing hook was last merged into a staged ACP home
	// (undefined: none staged yet, or the last merge failed). The /agy doctor
	// reads this, never an un-staged guess.
	let stagedCodemodePolicy: CodemodePolicyState | undefined;
	// Whether this session was the one that latched the shared realm's policy, so
	// a second session starting or spawning never clears another session's state.
	let realmPolicyOwned = false;
	const desiredCodemodeState = (): CodemodePolicyState | undefined => {
		const cfg = loadConfig();
		if (engine !== "acp" || cfg.bridgeTools !== "codemode" || cfg.codemodeNativeTools !== "deny" || leanAgent) {
			return undefined;
		}
		let active: string[];
		try {
			active = pi.getActiveTools();
		} catch {
			return undefined;
		}
		return activeCodemodePolicy(active, { rules: cfg.codemodeNativeRules, elicitation: cfg.acp.elicitation }) ?? undefined;
	};
	const codemodeHooksKey = (): string => codemodePolicyFingerprint(desiredCodemodeState());
	const buildCodemodePolicy = (stagedHome?: string):
		| { state: CodemodePolicyState; key: string; group: Record<string, unknown> }
		| undefined => {
		const state = desiredCodemodeState();
		if (!state) return undefined;
		try {
			const source = routingHookScriptSource(state);
			// Per-spawn script name: a second session's spawn never overwrites the
			// script the first session's agy is still running.
			const tag = stagedHome === undefined ? undefined : createHash("sha1").update(stagedHome).digest("hex").slice(0, 8);
			const scriptPath = routingHookScriptPath(undefined, tag);
			fs.mkdirSync(path.dirname(scriptPath), { recursive: true, mode: 0o700 });
			fs.writeFileSync(scriptPath, source, { mode: 0o600 });
			return { state, key: routingGroupKey(), group: buildRoutingGroup(scriptPath, routingMatcher(state)) };
		} catch (err) {
			codemodeStagingFailed = true;
			if (!codemodePolicyWarned) {
				codemodePolicyWarned = true;
				fileLog.log("codemode-policy-staging-failed", { error: String(err) }, "warn");
			}
			return undefined;
		}
	};
	const applyCodemodePolicyHooks = (stagedHome: string): void => {
		codemodeStagingFailed = false;
		const policy = buildCodemodePolicy(stagedHome);
		if (!policy) {
			stagedCodemodePolicy = undefined;
			if (realmPolicyOwned) {
				realm.setCodemodeNativePolicy(null);
				realmPolicyOwned = false;
			}
			return;
		}
		try {
			mergeHookGroupIntoAcpHome(stagedHome, policy.key, policy.group);
			// Latched only after the merge succeeded: a failed merge must never
			// leave the approval server denying while no routing hook is staged.
			stagedCodemodePolicy = policy.state;
			codemodeStagingFailed = false;
			realm.setCodemodeNativePolicy(policy.state);
			realmPolicyOwned = true;
		} catch (err) {
			stagedCodemodePolicy = undefined;
			codemodeStagingFailed = true;
			if (realmPolicyOwned) {
				realm.setCodemodeNativePolicy(null);
				realmPolicyOwned = false;
			}
			if (!codemodePolicyWarned) {
				codemodePolicyWarned = true;
				fileLog.log("codemode-policy-staging-failed", { error: String(err) }, "warn");
			}
		}
	};
	let agyVersionWarned = false;
	let agyAuthHintWarned = false;
	let agyVersionMessage = "";
	// Two turn engines behind one contract: `agy acp` (default for new
	// installs) and the stream-json `agy` CLI
	// (fallback). Neither spawns anything until its first turn.
	// ACP log routing: only genuine failures reach stderr. Routine lifecycle
	// (driver-created, spawn, session-new, ...) stays in the driver's
	// #lifecycle ring buffer, visible via /agy doctor. An unfiltered sink fired
	// console.error at extension load ("driver-created"), before any UI exists,
	// and leaked raw driver lines into the terminal on every startup.
	const acpFailures = new Set([
		"start-failed", "spawn-error", "parse-error", "write-failed",
		"mode-apply-failed", "timeout", "stall", "auth-required",
		"session-load-failed-creating-fresh", "connection-exited", "cancel-failed",
		"unsupported-server-request", "session-op-timeout", "session-new-retry",
	]);
	const streamDriver = new StreamDriver();
	// Mirror the stream driver's lifecycle ring into the daily file log
	// (spawn/exit/abort/stall/recycle). The ACP driver reaches the same file
	// through acpLog below.
	streamDriver.log = (msg, data) => {
		// Level classification mirrors acpLog's failure set: stalls, aborts,
		// timeouts and nonzero exits are the "what broke" greps (warn);
		// turn-start is the per-turn skeleton (info); everything else is
		// verbose-only (debug, needs AGY_DEBUG).
		const failed =
			msg.startsWith("timeout:") ||
			msg.startsWith("stall:") ||
			msg.startsWith("abort:") ||
			(msg.startsWith("exit:") && msg !== "exit:0");
		const level = failed ? "warn" : msg === "turn-start" ? "info" : "debug";
		fileLog.log(msg, data, level);
	};
	// --- Isolated stream-json MCP home (issue #14) ----------------------------
	// ACP has isolated its MCP view since the private-home work. stream-json
	// spawned against the GLOBAL config, where every session's pi-bridge-<pid>
	// entry is visible to every agy on the machine - and agy hot-reloads the
	// watched config, so the ask-tool suppression dances cannot protect
	// long-lived provider sessions. When the CLI parses --gemini_dir, each
	// stream-json child gets a staged home instead: the global servers minus
	// every foreign bridge, plus this session's own entry (enabled - the
	// suppression marker never applies to our own home, a private-home agy
	// does not read the global file at all).
	const agentsRootOverride = Boolean(process.env.AGY_AGENTS_ROOT);
	// The override must gate the PROBE too, not just staging: carriers stage
	// under AGY_AGENTS_ROOT, outside the home's live agents view.
	const streamHomeProbe = engine === "stream-json" && !agentsRootOverride ? await probeGeminiDirFlag(binary) : undefined;
	const homeMode = resolveStreamHomeMode({ engine, agentsRootOverride, probe: streamHomeProbe });
	const streamHome: { isolated: boolean; path: string | undefined; fallbackReason?: string } = {
		isolated: homeMode === "isolated",
		path: undefined,
	};
	if (homeMode === "isolated") {
		if (streamHomeProbe?.unverifiedVersion) {
			fileLog.log("gemini-dir-unverified", { version: streamHomeProbe.version, verifiedFloor: MIN_GEMINI_DIR_VERSION }, "info");
		}
		streamDriver.stagedHome = () => {
			if (streamHome.path) return streamHome.path;
			try {
				streamHome.path = stageAgyHome({
					prefix: "agy-home",
					ownBridge: mcpHandle
						? { pid: process.pid, port: mcpHandle.port, token: mcpHandle.token, tokenHeader: TOKEN_HEADER }
						: undefined,
				});
			} catch (err) {
				fileLog.log("stream-home-stage-failed", { error: String(err) }, "warn");
				// The per-pid --add-dir config is not the stream-json delivery
				// path; restore the global registration so the bridge stays
				// reachable when the staged home is unusable. "none" still skips:
				// no pi tools exposed means nothing to reach.
				if (mcpHandle && loadConfig().bridgeTools !== "none") {
					registerBridgeServer({ pid: process.pid, port: mcpHandle.port, token: mcpHandle.realmToken, tokenHeader: TOKEN_HEADER });
				}
				return undefined;
			}
			return streamHome.path;
		};
		streamDriver.releaseStagedHome = (home) => {
			if (streamHome.path === home) streamHome.path = undefined;
			removeStagedAgyHome(home);
		};
	} else if (homeMode === "override-skip") {
		fileLog.log("stream-home-skipped", { reason: "AGY_AGENTS_ROOT override" }, "info");
	} else if (engine === "stream-json") {
		const version = streamHomeProbe?.version ?? "unknown";
		const why =
			streamHomeProbe?.detail === "timeout"
				? `the agy --gemini_dir probe timed out (agy ${version})`
				: streamHomeProbe?.detail === "spawn-failure"
					? `the agy --gemini_dir probe failed to run (agy ${version})`
					: `agy ${version} refused --gemini_dir`;
		streamHome.fallbackReason = why;
		fileLog.log("gemini-dir-refused", { version, detail: streamHomeProbe?.detail ?? "refused" }, "warn");
	}
	const acpLog = (msg: string, data?: unknown): void => {
		const expectedExit =
			msg === "connection-exited" &&
			(data as { expected?: boolean } | undefined)?.expected === true;
		const level = expectedExit ? "debug" : acpFailures.has(msg) ? "warn" : msg === "turn-start" ? "info" : "debug";
		fileLog.log(msg, data, level);
	};
	let leanSkippedWarned = false;
	const acpDriver = new AcpDriver({
		bin: binary,
		binArgs: ["acp"],
		isolateHome: true,
		// Lean agent mode (restart-applies, but resolved per spawn so a flip
		// mid-session takes effect when the driver recycles instead of
		// desyncing the staged agent file from the argv): one resolution per
		// spawn supplies both the --agent name and the agent body, derived
		// from the live bridge catalog (leanAgentBody). Off = default agent.
		leanAgent: (systemPrompt?: string) => {
			// Latched at factory time (see the const above): the flag and the
			// staged file must move together per spawn.
			if (!leanAgent) return undefined;
			// No bridge, no lean: the body would teach a tool surface nothing
			// exposes (bridgeTools none, or the listener never started).
			if (!mcpHandle || getBridgeTools().length === 0) {
				if (!leanSkippedWarned) {
					leanSkippedWarned = true;
					fileLog.log("lean-skipped", { reason: "no bridge tools" }, "warn");
				}
				return undefined;
			}
			const body = leanAgentBody({ tools: getBridgeTools(), codemodeDirect: loadConfig().bridgeTools === "codemode" });
			if (systemPrompt) return leanAgentWithSystemPrompt(body, systemPrompt);
			return {
				name: LEAN_AGENT_NAME,
				body,
			};
		},
		// Resolved per turn: /agy and AGY_USAGE_ESTIMATE changes apply without
		// a restart. Without this the driver defaults to "estimate" and the
		// config knob (incl. "off") is dead.
		usageEstimate: () => loadConfig().acp.usageEstimate,
		sessionOpTimeoutMs: () => loadConfig().acp.sessionTimeoutMs,
		sessionRetryOnTimeout: () => loadConfig().acp.sessionRetryOnTimeout,
		// ACP request_permission parity with the approval gate: with the gate
		// off, skipPermissions turns auto-allow in the driver. With the gate
		// staged (gateActive) skipPermissions never applies, because the hook
		// does not stop agy's own permission path: approvals.mode allow
		// answers allow, deny answers deny, everything else opens a dialog
		// (esc and headless deny fail-closed) under the shared dialog lock.
		permissionPolicy: () => (loadConfig().approvals.mode === "allow" ? "auto" : "deny"),
		gateActive: () => gateActive,
		onPermissionRequest: async (req) => {
			const ui = activeUi;
			if (loadConfig().approvals.mode === "deny" || !ui) return undefined;
			return await withDialogLock(async () => {
				const labels = req.options.map((o) => o.name ?? o.kind ?? o.optionId ?? "?");
				const title = req.toolCall?.title ? `agy requests: ${req.toolCall.title}` : "agy requests permission";
				const picked = await ui.select(title, labels);
				if (picked === undefined) return undefined;
				const idx = labels.indexOf(picked);
				return idx >= 0 ? (req.options[idx]?.optionId ?? undefined) : undefined;
			});
		},
		elicitationEnabled: () => loadConfig().acp.elicitation,
		onElicitationRequest: async (req, signal) => {
			if (!loadConfig().acp.elicitation) return { action: "cancel" };
			const ui = activeUi;
			if (!ui) return { action: "cancel" };
			const lockedUi: ElicitationUi = {
				select: (title, options, opts) => withDialogLock(() => ui.select(title, options, opts)),
				input: (title, placeholder, opts) => withDialogLock(() => ui.input(title, placeholder, opts)),
				notify: (message, type) => ui.notify(message, type),
			};
			return await answerElicitationForm(req, lockedUi, signal);
		},
		log: acpLog,
		// Issue #86: routing policy group merged into the staged home at spawn.
		extraStagedHooks: applyCodemodePolicyHooks,
		// Issue #99: recycle idle prewarmed/live connection if routing policy drifts.
		stagedHooksKey: codemodeHooksKey,
		// Issue #87: per-connection MCP handshake evidence (tools/list count).
		mcpListCount: () => mcpHandle?.toolsListed() ?? 0,
		mcpServers: () => {
			const handle = mcpHandle;
			if (!handle) return [];
			// The bridge 403s any request without the shared-secret header; the
			// stream engine carries it via mcp_config.json, ACP via headers[].
			return [
				{
					name: "pi-bridge",
					type: "http",
					url: `http://127.0.0.1:${handle.port}/mcp`,
					headers: [{ name: TOKEN_HEADER, value: handle.token }],
				},
			];
		},
	});
	// The active engine is resolved from the latched load-time value.
	const activeDriver = (): TurnDriver => (engine === "acp" ? acpDriver : streamDriver);
	// Sealed drivers for nested completions (issue #92): one per call, closed
	// on settle and on session_shutdown.
	const isolatedCompletions = new IsolatedCompletionFactory({
		bin: binary,
		binArgs: ["acp"],
		usageEstimate: () => loadConfig().acp.usageEstimate,
		sessionOpTimeoutMs: () => loadConfig().acp.sessionTimeoutMs,
		sessionRetryOnTimeout: () => loadConfig().acp.sessionRetryOnTimeout,
		log: acpLog,
	});
	// The provider's stream-json slot gets the STREAM driver explicitly - never
	// activeDriver(), or a load-time acp engine would make deps.driver and
	// deps.acpDriver the same object and break the engine identity check.
	const driver = streamDriver;
	// The no-patch pi-tool round-trip store: the MCP bridge parks calls here;
	// the provider emits them as real pi toolUse turns and completes them from
	// the next call's toolResult.
	const roundTrips = new ToolRoundTrips(
		activeDriver,
		(s, d, level) =>
			fileLog.log(
				s,
				d,
				level ?? (s === "round-trip-fail" ? "warn" : "debug"),
			),
		// Delegation tools hold the sync window for `escalateLongToolsMs`
		// (default 120s, issue #6); config adds extra long-running names,
		// re-read per call so edits apply live.
		{
			escalateAfterMs: (name) => {
				const cfg = loadConfig();
				return defaultEscalateAfterMs(name, cfg.escalateLongTools, cfg.escalateLongToolsMs);
			},
			escalatedTimeoutMs: () => loadConfig().escalatedTimeoutMs,
		},
	);
	const replay = new WrapperReplay();
	// Subagent roster: folded from every driver activity (both engines) via
	// the provider; /agy subagents renders it. In-memory, process-lifetime.
	const roster = new SubagentRoster();
	// ACP tool activity is display-only: durable Pi entries with native-looking
	// titles and optional diffs. Unlike a synthetic Pi toolCall this does not
	// re-execute edits, park the turn, or add tool results to model context.
	if (engine === "acp") {
		pi.registerEntryRenderer<NativeDisplayEvent>("agy-native-event", (entry, { expanded, keyHint }, theme) => {
			const event = entry.data;
			if (event?.command && !event.path && !event.diff) {
				const parsed = event.shellBody
					? { exitCode: event.exitCode, body: (event.output ?? "").replace(/\s+$/, "") }
					: parseShellOutput(event.output);
				const exitCode = event.exitCode ?? parsed.exitCode;
				const bodyLines = parsed.body ? parsed.body.split(/\r?\n/) : [];
				const cmdLines = event.command.split(/\r?\n/);
				const failed = event.status === "failed" || (exitCode !== undefined && exitCode !== 0);
				const prompt = (() => {
					try {
						const active = pi.getActiveTools();
						if (active.includes("powershell")) return "PS>";
						if (active.includes("bash")) return "$";
					} catch {
						/* fall through to platform */
					}
					return process.platform === "win32" ? "PS>" : "$";
				})();
				const header = expanded
					? cmdLines.map((line, i) => (i === 0 ? `${prompt} ` : "    ") + line).join("\n")
					: `${prompt} ${cmdLines[0]}${cmdLines.length > 1 ? " …" : ""}`;
				const exitNote = exitCode !== undefined && exitCode !== 0 ? ` (exit ${exitCode})` : "";
				const earlierLines = (count: number): string => `${count} earlier line${count === 1 ? "" : "s"}`;
				const lines = [theme.fg("toolTitle", theme.bold(header)) + (exitNote ? theme.fg("error", exitNote) : "")];
				if (expanded && bodyLines.length > 0) {
					const omitted = event.outputOmittedLines ?? 0;
					if (omitted > 0) lines.push("", theme.fg("muted", `... (${earlierLines(omitted)} not saved)`));
					else if (event.outputTruncated) lines.push("", theme.fg("muted", "... (earlier output truncated)"));
					lines.push("", ...bodyLines.map((line) => theme.fg("toolOutput", line)));
				} else if (bodyLines.length > 0) {
					const hidden = (event.outputOmittedLines ?? 0) + Math.max(0, bodyLines.length - SHELL_PREVIEW_LINES);
					lines.push("");
					if (hidden > 0) {
						lines.push(theme.fg("muted", `... (${earlierLines(hidden)},`) + ` ${keyHint("app.tools.expand", "to expand")}` + theme.fg("muted", ")"));
					} else if (event.outputTruncated) {
						lines.push(theme.fg("muted", "... (earlier output truncated,") + ` ${keyHint("app.tools.expand", "to expand")}` + theme.fg("muted", ")"));
					}
					lines.push(...bodyLines.slice(-SHELL_PREVIEW_LINES).map((line) => theme.fg("toolOutput", line)));
				}
				if (event.durationMs !== undefined) lines.push("", theme.fg("muted", `Took ${formatToolDuration(event.durationMs)}`));
				const bgName = failed ? "toolErrorBg" : "toolSuccessBg";
				return new Text(lines.join("\n"), 1, 1, (s: string) => theme.bg(bgName, s));
			}
			// Collapsed detail: most-specific signal wins (path, command, agy's own
			// display text). The name is NOT a fallback here - it rendered "ls ls"
			// duplication whenever the event carried neither path nor command.
			const firstLine = (value: string | undefined): string | undefined => value?.split(/\r?\n/, 1)[0].trim() || undefined;
			const detail = event?.path ? path.basename(event.path) : firstLine(event?.query) ?? firstLine(event?.command) ?? firstLine(event?.output);
			const status = event?.status === "failed" ? theme.fg("error", "✗") : theme.fg("success", "✓");
			const lines = [`${status} ${theme.fg("toolTitle", event?.name ?? "Antigravity")}${detail ? ` ${theme.fg("muted", detail.slice(0, 160))}` : ""}`];
			if (expanded) {
				if (event?.path) lines.push(theme.fg("dim", event.path));
				if (event?.diff) {
					for (const line of event.diff.split("\n")) {
						const color = line.startsWith("+") ? "toolDiffAdded" : line.startsWith("-") ? "toolDiffRemoved" : "toolDiffContext";
						lines.push(theme.fg(color, line));
					}
				}
				if (event?.output && (!event.diff || event.status === "failed")) lines.push(theme.fg("toolOutput", event.output));
			}
			return new Text(lines.join("\n"), 0, 0);
		});
		// Collapsed poll runs: one ♊︎-marked counted line per consecutive poll
		// burst instead of one entry per poll.
		pi.registerEntryRenderer<PollRunData>("agy-poll-run", (entry, { expanded }, theme) => {
			const run = entry.data;
			const count = run?.count ?? 0;
			const label = `Poll ${run?.target ?? "bridge call"} (x${count}${run?.state === "failed" ? ", failed" : ""})`;
			const lines = [`♊︎ ${theme.fg("toolTitle", POLL_TOOL_NAME)} ${theme.fg("muted", label)}`];
			if (expanded && run) {
				const time = (iso: string): string => new Date(iso).toLocaleTimeString();
				lines.push(theme.fg("dim", `${count} ${count === 1 ? "poll" : "polls"}, ${time(run.firstAt)} → ${time(run.lastAt)}`));
			}
			return new Text(lines.join("\n"), 0, 0);
		});
	}
	const activeNativeTools = new Map<string, NativeDisplayEvent>();
	let nativeToolSeq = 0;
	const pollRuns = new PollRunFolder();
	const closePollRun = (): void => {
		const settled = pollRuns.flush();
		if (settled) pi.appendEntry<PollRunData>("agy-poll-run", settled);
		setDimStatus("agy-poll", undefined);
	};
	// Footer statuses render muted, matching pi-hostname's dim treatment.
	const setDimStatus = (key: string, text: string | undefined): void => {
		const ui = activeUi;
		if (!ui) return;
		ui.setStatus(key, text === undefined ? undefined : ui.theme.fg("dim", text));
	};
	const onNativeEvent = (event: NativeDisplayEvent): void => {
		if (engine !== "acp") return;
		// Polls are bridge-local (never get a genuine Pi card); the mcpServer
		// tag is unreliable on these frames, so the tool name discriminates.
		if (event.name === POLL_TOOL_NAME) {
			const view = event.callId ? roundTrips.poll(event.callId) : undefined;
			const switched = pollRuns.add(view?.name ?? "unknown call", view?.state ?? "running", new Date());
			if (switched) pi.appendEntry<PollRunData>("agy-poll-run", switched);
			const open = pollRuns.open;
			setDimStatus("agy-poll", open ? `♊︎ bridge_poll_result → ${open.target} (x${open.count})` : undefined);
			return;
		}
		closePollRun();
		if (/^pi-bridge(?:-\d+)?$/.test(event.mcpServer ?? "")) return;
		// MCP calls through our own pi-bridge already have genuine Pi tool cards;
		// only native Antigravity / other MCP events need display-only entries.
		if (event.status === "started") {
			const key = event.toolCallId ?? `${event.name}#${++nativeToolSeq}`;
			activeNativeTools.delete(key);
			activeNativeTools.set(key, event);
			setDimStatus("agy-native", formatActiveNativeToolStatus(activeNativeTools));
			return;
		}
		if (event.toolCallId && activeNativeTools.has(event.toolCallId)) {
			activeNativeTools.delete(event.toolCallId);
		} else if (activeNativeTools.size === 1) {
			activeNativeTools.clear();
		} else if (activeNativeTools.size > 1) {
			let removed = false;
			for (const [k, ev] of activeNativeTools) {
				if (ev.name === event.name) {
					activeNativeTools.delete(k);
					removed = true;
					break;
				}
			}
			if (!removed) {
				const firstKey = activeNativeTools.keys().next().value;
				if (firstKey !== undefined) activeNativeTools.delete(firstKey);
			}
		}
		const nextStatus = formatActiveNativeToolStatus(activeNativeTools);
		if (nextStatus === undefined) activeUi?.setStatus("agy-native", undefined);
		else setDimStatus("agy-native", nextStatus);
		// Bound persisted session size; the ACP result and diff may be megabytes.
		// path stays whole: the compaction fileOps (#32) fold it verbatim.
		const { toolCallId: _toolCallId, ...persistedBase } = event;
		const shellEvent = Boolean(persistedBase.command && !persistedBase.path && !persistedBase.diff);
		const persisted: NativeDisplayEvent = shellEvent
			? (() => {
					const parsed = parseShellOutput(persistedBase.output);
					const tail = tailShellOutput(parsed.body);
					return {
						...persistedBase,
						shellBody: true,
						output: tail.text,
						exitCode: persistedBase.exitCode ?? parsed.exitCode,
						outputOmittedLines: tail.omittedLines > 0 ? tail.omittedLines : undefined,
						outputTruncated: tail.truncated || undefined,
						command: persistedBase.command?.slice(0, 2000),
						query: persistedBase.query?.slice(0, 500),
					};
				})()
			: {
					...persistedBase,
					output: persistedBase.output?.slice(0, 4000),
					diff: persistedBase.diff?.slice(0, 12000),
					command: persistedBase.command?.slice(0, 500),
					query: persistedBase.query?.slice(0, 500),
				};
		pi.appendEntry<NativeDisplayEvent>("agy-native-event", persisted);
	};
	// Native re-exec only emits for builtins actually active in the session;
	// anything else (or an unknown name) falls back to the wrapper card.
	const nativeActive = (name: string): boolean => {
		try {
			return pi.getActiveTools().includes(name);
		} catch {
			return false;
		}
	};
	// A settled turn cannot answer its parked calls; the driver never sees
	// ToolRoundTrips, so the provider bridges the two here (both engines).
	// The file log records the outcome first: ERROR/aborted turns are the
	// single most useful support signal.
	const onTurnEnd = (outcome: TurnOutcome) => {
		fileLog.log(
			"turn-end",
			// Error text can embed the child's stderr tail; cap it in line with
			// the ACP driver's 200-char stderr slices.
			{ status: outcome.status, error: outcome.error?.slice(0, 500), aborted: outcome.aborted },
			outcome.status === "OK" || isRoutinePreemptError(outcome.error) ? "info" : "warn",
		);
		activeNativeTools.clear();
		activeUi?.setStatus("agy-native", undefined);
		roundTrips.failAll(FAIL_REASON_TURN_END);
		// Closes a poll run that no display event flushed.
		closePollRun();
		// Stamp live escalations with the ended turn's conversation: the park
		// pass returns before the provider's store.set, so a first-turn park
		// has no other record of where its result must be re-delivered.
		if (outcome.conversationId) {
			lastConversationId = outcome.conversationId;
			roundTrips.stampConversation(outcome.conversationId);
		}
	};
	streamDriver.onTurnEnd = onTurnEnd;
	acpDriver.onTurnEnd = onTurnEnd;
	// If Pi's agent loop exits while agy is still parked on a Pi tool (e.g.
	// `terminate: true` ended the turn without a follow-up streamSimple()),
	// drop the pending park without tombstones and close the agy turn so it
	// does not escalate into zombie bridge_poll_result loops.
	pi.on("agent_end", () => {
		void preemptParkedTurnOnAgentEnd(activeDriver(), roundTrips, {
			log: (msg, data, level) => fileLog.log(msg, data, level ?? "info"),
		});
	});
	// Pi's normal footer receives the incremental usage above. Mirror it in
	// the status area: exact PromptResponse.usage (with cacheRead) arrives
	// only at message_end, mid-turn updates carry synthetic estimates.
	if (engine === "acp") {
		type AcpUsageCounts = Pick<Usage, "input" | "output" | "cacheRead">;
		type UsagePhase = "update" | "end";
		let lastUsageStatus = "";
		// Per-run usage accumulator (agent_end clears). Replace-per-message, never sum-per-event:
		// message_update refires with growing totals while an assistant message
		// streams, so adding on every event would double-count. Exact
		// PromptResponse.usage (with cachedReadTokens -> cacheRead) only arrives
		// at message_end, where a completed prompt supersedes any synthetic/empty
		// mid-turn toolUse entries from the same prompt without touching earlier
		// completed prompts in the same agent run.
		const usageByMessage = new Map<number, AcpUsageCounts>();
		const pendingMidTurnTimestamps = new Set<number>();
		let usageTurnStart = { calls: 0, input: 0, output: 0, cacheRead: 0 };
		const usageSums = () => {
			let input = 0;
			let output = 0;
			let cacheRead = 0;
			for (const u of usageByMessage.values()) {
				input += u.input;
				output += u.output;
				cacheRead += u.cacheRead;
			}
			return { input, output, cacheRead, calls: usageByMessage.size };
		};
		const recordAssistantUsage = (
			message: AssistantMessage,
			ctx: { hasUI: boolean; ui: ExtensionUIContext },
			phase: UsagePhase,
		) => {
			if (!ctx.hasUI || message.provider !== "antigravity" || loadConfig().acp.usageEstimate === "off") return;
			const { input, output, cacheRead } = message.usage;
			const ts = message.timestamp;
			const isCompletedPrompt = phase === "end" && message.stopReason !== "toolUse";
			if (isCompletedPrompt) {
				if (cacheRead > 0) {
					// Exact PromptResponse.usage covers the entire ACP prompt; drop any
					// earlier synthetic/empty mid-turn toolUse entries from this prompt
					// so they don't dilute cachePct or double-count calls.
					for (const prevTs of pendingMidTurnTimestamps) {
						if (prevTs !== ts && (usageByMessage.get(prevTs)?.cacheRead ?? 0) === 0) {
							usageByMessage.delete(prevTs);
						}
					}
				}
				// End of this prompt: never let a later queued prompt erase this one.
				pendingMidTurnTimestamps.clear();
			} else {
				pendingMidTurnTimestamps.add(ts);
			}
			// AssistantMessage carries no id; the request-start timestamp is the
			// per-inference key and is stable across streaming updates.
			usageByMessage.set(ts, { input, output, cacheRead });
			const sums = usageSums();
			const cacheBase = sums.input + sums.cacheRead;
			const cacheLabel = sums.cacheRead > 0 && cacheBase > 0 ? `${Math.round((sums.cacheRead / cacheBase) * 100)}%` : "—";
			const status = ctx.ui.theme.fg("dim", `ACP ≈ ${input} in / ${output} out · cache ${cacheLabel} · ${sums.calls} calls`);
			if (status !== lastUsageStatus) {
				lastUsageStatus = status;
				ctx.ui.setStatus("agy-usage", status);
			}
		};
		pi.on("agent_start", () => {
			pendingMidTurnTimestamps.clear();
			usageTurnStart = { calls: 0, input: 0, output: 0, cacheRead: 0 };
		});
		pi.on("message_update", (event, ctx) => {
			if (event.message.role === "assistant") recordAssistantUsage(event.message, ctx, "update");
		});
		pi.on("message_end", (event, ctx) => {
			if (event.message.role === "assistant") recordAssistantUsage(event.message, ctx, "end");
		});
		const clearUsageStatus = (_event: unknown, ctx: { hasUI: boolean; ui: ExtensionUIContext }) => {
			const sums = usageSums();
			const turn = {
				calls: sums.calls - usageTurnStart.calls,
				input: sums.input - usageTurnStart.input,
				output: sums.output - usageTurnStart.output,
				cacheRead: sums.cacheRead - usageTurnStart.cacheRead,
			};
			if (turn.calls > 0) {
				const base = turn.input + turn.cacheRead;
				fileLog.log("turn-usage", { ...turn, cachePct: base > 0 ? Math.round((turn.cacheRead / base) * 100) : 0 });
			}
			lastUsageStatus = "";
			if (ctx.hasUI) ctx.ui.setStatus("agy-usage", undefined);
		};
		pi.on("agent_end", (event, ctx) => {
			clearUsageStatus(event, ctx);
			usageByMessage.clear();
			pendingMidTurnTimestamps.clear();
			activeNativeTools.clear();
			closePollRun();
			if (ctx.hasUI) ctx.ui.setStatus("agy-native", undefined);
		});
		pi.on("input", (event, ctx) => {
			if (event.streamingBehavior !== "steer") return { action: "continue" };
			const drv = activeDriver();
			const targetTurnId = drv?.activeHandle?.id;
			if (!drv || typeof drv.steerInterrupt !== "function" || !targetTurnId) {
				return { action: "continue" };
			}
			const armed = drv.steerInterrupt({
				expectedTurnId: targetTurnId,
				hasPending: () => ctx.hasPendingMessages(),
			});
			if (armed) fileLog.log("steer-armed", { turnId: targetTurnId }, "info");
			return { action: "continue" };
		});
		pi.on("session_shutdown", (event, ctx) => {
			clearUsageStatus(event, ctx);
			activeNativeTools.clear();
			if (ctx.hasUI) ctx.ui.setStatus("agy-native", undefined);
		});
	}
	// agy-native background-task watcher (src/background-watch.ts). The
	// provider flags turns that used the WaitMsBeforeAsync shape; at the
	// settled turn end this arms a filesystem watcher over the conversation's
	// task logs and wakes the model when they go quiet. One watcher per
	// conversation; armed/settled pi entries survive /resume so a reload
	// mid-watch re-arms instead of losing the completion notice.
	const backgroundWatchers = new Map<string, { handle: BackgroundWatchHandle; armedAt: number }>();
	let backgroundWatchDisposed = false;
	const persistSettledTwin = (conversationId: string, armedAt: number, taskIds: number[]): void => {
		try {
			pi.appendEntry<BackgroundWatchEntry>("agy-background-watch", { kind: "settled", conversationId, armedAt, settledAt: Date.now(), taskIds });
		} catch { /* best-effort */ }
	};
	const sendTaskWake = (content: string): void => {
		if (backgroundWatchDisposed) return;
		if (!loadConfig().backgroundWatch) return; // kill switch silences even an already-running watch
		try {
			// Custom message at user-role authority: redact secrets, banner and
			// liveness-only wording come from buildTaskWakeContent.
			pi.sendMessage({ customType: "agy-background-task", content: redactText(content), display: true }, { triggerTurn: true, deliverAs: "followUp" });
		} catch {
			// Stale runtime after shutdown won the race; the notice is lost, stay quiet.
		}
	};
	const armConversationWatcher = (conversationId: string, turnStartMs: number, opts?: { armedAt?: number; recordArmed?: boolean }): void => {
		if (!loadConfig().backgroundWatch) return;
		const conversationDir = agyConversationDir(engine, conversationId);
		// A superseded watch stops without settling (stop() never calls
		// onSettle), so its armed record needs the twin here or it re-arms
		// forever (issue #53 orphan-armed gap).
		const superseded = backgroundWatchers.get(conversationId);
		if (superseded && !superseded.handle.stopped) {
			superseded.handle.stop();
			persistSettledTwin(conversationId, superseded.armedAt, []);
		}
		const armedAt = opts?.armedAt ?? Date.now();
		if (opts?.recordArmed !== false) {
			try {
				pi.appendEntry<BackgroundWatchEntry>("agy-background-watch", { kind: "armed", conversationId, turnStartMs, armedAt });
			} catch { /* persistence is best-effort; the in-memory watch still works */ }
		}
		const handle = armBackgroundWatch({
			conversationId,
			conversationDir,
			turnStartMs,
			listTasks: listAgyTasks,
			tail: tailAgyTaskLog,
			onSettle: (result) => persistSettledTwin(conversationId, armedAt, result.taskIds),
			sendWake: sendTaskWake,
			log: fileLog.log.bind(fileLog),
		});
		backgroundWatchers.set(conversationId, { handle, armedAt });
	};
	// Reload resume: pi wipes extension module state on /new, /resume, /fork
	// and /reload while the agy-side task keeps running. Armed records without
	// a settled twin re-arm; the settled record prevents any double wake.
	pi.on("session_start", (event, ctx) => {
		try {
			const sm = ctx.sessionManager as {
				getSessionId?: () => string;
				getSessionFile?: () => string | undefined;
				getBranch?: () => unknown[];
			};
			if (event.reason !== "fork") {
				const sessionFile = sm.getSessionFile?.();
				if (sessionFile) realm.clearForkFor(sessionFile);
			} else if (event.previousSessionFile) {
				const entryCount = sm.getBranch ? sm.getBranch().length : ctx.sessionManager.getEntries().length;
				const { record, miss } = realm.consumeFork(event.previousSessionFile, entryCount);
				if (record) {
					const sid = sm.getSessionId?.();
					const key = sessionKey(sid ? { sessionId: sid } : undefined, ctx.cwd, engine, leanAgent);
					store.set(key, record);
					fileLog.log("session-fork-bound", { key, conversationId: record.conversationId, entryCount }, "info");
				} else if (miss) {
					fileLog.log("session-fork-miss", { reason: miss, entryCount }, "warn");
				}
			}
		} catch (err) {
			fileLog.log("session-fork-bind-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
		}
	});
	pi.on("session_start", (event, ctx) => {
		try {
			const records: Array<{ customType: string; data: unknown }> = [];
			for (const e of ctx.sessionManager.getEntries()) {
				if ("customType" in e && e.customType === "agy-background-watch") {
					records.push({ customType: e.customType, data: (e as { data?: unknown }).data });
				}
			}
			const { plans, expired } = rearmPlansFromEntries(records);
			if (!loadConfig().backgroundWatch) {
				// Opt-out (issue #53): no watcher will ever run, so every unpaired
				// armed record gets its settled twin instead of churning through
				// re-arm planning on every session start.
				for (const plan of [...expired, ...plans]) persistSettledTwin(plan.conversationId, plan.armedAt, []);
				return;
			}
			for (const plan of expired) persistSettledTwin(plan.conversationId, plan.armedAt, []);
			for (const plan of plans) {
				if (!backgroundWatchers.has(plan.conversationId)) {
					armConversationWatcher(plan.conversationId, plan.turnStartMs, { armedAt: plan.armedAt, recordArmed: false });
					fileLog.log("background-watch-rearm", { conversation: plan.conversationId, armedAt: plan.armedAt }, "info");
				}
			}
		} catch (err) {
			fileLog.log("background-watch-sweep-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
		}
	});
	// Bindings must reach disk before the host exits (headless/print modes
	// exit right after session_shutdown).
	pi.on("session_shutdown", () => store.flush());
	// Session keys whose bound agy conversation was rotated on session_compact
	// so the next turn starts a fresh backend conversation and ships the
	// compaction summary once (even when config.digest is disabled).
	const pendingCompactionHandoff = new Set<string>();
	pi.on("session_shutdown", () => {
		backgroundWatchDisposed = true;
		for (const watch of backgroundWatchers.values()) watch.handle.stop();
		backgroundWatchers.clear();
		pendingCompactionHandoff.clear();
	});
	pi.on("session_before_compact", async (event) => {
		// pi passes a synthetic routing id into the summary call; without the
		// claim the realm router would refuse it whenever several sessions are
		// live (issue #60). Same pin for /tree branch summaries below.
		realmSession?.claim(event.signal);
		try {
			// Native ACP activity lives only in display entries the summarizer
			// never sees; fileOps is what carries it into the summary (#32).
			// Older peer builds may omit branchEntries despite the type (#32).
			collectNativeFileOps(event.branchEntries ?? [], event.preparation.fileOps);
		} catch (err) {
			fileLog.log("native-fileops-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
		}
		try {
			// A parked turn (escalated included) can only be unparked by the
			// continuation the summarizer blocks, so close it before the summary runs (#33).
			const preempted = await preemptParkedTurnForCompaction(activeDriver(), roundTrips, {
				log: (msg, data, level) => fileLog.log(msg, data, level ?? "info"),
			});
			if (preempted && activeUi) {
				activeUi.notify(
					"Compaction interrupted a parked agy turn; its tool results will be re-sent to the next agy conversation.",
					"warning",
				);
			}
		} catch (err) {
			fileLog.log(
				"compaction-preempt-error",
				{ error: err instanceof Error ? err.message : String(err) },
				"warn",
			);
		}
	});
	pi.on("session_before_tree", (event) => {
		realmSession?.claim(event.signal);
	});
	pi.on("session_before_fork", async (event, ctx) => {
		const sm = ctx.sessionManager as {
			getSessionId?: () => string;
			getSessionFile?: () => string | undefined;
			getLeafId?: () => string | null;
			getBranch?: () => unknown[];
		};
		const sessionFile = sm.getSessionFile?.();
		try {
			if (engine !== "acp" || !sessionFile || event.position !== "at") {
				if (sessionFile) realm.clearForkFor(sessionFile);
				return;
			}
			if (sm.getLeafId?.() !== event.entryId) {
				realm.clearForkFor(sessionFile);
				return;
			}
			const sid = sm.getSessionId?.();
			const key = sessionKey(sid ? { sessionId: sid } : undefined, ctx.cwd, engine, leanAgent);
			const parent = store.get(key);
			const guards = {
				compactionPending: pendingCompactionHandoff.has(key),
				roundTripBusy: roundTrips.pendingIds.length > 0,
			};
			if (!canForkSession(parent, guards)) {
				realm.clearForkFor(sessionFile);
				return;
			}
			const forkedId = await acpDriver.fork(parent.conversationId);
			if (!forkedId) {
				realm.clearForkFor(sessionFile);
				return;
			}
			// Re-check after the await in case parent state mutated during the RPC.
			const record = planForkRecord(parent, forkedId, guards);
			if (!record) {
				realm.clearForkFor(sessionFile);
				return;
			}
			const entryCount = sm.getBranch ? sm.getBranch().length : ctx.sessionManager.getEntries().length;
			realm.stashFork(sessionFile, entryCount, record);
			fileLog.log(
				"session-fork-stashed",
				{ key, parentConversationId: parent.conversationId, forkedConversationId: forkedId, entryCount },
				"info",
			);
		} catch (err) {
			if (sessionFile) realm.clearForkFor(sessionFile);
			fileLog.log("session-fork-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
		}
	});
	pi.on("session_compact", (_event, ctx) => {
		try {
			// Shape-cast as in model_select below: tolerate pi builds whose dts
			// omits getSessionId.
			const sm = ctx.sessionManager as { getSessionId?: () => string };
			const sid = sm.getSessionId?.();
			const key = sessionKey(sid ? { sessionId: sid } : undefined, ctx.cwd, engine, leanAgent);
			const rotated = rotateSessionOnCompaction(store, key, pendingCompactionHandoff);
			if (rotated) {
				fileLog.log("session-compact-rotate", { key, previousConversation: rotated }, "info");
			}
		} catch (err) {
			fileLog.log("session-compact-rotate-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
		}
	});
	// Model-switch handoff toast: entering an unbound antigravity model
	// mid-session opens a fresh agy conversation on the next turn; the
	// digest re-delivers pi-side context into it. UI only.
	pi.on("model_select", (event, ctx) => {
		try {
			const msg = handoffToast({
				api: event.model?.api,
				digestEnabled: loadConfig().digest,
				source: event.source,
				bound: (() => {
					// Shape-cast as in the session_compact handler above: tolerate pi
					// builds whose dts omits getSessionId.
					const sm = ctx.sessionManager as { getSessionId?: () => string };
					const sid = sm.getSessionId?.();
					const key = sessionKey(sid ? { sessionId: sid } : undefined, ctx.cwd, engine, leanAgent);
					return store.get(key) !== null;
				})(),
				hasContext: ctx.sessionManager
					.getEntries()
					.some((e) => (e as { type?: string }).type === "message"),
			});
			if (msg && ctx.hasUI) ctx.ui.notify(msg, "info");
		} catch (err) {
			fileLog.log("handoff-toast-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
		}
	});
	const streamSimple = createStreamSimple({
		entries,
		store,
		driver,
		acpDriver,
		roundTrips,
		// Nested completions behind a parked turn (issue #92) get their own
		// sealed, tool-less ACP driver instead of queueing behind the parent.
		createIsolatedDriver: () => isolatedCompletions.create(),
		replay,
		nativeActive,
		onNativeEvent,
		onNativeBackground: (info) => armConversationWatcher(info.conversationId, info.turnStartMs),
		roster,
		gateUnavailable: () => gateUnavailable,
		pendingCompactionHandoff,
		hasActiveTool: (name) => pi.getActiveTools().includes(name),
		catalogHasTool: (name) => getBridgeTools().some((tool) => tool.name === name),
		engine,
		leanAgent,
		canFoldLean: () => leanAgent && Boolean(mcpHandle) && getBridgeTools().length > 0,
		log: fileLog.log.bind(fileLog),
	});

	const joinRealm = () =>
		realm.join({
			sessionId: () => liveSessionId(currentSessionManager),
			streamSimple,
			hasActiveTurn: () => (engine === "acp" ? acpDriver.activeHandle !== null : streamDriver.activeHandle !== null),
			conversationId: () =>
				(engine === "acp" ? acpDriver.snapshot().conversationId : streamDriver.snapshot().conversationId)
				?? lastConversationId,
		});

	pi.registerProvider("antigravity", {
		name: "Antigravity (agy)",
		baseUrl: "agy-bridge://antigravity",
		apiKey: "not-used",
		api: "agy-bridge",
		models: models.map((m) => ({
			id: m.id,
			name: m.name,
			api: m.api,
			label: m.label,
			reasoning: m.reasoning,
			thinkingLevelMap: m.thinkingLevelMap,
			input: m.input,
			cost: m.cost,
			contextWindow: m.contextWindow,
			maxTokens: m.maxTokens,
		})),
		// pi-ai's provider registry is process-global and every session's factory
		// call registers again: register the realm's stable dispatcher so each
		// call routes to its own session's streamSimple.
		streamSimple: realm.streamSimple,
	});

	registerAgyCommand(pi, {
		entries,
		store,
		usingFallback,
		driver,
		acpDriver,
		engine,
		leanAgent,
		getMcpPort: () => mcpHandle?.port ?? null,
		getGateUnavailable: () => gateUnavailable,
		getStagedCodemodePolicy: () => stagedCodemodePolicy,
		getCodemodeStagingFailed: () => codemodeStagingFailed,
		streamIsolated: streamHome.isolated,
		bridgeTools: getBridgeTools,
		hiddenBridgeTools,
		fileLog,
		roster,
		pendingCompactionHandoff,
		checkAgySetup,
		setActiveUi: (ui) => {
			activeUi = ui;
		},
	});

	// AskAntigravity tool: one-shot delegation to agy. When both extensions are installed, the bridge wins
	// and pi-ask-antigravity registers nothing (its load-time defer guard
	// detects this package via import.meta.resolve). Opt-out: askTool=false
	// (config file, AGY_ASK_TOOL, /agy ask, or the picker) skips registration
	// entirely - users who want only the provider keep a clean tool list.
	// Note: the active flag below is set regardless of askTool, so
	// pi-ask-antigravity keeps deferring even then: off means NO delegation
	// tool from either package, not a fallback to pi-ask-antigravity.
	if (loadConfig().askTool) {
		await registerAskAntigravityTool(pi, toolModels, fileLog.log.bind(fileLog), () => gateUnavailable, () => realm.approvalGateTools());
	}
	// Web tools are opt-in (config.webTools, default off): Antigravity sessions
	// already have native web tools; these serve NON-Antigravity providers.
	if (loadConfig().webTools) registerWebTools(pi, { log: fileLog.log.bind(fileLog) });

	// Display-only wrapper tool: the provider emits mutating agy steps as
	// toolCalls against it (never re-executed - execute() replays the output
	// agy already recorded). Empty description on purpose: no model should
	// call it, it exists so pi renders proper toolCall/toolResult cards.
	// It must stay active, since pi executes only active tools and the
	// provider's emitted calls would otherwise fail "not found", but
	// prepareLoadout leaves its declaration out of every model request and
	// model-only exposure keeps it out of codemode's callable catalog.
	pi.registerTool({
		name: "antigravity",
		label: "Antigravity",
		description: "",
		exposure: "model-only",
		prepareLoadout: () => ({ hiddenDeclarations: ["antigravity"] }),
		parameters: Type.Object({
			tool: Type.String({ description: "agy tool name that produced this step." }),
			key: Type.String({ description: "Internal replay key. Do not fabricate." }),
		}),
		execute: async (_toolCallId, params) => {
			const key = (params as { key?: string }).key ?? "";
			const output = replay.take(key) ?? `(no recorded output for ${key})`;
			return { content: [{ type: "text", text: output }], details: { replay: true } };
		},
	});

	function offerSetup(ui: ExtensionUIContext, explicit = false): void {
		if (agySetupOffer && explicit) {
			ui.notify(`CLI setup was already offered in this session. ${agyMissingMessage()}`, "info");
		}
		agySetupOffer ??= createAgySetupOffer({
			ui,
			binaryOverride: process.env.AGY_BIN || undefined,
			missingMessage: agyMissingMessage,
			log: (event, data, level) => fileLog.log(event, data, level),
		});
		void agySetupOffer();
	}

	// Availability checks never block bridge startup. The setup offer owns
	// prompting, deduplication, and failure containment.
	// Startup credential hint (issue #81): marker files are only a hint, so
	// when none exist fall back to `agy login --status` before warning. Runs
	// fire-and-forget so a slow probe never delays the version check; the
	// once-flag is set before the await so concurrent callers cannot double-warn.
	async function checkAgyAuthHint(ctx: { ui: ExtensionUIContext; mode: string }): Promise<void> {
		if (agyAuthHintWarned) return;
		if (hasAntigravityAuthMetadata()) return;
		agyAuthHintWarned = true;
		try {
			const status = await probeLoginStatus(binary);
			if (status.status === "signed_in") return;
			const authHint =
				"No Antigravity credentials found on this machine (no credential files, and `agy login --status` does not report a signed-in account). Run `agy acp --login` before selecting an antigravity model.";
			fileLog.log("auth-metadata", { found: false, status: status.status }, "warn");
			if (ctx.mode === "tui") ctx.ui.notify(authHint, "warning");
			else console.error(`[antigravity-bridge] ${authHint}`);
		} catch (err) {
			fileLog.log("auth-metadata", { error: String(err) }, "warn");
		}
	}

	async function checkAgySetup(ctx: { ui: ExtensionUIContext; mode: string }, selectedEngine: Engine, explicit = false): Promise<void> {
		try {
			if (!isAgyInstalled(binary)) {
				if (ctx.mode === "tui") {
					offerSetup(ctx.ui, explicit);
				} else if (!agyMissingWarned) {
					agyMissingWarned = true;
					console.error(`[antigravity-bridge] ${agyMissingMessage()}`);
				}
				return;
			}
			if (agyVersionWarned) {
				// The installer no-ops on an existing install, so re-offering it
				// on an explicit re-check would toast a false "installed" (issue #19).
				if (explicit && ctx.mode === "tui") ctx.ui.notify(agyVersionMessage, "warning");
				return;
			}
			// Soft, once-per-process login hint (issue #81): marker-file absence
			// is only a hint, so the status probe decides in the background.
			void checkAgyAuthHint(ctx);
			const rawCheck = await checkAgyCliVersion(binary);
			const floor = selectedEngine === "acp" ? MIN_AGY_ACP_VERSION : MIN_AGY_VERSION;
			const check = agyVersionVerdict(rawCheck.raw, floor);
			if (check.status !== "unsupported") return;
			agyVersionWarned = true;
			agyVersionMessage = agyUpdateMessage(check.version ?? rawCheck.raw, floor);
			if (ctx.mode === "tui") {
				ctx.ui.notify(agyVersionMessage, "warning");
			} else console.error(`[antigravity-bridge] ${agyVersionMessage}`);
		} catch (err) {
			fileLog.log("agy-version-check", { error: String(err) }, "warn");
		}
	}

	// MCP tool bridge: expose pi's tools to agy over localhost Streamable HTTP.
	// Calls park in the provider's round-trip store and complete through pi's
	// normal toolUse loop (native cards, permissions, hooks) - no patch, no
	// privileged API. Started on session_start, torn down on session_shutdown.
	pi.on("session_start", async (event, ctx) => {
		currentSessionManager = ctx.sessionManager;
		realmSession ??= joinRealm();
		if (ctx.hasUI) activeUi = ctx.ui;
		// First-run engine picker: ask once, on the first interactive start,
		// which turn engine to use. Skipped headless (ctx.mode !== "tui"),
		// when AGY_ENGINE is set, or once any config file exists (any save -
		// even of an unrelated knob - means the user has been here before).
		// esc = decide later: nothing is written, the picker reappears next
		// start. Like /agy engine, the choice applies on the next start
		// (drivers wire at load). The await intentionally runs before the
		// bridge startup below: on a genuine first run the modal blocks input
		// anyway, so the delay is invisible.
		let setupEngine = engine;
		if (event.reason === "startup" && ctx.mode === "tui" && shouldOfferEnginePicker(configPath())) {
			// Best-effort, like the legacy-patch notice below: a picker failure
			// (mid-prompt TUI teardown, resize races) must never take down the
			// rest of session_start - the MCP bridge startup included. The
			// default engine keeps working untouched.
			try {
				const picked = await showEnginePicker(ctx.ui);
				if (picked) {
					setupEngine = picked;
					saveConfig({ engine: picked });
					ctx.ui.notify(savedEngineMessage(picked), "info");
				}
			} catch (err) {
				fileLog.log("engine-picker", { error: String(err) }, "warn");
				console.error(`[antigravity-bridge] engine picker failed: ${String(err)}`);
			}
		}
		// The retired acp.bin key heals itself in the config file; the env var
		// lives outside our reach, so it is the only case that still warns.
		// Independent once-flags: a failed cleanup must never suppress the
		// env-var warning (or vice versa) for the rest of the process.
		if (!legacyConfigCleanupRan) {
			legacyConfigCleanupRan = true;
			try {
				removeLegacyAcpBin();
			} catch (err) {
				legacyConfigCleanupFailed = true;
				fileLog.log("legacy-acp-config-cleanup", { error: String(err) }, "error");
			}
		}
		// One-time digest-default migration (issue #25): a config saved before
		// the default flip carries digest:false as a bare default, silently
		// keeping mid-session context handoffs off. Best-effort like the
		// cleanup above: a failure must never block session_start.
		if (!digestMigrationRan) {
			digestMigrationRan = true;
			try {
				const migrated = migrateStaleDigestDefault().migrated;
				fileLog.log("digest-default-migration", { migrated }, migrated ? "info" : "debug");
				if (migrated && ctx.hasUI) {
					ctx.ui.notify(
						"digest was still off from an older default; enabled it (keeps context visible on model switches). Keep it off with /agy digest off.",
						"info",
					);
				}
			} catch (err) {
				fileLog.log("digest-default-migration", { error: String(err) }, "warn");
			}
		}
		if (!legacyEnvAcpWarningShown && process.env.AGY_ACP_BIN?.trim()) {
			legacyEnvAcpWarningShown = true;
			const msg = "AGY_ACP_BIN is set but no longer used; turns run \"agy acp\" from the CLI. Remove it from your shell config, then start a new terminal.";
			if (ctx.hasUI) ctx.ui.notify(msg, "warning");
			else console.error(`[antigravity-bridge] ${msg}`);
		}
		if (!legacyFileAcpWarningShown && legacyConfigCleanupFailed) {
			legacyFileAcpWarningShown = true;
			const msg = `Couldn't remove the old "bin" setting from ${configPath()} (details in the bridge log). Delete the "bin" line under "acp" by hand; turns run "agy acp" from the CLI.`;
			if (ctx.hasUI) ctx.ui.notify(msg, "warning");
			else console.error(`[antigravity-bridge] ${msg}`);
		}
		// A hand editor never runs /agy: surface parse fallbacks where they
		// happen (issue #23). Headless sessions keep the stderr record.
		const configWarnings = loadConfig().parseWarnings;
		if (configWarnings?.length) {
			const msg = configWarningsMessage(configWarnings);
			if (ctx.hasUI) ctx.ui.notify(msg, "warning");
			else console.error(`[antigravity-bridge] ${msg}`);
		}
		if (!managedAcpCleanupRan) {
			managedAcpCleanupRan = true;
			try {
				const cleanup = cleanupManagedAcpInstall();
				if (cleanup.removedBuilds.length > 0) fileLog.log("legacy-acp-cleanup", cleanup, "info");
			} catch (err) {
				fileLog.log("legacy-acp-cleanup", { error: String(err) }, "warn");
			}
		}
		void checkAgySetup(ctx, setupEngine);
		// Codemode native-tool routing policy (issue #86): the state is latched at
		// each ACP spawn, after its routing hook actually merged (no hook is
		// staged yet here). Only this session's own latch is cleared; another
		// session's state on the shared realm is left alone.
		stagedCodemodePolicy = undefined;
		codemodeStagingFailed = false;
		if (realmPolicyOwned) {
			realm.setCodemodeNativePolicy(null);
			realmPolicyOwned = false;
		}
		// Legacy cleanup: users who ran the old consent-gated patcher still
		// carry pi.invokeTool in their installed pi. Inert, but tell them once
		// and offer /agy patch-cleanup. Never auto-edits the install.
		try {
			if (!loadConfig().patchCleanupNotified && patchStatus().present) {
				// Flag after surfacing, not before: headless sessions log to
				// stderr (ctx.ui.notify is a no-op without a UI), so the notice
				// is never silently dropped.
				const msg =
					"Your pi install still carries the old pi.invokeTool patch. It is unused and harmless; a pi update also removes it. To restore the original files from the backup now: /agy patch-cleanup";
				if (ctx.hasUI) ctx.ui.notify(msg, "info");
				else console.error(`[antigravity-bridge] ${msg}`);
				saveConfig({ patchCleanupNotified: true });
			}
		} catch {
			/* detection is best-effort */
		}
		// Bridge failure logger. Routine lifecycle (listening,
		// bridge-config-written/removed, closed) is normal startup/teardown
		// traffic: toasting it every session, or pinning it via stderr in
		// headless mode, was noise. Only genuine failures surface - as a
		// warning toast (ctx.ui.notify, ephemeral) or stderr when headless.
		// Per-turn success events (list-tools / call-tool) stay silent.
		const mcpLog = (s: string, d?: unknown) => {
			const failures = new Set([
				"http-error", "bridge-config-write-failed", "call-tool-fail",
				"transport-error", "handleRequest-error", "request-error",
				"request-handler-error", "unauthorized",
			]);
			// Daily file log gets every bridge event (call-tool/list-tools
			// traffic included - it is how a parked round-trip is traced); the
			// filters below only decide what reaches the user. Bridge calls
			// start/end at info (one record per tool call, the fragile-path
			// skeleton); list-tools and startup chatter stay verbose.
			// Routine abort traffic (failAll on turn end / session shutdown
			// answers every parked call with an error) is not a fault: debug
			// only. Any other call-tool-fail is a real rejection (e.g. "no
			// active antigravity turn" from a client that should not see the
			// bridge) and lands at error tier - default mode records errors
			// only, so this is the sole durable trace of the incident.
			const detail = (d as { msg?: string } | undefined)?.msg ?? "";
			const routineAbort =
				s === "call-tool-fail" &&
				(detail.includes(FAIL_REASON_TURN_END) ||
					detail.includes(FAIL_REASON_SHUTDOWN) ||
					detail.includes(FAIL_REASON_AGENT_END));
			const level = !failures.has(s)
				? s === "call-tool" || s === "call-tool-ok"
					? "info"
					: "debug"
				: routineAbort
					? "debug"
					: s === "call-tool-fail"
						? "error"
						: "warn";
			fileLog.log(s, d, level);
			if (routineAbort) return;
			if (!failures.has(s)) return;
			const msg = `[antigravity-bridge mcp] ${s}${d !== undefined ? " " + JSON.stringify(d) : ""}`;
			if (ctx.hasUI) ctx.ui.notify(msg, "warning");
			else console.error(msg);
		};
		// Sweep crashed sessions even when the bridge is disabled.
		sweepStaleBridgeServers();
		sweepStaleBridgeDirs();
		sweepStagedAgyHomes();
		// Start the bridge unless the user turned it off. No patch gate, no
		// consent flow: calls route through pi's normal toolUse loop. The
		// approval gate rides the same listener, so an active gate keeps it
		// running even with bridgeTools "none" (no pi tools are listed):
		// hiding pi tools from agy must never un-gate agy's native tools.
		const bridgeMode: BridgeTools = loadConfig().bridgeTools;
		// One resolution per session_start: the staging block below must gate
		// on the SAME verdict, or a mid-start flip leaves the gate unstaged
		// while gateUnavailable says pending (every turn refused until restart).
		const gateMode = resolveGateMode(loadConfig().approvals.gateMode, detectPermissionGateExtensions());
		if (mcpHandle) return; // already running (reload re-fires session_start)
		gateUnavailable = gateMode === "off" ? undefined : "approval gate not staged yet";
		if (bridgeMode === "none" && gateMode === "off") return; // user opted out
		// pi loads project skill locations only after the project is trusted;
		// mirror that gate. Global skill dirs are always scanned.
		const skills: SkillLite[] = scanSkills(ctx.isProjectTrusted() ? { projectDir: process.cwd() } : {});
		const listTools = () => {
			// /mcp and pi.setActiveTools() update the same live catalog. ACP gets
			// this endpoint through session/new or session/load; no global config write.
			const mode = loadConfig().bridgeTools;
			const authorized = getBridgeTools();
			const extras = resolveDirectToolExtras(engine, leanAgent);
			const { directDefs, proxiedForInfo } = bridgeCatalogSplit(authorized, { mode, lean: leanAgent, extras });
			const tools: McpToolDef[] = [...directDefs];
			if (mode !== "none" && proxiedForInfo.length > 0) {
				tools.push(bridgeToolInfoDef(proxiedForInfo), bridgeCallToolDef());
			}
			if (skills.length > 0 && mode !== "none") {
				tools.push({
					name: ACTIVATE_SKILL_TOOL_NAME,
					description: `Activate a pi Agent Skill by name. Catalog:\n${catalogSummary(skills)}`,
					inputSchema: activateSkillSchema(skills) as object,
					annotations: READ_ONLY_ANNOTATIONS,
				});
			}
			// Bridge-local, like activate_skill: answered from the escalation
			// registry without a pi round-trip. Pairs with the STILL RUNNING
			// early-ack that keeps slow calls under agy's ~180s request deadline.
			tools.push({
				name: POLL_TOOL_NAME,
				description:
					"Fetch the result of a long-running bridge tool call that answered STILL RUNNING with a callId. The poll blocks up to 110 seconds for the result; call it again immediately if it still reports running.",
				inputSchema: {
					type: "object",
					properties: { callId: { type: "string", description: "callId from the STILL RUNNING answer" } },
					required: ["callId"],
				},
				annotations: READ_ONLY_ANNOTATIONS,
			});
			if (extras.size > 0) {
				// agy acp silently drops large tool declarations over its per-model
				// byte budget (fc95fd3), so the FULL tools/list size is the number a
				// user needs when an extra or a default goes missing. Measured here,
				// after every def is pushed; info-level, so /agy doctor also carries
				// the size for users who never run with AGY_DEBUG.
				fileLog.log("direct-tools-promoted", { extras: [...extras], directTools: directDefs.length, declarationBytes: Buffer.byteLength(JSON.stringify(tools)) }, "info");
			}
			return tools;
		};
		// activate_skill never round-trips through pi: the bridge answers it
		// directly by reading the SKILL.md (pi has no skill tool to execute).
		const bridgeOnToolCall = (
			callId: string,
			name: string,
			args: Record<string, unknown>,
			signal: AbortSignal,
		) => {
			// Bridge-local, like activate_skill: answered from the escalation
			// registry, never parked into pi.
			if (name === POLL_TOOL_NAME) {
				const wanted = typeof args.callId === "string" ? args.callId : "";
				mcpLog("poll-tool", { callId: wanted });
				return answerPoll(roundTrips, wanted, signal, mcpLog, { handoffAfter: loadConfig().pollHandoffAfter });
			}
			if (name === TOOL_INFO_TOOL_NAME) {
				// Same split as tools/list, so the pair listing can never
				// contradict the advertised catalog (bridgeCatalogSplit owns the
				// codemode-mode and lean gates).
				const { proxiedForInfo } = bridgeCatalogSplit(getBridgeTools(), {
					mode: loadConfig().bridgeTools,
					lean: leanAgent,
					extras: resolveDirectToolExtras(engine, leanAgent),
				});
				return Promise.resolve(formatBridgeToolInfo(proxiedForInfo, args.names));
			}
			const dispatchPiTool = (targetName: string, targetArgs: Record<string, unknown>) =>
				roundTrips.onToolCall(callId, targetName, targetArgs, signal).then((r) => {
					// Early-ack: answer the HTTP request before agy's ~180s client
					// deadline with a poll handle; pi keeps executing meanwhile.
					if (!("escalated" in r)) return r;
					mcpLog("call-tool-escalated", { name: targetName, callId: r.callId });
					return formatEscalatedAck(r, { immediateHandoff: loadConfig().pollHandoffAfter === 0 });
				});
			if (name === CALL_TOOL_NAME) {
				const parsed = parseBridgeCallRequest(args, getBridgeTools());
				if (!parsed.ok) {
					return Promise.resolve({ content: [{ type: "text", text: parsed.error }], isError: true });
				}
				return dispatchPiTool(parsed.name, parsed.args);
			}
			if (name !== ACTIVATE_SKILL_TOOL_NAME) {
				// Direct calls by tool name stay authorized so cached schemas from
				// earlier sessions still work, while disabled/hidden tools stay blocked.
				if (!getBridgeTools().some((tool) => tool.name === name)) {
					return Promise.resolve({ content: [{ type: "text", text: `Pi tool ${name} is not active or not exposed to Antigravity` }], isError: true });
				}
				return dispatchPiTool(name, args);
			}
			const wanted = typeof args.name === "string" ? args.name : "";
			const skill = loadConfig().bridgeTools !== "none" ? findSkillByName(skills, wanted) : undefined;
			const body = skill ? readSkillBody(skill) : `unknown skill: ${wanted || "(none given)"}`;
			return Promise.resolve({
				content: [
					{
						type: "text",
						text: skill ? `${body}\n\n[skill resources dir: ${skill.dir}]` : `Error: ${body}`,
					},
				],
				isError: !skill,
			});
		};
		const r = await realmSession.attachBridge(
			{
				listTools,
				onToolCall: bridgeOnToolCall,
				onApproval: (ticket, payload) => roundTrips.onApproval(ticket, payload),
			},
			mcpLog,
		);
		if (r.ok && r.handle) {
			mcpHandle = r.handle;
			// Entries a crashed delegation left suppressed are healed here,
			// but only when no live delegation is in
			// flight anywhere (marker-aware heal). A blind re-enable used to
			// un-hide the bridge during another session's active delegation.
			// Global-config hygiene runs on BOTH engines: a crashed stream-json
			// session must not leave dead-pid entries or stuck suppression flags
			// for the next one.
			if (r.first) healBridgeSuppression();
			// ACP supplies the bridge per-session (session/new | session/load).
			// stream-json skips the global file entirely when the isolated home
			// is active (issue #14): this session's bridge rides the staged
			// config instead, so no other agy on the machine can see or call it.
			// bridgeTools "none" skips it too: with no pi tools exposed, a global
			// entry would only announce the listener to agy processes the user
			// opted out of; the gate needs no registration (its hook rides the
			// session's own add-dir).
			if (engine === "stream-json" && !streamHome.isolated && bridgeMode !== "none") {
				if (r.first) {
					registerBridgeServer({
						pid: process.pid,
						port: r.handle.port,
						token: r.handle.realmToken,
						tokenHeader: TOKEN_HEADER,
					});
				}
			} else if (streamHome.path) {
				// Bridge enabled after the home was staged without one: refresh
				// the staged copy directly. agy reads the home once at spawn;
				// the running child sees it on its next start.
				try {
					writeOwnBridgeEntry(streamHome.path, { pid: process.pid, port: r.handle.port, token: r.handle.token, tokenHeader: TOKEN_HEADER });
				} catch (err) {
					fileLog.log("stream-home-entry-failed", { error: String(err) }, "warn");
				}
			}
			if (streamHome.fallbackReason) {
				// Isolation degraded to the legacy global path: say so once.
				const msg = `[antigravity-bridge] ${streamHome.fallbackReason}; using the global MCP registration (issue #14 isolation unavailable).`;
				if (ctx.hasUI) ctx.ui.notify(msg, "warning");
				else console.error(msg);
			}
			// --- Approval gate (docs/TODO.md 2.5) ------------------------------
			// agy native tool calls pass through a pi-side approval: a PreToolUse
			// hook parks in the bridge, the provider emits a shadow toolUse, and
			// pi's permission extensions gate it like any native call. Off until
			// enabled (auto = on only when a third-party gate extension exists).
			{
				const cfg = loadConfig();
				const mode = gateMode;
				gateActive = mode !== "off";
				if (mode !== "off" && engine === "acp") {
					// Staged-home hook delivery is probe-verified on agy 1.5.12
					// only (issue #18); older ACP builds may not honor it. Warn
					// so a silently inert gate is at least visible in the log.
					const cli = await checkAgyCliVersion(resolveAgyBinary());
					if (cli.status === "ok" && agyVersionVerdict(cli.raw, "1.5.12").status === "unsupported") {
						fileLog.log("approval-gate-agy-version-unverified", { version: cli.raw }, "warn");
					}
				}
				// Legacy cleanup (issue #5): 1.6.x staged the gate into the shared
				// workspace hooks.json, where standalone IDE/CLI sessions load it.
				// Staging now lives in the session-private add-dir; sweep groups left
				// behind by dead sessions from the old scheme. Live sessions' and
				// foreign groups are never touched.
				if (r.first) {
					const sweptLegacy = sweepWorkspaceGateGroups(process.cwd());
					if (sweptLegacy > 0) fileLog.log("approval-workspace-swept", { swept: sweptLegacy }, "info");
				}
				if (mode === "off") {
					// Gate off: drop this session's private hooks file.
					const unstaged = removeGateHooks();
					if (unstaged.wrote) fileLog.log("approval-unstaged", unstaged, "info");
					realm.setApprovalGateTools("changes");
				} else {
					const shadowCheckNames = GATE_TOOL_KINDS.filter((name) => !registeredShadowTools.has(name));
					const collisions = mode === "shadow" ? findToolCollisions(pi.getAllTools(), shadowCheckNames) : [];
					if (collisions.length > 0) {
						const summary = collisions
							.map((c) => `${c.name} (${c.path || c.source || "unknown source"})`)
							.join(", ");
						const reason = `shadow approval gate collides with ${summary}; set approvals.gateMode to "dedicated" or disable the conflicting extension`;
						removeGateHooks();
						gateUnavailable = reason;
						fileLog.log("approval-shadow-collision", { collisions }, "error");
						return;
					}
					// Script: per-realm file; 0600 because the realm token is
					// embedded (peer review 2026-09-07). Re-stage idempotently so
					// a partial failure on an earlier session never leaves the
					// gate un-staged while gateActive is true.
					const scriptPath = approvalHookScriptPath();
					fs.mkdirSync(path.dirname(scriptPath), { recursive: true, mode: 0o700 });
					fs.writeFileSync(
						scriptPath,
						hookScriptSource({
							port: r.handle.port,
							token: r.handle.realmToken,
							deadlineMs: APPROVAL_PARK_MS,
						}),
						{ mode: 0o600 },
					);
					// Private per-realm staging (issue #5 isolation): the gate group goes
					// into the bridge add-dir that ONLY this process's agy receives.
					const gateTools = cfg.approvals.gateTools;
					// Latch the coverage the hooks are staged with: the approval server
					// and AskAntigravity read this value, never live config, so a
					// mid-session change cannot drift from the staged matcher.
					realm.setApprovalGateTools(gateTools);
					const staged = stageGateHooks(bridgeMcpConfigDir(), {
						port: r.handle.port,
						token: r.handle.realmToken,
						scriptPath,
						parkBudgetMs: APPROVAL_PARK_MS,
						gateTools,
					});
					fileLog.log("approval-staged", { mode, script: scriptPath, ...staged }, staged.wrote ? "info" : "debug");

					// Gate bases: factory twins of pi's own builtins (public API).
					// pi.getAllTools() is unusable here: it returns ToolInfo, which
					// strips execute. Shadow mode delegates non-marker calls to the
					// twins (keeping shellCommandPrefix/shellPath); dedicated mode
					// uses only label and parameter schema and never executes locally.
					const gateCwd = process.cwd();
					const toolBase: AnyToolDefinition = {
						name: DEDICATED_GATE_TOOLS.tool,
						label: "Tool",
						description: "",
						parameters: Type.Object({
							tool: Type.String({ description: "agy native tool name." }),
							path: Type.Optional(Type.String({ description: "File path argument, when the call carries one." })),
							args: Type.Optional(Type.Any({ description: "Raw agy tool arguments." })),
						}),
						execute: async () => {
							throw new Error("approval gate: agy_tool never executes locally.");
						},
					} as unknown as AnyToolDefinition;
					const bases: Record<GateAllKind, AnyToolDefinition> = {
						bash: (mode === "shadow"
							? createBashToolDefinition(gateCwd, bashSettingsOptions(pi))
							: createBashToolDefinition(gateCwd)) as unknown as AnyToolDefinition,
						write: createWriteToolDefinition(gateCwd) as unknown as AnyToolDefinition,
						edit: createEditToolDefinition(gateCwd) as unknown as AnyToolDefinition,
						read: createReadToolDefinition(gateCwd) as unknown as AnyToolDefinition,
						tool: toolBase,
					};
					// Shadow mode only shadows the mutating builtins; read/tool are
					// dedicated-only whatever the gate mode (issue #79).
					const shadowKinds: GateToolKind[] = mode === "shadow" ? [...GATE_TOOL_KINDS] : [];
					const dedicatedKinds: GateAllKind[] =
						mode === "dedicated"
							? gateTools === "all"
								? [...GATE_TOOL_KINDS, ...DEDICATED_ONLY_GATE_KINDS]
								: [...GATE_TOOL_KINDS]
							: gateTools === "all"
								? [...DEDICATED_ONLY_GATE_KINDS]
								: [];
					const askMode = cfg.approvals.mode;
					const policy: GatePolicy = async ({ tool, params, ctx }) => {
						if (askMode === "allow") return { allow: true };
						if (askMode === "deny") {
							return { allow: false, reason: `blocked by approval gate (mode: deny): ${tool}` };
						}
						const extCtx = ctx as { hasUI?: boolean; ui?: Pick<ExtensionUIContext, "confirm"> } | undefined;
						if (!extCtx?.hasUI || typeof extCtx.ui?.confirm !== "function") {
							return { allow: false, reason: `approval gate: no UI to approve ${tool} (headless)` };
						}
						const what =
							typeof params.command === "string"
								? params.command
								: typeof params.path === "string"
									? params.path
									: JSON.stringify(stripMarkerFields(params)).slice(0, 200);
						// Dialog lock: parallel agy tool approvals queue up instead of
						// clobbering the live dialog (which silently loses the approval).
						// Capture the narrowed method: TS drops the guard's narrowing
						// inside the deferred closure.
						const uiConfirm = extCtx.ui.confirm.bind(extCtx.ui);
						const ok = await withDialogLock(() =>
							uiConfirm(`agy ${tool}?`, what, { timeout: APPROVAL_PARK_MS }),
						);
						return ok ? { allow: true } : { allow: false, reason: `declined in pi (agy ${tool})` };
					};
					const handle = r.handle;
					for (const kind of shadowKinds) {
						pi.registerTool(
							createShadowTool(bases[kind], policy, { verifyTicket: (t) => handle.approvals.has(t) }),
						);
						registeredShadowTools.add(kind);
					}
					for (const kind of dedicatedKinds) {
						pi.registerTool(
							createDedicatedGateTool(kind, bases[kind], policy, { verifyTicket: (t) => handle.approvals.has(t) }),
						);
					}
					if (dedicatedKinds.length > 0) {
						const registeredNames = new Set(pi.getAllTools().map((t) => t.name));
						const dropped = dedicatedKinds.map((kind) => DEDICATED_GATE_TOOLS[kind]).filter((name) => !registeredNames.has(name));
						if (dropped.length > 0) {
							const reason = `dedicated approval gate tools were filtered out by pi (${dropped.join(", ")}); add them to --tools or avoid --no-tools`;
							removeGateHooks();
							gateUnavailable = reason;
							fileLog.log("approval-dedicated-filtered", { dropped }, "error");
							return;
						}
						// Info, not warn: the toast repeated a deliberate two-knob choice on
						// every session start (issue #80); /agy doctor shows the state.
						if (askMode === "allow") {
							fileLog.log(
								"approval-dedicated-allow",
								{
									message: `dedicated gate mode with approvals.mode=allow leaves ${dedicatedKinds.map((kind) => DEDICATED_GATE_TOOLS[kind]).join("/")} ungated by third-party extensions`,
								},
								"info",
							);
						}
					}
					// The park is wired ONLY after the gate tools are registered: an
					// approval toolUse must never dispatch to the REAL builtin and
					// execute locally.
					roundTrips.approvalGateMode = mode === "dedicated" ? "dedicated" : "shadow";
					roundTrips.approvalGateTools = gateTools;
					roundTrips.approvalPark = handle.approvals;
					gateUnavailable = undefined;
				}
			}
		} else {
			if (gateUnavailable) gateUnavailable = `MCP listener failed: ${r.reason}`;
			console.error(`[antigravity-bridge] MCP tool bridge disabled: ${r.reason}`);
		}
	});
	// Separate handler so early returns above never skip ACP prewarm (issues #97, #99).
	// Defer once so synchronous session_start registrations settle before spawning;
	// stagedHooksKey recycles an idle connection before the next turn if tools or policy drift.
	let pendingPrewarm: ReturnType<typeof setImmediate> | undefined;
	pi.on("session_start", (_event, ctx) => {
		if (pendingPrewarm !== undefined) {
			clearImmediate(pendingPrewarm);
			pendingPrewarm = undefined;
		}
		if (engine !== "acp") return;
		if (ctx.model && ctx.model.provider !== "antigravity") return;
		const cfg = loadConfig();
		if (cfg.acp.leanAgentOptIn) return;
		const cwd = ctx.cwd;
		pendingPrewarm = setImmediate(() => {
			pendingPrewarm = undefined;
			void acpDriver.prewarm(cwd).catch((err) => {
				fileLog.log("acp-prewarm-failed", { error: String(err) }, "debug");
			});
		});
	});
	pi.on("session_shutdown", async () => {
		if (pendingPrewarm !== undefined) {
			clearImmediate(pendingPrewarm);
			pendingPrewarm = undefined;
		}
		// The UI is going away; a later auth-url must fall back to stderr
		// instead of toasting into a dead UI (where it would be lost).
		activeUi = null;
		const h = mcpHandle;
		mcpHandle = null;
		try {
			// "recycle", NOT "shutdown": pi fires session_shutdown on /new, /resume
			// and /fork (docs/extensions.md session lifecycle), not only on process
			// exit. The drivers are process-lifetime singletons; closing them with
			// "shutdown" latched them permanently and every later turn failed with
			// "ACP driver is shut down." (regression 2026-09-07). Recycle kills the
			// connection now; the next turn respawns it. Always release the staged
			// home here so /reload never leaks old-factory dirs; surviving drivers
			// re-stage at the exact same path via their fixed #homeTag.
			await streamDriver.close("recycle", "session shutdown");
			await acpDriver.close("recycle", "session shutdown");
			await isolatedCompletions.closeAll("session shutdown");
			acpDriver.releaseHome();
			roundTrips.failAll(FAIL_REASON_SHUTDOWN);
			await h?.close();
			hiddenBridgeTools.clear();
		} finally {
			// Leaving the realm revokes this session's route; only the last session
			// to leave tears down the shared listener and per-realm artifacts.
			await realmSession?.leave();
			realmSession = null;
		}
	});
}

// --- /agy command -----------------------------------------------------------

interface AgyCommandCtx {
	entries: AgyModelEntry[];
	store: SessionStore;
	usingFallback: boolean;
	driver: TurnDriver;
	acpDriver: AcpDriver;
	/** Engine latched at extension load (see the provider wiring note). */
	engine: Engine;
	/** Lean latch (engine acp + opt-in), same lifetime as engine. */
	leanAgent: boolean;
	getMcpPort: () => number | null;
	getGateUnavailable: () => string | undefined;
	/** Codemode routing policy state last staged into an ACP home (undefined: none yet). */
	getStagedCodemodePolicy: () => CodemodePolicyState | undefined;
	/** Whether the last codemode routing hook staging attempt failed. */
	getCodemodeStagingFailed: () => boolean;
	/** stream-json MCP-home isolation state (issue #14): false when the CLI
	 *  refused --gemini_dir or a sandbox override kept the legacy path. */
	streamIsolated: boolean;
	bridgeTools: () => Array<{ name: string }>;
	hiddenBridgeTools: Set<string>;
	/** Daily file logger (src/daily-log.ts); command + doctor surfacing. */
	fileLog: DailyLogger;
	/** Live subagent roster (folded in the provider); /agy subagents. */
	roster: SubagentRoster;
	pendingCompactionHandoff: Set<string>;
	checkAgySetup: (ctx: { ui: ExtensionUIContext; mode: string }, engine: Engine, explicit?: boolean) => Promise<void>;
	setActiveUi: (ui: ExtensionUIContext) => void;
}

interface PendingConfig {
	mode?: AgyMode;
	readOnly?: boolean;
	skipPermissions?: boolean;
	defaultModel?: string;
	defaultThinking?: ThinkingTier;
	turnTimeoutMin?: number;
	askTool?: boolean;
	webTools?: boolean;
	bridgeTools?: BridgeTools;
	digest?: boolean;
	systemPrompt?: boolean;
	acp?: Partial<AcpConfig>;
	approvals?: GateConfig;
}

/** Doctor line for direct-tools.txt: which names are live, which ignored and
 *  why (the file is a silent no-op in four ways: lean, stream-json, codemode
 *  mode, inactive names), and the apply-on-reload semantics. */
function doctorDirectToolsLines(ctx: AgyCommandCtx): string[] {
	const names = [...readDirectTools()];
	if (names.length === 0) return [];
	if (ctx.engine !== "acp") return [`  direct-tools:  ${names.length} name(s) in ${DIRECT_TOOLS_FILE} inactive on stream-json (ACP-only)`];
	if (ctx.leanAgent) return [`  direct-tools:  ${names.length} name(s) in ${DIRECT_TOOLS_FILE} inactive under lean agent`];
	const mode = loadConfig().bridgeTools;
	const authorized = ctx.bridgeTools();
	const live: string[] = [];
	const ignored: string[] = [];
	for (const name of names) {
		if (name === "codemode" && mode !== "codemode") ignored.push("codemode (stays proxied, issue #57)");
		else if (authorized.some((tool) => tool.name === name)) live.push(name);
		else ignored.push(`${name} (not active in pi)`);
	}
	// The one number a user needs when agy silently drops a declaration over
	// its per-model byte budget (fc95fd3): the full direct-catalog size.
	const { directDefs } = bridgeCatalogSplit(authorized, { mode, lean: ctx.leanAgent, extras: resolveDirectToolExtras(ctx.engine, ctx.leanAgent) });
	const size = `direct declarations ${Buffer.byteLength(JSON.stringify(directDefs))} bytes`;
	const parts = [
		live.length > 0 ? `live: ${live.join(", ")}` : "no live names",
		ignored.length > 0 ? `ignored: ${ignored.join(", ")}` : "",
		size,
	].filter(Boolean).join("; ");
	return [`  direct-tools:  ${parts} (edits apply on the next conversation or /reload)`];
}

function settingsRows(ctx: AgyCommandCtx): string[] {
	const config = loadConfig();
	const perm = config.skipPermissions ? "auto-approved (DANGEROUS)" : "prompt (hangs in -p)";
	// padEnd keyed to the longest label ("AskAntigravity thinking:") so the
	// value column stays aligned as labels grow. Doctor-only state (engine,
	// models, sessions, config path) lives in /agy doctor, not here: one
	// surface per concern — this is the config surface, doctor is health.
	const row = (label: string, value: string) => `  ${label.padEnd(24)} ${value}`;
	return [
		row("mode:", config.mode),
		row(
			"readOnly:",
			config.readOnly ? "on (provider turns are refused)" : "off",
		),
		row("permissions:", perm),
		row("AskAntigravity tool:", config.askTool ? "on" : "off"),
		row("Web tools:", config.webTools ? "on" : "off"),
		row("Background watch:", config.backgroundWatch ? "on" : "off"),
		row("AskAntigravity model:", config.defaultModel),
		row("AskAntigravity thinking:", config.defaultThinking),
		row("bridge tools:", config.bridgeTools),
		row("digest:", config.digest ? "on" : "off"),
		row("system prompt:", config.systemPrompt ? "on" : "off"),
		row("ACP elicitation:", config.acp.elicitation ? "on" : "off"),
		// issue #23: unparseable hand-edited values must not fail silently.
		...(config.parseWarnings ?? []).map((w, i) => row(i === 0 ? "config warnings:" : "", w)),
	];
}

function statusText(ctx: AgyCommandCtx): string {
	const config = loadConfig();
	const source = ctx.usingFallback ? "fallback (agy models failed)" : "discovered";
	return [
		"Antigravity bridge",
		`  engine:        ${config.engine}${config.engine === "stream-json" ? " (agy CLI fallback)" : " (agy acp)"}`,
		`  models:        ${ctx.entries.length} ${source}`,
		...settingsRows(ctx),
		`  sessions:      ${ctx.store.size} bound`,
		`  config:        ${configPath()}`,
		"",
		"Subcommands: /agy auth, /agy auth-manual, /agy engine stream-json|acp, /agy mode plan|accept-edits, /agy readonly on|off, /agy permissions on|off, /agy ask on|off, /agy model <alias>, /agy thinking low|medium|high|xhigh, /agy agent <name|off>, /agy subagents, /agy quota, /agy artifacts [open <n|name>], /agy tasks [tail <id>], /agy bridge all|mcp|codemode|none, /agy tools [hide|show <name>|reset], /agy web on|off, /agy digest on|off, /agy system-prompt on|off, /agy timeout <1-1440|off>, /agy patch-cleanup, /agy clear, /agy doctor",
	].join("\n");
}


function registerAgyCommand(pi: ExtensionAPI, ctx: AgyCommandCtx): void {
	pi.registerCommand("agy", {
		description:
			"Antigravity provider: doctor (health + settings), settings picker, clear sessions. Usage: /agy [doctor|auth|auth-manual|engine stream-json|acp|mode plan|accept-edits|readonly on|off|permissions on|off|ask on|off|model <alias>|thinking low|medium|high|xhigh|agent <name|off>|subagents|quota|sessions|artifacts [open <n|name>]|tasks [tail <id>]|bridge all|mcp|codemode|none|tools [hide|show <name>|reset]|web on|off|digest on|off|system-prompt on|off|elicitation on|off|timeout <1-1440|off>|patch-cleanup|clear]",
		handler: async (args, cmdCtx: ExtensionCommandContext) => {
			const ui = cmdCtx.ui;
			if (ui) ctx.setActiveUi(ui);
			const mode = cmdCtx.mode;
			const sub = (args ?? "").trim().split(/\s+/)[0]?.toLowerCase();
			const val = (args ?? "").trim().split(/\s+/)[1]?.toLowerCase();
			ctx.fileLog.log("agy-command", { args }, "info");

			// Direct subcommands work everywhere (headless + TUI).
			if (sub === "clear") {
				ctx.store.clear();
				ctx.pendingCompactionHandoff.clear();
				ui?.notify("Cleared all antigravity session bindings.", "info");
				return;
			}
			if (sub === "sessions") {
				if (ctx.engine !== "acp") {
					ui?.notify("sessions import requires the ACP engine. /agy engine acp, then restart pi.", "warning");
					return;
				}
				if (ctx.acpDriver.activeHandle) {
					ui?.notify("Wait for the current Antigravity turn to finish before listing sessions.", "warning");
					return;
				}
				let sessions: Awaited<ReturnType<AcpDriver["listSessions"]>>;
				try {
					sessions = await ctx.acpDriver.listSessions(cmdCtx.cwd);
				} catch (err) {
					ui?.notify(`Could not list Antigravity sessions: ${err instanceof Error ? err.message : String(err)}`, "error");
					return;
				}
				if (sessions.length === 0) {
					ui?.notify("No saved Antigravity sessions found.", "info");
					return;
				}
				const shown = sessions.slice(0, 30);
				const labels = shown.map((session, index) => {
					const title = session.title?.trim() || "(untitled)";
					const when = session.updatedAt ? ` ${session.updatedAt}` : "";
					return `${index + 1}. ${title}${when} [${session.sessionId.slice(0, 8)}]`;
				});
				const listing = `showing ${shown.length} of ${sessions.length}`;
				if (!ui) {
					console.log([`antigravity sessions (${listing}):`, ...labels].join("\n"));
					return;
				}
				const picked = await withDialogLock(() =>
					ui.select(`Import an Antigravity session into a new Pi session (${listing})`, labels),
				);
				if (picked === undefined) return;
				const pickedIndex = labels.indexOf(picked);
				if (pickedIndex < 0) return;
				const target = shown[pickedIndex]!;
				const updatedMs = target.updatedAt ? Date.parse(target.updatedAt) : Number.NaN;
				const importer = new SessionReplayImporter({
					timestamp: Number.isFinite(updatedMs) ? updatedMs : undefined,
				});
				const model = cmdCtx.model?.provider === "antigravity" ? cmdCtx.model.id : "gemini-4-neon";
				let forkedId: string;
				try {
					forkedId = await ctx.acpDriver.replaySession(target.sessionId, target.cwd || cmdCtx.cwd, (update) =>
						importer.push(update, { model, sessionId: target.sessionId }),
					);
				} catch (err) {
					ui.notify(`Could not import session ${target.sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`, "error");
					return;
				}
				const messages = importer.finish({ model, sessionId: target.sessionId });
				if (messages.length === 0) {
					ui.notify(`Antigravity session ${target.sessionId.slice(0, 8)} replayed no messages; import cancelled.`, "warning");
					return;
				}
				const title = target.title?.trim();
				const created = await cmdCtx.newSession({
					setup: async (sessionManager) => {
						for (const message of messages) sessionManager.appendMessage(message);
						if (title) sessionManager.appendSessionInfo(title);
					},
					withSession: async (replacedCtx) => {
						const sid = (replacedCtx.sessionManager as { getSessionId?: () => string }).getSessionId?.();
						if (!sid) {
							replacedCtx.ui.notify("Could not determine the new Pi session id; Antigravity session not bound.", "error");
							return;
						}
						const key = sessionKey({ sessionId: sid }, replacedCtx.cwd, ctx.engine, ctx.leanAgent);
						const last = messages[messages.length - 1];
						ctx.store.set(key, {
							conversationId: forkedId,
							lastStepIdx: -1,
							lastMessageCount: messages.length,
							...(last ? { digestBoundary: boundaryFingerprint(last) } : {}),
						});
						replacedCtx.ui.notify(
							`Imported Antigravity session "${title || target.sessionId.slice(0, 8)}" (${messages.length} messages, forked copy). Select an antigravity model to continue it.`,
							"info",
						);
					},
				});
				if (created.cancelled) ui.notify("Session import cancelled.", "info");
				return;
			}
			if (sub === "elicitation") {
				if (val === "on" || val === "off") {
					const next = saveConfig({ acp: { elicitation: val === "on" } });
					ui?.notify(
						next.acp.elicitation
							? "ACP elicitation on. The next ACP connection advertises form elicitation and routes agy questions through Pi dialogs; an idle connection reconnects automatically on next use."
							: "ACP elicitation off. The next ACP connection does not advertise form elicitation and agy falls back to chat text; an idle connection reconnects automatically on next use.",
						"info",
					);
				} else {
					ui?.notify(`ACP elicitation: ${loadConfig().acp.elicitation ? "on" : "off"}\nusage: /agy elicitation on|off`, "info");
				}
				return;
			}
			if (sub === "patch-cleanup") {
				const st = patchStatus();
				if (!st.present) {
					ui?.notify(
						st.root
							? `No invokeTool patch detected on pi ${st.version}. Nothing to clean.`
							: "Could not locate the installed pi package. Nothing cleaned.",
						"info",
					);
					return;
				}
				const r = restorePatch();
				ui?.notify(
					r.ok
						? `Restored ${r.restoredFiles.length} file(s) from ${r.backupDir}. The running session is unaffected; the files on disk are clean again.`
						: `patch-cleanup failed: ${r.reason}`,
					r.ok ? "info" : "error",
				);
				return;
			}
			if (sub === "timeout") {
				// Free-type entry point for the turn cap (the TUI picker only offers
				// presets). Same sanity rules as loadConfig: 1..MAX valid, off/0
				// disables, anything else rejected with the valid range.
				const live = loadConfig();
				const cur = live.turnTimeoutMin;
				if (!val) {
					ui?.notify(
						`Turn time cap: ${cur === 0 ? "off (no cap)" : `${cur}m`}. Usage: /agy timeout <1-${MAX_TURN_CAP_MIN}|off>. Default: off on an interactive pi, 20m headless.`,
						"info",
					);
					return;
				}
				const parsed = val === "off" ? 0 : parseCapMinutes(val, Number.NaN);
				if (Number.isNaN(parsed)) {
					ui?.notify(`Invalid turn cap "${val}". Use 1-${MAX_TURN_CAP_MIN} minutes, or off/0 to disable.`, "error");
					return;
				}
				saveConfig({ turnTimeoutMin: parsed });
				ui?.notify(
					parsed === 0
						? `Turn time cap disabled. The inactivity stall guard (${live.inactivityTimeoutMin}m silence) still applies.`
						: `Turn time cap set to ${parsed}m. Takes effect next turn.`,
					"info",
				);
				return;
			}
			if (sub === "engine") {
				if (val === "acp" || val === "stream-json") {
					if (val === "acp" && loadConfig().mode === "plan") {
						ui?.notify("mode is plan; provider plan turns are disabled on ACP. /agy mode accept-edits first.", "warning");
						return;
					}
					const next = saveConfig({ engine: val });
					if (next.engine !== "acp") {
						ui?.notify("engine set to stream-json. Takes effect on the next pi start (or /reload).", "info");
						return;
					}
					ui?.notify("engine set to acp. Turns will use `agy acp` and the CLI's existing authentication. Takes effect on the next pi start (or /reload).", "info");
					void ctx.checkAgySetup(cmdCtx, "acp", true);
				} else if (!val && mode === "tui" && ui) {
					// Same modal as the first-run wizard: switching engines deserves
					// the explanations, not a bare usage line. Semantics match the
					// direct path above: plan blocks acp and restart applies the switch.
					await runEngineModal(ui, ctx);
				} else {
					ui?.notify(`current engine: ${loadConfig().engine}\nusage: /agy engine stream-json|acp`, "info");
				}
				return;
			}
			if (sub === "auth") {
				ui?.notify(agyAuthenticationMessage(), "info");
				return;
			}
			if (sub === "auth-manual") {
				ui?.notify(
					[
						"Both engines use the agy CLI and its cached Google credentials.",
						"",
						"Install on Linux or macOS:",
						"  curl -fsSL https://antigravity.google/cli/install.sh | bash",
						"Install on Windows PowerShell:",
						"  irm https://antigravity.google/cli/install.ps1 | iex",
						"",
						agyAuthenticationMessage(),
					].join("\n"),
					"info",
				);
				return;
			}
			if (sub === "doctor") {
				const config = loadConfig();
				const engine = ctx.engine;
				const snap = (engine === "acp" ? ctx.acpDriver : ctx.driver).snapshot();
				const port = ctx.getMcpPort();
				const bin = resolveAgyBinary();
				ui?.setStatus("agy-doctor", "checking agy account…");
				let rawCliCheck: Awaited<ReturnType<typeof checkAgyCliVersion>>;
				let account: Awaited<ReturnType<typeof fetchAgyAccount>>;
				try {
					[rawCliCheck, account] = await Promise.all([
						checkAgyCliVersion(bin),
						fetchAgyAccount(bin),
					]);
				} finally {
					ui?.setStatus("agy-doctor", undefined);
				}
				const cliFloor = engine === "acp" ? MIN_AGY_ACP_VERSION : MIN_AGY_VERSION;
				const cliCheck = rawCliCheck.status === "ok" || rawCliCheck.status === "unsupported"
					? agyVersionVerdict(rawCliCheck.raw, cliFloor)
					: rawCliCheck;
				const lines = [
					"Antigravity doctor (no tokens spent)",
					`  engine:        ${engine}`,
					`  bridge:        ${config.bridgeTools}${port ? ` (port ${port})` : " (not running)"}`,
					...(config.bridgeTools === "codemode" && !pi.getActiveTools().includes("codemode")
						? ["  bridge:        codemode tool INACTIVE in pi; the engine sees a catalog without ACP's direct builtins or the codemode note. Activate with --tools codemode or the defaultTools setting."]
						: config.bridgeTools === "all" && !ctx.bridgeTools().some((tool) => tool.name === "codemode")
							? ["  bridge:        codemode inactive or session-hidden (pi registers it inactive by default); the engine catalog has no codemode tool. --tools codemode or the defaultTools setting adds the script batch surface."]
							: []),
					...doctorDirectToolsLines(ctx),
					`  driver:        ${snap.state}${snap.pid ? ` pid=${snap.pid}` : ""}${snap.conversationId ? ` session=${snap.conversationId.slice(0, 8)}` : ""}`,
					`  driver stats:  spawns=${snap.stats.spawns} turns=${snap.stats.turns} reused=${snap.stats.reused} recycles=${snap.stats.recycles}${snap.stats.lastRecycleReason ? ` (last: ${snap.stats.lastRecycleReason})` : ""}`,
					`  sessions:      ${ctx.store.size} bound`,
					`  models:        ${ctx.entries.length} ${ctx.usingFallback ? "FALLBACK (agy models failed)" : "discovered"}`,
					`  agy cli:       ${describeAgyVersionCheck(cliCheck)} (min ${cliFloor})`,
					`  account:       ${formatAgyAccountLine(account)}`,
					`  config:        ${configPath()}`,
					`  logs:          ${logsDir()} (attach recent days' files when reporting issues; set AGY_DEBUG=1 to capture details)`,
				];
				if (snap.engine === "acp" && snap.acp) {
					lines.push(
						`  acp session:   ${snap.acp.sessionId ?? "(none)"}`,
						`  acp server:    ${snap.acp.serverVersion ?? "unknown"}${snap.acp.agentTitle ? ` (${snap.acp.agentTitle})` : ""}`,
						`  acp stats:     prompts=${snap.acp.prompts} created=${snap.acp.sessionsCreated} loaded=${snap.acp.sessionsLoaded} kills=${snap.acp.kills} reconnects=${snap.acp.reconnects}`,
					);
					// Gate B watch: silent while the server offers no token counts; one
					// line the day it starts (then real usage mapping is worth wiring).
					if (snap.acp.usageSeen) {
						lines.push("  acp tokens:    NATIVE exact usage in PromptResponse");
					} else if (config.acp.usageEstimate !== "off") {
						lines.push(`  acp tokens:    ESTIMATED client-side (mode: ${config.acp.usageEstimate}; auto-off once the server sends real usage)`);
					}
				}
				if (snap.lifecycle.length > 0) {
					lines.push("  lifecycle (last 5):");
					for (const entry of snap.lifecycle.slice(-5)) lines.push(`    ${entry}`);
				}
				if (engine === "acp") lines.push("  acp transport: agy acp (shared CLI authentication, isolated MCP home)");
			const resolvedGateMode = resolveGateMode(config.approvals.gateMode, detectPermissionGateExtensions());
			const gateProblem = ctx.getGateUnavailable();
			if (gateProblem) {
				lines.push(`  approval gate: UNAVAILABLE (${gateProblem})`);
			} else if (resolvedGateMode === "dedicated") {
				lines.push(
					`  approval gate: dedicated (agy_bash, agy_write, agy_edit${config.approvals.gateTools === "all" ? ", agy_read, agy_tool" : ""}); third-party extensions matching bash/write/edit do not gate these calls, so approvals.mode=${config.approvals.mode} is the sole policy${config.approvals.mode === "allow" ? " (agy_* calls are NOT gated)" : ""}`,
				);
			}
			// Codemode native-tool routing policy (issue #86, extra rules #88).
			if (config.codemodeNativeTools === "deny") {
				const scopeOk = engine === "acp" && config.bridgeTools === "codemode" && !config.acp.leanAgentOptIn;
				const staged = ctx.getStagedCodemodePolicy();
				let fresh: CodemodePolicyState | null | undefined;
				const freshState = () => {
					if (fresh !== undefined) return fresh;
					fresh = scopeOk ? (() => {
						try {
							return activeCodemodePolicy(pi.getActiveTools(), { rules: config.codemodeNativeRules, elicitation: config.acp.elicitation });
						} catch {
							return null;
						}
					})() : null;
					return fresh;
				};
				const policyState = staged ?? freshState();
				if (policyState) {
					const changed =
						staged !== undefined && codemodePolicyFingerprint(staged) !== codemodePolicyFingerprint(freshState());
					const note =
						staged === undefined
							? ctx.getCodemodeStagingFailed()
								? " (staging failed; applies after reconnect)"
								: " (applies on the next turn)"
							: changed
								? " (config or tools changed; applies on the next turn)"
								: "";
					lines.push(
						`  codemode native tools: denied via PreToolUse policy (read=${policyState.read}, write=${policyState.write}, edit=${policyState.edit}, shell=${policyState.shell ?? "none"})${note}`,
					);
					for (const rule of policyState.rules ?? []) {
						const target = rule.pi ?? "always";
						const verdict = rule.denied
							? `denied${rule.allow ? `, except ${rule.allow}` : ""}`
							: `skipped: ${rule.skipped ?? "inactive"}`;
						lines.push(`  codemode native rule: ${rule.native} -> ${target} (${verdict})`);
					}
				} else if (ctx.getCodemodeStagingFailed()) {
					lines.push("  codemode native tools: policy inactive (staging failed; see the bridge log)");
				} else {
					lines.push(
						`  codemode native tools: policy inactive (${scopeOk ? "codemode tool is not active" : "needs engine acp, bridgeTools codemode, lean off"})`,
					);
				}
			} else if (Object.keys(config.codemodeNativeRules).length > 0) {
				lines.push(`  codemode native rules: ignored (codemodeNativeTools is not "deny")`);
			}
			if (engine === "acp" && resolvedGateMode !== "off"
				&& rawCliCheck.status === "ok" && agyVersionVerdict(rawCliCheck.raw, "1.5.12").status === "unsupported") {
				// Same condition as the session_start wiring warn, surfaced here
				// because a daily-log-only signal is easy to miss (review S2).
				lines.push(`  approval gate: ON but hook delivery is verified only on agy >= 1.5.12 (this: ${rawCliCheck.raw}; issue #18)`);
			}
				if (engine === "stream-json" && ctx.streamIsolated) lines.push("  stream transport: agy stream-json (shared CLI authentication, isolated MCP home)");
				if (engine === "stream-json" && !ctx.streamIsolated) lines.push("  stream transport: agy stream-json (shared CLI authentication, GLOBAL MCP registration: isolation unavailable)");
				// The bridge never uses ~/.gemini/antigravity-acp (its agy runs with the
				// default app-data-dir antigravity-cli), but another ACP client may use it
				// via --app-data-dir. Never call it unused or advise removing it (issue #77).
				const otherAgyDir = path.join(os.homedir(), ".gemini", "antigravity-acp");
				if (fs.existsSync(otherAgyDir)) {
					lines.push(`  other agy dir: ${otherAgyDir} is not used by this bridge. Another ACP client may use it (--app-data-dir). Do not remove it unless you are sure that no client does.`);
				}
				// The config surface lives here too, so doctor is the ONE status
				// surface (former /agy status is gone).
				lines.push("", "settings:", ...settingsRows(ctx));
				ui?.notify(lines.join("\n"), "info");
				return;
			}
			if (sub === "mode") {
				if (val === "plan" || val === "accept-edits") {
					if (val === "plan" && ctx.engine === "acp") {
						ui?.notify("plan cannot be enforced on provider turns: the CLI does not gate writes under plan (google-antigravity/antigravity-cli#1181), and provider plan turns are disabled on ACP. /agy mode accept-edits.", "warning");
						return;
					}
					const next = saveConfig({ mode: val as AgyMode });
					// readOnly fail-closes provider turns regardless of this knob;
					// never let the confirmation imply turns will run. loadConfig, not
					// next: saveConfig merges the raw file, so an env-only readOnly
					// would otherwise read as off here.
					const effectiveReadonly = loadConfig().readOnly;
					if (effectiveReadonly) {
						ui?.notify(`mode set to ${next.mode}, but readOnly is on: provider turns are refused. /agy readonly off to lift.`, "info");
					} else if (val === "plan") {
						ui?.notify(`mode set to plan: provider turns are REFUSED (the CLI does not gate writes under plan, google-antigravity/antigravity-cli#1181). Only the AskAntigravity tool uses this mode.`, "info");
					} else {
						ui?.notify(`mode set to ${next.mode}`, "info");
					}
				} else {
					const cfg = loadConfig();
					ui?.notify(
						`current mode: ${cfg.mode}${cfg.readOnly ? " (readOnly on: provider turns are refused)" : ""}\nusage: /agy mode plan|accept-edits`,
						"info",
					);
				}
				return;
			}
			if (sub === "readonly") {
				if (val === "on" || val === "off") {
					const next = saveConfig({ readOnly: val === "on" });
					ui?.notify(
						next.readOnly
							? "readOnly is on: provider turns and AskAntigravity are REFUSED (the agy CLI has no review-only enforcement on any path; probed 2026-10-07). Enforce read-only in the host, then /agy readonly off."
							: "readOnly off: provider turns follow /agy mode again.",
						"info",
					);
					// Compare effective vs saved: the env can force either direction
					// (AGY_READONLY=1 keeps refusals on after /agy readonly off;
					// AGY_READONLY=0 silently keeps readOnly off after /agy readonly on).
					if (loadConfig().readOnly !== next.readOnly) {
						ui?.notify(`AGY_READONLY is set in this environment and overrides the config: readOnly stays ${loadConfig().readOnly ? "on (refusing)" : "off"} until you unset it.`, "warning");
					}
				} else {
					const cfg = loadConfig();
					ui?.notify(
						`readOnly is ${cfg.readOnly ? "on (provider turns and AskAntigravity are refused)" : "off"}\nusage: /agy readonly on|off. Fail-closed: the CLI has no review-only enforcement on any path (probed 2026-10-07), so on = refuse.`,
						"info",
					);
				}
				return;
			}
			if (sub === "tasks") {
				const engine = ctx.engine;
				const snap = (engine === "acp" ? ctx.acpDriver : ctx.driver).snapshot();
				const conversationId = snap.conversationId ?? undefined;
				if (!conversationId) {
					ui?.notify("no Antigravity conversation bound yet; run a turn first.", "warning");
					return;
				}
				const dir = agyConversationDir(engine, conversationId);
				const rest = (args ?? "").trim().split(/\s+/);

				// /agy tasks tail <id>: last bytes of one task log into chat.
				// Resolved against the scanned list, not a rebuilt filename:
				// the id->filename convention must not live in two places.
				if (rest[0]?.toLowerCase() === "tail") {
					const id = Number(rest[1]);
					if (!Number.isInteger(id) || id < 0) {
						ui?.notify("usage: /agy tasks tail <id>. /agy tasks lists them.", "warning");
						return;
					}
					const tasks = await listAgyTasks(dir);
					const task = tasks.find((t) => t.id === id);
					if (!task) {
						ui?.notify(`no task #${id} in this conversation. /agy tasks lists them.`, "warning");
						return;
					}
					const tail = await tailAgyTaskLog(task.logPath);
					if (tail === "") {
						ui?.notify(`task #${id} has no readable log.`, "warning");
						return;
					}
					const lines = tail.split("\n");
					const body = lines.length > 40 ? `…\n${lines.slice(-40).join("\n")}` : tail;
					ui?.notify(`task #${id} tail:\n${body}`, "info");
					return;
				}

				// Dashboard form; r rescans by re-listing fresh.
				let tasks = await listAgyTasks(dir);
				if (tasks.length === 0) {
					ui?.notify("no background tasks recorded for this conversation.", "info");
					return;
				}
				if (!ui) {
					const lines = tasks.map((t) => {
						const state = t.livenessKnown ? (t.active ? "ACTIVE" : "idle") : "liveness?";
						return `#${t.id}  ${state}  ${t.bytes}B`;
					});
					console.log([`antigravity tasks (${tasks.length}):`, ...lines].join("\n"));
					return;
				}
				for (;;) {
					const action = await showTasksBrowser(ui, tasks, tasks[0]?.livenessKnown ?? false);
					if (action.type === "rescan") {
						tasks = await listAgyTasks(dir);
						if (tasks.length === 0) {
							ui?.notify("no background tasks recorded for this conversation.", "info");
						}
						continue;
					}
					break;
				}
				return;
			}
			if (sub === "artifacts") {
				const engine = ctx.engine;
				const snap = (engine === "acp" ? ctx.acpDriver : ctx.driver).snapshot();
				const conversationId = snap.conversationId ?? undefined;
				if (!conversationId) {
					ui?.notify("no Antigravity conversation bound yet; run a turn first.", "warning");
					return;
				}
				const dir = agyConversationDir(engine, conversationId);
				const rest = (args ?? "").trim().split(/\s+/).slice(1);
				const openWord = rest[0]?.toLowerCase();

				// /agy artifacts open <name|index>: direct open, no overlay.
				if (openWord === "open") {
					const artifacts = await listAgyArtifacts(dir);
					if (artifacts.length === 0) {
						ui?.notify("no artifacts in this conversation.", "info");
						return;
					}
					const target = rest.slice(1).join(" ").trim();
					if (target === "") {
						ui?.notify("usage: /agy artifacts open <name|index>. /agy artifacts lists them.", "warning");
						return;
					}
					const byIndex = /^\d+$/.test(target) ? Number(target) : undefined;
					const artifact =
						byIndex !== undefined
							? artifacts[byIndex]
							: artifacts.find((a) => a.name.toLowerCase() === target.toLowerCase()) ??
								(artifacts.filter((a) => a.name.toLowerCase().includes(target.toLowerCase())).length === 1
									? artifacts.find((a) => a.name.toLowerCase().includes(target.toLowerCase()))
									: undefined); // ambiguous or no match
					if (!artifact) {
						ui?.notify(`no unique artifact matches ${JSON.stringify(target)}. /agy artifacts lists them.`, "warning");
						return;
					}
					const openCmd = artifactOpenCommand();
					if (!openCmd) {
						ui?.notify(`no file-open handler for ${process.platform}; the file is at ${artifact.absolutePath}`, "warning");
						return;
					}
					// win32: hide console on detached spawns (issue #42, @JsonSong89).
					spawn(openCmd.cmd, [artifact.absolutePath], { detached: true, stdio: "ignore", shell: false, windowsHide: true }).unref();
					ui?.notify(`opened ${artifact.name}`, "info");
					return;
				}

				// Browser loop; r rescans by re-listing fresh. The first scan is
				// reused so the emptiness gate does not cost a second readdir pass.
				let artifacts = await listAgyArtifacts(dir);
				if (artifacts.length === 0) {
					ui?.notify("no artifacts in this conversation (media dirs appear once agy generates or receives files).", "info");
					return;
				}
				if (!ui) {
					// Headless: no overlay is possible; print the indexed list.
					const lines = artifacts.map((a, i) => `${i}  ${a.name} (${a.kind}, ${a.bytes}B)`);
					console.log([`antigravity artifacts (${artifacts.length}):`, ...lines].join("\n"));
					return;
				}
				for (;;) {
					const action = await showArtifactsBrowser(ui, artifacts);
					if (action.type === "rescan") {
						artifacts = await listAgyArtifacts(dir);
						continue;
					}
					if (action.type === "open") {
						const openCmd = artifactOpenCommand();
						if (!openCmd) {
							ui.notify(`no file-open handler for ${process.platform}.`, "warning");
							continue;
						}
						// win32: hide console on detached spawns (issue #42, @JsonSong89).
						spawn(openCmd.cmd, [action.artifact.absolutePath], { detached: true, stdio: "ignore", shell: false, windowsHide: true }).unref();
					}
					break;
				}
				return;
			}
			if (sub === "quota") {
				// Quota lives in the CLI's Google identity. A pure-ACP install
				// without the CLI is a supported shape; say what is missing instead
				// of rendering a fetch failure.
				const bin = resolveAgyBinary();
				if (!isAgyInstalled(bin)) {
					ui?.notify(
						"quota comes from the agy CLI, which is not installed. ACP-only setups can install the CLI separately (same Google account) to see subscription quota (/agy doctor shows what IS available).",
						"warning",
					);
					return;
				}
				// /usage answers in ~10s live; surface the wait instead of a dead
				// command line.
				ui?.setStatus("agy-quota", "checking agy quota…");
				try {
					const report = await fetchAgyQuota(bin);
					if (report === undefined) {
						ui?.notify("quota unavailable: agy did not return a /usage payload (see /agy doctor for binary health).", "warning");
						return;
					}
					ui?.notify(formatAgyQuotaReport(report), "info");
				} finally {
					ui?.setStatus("agy-quota", undefined);
				}
				return;
			}
			if (sub === "subagents") {
				const entries = ctx.roster.snapshot();
				if (entries.length === 0) {
					ui?.notify("antigravity subagents: none tracked this session\n\nagy spawns subagents as ordinary tool steps; they appear here once a turn uses them.", "info");
					return;
				}
				ui?.notify(formatSubagentRoster(entries), "info");
				return;
			}
			if (sub === "agent") {
				// ACP has no per-turn agent slot in the protocol: refuse instead of
				// silently ignoring a configured agent.
				if (ctx.engine === "acp") {
					ui?.notify("the ACP engine has no per-turn agent selection. /agy engine stream-json first.", "warning");
					return;
				}
				const name = (args ?? "").trim().split(/\s+/).slice(1).join(" ").trim();
				if (!name) {
					const agents = await listAgyAgents(resolveAgyBinary());
					const current = loadConfig().agent;
					const agentList =
						agents.length > 0
							? agents.map((a) => `${a === current ? ">" : " "} ${a}`).join("\n")
							: "(no custom agents defined)";
					ui?.notify(`current agent: ${current ?? "(agy default)"}\n\n${agentList}\n\nusage: /agy agent <name|off>`, "info");
					return;
				}
				if (name === "off" || name === "none" || name === "default") {
					saveConfig({ agent: undefined });
					ui?.notify("agent cleared: agy default", "info");
					return;
				}
				if (!isValidAgyAgentName(name)) {
					ui?.notify(`invalid agent name: ${name} (use letters, digits, dot, dash, underscore)`, "warning");
					return;
				}
				saveConfig({ agent: name });
				ui?.notify(`agent set: ${name} (takes effect on the next stream-json turn)`, "info");
				return;
			}
			if (sub === "permissions") {
				if (val === "on" || val === "off") {
					const next = saveConfig({ skipPermissions: val === "on" });
					const warn = next.skipPermissions ? "\nWARNING: agy can now run arbitrary commands without review." : "";
					ui?.notify(`permissions: ${next.skipPermissions ? "auto-approved (DANGEROUS)" : "prompt"}${warn}`, next.skipPermissions ? "warning" : "info");
				} else {
					ui?.notify(`permissions: ${loadConfig().skipPermissions ? "auto-approved (DANGEROUS)" : "prompt"}\nusage: /agy permissions on|off\n(off hangs any run_command in non-interactive mode)`, "info");
				}
				return;
			}
			if (sub === "bridge") {
				if (val === "all" || val === "mcp" || val === "none" || val === "codemode") {
					const next = saveConfig({ bridgeTools: val });
					ui?.notify(
						ctx.getMcpPort() === null
							? `bridge ${next.bridgeTools}. The bridge server is not running; /reload to apply.`
							: `bridge ${next.bridgeTools}. The active catalog and call guard update now; ACP may keep cached tool schemas until a session reloads or an agy process restarts (/reload applies it).`,
						"info",
					);
					if (val === "codemode" && !pi.getActiveTools().includes("codemode")) {
						ui?.notify(
							"pi's codemode tool is inactive, so the engine sees a catalog without ACP's direct builtins and no codemode note. Activate it first: --tools codemode, the defaultTools setting, or /tools.",
							"warning",
						);
					}
				} else {
					ui?.notify(`bridge: ${loadConfig().bridgeTools}\nusage: /agy bridge all|mcp|codemode|none\n  all: active pi tools except the core builtins, plus codemode when pi has it active (ACP declares the seven defaults directly; pi 1.x builtin MCP and tool_search tools and codemode bridge through the info/call pair on both engines). mcp: active pi-mcp-adapter tools, pi 1.x builtin MCP and tool_search tools + skills. codemode: the codemode tool + info/call pair only (pi's codemode tool must be active; without it this behaves like all, minus ACP's direct builtins). none: no pi tools (an active approval gate still runs the listener gate-only).`, "info");
				}
				return;
			}
			if (sub === "tools") {
				const name = (args ?? "").trim().split(/\s+/).slice(2).join(" ");
				if (val === "reset") {
					ctx.hiddenBridgeTools.clear();
					ui?.notify("Antigravity tool visibility reset for this Pi session. Pi's active tools are unchanged.", "info");
				} else if ((val === "hide" || val === "show") && name) {
					if (!pi.getAllTools().some((tool) => tool.name === name)) {
						ui?.notify(`Unknown Pi tool: ${name}`, "error");
						return;
					}
					if (val === "hide") ctx.hiddenBridgeTools.add(name);
					else ctx.hiddenBridgeTools.delete(name);
					ui?.notify(`${name}: ${val === "hide" ? "hidden from Antigravity" : "visible if active in Pi"}. No MCP config changed.`, "info");
					if (val === "hide" && name !== "codemode" && pi.getActiveTools().includes(name) && ctx.bridgeTools().some((tool) => tool.name === "codemode")) {
						ui?.notify(`${name} stays reachable from codemode scripts (they run pi-side past this hide); hide codemode too to close that path.`, "info");
					}
				} else {
					ui?.notify(`Exposed active Pi tools: ${ctx.bridgeTools().map((tool) => tool.name).join(", ") || "(none)"}\nHidden in this session: ${[...ctx.hiddenBridgeTools].join(", ") || "(none)"}\n/agy tools hide|show <exact Pi tool name> | reset\nUse Pi's /mcp or pi.setActiveTools() to change the underlying active tools.`, "info");
				}
				return;
			}
			if (sub === "model") {
				if (val && val.length > 0) {
					const next = saveConfig({ defaultModel: val });
					ui?.notify(`AskAntigravity default model set to ${next.defaultModel}`, "info");
				} else {
					ui?.notify(`AskAntigravity model: ${loadConfig().defaultModel} (fallback; callers may override per call)\nusage: /agy model flash|pro|gemini|<exact>`, "info");
				}
				return;
			}
			if (sub === "ask") {
				if (val === "on" || val === "off") {
					const next = saveConfig({ askTool: val === "on" });
					ui?.notify(
						next.askTool
							? "AskAntigravity tool on. Registered on the next pi start (or /reload)."
							: "AskAntigravity tool off. It is removed from the model's tool list on the next pi start (or /reload). Provider and models stay.",
						"info",
					);
				} else {
					ui?.notify(`AskAntigravity tool: ${loadConfig().askTool ? "on" : "off"}\nusage: /agy ask on|off`, "info");
				}
				return;
			}
			if (sub === "web") {
				if (val === "on" || val === "off") {
					const next = saveConfig({ webTools: val === "on" });
					ui?.notify(
						next.webTools
							? "Web tools on: agy_web_search and agy_read_url register on the next pi start (or /reload). Each call spends Antigravity quota."
							: "Web tools off: agy_web_search and agy_read_url will not register on the next pi start (or /reload).",
						"info",
					);
				} else {
					ui?.notify(`Web tools: ${loadConfig().webTools ? "on" : "off"}\nusage: /agy web on|off\nExposes agy_web_search + agy_read_url as Pi tools for ANY provider (Antigravity sessions already have native web tools). Default off; each call spends Antigravity quota.`, "info");
				}
				return;
			}
			if (sub === "digest") {
				if (val === "on" || val === "off") {
					const next = saveConfig({ digest: val === "on" });
					ui?.notify(
						next.digest
							? "digest on. pi-side context ships when the delta is non-empty (fresh-conversation handoff, other-provider turns, pi-side tool runs, compaction summaries), each piece once. Pure antigravity sessions keep byte-stable prompts."
							: "digest off. agy prompts contain only your message; a conversation opened mid-session starts without prior pi-side context.",
						"info",
					);
				} else {
					ui?.notify(`digest: ${loadConfig().digest ? "on" : "off"}\nusage: /agy digest on|off`, "info");
				}
				return;
			}
			if (sub === "system-prompt") {
				if (val === "on" || val === "off") {
					const next = saveConfig({ systemPrompt: val === "on" });
					ui?.notify(
						next.systemPrompt
							? "system-prompt on. pi's system prompt (incl. global and project AGENTS.md) is prepended to the first prompt of each new agy conversation; on ACP a mid-session prompt change ships one update block to the bound conversation. stream-json conversations keep the version they started with (the staged agent file is per process)."
							: "system-prompt off. agy runs on its own system prompt; pi instructions and AGENTS.md files are not sent.",
						"info",
					);
				} else {
					ui?.notify(`system-prompt: ${loadConfig().systemPrompt ? "on" : "off"}\nusage: /agy system-prompt on|off`, "info");
				}
				return;
			}

			if (sub === "thinking") {
				if (val === "low" || val === "medium" || val === "high" || val === "xhigh") {
					const next = saveConfig({ defaultThinking: val as ThinkingTier });
					ui?.notify(`AskAntigravity default thinking set to ${next.defaultThinking}`, "info");
				} else {
					ui?.notify(`AskAntigravity thinking: ${loadConfig().defaultThinking} (fallback; callers may override per call)\nusage: /agy thinking low|medium|high|xhigh|xhigh`, "info");
				}
				return;
			}


			// No subcommand: print status, or open the picker in TUI. The old
			// "status" alias is retired; /agy doctor is the one status surface.
			if (sub) {
				const pointer = sub === "status" ? "/agy status was removed; use /agy doctor.\n" : "";
				ui?.notify(`${pointer}unknown subcommand: ${sub}\n${statusText(ctx)}`, "warning");
				return;
			}

			if (mode !== "tui" || !ui) {
				ui?.notify(statusText(ctx), "info");
				return;
			}

			await openAgyPicker(ui, ctx);
		},
	});
}

/** Interactive settings picker (TUI only). Rows: the runtime config surface
 *  (mode, permissions, model, thinking, bridge, digest, system prompt) plus
 *  the engine row, which resolves the menu on Enter and opens the same
 *  picker modal as /agy engine (self-service binary + auth setup for acp). */
async function openAgyPicker(ui: ExtensionUIContext, ctx: AgyCommandCtx): Promise<void> {
	const config = loadConfig();
	const pending: PendingConfig = {};

	const rows: DialogRow[] = [
		// Value-less action row: DialogMenu resolves the menu with this id on
		// Enter (see runEngineModal below); every other row cycles in place.
		engineSettingsRow(config.engine),
		{
			id: "mode",
			label: "Execution mode",
			description:
				"accept-edits: agy applies edits directly. plan: provider turns are REFUSED (the CLI cannot enforce review-only, upstream #1181); AskAntigravity plan runs add a restricted agent as a damper. Takes effect next turn.",
			currentValue: config.mode,
			values: ["accept-edits", "plan"],
		},
		{
			id: "readonly",
			label: "Read-only provider turns",
			description:
				"on: provider turns are REFUSED (fail-closed; the CLI has no review-only enforcement on any path). Enforce read-only in the host instead.",
			currentValue: config.readOnly ? "on" : "off",
			values: ["off", "on"],
		},
		{
			id: "permissions",
			label: "Permissions",
			description:
				"auto-approved: --dangerously-skip-permissions (required so commands don't hang in -p mode). prompt: agy asks y/n (hangs non-interactively).",
			currentValue: config.skipPermissions ? "auto-approved" : "prompt",
			values: ["auto-approved", "prompt"],
		},
		{
			id: "gate-tools",
			label: "Approval gate covers",
			description:
				"Applies only when the approval gate is active (approvals.gateMode, see /agy doctor). changes (default): commands, file writes and edits need approval. all: every Antigravity native tool also needs it, such as file reads, web search and subagents. Turns are slower and use more tokens, approvals.mode ask shows a dialog for each call, and AskAntigravity is refused. Rules for the added tools must match agy_read and agy_tool. Takes effect on the next session start.",
			currentValue: config.approvals.gateTools,
			values: ["changes", "all"],
		},
		{
			id: "ask",
			label: "AskAntigravity tool",
			description:
				"Register the AskAntigravity one-shot delegation tool. off removes it from the model's tool list (provider and models stay, even with the separate pi-ask-antigravity package installed). Takes effect on the next pi start (or /reload).",
			currentValue: config.askTool ? "on" : "off",
			values: ["on", "off"],
		},
		{
			id: "web",
			label: "Web tools",
			description:
				"Register agy_web_search + agy_read_url as Pi tools for ANY provider. Default off: Antigravity sessions already have native web tools, and each call spends Antigravity quota. Takes effect on the next pi start (or /reload).",
			currentValue: config.webTools ? "on" : "off",
			values: ["on", "off"],
		},
		{
			id: "model",
			label: "AskAntigravity model",
			description:
				"AskAntigravity one-shot delegation tool: model used when its caller omits the model param. Callers may override per call; this is only the fallback. flash/pro/gemini, or an exact id. Does not affect the provider model you pick in /model.",
			currentValue: config.defaultModel,
			values: ["flash", "pro", "gemini", "gemini-helium"],
		},
		{
			id: "thinking",
			label: "AskAntigravity thinking",
			description:
				"AskAntigravity one-shot delegation tool: thinking tier used when the call names none. Callers may override per call; this is only the fallback. Pro has no Medium; it falls back to nearest.",
			currentValue: config.defaultThinking,
			values: ["low", "medium", "high", "xhigh"],
		},
		{
			id: "bridge",
			label: "Bridge tools",
			description:
				"Which pi tools the MCP bridge exposes to agy. all (default): every pi tool except the core builtins, plus codemode when pi has it active; pi 1.x builtin MCP and tool_search tools and codemode ride the proxied pair on both engines, and on ACP the builtins (read, ls, grep, find, edit, write, bash) are declared directly so long commands ride the poll machinery. mcp: pi-mcp-adapter tools, pi 1.x builtin MCP and tool_search tools + skills. codemode: the codemode tool + info/call pair only (pi's codemode tool must be active, e.g. --tools codemode). none: no pi tools (an active approval gate still runs the listener gate-only).",
			currentValue: config.bridgeTools,
			values: ["all", "mcp", "codemode", "none"],
		},
		{
			id: "turn-cap",
			label: "Turn time cap",
			description:
				"Max minutes for ONE agy turn before the bridge kills it. Default: no cap on an interactive pi (abort with Esc), 20 headless. 0 disables; 1-1440 enables the gate. Free type via /agy timeout <minutes|off> or config.json. Takes effect next turn.",
			currentValue: String(config.turnTimeoutMin),
			values: ["0", "1", "5", "10", "15", "30", "60", "120", "360", "720", "1440"],
		},
		{
			id: "digest",
			label: "Context digest",
			description:
				"Ship pi-side context (handoffs, other-provider turns, compactions) to agy when the delta is non-empty. Pure antigravity sessions keep byte-stable prompts.",
			currentValue: config.digest ? "on" : "off",
			values: ["on", "off"],
		},
		{
			id: "system-prompt",
			label: "System prompt",
			description:
				"Prepend pi's system prompt (incl. AGENTS.md files) to new agy conversations; on ACP, mid-session changes ship as update blocks.",
			currentValue: config.systemPrompt ? "on" : "off",
			values: ["on", "off"],
		},
		{
			id: "acp-session-timeout",
			label: "ACP session timeout (ms)",
			description:
				"Timeout in ms for ACP session/new, session/load, and session/close. Default 20000 (20s). Raise only on slow/proxied networks; custom values (1000-300000) can be set in config.json or AGY_ACP_SESSION_TIMEOUT_MS.",
			currentValue: String(config.acp.sessionTimeoutMs),
			values: ["20000", "30000", "45000", "60000", "90000"],
		},
		{
			id: "acp-session-retry",
			label: "ACP session/new retry (advanced)",
			description:
				"WARNING: disabled by default. Retries session/new once on silent timeout while agy acp is alive. Doubles total wait time on dead networks and may not recover if agy's internal socket is wedged.",
			currentValue: config.acp.sessionRetryOnTimeout ? "on" : "off",
			values: ["off", "on"],
		},
		{
			id: "acp-elicitation",
			label: "ACP elicitation",
			description:
				"Advertise ACP form elicitation and answer agy's structured questions through Pi dialogs. Off by default: agy asks in normal chat text until enabled. The next connection applies a change; an idle connection reconnects automatically.",
			currentValue: config.acp.elicitation ? "on" : "off",
			values: ["off", "on"],
		},
	];

	const resolved = await ui.custom<string | undefined>(
		(host, theme, _kb, done) => {
			const menu = new DialogMenu(
				host,
				theme,
				{
					title: "Antigravity provider",
					subtitle: `Config file: ${configPath()} — changes save when the dialog closes`,
					rows,
					footer: "↑↓ navigate · Enter/Space cycle · Type to search · Esc close",
					onChange: (id, newValue) => {
						if (id === "mode") {
							pending.mode = newValue as AgyMode;
						} else if (id === "readonly") {
							pending.readOnly = newValue === "on";
						} else if (id === "permissions") {
							pending.skipPermissions = newValue === "auto-approved";
						} else if (id === "model") {
							pending.defaultModel = newValue;
						} else if (id === "thinking") {
							pending.defaultThinking = newValue as ThinkingTier;
						} else if (id === "gate-tools") {
							pending.approvals = { ...config.approvals, gateTools: newValue as GateTools };
						} else if (id === "ask") {
							pending.askTool = newValue === "on";
						} else if (id === "web") {
							pending.webTools = newValue === "on";
						} else if (id === "bridge") {
							pending.bridgeTools = newValue as BridgeTools;
						} else if (id === "turn-cap") {
							pending.turnTimeoutMin = Number(newValue);
						} else if (id === "digest") {
							pending.digest = newValue === "on";
						} else if (id === "system-prompt") {
							pending.systemPrompt = newValue === "on";
						} else if (id === "acp-session-timeout") {
							pending.acp = {
								...pending.acp,
								sessionTimeoutMs: Number(newValue),
							};
						} else if (id === "acp-session-retry") {
							pending.acp = {
								...pending.acp,
								sessionRetryOnTimeout: newValue === "on",
							};
						} else if (id === "acp-elicitation") {
							pending.acp = {
								...pending.acp,
								elicitation: newValue === "on",
							};
						}
					},
				},
				(rowId) => done(rowId),
			);
			return {
				render: (w: number) => menu.render(w),
				invalidate: () => menu.invalidate(),
				handleInput: (data: string) => {
					menu.handleInput(data);
					host.requestRender();
				},
			};
		},
		{ ...DIALOG_OPTIONS, blocked: dialogBlocked("Antigravity provider") },
	);

	if (Object.keys(pending).length === 0) {
		if (resolved === ENGINE_SETTINGS_ROW_ID) await runEngineModal(ui, ctx);
		return;
	}

	// The picker cannot switch engines (command-only: /agy engine), but the
	// mode row can still produce plan while the engine is acp - either the
	// session-latched engine or the on-disk one, which the Switch engine row
	// can change mid-session without a restart. Plan cannot be enforced on
	// provider turns on either engine; refuse the combination.
	const nextMode = pending.mode ?? config.mode;
	if (nextMode === "plan" && (ctx.engine === "acp" || config.engine === "acp")) {
		ui.notify(
			"plan cannot be enforced on provider turns (google-antigravity/antigravity-cli#1181); provider plan turns are disabled on ACP too. /agy mode accept-edits.",
			"warning",
		);
		return;
	}

	try {
		const next = saveConfig(pending);
		const changed = [
			pending.mode ? `mode=${next.mode}` : null,
			pending.readOnly !== undefined ? `readOnly=${next.readOnly ? "on" : "off"}` : null,
			pending.skipPermissions !== undefined
				? `permissions=${next.skipPermissions ? "auto-approved" : "prompt"}`
				: null,
			pending.askTool !== undefined ? `AskAntigravity tool=${next.askTool ? "on" : "off"}` : null,
			pending.webTools !== undefined ? `webTools=${next.webTools ? "on" : "off"}` : null,
			pending.defaultModel !== undefined ? `AskAntigravity model=${next.defaultModel}` : null,
			pending.defaultThinking !== undefined ? `AskAntigravity thinking=${next.defaultThinking}` : null,
			pending.bridgeTools !== undefined ? `bridge=${next.bridgeTools}` : null,
			pending.digest !== undefined ? `digest=${next.digest ? "on" : "off"}` : null,
			pending.systemPrompt !== undefined ? `system-prompt=${next.systemPrompt ? "on" : "off"}` : null,
			pending.turnTimeoutMin !== undefined ? `turn cap=${next.turnTimeoutMin === 0 ? "off" : `${next.turnTimeoutMin}m`}` : null,
			pending.acp?.sessionTimeoutMs !== undefined ? `ACP session timeout=${next.acp.sessionTimeoutMs}ms` : null,
			pending.acp?.sessionRetryOnTimeout !== undefined
				? `ACP session/new retry=${next.acp.sessionRetryOnTimeout ? "on" : "off"}`
				: null,
			pending.acp?.elicitation !== undefined
				? `ACP elicitation=${next.acp.elicitation ? "on" : "off"}`
				: null,
			pending.approvals?.gateTools !== undefined ? `gateTools=${next.approvals.gateTools}` : null,
		]
			.filter(Boolean)
			.join(", ");
		ui.notify(`Saved: ${changed}`, "info");
	} catch (err) {
		ui.notify(
			`Failed to save config: ${err instanceof Error ? err.message : String(err)}`,
			"error",
		);
	}

	if (resolved === ENGINE_SETTINGS_ROW_ID) await runEngineModal(ui, ctx);
}

/** The engine-pick modal shared by /agy engine (no args) and the settings
 *  picker's engine row: the same explanations as the first-run wizard and the
 *  same semantics: plan blocks acp and restart applies the switch. */
async function runEngineModal(ui: ExtensionUIContext, ctx: AgyCommandCtx): Promise<void> {
	const current = loadConfig().engine;
	const picked = await showEnginePicker(ui);
	if (picked === undefined) {
		ui.notify(`engine unchanged: ${current}.`, "info");
		return;
	}
	if (picked === current) {
		ui.notify(`engine is already ${current}. Restart applies it if set this session.`, "info");
		return;
	}
	if (picked === "acp" && loadConfig().mode === "plan") {
		ui.notify("mode is plan; provider plan turns are disabled on ACP. /agy mode accept-edits first.", "warning");
		return;
	}
	saveConfig({ engine: picked });
	ui.notify(savedEngineMessage(picked), "info");
	if (picked === "acp") void ctx.checkAgySetup({ ui, mode: "tui" }, "acp", true);
}
