# Changelog

All notable changes to this project will be documented in this file.

## [1.24.11] - 2027-01-01

### Fixed

- ACP `session_start` prewarm now runs with `bridgeTools: "codemode"` and `codemodeNativeTools: "deny"` (issue #99, follow-up to #97): `prewarm()` defers via `setImmediate`, skips when closed or already alive, and compares a pure `stagedHooksKey` fingerprint (`routingMatcher` + `routingHookScriptSource`) in `AcpDriver.#ensureConnection()`. A change to the routing policy (active tools or rules that alter the matcher or script) now reconnects an idle connection before the next turn.
- Detached one-shot `agy` subprocesses are now killed on `process.exit()` (issue #98, thanks @hbsaul): `trackAgy()` in `src/agy-spawn.ts` tracks live detached children in a realm-wide `Set` with a shared lazy `exit` listener (Windows uses `taskkill /T /F`), wired into `models.ts`, `agy-version.ts`, `account.ts`, `web-tools.ts`, and `ask-tool.ts`. Signal listeners are intentionally omitted because `proper-lockfile` loads `signal-exit` and an extra listener causes `signal-exit` to skip its own re-raise; raw unhandled signal death (such as Ctrl-C on `pi -p`) still bypasses `process.on("exit")`, so detached children can survive and outlive their parent-side timeouts.

## [1.24.10] - 2026-12-31

### Added

- Live command, file path, and search query in the running ACP native tool footer status (issue #94, thanks @GLGDLY): `NativeDisplayEvent` now carries an optional `toolCallId` (stripped before persisting `agy-native-event` entries), `acpDisplayMeta()` extracts display metadata consistently across `tool_start`, `tool_done`, and `tool_error` (preserving the `ACP_READ_TOOLS` allowlist), `mapUpdate()` falls back to `u.args` when `u.rawInput` is absent on `tool_call`, and `extensions/index.ts` tracks active tools in a `toolCallId`-keyed `Map` so concurrent completions restore the remaining active tool's status.
- Mid-turn user steering on ACP at safe tool boundaries (issue #95, thanks @GLGDLY): `pi.on("input")` arms `AcpDriver.steerInterrupt()` with `hasPending: () => ctx.hasPendingMessages()` (no timer race, no `WaitMsBeforeAsync` heuristic). At `tool_done`/`tool_error`, the driver sends `session/cancel` only when no tool is pending, `parks === 0`, and a message is still queued. Steered turns settle `{ status: "OK", aborted: false, steered: true }` only for `stopReason: "cancelled"` or RPC `-32800` (crashes stay `ERROR`), suppress false Issue #18 F4 notices, skip the stranded-result sweep so Pi drains the steer first, share cancel-grace cleanup with idle-stall handling, and clean up the abort signal listener on settle.
- Opt-in native system-prompt fold and fold-gated suffix deltas for lean ACP (issue #96, thanks @vicary): `acp.leanSystemPrompt` / `AGY_ACP_LEAN_SYSTEM_PROMPT` (default `false`, requires `acp.leanAgentOptIn`) scrubs and folds Pi's system prompt into a content-addressed `pi-bridge-lean-<hash12>` agent body so it survives AGY-side compaction without duplicate turn-1 inline delivery. Bound conversations keep an in-memory 64-entry LRU of their pinned folded prompt (re-sent and re-pinned on continuations, and passed on late/steered redeliveries), additive suffix appends ship inline via `SYSTEM_PROMPT_DELTA_PREAMBLE` without recycling `agy acp`, non-additive edits (including reverts after a delta) replace the pin and also ship the full `SYSTEM_PROMPT_UPDATE_PREAMBLE` inline so removed rules are superseded, `systemPromptFolded` persisted on the session record re-sends inline if folding turns off mid-conversation, isolated nested completions never fold, and `canFoldLean` keeps the prompt inline when the lean resolver would skip. Non-lean ACP behavior is unchanged.

## [1.24.9] - 2026-12-30

### Changed

- The `AskAntigravity` `model` parameter description no longer names model lines; it points the caller at `agy models` and the configured default (`gemini-helium`, medium thinking). The retired family aliases (`flash`, `pro`, `gemini`) no longer resolve in the shared resolver: `flash`/`gemini` produced an agy "not recognized" error and `pro` matched `gemini-pro-orchestrator*` by substring. `AGY_DEFAULT_MODEL` and the `/agy model` docs now describe exact/base slugs. Requires `@estebanforge/pi-ask-shared` 0.1.11 (`AGY_MODEL_PARAM_DESCRIPTION` export); raise the dependency floor once shared publishes. [src/ask-tool.ts](src/ask-tool.ts), [src/config.ts](src/config.ts), [README.md](README.md).

### Fixed

- `/agy doctor` no longer calls `~/.gemini/antigravity-acp` "unused" or advises removing it (issue #77, thanks @And0Null): the bridge never uses that directory (its agy runs with the default `--app-data-dir antigravity-cli`), but another ACP client can use it via `--app-data-dir`, so the line now reports it as another agy dir and warns not to delete it. The startup credential hint keeps relying on the marker files plus the `agy login --status` fallback (issue #81, shipped in 1.24.2); a token under `antigravity-acp` is deliberately not counted as a bridge credential because the bridge's own agy cannot authenticate from it.

## [1.24.8] - 2026-12-30

### Fixed

- Nested in-process completions no longer deadlock behind their own parked turn (issue #92, thanks @aroman): when a pi tool calls the Antigravity provider while the parent turn is parked on that tool, the realm now flags the call as foreign (sole member, no claimed signal, and an unmatched or absent session id) and the provider runs it on a per-call sealed, tool-less ACP driver instead of queueing behind the parent's FIFO. The sealed driver gets its own scratch workspace, a sealed home (no inherited global MCP servers, hooks, agents or GEMINI.md; the credentials link is kept), an empty `mcpServers` list, a no-tools agent file, a deny-all PreToolUse hook and denied permissions; it forces `mode: "default"` and `skipPermissions: false`, never reuses a conversation, uses a fresh `ToolRoundTrips` and never reads/writes the session store. Calls without a pending park, claimed compaction signals, exact or `id:`-prefixed session ids and multi-member unmatched calls keep their previous behavior; caller-supplied tools on a nested call are refused with a diagnostic instead of silently dropping them, and a missing isolated-driver factory fails promptly instead of hanging. The isolated lane also closes the parent's stranded-result theft and wrong-reentry paths by construction (issue #92 review).

### Added

- Selective, argument-aware `codemodeNativeRules` exemptions (issue #93, thanks @atztao): a rule value can now be an object that keeps the deny in place and passes only matching calls. `"read_file": { "allowExtensions": [".pdf", ".docx", ".xlsx", ".mp3", ".mp4"] }` lets agy's native multimodal `read_file` open PDF/Office/spreadsheet/audio/video files that Pi's `read` tool cannot, while text files stay denied and steered to `tools.read`; `"invoke_subagent": { "piTool": "subagent", "allowTypes": ["image-generator"] }` lets agy's built-in Nano Banana image generator through while `self`/`research` stay denied. Extensions are normalized (lower-case, `.ext` form), `allowExtensions` is accepted only on `read_file` and `allowTypes` only on `invoke_subagent`, `piTool` is rejected on base-policy tools and optional on extra tools (no `piTool` = unconditional deny), `Subagents[]` batches require every item to match (empty/malformed denies, `Role` never matches), and a malformed allowance drops only the allowance and keeps the deny. The generated PreToolUse hook script and the approval-server short-circuit evaluate the same exemption, deny reasons name the allowed extensions/types, the system prompt carries a note stating the active exemptions (needed because the tool-priority note otherwise tells the model never to use native `invoke_subagent`), `/agy doctor` shows `denied, except …`, and `PATH_KEYS` now also recognizes `absolute_path`/`file_path`. Live-probed on agy 1.6.6 (`scripts/probe-codemode-exemptions.mjs`): native `read_file` opens a workspace PDF; `invoke_subagent` for `image-generator` passes top-level `TypeName` (not `Subagents[]`), hooks fire inside the subagent, and the generated image lands in the brain artifact dir (the model copies it with a codemode step, since native `run_command` stays denied). A plain `false` escape hatch was deferred: the object form covers both use cases.
- Queue-wait diagnostics on both drivers (issue #92): `run()` logs `turn-queued` when a turn enqueues behind a busy turn and `turn-queue-wait` with the measured wait at dispatch, so a nested-call deadlock is distinguishable from a silent model in the daily log.

## [1.24.7] - 2026-12-28

### Fixed

- Clean idle-stall retries keep the warm ACP conversation and its prompt cache under `handoff: "sync"` (issue #91, thanks @atztao): a stalled turn whose `session/cancel` was answered with `cancelled` now records a resumable `clean-stall` instead of a hard invalidation, so Pi's auto-retry continues the same agy conversation (a parked-continuation retry sends the synthetic resume prompt, a user-turn retry re-sends the trailing user run) and settles through the sync checkpoint; previously a user-turn stall rebuilt a fresh conversation with the whole history re-injected, and a continuation stall's resume retry dropped the sync record so the next user turn rebuilt. Every mismatch (edited/branched transcript, a new turn, an uncarried steer, a late redelivery, a fresh rebuild conversation, or a stall on the retry itself) still falls back to the existing rebuild, and a failed `session/load` on a resume retry now rebuilds with the full history and a non-empty prompt instead of sending a bare resume prompt into a blank conversation. The ACP driver marks only a clean `cancelled` stall as `deadline: "stall"`, so a refusal racing the cancel grace or a grace kill is never treated as resumable.

## [1.24.6] - 2026-12-28

### Fixed

- Lean agent mode can see large images (issue #89, thanks @yurialekseev): the staged lean agent now declares `tools: [read_file]`, so when agy offloads a large MCP tool-result image to a brain media file and hands the model a `file://` link, the model calls `read_file` on it and can view the image. Live-probed on agy 1.6.4: `tools: [read_file]` adds only `read_file` (no default toolset resurrection; `call_mcp_tool` and the bridge keep working) and large offloaded images become readable, at roughly 2-4k extra input tokens per request. The lean body teaches the offloaded-resource step (scoped to offloaded resources; workspace reads stay on the pi tools). Requires `agy >= 1.6.4`: older pinned builds resurrect the full default native toolset when a `tools:` key is set (no version gate, because `agy` auto-updates).
- ACP idle stalls (issue #90, thanks @atztao): the stall error now reads `ACP stalled: timed out after Nm with no output` (and the stream-json equivalent), which Pi's auto-retry classifies as retryable, so unattended runs recover instead of halting. On ACP the idle stall cancels the turn in place with a 2.5s grace before killing `agy acp`, so the process stays warm for the retry (conversation reuse depends on the existing binding; a sync-handoff rebuild on the retryable error is unchanged); a cancelled or rejected stalled prompt settles as that retryable error (never as a plain abort, and the reused-session reload retry never re-prompts after it), while a user abort during the grace stays aborted. The stall log record now carries `idleMs`, `textDeltas`, `thoughtDeltas`, `toolCalls`, `parks`, `model` and `effort`.

### Changed

- `inactivityTimeoutMin` default raised from 5 to 10 minutes: high-effort turns with large codemode tool-call payloads can be silent for minutes while agy generates arguments with no incremental frames.

## [1.24.5] - 2026-12-26

### Added

- Extra codemode native-tool routing rules (issue #88, thanks @atztao): `codemodeNativeRules` (default `{}`, only while `codemodeNativeTools: "deny"`) maps additional agy native tools to the Pi tool they are gated on (`"search_web": "web_search"`, `"invoke_subagent": "subagent"`) or to `true` for an unconditional deny while the policy is active (`"schedule": true`); the `ask_question` rule is skipped while `acp.elicitation` is on. Rules join the same routing hook matcher and approval-server short-circuit, resolve at each ACP spawn, reject base-map/reserved/badly-named entries with a config warning, and are listed per rule (denied or skipped, with the reason) in `/agy doctor`. Live-probed on agy 1.6.4 (`scripts/probe-codemode-rules.mjs`): `schedule`, `ask_question`, `search_web` and `invoke_subagent` all fire PreToolUse and honor a deny. Also fixed: the realm routing state now latches only after the hook merge succeeds, and doctor reports the staged policy when one exists.

## [1.24.4] - 2026-12-26

### Added

- Opt-in codemode native-tool routing policy (issue #86, thanks @atztao): with `codemodeNativeTools: "deny"` (env `AGY_CODEMODE_NATIVE_TOOLS`) under ACP + `bridgeTools: "codemode"`, a session-scoped PreToolUse hook rejects the overlapping native file/shell tools (`read_file`, `write_file`, `edit_file`, `run_command` and the legacy write/edit aliases) and tells the model to do the work through Pi codemode, but only when codemode and the matching pi capability are active (partial coverage: `read_file`→`read`, `run_command`→`bash` or `powershell`); writes inside agy's `artifactDirectoryPath` stay allowed, bridge MCP tools and unrelated native tools are untouched, and the routing group sorts before the approval-gate group with a server-side short-circuit so no approval dialog appears for a policy-denied call. It controls execution only and fails open on hook errors/timeouts (a routing preference, not a sandbox). `/agy doctor` reports the state. [src/codemode-policy.ts](src/codemode-policy.ts), [src/approval-hook.ts](src/approval-hook.ts), [src/acp/connection.ts](src/acp/connection.ts), [src/acp/driver.ts](src/acp/driver.ts), [src/mcp-server.ts](src/mcp-server.ts), [src/runtime.ts](src/runtime.ts), [src/config.ts](src/config.ts), [extensions/index.ts](extensions/index.ts), [README.md](README.md), [tests/codemode-policy.test.ts](tests/codemode-policy.test.ts), [scripts/probe-codemode-policy.mjs](scripts/probe-codemode-policy.mjs).

### Changed

- The codemode prompt notes now point scripts to pi's `api()` lookup instead of the legacy `searchTools`/`describeTool` helpers, and no longer claim codemode takes only one argument (agy adds a `toolSummary` argument on eager MCP tools; issue #84, thanks @atztao). The mixed note drops the obsolete `codemode.json` manifest hint, and the lean-agent fallback text follows the same wording. [src/provider.ts](src/provider.ts), [src/lean-agent.ts](src/lean-agent.ts), [tests/provider-sysprompt.test.ts](tests/provider-sysprompt.test.ts), [tests/lean-agent.test.ts](tests/lean-agent.test.ts).

### Fixed

- An `agy acp` process booted offline (fail-closed plugin policy, MCP handshake skipped) is no longer reused after a setup failure (issue #87, thanks @ThatAmuzak): `AcpDriver` now recycles the connection when `session/new`, the post-load fresh session, or model/mode config apply fails, so the next turn spawns a fresh process and loads the Pi Bridge MCP server. As defense in depth, the first prompted turn of a connection compares the bridge's `tools/list` count against its spawn-time baseline (`mcpListCount`); a missing handshake logs `mcp-handshake-missing` and recycles once until a hit is seen, so an admin policy that really disables MCP cannot cause a respawn every turn. [src/acp/driver.ts](src/acp/driver.ts), [src/mcp-server.ts](src/mcp-server.ts), [src/runtime.ts](src/runtime.ts), [extensions/index.ts](extensions/index.ts), [tests/acp-driver.test.ts](tests/acp-driver.test.ts), [tests/helpers/fake-acp-server.mjs](tests/helpers/fake-acp-server.mjs), [scripts/probe-offline-acp.mjs](scripts/probe-offline-acp.mjs).

- Concurrent `AskAntigravity` runs can no longer bind another session's `conversationId` and edit the wrong workspace (issue #85, thanks @alesierraalta): the tool now runs agy with `--output-format stream-json` and takes the conversation id agy reports in its `init` event (`result.conversation_id` as backup), with the answer text and live partial output read from the stream. The conversations-dir snapshot, during-run FD poll and post-exit guessing loop are removed; a missing id leaves the handle empty. A non-success `result.status` now fails the run even when the process exits 0, in blocking and background modes. [src/ask-tool.ts](src/ask-tool.ts), [tests/ask-tool-conversation.test.ts](tests/ask-tool-conversation.test.ts), [tests/fixtures/fake-agy-ask.mjs](tests/fixtures/fake-agy-ask.mjs).

## [1.24.3] - 2026-12-25

### Fixed

- Pi's `powershell` builtin is now bridged on Windows (issue #83, thanks @ThatAmuzak): it joins the core file and shell builtins list (`PI_DEFAULT_TOOL_NAMES`, the lean-agent direct list, and the ACP note), so an active `powershell` tool reaches agy directly under `bridgeTools: "all"` on ACP instead of falling back to agy's native `run_command` (which the reporter observed running legacy Windows PowerShell 5.1). Note the behavior change: bridged `powershell` runs pi-side and is not gated by `approvals.mode` or `skipPermissions` (like bridged bash on ACP), and permission extensions matching only `bash` do not match it. The ACP note now gates on an active `bash` or `powershell` and is built from the tools actually active in pi (it lists only those builtins and names the active shell, `acpToolNote()`), and the tool-priority note says "Pi Bridge shell tool" instead of naming bash only. [src/bridge-catalog.ts](src/bridge-catalog.ts), [src/lean-agent.ts](src/lean-agent.ts), [src/provider.ts](src/provider.ts), [docs/ENGINES.md](docs/ENGINES.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [tests/bridge-catalog.test.ts](tests/bridge-catalog.test.ts), [tests/lean-agent.test.ts](tests/lean-agent.test.ts), [tests/provider-sysprompt.test.ts](tests/provider-sysprompt.test.ts), [tests/sysprompt-agent.test.ts](tests/sysprompt-agent.test.ts).

## [1.24.2] - 2026-12-25

### Added

- Opt-in `approvals.gateTools: "all"` (`AGY_APPROVALS_GATE_TOOLS=all`) gates every agy native tool call through pi, not only the mutating set (issue #79, thanks @Chaldron). It stages the catch-all `PreToolUse` matcher, maps native reads to the hidden dedicated `agy_read` tool (resolved `path`) and every other native tool to `agy_tool` (`{tool, path?, args}`), keeps mutating tools on their existing mapping, excludes the bridge's own MCP tools server-side while other MCP servers' tools stay gated, and dedupes duplicate hook fires by agy `toolCall.id` so both pollers share one park and decision. `AskAntigravity` consults are refused under `gateTools: "all"` (no streaming turn to park every call into). Default stays `changes` (commands, writes, edits). The `/agy` settings picker gains an "Approval gate covers" row (`changes` | `all`) with the trade-offs in its description, the staged coverage is latched for the session so a mid-session config change cannot drift from the staged hook matcher, and an unparseable `approvals.gateTools` value now surfaces a config warning. [extensions/index.ts](extensions/index.ts), [src/approval-gate.ts](src/approval-gate.ts), [src/approval-hook.ts](src/approval-hook.ts), [src/mcp-server.ts](src/mcp-server.ts), [src/provider.ts](src/provider.ts), [src/config.ts](src/config.ts), [src/ask-tool.ts](src/ask-tool.ts), [docs/APPROVAL-GATE.md](docs/APPROVAL-GATE.md), [tests/approval-park.test.ts](tests/approval-park.test.ts), [tests/approval-gate.test.ts](tests/approval-gate.test.ts), [tests/approval-hook.test.ts](tests/approval-hook.test.ts), [tests/gate-startup.test.ts](tests/gate-startup.test.ts), [scripts/probe-gate-all.mjs](scripts/probe-gate-all.mjs).

### Fixed

- The startup credential hint no longer fires on a keyring-only login that leaves no marker files on disk (Windows, issue #81, thanks @woui003woui): when `hasAntigravityAuthMetadata()` finds no marker, `checkAgySetup()` now runs `agy login --status` (shared `probeLoginStatus` from [src/account.ts](src/account.ts)) before warning. A `signed_in` status stays silent; `signed_out`, `unknown` and `unavailable` keep the hint (fail-soft). The probe runs fire-and-forget so a slow `agy` never delays the version check, and the once-flag is set before the await so concurrent checks warn at most once. [extensions/index.ts](extensions/index.ts), [src/account.ts](src/account.ts), [src/auth-state.ts](src/auth-state.ts), [tests/auth-hint.test.ts](tests/auth-hint.test.ts), [tests/helpers/gate-session.ts](tests/helpers/gate-session.ts).

### Changed

- Internal relative imports use explicit `.ts` specifiers instead of `.js` (issue #82, thanks @ThatAmuzak). Published packages ship raw TypeScript, and under pi's jiti loader every relative `.js` specifier triggered ~114 `fs.statSync` probes (ENOENT) before falling back to `.ts`; measured in the workspace with the converted libraries loaded, the bridge entry drops from 28,087 to 363 `statSync` calls. The two library packages publish first so installed copies carry the same specifiers. Root `tsconfig.json` enables `allowImportingTsExtensions`, and a guard test fails on any relative `.js` or extensionless specifier in the bridge, `pi-tui-dialogs` and `pi-ask-shared` source, test and script files. [tests/no-js-specifiers.test.ts](tests/no-js-specifiers.test.ts).
- Dedicated approval gate with `approvals.mode: "allow"` no longer toasts `Antigravity warning: approval-dedicated-allow` on every session start: the event now logs at info level (`AGY_DEBUG=1`), and `/agy doctor` shows the active `approvals.mode` value with a NOT-gated note when it is `allow` (issue #80, thanks @Chaldron; [extensions/index.ts](extensions/index.ts), [tests/gate-startup.test.ts](tests/gate-startup.test.ts)).

## [1.24.1] - 2026-12-23

### Changed

- ACP `run_command` calls render as a pi-style shell card (command header, five-line output tail with expand hint, exit-code note on failure, success or error background, and `Took` duration) instead of a one-line label. ACP failures now read `content[]` or object `rawOutput` instead of showing `tool failed`, failed calls carry their command and duration, and persisted shell output keeps the tail with an honest omitted-line count ([extensions/index.ts](extensions/index.ts), [src/shell-display.ts](src/shell-display.ts), [src/acp/events.ts](src/acp/events.ts), [src/acp/driver.ts](src/acp/driver.ts), [src/provider.ts](src/provider.ts), [tests/native-shell-card.test.ts](tests/native-shell-card.test.ts), [tests/shell-display.test.ts](tests/shell-display.test.ts), [tests/acp-events.test.ts](tests/acp-events.test.ts), [tests/acp-driver.test.ts](tests/acp-driver.test.ts), [tests/provider-streaming.test.ts](tests/provider-streaming.test.ts)).

### Fixed

- Compaction, ephemeral-summary, and `agent_end` preempts now unwind parked ACP turns in-place via `session/cancel` (`AcpDriver.preempt()`) instead of killing and respawning `agy acp` with `close("recycle")`, keeping the live ACP process, held session, and Gemini prompt cache warm (falling back to `close("recycle")` if `session/cancel` throws or times out) (issue #78, thanks @LuciMars; [src/driver-types.ts](src/driver-types.ts), [src/acp/driver.ts](src/acp/driver.ts), [src/compaction-preempt.ts](src/compaction-preempt.ts), [tests/acp-driver.test.ts](tests/acp-driver.test.ts), [tests/compaction-preempt.test.ts](tests/compaction-preempt.test.ts)).
- Stale `AcpConnection.start()` settlement and delayed child exits after recycle, abort, or shutdown during `initialize` no longer clobber a queued replacement connection's state or delete its shared deterministic `--gemini-dir` staged home ([src/acp/connection.ts](src/acp/connection.ts), [src/acp/driver.ts](src/acp/driver.ts), [tests/acp-driver.test.ts](tests/acp-driver.test.ts)).

## [1.24.0] - 2026-12-22

### Added

- `/agy quota` caches a successful usage report for 60 seconds in `<agentDir>/antigravity-bridge/usage-cache.json` (mode 0600, atomic write), so repeated checks skip the `agy --print /usage` spawn while stale, corrupt, or future-dated entries fall through to a fresh fetch ([src/usage.ts](src/usage.ts), [tests/usage.test.ts](tests/usage.test.ts)).
- Tool argument normalization renames unambiguous string aliases (for example `path` to `file_path`), rejects missing required keys with a rendered signature for direct MCP tools and `bridge_call_tool`, and logs renamed keys ([src/tool-args.ts](src/tool-args.ts), [src/mcp-server.ts](src/mcp-server.ts), [src/bridge-catalog.ts](src/bridge-catalog.ts), [tests/tool-args.test.ts](tests/tool-args.test.ts), [tests/mcp-server.test.ts](tests/mcp-server.test.ts), [tests/bridge-catalog.test.ts](tests/bridge-catalog.test.ts)).
- `/agy sessions` lists saved Antigravity sessions over ACP `session/list` (paged, newest first, deduped), replays the selected one through `session/load`, forks it via `session/fork`, creates a new Pi session with the replayed transcript, and binds the fork id so the next Antigravity turn continues a copy instead of appending to the original. Bridge system-prompt and digest scaffolding is stripped from imported user messages; late tool results update their emitted toolResult; imported images are size-capped; an empty replay or missing Pi session id aborts without binding. It never reads or writes local agy SQLite files ([src/acp/connection.ts](src/acp/connection.ts), [src/acp/driver.ts](src/acp/driver.ts), [src/session-import.ts](src/session-import.ts), [extensions/index.ts](extensions/index.ts), [tests/session-import.test.ts](tests/session-import.test.ts), [tests/acp-fork-handler.test.ts](tests/acp-fork-handler.test.ts)).
- ACP form elicitation is opt-in through `acp.elicitation` (default off, `AGY_ACP_ELICITATION`, `/agy elicitation on|off`, settings picker). When enabled, new ACP connections advertise `elicitation: { form: {} }` and route `elicitation/create` questions through Pi select/input dialogs, with per-dialog locking, session-id validation, required-schema validation, timeout and connection-death cancellation. Changing the setting recycles an idle connection on next use; an active turn keeps its handshake. When disabled, agy asks in normal chat text ([src/acp/connection.ts](src/acp/connection.ts), [src/acp/elicitation.ts](src/acp/elicitation.ts), [src/elicitation-ui.ts](src/elicitation-ui.ts), [src/config.ts](src/config.ts), [extensions/index.ts](extensions/index.ts), [tests/elicitation.test.ts](tests/elicitation.test.ts), [tests/acp-driver.test.ts](tests/acp-driver.test.ts)).
- ACP `initialize` now sends `clientInfo` `{name: "pi-antigravity-bridge", title: "Pi Antigravity Bridge", version}` ([src/acp/connection.ts](src/acp/connection.ts), [tests/acp-driver.test.ts](tests/acp-driver.test.ts)).
- Dedicated approval-gate mode (`approvals.gateMode: "dedicated"` / `AGY_APPROVALS=dedicated`) now registers hidden `agy_bash`, `agy_write`, and `agy_edit` gate tools that preserve builtin input shapes (`command`, `path`, `edits`) without replacing pi's builtins or bridging over MCP (issue #75). Third-party permission extensions matching `bash`/`write`/`edit` do not gate `agy_*`, so `approvals.mode` is the sole policy in dedicated mode; startup warns when `approvals.mode` is `allow`, and refuses the gate with `--tools`/`--no-tools` guidance if pi filters out any `agy_*` tool ([src/approval-gate.ts](src/approval-gate.ts), [src/bridge-catalog.ts](src/bridge-catalog.ts), [src/provider.ts](src/provider.ts), [extensions/index.ts](extensions/index.ts), [docs/APPROVAL-GATE.md](docs/APPROVAL-GATE.md)).

### Changed

- ACP `allow_always` / `reject_always` memory keys include a digest of `toolCall.rawInput` and `toolCall.locations`, so identical titles over different inputs prompt again ([src/acp/connection.ts](src/acp/connection.ts), [tests/acp-driver.test.ts](tests/acp-driver.test.ts), [tests/permission-key.test.ts](tests/permission-key.test.ts)).

### Fixed

- Shadow approval-gate mode (`approvals.gateMode: "shadow"`) now refuses all three shadow tools and keeps provider turns refused when `bash`, `write`, or `edit` is already owned by a non-builtin source, reporting the colliding owner and pointing to `dedicated` mode in `/agy doctor` and `AskAntigravity` refusals (issue #75). The bridge's own shadows remain exempt across `/new`, `/resume`, and `/fork` restarts ([src/approval-gate.ts](src/approval-gate.ts), [src/ask-tool.ts](src/ask-tool.ts), [extensions/index.ts](extensions/index.ts), [tests/gate-startup.test.ts](tests/gate-startup.test.ts)).
- Every spawned `agy` process inherits loopback hosts (`localhost`, `127.0.0.1`, `::1`) in both `NO_PROXY` and `no_proxy`, preserving existing entries and mirroring a single spelling to both, so user proxy settings cannot route local MCP traffic off loopback ([src/proxy-env.ts](src/proxy-env.ts), [tests/proxy-env.test.ts](tests/proxy-env.test.ts)).

## [1.23.13] - 2026-12-22

### Fixed

- `AskAntigravity` no longer opens a console window on Windows (issue #74). The `agy` spawn keeps `detached` off win32 (`agySpawnDetached`) and tree kills go through `createKillTree` from `@estebanforge/pi-ask-shared`, so timeouts and `/agy-stop` use `taskkill /T /F` on Windows ([src/ask-tool.ts](src/ask-tool.ts), [tests/windows-hide.test.ts](tests/windows-hide.test.ts)).

## [1.23.12] - 2026-12-21

### Fixed

- The startup credential hint no longer fires on a keychain-only agy login (issue #73). `antigravityAuthMetadataPaths()` now also watches the unified-session marker (`~/.gemini/antigravity-unified-session`) and the unified file-store pair (`~/.gemini/antigravity-cli/antigravity-oauth-token-unified` and `antigravity-oauth-token-unified-session`), still by stat metadata only and never by reading contents. Observed on agy 1.6.1 on macOS, the keychain-only login leaves the empty session marker; agy 1.5.30+ uses that marker to select the unified keychain slot, so the hint stays quiet without a keychain probe ([src/auth-state.ts](src/auth-state.ts), [tests/auth-state.test.ts](tests/auth-state.test.ts)).
- Compaction and `/tree` summaries no longer deadlock behind a parked ACP turn whose bridge call escalated (issue #72). The preempt now closes escalated parks too (their results can only reach agy through the blocked continuation, and they stay pollable for late delivery), and `runTurnDriver` guards every `cacheRetention: "none"` pass with the same preempt so handler order cannot reopen the gap. A queued `run()` in both drivers now rejects immediately when its abort signal fires (FIFO slot preserved, no dispatch), and the provider finalizes that rejection as aborted, so Escape terminates a waiting summary instead of hanging until the parked turn ends. [src/compaction-preempt.ts](src/compaction-preempt.ts), [src/turn-queue.ts](src/turn-queue.ts), [src/acp/driver.ts](src/acp/driver.ts), [src/driver.ts](src/driver.ts), [src/provider.ts](src/provider.ts), [tests/compaction-preempt.test.ts](tests/compaction-preempt.test.ts), [tests/acp-driver.test.ts](tests/acp-driver.test.ts), [tests/driver.test.ts](tests/driver.test.ts), [tests/provider-compaction-lifecycle.test.ts](tests/provider-compaction-lifecycle.test.ts).

## [1.23.11] - 2026-12-20

### Changed

- **The AskAntigravity default model is now `gemini-helium` (was `gemini-4-hydrogen`).** Google's helium line replaces hydrogen as the current fast all-rounder; the stable slug is `gemini-helium` (no `-4-`), and hydrogen stays in the agy 1.6.1 catalog, so existing configs pinned to `gemini-4-hydrogen` keep resolving. `DEFAULTS.defaultModel` ([src/config.ts](src/config.ts)), the ask-tool `model` param description ([src/ask-tool.ts](src/ask-tool.ts)), and the `/agy` dialog values ([extensions/index.ts](extensions/index.ts)) follow the new line. `FALLBACK_MODELS` moves `gemini-helium` into the first slot so the offline picker default stays aligned with the configured default (hydrogen keeps its second slot; tier comment re-synced against agy 1.6.1, 2026-12-20). [src/models.ts](src/models.ts).

## [1.23.10] - 2026-12-20

### Added

- Deterministic codepoint sorting for the advertised MCP bridge catalog: `directDefs` in `bridgeCatalogSplit()` (both `all` and `codemode` modes), proxied tool names before truncation in `bridgeToolInfoDef()`, `names: ["*"]` output in `formatBridgeToolInfo()`, and `scanSkills()` (covering both `catalogSummary()` and `activateSkillSchema()`'s `enum`, sorted after first-wins collision dedupe) (issue #70, requested by @atztao). [src/bridge-catalog.ts](src/bridge-catalog.ts), [src/skills.ts](src/skills.ts), [tests/bridge-catalog.test.ts](tests/bridge-catalog.test.ts), [tests/skills.test.ts](tests/skills.test.ts).
- MCP `annotations: { readOnlyHint: true, destructiveHint: false }` (frozen `READ_ONLY_ANNOTATIONS`) on bridge-local read-only tools (`bridge_tool_info`, `bridge_poll_result`, `activate_skill`) and strictly `sourceInfo`-verified builtin read-only tools (`read`, `grep`, `find`, `ls`) — `source === "builtin"` and `path === "builtin:<name>"`; spoofed overrides, missing paths, `codemode`, `bash`, `edit`, `write`, and `bridge_call_tool` stay unannotated (issue #70, requested by @atztao). **Behavior change:** live-verified on agy 1.6.1 (2026-12-20) that `mode: "auto"` skips `session/request_permission` for these tools; Pi-side permission extensions still gate the real tool round-trip. [src/bridge-catalog.ts](src/bridge-catalog.ts), [extensions/index.ts](extensions/index.ts), [tests/bridge-catalog.test.ts](tests/bridge-catalog.test.ts), [tests/mcp-server.test.ts](tests/mcp-server.test.ts).
- Native ACP `session/fork` for tip `/clone` (issue #70, requested by @atztao): `session_before_fork` forks the live held ACP session before respawn when `position === "at"` and `entryId === getLeafId()` with clean parent state (`canForkSession()` / `planForkRecord()` refuse `sync.inFlight`, `sync.invalidReason`, pending compaction handoff, or busy round-trips). The cloned binding travels through `BridgeRealm`'s pending-fork `Map` (keyed by `previousSessionFile`, 30s TTL, entry-count check, cleared on non-`fork` `session_start` or non-tip `session_before_fork`) into an early `session_start(reason: "fork")` handler. `AcpDriver.fork()` never spawns a connection, requires `holds(sessionId)`, and bounds the RPC to 5s without tearing down the live connection. `/fork` (`position: "before"`) and mid-history `/tree` remain on replay. [src/acp/connection.ts](src/acp/connection.ts), [src/acp/driver.ts](src/acp/driver.ts), [src/runtime.ts](src/runtime.ts), [src/sessions.ts](src/sessions.ts), [extensions/index.ts](extensions/index.ts), [tests/acp-fork.test.ts](tests/acp-fork.test.ts), [tests/acp-fork-handler.test.ts](tests/acp-fork-handler.test.ts), [tests/helpers/fake-acp-server.mjs](tests/helpers/fake-acp-server.mjs).

### Fixed

- ACP staged home path stays stable across same-process respawns (`session/load` after recycle/crash/mid-turn preempt), preventing Gemini prompt-cache misses caused by `agy` embedding the random `--gemini-dir` suffix near the top of its system prompt (issue #71, reported and prototyped by @LuciMars). `stageAgyHome()` accepts a validated `stableTag` to reuse `<prefix>-<pid>-<tag>` with atomic `mcp_config.json` / `GEMINI.md` / config-file refreshes, stale config pruning, and removal of deleted global `GEMINI.md` / `antigravity-cli` entries. Each `AcpDriver` generates its own tag once so same-PID sessions stay isolated (no `hooks.json` / lean-agent collisions) and the existing sweep regex still matches. `AcpConnection` adds `keepOnExit`, `stagedHome`, and `releaseHomeOnExit()` so an exiting old child cannot delete a respawned child's home, while pre-spawn failures discard the staged home immediately. `AcpDriver` cleans up on `start()` failure, `close("shutdown")`, and every `session_shutdown` via `releaseHome()` (surviving drivers re-stage at the same path; `/reload` creates a new driver with a fresh tag). `stream-json` stays unchanged since its staged home is already cached per factory. [src/acp/home.ts](src/acp/home.ts), [src/acp/connection.ts](src/acp/connection.ts), [src/acp/driver.ts](src/acp/driver.ts), [extensions/index.ts](extensions/index.ts), [tests/agy-home.test.ts](tests/agy-home.test.ts), [tests/acp-connection.test.ts](tests/acp-connection.test.ts), [tests/acp-driver.test.ts](tests/acp-driver.test.ts), [tests/helpers/fake-acp-server.mjs](tests/helpers/fake-acp-server.mjs).

## [1.23.9] - 2026-12-20

### Fixed

- `auth-metadata` joins `warnToastText()`'s silent set next to `turn-end` so non-TUI UIs that surface `activeUi.notify` calls (e.g. gentle-desk) no longer show a persistent generic `Antigravity warning: auth-metadata` notice, and TUI/headless runs no longer get a duplicate warning alongside `checkAgySetup()`'s friendly credential hint (issue #69, reported by @ashcroft08). `AGY_DEBUG=1` still records the event in the daily log. [src/warn-toast.ts](src/warn-toast.ts), [tests/warn-toast.test.ts](tests/warn-toast.test.ts).

## [1.23.8] - 2026-12-18

### Changed

- `FALLBACK_MODELS` (the offline picker used when `agy models` fails at load) now mirrors the agy 1.6.0 catalog: adds `gemini-4-neon`, `gemini-4-carbon`, `gemini-helium` (effort tiers as offered; carbon has no xhigh), the fixed-slug Orchestrator pair, and `claude-opus-5-5`; drops the retired `gemini-3.8-flash` / `gemini-3.1-pro` bases; `gemini-4-hydrogen` gains its xhigh tier and keeps the first slot as the offline default. [src/models.ts](src/models.ts).

## [1.23.7] - 2026-12-18

### Fixed

- ACP driver stall/timeout warns now reach their friendly toasts ("Antigravity stalled with no output; the turn was stopped" / "Antigravity turn timed out") instead of the raw "Antigravity warning: stall" generic: the ACP driver logs bare `stall` / `timeout` event names while the warn-to-toast wrapper matched only the stream-json suffixed forms (`stall:<turnId>` / `timeout:<turnId>`) (issue #67, reported by @atztao). `turn-end` joins the silent set next to `abort:` / `connection-exited`: every failed turn already finalizes with an error block in pi, so the extra "Antigravity warning: turn-end" toast was duplicate noise. Classification moved into the pure `warnToastText()` (both drivers' event-name contract pinned by tests). [src/warn-toast.ts](src/warn-toast.ts), [extensions/index.ts](extensions/index.ts), [tests/warn-toast.test.ts](tests/warn-toast.test.ts).
- ACP `agy-usage` footer and `turn-usage` logs now capture exact `PromptResponse.usage` (`cacheRead`) on `message_end`, supersede mid-turn synthetic/empty `toolUse` entries from the same prompt, and show `cache —` until a cache read is observed rather than always displaying `cache 0%` (issue #68, reported by @LuciMars). The accumulator keeps its per-run reset at `agent_end`; `acp.usageEstimate: "off"` keeps the footer silent even for exact numbers, and settled absolutes are the context-clamped counts (the cache ratio stays exact). [extensions/index.ts](extensions/index.ts), [tests/acp-usage-status.test.ts](tests/acp-usage-status.test.ts).

## [1.23.6] - 2026-12-17

### Fixed

- Text-only `sync` history rebuilds and `onSessionLoadFailed` swaps over the 3 MiB outbound frame budget now fall back to `digest` (when `digest` is enabled) and latch `sync.digestFallback` permanently for the session instead of deadlocking without triggering auto-compaction, and `OutboundFrameBudgetError` prefixes `prompt is too long:` so non-sync overflows trigger `pi-ai`'s `isContextOverflow()` (issue #66, reported by @atztao). [src/provider.ts](src/provider.ts), [src/acp/frame-pack.ts](src/acp/frame-pack.ts), [tests/provider-sync.test.ts](tests/provider-sync.test.ts).
- Routine `preemptParkedTurnOnAgentEnd()` teardowns no longer emit spurious `"warn"` logs (`round-trip-fail`, `call-tool-fail`, `turn-end`): non-tombstoned `dropPending` failures and `FAIL_REASON_AGENT_END` tool aborts log at `"debug"`, and `onTurnEnd` logs deliberate `agent-end` / `compaction` recycles at `"info"` via `isRoutinePreemptError()` (issue #66, reported by @atztao). [src/provider.ts](src/provider.ts), [src/compaction-preempt.ts](src/compaction-preempt.ts), [extensions/index.ts](extensions/index.ts), [tests/compaction-preempt.test.ts](tests/compaction-preempt.test.ts).
- Real-filesystem-path guidance (`Your native file tools such as view_file only read brain artifacts...`) now lives in `ACP_TOOL_NOTE` instead of `TOOL_PRIORITY_NOTE`, so it only ships when ACP runs with `bridgeTools: "all"` and active builtins rather than advertising unbridged tools under `bridgeTools: "none"`, `stream-json`, or narrowed toolsets (issue #65, reported by @choisunwoo715-alt). [src/provider.ts](src/provider.ts), [tests/provider-sysprompt.test.ts](tests/provider-sysprompt.test.ts).

## [1.23.5] - 2026-12-16

### Added

- Configurable escalation and poll-handoff settings (`pollHandoffAfter`, `escalateLongToolsMs`, `escalatedTimeoutMs`, with `AGY_POLL_HANDOFF_AFTER`, `AGY_ESCALATE_LONG_TOOLS_MS`, and `AGY_ESCALATED_TIMEOUT_MS` env overrides) so long-horizon workflows can tune the synchronous window, escalated TTL, or immediate turn-end handoff (`pollHandoffAfter: 0`) (issue #63). [src/config.ts](src/config.ts), [src/provider.ts](src/provider.ts), [extensions/index.ts](extensions/index.ts), [README.md](README.md), [tests/acp-config.test.ts](tests/acp-config.test.ts).

### Fixed

- Native `run_command` background waits with `NotificationTimeoutSeconds` no longer trip the inactivity stall guard (`ACP stalled for Nm with no output` / `agy stalled for Nm with no output`) on either engine while waiting for the wakeup notification (issue #64, reported by @kevinsleegerslameco). [src/driver-types.ts](src/driver-types.ts), [src/acp/driver.ts](src/acp/driver.ts), [src/driver.ts](src/driver.ts), [tests/acp-driver.test.ts](tests/acp-driver.test.ts), [tests/driver.test.ts](tests/driver.test.ts).
- Pi tools returning `terminate: true` (such as `goal_wait` / `goal_complete` / `goal_blocked`) no longer leave `agy` parked until escalation and polling loops: `pi.on("agent_end", ...)` now drops pending round-trips (including escalated ones) without recording `#dead` tombstones (`ToolRoundTrips.dropPending`) and closes any parked `agy` turn (`preemptParkedTurnOnAgentEnd`), preventing zombie `bridge_poll_result` loops and spurious `"Late tool delivery"` messages on wake-up (issue #63). [src/provider.ts](src/provider.ts), [src/compaction-preempt.ts](src/compaction-preempt.ts), [extensions/index.ts](extensions/index.ts), [tests/compaction-preempt.test.ts](tests/compaction-preempt.test.ts).

### Changed

- `codemodeCatalog()` now promotes `exposure: "model-only"` tools (e.g. `tool_search` and extension `model-only` tools) and `direct-tools.txt` extras into `directDefs` (with `_meta: { "antigravity/alwaysLoad": true }`) and omits `exposure: "codemode"` / `"deferred"` tools from `proxied` in `codemode` mode, matching Pi 1.10's tool exposure contract. [src/bridge-catalog.ts](src/bridge-catalog.ts), [src/provider.ts](src/provider.ts), [extensions/index.ts](extensions/index.ts), [README.md](README.md), [tests/bridge-catalog.test.ts](tests/bridge-catalog.test.ts).

## [1.23.4] - 2026-12-15

### Fixed

- Direct bridge tool definitions now carry `_meta: { "antigravity/alwaysLoad": true }` on `tools/list` (`directDefs` across `all`, `mcp`, and `codemode` modes), opting direct tools (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, `direct-tools.txt` extras, and `codemode`) back into eager schema loading on `agy 1.5.26+` while keeping `bridge_tool_info`, `bridge_call_tool`, `activate_skill`, and `bridge_poll_result` lazy (issue #62). [src/bridge-catalog.ts](src/bridge-catalog.ts), [src/mcp-server.ts](src/mcp-server.ts), [extensions/index.ts](extensions/index.ts), [tests/bridge-catalog.test.ts](tests/bridge-catalog.test.ts), [tests/mcp-server.test.ts](tests/mcp-server.test.ts).
- Permission-extension auto-detection (`packagesFrom()` in `approval-detect.ts`) now reads `entry.source` from object-form `packages` entries in Pi `settings.json` instead of filtering out non-string entries (issue #62). [src/approval-detect.ts](src/approval-detect.ts), [tests/approval-detect.test.ts](tests/approval-detect.test.ts).

## [1.23.3] - 2026-12-14

### Added

- Security guarantees doc: one table mapping each security surface (redaction shapes, daily-log value scanning, bridge MCP token auth, web-tool result gating, approval-gate fail-closed paths) to the regression test that fails when the guarantee breaks, so a dropped test or a drifted claim shows up in review instead of in production. [docs/security-guarantees.md](docs/security-guarantees.md).

### Fixed

- Secret redaction missed several secret shapes that free-text surfaces (stderr tails, error messages, log values) can carry: authorization codes (4/0A...) and OAuth client secrets (GOCSPX-...) matched nowhere, bare JWTs matched only when a named id_token field prefixed them, credentials in URL userinfo (https://user:pass@host) were untouched, Bearer credentials outside header syntax were untouched, password fields sat outside the token-ish field list, and credential header lines redacted only the first whitespace-delimited token (an Authorization: Basic credential or every cookie pair after the first survived). All now collapse to `<redacted>` (userinfo keeps its scheme, `https://<redacted>@`; header lines collapse the whole line after the key), with deliberate bounds: the JWT pattern caps only its header segment (256 chars; they are short by construction) so hostile dot-free runs stay linear instead of backtracking quadratically (an unbounded pattern took 11s on a 200 KB run) while oversized Keycloak/Azure/Okta payloads still redact, bare Bearer values must contain a digit or run 24+ characters so prose survives, and the authorization field joins the token-ish list so JSON-shaped headers stop leaking. Text that merely contains pattern fragments stays byte-identical ("Bearer authentication failed", "the Bearer of bad news", "desk-...", PWD= env paths, URLs with @ only in the path); the one accepted over-redaction (a prose word colliding with a header key wipes the rest of the line) is pinned as a test decision. [src/redact.ts](src/redact.ts), [tests/redact.test.ts](tests/redact.test.ts).

## [1.23.2] - 2026-12-12

### Fixed

- Long quota resets no longer re-spawn agy on every retry (issue #61): pi's default retry budget (3 attempts, 2/4/8s backoff) cannot outlast a reset counted in hours, yet each attempt re-invoked agy and re-streamed the quota warning before failing. The quota settle now arms a per-model memo (`src/quota-memo.ts`) from the parsed `resetsIn` (only when the settle matched the agy signature shared by every known agy copy, so quoted or loose-shaped prose can never block the model for the quoted window), and a dispatch for a model with a live memo settles instantly with the identical retryable `quotaErrorMessage` wording before any agy spawn - pi's retry classification and provider failover are unchanged, the reset countdown stays truthful (recomputed from the remaining window), and the message appends "restart pi to force a fresh attempt" for the top-up/false-positive escape. A model switch is never blocked (third-party quota is per model), pending parks bypass the memo (their continuations must reach agy to resolve, or the park strands), and a notice without a reset clause arms nothing. A quota top-up that lifts the block before expiry stays blocked until expiry or restart (accepted: clearing on a later OK settle is unreachable, since live-memo turns never reach agy). [src/quota-memo.ts](src/quota-memo.ts), [src/provider.ts](src/provider.ts), [tests/quota-memo.test.ts](tests/quota-memo.test.ts), [tests/provider-quota.test.ts](tests/provider-quota.test.ts).

## [1.23.1] - 2026-12-11

### Fixed

- Compaction, overflow recovery, and `/tree` branch summaries no longer fail with "Antigravity bridge: no live session in this process" when several pi sessions are live in one process (issue #60): pi's summarizers mint a fresh routing sessionId for the summary call, so the realm router matched no member and refused whenever more than one session was joined - single-session CLI worked only through the one-member fallback. The summarizer's AbortSignal, however, reaches `streamSimple` unchanged, so the router now resolves a claimed signal to the claiming member: `join()` hands out `claim(signal)` (a `WeakMap<AbortSignal, Member>`, self-expiring with pi's abort controllers, claims from left members ignored), the `session_before_compact` and a new `session_before_tree` handler claim the event's signal before the summary dispatches, and `#memberFor` checks the claim after the exact/prefix id loops and before the one-member fallback, so exact sessionId routing still wins and an unclaimed unmatched call keeps failing closed. Covers manual, threshold, overflow, and branch-summary paths without duplicating pi's compaction logic (retry, auth, and thinking level stay pi's). [src/runtime.ts](src/runtime.ts), [extensions/index.ts](extensions/index.ts), [tests/runtime.test.ts](tests/runtime.test.ts).

## [1.23.0] - 2026-12-11

### Added

- Users can promote their own extension tools into the direct catalog without the bridge encoding any tool names (issue #59; the visibility door, sibling of the prompt-append steering door). When `direct-tools.txt` exists in the bridge's extensions-data directory (one name per line, `#` comments), each listed name that is active in pi joins tools/list as a first-class direct tool with its real schema instead of riding the proxied info/call pair (ACP only in all and mcp modes; stream-json keeps its native-commands catalog, lean skips the file, codemode mode keeps its codemode-only projection with a listed `codemode` always ignored per issue #57, `/agy tools hide` still wins, and an inactive name silently does not materialize; edits apply on the next conversation or `/reload`). tools/list and the `bridge_tool_info` pair listing share one catalog split (`bridgeCatalogSplit`) so they can never contradict each other across modes (the codemode-mode divergence this closes was caught in review). agy acp silently drops large tool declarations over its per-model byte budget (fc95fd3), so a non-empty file logs `direct-tools-promoted` with the full tools/list size on each tools/list and `/agy doctor` classifies every name live vs ignored with the direct-catalog byte size. Visible is not preferred: pair the file with a `prompt-append.md` line when the model also needs steering toward the tool ([src/direct-tools.ts](src/direct-tools.ts), [src/bridge-catalog.ts](src/bridge-catalog.ts), [extensions/index.ts](extensions/index.ts), [tests/direct-tools.test.ts](tests/direct-tools.test.ts), [tests/bridge-catalog.test.ts](tests/bridge-catalog.test.ts), [README.md](README.md)).
- Users can steer agy toward their own installed extensions without the bridge encoding per-extension guidance (issue #59). When `prompt-append.md` exists in the bridge's extensions-data directory (`~/.pi/extensions-data/estebanforge/pi-antigravity-bridge/prompt-append.md`, following `PI_CODING_AGENT_DIR`), its text rides the system prompt block verbatim, after the bridge's own notes - placement, not authority: the bridge's turn mechanics still apply (16,384-character cap with warn + truncate past it, protecting the issue #56 outbound frame budget; read per dispatch, so an edit applies on the next shipped block through the existing system-prompt hash machinery on ACP and on the next fresh conversation on stream-json; skipped in lean mode, where the lean body is the protocol, and whenever pi's system prompt is disabled, since the appendix rides the system prompt gate; the text ships verbatim to the agy endpoint). The README documents the bridge's compatibility boundary: engine behavior and third-party extension coexistence are out of scope, and this file is the general escape hatch ([src/prompt-append.ts](src/prompt-append.ts), [src/provider.ts](src/provider.ts), [tests/prompt-append.test.ts](tests/prompt-append.test.ts), [tests/provider-sysprompt.test.ts](tests/provider-sysprompt.test.ts), [README.md](README.md)).
- `/agy doctor` now shows the signed-in Google account email and subscription tier (e.g. `thecososfamily@gmail.com (Google AI Pro)`), matching the `agy` CLI startup banner. Email comes from `agy login --status` and plan comes from ACP `authenticate` (`_meta.antigravity.tier.name`), probed in parallel with zero tokens spent and graceful fallback when signed out or unavailable ([src/account.ts](src/account.ts), [extensions/index.ts](extensions/index.ts), [tests/account.test.ts](tests/account.test.ts)).

### Fixed

- The lean agent body no longer routes proxied tools to a ToolName they never had (issue #57). The extension-tools paragraph now teaches the full path: `bridge_tool_info` to discover, then `ToolName "bridge_call_tool"` with `Arguments {"name":"<tool>","arguments_json":"<stringified JSON object>"}` - the old "run the tool by its ToolName" pointed at a name the MCP catalog never advertised (the bridge's direct-name fallback only serves schemas cached from an earlier session, which a lean model never had). The codemode paragraphs branch on a real discriminator instead of the direct-tool-count heuristic: `leanAgentBody` takes `codemodeDirect`, true only under `bridgeTools: "codemode"` where `codemodeCatalog` makes codemode the one direct tool and `ToolName "codemode"` stays correct; in the all-mode catalog codemode rides the pair exactly as `CODEMODE_MIXED_NOTE` teaches lean-off, and the hidden-defaults case (all mode with the seven defaults inactive or hidden via `/agy tools`) no longer claims "all pi tool work runs through ToolName codemode" for a proxied tool. Pi's own codemode description still rides verbatim (issue #48 pin). Known gap, accepted: the call-site flag derivation (`loadConfig().bridgeTools === "codemode"`) has no dedicated wiring test - the factory resolver is a one-liner and the harness cannot reach a lean spawn without a live ACP connection, so the unit pins pass the flag by hand ([src/lean-agent.ts](src/lean-agent.ts), [extensions/index.ts](extensions/index.ts), [tests/lean-agent.test.ts](tests/lean-agent.test.ts), [tests/provider-sysprompt.test.ts](tests/provider-sysprompt.test.ts)).
- Image-heavy ACP turns no longer fail at the outbound frame budget (issue #56). Session/prompt frames are measured exactly (both `session/prompt` senders now build blocks through one shared builder), and a frame over the 3 MiB budget offloads images oldest-first (history before the current request) to content-addressed, mode-0600 temp files in a user-private 0700 store dir (sha256-named, exclusive-create, reused across turns, 24h stale sweep that also clears stray directories; a store with loose permissions or foreign ownership is refused, and a truncated reused file is rewritten instead of served), then re-renders the history block with `stagedPath` markers so the model reads pixels from disk instead of the wire; the current request keeps its inline images when they fit and otherwise stages them the same way with an appended read note. With no bridged file-reading tools (`bridgeTools: "none"`) unaffordable images are omitted (marker only) instead of staged where nobody could read them. The digest fallback variant is packed independently (before, it shipped its own oversized prompt raw and could blow the budget alone), the steered-redelivery frame packs under the same contract, and an ACP session/load rebuild now applies the rebuild/fallback image set verbatim, so an offloaded or absent set clears stale request images instead of resending them. The offload loop measures by per-image byte estimates with one exact re-measure per pass (the old per-removal full-frame re-serialization was quadratic in history size), a frame that still cannot fit unlinks the files it staged, a budget refusal raised inside the session/load hook fails the turn verbatim instead of wrapped as a hook failure, the history preamble explains the `stagedPath`/`omitted` markers when they are present, and a hostile `mimeType` can no longer leak non-extension text into a staged filename. Text-only frames that still exceed the budget (a 4 MiB prompt) keep the previous hard refusal telling the model to compact ([src/acp/frame-pack.ts](src/acp/frame-pack.ts), [src/acp/history-sync.ts](src/acp/history-sync.ts), [src/acp/connection.ts](src/acp/connection.ts), [src/acp/driver.ts](src/acp/driver.ts), [src/provider.ts](src/provider.ts), [src/prompt-images.ts](src/prompt-images.ts), [src/history-projection.ts](src/history-projection.ts), [tests/acp-frame-pack.test.ts](tests/acp-frame-pack.test.ts), [tests/acp-driver.test.ts](tests/acp-driver.test.ts)).

## [1.22.2] - 2026-12-10

### Changed

- bridgeTools `all` now bridges pi's `codemode` tool alongside the extension tools whenever pi has it active, on both engines, through the proxied info/call pair - matching pi's own default coexistence surface, where an active codemode is a normal tool next to read/bash (issue #55). The codemode declaration rides the pair (keeps the direct catalog compact; the script source travels as one `bridge_call_tool` argument) and is admitted only when active and not session-hidden; `partitionBridgeTools` keeps it out of the direct set. The provider prompt gains a short mixed-codemode note (`CODEMODE_MIXED_NOTE`) stating the pair-call shape (`name: "codemode"`, `arguments_json: {"code": "<JavaScript source>"}`), deferring single operations to direct calls, and carrying the compact-return / ~8 KB discipline - `CODEMODE_NOTE` still ships only under `bridgeTools: "codemode"`, since its "direct tools are not in your tool list" premise is false in a mixed catalog and it would contradict `ACP_TOOL_NOTE`. Both codemode notes now gate on the live bridged catalog (`catalogHasTool`: mode + active set + session hides) instead of the active set alone, so `/agy tools hide codemode` also suppresses the note - the old probe shipped it while the engine had no codemode to call. The lean agent body gets an additive codemode paragraph when direct tools are bridged (the flat "all work through codemode" sentence would contradict the direct list), `/agy tools hide <x>` warns that codemode scripts can still call hidden tools pi-side (hide codemode to close that path), `/agy doctor` reports when the all-mode catalog lacks codemode, and the mode help / setting description / README document the new surface. Nested codemode scripts still execute pi-side past the bridge's dispatch gate, so session hides stay advisory for scripts - documented trade-off, unchanged from codemode mode ([src/bridge-catalog.ts](src/bridge-catalog.ts), [src/provider.ts](src/provider.ts), [src/lean-agent.ts](src/lean-agent.ts), [extensions/index.ts](extensions/index.ts), [tests/bridge-catalog.test.ts](tests/bridge-catalog.test.ts), [tests/provider-sysprompt.test.ts](tests/provider-sysprompt.test.ts), [tests/lean-agent.test.ts](tests/lean-agent.test.ts), [README.md](README.md)).

## [1.22.1] - 2026-12-10

### Added

- Antigravity models now carry pi 1.9.0's `label` field (`"agy bridge"`) so /model and model search disambiguate bridge entries from same-id models of other providers. `rank` stays unset on purpose: pi resolves fuzzy `--model` lookups to the lowest rank, unset keeps the same tier as built-in providers, and cross-provider same-id lookups stay exactly as ambiguous as before. Pi peer floor moves to ^1.9.0, the first release carrying the field ([src/models.ts](src/models.ts), [extensions/index.ts](extensions/index.ts), [tests/models.test.ts](tests/models.test.ts)).

### Fixed

- Background-task watcher no longer fires spurious or zombie wakes on hosts where `lsof` cannot finish inside its 5s budget, and RPC hosts get a kill switch (issue #53, reported by @emosheeep). Three root causes, three fixes:
  - **liveness** — Linux now scans `/proc/<pid>/fd` readlinks instead of `lsof` (orders of magnitude faster on the reporter's busy host: no mount `stat()` stalls, works in containers without `lsof`); targets match by `realpath` (Fedora ostree symlinks), unlinked-but-held fds stay unmatchable per the existing rotation rule, and unreadable fd dirs (hidepid=1, EACCES sandboxes) or a blown scan deadline degrade to unknown-liveness, never a silently empty scan. Under hidepid=2 the scan proves same-uid holders only — the only uid that writes these logs, and the same limit unprivileged `lsof` had. A deadline hit reports unknown directly instead of paying a second 5s `lsof` stall; `lsof` stays for macOS and as the fallback for unreadable procfs.
  - **zombie re-arms** — `rearmPlansFromEntries` expires armed records past `WATCH_CAP_MS` (a live watch cannot outlive the cap) and persists their settled twin; a superseded watch now also lands its twin, closing the orphan-armed gap.
  - **baseline hole** — the #46 Poll-1 baseline no longer demands a liveness reading: on unknown liveness a finished log baselines on `(bytes, mtime)` stability, so lsof-outage and Windows hosts stop emitting the 30s noise wake they have shipped since #46. The skip is an entry gate, not a per-poll filter: a baselined task that later reads known-active keeps flowing and wakes when it goes idle, and the trade-off (a live task silent 30s+ before poll 1 is no longer wakeable without a liveness signal) is documented at the baseline.
  - Plus `backgroundWatch` config key / `AGY_BACKGROUND_WATCH` env (default on): off stops arming entirely, settles all unpaired armed records, and silences even an already-running watch's wake — for RPC orchestrators where any `triggerTurn` follow-up replaces the canonical reply ([src/tasks.ts](src/tasks.ts), [src/background-watch.ts](src/background-watch.ts), [src/config.ts](src/config.ts), [extensions/index.ts](extensions/index.ts), [tests/tasks.test.ts](tests/tasks.test.ts), [tests/background-watch.test.ts](tests/background-watch.test.ts), [tests/config.test.ts](tests/config.test.ts), [README.md](README.md)).

- Lean-off codemode sessions no longer burn extra native `read_file` turns on bridge plumbing (issue #52, reported by @atztao-qq): `CODEMODE_NOTE` now states codemode's own argument shape (`{"code": "<JavaScript>"}`) so fresh sessions stop reading the lazy MCP manifest `codemode.json` just to learn it, carries the compact-return discipline (shared verbatim with the lean agent body via one exported constant, so the two surfaces cannot drift again), and adds a soft ~8 KB single-return hint with in-script spill recovery: larger returns can spill to a `.system_generated/steps/<n>/output.txt` file, and the note directs any spill read through a codemode script instead of a native read, without naming a concrete pi tool (the issue #48 no-tool-list rule holds, enforced by the existing test). Prompt-side only: the hint rides the system-prompt gate like the rest of the note, and the ~8 KB figure is guidance, not a contract ([src/provider.ts](src/provider.ts), [src/lean-agent.ts](src/lean-agent.ts), [tests/provider-sysprompt.test.ts](tests/provider-sysprompt.test.ts)).

- Staged homes no longer copy disabled MCP servers, so turn 2 of every ACP conversation keeps its prompt cache hit (issue #54, thanks to @choisunwoo715-alt for the report and the fix diagnosis). `stageAgyHome` filtered staged servers by name only, so `disabled: true` entries from the global `mcp_config.json` landed in the staged home too; `agy acp` adds the disabled servers' names to the `<mcp_servers>` prompt section only after the first request, so requests 1 and 2 carried different system prompts and every conversation re-read the full ~13k-token prefix on turn 2 before cache hits resumed from turn 3 (reporter-measured: a 3-turn coding task went from ~75k to ~47k uncached input per run, matching raw agy CLI). The filter now also drops entries whose `disabled === true`; strict is the file's own convention (`setBridgeEntriesDisabled`), because a boolish-tolerant parse could drop a server the child actually treats as enabled, the worse failure; disabled servers cannot run anywhere, so the staged tool surface is unchanged, and the one behavior delta (an agy-side runtime enablement of a disabled server can no longer find it in the staged home) is a probe note only. Both engines stage through `stageAgyHome`, so stream-json inherits the same cleaner config ([src/acp/home.ts](src/acp/home.ts), [tests/agy-home.test.ts](tests/agy-home.test.ts)).

## [1.22.0] - 2026-12-09

### Changed

- Lean agent mode is now opt-in via config file or env only, and the keys are renamed: `acp.leanAgent` → `acp.leanAgentOptIn`, `AGY_ACP_LEAN_AGENT` → `AGY_ACP_LEAN_AGENT_OPT_IN`. A tools-minimal custom agent sits in a gray area of the Antigravity Additional Terms §6 (modifying/repurposing the harness vs the permitted custom-agent and ACP carve-outs), so enablement is a deliberate hand edit of config.json (or the env var). The retired names are never migrated and never read: an install that had lean on before the rename starts with lean off, gets a config warning pointing at the new names on every load (only a truthy retired value warns, so the `leanAgent: false` that every 1.21.x save persisted stays silent), and re-enables only by editing the file again; the next unrelated save drops the retired key, removing the warning with it. Runtime behavior is unchanged. Parse, round-trip, retired-name, and warning-summary coverage in [tests/acp-config.test.ts](tests/acp-config.test.ts) and [tests/config.test.ts](tests/config.test.ts), surface contract in [tests/lean-config-only.test.ts](tests/lean-config-only.test.ts) ([src/config.ts](src/config.ts)). The README gains a dedicated Lean agent section under the Terms of Service notice covering mechanics, enablement, the §6 gray area (replacement of agy's default components, the token-footprint telemetry signature), risks, and the at-your-own-risk disclaimer ([README.md](README.md)).

### Removed

- Every lean agent UI surface: the `/agy lean on|off` subcommand, the settings picker row, the settings status row, the picker-close toast entry, and both usage-string mentions ([extensions/index.ts](extensions/index.ts), [tests/lean-config-only.test.ts](tests/lean-config-only.test.ts)).

## [1.21.6] - 2026-12-09

### Fixed

- One-shot agy subcommand spawns no longer share pi's controlling terminal (issue #51, reported by @atztao with the verified PoC): `agy models`/`usage`/`--version`, the `--gemini_dir` probe and the one-shot web delegate spawned without `detached`, so agy's embedded termenv/lipgloss opened pi's own tty and wrote OSC 11 background-color and DA queries; the terminal's reply raced pi's reader and the leftover bytes (`ESC]11;rgb:…` plus a trailing BEL) leaked into pi's stdin — prompt-editor garbage, autocomplete triggers, and the BEL reading as Ctrl+G, launching the external editor and leaving `/tmp/pi-editor-*` dirs. All five sites now spawn detached on POSIX (setsid drops the controlling tty; the reporter measured `tty_written` empty in that state), every kill path (output cap, watchdog, abort/timeout, final sweep) reaches the child's whole process group through a shared `killAgyTree` helper, and web-run `stop()` gains the driver's SIGTERM→750ms→SIGKILL escalation so a SIGTERM-ignoring agent can no longer hang the run promise forever. win32 keeps its attached semantics (`windowsHide` conhost avoidance unchanged, issue #42); the accepted trade-off is that a terminal Ctrl-C no longer reaches these children, the same one the turn driver already makes ([src/agy-spawn.ts](src/agy-spawn.ts), [src/models.ts](src/models.ts), [src/agy-version.ts](src/agy-version.ts), [src/web-tools.ts](src/web-tools.ts), [tests/tty-detach.test.ts](tests/tty-detach.test.ts)).

## [1.21.5] - 2026-12-09

### Fixed

- Transient agy executor/backend failures no longer settle as successful replies (issue #50): agy can close a turn `end_turn` and stream the failure as ⚠ notice text (`⚠ NOT_FOUND (code 404): Requested entity was not found.`, `⚠ agent executor error: ... Service Unavailable`), which the OK-settle guard previously published verbatim, so pi's built-in retry and provider failover never fired on unattended sessions. The guard now reclassifies notice-shaped responses (start-anchored `⚠ agent executor error:` or `⚠ STATUS (code NNN)`, 500-char cap, checked after the quota and auth gates on the post-activity tail and the full response alike) into a retryable pi error. The constant errorMessage carries the retryable marker itself because pi-ai's `isRetryableAssistantError` has no 404/NOT_FOUND rule, and the raw notice is never echoed since its text can carry pi-ai fail-fast markers; a true permanent status burns pi's retry budget and then fails visibly (accepted trade-off) ([src/executor-notice.ts](src/executor-notice.ts), [src/provider.ts](src/provider.ts), [tests/executor-notice.test.ts](tests/executor-notice.test.ts), [tests/provider-quota.test.ts](tests/provider-quota.test.ts)).

## [1.21.4] - 2026-12-08

### Fixed

- Assistant messages now carry a real `usage.cost` (issue #49, reported and first patched by @hectormr206): the bridge always emitted zeros, so a model price set through pi's `modelOverrides.<id>.cost` in `models.json` never showed and every Antigravity turn listed at `$0.000` while other providers priced fine. Each usage frame now prices its token counts with pi-ai's `calculateCost` (exported since pi-ai 1.5.1, the exact pin of the pi-coding-agent 1.5.1 floor), and settle re-prices once more so the cost stays derivable from the emitted counts after `clampOverflowUsage` rescales a multi-inference billing sum (issue #20). The shipped catalog price stays all zeros, so nothing changes without an override; token counts, estimates and the overflow clamp are untouched, and error turns that report tokens are priced like any other frame — the reporter offered skipping them, but the tokens are spent either way ([src/provider.ts](src/provider.ts), [src/stream-events.ts](src/stream-events.ts), [tests/provider-usage-cost.test.ts](tests/provider-usage-cost.test.ts)).

## [1.21.3] - 2026-12-07

### Fixed

- The codemode system-prompt note no longer hard-codes the callable tool list (issue #48 follow-up, same reporter): `CODEMODE_NOTE` shipped lean-off under `bridgeTools: "codemode"` and told the model to call `tools.read, tools.ls, tools.grep, tools.find, tools.edit, tools.write, tools.bash` — a list that lies whenever pi's active set differs, since `ls` is a builtin the default set omits and `ALL_TOOLS` only lists the live one. Reporter-measured cost of one guessed name: one failed script (`TypeError: tools.ls does not exist`) plus a full extra inference over growing context. The note now names no tools: it redirects pi tool work into scripts via `tools.<name>(args)`, teaches the script grammar, and points at the ALL_TOOLS/searchTools/describeTool discovery surface — the same shape as the lean body's no-description fallback from 1.21.2 ([src/provider.ts](src/provider.ts), [tests/provider-sysprompt.test.ts](tests/provider-sysprompt.test.ts)).

## [1.21.2] - 2026-12-06

### Fixed

- Lean agent codemode bodies no longer invent a callable tool surface (issue #48, reported and first patched by @choisunwoo715-alt, thanks for the PoC patch and the token measurements that drove the final shape): the hard-coded paragraph named the seven pi builtins plus "every extension tool" as script-callable, which fails the moment pi's active set differs — under `codemode.mode: "only"` a script calling an inactive name dies with `TypeError: tools.ls does not exist`, and each failed script costs a full extra inference over growing context. `leanAgentBody` now embeds the bridge catalog's codemode description verbatim (pi builds it where the active tool set is known, so it is the only truthful surface) plus one behavioral line: batch steps into one script, compute and filter inside it, return only what the answer needs. Without a description the fallback teaches the script grammar and the ALL_TOOLS/searchTools/describeTool discovery path and still names no tools. Trade-off: the static description carries no per-tool call shapes, so a guessed argument can still cost one pi-side describeTool lookup or a failed script where pi's full per-request description would have prevented it ([src/lean-agent.ts](src/lean-agent.ts), [tests/lean-agent.test.ts](tests/lean-agent.test.ts)).

## [1.21.1] - 2026-12-06

### Fixed

- Synchronous `run_command` calls no longer trigger spurious `agy-background-task` wakes 30s after their turn ends, and `/reload`/`/resume` no longer re-sweep their historical task logs (issue #46, reported and first patched by @shiyang07ca): the agy schema forces a positive `WaitMsBeforeAsync` onto foreground runs, so every sync command armed the watcher, and a log already idle with a known `lsof` reading at poll 1 is finished work from a turn that has since ended. The watcher now baselines poll-1 idle liveness-known logs and skips them until their (bytes, mtime) key changes — later growth re-enters the wake path, a one-poll lsof outage drops the skip and fails toward waking, and mixed turns keep waking for genuinely active tasks. The silent-settle path and the empty-view finish path now persist the settled twin entry with empty `taskIds`, so reload recovery can never re-arm those watches. Trade-off: a background task that completes during a `/reload` now stays silent, because the re-armed watcher sees an already-idle log it cannot distinguish from a finished sync command; tasks still running at reload wake as before ([src/background-watch.ts](src/background-watch.ts), [tests/background-watch.test.ts](tests/background-watch.test.ts)).

## [1.21.0] - 2026-12-05

### Added

- ACP conversations now receive mid-session pi system-prompt changes (issue #45, reported by @sevenc-nanashi with a PoC): extensions that rewrite the system prompt inside one pi session (plan-mode switches, context-hook rewrites) ship exactly one update block to the bound agy conversation instead of being ignored until the next fresh conversation. A sha256 of the last delivered prompt plus an update count ride the session record (`systemPromptHash`/`systemPromptUpdates`), so each change delivers once across restarts; claims land only on delivery proof (settle OK or park), a failed update turn re-ships, late strands/resume seeds defer to the next plain turn, a churning prompt (changes every turn) caps at 8 updates per conversation with a single warn and then stays stale like before, and records written before this feature adopt the current prompt as their baseline instead of re-shipping to every existing session. stream-json keeps the fresh-only gate (its carrier is a staged agent file fixed per process; an inline block risks the ~25KB silent drop) and the `/agy system-prompt` copy now says so ([src/provider.ts](src/provider.ts), [src/sessions.ts](src/sessions.ts), [extensions/index.ts](extensions/index.ts), [tests/provider-sysprompt.test.ts](tests/provider-sysprompt.test.ts), [tests/provider-sync.test.ts](tests/provider-sync.test.ts), [tests/sessions.test.ts](tests/sessions.test.ts)).

## [1.20.2] - 2026-12-05

### Fixed

- ACP `sync` handoff (`AGY_HANDOFF=sync`) now sends the current user request block ahead of the `urn:pi-bridge:history:v1` replay resource in `session/prompt` so large replay histories do not bury the live request (issue #44, reported and first patched by @rochecompaan; digest ordering for `urn:pi-bridge:context-digest` is unchanged, and the history preamble no longer claims the input "follows separately"; wire order is pinned by tests while model-level validation is the reporter's exact-marker runs on one model) ([src/acp/connection.ts](src/acp/connection.ts), [src/acp/history-sync.ts](src/acp/history-sync.ts), [src/history-projection.ts](src/history-projection.ts), [tests/acp-driver.test.ts](tests/acp-driver.test.ts)).

- agy's quota and auth notices no longer settle as successful replies when the turn also ran thinking or tool calls (issue #43, reported and first patched by @hectormr206): the settle-path guard previously applied to text-only turns only, so a subagent with thinking enabled received `⚠ Individual quota reached. ... Resets in 3h41m42s.` as its final answer and pi provider failover never fired. After thought/tool activity, detection now reclassifies a start-anchored notice (<= 400 chars) emitted after the last non-text activity: quota requires the agy signature ("upgrade your subscription to increase your limits"; Individual and Third-party copies) and settles retryable for failover, while auth additionally requires a vendor reference ("agy" or "Antigravity", because work reports legitimately start with the same auth phrases) and settles fail-fast like all auth errors (login is a human action: no retry loop, no failover); the full settled response backs up the post-activity text when a later activity wiped it. Loose notices after activity, answers that merely discuss quota/auth wording, and the session binding keep their previous behavior ([src/quota-notice.ts](src/quota-notice.ts), [src/auth-state.ts](src/auth-state.ts), [src/provider.ts](src/provider.ts)).

## [1.20.1] - 2026-12-04

### Fixed

- Child process spawns on Windows no longer flash a visible `conhost` console window when running under console-less hosts such as `pi-web` (issue #42, thanks to @JsonSong89 for the report and diagnosis): added `windowsHide: true` to all remaining `spawn`, `execSync`, and `execFileSync` calls across [models.ts](src/models.ts), [agy-version.ts](src/agy-version.ts), [tasks.ts](src/tasks.ts), [ask-tool.ts](src/ask-tool.ts), [patch-cleanup.ts](src/patch-cleanup.ts), [diff-render.ts](src/diff-render.ts), and [extensions/index.ts](extensions/index.ts), pinned by a contract test in [tests/windows-hide.test.ts](tests/windows-hide.test.ts).

## [1.20.0] - 2026-12-03

### Fixed

- Diverged sync continuations no longer stamp a trimmed transcript onto the stale ACP conversation (issue #40, reported and first patched by @rochecompaan; landed with the divergence predicate narrowed to the trim case): when a context hook (pi-context-paging) trims or rewrites earlier turns while a sync turn is parked on a bridge call, the continuation re-plans as a `changed-inflight-prefix` rebuild, and settlement used to ignore the plan (bound() + dispatching() + finish() skipped the id check via freshConversation and adopted the old conversation id), so the terminal checkpoint claimed the trimmed transcript equals the old conversation and every later turn kept continuing warm on a conversation that still holds the evicted turns. Settlement now invalidates with the plan reason and persists the invalidated record, so the next user turn rebuilds a fresh conversation from the trimmed transcript; the churn gate is untouched (it counts only fresh-dispatch `changed-prefix` streaks, not invalidReason rebuilds). The divergence guard is deliberately narrow: a steered continuation (`new-user-during-turn`) is not divergence because the steering carrier already delivered the steer into the same conversation, so its settlement stays terminal and warm, pinned by a new steered-continuation provider test.

### Added

- Auth-state detection with zero credential reads: agy's logged-out and expired-session failures used to surface as raw driver error text with no actionable guidance. A new auth-state module classifies the evidenced auth error wording in driver/spawn error strings and start-anchored notice text a settled turn may carry (same conservative shape as the quota notice: start anchor, 400-character cap), and reclassifies both into a fixed actionable errorMessage ("run `agy acp --login`") that pi-ai classifies as fail-fast — no retry loop, no provider failover, and the raw upstream text is never echoed, so copy drift cannot poison the classification. The module also watches the five known agy credential files by stat metadata only (size/mtime/inode, never a content read, keeping credentials inside the official runtime per Antigravity ToS §6), and session startup now emits a soft once-per-process hint when no credential marker exists anywhere — hedged, because keyring-only logins may legitimately leave none; on agy 1.5.22 the live marker is ~/.config/antigravity/credential-user-scope. Pinned by tests/auth-state.test.ts (10 cases, including the fail-fast classification asserted against pi-ai's real isRetryableAssistantError).

- Configurable ACP context-digest character cap (issue #41, patch by @pechhe; `acp.digestMaxChars` / `AGY_ACP_DIGEST_MAX_CHARS`, valid range `4000`-`120000`, default `24000`): applies to both primary ACP context digests and fresh-rebuild fallback digests (`stream-json` keeps its inline `8000` / `25KB` prompt cap). Lets sessions with large post-compaction tails (such as `keepRecentTokens >= 40000`) preserve recent kept turns after compaction rotation within the `120000`-char `embeddedContext` envelope verified by `scripts/probe-acp-context.mjs`. Invalid or out-of-range values fall back to `24000` with a `parseWarnings` entry.

## [1.19.1] - 2026-12-03

### Fixed

- The shared-quota notice was never detected as a quota exhaustion (issue #39, thanks to @hectormr206 for the report and the fix diagnosis): its prefix word before "quota reached" is hyphenated ("Third-party"), which the detection pattern's `[a-z]+` word class could not match, so the ACP turn settled as a normal reply with no errorMessage and provider failover / model fallback chains never fired — the session kept answering with the notice until the reset. The optional prefix word now allows internal hyphens (`[a-z][a-z-]*`) while staying letter-initial, so a leading dash still cannot open it; the start anchor, the 400-character cap and the retryable errorMessage classification are unchanged, pinned by seven new cases in the quota-notice tests.

## [1.19.0] - 2026-12-02

### Added

- Steering cut-in for the ACP engine (issue #38): a message the user sends while a bridge tool round-trip is parked now reaches the model at the next tool boundary instead of after the whole turn ends. With a bound conversation and a live turn, the steer rides the parked call's still-open MCP HTTP response as extra content blocks — a `[pi]`-framed text block stating it supersedes the pre-park plan, plus image blocks when the steer carries images — so agy reads it as a mid-turn user message, not tool output. The last non-escalated bridge result of the batch carries; escalated, approval and rt entries have no model-facing response body and keep the end-of-turn delivery, as do dead turns, unbound records and the stream-json engine (byte-identical there). The carry counts as delivered when the HTTP response is written; if the turn fails afterwards, the pre-turn record holds and the digest re-offers the steer, so nothing is lost pi-side. Verified live on agy 1.5.22 with `scripts/smoke-steering.mjs`: a steered round-trip delivered the carried block and the model answered it at the next boundary, with no duplicate delivery. Lean agent sessions are not live-verified for the carrier (the smoke runs the default agent); under lean the block is plain MCP content and should arrive intact.

### Fixed

- A steer (or any trailing user run) over a dead parked turn with stranded escalated results shipped twice: once joined into the redelivery prompt, then again through the post-outcome sweep, because `steerLedFresh` required `late` to be empty before trusting the dispatch. The flag now fires only when the dispatch actually carries every collected steer — trailing-run prompt or images, each steer at or after `runStart` — so a steer joined with stranded results ships once, an image-only steer no longer duplicates (prompt-null runs count by images), and a steer stranded before the run's start stays with the sweep as its deliverer, duplicating the in-run one instead of losing the other. The fresh steering window also opens for such dispatches, since the sweep that used to claim the steer stays off. Pinned by the reworked orphaned-escalation redelivery test (4 requests → 3) and new steering cases.

## [1.18.0] - 2026-12-02

### Added

- A lean agent mode for the ACP engine (off by default): `acp.leanAgent` (env `AGY_ACP_LEAN_AGENT`, `/agy lean on|off`, and a settings row) spawns agy with a staged custom agent whose frontmatter excludes the default components, so the model's only tool is the generic `call_mcp_tool` wrapper reaching the bridge MCP server instead of agy's full native tool set and default prompt — measured ~0.6-0.9k input tokens on a trivial first turn versus ~19.3k for the default agent on agy 1.5.22. The agent file stages per spawn inside the isolated ACP home (the staged agents junction is replaced by a real dir with the user's own agents re-linked entry by entry, never the lean agent's own name), so nothing lands in the global agents dir — a user agent named `pi-bridge-lean` is never linked or overwritten — and cleanup rides the staged-home sweep; the mcpServers entry carries only the server name because session/new supplies the url and credential header. The agent body is generated from the live bridge catalog at spawn: under `bridgeTools: "codemode"` it teaches the script path (one visible tool; scripts reach everything pi-side), under `"all"` it names the seven direct builtins plus the discovery pair, and it always teaches the STILL RUNNING poll discipline. Every provider prompt note asserts a typed per-tool surface a lean agent never has, so notes are suppressed in lean mode and the agent body is the sole protocol source. The `call_mcp_tool` frames the lean model produces (`{ServerName, ToolName, Arguments}`) are unwrapped in the ACP event mapping, so the pi-bridge display filter, poll folding and round-trip tracking keep working; `bridge_tool_info` serves the full authorized catalog under lean (typed per-tool definitions never reach the model). Session keys gain an `@lean` marker so flipping the setting never resumes a conversation recorded under the other agent mode. Caveats: verified on agy 1.5.22; `manage_task`, `list_resources` and `read_resource` stay model-visible above the bridge surface (agy keeps them under exclusion); changing the setting requires a pi restart (the agent file stages at spawn, and an unknown `--agent` name hangs session/new); lean is ACP-only — the stream-json carrier deliberately keeps agy defaults.

## [1.17.3] - 2026-12-02

### Fixed

- The stream-json consent modal is paused: no path shows it any more. The warning was built on one fact, and that fact is gone: Google weighted custom-agent turns at 4x Gemini quota per token on agy 1.5.17 and then reverted the change server-side on 2026-11-30, before the modal shipped in 1.17.0. A reproduction on agy 1.5.20 measured the same quota rate for a custom agent and the default agent, and the vendor confirmed the revert. The modal therefore asked users to consent to a cost that was not being charged, on the first-run picker, at session_start, on `/agy engine stream-json` and on the settings row: all four call sites are unwired, and the copy no longer states a 4x rate as current. The gate itself (the modal, the copy, the `streamJsonAcknowledged` config flag) is kept, not deleted: the vendor said it will look for other ways to curb abuse, so a reweighting can return without notice, and the rewire is four call sites plus a copy update. The copy now states the history (weighted on 1.5.17, reverted on 2026-11-30) instead of a live rate, and the docs match. Users on stream-json see no change in behavior; users who had not answered the old modal are not asked again.

## [1.17.2] - 2026-11-30

### Fixed

- pi 1.x builtin MCP and `tool_search` tools are now visible to agy in the all, mcp and codemode modes (issue #34, thanks to mfirdausazizi for the report and the patch). Pi 1.x stamps the builtin `mcp` and `tool-search` extensions' tools (direct MCP tools, deferred MCP tools, MCP resource tools) with `sourceInfo.source === "builtin"`, the same source as pi's core builtins, so the catalog's builtin filter dropped them all: pi-configured MCP servers were invisible to agy, deferred servers could not be discovered or called, and resource tools were unreachable. The catalog now distinguishes by `sourceInfo.path`: an exact allowlist (`builtin:mcp`, `builtin:tool-search`) bridges those tools through the proxied info/call pair on BOTH engines (they run pi-side with no agy-native twin; the stream-json contract that stays native now reads "the seven DEFAULT builtins", and this fix widens the stream-json catalog deliberately). Security notes, unchanged mechanics but a wider surface: bridged tools execute pi-side and bypass `approvals.mode`/`skipPermissions`, so your pi-configured MCP servers (filesystem, shell, SaaS writes) become reachable by agy under "all"; authenticated servers act with your credentials at agy's direction, and agy's native web tools make this an untrusted-content-to-action path (web content agy reads can steer calls to your MCP write tools) - tighten pi-side with a permission extension or the approval gate if you need them gated; `tool_search`, once bridged, lets agy activate registered-but-deferred tools by writing pi's active set, which persists on the pi branch and is also visible to pi's own model (bounded to what you registered); `/agy tools hide` still wins, but hides are session-only and exact-name (a restart drops them, and a hide must exist before the hidden tool becomes useful to agy); MCP servers configured with pi's `exposure: "codemode"` still activate the codemode builtin rather than tool_search, so they stay invisible to agy in "all" mode unless you activate tool_search manually - a known limit shared with the deferred codemode-in-all question.
- Auto-compaction no longer stalls (and no longer loses the handoff) when it fires while an agy turn is parked on a bridge tool call (issue #33). The compaction summarizer shares the turn driver with the live session, so its one summary turn queued behind a parked turn that only the post-compaction continuation could unpark - a hard stall. A `session_before_compact` handler now closes a pi-blocked parked turn before the summary runs: the turn settles as a failed recycle (the user gets a warning notice), pending parks are denied fail-closed (their results keep late-delivery tombstones so the work still reaches agy after the rotation), and escalated calls are left alone since agy holds their poll handles and the turn is not blocked on pi - those turns can delay a compaction summary by up to the poll-handoff window (a few minutes) but cannot deadlock it. The close is time-bounded so a stuck child teardown cannot stall pi's compaction. Late-delivery follow-through fixed too: a late result reaching a conversation agy has never seen (post-rotation) now ships with the compaction digest and the system prompt instead of as a context-free late prompt, and the handoff latch is only consumed by a pass that actually shipped it; a strand redelivery into a conversation other than the current binding is treated as a side trip so the fresh binding survives the settle. Two related guards: throwaway helper passes (summaries, cache warming) never resolve a pending park or re-attach to the live turn, and a post-rotation handoff pass with no continuable turn ships the digest instead of settling quietly over a stale escalation ack.

- Native ACP tool activity now survives compaction (issue #32). agy's native reads and edits were display-only cards the compaction summarizer never saw, so after pi compacted and the bridge rotated to a fresh agy conversation, neither pi's summary nor the handoff digest mentioned the files agy had already read — and the fresh conversation paid quota re-reading them. A `session_before_compact` handler now folds those paths into pi's compaction file lists, so every summary carries deterministic `<read-files>`/`<modified-files>` sections (mutating tools listed as modified, agy's internal brain artifacts and third-party MCP calls excluded) and the lists carry forward across later compactions. Capture widened to match: read cards show the file's basename, search cards show the query (replacing the output-text fallback), and mutating paths resolve absolute like edits.

## [1.17.1] - 2026-11-29

### Fixed

- The display-only `antigravity` replay wrapper is no longer declared to models or listed in codemode's catalog of callable tools. It stayed in every model's tool list (empty description, internal `key` argument) for every provider, costing prompt tokens and inviting fabricated calls. It remains active so the provider's replay calls still execute and render.

## [1.17.0] - 2026-11-29

### Added

- A consent gate for the stream-json engine (google-antigravity/antigravity-cli#1890). Existing installs resolved to stream-json see a one-time warning modal at start: on agy 1.5.17+ its turns bill at the 4× custom-agent quota rate and it is not a Google-documented integration path for third-party clients. Every path that selects stream-json (first-run picker, `/agy engine stream-json`, the settings row) shows the same modal before the choice applies; keeping stream-json records the acknowledgment so the warning never re-asks, esc decides later and re-asks next start. The acknowledgment persists only after a modal decision — a bare `/agy engine acp` or a headless stream-json apply leaves it unset so the next interactive start still asks. Headless runs apply with a one-line notice instead of a modal. ACP is the standard-rate path; existing installs resolved to stream-json will see the modal once on their next interactive start.


## [1.16.1] - 2026-11-28

### Fixed

- stream-json provider sessions no longer fail every turn with `RESOURCE_EXHAUSTED (code 429)` at 0% quota use when pi runs with its default system prompt. Two lines of that prompt make the Antigravity backend reject any request of a session whose carrier agent holds them: the opening sentence ("running inside pi, a coding agent harness") and the docs-index line ("- When asked about: extensions (docs/..."). The carrier now rewords the first and omits the second; a custom system prompt passes through unchanged. The backend rule behind the two lines is unknown (the upstream match is not exact text), so this is a point fix: an upstream reword of pi's default prompt can bring the 429 back, and the `sysprompt-scrub` staging log event then shows whether the scrub still matched (needs `AGY_DEBUG=1`; the daily log is error-only by default).

## [1.16.0] - 2026-11-26

### Changed

- ACP-first catalog: on ACP (the default engine), `bridgeTools: "all"` now declares pi's default builtins (read, ls, grep, find, edit, write, bash) directly in the bridge catalog (each active builtin individually; the prompt note additionally requires bash), and the system prompt gains an ACP note - shipped only when bash is active in pi - steering anything longer than a minute onto the bridge bash. On ACP, agy's native tool calls execute agy-side (provider Gate C), so without direct declarations pi's tools were unreachable pi-side and a silent native command longer than five minutes was killed by the stall guard with no result (observed live 2026-11-26: a 10-minute sleep ran as a native execute and died at 5m32s). Admission is limited to the seven default builtins; an active codemode builtin stays codemode-mode-only on both engines. The stream-json CATALOG is unchanged (it keeps the builtin-free fallback contract); engine-wide behavior does touch it: the reworded tool-priority note, the 110s poll window, and the turn-end handoff apply on both engines, so the staged stream-json agent file re-stages once. On stream-json native commands also run agy-side and long silent ones still die at pi's idle cap (issue #21). The poll/escalation/handoff machinery covers MCP-routed calls on both engines. `bridgedPiTools` takes a required engine parameter. Security note: bridged tools execute pi-side and are not gated by `approvals.mode` or `skipPermissions` (pre-existing for extension tools; now also true for bash/edit/write on ACP) - with `skipPermissions: false` and no pi permission extension, native agy tools prompt or deny while bridged builtins do not.
- After three still-running `bridge_poll_result` answers, the next answer arms a turn-end handoff: the model is told to stop polling and end its turn, and the settled result is delivered through the existing strand sweep as the next message (issue #29 follow-up: a 30-minute human-gated park now costs a handful of inference calls instead of one per minute). The ack and system-priority note license that exit only when a poll answer arms it; ending the turn on the model's own initiative still strands the result, and the late-delivery reason text is now neutral for both paths (`POLL_HANDOFF_AFTER`, `tests/poll-wait.test.ts`). Live-verified on ACP 2026-11-26 with a real agy (call-tool-escalated → four polls → poll-handoff → turn end → escalated-redelivery → the model continued and reported the late-delivered result verbatim); the machinery is provider-level and engine-agnostic, but the handoff itself has not been exercised live on stream-json (the stream-json smoke was blocked by upstream quota); an aborted poll never counts toward the cap, and serving the handoff logs a `poll-handoff` event so live sessions can prove it.
- `bridge_poll_result` now long-waits up to 110s for the call to settle instead of answering `STILL RUNNING` immediately (issue #29: the model burned an LLM turn per poll on multi-minute commands). Settle wakes the held request instantly, so a 40s command costs one poll instead of dozens, and a still-running call answers about once every two minutes. The poll tool description and the ack text now tell the model to poll again immediately, since each poll blocks up to 110s. `failAll` does not settle escalated entries, so an abandoned poll wakes via its request abort or the window (`tests/poll-wait.test.ts`).
- ACP sessions show session-cumulative cache telemetry in the usage status line (`· cache 91% · 14 calls`, from `PromptResponse.usage` after overflow clamping; the count is pi assistant messages, not raw model calls) and log one `turn-usage` event per turn with the turn's call count and cache ratio (visible in the daily log only with `AGY_DEBUG`, and only when the usage status line is enabled). Probed 2026-11-26 (agy 1.5.17): a per-server `timeout` field in `mcp_config.json` parses but is not honored, so the ~180s tools/call wall stays hard upstream and escalation remains necessary.

## [1.15.2] - 2026-11-25

### Fixed

- With the approval gate on, the shadow `bash` (which replaces pi's `bash` for every model, not only Antigravity) now runs commands with the session's `shellCommandPrefix` and `shellPath` settings, like pi's own bash. Before, the twin was built without them, so a configured prefix or shell wrapper silently stopped applying to every bash call once the gate was enabled. Hosts without `pi.getSettings` keep the previous behavior.
- `bridgeTools: "none"` no longer disables an active approval gate. Startup returned before staging the gate, so agy's native tools ran ungated while the provider stayed usable. The listener now starts for the gate alone and exposes no pi tools.
- A required approval gate that cannot be staged (for example, the MCP listener failed to start) now refuses provider turns with a visible error instead of letting agy's native tools run without pi-side approval.
- The shadow `bash` twin resolves a `file://` `shellPath` the way pi does.
- The gate mode is resolved once per session start: the staging block and the fail-closed refusal state now act on the same verdict, so a config or gate-extension change mid-startup can no longer leave a required gate unstaged while the refusal state says pending (every turn refused until restart).
- A throw while reading shell settings (host skew, malformed `file://` path) no longer aborts gate staging between hook staging and shadow registration; the twin degrades to default shell options, because losing the whole gate to shell fidelity would refuse every turn.
- With `bridgeTools: "none"`, the bridge no longer writes its per-pid entry into the global agy config (`~/.gemini/config/mcp_config.json`), including the staged-home recovery path: with no pi tools exposed, a global entry would only announce the listener to agy processes the user opted out of. The gate needs no registration; its hook rides the session's own add-dir.
### Changed

- With the approval gate active, `AskAntigravity` consults can no longer mutate the machine: the consult spawn now carries the staged gate dir, so its mutating tool calls park into a streaming antigravity turn's approval surface when one happens to be streaming and are denied fail-closed otherwise, because a park cannot reach a pi-side approval outside an antigravity turn. Read-only consult work is unaffected. When a wanted gate was never staged, the tool refuses up-front. Previously a consult's native tools ran with no pi-side approval even with the gate forced on.

## [1.15.1] - 2026-11-25

### Fixed

- A user message typed while a bridge tool round-trip was parked no longer vanishes (Baluard session 2026-11-25 11:54): pi's steering poll delivered it into the transcript, but the continuation pass re-attached to the parked turn without sending any new user event, so the model answered the pre-park work, the queue stayed empty, and the turn ended with the message sitting unanswered. The provider now late-delivers steered messages to the same conversation once the parked turn settles OK, combined with any stranded escalated results in a single prompt (image blocks ride along; the plain no-steer continuation still starts no run). Delivery floor is a per-session dispatch cursor, not the first-pending-toolResult anchor, so a steer from an EARLIER park of a park chain (the normal shape under the approval gate) is still found; a failed or unbindable late start holds both the watermark and the boundary fingerprint at the first undelivered message so the digest re-offers the steer instead of resetting to full history (delivery invariant: claim only what reached agy); the sync handoff contract invalidates on that failure so its checkpoint cannot claim it either; a steer leads the fresh dispatch when the parked turn is already gone (dead handle) instead of an error stop; and an oversized steer is visibly truncated on stream-json instead of silently dropped (issue #2).

## [1.15.0] - 2026-11-24

### Added

- Opt-in canonical-history handoff (`config.handoff: "sync"`, env `AGY_HANDOFF=sync`; ACP-only, digest stays the default): a rolling sha256 prefix chain over the projected transcript drives a per-turn plan, so warm sessions ship only the owed delta as an `urn:pi-bridge:history:v1` block and a session/load failure re-plans as a lossless rebuild (the settle re-arms; no blind turn, no double rebuild). The settle persists the zeroed contract plus the confirmed checkpoint, the churn gate falls back to digest after 3 consecutive `changed-prefix` rebuilds (the latch rides the record so digest turns keep it), and the framed delta hard-fails past the 3 MiB outbound frame budget (the engine silently truncates resources near 3.82 MiB, so bigger frames would checkpoint content it never read). Mode flips are safe both directions. Design: `docs/designs/history-sync-mode.md` (including implementation deviations); live proof: `scripts/smoke-handoff.mjs` scenario 4 and `scripts/probe-acp-frame.mjs` on agy 1.5.16.
- Codemode-only bridge mode (`/agy bridge codemode`, env `AGY_BRIDGE_TOOLS=codemode`): the engine's catalog shrinks to pi's `codemode` tool (the one direct tool) plus `bridge_tool_info`/`bridge_call_tool` and `bridge_poll_result`, so multi-step work runs as scripts pi-side and nested tool calls never re-enter the engine's context (spike: `scripts/probe-codemode.mjs`, one wire call carried two nested sandbox calls; session/load on a fresh engine process kept the registration; ~2.5k input tokens over a plain baseline turn; live round trip through a real pi session: `scripts/smoke-codemode.mjs` - the engine called the advertised codemode tool and its script executed pi-side read/write on a planted secret, proven end to end). Prerequisite: pi's codemode tool must be ACTIVE (`--tools codemode`, the `defaultTools` setting, or `/tools`) - without it the mode degrades to `all` behavior; the flip warns and `/agy doctor` reports it. The provider system prompt gains a codemode note redirecting the file-tool instruction into scripts, shipped only when the catalog actually has the tool (`buildFullPrompt` `codemodeOnly` gated on live tool visibility).

### Changed

- The provider tool-priority note's bridge-tool enumeration names the real pi tools (`write`, `bash`) instead of the nonexistent `execute`: fresh conversations get the corrected text, and each stream-json staged agent re-stages under a new content hash (harmless one-time cache bust per conversation).
- Native xhigh thinking tier: the catalog splits `gemini-4-{hydrogen,neon}-xhigh` slugs into base + tier, pi's `xhigh` thinking level passes through to the engine when the base lists it (clamps to the nearest tier below otherwise; pi's own clamp now resolves `max` to xhigh on bases that ship it, so provider turns get the top tier - the direct `max`→`high` clamp remains only in `toAgyEffort` for direct callers), the model toggle shows the xhigh stop only for bases that ship it, and `/agy thinking` plus the AskAntigravity `thinking` param and the config default (`defaultThinking` / `AGY_DEFAULT_THINKING`) accept `xhigh` end to end (probe: `scripts/probe-xhigh.mjs`, agy 1.5.16 accepted the qualified xhigh slug). Requires `@estebanforge/pi-ask-shared` `^0.1.7` (floor bump: the resolver vocabulary widens first; publish shared before this package).

## [1.14.0] - 2026-11-24

### Fixed

- One oversized tool result no longer erases earlier turns from the context digest (#25): tool-result bodies are capped per part (head + tail with an elision marker) before the delta budget is spent, so a single >8KB read/bash result can no longer starve the mid-session handoff.
- Assistant tool calls now render into the digest (`[tool call: name(args)]`, args capped and redacted) instead of vanishing with their text blocks; a turn carrying only tool calls ships too, where it used to be skipped entirely (#25).
- A config.json saved before the digest-default flip no longer silently keeps the digest off (#25): `migrateStaleDigestDefault` at session start flips the stale `digest: false` to the shipped ON default once, writes a `digestMigrated` marker so later deliberate `/agy digest off` survives, and respects `AGY_DIGEST`. One-time ambiguity window: an `/agy digest off` chosen between the flip commit and this release migrates to ON once (the toast explains how to keep it off).
- A bound turn whose digest build fails the stream-json byte cap no longer permanently loses that delta (#25 follow-up): the settle write holds the watermark when nothing shipped, so the window re-offers on the next turn (the re-offer re-includes the prior turn's user prompt, which already reached the conversation as that turn's prompt - a small duplicate, never a loss); partial renders (budget cut old turns) still advance and now log the skipped span (`digest` event, AGY_DEBUG-visible) for cap-deciding data.
- An ACP `session/load` failure that silently falls back to a fresh agy conversation no longer ships a blind turn (#25): bound turns carry an as-if-fresh fallback variant (system prompt gate open, full `bound: false` digest) that the driver swaps in at the load-failure point; the variant honors the same `/agy digest off` and `/agy system-prompt off` choices as the normal turn, and with both off no variant is built at all. stream-json cannot detect its stale-id drop, so the fallback is ACP-only.

### Changed

- ACP digest cap raised 8k to 24k chars after a live probe (scripts/probe-acp-context.mjs): a 120k-char embeddedContext block shipped and the model recalled needle strings at both block extremities exactly (end needle on the digest turn; start needle again on a bound follow-up with no block re-sent, proving the block persists server-side), so 24k is transport-safe and shrinks the newest-first partial-render hole. stream-json keeps its 8k inline clamp under the ~25KB prompt cap.
- AskAntigravity model param description now names the configured default (gemini-4-hydrogen) and the Gemini 4 lines. Removed the legacy flash/pro examples: callers read them as the house default, hard-coded `model: "flash"`, and skipped the hydrogen default entirely (flash resolves to the deprecated 3.x era).

## [1.13.3] - 2026-11-23

### Fixed

- **Multiple sessions in one process now share one bridge runtime instead of clobbering each other's provider and `process.pid` artifacts.** Subagent or multi-session spawns in the same JS realm previously overwrote the global provider registration and deleted `agy-mcp-<pid>`, `approval-hook-<pid>.js`, and global `mcp_config.json` entries on child shutdown while the parent was still running. A shared realm runtime (`src/runtime.ts`, `Symbol.for`-branded to survive `/reload`) now owns one `SessionStore`, routes `streamSimple` by live `options.sessionId` (failing closed when multiple sessions are active and unmatched), serves one MCP listener with per-session route tokens (`addRoute`), isolates per-factory `activeUi` and lazy `conversationId` attribution, stages gate hooks idempotently per `session_start`, and tears down per-realm artifacts (including keep-alive sockets) in a `try/finally` only when the last session leaves.

- **The approval gate no longer lets `skipPermissions` auto-allow `session/request_permission` on ACP turns.** Staged gate hooks do not stop `agy`'s own permission path, so a gate-active turn with `skipPermissions` previously bypassed the gate; when the gate is active, `approvals.mode` and the permission dialog now decide (`allow` answers allow, `deny`/headless denies, otherwise the dialog prompts). Permission log events also include the tool kind, redacted title, `toolCallId`, and field names.
- **`SessionStore.flush()` now drains queued session-binding writes on `session_shutdown`.** Headless/print runs exiting right after the final bind can no longer drop the last `sessions.json` update before the process exits.
- **`read_file` steps on stream-json now re-execute as native `read` calls.** Matches `agy` 1.5.14's rename of `view_file` (same `Path`/`StartLine`/`EndLine` shape; unknown keys still fall back to the wrapper).
- **The stream-json `mcp_config.json` and suppression-marker writes are now symlink-safe too.** The same dotfiles hazard as `config.json`: `mcp-registration.ts` wrote `~/.gemini/config/mcp_config.json` (register, disable flip, unregister, stale sweep) and `suppression.json` (delegation markers) via temp + rename over the raw path, so a symlinked file was silently replaced by a regular file on the first write. Both now go through a shared `writeJsonAtomic` helper (extracted from `config.ts`, one implementation for every bridge config writer) with the same resolution rules: the rename lands in the link target, a dangling link is written through, hard errors fail visibly. Per-file modes are unchanged (`0600` file, `0700` data dir).
- **`saveConfig` no longer replaces a symlinked config with a regular file.** The atomic write (temp + rename over the path) swapped a dotfiles-managed config symlink for a plain file on the first unrelated save. `writeConfigJson` now resolves the real target first and renames through it, so the link survives: a missing regular file falls back to the raw path (fresh install), a dangling symlink resolves through the link to its not-yet-existing target, and hard errors (EACCES, a link loop) fail the write visibly instead of falling back and replacing the link. This also backs `removeLegacyAcpBin`, whose explicit resolution it replaces.
- **`readOnly` now accepts the JSON numbers `0`/`1` the README already promised (issue #23 review).** The file-path parser handled only booleans and strings, so a hand-edited `"readOnly": 0` warned and failed closed to ON - the opposite of what the user wrote, while the warning text itself listed `1/0` as recognized spellings. The literal grammar (booleans, the numbers `0`/`1`, the `on`/`off` vocabulary) now lives in one shared helper used by the boolean parser, the readOnly path, and `saveConfig`; unrecognized values keep failing closed to ON with a warning.
- **`saveConfig` no longer collapses a hand-edited `acp.sessionRetryOnTimeout` to `false` on unrelated saves (issue #23 review).** The strict `=== true` pass-through discarded the boolish spellings `loadConfig` accepts (`"on"`, `"true"`, `"1"`, the numbers): any unrelated `/agy` toggle rewrote them to `false`. Saves now normalize through the same literal grammar; junk falls back to the default, an explicit patch still wins, `AGY_ACP_SESSION_RETRY` still never bakes into the file, and junk is rewritten (its doctor warning with it) on the first unrelated save - the same trade `sessionTimeoutMs` and `engine` already make.
- **`saveConfig` no longer invents `turnTimeoutMin: 0` on files that omit the key (issue #23 review).** The `0` in `DEFAULTS` is a load-time placeholder (the real cap resolves per TTY state), but the defaults spread persisted it, and `parseCapMinutes` reads an explicit `0` as "cap disabled" - so one unrelated save silently uncapped future headless turns on installs that never configured a cap. The key is now written only when the file or the patch carries it. Installs already carrying a `0` from an earlier save keep it: a stored `0` is indistinguishable from a deliberate "cap off", so the fix only stops new placeholder writes.

## [1.13.2] - 2026-11-22

### Fixed

- **Consecutive user messages no longer drop earlier prompts or images (issue #24).** The provider read only the LAST message, so a turn stacking `[user prompt, before_agent_start note]` shipped the note as the prompt: digest off lost the real prompt entirely, digest on demoted it into `[earlier user message]` continuity context (and could drop it on stream-json under the byte budget), and images attached to earlier messages never reached agy at all. The provider now joins the trailing run of `role: "user"` messages into one prompt with images unioned in order. The run is watermark-bounded - messages at or before the watermark belong to turns agy already saw, so failed-turn backlog never re-executes as prompt (the issue #1 guard holds) - and compaction summaries, branch summaries, and bash-run texts stop the run instead of sweeping into the prompt. The digest window ends at the run start so nothing double-delivers; a whitespace-only trailing message no longer kills the turn with "No user message"; and a joined run that would cross the stream-json silent-drop cap truncates oldest-first with a visible `[truncated]` marker and ships without the digest instead of a doomed turn.
- **Parse fallbacks surface where they happen, and `0`/`1` count as booleans (issue #23 review follow-up).** `parseBoolish` now also accepts the JSON numbers `0`/`1`; junk values keep the safe default and now warn on session start (toast in the UI, stderr headless) in addition to the `/agy doctor` row, because a hand editor never runs `/agy`. The README no longer misstates the `webTools` default and documents the env/file grammar asymmetry: `AGY_SKIP_PERMISSIONS` takes only `1`/`true` in the env, and a set env var skips the file parse entirely so it warns nothing about the value it overrides.
- **String booleans in config.json no longer silently enable a disabled option (issue #23).** The boolean keys (`readOnly`, `skipPermissions`, `askTool`, `webTools`, `digest`, `systemPrompt`, `acp.sessionRetryOnTimeout`) passed raw file values through `??`, so a hand-edited `"off"`, `"false"`, or `"0"` - the exact vocabulary the README and `/agy` display - was a truthy string and switched the option ON. The file path now parses the `/agy` vocabulary (`true`/`false`/`on`/`off`/`1`/`0`, case and whitespace tolerated); env parsing is unchanged. Present-but-unparseable values fall back to the key's default and surface a `config warnings:` row in `/agy doctor` instead of failing silently; `readOnly` fails closed (ON) on junk, mirroring `AGY_READONLY`; and `saveConfig` neither rewrites a hand-edited value on an unrelated toggle nor persists the computed warnings field. The same pass closes a crash in the class the reporter's table exposed: a non-string `defaultThinking`, `bridgeTools`, `approvals.gateMode`, `approvals.mode`, or `agent` threw on every bridge call (`.toLowerCase()`/`.trim()` on a non-string) and now falls back to the default like every other junk value.

## [1.13.1] - 2026-11-21

### Fixed

- **ACP resume turns no longer re-send `session/load` for a session the agy process already holds (issue #21).** Reloading restarts agy's update stream, and the old stream's completion signal can land after the next `session/prompt`, ending it within a second with replayed history and zero usage (agy 1.5.13; the reporter logged 2 of 47 loads landing exactly on the broken turns). The connection now remembers sessions it created or loaded and the driver skips the reload for them (logged `session-reuse`); a fresh process still loads once. This reduces exposure to the agy-side race, it does not fix the race. Consequence, deliberate: MCP catalog changes reach a held session only on its next reload (a fresh process's first load, or failed-session recovery) or an agy process restart, so the `/agy bridge` toast now points at `/reload` instead of promising the next `session/load`.
- **A failed prompt or model-selection step on a reused session reloads it once and retries (issue #21).** agy can drop a long-lived session; the removed per-turn reload used to restore it implicitly. The driver logs `session-reload-retry`, drops the session from the held set, reloads, re-applies model/thought-level/mode (a load does not preserve them), re-arms the idle window, and re-runs the step. Only quiet turns retry: a turn that already streamed text, thinking, tool calls, or parked bridge calls settles ERROR instead, because a re-prompt would run a second generation and double native side effects. Closing turns (abort, timer, connection exit) never retry, and a second failure settles the turn as before.
- **The ACP tool-priority note no longer suggests native background runs or timers (issue #21).** agy's `run_command` backgrounding (`WaitMsBeforeAsync`) and `schedule` timers rely on agy waking itself after the reply ends, and pi never waits for that: a pi-subagents child is already gone when the wake arrives, and a self-wake turn's bridge calls fail with "no active antigravity turn". The note bans both patterns and, instead of advising full-command foreground waits (past pi's idle cap - 5 minutes by default - the turn and connection die), caps native commands at two minutes and routes longer work through the Pi Bridge bash tool.

## [1.13.0] - 2026-11-19

### Fixed

- **Multi-step agy turns no longer trip a phantom pi-side compaction (issue #20).** pi-ai's `isContextOverflow` judges overflow by `usage.input + usage.cacheRead` alone (Case 2, `stopReason "stop"`), while the ACP driver keeps those two as cumulative billing sums over every inference of the prompt (issue #12's finding: only `total_tokens` was corrected). A long tool-loop turn therefore satisfied the overflow check on a healthy conversation and pi silently compacted. The provider now clamps the emitted usage (`clampOverflowUsage`): when the corrected occupancy (`totalTokens`) fits the context window but the billing sums do not, `input`/`cacheRead` are proportionally rescaled into the single-turn budget with the cache-hit ratio preserved; genuine overflows, normal turns, and the driver's raw billing fields are untouched. pi's usage ledger slightly understates input/cacheRead on clamped turns (on stream-json with no `total_tokens` the clamp shrinks cacheRead in the ledger so the window arithmetic stays consistent); cost stays exact at zero (subscription quota).
- **pi's ephemeral helper calls no longer touch the session store (issue #20).** Compaction/summarization calls arrive with `cacheRetention: "none"` and a synthetic `uuidv7` sessionId, and replay-style callers can arrive with `disableContinuation` plus the LIVE session id - both previously ran the full binding path: reading the live record, overwriting its watermark, binding the synthetic id, claiming dead/stranded tool results, and arming the background watcher. Both shapes now classify as ephemeral: a fresh agy conversation, zero store reads/writes/deletes, no late-result or stranded claiming, no background arming. Each ephemeral call starts its own never-reclaimed agy conversation; the cache warmer never starts for agy models today (no `promptCache`), so the `disableContinuation` half is defensive for future replay callers.
- **`session_compact` now rotates the agy conversation binding (issue #20).** A pi compaction previously left the stale binding, so the next turn resumed an old conversation that had never seen the summary. `rotateSessionOnCompaction` deletes the binding on `session_compact` (also cleared on `session_shutdown` and `/agy clear`) and arms a one-shot `pendingCompactionHandoff` latch that survives failed retries (even with the digest disabled) and is consumed by the next successful bind. A turn whose transcript ends in a toolResult or assistant message with no user prompt then seeds a fresh conversation with the compaction summary (`buildContextDigest` with `bound: false, includeLast: true` plus `COMPACTION_RESUME_PROMPT`) instead of failing with the unretryable "No user message to send to agy." error; non-compaction unbound tails keep the old hard error. Known limits, deliberate: the latch is memory-only (after a restart with the digest off, a user-prompt-tailed session starts fresh without the summary - the tail rescue still applies); rotation is unconditional on the active model, so a compaction fired on another provider also rotates the agy binding and the conversation rebuilds from the digest on return; and a `session_compact` landing while a bridge call is parked keeps the rotation - passes that would bind a PRE-ROTATION conversation (parked continuations and strand redeliveries into the old conversation id) decline to rebind and leave the handoff for the next pass.

## [1.12.1] - 2026-11-19

### Fixed

- **The agy installer no longer reports a working install as a failure (issue #19).** The Linux/macOS pipeline ran `curl | bash` under `set -o pipefail`: when Google's `install.sh` found agy already present it exited without draining the pipe, curl died with write error 23, and the bridge surfaced the raw notice plus curl noise as "installation failed" followed by a contradictory "agy is not installed" line. The download now lands in a temp file first (a consumer early-exit can no longer fake a download failure; real curl errors stay loud), the version-floor branch points at `agy update` instead of offering an installer that cannot upgrade an existing install, and the post-install verification failure now names the actual remedy (set `AGY_BIN` or fix PATH for pi) instead of advising a terminal that already works. Installer output in the failure toast is tail-truncated; the full text stays in the daily log.

## [1.12.0] - 2026-11-19

### Fixed

- **Every bridge-owned path now follows pi's agent dir (`PI_CODING_AGENT_DIR` / `getAgentDir()`) instead of hardcoded `~/.pi` (issue #17).** Isolated or rebranded pi homes (Gentle Shell-style wrappers) previously got their config, session bindings, model cache, ACP homes, per-pid agy-mcp dirs, patch backups, support logs, and suppression marker written under `~/.pi` anyway, and skill discovery plus permission-extension detection read the wrong home. All state now derives from one `bridgeDir()`/`extensionsDataDir()` helper pair anchored at `getAgentDir()`, skill discovery mirrors pi's own loader (`<agentDir>/skills` user, `<project>/<CONFIG_DIR_NAME>/skills` project), and detection markers follow each writer's verified layout: gotgenes and monroewilliams resolve globals via `getAgentDir()` (the old literal `~/.agent/pi-permissions.jsonc` marker matched no path any published monroewilliams release ever wrote, so installs it silently missed now detect), while rhedbull and the project policy file stay on the literal `.pi` paths their packages hardcode. Default installs resolve byte-identical to before; env-override users start fresh — existing `sessions.json` conversation bindings and the model cache under the old path are not migrated. `CONFIG_PATH`/`STORE_PATH`/`MODELS_CACHE_PATH`/`BRIDGE_BASE`/`PATCH_BACKUP_DIR` consts became functions (`configPath()` et al.) so the resolution is per-call, and the `{ home }`/`{ cwd }` test seams gained an `agentDir` override.
- **The approval gate now covers the ACP engine and agy 1.5.11's tool family (issue #18).** Two live-captured gaps closed on the mapping side: `write_file {Path, Content}` was never gated (the system-prompt carrier explicitly requests this tool, so new-file writes sailed past the gate even on stream-json), and `edit_file {Path, Target, Replacement}` mapped to an empty path that permission extensions cannot judge. `write_file` joined `GATED_AGY_TOOLS` (one source feeding the hook matcher, the deny set, and the mapping), the mapping accepts the new arg names with the older spellings as fallbacks, and a gated write/edit whose target path resolves empty (or a multi-replace with no resolvable chunk) now denies before parking instead of forwarding decision garbage; a cross-check test pins every gated name to a working mapping.
  On the engine side, the ACP server was silently excluded: the gate was staged for every session but only the stream-json driver delivered it, so with the gate on, ACP turns (the default engine) ran native tools ungated while `approvals.mode` promised enforcement. A live probe on agy 1.5.12 (`scripts/probe-acp-hooks.mjs`, workspace positive control fired) showed the server honors PreToolUse hooks from the staged home's `config/hooks.json`, so the connection now merges the session's gate group into the staged home at spawn (`mergeGateGroupIntoAcpHome`, foreign groups preserved, no-op when the gate is off). Gate state stays load-latched: mid-session gate changes take effect on the next pi session, same as stream-json staging. Delivery is probe-verified on agy 1.5.12 only; the session wiring warns in the log and /agy doctor lists the gate as delivery-unverified when an older agy serves a gated ACP session, and the full park round trip on a live ACP server remains tracked in docs/TODO.md section 3b.
- **ACP turns that end without model output now explain themselves (issue #18).** agy 1.5.11 ended a turn with the non-ACP stopReason `stop` after a native `run_command` failed, the driver mapped the unknown reason to a clean OK, and the pi caller received an empty final report with no trace of the failure. Unknown stop reasons are now logged (`acp-unknown-stop-reason`), and an OK turn with no model text whose native tool failed settles with a synthetic report naming the tool and its error instead of silence. Model output still wins: a failed tool followed by a normal answer never gets the note.

## [1.11.0] - 2026-11-18

### Added

- **Model-switch handoff toast.** Selecting an Antigravity bridge model with no bound agy conversation (the mid-session switch from another provider) now toasts "handoff context will ship to the new agy conversation", so the fresh-conversation handoff is visible instead of silent. Suppressed on session restore, for bound conversations (they continue as-is), when the digest is off (nothing would ship), and on an empty session (nothing to hand off). UI only; binding is checked with the provider's own `sessionKey` derivation and a failure to compute it stays silent rather than lying.

### Fixed

- **Context now hands off to a fresh Antigravity conversation opened mid-session.** Switching pi models onto an Antigravity bridge model (or an engine switch, or issue #1 conversation recreation) opened a fresh agy conversation that received only the latest user prompt - Gemini answered "ok, ready for the task" as if starting from scratch, because the G1 context digest was gated on a config flag that defaulted to off. The digest is now on by default and self-gating: it ships only when the delta window is non-empty and every piece ships exactly once, so pure antigravity sessions keep byte-stable prompts and an intact server-side prompt cache. The builder learns two modes: bound (default, own-provider turns skipped as before) and fresh (own turns and their tool results included, for a conversation whose server-side history is empty). Compaction-aware watermark reset: a compaction shrinks the transcript below the stored `lastMessageCount`, which used to empty the delta window and silently drop every post-compaction turn; the window now restarts after the compaction with the summary shipped once, keyed by summary CONTENT (`digestSummaryId` on the session record - pi puts every post-compaction summary at the transcript front, so index identity would swallow the second compaction). A boundary fingerprint (`digestBoundary`, role+timestamp of the watermark message) resets the delta to the full digest when the transcript mutated under the stored count (/tree, /fork, per-call context-hook rewrites) instead of shipping a silently wrong window; that reset - and a delivered compaction - may re-ship recent user messages agy already holds, bounded by the digest cap, in exchange for never dropping context. Records written before this release keep their stored watermark (no duplicate dump on upgrade) and gain the new fields on their first turn. On stream-json the digest is budgeted under the ~25KB single-prompt silent-drop cap (issue #2) in BYTES, both for the user's prompt and the digest itself, including multibyte content; an oversized compaction summary is clamped (head kept, `[truncated]` marker), and an exhausted budget ships nothing rather than a turn agy would silently drop. `digest: false` / `AGY_DIGEST=0` / `/agy digest off` keeps the old opt-out behavior.

## [1.10.9] - 2026-11-17

### Fixed

- **Quota exhaustion settles as a retryable provider error instead of assistant text (issue #16).** When an Antigravity account's quota is spent, agy streams the quota notice ("⚠ Individual quota reached ... Resets in 153h38m14s") as plain agent text and ends the turn with `end_turn`, so the turn settled as a successful reply (`stopReason: "stop"`) and provider failover (pi-router, or any consumer keyed on pi's error classification) never fired. A text-only turn whose settled response matches the notice shape (anchored at the start, ≤400 chars, optional reset interval parsed out) now finalizes with `stopReason: "error"` and a retryable-classified message (`agy rate limit (ResourceExhausted): Antigravity quota exhausted; resets in ...`). The wording is load-bearing: pi-ai's `isRetryableAssistantError` gates failover and classifies "quota exceeded"/"billing" wording as fail-fast (no router handoff), so the message carries the retryable markers and never echoes the raw notice, keeping upstream copy drift from poisoning the classification. Turns that ran tools or produced thinking keep the normal reply, and the session binding is untouched (the conversation is healthy). Without a router, pi's built-in retry re-runs the same exhausted account within its retry budget - bounded, but expect repeat attempts until the reset lapses. Detection is content-based pending a structured upstream signal (none documented in ACP-PROTOCOL-REFERENCE.md; a live probe on an exhausted account would settle it).

## [1.10.8] - 2026-11-16

### Added

- **Actionable hint on ACP `session/new` and `session/load` timeouts.** When `session/new` or `session/load` times out after `initialize` succeeded, the error message now notes that `agy acp` is running and points to network/proxy reachability to Google APIs or `agy` sign-in, and the connection logs a `session-op-timeout` warning record.
- **Configurable ACP session operation timeout (`acp.sessionTimeoutMs` / `AGY_ACP_SESSION_TIMEOUT_MS`).** Defaults to the existing `20000`ms (`20`s) and applies to `session/new`, `session/load`, `session/set_config_option`, and `session/close`. Accepts `1000`-`300000`ms via `config.json`, environment variable, or the `/agy` settings picker.
- **Optional `session/new` retry on timeout (`acp.sessionRetryOnTimeout` / `AGY_ACP_SESSION_RETRY`).** Disabled by default (`false`). When enabled, `AcpDriver` retries `session/new` once on a silent timeout while `agy acp` is still alive and logs `session-new-retry` (warns in the setting description that it doubles wait time on dead networks and may not clear a wedged internal socket).

## [1.10.7] - 2026-11-15

### Fixed

- **Extension Pi tools are no longer silently evicted by `agy acp`'s per-model tool-declaration byte budget.** `agy acp` enforces a per-model declaration cap and keeps only the smallest tools, silently dropping larger extension tools such as `git_commit` and `AskClaude`, and strips any argument not declared under `properties` even when `additionalProperties: true` is set. `tools/list` now exposes only active Pi default tools (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`) directly alongside two compact proxy tools: `bridge_tool_info` (lists extension tool names with a 4,000-char description cap and wildcard `["*"]` fallback, returning full descriptions and schemas on demand) and `bridge_call_tool` (accepts `name` plus a stringified JSON object or plain object in `arguments_json` and validates against the active authorized Pi catalog before dispatching). Direct calls by tool name stay authorized so cached schemas from earlier sessions still work while disabled or hidden tools stay blocked.

## [1.10.6] - 2026-11-13

### Fixed

- **stream-json sessions get the same cross-session MCP isolation ACP already had.** Every pi session wrote a `pi-bridge-<pid>` entry into the global `~/.gemini/config/mcp_config.json`, and agy hot-reloads the watched config, so ANY agy on the machine could discover and call ANY session's bridge: `tools/list` ignores turn state, so a foreign call hit an idle provider (fail-closed "no active antigravity turn") or parked inside another session's live turn (issue #14; thanks @leofranjav for the report and the `--gemini_dir` spike that proved the flag). The stream-json driver now stages a per-session MCP home - the global servers minus every foreign bridge, plus this session's own entry written ENABLED straight into the staged copy, because the delegation-suppression marker protects foreign readers of the global file and must never disable our own home - and spawns agy with the undocumented top-level `--gemini_dir <home>` flag. A quota-free capability probe (one `--gemini_dir <tmp> --version` spawn, memoized per binary) gates the path: flag refusal, probe timeout, or spawn failure falls back to the legacy global registration plus suppression with a one-time warning (the toast names which), a version above the live-verified floor (1.5.8) still isolates but logs an unverified-version notice (a parse probe cannot detect a flag that is accepted but ignored), and an `AGY_AGENTS_ROOT` sandbox override skips even the probe and keeps the legacy path (carriers stage outside the home's live agents view). If staging itself fails, the global registration is restored so the bridge stays reachable, and a bridge enabled after the home was staged writes its own entry straight into the staged copy. The home is removed only after the child's process GROUP is confirmed dead - leader death is not group death, and late agy subprocess writes would recreate a removed home; the session-start sweep accepts both engine prefixes, and a recycle restages so the next process picks up a fresh global-config snapshot. ACP behavior is unchanged. The stream-json driver now also honors `AGY_BIN` for its spawn (previously it always ran PATH `agy`; the probe, doctor, and ask-tool already resolved the override, so with it set the probe tested a different binary than the one that ran). Applies from the next pi process start. Live-verified 2026-11-13 on agy 1.5.8: a real agy turn under a staged home discovered the staged own entry, authenticated with the bridge token, and completed a full MCP `tools/call` round-trip while the global config stayed byte-identical.
- **stream-json carrier sessions have their write/edit/command tools back.** The staged system-prompt agent (`pi-bridge-sys-*`, the G10 carrier that keeps pi's system prompt off the ~25KB prompt-line cap) omitted the `tools:` frontmatter key on the assumption that omission keeps agy's full default toolset. agy reads an omitted `tools:` as a small read-only default set instead (official migrate-agent-settings guidance: always declare it), so carrier sessions could not `write_file`, `edit_file`, or `run_command` and reported only inspection tools (issue #13). The carrier now declares the productive toolset (`read_file`, `edit_file`, `write_file`, `run_command`, `manage_task`, `search_web`) in block style, the same shape the web delegates already prove agy parses; agy appends the resource/MCP tools itself, so bridge G9 round-trips are unaffected. Three tools that rode the broken read-only default (`generate_image`, `send_message`, `schedule`) are now undeclared: the first is marginal for a provider session (images ride the bridge), the latter two are subagent machinery the carrier masks anyway. Only the carrier changes - the web delegates keep their search-only `tools:` sandbox and the ask-tool reviewer keeps stripping everything, both intentional. Applies from the next pi process start: staged carriers are per-process dirs and old ones are pruned by the pid sweep; a conversation resumed across that restart gets the new agent name and the driver recycles on the drift.

## [1.10.5] - 2026-11-13

### Changed

- **The AskAntigravity default model is now `gemini-4-hydrogen` (was `flash`).** The default resolves as a catalog tiered base: the tier suffix comes from `AGY_DEFAULT_THINKING` or the call's thinking param (`gemini-4-hydrogen-medium` at the default medium), so the default no longer tracks the newest Flash generation. To make that resolution possible the shared resolver (`@estebanforge/pi-ask-shared`, also consumed by pi-ask-antigravity) now resolves a single-base catalog tiered slug BEFORE the bare-"gemini" Flash fallthrough — before, any unrecognized `gemini-<line>` base silently resolved as Flash; version pins across mixed bases (`gemini-3.6`) keep the Flash family semantics. Sequencing: publish shared first, then bump this package's shared floor to the version carrying that change and run npm install, then publish this package (a floor must point at a version npm has). The offline fallback catalog lists `gemini-4-hydrogen` first so the default stays resolvable when `agy models` fails, and the `/agy model` picker offers the exact slug alongside the aliases.

## [1.10.4] - 2026-11-10

### Fixed

- **ACP turns no longer report a multiplied context length that fired compaction at a fraction of the real occupancy.** agy's PromptResponse.usage sums input + cacheRead + output over EVERY inference of the prompt (billing totals), and pi reads `Usage.totalTokens` as the live context length, so each tool round-trip re-counted the whole cached prefix: an 18-step turn gauged 107% of the window at ~7% real, and pi's auto-compaction destroyed the session history for no reason (issue #12). The driver keeps the billing fields but replaces the total with the occupancy-shaped value pi expects: the observed `usage_update` occupancy when the server sends it (absent on native agy 1.5.4, probe-calibrated 2026-11-10), otherwise the derived Σinput + Σoutput + ceil(ΣcacheRead / (toolBatches + 1)) where toolBatches counts tool_call batches (a batch opens on the first tool_call after model output and closes on the next output frame, so parallel calls and out-of-order completions cannot inflate the divisor) - exact at one inference (the raw aggregate), and every miscount residual shrinks the divisor, which over-reads, the safe direction; calibrated within +11%..+57% of the real occupancy on live probe turns where the raw aggregate ran +99% (the reported 18-step sessions gauged 107-135% and would land in the low teens). `scripts/probe-acp-usage.mjs` recalibrates the formula against live frames.

## [1.10.3] - 2026-11-10

### Added

- **The Antigravity provider dialog and the /agy artifacts and tasks browsers report blocked-on-user-input while open.** Pi 1.5.1 lets overlay dialogs declare a blocked program status (OSC 7501); all three now pass it, so terminal automation watching the session sees pi waiting on input instead of idle. Pi dependency floor moved to ^1.5.1.

## [1.10.2] - 2026-11-09

### Added

- **agy-native background tasks now wake the model when they go quiet.** agy backgrounds shell work itself (`run_command` with `WaitMsBeforeAsync`), announces it, and ends its turn; its RPC never reports the task and a live probe (2026-11-09) confirmed it emits no post-turn `session/update` on completion either, so the model's announced follow-up plan never ran and the session sat idle until the user typed. Turns whose activities carry the `WaitMsBeforeAsync` shape now arm a filesystem watcher over the conversation's `.system_generated/tasks/` logs (turn-window filtered, so the cumulative dir cannot re-report older work). When every watched log goes quiet - no `lsof` holder and no bytes/mtime change across a 30s window - a custom `agy-background-task` message wakes the session (starts a turn when idle, queues as follow-up when busy). Honesty rules: the wake says "no writer observed", never "finished" (a reader holds fds too, and a log unlinked while held reads idle); tails ride the shared `UNTRUSTED_BANNER` and are secret-redacted; a watch that never saw a task log stops silently instead of noise-waking; a 30-minute cap wakes with gave-up wording instead of hanging. Armed/settled `pi.appendEntry` records survive module reloads (/new, /resume, /fork, /reload): `session_start` re-arms records without a settled twin, and the settled twin prevents any double wake. Requires `@estebanforge/pi-ask-shared` 0.1.4 (`UNTRUSTED_BANNER` export); publish shared first.

## [1.10.1] - 2026-11-09

### Fixed

- **Windows: the bridge now finds the installed `agy` CLI.** `isAgyInstalled` probed bare names with a plain `stat`, which never applies `PATHEXT`, so `agy.exe` was invisible on Windows and every start reported the CLI as missing (also looping the self-service installer, whose verify uses the same probe). Bare names on `PATH` now probe `agy.exe` only, the one Windows artifact Google ships: spawns run with `shell: false` and Node throws `EINVAL` on `.bat`/`.cmd` shims (CVE-2024-27980), so a `.cmd` wrapper does not count as installed, and neither does an extensionless file. A bare `AGY_BIN=agy.exe` finds the real file instead of probing `agy.exe.EXE`, and an `AGY_BIN` set with backslashes (`C:\...\agy.exe`) is treated as a file path instead of being mangled into a `PATH` segment (issue #11).
- **Windows and fresh CLI installs: ACP turns no longer abort on the CLI's empty `mcp_config.json`.** The agy CLI's initial state is a 0-byte `%USERPROFILE%\.gemini\config\mcp_config.json`; staging the isolated ACP home tolerated only a missing file and turned the empty file into `Cannot isolate inherited MCP config: Unexpected end of JSON input`, killing every turn. Empty and whitespace-only files now stage as `{ "mcpServers": {} }`; a leading UTF-8 BOM (a common Windows-editor artifact) is stripped instead of breaking the parse; a file with contents that are not a JSON object still fails closed (issue #11). The same tolerant read now covers stream-json bridge registration, which previously refused to touch an empty or BOM-prefixed file and silently skipped registering the bridge.

### Changed

- **The legacy ACP binary override cleanup is now automatic, and the warning speaks plainly.** Startup strips the retired `acp.bin` key from `~/.pi/agent/antigravity-bridge/config.json` in place, keeping the rest of the file untouched (a symlinked config is written through, not replaced), so the usual case never shows a warning. Only a set `AGY_ACP_BIN` environment variable still warns (the bridge cannot edit shell config), with exact removal instructions. A failed config rewrite warns with the file path and the manual fix instead of failing silently.

## [1.10.0] - 2026-11-08

### Changed

- **Both engines now use only the agy CLI.** ACP turns spawn `agy acp` (agy 1.5.3+) and share the CLI's cached Google credentials. The standalone ACP server download, separate OAuth flow, `AGY_ACP_BIN`, `acp.bin`, and `/agy acp-bin` are removed. Startup deletes only retired builds with managed-install evidence under `~/.local/opt/agy-acp`; unmarked binaries and unrelated files stay untouched. Missing or outdated CLI installations trigger a confirmed official-installer flow on Linux, macOS, and Windows, followed by instructions to authenticate with `agy` and restart pi. Native ACP model/thinking options, exact usage, and notification-based cancellation are supported (issue #10).

### Fixed

- **CLI setup cannot stall startup or report a failed download as success.** Unix installation uses `pipefail`, verifies agy afterward, and kills the whole installer process group on timeout. Prompts are deduplicated once per process, concurrent failures are contained, bad `AGY_BIN` overrides get correction instructions, and `/agy engine acp` checks the selected engine's CLI floor immediately.

- **Native ACP sessions cannot inherit another pi session's MCP bridge.** Each connection stages a private MCP home that filters all global bridge registrations while sharing CLI credentials, settings, and conversation state. Native tool-name parsing is restricted to known bridge prefixes, and fixed-family model slugs work without a thought-level option.

- **Retired-install cleanup handles interrupted downloads and concurrent starters.** Registry-named builds, partial unpacks, absolute or relative managed `current` links, and temporary archives are covered without touching unmarked files. Legacy binary overrides now produce a warning. Retired standalone credentials remain untouched and are identified by `/agy doctor` for manual removal. Both engines now write queued-message settings only to their shared CLI settings file.

- **Native ACP shutdown and cancellation no longer depend on teardown.** Staged homes live outside MCP cleanup and survive until agy exits, crash leftovers are swept by pid, and aborting a parked permission returns a cancelled outcome without killing the connection. Broken config symlinks are skipped, empty legacy binary defaults do not warn, and first-run setup checks the engine the user selected.

## [1.9.3] - 2026-11-06

### Fixed

- **A silently dying ACP server now reports its exit code and signal.** The exit handler received the child's code and signal but dropped them (hardcoded null), so a `.par` that died before answering initialize surfaced only as "process gone" with no cause (issue #9). The code and signal now reach the abort reason and the user-facing mid-turn failure, and the `connection-exited` log line records them alongside the stderr tail.

- **The registry's declared `distribution.binary.args` are now honored.** The installer read only `archive` and `cmd`, so a Linux-only arg like `--uid=` was silently dropped and the server never received it (issue #9). Args are validated as a flat string array, persisted to a sidecar `args.json` next to `zip.sha256` (so the already-installed early-return path recovers them), and resolved by path identity against the managed `<root>/current` binary: setup persists that path into `acp.bin`, so a source-label check would wrongly treat it as a user override on the next turn. Env and config overrides (a user shim such as `agy acp`) own their argv and get no registry args. Both `/agy auth` flows and the per-connection driver receive them.

- **A ToS-disabled Google account is detected at sign-in instead of on the first real prompt.** The credential probe used only `session/new`, which a disabled account passes, so it wrote a sticky verified marker and `/agy doctor` kept reporting healthy (issue #9). The probe now sends one bounded `session/prompt` and scans the streamed reply for the disablement notice (Google returns it as normal content, not a -32000 auth error). A disabled account fails auth immediately with appeal guidance and writes no marker; the probe is time-capped so a hollow or hung server fails rather than hanging `/agy auth`, and the reply head is logged so a change in Google's wording is diagnosable. The probe is scoped to the token-absent branch to avoid a model call on every normal browser sign-in.

## [1.9.2] - 2026-11-02

### Fixed
- The AskAntigravity tool's expand hint now comes from the render context pi injects (`context.keyHint`) instead of the package import. pi 1.5 blinds an imported `keyHint` to the host keybindings (app.* ids format as ""), so the hint rendered as "to expand" with no key. Peer floor moves to `^1.5.0` accordingly.

## [1.9.1] - 2026-10-29

### Fixed

- **A retry-dropped attempt no longer stalls the session with "No user message to send to agy."** When pi retries after a failed turn, pi core drops the failed attempt from the projected context (`_omitRecoveryAttempt`), leaving a `toolResult` or assistant tail with no user prompt, no pending park, and nothing late. The fresh-pass guard used to hard-error there, and pi does not retry that error, so an unattended session stalled for ~6 hours on it (issue #8). With a bound conversation, the provider now re-opens it with a synthetic resume prompt (telling agy the previous attempt was discarded and not to repeat completed actions) instead of erroring. The digest is skipped on resume turns, the guard stays for unbound conversations and empty transcripts, and the `no-user-message` turn error now logs at error level (it was debug, so the failure left no trace in the error-only daily log).

- **A first-ever turn that parks now binds its conversation immediately.** The binding used to be written only on a completed OK pass, so a first turn that parked a bridge call and then died (failed continuation, process restart) left no record, and the retry-dropped tail above still hit the hard error. A park is positive evidence that agy received the prompt, so the provider persists the snapshot's conversation id at park time (first binding only, staged agent moving with it). A later ERROR keeps the park-time binding, except the issue #2 signatures that prove the conversation dead (silent drop / deadline kill with no model output seen), which still clear it by design.

### Changed

- **The stream-json overall cap now pauses on parks, matching the ACP engine.** `turnTimeoutMin` used to be armed once and cleared only at settle on stream-json, so parked pi-tool time and human-gated escalations consumed the turn cap (with a 15m cap, a 16m escalation died mid-turn). The cap now carries a wall-clock deadline plus a remaining-budget capture, pauses at the first park, and resumes with the remainder on unpark; a 0 cap stays disabled across park cycles. Turn durations on stream-json can now exceed `turnTimeoutMin` by the parked span. This makes the documented "escalated calls get their own 30-minute budget" claim true on both engines.

### Known limits

- **A tool result whose tombstone died with the process is lost, not delivered.** Tombstones are in-memory. After a process restart, a retry-dropped tail whose tool result never reached agy resumes the conversation without that output; agy may repeat the call or proceed without it.

## [1.9.0] - 2026-10-27

### Fixed

- **`/agy-stop` no longer discards an answer that already finished computing.** Between the agy process closing and the run settling (conversation discovery + classification, up to ~500ms), a stop settled the run failed and silently dropped the computed answer. The stop handler now consults a finishing guard (the new opt-in `guard` option on pi-ask-shared's `createStopHandler`) and refuses with "already finished; its result is being delivered" while that window is open; the wake then delivers normally.

- **`details.stderr` is redacted at the boundary.** Tool-result details are persisted in session files, and raw stderr can carry auth material; the stored field now passes through the bridge's redactor. The blocking answer text stays raw, like every other ask tool. This rides the same change as the background feature, which introduced the background-run stderr wake path that made the asymmetry visible.

- **The suppression refcount survives `/reload`.** It lived in module state, so a runtime replacement reset it to zero and the old runtime's late release (its kill path is async) could re-enable the bridge's global entries while the new runtime's delegation was still live. It now lives in a `Symbol.for`-keyed `globalThis` slot, shared by every runtime instance in the process.

### Changed

- **Refusal results render with the error glyph.** Refusal paths returned `exitCode: 0`, so pi showed "✓ AskAntigravity" for calls that never ran. They now carry `details.refused`, and `renderResult` flips to ✗. Details only; refusal text is unchanged.

### Added

- **`AskAntigravity` supports background runs, 1:1 with the standalone pi-ask-antigravity extension.** The old `background: true` refusal is gone: the call returns a `bg_` runId at once and the full answer arrives as an UNTRUSTED-tagged wake message (customType `ask-antigravity-result`, secret-redacted through the bridge's redactor) when the detached `agy -p` tree settles, carrying the conversationId resume handle. New `/agy-stop [runId]` command kills a run by id prefix, or the only running one with no argument. Shared `pi-ask-shared` machinery gives the same semantics as every other ask tool: concurrency cap 4 with a visible refusal, settle-once so a stop and a natural close can never double-wake, TTL sweep, and `session_shutdown` killing in-flight runs silently (pi's `/new`, `/resume`, `/fork`, `/reload` wipe module state and take the runs with them). Background is refused in print/json mode, where the process exits before the wake could arrive. Two behavior fixes ride along: the MCP-suppression window now spans background runs too (execute() returns while agy is still alive, so the release moved into the run lifecycle and fires exactly once per run), and the per-conversation lock (one run per conversationId, since two runs resuming the same conversation interleave turns inside agy's SQLite state) now also covers blocking calls. The delegation path itself is unchanged and engine-independent: always a fresh one-shot `agy -p`, never the ACP or stream-json turn engine. Review hardening riding in the same change: the detached run now settles on stream close instead of process exit (an exit-time settle could truncate the answer and disarmed the SIGKILL escalation while group members were still dying), stdout/stderr buffers carry valves (1M/64k) so a runaway child cannot grow memory over a days-long timeout, the timeout wake's partial-output slice is redacted before cutting (a sliced secret can fall under the redactor's length thresholds), and the suppression release is exactly-once at the call site, not just inside the callee's refcount guard.

## [1.8.8] - 2026-10-27

### Fixed

- **Short-circuit observational-memory background turns instead of letting Gemini hunt the missing observer tool.** pi-observational-memory's turn-end observer falls back to the session model, and its prompt demands a private `record_observations` tool the bridge never sends; on antigravity models that spawned autonomous `find`/`grep`/`sed` shell sweeps (~500 ms per cycle) hunting the tool before reporting "observer found nothing new in this chunk". `streamSimple` now detects the observer context structurally (its `record_observations`/`record_reflections`/`drop_observations` tool names) and finalizes with a clean empty stop, which engages the observer's empty-backoff instead of erroring every turn; a one-time per-process `observational-memory-unsupported` warning explains the gap.

- **Strip Antigravity's echoed `<SYSTEM_MESSAGE>` notifications and default Queued Messages to send-immediately.** The backend injects async background-task notifications wrapped in `<SYSTEM_MESSAGE>` blocks, and Gemini (notably 3.8 Flash) echoes them verbatim as assistant text; a stateful streaming sanitizer (`src/stream-sanitizer.ts`) now suppresses the exact preamble+block pattern in both engines' text paths, failing open at EOF so legitimate text is never lost. Separately, the engines' default "Queued Messages" behavior buffered user input until turn end while pi sends interactive input mid-turn; the bridge now writes `"queuedMessages": "send-immediately"` to each engine's settings.json when unset (atomic, existing config respected, corrupt files never touched).

- **Deliver image pixels across all the paths that used to lose them.** Verified live 2026-10-22 (couch session): gemini-3.8-flash read a screenshot, the parked bridge call escalated, the model never polled `bridge_poll_result`, and the stranded redelivery carried text only — the image never reached it and the model fell back to hunting OCR libraries. Late/stranded redeliveries now carry image blocks via `driver.run` (ACP native prompt blocks; stream-json stages them), user-attached images on the stream-json engine stage to temp files with a prompt note pointing at the bridge read tool (the CLI turn input is text-only; `src/prompt-images.ts`), and both engines now advertise `text+image` input. The tool-priority note states outright that `read` returns visible images (models refused screenshots from priors) and mandates polling `bridge_poll_result` before other work after a STILL RUNNING ack. Staging failures degrade to an explicit "image(s) could not be delivered" note instead of dropping silently.

## [1.8.7] - 2026-10-21

### Changed

- **Consecutive `bridge_poll_result` polls collapse into one counted transcript line.** Each poll used to append its own display-only entry (observed live: 60 `Poll git_commit` entries from a single wait, flushed in bursts when the parked round-trip resolved). Poll events now fold into a single ♊︎-marked `agy-poll-run` entry per consecutive run (`♊︎ bridge_poll_result Poll git_commit (x30)`; expanded view shows the poll span) with a live dim status counter while a run is open. Runs close on a target switch, the next non-poll display event, turn end, and agent end. Bridge footer statuses (`agy-native`, `agy-usage`, the poll counter) now render muted, matching pi-hostname's dim treatment.

## [1.8.6] - 2026-10-20

### Changed

- **Declare native subagent masking explicitly in the staged system-prompt carrier (`subagent: false`, `agents: []`; issue #7).** Agent-file presence already suppresses the native subagent tools, but that was an accident of staging; the frontmatter now states it so provider sessions do not depend on an undocumented engine behavior (probe attribution of presence vs keys is untested). Sessions without the carrier (`systemPrompt: false` or a custom agent) keep native tools; the tool-priority note steers the model to bridge delegation where a delegation tool is listed.

## [1.8.5] - 2026-10-20

### Fixed

- **Skip `call_mcp_tool` replay and guard synthetic `antigravity` toolUse against inactive whitelist in subagents (issue #6).** In subagent sessions with strict tool whitelists, unconditional wrap replay caused 39 consecutive `Tool antigravity not found` errors. In parent sessions, Antigravity's internal `call_mcp_tool` steps generated duplicate dummy tool calls returning `(agy recorded no output)`. The bridge now drops `call_mcp_tool` from wrap replay and checks `feats.nativeActive("antigravity")` before emitting synthetic toolUse.

### Changed

- **Subagent delegation routes through pi and holds a longer synchronous window (issue #6).** Antigravity orchestrators picked agy's native `invoke_subagent`/`run_subagent`/`manage_subagents`, whose spawns run inside agy, never surface in pi, and leave pi-side harnesses at "0 active / 0 finished". The tool-priority note now mandates bridged delegation tools when one exists (conditional, so a session without one keeps the native fallback), and delegation-shaped bridge calls (`subagent`/`subagent_run`-style tools, the Claude Code-style exact `Agent`, pi's `agent_spawn`/`agent_wait` family, `*delegate*`) hold the synchronous window 120s instead of 20s: the 30-120s subagent range now returns a plain tool result while staying under agy's ~180s `tools/call` abandonment, and longer runs escalate to the existing poll path. `escalateLongTools` in config.json (env `AGY_ESCALATE_LONG_TOOLS`, comma-separated) adds custom names; `escalateAfterMs: 0` still disables the early ack.

## [1.8.4] - 2026-10-15

### Security

- **The MCP SDK floor now carries the OAuth credential-routing fix.**
  `@modelcontextprotocol/sdk` 1.12.0-1.30.1 lets a malicious MCP server
  redirect client OAuth credentials to an attacker-chosen authorization
  server (GHSA-6qxp-vccf-f47h). The bridge runs the SDK server-side only
  (`Server` + `StreamableHTTPServerTransport`) and never acts as an MCP
  OAuth client, so its own exposure was nil, but the floor now points at
  1.31.0, the first fixed version, so installs stop tripping audit. The
  protocol-version clamp is unaffected: it rewrites any unsupported
  `MCP-Protocol-Version` header to the SDK's own `LATEST_PROTOCOL_VERSION`,
  whatever ceiling the new version ships. Lockfiles resolve 1.32.1.

## [1.8.3] - 2026-10-13

### Fixed

- **The G10 carrier agent no longer dies on invalid YAML frontmatter (issue #5).** `syspromptAgentMd()` wrote the `description` value as an unquoted plain scalar containing a second `: `, which is invalid YAML. agy silently skips an agent whose frontmatter does not parse, so every stream-json turn with the staged carrier (default `systemPrompt: true`, no user-set `config.agent`) failed with `unknown agent "pi-bridge-sys-…"`; the bug has been present since 1.7.8. The value is now quoted, and all three agent.md generators (sysprompt carrier, web delegate, ask-tool reviewer) are pinned by tests that parse the generated frontmatter with a real YAML parser, so a future wording edit cannot reintroduce the silent drop. Leftover broken `pi-bridge-sys-*` dirs need no manual cleanup: the stale-agent sweep prunes them on next staging.

## [1.8.2] - 2026-10-13

### Fixed

- **Released the dependency floor the 1.8.1 code already required.** 1.8.1 imports `dialogChoice` from `@estebanforge/pi-tui-dialogs` but still declared `^0.1.1` — legal semver, yet that version predates the export, so any consumer whose lockfile still held 0.1.1 loaded the new engine picker against the old library and `/agy engine` and the first-run picker died with `(0, _piTuiDialogs.dialogChoice) is not a function`. The floor is now `^0.1.2` (the first version carrying `dialogChoice`, already on npm), so updating the bridge lifts the library everywhere and a stale lock fails at install time instead of at runtime.

## [1.8.1] - 2026-10-13

### Changed

- **The engine picker rides the shared dialog kit.** `showEnginePicker` now renders through `@estebanforge/pi-tui-dialogs`' new `dialogChoice` primitive (extracted from this picker) instead of a hand-rolled SelectList overlay: same title, intro, options, preselect, and esc-means-decide-later semantics, now drawn in the kit's framed style. Esc resolves `undefined` instead of `null`; both call sites are updated.

### Fixed

- **An unrelated config save no longer promotes a legacy install to the acp default.** `saveConfig` merged `DEFAULTS` over the raw file, so any save (mode, digest, the patch-cleanup notice) on a config file predating the engine key wrote `engine: "acp"` to disk, defeating the legacy continuity rule on the next start. `saveConfig` now persists the resolved legacy engine (`stream-json`) for key-less files, honors explicit `patch.engine`, and never bakes `AGY_ENGINE` into the file.

- **The choice modal windows its option list.** `dialogChoice` computed its SelectList window at construction and handed the frame the full list, so on short terminals or with a long description the frame clipped trailing options while the selection could still move into the invisible region. The list viewport now follows the frame height per render (the settings menu's rule), with room for SelectList's `(n/m)` scroll-position line, and the tests pin a 10-option dialog on a 12-row terminal.

- **New installs default to the ACP engine; stream-json is the fallback.** `config.engine` unset (no file key, no `AGY_ENGINE`) now resolves to `acp` (`DEFAULT_ENGINE` in config.ts), and stale/garbage stored values fall back to that same default instead of stream-json. One carve-out for continuity: an existing config file that predates the engine key (no `engine` field at all) keeps `stream-json` — the acp default is for new installs, and an existing install must not silently start the ~1.5 GB binary download. The first-run picker preselects acp and explains the trade in that order; the existing startup self-heal covers the rest (binary install + sign-in chain on engine acp). Both engines stay fully supported and every existing config with a saved engine is untouched.

- **The `/agy` settings picker refuses plan against the on-disk engine too.** The plan-mode guard checked only the session-latched engine; since the Switch engine row can change the on-disk engine mid-session without a restart, it now blocks on either (latched or saved) so plan + ACP can never land on disk through the settings surface.

### Added

- **The `/agy` settings picker has a Switch engine row again** (first row, showing the active engine as its value). It is deliberately not a cycle row: Enter on it closes settings and opens the same picker modal `/agy engine` uses — explanations, plan-blocks-acp guard, and the acp pick's self-service setup + sign-in chain all come from the one shared path. Esc in the picker changes nothing.

### Fixed

- **ACP sign-in no longer fails on servers that authenticate without writing `acp_token.json`.** Server 1.1.1 can answer `authenticate` OK from legacy `~/.gemini` credential artifacts (observed on darwin/arm64: instant OK, no browser, no token file, working turns) — but `/agy auth` treated the absent token file as a distinct failure and the session-start self-heal nagged login-pending forever on a fully working setup. The token file is a server-internal detail, not a contract. `/agy auth` now verifies the token-absent branch with a live `session/new` probe on the same connection: probe success is a real sign-in (result carries a note, the success toast says so), probe failure is an honest "no usable credentials" error that covers the lazily started browser flow. Both verified paths record a bridge-side marker (`~/.pi/agent/antigravity-bridge/acp-auth-verified.json`, a boolean plus timestamp, never a credential); `ensureAcpReady` treats the marker as login-done, `/agy doctor` shows `oauth-personal (verified, no token file)`, and any server-side `-32000` clears the marker so a stale one never masks a real logout.

## [1.8.0] - 2026-10-12

### Changed
- The `/agy` settings picker now renders on the shared `@estebanforge/pi-tui-dialogs` framed dialog kit instead of the bare pi-tui `SettingsList`: bordered rows, a help panel per setting, type-to-search, and the config file path under the title. Same eleven rows, same stage-then-save-on-close behavior.

## [1.7.13] - 2026-10-12

### Changed

- The `AskAntigravity` tool's default `timeoutMinutes` is now 30 (was 10). Delegations carry feedback, research, review, and analysis work that legitimately runs long; a short default kills the run mid-task and the caller re-pays the whole prompt at a higher timeout. Callers still override per call, lower or higher. The provider's separate `turnTimeoutMin` cap is unchanged.

## [1.7.12] - 2026-10-12

### Fixed

- **Unpolled escalated results are re-delivered instead of stranding.** Delivery of an escalated bridge call depends on the model polling `bridge_poll_result`, and the model sometimes ends its turn after the `STILL RUNNING` ack instead — observed live with `ask_user_question`: the user's answer settled into the escalation registry, the bridge printed a human-only `[bridge] ... available via bridge_poll_result` note, and the conversation dead-ended (`git_commit` worked only because the model happened to poll). The ack itself licensed stopping with a promise the bridge did not implement ("if you stop polling, the bridge re-delivers the result in a later turn"). Three changes close it: the ack now forbids ending the turn while a call is unresolved; the escalation registry tracks delivery (`markDelivered` when a poll returns a terminal answer, `stampConversation` at turn end so first-turn parks — which return before the provider's `store.set` — still know their conversation, first stamp wins) and exposes a single-use registry-wide sweep for done-but-undelivered results; and the provider runs that sweep at every turn boundary — the toolResult pass when the turn is dead, after a live turn's outcome, and any later pass, so a strand cannot outlive the next one — re-delivering as a late prompt in the stamped conversation through the existing `buildLateResultPrompt` path. A result whose conversation is unknowable settles quietly and stays pollable instead of prompting a brand-new conversation, and a delivery whose `driver.run` fails to start releases its claim for the next pass. Claims are single-use and entries stay pollable, so a compliant model sees no change; late delivery stays text-only on this path (image blocks are dropped, same as dead-park late delivery).

## [1.7.11] - 2026-10-10

### Added

- AskAntigravity prompts now carry a `[TIME BUDGET]` notice matching the resolved timeout (default 10 minutes), placed before the plan-mode guard banners so the safety constraints stay the last text the model reads. `timeoutMinutes` values that cannot arm a real timer (non-positive, non-finite, above the 35791-minute ceiling) are rejected with a clear error instead of arming an instant-kill watchdog.

### Changed

- **AskAntigravity dedup onto `pi-ask-shared` (behavior-preserving).** The tool's copy of the agy model grammar, tiered alias resolution, plan-mode guard prompts, prompt assembly, and argv construction now imports the shared peer adapter (new dependency `@estebanforge/pi-ask-shared`); `src/discovery.ts` is deleted — its conversation-bind technique (snapshot/diff + /proc FD scan, including the `onAmbiguous` hook, now upstream in the shared adapter) was the last consumer. The process block is deliberately kept bridge-local: it settles on close AND exit, leaves stdout/stderr uncapped, and threads the MCP-entry suppression release into cleanup — all three diverge from the shared `runProcess` contract on purpose. Shared `newConversationId` gained the `onAmbiguous` callback and exports `procTreeOpenDbResolver` (both absorbed from discovery.ts; `conversationDbPath` was unused and died with the module).

## [1.7.10] - 2026-10-07

### Added

- **`readOnly` config key (fail-closed provider kill switch).** `AGY_READONLY` env and `/agy readonly on|off` set it. On: every provider turn is refused with a visible error instead of running, because the agy CLI has no review-only enforcement on any path (probed 2026-10-07, [google-antigravity/antigravity-cli#1181](https://github.com/google-antigravity/antigravity-cli/issues/1181): plan mode stages a plan and executes the write in the same turn on both the `-p` and stream-json paths, with `permission_mode: "request-review"` reported and no permission event for the write; with `--disable-slash-commands` plan is a warned no-op). Built for tool-less callers (`pi -p --no-tools --model antigravity/...`) that must never mutate a workspace. While the knob is on, the `AskAntigravity` tool is refused as well; nothing in this package runs read-only, because the CLI cannot enforce it.
- **`AskAntigravity` mode default now follows the config.** Omitting `mode` used to hardcode `accept-edits`, so a `mode: "plan"` config still left the delegation tool write-capable by default (issue #3 request 3). The default is now plan when the configured mode is plan; an explicit `mode` param still wins.

### Fixed

- **Plan-shaped provider turns refuse visibly instead of running write-capable.** `/agy mode plan` on the stream-json engine was silently a no-op (the engine warns plan has no effect with slash expansion disabled), and the `-p` path is no better: probed 2026-10-07, plan stages a plan, asks for approval, and executes the write in the same turn on both paths ([#1181](https://github.com/google-antigravity/antigravity-cli/issues/1181)). Provider turns with `mode: "plan"` or `readOnly` on now fail with an error pointing at host-side enforcement and the knob to lift. The README no longer claims provider plan mode "genuinely executes nothing" or that the one-shot path enforces plan.
- **`readOnly` refusals cover the `AskAntigravity` tool too, and plan runs never carry the skip flag.** `AskAntigravity` is refused while `readOnly` is on (a `mode` param cannot bypass the kill switch), and the tool's plan runs no longer pass `--dangerously-skip-permissions` even when the reviewer agent stages: the CLI does not gate writes under plan mode ([#1181](https://github.com/google-antigravity/antigravity-cli/issues/1181)), so an auto-approved plan run is a write-capable run. Analysis commands in plan runs now fail visibly (headless auto-deny) instead of running approved; `accept-edits` runs keep the flag.
- **Delegation tool refuses `background: true` (fail-closed).** The param is advertised and always refused with an explanation: a wake from a nested delegation would land in the pi session, and long delegations already have the bridge's own early-ack plus poll flow. No behavior change for existing calls.


## [1.7.9] - 2026-10-06

### Changed

- **Breaking: Claude models are effort-tiered now, and the ids moved to the Claude 5.5 family.** Google retired Claude 4.6 on Antigravity and ships Claude Opus 5.5 (2026-09-22) and Claude Sonnet 5.5 (2026-09-28) in its place, each with low/medium/high thinking tiers - the same shape Gemini already had. Claude joins the verified effort-capable families (probed live 2026-10: base slug + `--effort` accepted; a bare base is rejected with "requires --effort"), so `claude-opus-5-5` and `claude-sonnet-5-5` register as single toggleable models whose turns always send `--effort`, instead of per-tier fixed ids. The catalog fixtures mirror the live listing and the no-`agy models` fallback carries its head (3.8 flash, 3.1 pro, sonnet 5.5). A pattern pinned to `antigravity/claude-sonnet-4-6` (settings enabledModels, `--model`, or a scoped-model config) matches nothing after agy's upgrade and must move to `antigravity/claude-sonnet-5-5`; the bare base id itself resolves through the delegation tool to the nearest tier variant.
- **The `gpt-oss-120b-medium` family is dropped now, not next month.** Upstream announced its removal; nobody used the fixed-thinking single slug and it loses to the cheaper effort-tiered options, so the provider catalog and the delegation tool catalog both filter it before that date lands. The `gpt-oss` alias stops resolving: unrecognized input passes raw to agy and fails loudly there, instead of the tool offering a dying model.

## [1.7.8] - 2026-09-30

### Fixed

- **The system prompt no longer rides the prompt line on stream-json.** Probed on agy 1.2.14: the CLI silently drops any single prompt past a ~25KB input cap. The drop reports SUCCESS with an empty response, zero usage, and no model step, and a conversation whose turn was dropped never answers again - resuming it hangs with no result frame. The G10 system-prompt block shipped inline on the first prompt of every fresh conversation by default and routinely crossed the cap, so provider sessions answered boilerplate while the user's message never ran (issue #2). The block now stages as an agy agent file under the agents discovery root and rides `--agent`: the CLI reads agent files from disk, so the cap never applies, and the prompt line carries only the user message. Staging is content-addressed - one dir per distinct body, write-once, pid-marked, orphan-swept - so two conversations in one process can never overwrite each other's carrier (the round-2 review blocked the original per-process slot for exactly that cross-contamination). A user-configured `config.agent` always wins, with the inline block as fallback and a one-time warning. ACP keeps the inline block: the JSON-RPC transport has no cap and no `--agent` slot.
- **A dropped or dead turn now fails loudly instead of poisoning the session.** The stream-json driver settles every turn with model-output and result-frame evidence. An OK outcome with no model output - the exact signature of the silent over-cap drop - fails the turn with the cause and the remedy, and never stores the conversation binding; a deadline on a bound conversation with no result frame clears the binding so the next turn starts a fresh conversation instead of hanging forever on a dead one. Real terse turns (tool steps, thinking, any usage) are untouched; a deadline that recovered a withheld answer keeps settling OK.
- **Regression coverage pins the whole failure chain at both layers.** The fake agy binary grew a SILENT-DROP branch reproducing the exact wire signature; driver tests pin the evidence fields; provider tests cover the drop, the poisoned resume, a deadline-with-result keeping its binding, terse-turn false positives, carrier isolation across interleaved conversations, and deadline-flavored error copy. 1343 tests, tsc clean; round-2 adversarial review signed off after the carrier-isolation blocker fix.

Thanks @Jamsa for the report (#2).

## [1.7.7] - 2026-09-30

### Fixed

- **A recreated agy conversation no longer starves the context digest.** When `session/load` failed, the ACP engine silently fell back to a fresh conversation (`session-load-failed-creating-fresh`), but the end-of-turn write-back kept advancing the stored watermark, so the new conversation never received the backlog: the digest delivered only the current prompt for the rest of the session, and the G10 system-prompt gate stayed closed too, because the surviving record always carried a conversation id. The write-back now compares the outcome's conversation id against the one stored before the turn and drops the record on a mismatch: the next turn re-delivers the full digest backlog and re-arms the system prompt, on both engines, with no protocol change. `SessionStore` gained a per-key `delete()` whose removal persists exactly once (the removal set prunes after a durable write, so a later persist can never destroy a record another process wrote in the meantime), preserving the multi-process merge invariant.
- **Failed and aborted turns no longer advance the digest watermark.** The write-back recorded `lastMessageCount` on any turn that reported a conversation id, ERROR and aborts included. Whether the prompt actually landed in the conversation's history is not observable from the provider, and advancing on that ambiguity starves the digest of the missed turn (the same failure class as the recreation bug above). The watermark now advances only on a clean, non-aborted turn; failed, aborted, and unknown outcomes leave the pre-turn record untouched, so the next digest re-delivers the missed turn bounded by the existing `maxChars` cap (default 8000) instead of losing it. With the digest off (the default) neither fix changes observable behavior.
- **Regression coverage pins both behaviors at the provider layer.** Eight new tests: record drop, backlog re-delivery, and system-prompt re-arm across the id swap; unchanged watermark across failed, aborted, and unknown outcomes on the same conversation; and the session-store delete and multi-process semantics, including a reclaimed key surviving an unrelated persist from another process. 1329 tests, tsc clean.

Thanks @fishfuuu for the report (#1).

## [1.7.6] - 2026-09-28

### Fixed

- **Plan-mode delegations enforce read-only instead of promising it.** The old design withheld the skip flag and relied on a prompt asking nicely; the field disagreed once — a plan delegation with the flag re-injected through the environment still edited files, because a prompt guard is a request, not a wall. Plan-mode runs now stage a temporary agy agent under `~/.gemini/config/agents/pi-bridge-ask-*` whose `tools:` list carries only `view_file` and `run_command`: with no file-editing tool in the toolset the model cannot emit an edit call at all (probed on agy 1.2.12 with and without `--dangerously-skip-permissions` — the restricted toolset reports "none" for edits both ways). The staged agent's `commandExecutionPolicy: auto` is what keeps reviews useful: analysis commands (git, rg, test runners) run headless for every user, with no `permissions.allow` edits — the per-user-config approach was rejected as unshippable for a product. With the agent staged, the skip flag returns under the same `skipPermissions` knob (default on): its only real danger was auto-approving edit calls, and none exist to approve. The prompt guard switches to a mutation-forbidding text (read-only commands allowed), and the tool description now states the true residual plainly: file-editing tools are hard-blocked, arbitrary shell execution under the flag stays prompt-guarded alone. Staging failure degrades fail-closed — no agent, no flag, the stricter all-commands-forbidden guard, with an env-injected skip flag stripped from `AGY_EXTRA_ARGS` on that path only. Agent dirs are nonce-named, pid-marked, removed in the run's finally, and orphans swept at registration (the web-delegate sweep gained a prefix parameter so both doctrines share one implementation).
- **Headless plan prompts say what they cannot do.** `agy -p` cannot answer permission prompts, and in plan mode a shell-command attempt is soft-denied: the run ends cleanly with nothing on stdout and the reason only on stderr. Plan prompts now append an explicit constraint — no shell commands, answer from the material in the prompt, state exactly what is missing — converting the silent death into a visible missing-content request (probed: the previously-fatal prompt shape now answers "Missing information: ..." in about ten seconds). With the staged reviewer agent above, this guard yields to the mutation-forbidding variant; it remains the rule on the staging-failure fallback path.

## [1.7.5] - 2026-09-25

### Fixed

- **Exit 0 with no output is a failure, not a silent success.** A headless `agy -p` run can end cleanly with nothing on stdout when a delegated tool call hits a permission gate the headless run cannot prompt for. The plan-mode fix (withholding the skip flag in plan) makes the command gate the common case: the call is auto-denied, the reason goes only to stderr, agy exits 0, and the execute path fell through to success, returning just the conversation footer. The delegating model read that as "returned only a conversationId, zero output, no error" (silent-failure handoff, 2026-09-25). An empty answer now returns a loud failure note carrying the redacted stderr plus the remedy (allow-list the command under `permissions.allow` in the CLI settings, or rerun outside plan mode), the ask-end log marks the run warn with an `empty` flag so error-only default logging records what the chat saw, and a new `details.empty` marker flips the TUI result row to its error glyph instead of a green checkmark. Three new tests pin both stderr shapes and the glyph flip through the fake-binary stub.

## [1.7.4] - 2026-09-25

### Added

- **`/agy agent <name|off>` — select a custom agy agent for stream-json turns.** The agent list comes from a one-shot `agy agent` spawn through the same bounded raw-spawn helper as the model catalog (8 s watchdog, 1 MiB cap, fail-closed to an empty list), parsed line-oriented: banner and help noise skipped, first whitespace token per line taken, filesystem-safe names validated, duplicates dropped. The choice persists in config with an `AGY_AGENT` env override, rides `--agent` on stream-json spawns, and recycles the process when it changes. ACP has no protocol slot for agent selection, so the command refuses it there with a stream-json-only message instead of silently ignoring the knob.
- **`/agy subagents` — live subagent roster.** agy's subagent steps were invisible from pi: spawn, message, and manage activity now folds from the engine-agnostic activity stream into an in-memory roster (spawn tools open entries, `send_message` counts messages, `manage_subagents` kills mark entries killed, done/error closes them). Entries key by tool-call id on ACP and step id on stream-json, with name, status, duration, message count, detail, and last error rendered on demand. Works on both engines; deliberately never persisted — agy's conversation database is the durable record, and telemetry must never be able to fail a turn.
- **`/agy quota` — subscription quota view.** One-shot `agy --print /usage` fetch rendered as bars per window, 5h ranked before weekly, with reset times. The fetch carries its own 30 s budget (the live call answers in ~10 s) and the wrapper watchdog is padded 5 s past agy's own `--print-timeout` so agy's clean self-timeout always wins the race over a SIGKILL. Quota reflects the CLI's Google account identity, so the reading is equally true under both engines; a CLI-less ACP-only install gets a fail-closed pointer to `/agy doctor` rather than a raw spawn error.
- **`/agy artifacts [open <n|name>]` — browse the conversation brain dir.** Non-recursive scan of the conversation root, `.tempmediaStorage`, and `.user_uploaded`, deduped by canonical path, newest first, with kind/size/last-write shown. `open` resolves by index, exact name, or unique substring and launches the OS opener detached. Path containment canonicalizes the scan root once and re-realpaths every entry before opening, so symlinked ancestors (macOS `/var` → `/private/var`, symlinked homes) cannot silently empty the listing — the first containment gate compared raw paths and did exactly that on such machines.
- **Parked-answer recovery on stream-json deadline guards.** When the stall or total-timeout guard fires, the driver now kills the child first (bumping the generation so a racing exit handler cannot settle the turn ERROR mid-probe), then probes the conversation's brain transcript: if the NEWEST step written during the turn is a clean, tool-free DONE MODEL response, the turn settles OK with the withheld answer instead of discarding finished work. The newest-step rule is the load-bearing part — a corpus sweep found 96.6% of PLANNER_RESPONSE transcript steps carry tool_calls; they are intermediate plan-and-act steps whose content is status text, not answers, and an older scan that accepted any matching step could settle a turn with "Running test..." as the answer. ACP reports turn completion itself, so the probe is stream-json-only by construction.
- **`/agy tasks [tail <id>]` — read-only background-task dashboard.** Scans the conversation's task logs (newest first, 128 cap, missing dirs degrade to an empty list) and marks a task ACTIVE while any process holds its log open, via one batched `lsof -nP -Fpn` call — a reader counts too, so the state is a watch, not a fact. Watch-only by design: modern agy pipes task output through itself, making log ownership unprovable, so nothing is ever stopped from here and a missing lsof shows `liveness?` instead of a guess. `tail <id>` resolves against the scanned list and prints the last 40 lines.
- **Agy CLI version awareness.** A warn-once session toast fires when the CLI reports older than the 1.1.22 stream-json floor; development builds pass, unparseable output classifies as invalid, and a failed spawn maps to a distinct unavailable status rather than a fake verdict. `/agy doctor` gained a CLI version line, labeled "(optional here; AskAntigravity delegations use the CLI)" on ACP-only installs because the CLI matters on both engines. Warn-only by design: a hard spawn gate would block turns on a slow `--version` in odd environments, and an old agy already fails turns with parse noise the warning explains. ACP server versions stay display-only — `agy_acp_server_1.1.1` and CLI `1.2.10` are unrelated streams, and no floor is enforced against the server until its versioning is understood.

### Removed

- **`/agy status`.** It was never a real subcommand — the old argument guard let the literal name fall through to the settings picker while the printed summary read as a broken second status surface. `/agy doctor` is now the single status surface: bridge state, driver counters, CLI and ACP versions, lifecycle, plus the settings rows folded in (nothing duplicated — rows doctor already rendered stay out of the shared block). Typing the retired name gets a one-line pointer to doctor; bare `/agy` keeps its settings picker.

### Fixed

- **The agy models discovery spawn can no longer balloon memory.** It accumulated child stdout with no cap, so a runaway agy could exhaust the whole pi session. Output is now capped at 1 MiB (decoded-length proxy, documented); past the cap the child is SIGKILLed and the result fails closed to empty, which engages the baked-in fallback catalog — and a capped empty result never overwrites a good on-disk cache.
- **Plan mode never receives `--dangerously-skip-permissions`.** agy's plan-mode no-write gate IS a permission request ("File creation requires plan approval"), and the skip flag auto-approves every permission request — so passing the flag alongside `--mode plan` silently turned review-only into full write access inside the `--add-dir` grant. Probed both directions on 2026-09-25: with the flag a plan run wrote files; without it, file-write and run_command attempts end exit 0 in ~20-30 s with a "confirm plan" message — fail-visible, never the upstream #318 prompt-hang. Both spawn surfaces (the AskAntigravity one-shot and the stream-json driver) now withhold the flag in plan mode through one shared helper; the recycle profile stores the effective value and compares effective-vs-effective so plan sessions keep process reuse. README and ENGINES.md now state the enforcement instead of the aspirational claim.

## [1.7.3] - 2026-09-24

### Fixed

- **Collapsed ACP tool cards no longer repeat the tool name.** The `agy-native-event` renderer filled the muted detail slot with the tool name itself whenever an event carried neither a path nor a recognized command argument, so `ls` and `exec_command` collapsed to "✓ ls ls" / "✓ exec_command exec_command". The detail now prefers the path basename, then the command's first line, then agy's own display text (the first line of the completed call's output, e.g. "Run make test in wicket-cli-atlas"), and stays empty when none exists; the name always stands alone. ACP tool_call frames carry no per-tool reasoning, so agy's display text is the closest honest signal.

## [1.7.2] - 2026-09-24

### Added

- **ACP permission requests park on a human decision.** `session/request_permission` was answered silently in-process (skip turns auto-allowed, everything else auto-denied), making ACP turns all-or-nothing with no per-tool human say. Interactive turns now hold the JSON-RPC request open and surface the server's options as a pi select dialog under the dialog lock, with the turn budget paused while the human decides: 480 s park, deny on timeout/esc/throw/connection death, and a cancel instead of an answer when the server offers no reject option (a deny must never degrade into picking an allow). `skipPermissions` keeps the synchronous auto-allow; `approvals.mode allow` maps to it, deny and headless stay fail-closed. `allow_always`/`reject_always` answers are remembered per connection for identical later requests, and first settle wins: a late dialog answer after a timeout is forgotten. Nine new tests pin the behavior, including a scenario proving a late answer writes nothing. tsc clean.

### Changed

- **Removed the dead `acp.permissions` config key.** It documented the in-connection auto policy but never had a consumer. Configs carrying it keep loading (unknown `acp` keys are ignored) and it drops out of the file on the next save.

## [1.7.1] - 2026-09-23

### Fixed

- **Subprocess stderr can no longer leak secrets into logs or the chat.** The `agy` CLI can print auth material (API keys, OAuth tokens, credential headers) to stderr, and six surfaces carried that text verbatim: the daily support log users attach to bug reports, the stream-json turn-failure error, the ACP connection-exit rejection reasons and `/agy doctor` tail, the web tools' failure note, and the AskAntigravity delegation exit note. A key in an auth error therefore landed on disk and in the transcript unchanged. Redaction now runs on the reassembled stderr tail at exit and getter boundaries - never per chunk - so a token split across two pipe events still matches, and the raw tail stays internal. New `redactText()` scrubs four secret-shaped pattern classes (API-key prefixes, OAuth tokens, credential headers, token-ish JSON fields), anchored with a word boundary so ordinary text like `desk-123456789012` survives, and carries no length cap because callers already bound their own output sizes. The daily log scrubber additionally scans string values, not just secret-shaped keys, and routes `Error.message` through the same pass; values are scanned before truncation so a cut token cannot lose the characters a pattern needs. Best-effort by design: a last line against leak paths, not a sandbox. Ten new tests pin the behavior, two of them spawning real processes (a secret-bearing crash and a token split across stderr chunks). 1200 tests, tsc clean.

## [1.7.0] - 2026-09-23

### Added

- **Opt-in web tools for any provider's model** (`agy_web_search`, `agy_read_url`). Pi ships no web tools and no MCP by default, so sessions driven by non-Antigravity models had no way to search or fetch. With `webTools: on` (`AGY_WEB_TOOLS`, `/agy web on`; off by default because Antigravity sessions already have native web tools on both engines), each call spawns a one-shot search-only `agy` agent (`--mode plan`, bridge MCP inheritance off, per-call agent dir under `~/.gemini/config/agents/pi-bridge-web-*` removed in `finally`), enforces a 120 s deadline and a 2 MiB output cap, tolerates agy's `OK`/`SUCCESS` result-status drift, requires an observed native `search_web`/`read_url_content` step before trusting the answer, and refuses the call if the agent touches any disallowed tool - the init frame advertises a broad tool list regardless of the agent's `tools:` restriction, so the response-side gate is the real anti-hallucination device. Stale agent dirs from crashed calls are swept by pid liveness at registration (marker-less dirs after a 24 h grace); dir names carry a random nonce so same-millisecond parallel calls cannot collide. URLs are scheme-allowlisted (http/https); queries cap at 2000 chars. Every call spends Antigravity subscription quota.
- **ACP native tool display cards.** The ACP engine had no card story: agy's own tool steps surfaced only as thinking-stream labels. agy's tool events now render as display-only pi entries (status icon plus the file path with colored diff lines, the first command line, or the captured output; persisted content bounded at 4000/12000/500 chars), streamed as steps start and complete. Events attributed to `mcpServer: "pi-bridge"` are filtered out, so bridge round-trips that already produce genuine pi tool cards never double-render. Stream-json keeps its stronger native re-exec cards.
- **Live ACP usage estimates.** The ACP engine showed zeros until a turn settled (Gate B). Estimates now stream live: the turn's prompt is tokenized once, each text/thought delta updates the running counts, and an `ACP ≈ X in / Y out` status line tracks the turn (suppressed when `acp.usageEstimate` is `off`). Estimates are superseded only by a real `PromptResponse.usage` the day the server sends one; diagnostic usage-shaped frames (context windows, occupancy) never disable them.
- **`/agy tools` session-only catalog control.** `hide <name>` / `show <name>` / `reset` filter the bridge catalog for the current session only (multi-word names OK; names validated against pi's registered tools; saved config never touched). Bare `/agy tools` lists exposed and hidden tools.

### Changed

- **The bridge catalog is computed live and guarded at dispatch.** The exposed set used to be computed once at registration; `/mcp` or `pi.setActiveTools()` changes mid-session left stale tools callable. The catalog is now derived from pi's live active set on every `tools/list` AND re-checked immediately before every `tools/call` - a call for anything outside the fresh set is rejected (`a cached MCP catalog is not authorization`). The bridge's own internal tools (AskAntigravity, the display-only `antigravity` wrapper, `activate_skill`, `bridge_poll_result`, `agy_web_search`/`agy_read_url`) are excluded from the catalog, closing a gap where the wrapper tool was exposed. `/agy bridge` mode changes apply to a running server immediately; a stopped one picks them up on the next start.
- **Global MCP registration is stream-json-only; hygiene is universal.** Registering and unregistering the bridge's per-pid entry in `~/.gemini/config/mcp_config.json` now happens only for the stream-json engine (ACP supplies the bridge per-session and never touches the global config), while the stale-entry sweep and the stuck-suppression heal run for BOTH engines - an ACP-only session no longer leaves dead entries or a stuck suppression flag behind by a crashed stream-json session.

### Fixed

- **Concurrent native tool results no longer cross-pair on ACP.** When several of agy's tools ran at once, a completed event for one could attach its diff/output to a different pending call. Adoption now happens only when exactly one call is pending, finished and errored ids leave the tracking map, and a known-acceptable residual is documented at the site: a done event for a genuinely unrelated call can still pair with the single pending entry.
- **Diagnostic usage frames can no longer kill ACP estimates.** The old suppression latch tripped on ANY usage-shaped frame and lived for the whole connection, so one context-window notice in turn one silenced the live estimates for every later turn, with no exact data ever replacing them. Suppression now keys on a real per-turn `PromptResponse.usage` only; a two-turn regression test pins that estimates survive the diagnostic frames.

## [1.6.3] - 2026-09-22

### Fixed

- **The approval gate no longer leaks into standalone sessions, and its verdicts parse.** Thanks @explesy for the report (issue #5). Two defects in the generated hook script and its staging. Every terminal path printed the bare decision scalar (`"deny"` / `"allow"`) instead of a JSON object, so any session that loaded a staged gate failed hook parsing outright (`protojson: syntax error`): the direct-POST and polling branches now print the full response object guarded by a `typeof json.decision === "string"` check, fall back to a fail-closed deny object on malformed bodies, and read ticket and poll status through `json?.`. The gate group itself was staged into the shared workspace `.agents/hooks.json`, so any standalone IDE or CLI session in that workspace loaded pi's gate: tool calls were denied with "no active antigravity turn" while pi sat idle, and mid-turn they parked into pi's approval queue. A live probe of the CLI settled the discovery rule (hooks load from `--add-dir` directories in stream-json and interactive sessions; print mode reads only the global config), and the gate now stages `.agents/hooks.json` into the session-private per-pid bridge dir beside `mcp_config.json`, which only this session's agy receives as an extra `--add-dir`. Staging into a pid-private file dropped the merge/backup/symlink surface to a plain atomic replace; the driver passes the dir when the gate is staged even without an MCP config; a legacy sweep at session start strips groups that dead sessions left in workspace files (live and foreign groups are never touched). The hook also gained per-fetch aborts (`AbortSignal.timeout`, POST capped at 10s, polls bounded by the remaining park budget) so a hung bridge request can never outlive the park deadline into an ungated soft-pass. Seven stub-server hook-execution regression tests pin the object contract; the staging suite covers the private-dir semantics and the sweep. 364 tests, tsc clean.

## [1.6.2] - 2026-09-19

### Fixed

- **Compatibility with host 0.86.0's normalized provider stream input.** Stream entry points now receive a branded `TranscriptContext` (`{ messages }` only): the `context.systemPrompt` / `context.tools` fields are gone, and only `normalizeContext()` produces the new type. G10 fresh-conversation delivery read `context.systemPrompt`, so every fresh agy conversation silently lost the system prompt block (operating instructions, AGENTS.md project context, tool-priority note); the prompt now comes from the transcript via `getCurrentSystemPrompt(context.messages)`. `emitToolUse` arguments are restricted to `Record<string, JsonValue>` per the tightened `ToolCall.arguments` contract (driver args arrive JSON-decoded off the wire, so the two call-site casts are sound). Test fixtures in `provider-{sysprompt,streaming,late-result,escalation}.test.ts` and the `scripts/test-provider.ts` smoke context wrap raw objects with `normalizeContext()`. Dev pins `@earendil-works/*` raised `^0.85.0` to `^0.86.0`; `tsc` clean, 360 tests green.

## [1.6.1] - 2026-09-18

### Added

- **`thinking` / `effort` params on AskAntigravity (synonyms).** Delegation calls had no direct tier knob: the only lever was tier sugar inside `model` ("flash high"), so a caller told "peer review on high thinking" fell through to the configured default (medium) with no signal anything was dropped. The tool now takes `thinking` (pi vocabulary: minimal|low|medium|high|xhigh|max, clamped to agy's low|medium|high; unknown values fall back to low) plus `effort` as the same knob under agy's own name, so calling models reach for either word. An explicit level beats a tier embedded in `model` and the config default; passing both with different values errors; fixed-thinking families (Claude, GPT-OSS) ignore it because agy rejects `--effort` for them. `toAgyEffort` moved from `src/provider.ts` to `src/models.ts` so provider turns and the delegation tool share one clamp.

## [1.6.0] - 2026-09-14

### Added

- Turn-cap knobs (`turnTimeoutMin`, `inactivityTimeoutMin`) with TTY-aware defaults. The "ACP turn exceeded the 10m deadline" error was the bridge's own overall turn cap - not a Google server limit: the ACP server binary exposes no timeout flag (`--helpfull` lists only debug/notices), and the stream-json engine carried the identical 10m cap ("agy exceeded the 10m turn timeout"). The cap never refreshed on activity, so healthy long turns died mid-task at exactly 10m. The default is now `0` (no cap) on an interactive pi - the user aborts with Esc and is the better backstop - and `20` minutes headless, where nobody can abort and one runaway turn blocks the drivers' serialized turn queue. Opt into a timed gate with 1-1440 minutes: free type via `config.json` or the new `/agy timeout <1-1440|off>` subcommand, or pick a preset (0/1/5/10/15/30/60/120/360/720/1440) in the `/agy` settings picker; `0` disables explicitly; garbage, negative, or >1440 falls back to the TTY-aware default. The 5m inactivity stall guard is unchanged, so a silent hung server still dies. Env `AGY_TURN_TIMEOUT_MIN` / `AGY_INACTIVITY_TIMEOUT_MIN` win over the file.

## [1.5.3] - 2026-09-10

### Fixed

- **Parallel agy tool approvals no longer clobber each other.** The shadow-tool `GatePolicy` asked through pi's `ui.confirm`, but pi's TUI shows ONE extension dialog at a time and an overlapping call replaces the live dialog without settling it: with several agy bash/write/edit calls in flight, approvals were silently lost (the park timeout eventually resolved them as declines). The confirm now holds the same shared cross-extension dialog lock as the pi-*-me gates (`withDialogLock`, `Symbol.for("pi-me.dialog-lock")`), so approvals queue and render in turn; the park timeout still bounds each dialog and is held inside the lock. New `src/dialog-lock.ts` module plus contract tests (FIFO order, throw-release, shared key).

## [1.5.2] - 2026-09-09

### Fixed

- Delegation suppression now spans the whole delegated run. The 1.5.1 suppression window ended after 5 seconds, but agy watches `mcp_config.json` and hot-reloads MCP servers on every file change (`ReloadMcpConfig` in the binary): the window's rewrite poked the live delegation into reconnecting, and a delegated peer review hit the fail-closed "no active antigravity turn" deny ~50 seconds in (observed live, reproduced on demand through `AskAntigravity`). The bridge entries are now hidden until the delegated process actually closes; the release fires on process close or error only, and a regression test pins "exactly one release, at close, never on a timer" with a fake `AGY_BIN` that outlives the old grace (plus the spawn-error route).
- Suppression is coordinated across pi processes through a shared marker file (`suppression.json` in the bridge's extensions-data dir, `{pid: since}` per live delegation, 0600/0700, atomic rename). Release and the session-start heal re-enable the entries only when no live delegator remains, so two sessions delegating concurrently - or a second pi window opening mid-delegation, which the old blind heal did unconditionally - no longer un-hide each other's entries, and a session starting mid-delegation registers its own entry disabled. Dead delegators are pruned by pid liveness with a 24h age bound against pid reuse; re-enable decisions read the marker fresh at the flip, so a racing acquire keeps its suppression. The marker is coordination only (the disabled flags in `mcp_config.json` stay the gate), lives outside agy's watched config dir, and its writes are best-effort: a lost entry in the syscall-scale read-modify-write window degrades to the status-quo fail-closed deny, and any residual interleave is bounded and self-heals at the next release or heal.

### Changed

- README's recursion-safety paragraph, the DEVELOPMENT regression list, and the AGENTS.md module lines describe the shipped mechanism: whole-run suppression, cross-process marker, marker-aware heal and registration guard.

## [1.5.1] - 2026-09-15

### Fixed

- Delegated agy no longer sees the pi tool bridge. `AskAntigravity` spawns `agy -p`, and any agy on the machine discovers MCP servers from the global `~/.gemini/config/mcp_config.json`, which carries a live `pi-bridge-*` entry for every running pi session. A delegation could therefore connect to a host bridge and call tools (observed live: `memory_search`), which the round-trip store denies fail-closed with "no active antigravity turn" the moment no provider turn is streaming - a dead end for the delegation and an error toast in the host session. The bridge entries are now suppressed while a delegated agy starts: disabled before the spawn, re-enabled on process close or after a 5s grace, whichever lands first. Suppression is reference-counted, so overlapping delegations cannot re-enable early; session start re-enables any entries a crashed delegation left disabled. Foreign MCP servers in the file are never touched. Residual race, documented in code: another session's provider agy respawning inside the window reads the entries disabled and that process lacks bridge tools until its next recycle.
- Real bridge tool-call failures now land on disk in default mode. The daily log records only errors, and `call-tool-fail` was logged at warn tier (toast only), so a failure like the one above left no durable trace. Genuine rejections now log at error tier; routine turn-end and shutdown aborts stay silent, with the reasons shared as constants between the emit sites and the log classifier so the two cannot drift.

### Changed

- README corrected: the bridge mechanism section described only the dir-scoped discovery and claimed the user's global agy config is never touched. Global per-pid registration shipped earlier and is now documented, along with the delegation suppression and its window.

## [1.5.0] - 2026-09-08

### Added

- First-run engine picker. The choice of engine is left to the user: on a fresh install (no `config.json`, no `AGY_ENGINE`), the first interactive pi start opens a modal that explains both engines - stream-json needs the `agy` CLI installed and authenticated; ACP needs a second Google sign-in plus a ~1.5 GB server binary downloaded from Google. stream-json is preselected as the default; `esc` defers (nothing is written, the modal reappears next start). Headless sessions and existing installs are never asked.
- The ACP pick chains setup immediately instead of waiting for a restart: the ~1.5 GB server binary downloads right away (live percent in the status bar, phase milestones as chat lines), the Google sign-in opens when it lands, and a restart applies the engine. The next start's self-heal sees binary + auth settled and stays silent.
- `/agy engine` with no arguments (TUI) opens the same picker modal with identical semantics: plan mode blocks acp, an acp pick chains the download + sign-in, same-engine picks ack, esc acknowledges. Direct `/agy engine acp|stream-json` and the headless usage line are unchanged.
- Missing-CLI warning: while the stream-json engine is active and the `agy` binary cannot be found (PATH or `AGY_BIN`), every pi start warns with the official install URL (toast in the TUI, stderr headless) until the binary is detected. Auth state is not checked, presence only.

### Fixed

- The picker's ACP line no longer claims "adds image input and native diffs": tool-result images ride both engines (probe-verified 2026-09-07) and stream-json has its own diff rendering. A negative test pin keeps the claim from returning.

### Changed

- README streamlined: the engine capability table, switching, and setup/auth details moved to docs/ENGINES.md; the approval-gate mechanics, configuration, and sample extension moved to docs/APPROVAL-GATE.md. Both stay linked from the README, which now carries the quick surface and states that engine choice is the user's.
- Dependencies: fast-uri 3.1.5 → 3.1.7 clears four high-severity advisories (repeated hostname percent-decoding SSRF, malformed IPv6 normalization SSRF, percent-encoded scheme and IDN host confusion; in-range lockfile bump under ajv's `^3.0.1`), qs 6.15.3 → 6.16.0 clears a moderate pair (via express, dev surface). npm audit reports zero.

## [1.4.10] - 2026-09-07

### Added

- Approval gate for agy native tool calls. agy runs its own agent loop, and its mutating native tools (`run_command`, `create_file`, `edit_file`, ...) executed with no pi involvement: pi's permission extensions never saw them. The gate routes the calls through a pi-side approval in builtin shape, so the existing permission-extension ecosystem gates them with zero changes: a staged `.agents/hooks.json` `PreToolUse` hook parks the call in the bridge, the provider emits a pi `toolUse` for a builtin-shaped shadow tool (`bash`/`write`/`edit`), and the decision - allow, or deny with a reason the model sees - travels back to the hook. Marker calls never execute locally and are verified against the bridge's pending-ticket set (a forged marker denies even in allow mode); non-marker calls delegate to factory twins of the real builtins, so normal pi behavior is unchanged. Read-only agy tools stay ungated. Opt-in via `approvals.gateMode` (`auto`, the default, keeps it off until a known pi permission extension is detected; `shadow` forces on; `off` forces off) and `approvals.mode` (`ask`, the default, shows a pi confirm dialog and denies headless; `allow`/`deny` skip the dialog). Timeout, an unwired gate, and shutdown all deny fail-closed. Every decision lands in the daily log with tool names, source, and latency. README has the full section plus a sample gate extension.

### Fixed

- Concurrent pi sessions on the same workspace no longer disable each other's approval gate. The staged `hooks.json` group was one shared key, so a second session resolving the gate to `off` deleted the first session's live gate, and two gate-on sessions overwrote each other's port/token/script. Groups are now keyed per session (`pi-bridge-gate-<pid>`), shutdown removes only the session's own group, and the next staging sweeps groups whose owning session is dead (found by an external pre-release audit).
- The shared `~/.gemini/config/mcp_config.json` now lands `0600` (dir `0700`). It carries the bridge's shared-secret token and previously landed at the umask default (typically world-readable) (found by an external pre-release audit).
- Bridge tools now register for the stream-json engine. That engine registered nothing: the agy CLI discovers MCP servers from `~/.gemini/config/mcp_config.json`, which the bridge never wrote (only the per-invocation `--add-dir` config existed), and the gap was masked because the daily engine is ACP. The bridge now registers itself there per-pid (`pi-bridge-<pid>`) at session start, sweeps stale entries left by crashed sessions, and unregisters on shutdown. Foreign servers in the shared file are preserved; a corrupt file is refused, never rewritten. Probe-verified live: agy discovers the server and completes tool calls through its native `call_mcp_tool` wrapper.
- Image blocks in tool results now reach the model on the stream-json engine too (they were ACP-only). The engine gate downgraded pixels to a text label over an unverified transport concern; a live probe settled it - the CLI's MCP client delivers tool-result image content, and the model named a two-tone PNG's halves from the tool result alone with no decoders in the frame trail. `read` on an image file now gives agy real pixels on both engines. Stream-json prompt attachments and the late-delivery prompt stay text-only by design.

## [1.4.9] - 2026-09-05

### Added

- Warn toasts in the pi UI: bridge tool failures, stalls, timeouts, process exits, and other warnings surface as native warning notifications the moment they happen, so users see them and can report them. Over SSH or without a UI the same text falls back to stderr. Deliberate aborts, connection exits (the turn's own error block carries real crashes), and `call-tool-fail` (same-instant duplicate of `round-trip-fail`) stay silent.
- Gate B watch in `/agy doctor`: the ACP connection latches the first `session/update` payload that carries usage/token fields, and doctor prints one "acp tokens: AVAILABLE" line when that happens. Silent until then; the day the line appears, wiring real token counts becomes a small mapping job. Auth-style string `"token"` keys inside tool frames cannot trip the latch.

### Fixed

- Esc-abort on the ACP engine no longer dumps the dying server's raw stderr tail (a google3 stack trace) into the transcript. Teardown exits (abort kill, shutdown, idle recycle) are marked expected and never render; a genuine mid-turn crash surfaces as the turn's own clean error block instead. Raw tails still land in the file log for post-mortems.

### Changed

- The ACP engine is now beta. Parity is verified live against RC01 (text streaming, multi-turn resume, bridge tools, effort switching, serialization, abort recovery - see `scripts/parity-live.mjs`), so it graduates from opt-in-experimental to a supported alternative engine. It stays behind `config.engine` for now; the two known RC01 gaps (no usage fields, kill+reload abort) are documented in the README.
- Daily log volume: the default tier now writes ONLY errors, so a regular session costs the disk nothing. Warns live in the UI (see above); `AGY_DEBUG=1` restores the full debug/info/warn/error trail for reproducing a problem. Docs: README debug-logs section, `/agy doctor` hint.
- The tool-priority note now steers agy's native `view_file` (artifact-sandboxed on RC01) to the Pi Bridge file tools (`read`, `ls`, `grep`, `find`, `edit`, `execute`) for any real filesystem path. Observed live: repeated `invalid_args` rejections on `operator/pkg/tmux/client.go` before the model fell back to `edit`.

## [1.4.8] - 2026-09-05

### Added

- Early-ack + poll for long bridge calls. agy's MCP client abandons a `tools/call` request at a flat ~180s (observed twice at exactly 180.000s), so any pi tool that ran longer died with "agy disconnected before the tool result arrived": the 225.7s `AskClaude` peer review that exposed it never reached agy, and agy salvaged its turn without the result. Now a call still running after ~20 seconds settles the HTTP request with a `STILL RUNNING` answer carrying a `callId`, and the new bridge-local `bridge_poll_result` tool returns the result when it lands (or "still running" on the way). pi keeps executing the whole time; fast calls never see any of this. An escalated park re-arms its own timeout to 30 minutes, so human-gated tools (commit previews, permission dialogs) can take as long as the human takes.
- Late tool-result delivery as a backstop: a park that does fail (abort, timeout, recycle) leaves a bounded tombstone, and when the toolResult arrives anyway the provider re-routes it to agy as a new prompt in the same conversation ("Late tool delivery: ...") instead of erroring the turn. A late result that lands while another park still anchors the pass is deferred to the next pass (`late-result-deferred`), never dropped.
- A `progress-token` probe in the bridge server: if agy's requests ever carry `_meta.progressToken`, MCP progress notifications become a testable zero-UX fix for the deadline. The exact-180s signature says it likely never fires; one log line settles it.

### Fixed

- A toolResult whose park already died no longer misclassifies the turn as "No user message to send to agy." That was the second half of the incident, and it turned a recoverable late delivery into a hard error.
- `failAll` (fired on every turn end, OK turns included) no longer marks escalated calls failed: an escalated call outlives its agy turn by design, and the poll handle must not lie about a still-running tool (peer-review blocker).
- `EscalationRegistry` eviction can no longer strand a running call: only settled entries evict, so a saturated cap grows instead of losing an in-flight result.

### Changed

- The tool-priority note now also teaches the poll pattern: long bridge calls answer `STILL RUNNING` + `bridge_poll_result`, and work that is known-long should use `exec_command`'s session output or background agents.
- New daily-log events: `call-tool-escalated`, `poll-tool`, `late-result` (with a `freshConversation` flag), `late-result-deferred`, `progress-token`. Docs: README bridge section, ACP-PROTOCOL-REFERENCE timing table.

## [1.4.7] - 2026-09-05

### Added

- Daily debug log on disk, sorted by day: `~/.pi/extensions-data/estebanforge/pi-antigravity-bridge/logs/<YYYY-MM-DD>.ndjson`, one JSON record per line, 14-day retention. Built for support: when something breaks, the last days' files replay the failure (engine, session, bridge call, error) without reproducing it. Both engines and everything around them feed it: turn start/outcome with error text, driver failures (stall, abort, timeout, nonzero exit), ACP session load/new and connection exits, bridge tool calls and round-trip failures, AskAntigravity runs, `/agy` commands, ACP setup/self-heal/auth, and the login URL (query string stripped). Secret-shaped values (tokens, API keys, credentials, header blocks) are redacted; prompt text, tool arguments, and tool output never land in the log; an unwritable directory is skipped silently and retried. `/agy doctor` prints the directory.
- Two verbosity tiers keep the disk cost negligible: by default only the info/warn/error skeleton is written (a handful of records per turn). `AGY_DEBUG=1` (or `true`/`on`) restores the full per-event trail: spawn/exit, session load/new, unparks, recycle causes, raw bridge chatter. Turn it on to reproduce, then off.
- Pre-dispatch turn errors now reach the log (previously they only surfaced as a one-line pi error and were lost): driver start failures, stray tool results with no active turn, the ACP plan-mode refusal, and a miswired extension.
- The engine capabilities comparison table in the README: 20 rows comparing `stream-json` vs `acp` (thinking text, token usage, image/audio input, plan mode, slash-command handling, model/effort switching, process lifecycle, session resume, abort, bridge routing, edit diffs, permissions, digest and system-prompt delivery, auth, wire protocol, doctor diagnostics), peer-reviewed against the code and the live probes.

### Changed

- `/agy doctor` prints the log directory with a hint to attach recent days' files when reporting issues.
- README, architecture module map, and the regression-test list document the logger, its support flow, and the `AGY_DEBUG` gate.

## [1.4.6] - 2026-09-04

### Added

- Tool-priority note in the system prompt block (`systemPrompt` setting, on by default): agy runs embedded in pi, so its native interactive tools (the live example was `ask_question` vs the bridge's `ask_user_question`) never reach the user. The note tells agy to always prefer the Pi Bridge tool when one covers the same purpose. The old preamble sentence that allowed "your own tools or the pi tool bridge" is gone, since that ambiguity was the cause.

### Fixed

- `/agy auth` reports a distinct failure instead of a false "Signed in." when the server accepts the sign-in but `acp_token.json` never appears within the 5 s post-authenticate grace window (peer-review find; the poll result was never read).
- Test-infra: the fake ACP server's request log was lost on SIGTERM (buffered write stream + Gate D teardown), which flaked the Gate D abort test ~1-in-3 suite runs; the log now appends synchronously.

### Changed

- The sign-in URL toast fences the URL with blank lines so it stays readable and copyable next to the ssh port-forward hint.

## [1.4.5] - 2026-09-04

### Added

- Tool-priority note in the system prompt block (`systemPrompt` setting, on by default): agy runs embedded in pi, so its native interactive tools (the live example was `ask_question` vs the bridge's `ask_user_question`) never reach the user. The note tells agy to always prefer the Pi Bridge tool when one covers the same purpose. The old preamble sentence that allowed "your own tools or the pi tool bridge" is gone, since that ambiguity was the cause.

- `/agy auth` subcommand: runs the antigravity-acp sign-in on demand (spawns the server, sends `authenticate`, waits for the browser round-trip to complete; minutes-scale). Signing in no longer rides the first Antigravity message, and both login-pending moments now point at `/agy auth`. The sign-in URL toast (and its ssh port-forward hint) fires during `/agy auth` exactly as it does during turns, and a second concurrent `/agy auth` fails fast instead of racing the token write.

### Changed

- `/agy acp-auth` renamed to `/agy auth-manual` (no alias): it prints the manual credential setup for those who want it. Auth-error remediation, MANUAL_SETUP, README, and docs now point at `/agy auth` / `/agy auth-manual`, and the stale first-message login wording is gone from the manual steps.

## [1.4.4] - 2026-09-04

### Added

- The Google sign-in URL now surfaces in pi. The ACP server hands the OAuth URL only to the browser-open call (nothing on stdout/stderr, headless or not), so a `BROWSER` wrapper script records the URL and forwards to the real opener; the connection watches the record file and logs it as an `auth-url` event. The extension toasts it at warning level with the ssh port-forward command for the redirect port, so logins work from SSH sessions on remote machines; local users keep the automatic browser open and get the URL as a fallback. An existing `BROWSER` setting is chained, not replaced.

### Fixed

- ACP login pending was reported only at the moment setup wrote `settings.json`, so after the restart, with `settings.json` in place but the browser login never completed, every check went silent: no toast, no hint, while the first ACP message had no token to use. `needsLogin` now tracks the token file (stat only, never read): `oauth-personal` without `acp_token.json` is login-pending, so the switch-time toast, the picker, and the `session_start` self-heal keep saying so on every start until the login is done.

### Changed

- Engine switching is command-only now: `/agy engine stream-json|acp`. The bare-`/agy` settings picker no longer carries an Engine row (nor the post-save setup run), so the switch surface cannot be hit accidentally; `/agy engine acp` keeps the self-service setup (binary + auth) and the login warning. The picker's plan+acp (RC01) guard stays in a narrower form: the mode row alone can still produce `plan` while the engine is `acp`.
- ACP login-pending messages rewritten for end users: what happens (the server opens the Google sign-in page in your browser on the first Antigravity message), when (after the restart or immediately, per moment), and which account (your Antigravity subscription, the same Google account as the `agy` CLI). No URL to open manually. All remaining moments (engine switch, session start) now toast at warning level so the pending action stands out.
- The "Turn engine" wording became "Engine" in the README env table, the config comment, and the architecture doc heading; the picker row itself is gone (engine switching is command-only, see above).

## [1.4.3] - 2026-09-04

### Added

- AskAntigravity tool toggle: `/agy ask on|off`, an "AskAntigravity tool" row in the bare-`/agy` picker, and the `askTool` config key (env `AGY_ASK_TOOL`). Default on; `off` skips registering the AskAntigravity one-shot delegation tool entirely, for users who want only the provider and its models and no delegation tool in the model's window context. When the separate pi-ask-antigravity package is also installed, `off` means no delegation tool from either package (no fallback). Takes effect on the next pi start (or /reload); `/agy status` shows the state.

### Changed
### Changed

- The bare-`/agy` settings picker gains a Turn engine row (`stream-json`/`acp`). Saving `acp` persists the switch, then runs the same self-service setup as `/agy engine acp` (binary install + auth bootstrap, `acp.bin` updated). The plan+acp RC01 guard now evaluates the effective engine AND mode after the save, so a config already in `plan` plus a fresh `acp` pick is refused instead of persisting an invalid combination (peer-review find).
- "Tool default model/thinking" renamed to "AskAntigravity model/thinking" across the picker, `/agy status`, and toasts; descriptions and README now state the values are fallbacks that callers may override per call.
- All ACP login-pending messages share one wording that names the antigravity-acp server and its place in Google's Antigravity suite (agy desktop, agy editor, agy cli, agy acp), and clarifies the login: same Google account as the agy CLI, separate login with its own token file.

## [1.4.2] - 2026-09-04

### Changed

- `bridgeTools` now defaults to `all` (every registered non-builtin pi tool) instead of `mcp`. The `mcp` surface filters to pi-mcp-adapter tools and serves an empty catalog on installs without that adapter, which left the bridge registered but tool-less from the model's point of view. `none` still opts out entirely; explicit `"bridgeTools": "mcp"` in an existing config keeps pinning the narrow surface.
- Skill discovery now mirrors pi's directory-based scan (docs/skills.md): global `~/.pi/agent/skills` AND `~/.agents/skills`, project `.pi/skills` plus `.agents/skills` in cwd and ancestors up to the git root (project dirs only when pi has trusted the project, same gate pi applies), recursive SKILL.md discovery with grouping folders, per-style root/`.md` rules, hidden entries skipped, and description-less skills dropped. Pi's other skill sources (`skills` settings array, `package.json`, `--skill`) are not mirrored. Previously only one flat level of two directories was scanned, and `~/.agents/skills` (where pi actually reads most skills) was missing entirely, so `activate_skill` never appeared.
- `/agy` now exposes the full runtime config surface: new `/agy bridge all|mcp|none` (which pi tools the MCP bridge hands to agy) and `/agy acp-bin <path|auto>` (target a specific ACP server binary; applies on the next ACP turn), plus Bridge tools, Context digest, and System prompt rows in the bare `/agy` settings picker. Usage strings and `/agy status` list every knob.

## [1.4.1] - 2026-09-04

### Added

- Self-service ACP setup (`src/acp/setup.ts`): `/agy engine acp` now prepares the whole engine instead of printing instructions. It installs the official server binary from the antigravity-acp registry entry (`agentclientprotocol/registry`) into the pinned layout `~/.local/opt/agy-acp/<build>/` with a `current` symlink and the zip sha256 recorded (no upstream checksums exist; plan §12), points `acp.bin` at it, and prepares the login: `oauth-personal` by default, which is the user's own Antigravity subscription (the same Google account and plan as the `agy` CLI; the server opens the browser on the first ACP message, tokens persist). Credential values are never read or written (`acp_token.json` is only stat()ed); `gemini-api-key` stays a manual headless option, never the default. A `session_start` self-heal repeats the check silently when everything is ready and surfaces the manual steps only on failure; `AcpDriverOptions.bin` accepts a resolver so a mid-session install is picked up by the next turn without a restart; `/agy doctor` shows binary source and auth type. Tests inject the registry, archive, and unpacker, so the suite stays offline.

### Fixed

- Stream-json frames split across pipe chunks are now reassembled instead of dropped: `AgyDriver` buffers the trailing partial stdout line (the scheme `JsonRpcSession.feed` already used on the ACP engine). Previously a large `tool` frame or the `result` frame split by a pipe boundary was lost whole, which could turn a successful turn into a bogus "agy exited with status 0" error. Regression test drives a fake agy whose reply is deliberately split mid-line.
- Both drivers attach an `'error'` listener on the child's stdin: an async pipe failure (EPIPE when agy/the ACP server dies mid-write) now fails the turn (ACP: tears the connection down) instead of escaping as an uncaught exception that kills the whole pi process.
- ACP permission answering is fail-closed: `session/request_permission` selects the first reject option unless the turn runs with `skipPermissions`. Previously every request was auto-approved regardless of the `permissions` setting shown by `/agy status`. The unsupported `engine=acp` + `mode=plan` combination is now refused at `/agy engine`, `/agy mode`, and the settings picker, and fails the turn with a visible error instead of silently running non-plan (ACP has no review-only mode in RC01).
- Startup-log fix hardening: four genuine ACP failure events (`session-load-failed-creating-fresh`, `connection-exited`, `cancel-failed`, `unsupported-server-request`) surface again; the dead MCP entries (`capability-missing`, `self-patch-error`) are gone; `call-tool-fail` no longer toasts for the routine fail-all on turn end / session shutdown.
- Startup log leaks: the ACP driver log sink now forwards only genuine failures (`start-failed`, `spawn-error`, `parse-error`, `write-failed`, `mode-apply-failed`, `timeout`, `stall`, `auth-required`) to stderr; routine lifecycle (`driver-created`, spawn, session new/load) stays in the `#lifecycle` ring buffer under `/agy doctor`. The MCP bridge logger no longer toasts (or headless-stderr-logs) normal startup/teardown events (`listening`, `bridge-config-written`, `bridge-config-removed`, `closed`); only failures surface, as warning toasts. The stream-json engine already had no terminal sink.

## [1.4.0] - 2026-09-04

### Added

- The official-server ACP engine as a second turn engine behind `config.engine` (env `AGY_ENGINE`, `/agy engine acp|stream-json`), default off: the tested stream-json engine stays default until upstream ships usage fields. New modules: `src/acp/jsonrpc.ts` (NDJSON JSON-RPC session with line buffering - stdio chunks are not newline-aligned), `src/acp/connection.ts` (initialize, session/new and load, config options, in-connection auto permissions, cancel probing), `src/acp/events.ts` (update mapping), `src/acp/driver.ts` (AcpDriver over the shared `TurnDriver` contract in `src/driver-types.ts`). Sessions are engine-scoped (`sid:<id>@acp`) so switching engines never crosses conversations.
- `/agy engine acp|stream-json` command and `/agy acp-auth` (one-time credential setup for the ACP server, which keeps its own auth state). `/agy doctor` is engine-aware.
- `scripts/smoke-acp.mjs` (live ACP smoke), `scripts/smoke-acp-bridge.mjs` (live Gate F bridge e2e), `scripts/parity-live.mjs` (live parity run: 7 scenarios through BOTH engines). All quota-gated via `AGY_ACP_LIVE=1`.
- `docs/ACP-ADOPTION-PLAN.md` (adoption plan, gates, progress tracking) and `docs/ACP-PROTOCOL-REFERENCE.md` (captured wire shapes of the ACP server).
- Image prompt support on the ACP engine: pi image attachments ride as typed content blocks (`DriverTurnRequest.images`, forwarded by `connection.prompt` ahead of the text block). Models advertise `input: ["text","image"]` only when the engine is `acp` (read at extension load; engine switches require a restart), so the text-only legacy CLI never offers an attach button it cannot honor. Verified live: a 64x64 two-tone PNG answered correctly through the full driver stack (`scripts/smoke-acp-image.mjs`, quota-gated) and in the phase-2 probe (`scripts/probe-acp-phase2.mjs`).
- `scripts/probe-acp-phase2.mjs`: live probe capturing thought-chunk sparsity, image end-to-end, full tool_call/tool_call_update frames, and the `/plan` command flow (raw frames in `probe-logs/`).

### Changed

- `McpServerHandle` exposes the shared-secret token (`token`), and `TOKEN_HEADER` is exported: engines other than the stream-json discovery file need the header to reach the bridge (the ACP registration was silently sending no header and would have been 403'd).
- Driver exit handling is connection-scoped in `AcpDriver`: a killed connection's late exit (the current ACP build intercepts SIGTERM and can outlive its replacement) no longer clobbers the live connection or fails the recovery turn.
- `tool_call_update` display: the completed call's output now prefers the `content[]` text over `rawOutput`, which the server fills with a display title ("Call bridge_echo") rather than the result. The result itself reaches the model out-of-band; only the activity display was wrong.
- Tool-frame mapping fixes from the phase-2 probe: MCP `rawInput` args unwrap the `arguments` envelope, and the tool name prefers `_meta.mcp.tool` over the "<server>_<tool>" title.
- Gate C consolidation on the ACP engine: `native-tools.ts` re-exec and `WrapperReplay` parking are retired for ACP turns (tool steps render as thinking labels; `bridge_call` round-trips unaffected); ACP-native edit diffs from `tool_call` `content[]` render directly into the thinking stream via the new in-memory `formatInlineDiff` (same line-numbered format, zero git subprocesses). The git-sourced `diff-render.ts` path remains solely for the `stream-json` engine.
- G1 digest delivery split by engine: on ACP the digest ships as a native `embeddedContext` resource block in the prompt array (`promptCapabilities.embeddedContext` verified live: a resource block with a secret word was read and answered correctly); `stream-json` keeps the inline text default.
- `/agy doctor` (ACP): shows server reconnects (connections beyond the first = Gate D kills + replacements) and the handshake `agentInfo` name/title next to the server version.

### Fixed

- `tool_call_update` failed frames whose `rawOutput` matches the RC01
  approved-but-never-executed sentinel are dropped instead of rendering as a
  bogus tool error next to a successful edit (run 6, finding 7).
- `AcpDriver` kills a leaked server process when the initialize handshake
  fails (spawn succeeded, init timed out) - the detached process would
  otherwise outlive pi.
- `AcpDriver` snapshot prefers the active session id over the last settled
  one, so `/agy doctor` during a live turn shows the correct session.
- Text dedupe guard: the cumulative-mode flip now requires a respectable
  accumulation (32+ chars), and a cumulative frame that stops extending the
  accumulator falls back to append mode - a short markdown opener (`**`,
  `#`) followed by an ordinary delta no longer corrupts the remaining output
  (round-7 review, applies to both engines).

- No usage fields anywhere: token display shows zero (Gate B; the stream-json engine stays default until upstream ships usage).
- No `session/cancel` (-32601): abort tears the connection down and reloads on the next turn; `cancelSupported` is probed once and shown in `/agy doctor`.
- `tool_call` activity output shows the server's display string, not the MCP result content (the model receives the result out-of-band; only the activity display lacks it).
- `agent_thought_chunk` is sparse on RC01 (a step-by-step prompt produced zero; reasoning ships as plain message text). The thinking pipeline handles deltas when they occur.
- ACP has NO review-only mode: the three modes are permission modes only, and the server-intercepted `/plan` command writes its artifact under auto policy. Plan delegations keep the legacy `agy -p --mode plan` path (committed exception).

## [1.3.3] - 2026-09-01

### Added

- pi system prompt injection (G10): pi's composed system prompt - operating instructions plus the global agent-dir `AGENTS.md` and ancestor `AGENTS.md`/`CLAUDE.md` files - is prepended as a delimited block to the first prompt of each NEW agy conversation. agy has no system-prompt flag, so the prompt text is the only delivery path; the block is sent once per conversation and stays byte-identical afterwards, so agy's server-side prompt cache keeps hitting (unlike the per-turn G1 digest, which stays off by default for that reason). On by default (`config.systemPrompt`, `AGY_SYSTEM_PROMPT`, `/agy system-prompt on|off`); existing conversations keep the version they started with.

## [1.3.2] - 2026-09-01

### Removed

- The `legacy-sqlite` fallback engine: `src/runner.ts`, `src/poller.ts`, `src/protobuf.ts`, the `run-agy` and `decode-db` scripts, and the `engine` config key / `AGY_ENGINE` env var. agy 1.1.18 changed step-row storage to a two-phase write (a placeholder row first, grown in place later); the polling engine read each row once as an empty placeholder and never re-read it, so turns completed with the full reply in the database and zero text in pi (issue #1). The engine decoded an undocumented storage format, so every agy storage change risked repeating that failure silently. The stream-json engine shares none of that code path; verified live against agy 1.1.18-era storage (1.1.23 installed). A stale `engine` value in an existing `config.json` is ignored.
  Reported by @imatimba in #1. Thanks for the exact repro and the root-cause analysis; the report drove this removal.

### Changed

- `scripts/test-provider.ts` wires the stream-json driver explicitly (it exercised the legacy path implicitly before).
- `tests/provider-streaming.test.ts` covers effort mapping against a fake driver. The legacy event-mapping tests died with the engine; stream-json event coverage lives in `tests/stream-roundtrip.test.ts`.

## [1.3.1] - 2026-08-31

### Changed

- Docs-only release. README and package description now describe the 1.3.0 reality: `stream-json` engine as default, no-patch tool bridge, `/agy doctor` + `/agy patch-cleanup`, live token usage. The 1.3.0 tarball shipped the pre-rewrite README, so npm and the pi.dev package gallery still showed the patch-era docs; this republish refreshes the registry metadata.


## [1.3.0] - 2026-08-31

### Added

- Stream-json engine: one persistent `agy --input-format stream-json` process per provider; conversation binding from the `init` event (no more SQLite snapshot diffing), native tool-step events (no protobuf decoding), and token usage mapped onto pi's usage when agy reports it. `AGY_ENGINE=legacy-sqlite` keeps the old engine for one release.
- No-patch MCP tool bridge: bridge calls park in a round-trip store; the provider emits them as real pi `toolUse` turns, pi executes with native cards/permissions/hooks, and the toolResult completes the parked MCP response on the next stream call. `bridgeTools` config selects the surface: `none` / `mcp` (default) / `all`.
- Native re-execution of agy read-only tools as real pi builtins (native cards, live output).
- Display-only `antigravity` wrapper tool: mutating agy steps land as real toolCall/toolResult pairs via recorded-output replay.
- Skills bridge: `activate_skill` tool exposing the pi Agent Skills catalog to agy, answered by the bridge directly.
- `/agy doctor`: engine, bridge, driver counters, and lifecycle tail, zero tokens.
- Legacy patch cleanup: `src/patch-cleanup.ts` detects a leftover invokeTool patch, one-time notice on session start, and `/agy patch-cleanup` restores the original files from the versioned backup.

### Changed

- The MCP tool bridge no longer patches pi. The `pi.invokeTool` round-trip is replaced by the provider-owned park/emit/resolve flow above.

### Fixed

- Live stream-json protocol shapes against real agy: terminal status is `SUCCESS` (not `OK`) and agent text arrives as `text_delta`. The first burn-in turn failed on both; both are pinned by a regression test.
- Native re-exec tool calls include the `reasoning` argument pi requires on read/edit-class builtins; without it pi rejected every native `read` card at validation.
- Peer-review round 2 (engine): parked bridge calls suspend the stdout idle timer (a >5-minute permission prompt no longer kills the turn); turn lifetimes are serialized (a second `run()` can no longer orphan an open turn); the cumulative-text guard points the right direction; a settled turn fails round-trips parked against it.
- Peer-review round 2 (cleanup): backup selection prefers an exact version match over newest-by-mtime (stacked multi-version backups made legitimate restores refuse); `WrapperReplay` entries are single-use (no unbounded growth, no enumerable stale outputs); `rt`-kind round-trips are removed on turn death; the one-time leftover-patch notice is headless-safe (`ctx.hasUI` gate with stderr fallback) and set after surfacing, not before.

### Removed

- `pi.invokeTool` patch: `src/patcher.ts`, the load-time consent prompt, `/agy patch` subcommands, `docs/PI-INVOKETOOL-PATCH.md`, and the `invokeToolPatchDeclined` config flag.


## [1.2.6] - 2026-08-28

### Changed

- **Offline fallback Flash bumped to Gemini 3.7.** `FALLBACK_MODELS`
  (served only when `agy models` fails or is unauthenticated at load) now
  offers `gemini-3.7-flash` instead of `gemini-3.6-flash`. Live discovery
  always overrides the fallback, so this only affects the picker when agy
  is missing or broken.

## [1.2.5] - 2026-08-24

### Fixed

- **Patch updated for pi 0.84.3's bundled runtime.** Two upstream changes
  broke the `pi.invokeTool` patch. First, the `core/extensions/loader.js`
  facade was refactored (`runtime.assertActive()` became a local
  `assertActive()` guard), so the sixth site no longer matched and the
  two-phase apply aborted (fail-closed, no files written). Second, pi's `bin`
  now launches `dist/bundle/cli.js`, a bundled runtime with its own embedded
  core, so patching `dist/core/` could never affect a running pi. The patcher
  now also replaces `dist/bundle/cli.js` with a shim that loads the modular
  `dist/cli.js`, making the six sites live again; `findPiRoot` understands
  the `dist/bundle` argv layout. Tradeoff: pi starts via the modular runtime
  (the bundle's faster startup is forfeited while the patch is applied).
  After upgrading, re-apply via `/agy patch apply` and fully restart pi.
- **Patcher hardening (peer-reviewed).** Atomic writes now preserve the
  destination's permission bits. Without this, every apply stripped the
  execute bit from `dist/bundle/cli.js` (pi's bin target) and broke the `pi`
  command. The entry redirect is never written after any write error, so a
  failed run can no longer silently switch pi to the modular runtime. Backups
  copy forward from the previous same-version backup, so a repair run after a
  partial patch keeps backups complete and restore still reverts the entry
  redirect; an already-redirected entry with no surviving original now warns
  loudly instead of failing silently later.

## [1.2.4] - 2026-08-13

### Added

- **Model, thinking tier, and mode shown next to the tool name.** The
  `AskAntigravity` tool now renders
  `AskAntigravity [model=gemini-3.6-flash, thinking=high]` with a prompt
  preview while a delegation runs, plus a tidy result row
  (`✓ AskAntigravity 12.3s`) with an expandable body. Built on pi's
  `renderCall`/`renderResult` hooks; the values shown are the resolved
  config defaults (model alias + tier), not just the args the caller passed.
  `AgyDetails` gained a `thinking` field.
- **Opt-in full-context delegation (`includeContext`).** New boolean param
  (default `false`, isolated one-shot unchanged). When `true`, the current pi
  conversation is exported as resolved markdown to
  `~/.pi/extensions-data/estebanforge/pi-antigravity-bridge/` and the prompt
  tells agy to read it first. The run passes `--add-dir` for that folder so
  the sandbox can read it; the temp file is removed after the run.

## [1.2.3] - 2026-08-10

### Fixed

- **Model parsing now handles agy's real two-column output.** `agy models`
  prints `<slug>  <display label>` per line, and `--model` accepts only the
  slug. `entriesFromRaw` (provider path) applied its slug regex to the whole
  line, so every real line was rejected and the provider always fell back to
  the hardcoded catalog; it now splits column 1 and requires a hyphen, which
  also drops banner words split out of column 1. The AskAntigravity resolver
  swallowed slug + label into `--model`, which agy rejected; it now returns a
  `{model, effort?}` shape that sends Gemini-family bases' base slug to
  `--model` and their tier to `--effort`, while fixed-thinking families
  (Claude, GPT-OSS) keep the exact slug with no `--effort` (agy rejects it for
  them). Matches the provider's collapse + clamping path. Tests rewritten to
  the verified live `agy models` fixture.

## [1.1.2] - 2026-08-10

### Fixed

- **MCP bridge startup messages no longer pin above the input.** pi's TUI
captures extension stderr and pins it above the editor for the whole session,
which left the `[antigravity-bridge mcp] bridge-config-written` and
`listening` lines stuck on screen. The lifecycle logger now routes through
`ctx.ui.notify` (an ephemeral toast that fades); headless print/json modes
fall back to stderr. Error and diagnostic events use the same channel, so
they no longer pin either.

## [1.1.1] - 2026-08-06

### Changed
- **Dependencies updated.** Raised the `pi-coding-agent`, `pi-ai`, `pi-tui` dev pins to `^0.84.0`. Audited against the pi v0.84.0 breaking changes; the custom `streamSimple` provider still matches pi-ai 0.84.0's stream-event contract, and `tsc --noEmit` passes.

## [1.1.0] - 2026-07-31

### Added

- **Full agy catalog in the picker, grouped like agy's own.** Gemini models
  collapse to base entries (gemini-3.6-flash, gemini-3.1-pro) with a
  thinking-effort toggle; Claude (Sonnet/Opus) and GPT-OSS appear as fixed
  entries with no toggle, since their thinking cannot be changed. The earlier
  Gemini-only filter is gone. Google's Antigravity subscription bills all of
  these through agy, so routing Claude here uses the agy quota you already pay
  for (if you also run pi-claude-bridge you will simply see two Claude
  entries).
- **Reasoning-effort bridging (`agy --effort`).** For an effort-driven Gemini
  base, pi's thinking-effort toggle drives agy's `--effort` (agy 1.1.5+), and
  the toggle only offers the tiers that base actually accepts (Flash:
  low/medium/high; Pro: low/high), so it can never request a tier agy rejects.
  The level is clamped to the base's supported tiers and always passed (a base
  slug is invalid on its own). Fixed models never receive `--effort` (agy
  rejects it for them). Behavior verified by local experiments against agy
  1.1.9.

### Changed

- **Breaking: Gemini model ids changed shape.** Effort is no longer part of the
  model id (`antigravity/gemini-3-6-flash-medium` →
  `antigravity/gemini-3-6-flash`); it is now chosen via pi's thinking-effort
  toggle. A persisted default model, a `--model antigravity/...` flag, or a
  scoped-model pattern set before upgrading will need re-selection.
  Claude/GPT-OSS ids keep their qualified shape (e.g.
  `antigravity/claude-sonnet-4-6`).
- **Requires agy >= 1.1.5.** Base slugs and the `--effort` flag landed there;
  older agy rejects every Gemini entry with a flag error.

### Fixed

- **AskAntigravity model resolution** now parses agy's stable-slug catalog
  (`gemini-3.6-flash-high`, `claude-sonnet-4-6`) instead of the legacy human
  names. The `sonnet`/`opus`/`gpt-oss` aliases and the `/agy thinking` tier had
  silently resolved to invalid `--model` values since agy switched to slugs;
  they now resolve to exact valid slugs.

## [1.0.0] - 2026-07-29

First release. A streaming Gemini model provider for pi, built on Google's
`agy` CLI, plus an MCP tool bridge that lets agy use pi's installed tools
(memory, codegraph, Slack, Asana, web, peer delegation, etc.) instead of its
own. Registers `antigravity/*` models in pi's `/model` picker and streams
responses by polling the SQLite database agy writes and decoding its
protobuf step payloads. No generated protobuf code, no native SQLite
dependency.

### Added

#### Streaming provider

- **Gemini provider for pi.** `antigravity/gemini-*` models appear in pi's
  `/model` picker, discovered live from `agy models` (with a fallback catalog
  when discovery fails). Picking one routes each turn through the provider.
- **Real streaming.** A concurrent poll loop (250ms, `PRAGMA data_version`
  coalescing) reads agy's conversation DB while agy is still running, so text
  and tool activity arrive during the turn, not replayed at exit. Three
  trailing polls catch the final flush; abort skips them for prompt cancel.
- **Hand-rolled protobuf decoder** for agy's `step_payload` blobs: agent text
  at field 20.1, tool calls at field 5.4 (name@2/9, input@3), title at 30.4.
  Field numbers verified against real agy 1.1.7 databases and cross-checked
  against the shindgew/agy-acp and shubzkothekar/antigravity-acp decoders.
  Unknown fields are skipped per protobuf wire rules.
- **Multi-turn conversations.** A pi session is bound to an agy conversation
  id (persisted at `~/.pi/agent/antigravity-bridge/sessions.json`) and
  resumed via `--conversation <id>`. agy keeps its own history; only the latest
  user message is sent each turn. Atomic, dirty-key-merged writes survive
  concurrent pi processes.
- **`/agy` slash command** with status, an interactive picker (mode,
  permissions), and direct subcommands. Settings persist to
  `~/.pi/agent/antigravity-bridge/config.json`.
- **Configurable execution mode** (`accept-edits` default, or `plan`) and
  permissions, overridable by `AGY_MODE` /
  `AGY_SKIP_PERMISSIONS` env vars.
- **`--dangerously-skip-permissions` passed by default.** Technically
  required: `accept-edits` auto-approves file edits but not shell commands,
  so a `run_command` would otherwise hang on an unanswerable `y/n` prompt in
  non-interactive `-p` mode (upstream google-antigravity/antigravity-cli#318).
  Consistent with pi's own no-confirmation-gate design.
- **Conversation-id discovery** by snapshot/diff of agy's conversations dir
  (agy `-p` never prints the id). Refuses to bind on ambiguity.
- **Tool-activity visibility.** agy's closed tool loop surfaces in pi's
  thinking panel as `[agy tool: <name>]`. agy edits/commands land on disk;
  pi's tools never fire (architectural wall, documented).
- **Cross-turn context continuity.** agy keeps its own history, but it now
  also receives pi-side context it wasn't spawned for (compaction summaries,
  turns from other providers or pi's own tools) as a brief digest with the
  prompt each turn, so multi-turn work and provider switches stay coherent.
- **Edit diffs in the thinking stream.** When agy writes a file, pi's thinking
  panel shows a line-numbered diff of the change as it lands. Works across
  nested repos, submodules, and multi-repo workspaces; degrades cleanly for
  binary, off-repo, or unchanged files.
- **Tests.** Unit tests for the protobuf decoder; a
  deterministic fake-agy test that asserts events stream during the run and
  that abort returns promptly (guards the "provider did not actually stream"
  regression class).

#### MCP tool bridge (agy -> pi tools)

- **`AskAntigravity` tool** is now provided by this extension (ported from
  `pi-ask-antigravity` v1.1.0). The bridge ships BOTH the streaming
  antigravity provider AND the one-shot delegation tool - the same combined
  shape as `pi-claude-bridge`. Model aliases (flash/pro/gemini, tier/version
  qualifiers), one-shot vs continued-conversation modes, and the `mode`/
  `digest` params are all preserved.
- **Cross-extension clash avoidance.** When both this bridge and
  `pi-ask-antigravity` are installed, the bridge wins and
  `pi-ask-antigravity` silently registers nothing (it detects the bridge via
  package resolution, order-independent). The `AskAntigravity` tool is never
  duplicated.
- **`/agy` gains `model` and `thinking` subcommands + picker rows** for the
  tool's defaults (alias flash/pro/gemini; tier low/medium/high). Persisted
  alongside the provider settings in `config.json`.
- **MCP tool bridge.** agy runs as pi's Gemini provider; the bridge exposes
  pi's installed tools to agy over a Streamable HTTP MCP server so agy can
  call them (memory, codegraph, Slack, Asana, web, peer delegation, etc.)
  instead of doing the work itself. Per-pid config directory at
  `~/.pi/agent/antigravity-bridge/agy-mcp-<pid>/`, written into agy's
  `--add-dir` path so agy reads `.agents/mcp_config.json` from there.
  Global agy config is never touched.
- **Capability gate.** The bridge checks for `pi.invokeTool` at startup and
  silently no-ops the MCP server if the patch is absent (clean pi reinstall
  drops the patch; bridge still runs as a provider).
- **Tool filtering.** Builtin tools that agy already has natively (read,
  write, edit, bash, ls, grep, find) are filtered out so agy does not double
  up on its own equivalents; `AskAntigravity` is filtered to avoid recursion.
  Every other registered tool is exposed.
- **Security.** Shared-secret `x-bridge-token` header, request body size cap,
  per-call `AbortController` so agy can cancel in-flight tool calls, full
  request handler `try/catch`, rawHeaders rewrite for Hono's protocol clamp.

#### Documentation

- `docs/ARCHITECTURE.md` - bridge design and per-pid config layout.
- `docs/DEVELOPMENT.md` - how to run tests, rebuild, and iterate.
- `docs/PI-INVOKETOOL-PATCH.md` - the local patch to pi's dist that the
  bridge depends on.
- `docs/PI-BRIDGE-GAPS.md` - capability gaps, as actionable tasks (G1-G10).
  G1 (conversation history) and G8 (edit diffs) are closed via no-patch,
  provider/decode-side work; the rest (streaming progress, UI primitives,
  MCP-server double-exposure, etc.) remain open, triaged by effort and payoff.

### Fixed

- **Protocol-version clamp for the MCP bridge.** agy negotiates a protocol
  version newer than the SDK this bridge ships: `@modelcontextprotocol/sdk`
  1.29.0 tops out at `2025-11-25`, but agy sends `2026-07-28`. `initialize` is
  exempt from the transport's header check and the SDK downgrades its body
  version itself, yet every follow-up (`tools/list`, `tools/call`,
  `notifications/initialized`) is validated against the `MCP-Protocol-Version`
  header and rejected with `400 Bad Request: Unsupported protocol version`,
  surfaced as a `transport-error` on every turn. The bridge now rewrites any
  unsupported header value to `LATEST_PROTOCOL_VERSION` before the transport
  sees it. The server is stateless (a fresh transport per request), so it
  cannot track the negotiated version across requests; clamping to LATEST is
  the correct downgrade. Hono's Node->Web conversion reads `req.rawHeaders`,
  not the parsed `req.headers` object, so the value is rewritten in the raw
  array (and mirrored on `req.headers` for other readers).
