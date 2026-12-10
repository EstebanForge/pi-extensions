# Changelog

All notable changes to this project will be documented in this file.

## [1.1.3] - 2026-12-10

### Fixed

- Detach `claude --version` probe on POSIX (`detached: true`, `windowsHide: true`, and process-group `SIGKILL` on watchdog timeout) so child terminal probes cannot open `/dev/tty` and race pi's stdin reader (issue #51).

## [1.1.2] - 2026-11-10

### Added

- **The AskClaude defaults dialog reports blocked-on-user-input while open.** Pi 1.5.1 lets overlay dialogs declare a blocked program status (OSC 7501); the dialog now passes it, so terminal automation watching the session sees pi waiting on input instead of idle. Pi dependency floor moved to ^1.5.1.

### Fixed
- Windows: the `claude --version` availability probe now resolves the binary like the shared runner does (native `.exe`/`.com` on `PATH`, explicit `CLAUDE_BIN` paths honored, npm shims reported as unavailable instead of a cryptic spawn failure), and every run kills its process tree via `taskkill` instead of POSIX group signals that never fire on Windows.

## [1.1.1] - 2026-11-02

### Fixed
- The tool result expand hint now comes from the render context pi injects (`context.keyHint`) instead of the package import. pi 1.5 blinds an imported `keyHint` to the host keybindings (app.* ids format as ""), so the hint rendered as "to expand" with no key. Peer floor moves to `^1.5.0` accordingly.

## [1.1.0] - 2026-10-12

### Changed
- `/claude` settings now render on the shared `@estebanforge/pi-tui-dialogs` framed dialog kit instead of the bare pi-tui `SettingsList`: bordered rows, a help panel per setting, type-to-search, and the config file path under the title. Same four rows, same stage-then-save-on-close behavior.

## [1.0.6] - 2026-10-12

### Changed

- Default `timeoutMinutes` is now 30 (was 10). Delegations carry feedback, research, review, and analysis work that legitimately runs long; a short default kills the run mid-task and the caller re-pays the whole prompt at a higher timeout. Callers still override per call, lower or higher.

## [1.0.5] - 2026-10-10

### Added

- Peer prompts now carry a `[TIME BUDGET]` notice matching the resolved timeout (default 10 minutes), so the spawned agent can pace toward a complete final answer instead of being killed mid-run with its work lost. `timeoutMinutes` values that cannot arm a real timer (non-positive, non-finite, above the 35791-minute ceiling) are rejected with a clear error instead of arming an instant-kill watchdog.

### Fixed

- The project config directory follows pi's `CONFIG_DIR_NAME` again instead of a hardcoded `.pi`, matching the pre-refactor path helper on rebranded distributions.

- Project-scope config files resolve under `.pi/` again (`<project>/.pi/ask-*.json`): the shared-layer refactor passed the workspace root where the shared primitive expects the directory containing the file, so project configs would have been read from and written to the workspace root. Restores pre-refactor behavior.

### Changed

- **Internal dedup onto `pi-ask-shared` (behavior-preserving).** Config load/save now composes the shared layered-config primitives (same paths, same project-shadow routing, same atomic write); the spawn lifecycle (detached process group, SIGTERM→SIGKILL grace, watchdog, abort, settle-on-close) now runs through the shared `runProcess`; the claude argv builder, stream-json event grammar, status-line vocabulary, and stderr noise filter moved to the shared peer adapter (`peers/claude.ts`) where pi-peer-review consults will reuse them. No user-facing behavior change: prompts still travel via stdin, session capture and resume rules are identical, and the full test suite passes unchanged.

## [1.0.4] - 2026-10-07

### Added

- **Background runs (`background`, opt-in, default blocking).** The tool can run detached: it returns a `runId` at once, the calling agent keeps working, and the full answer arrives later as a conversation message with the resume handle, wrapped in an UNTRUSTED banner. Shared `pi-ask-shared` registry drives the run lifecycle (concurrency cap 4, settle-once, TTL sweep) and `/claude-stop [runId]` kills a run. Refused in print/json mode; `/new`/`/resume`/`/fork`/`/reload` kill in-flight runs and lose their results; staged context files are cleaned on every exit path including session shutdown.

## [1.0.2] - 2026-09-10

### Changed

- **Default permission mode is now `full` (was `read`).** Delegated Claude runs get full tool access (file edits + bash via `--permission-mode bypassPermissions`) with no permission prompts, matching pi's own no-gate philosophy: pi has none either. `read` stays as the restrictive mode (read-only tool allowlist) and `none` as the zero-tools mode; both remain per-call overrides or `defaultMode` in `~/.pi/agent/ask-claude.json`. `allowFullMode` still gates `full` (default on) and the read-only allowlist fallback inside `buildClaudeArgs` is unchanged.

### Fixed

- The TUI result renderer compared modes against the old default (`read`), so default runs gained a redundant mode tag while non-default runs rendered untagged. It now compares against `DEFAULT_MODE`.
- The README Configuration section still documented `defaultMode: "read"` after the modes table was updated; the example JSON and the defaults table now say `full`.

## [1.0.1] - 2026-08-13

### Added

- **Model and thinking effort shown next to the tool name.** While a
  delegation runs, the TUI now renders
  `AskClaude [model=sonnet, thinking=high]` with a prompt preview, plus a
  tidy result row (`✓ AskClaude 12.3s`) with an expandable body. Built on
  pi's `renderCall`/`renderResult` hooks; the values shown are the resolved
  config defaults, not just the args the caller passed.
- **Opt-in full-context delegation (`includeContext`).** New boolean param
  (default `false`, isolated one-shot unchanged). When `true`, the current pi
  conversation is exported as resolved markdown to
  `~/.pi/extensions-data/estebanforge/pi-ask-claude/` and the prompt tells
  Claude to read it first. The temp file is removed after the run.

## [1.0.0] - 2026-08-12

Initial release.

### Added

- **`AskClaude` tool** - delegates a self-contained sub-task to the
  [Claude Code](https://docs.claude.com/en/docs/claude-code) CLI via
  `claude -p --output-format stream-json`, streams structured progress
  events (reading / searching / editing / running / web) as partial output,
  and returns the final agent message. The tool answers to the names the
  CLI is known by - **claude** and **claude code** - surfaced in its
  description so the model maps "ask claude" to this single tool. This is
  the Claude-Code-specific standalone, distinct from the SDK-backed
  `AskClaude` in `pi-claude-bridge` (see Conflict guard below).
- **Multi-turn conversations with Claude Code** - optional `sessionId`
  param. Omit for a one-shot (Claude starts a fresh session); pass the id
  returned in a prior call's result (`details.sessionId`, also shown in the
  result footer) to resume that session with full context. The agent
  decides per call which mode to use. Fresh runs let Claude assign the id
  and capture it from the `system/init` stream event; `claude --resume <id>`
  continues it natively. Claude holds all session state on disk; the
  extension is otherwise stateless.
- **Structured progress** - unlike plain stdout capture, the extension
  parses the stream-json JSONL stream and renders human-readable status:
  `reading: …`, `searching: …`, `editing: …`, `running: …`, `web search: …`.
  Session-start hook events and other lifecycle noise are filtered out.
- **Permission modes** - `read` (default, read-only `--allowedTools`
  allowlist: Read/Grep/Glob/LS/WebSearch/WebFetch/TodoWrite), `none`
  (`--tools ""`, general knowledge only), and `full`
  (`--permission-mode bypassPermissions`, gated by `allowFullMode`). `plan`
  mode is deliberately avoided: it requires interactive plan approval and
  errors out headless (`error_during_execution`).
- **Friendly model aliases** - `sonnet` (default), `opus`, `haiku`,
  `fable`, plus exact passthrough (e.g. `claude-sonnet-5`).
- **Effort / thinking config** - `default` (omit `--effort`), `low`,
  `medium`, `high`, `xhigh`, mapped to `claude --effort`.
- **`/claude` slash command** - interactive picker (`SettingsList`) for the
  default model, default permission mode, default effort, and the
  `allowFullMode` toggle. If the project config shadows the global, the
  change is written there so it actually takes effect; otherwise it writes
  to global. Outside TUI (RPC/headless), prints a read-only status snapshot.
- **Config file** - `~/.pi/agent/ask-claude.json` (global) merged over
  `.pi/ask-claude.json` (project). Atomic writes (temp + rename).
- **Conflict guard against `pi-claude-bridge`** - self-disables (registers
  no tool, only an explainer `/claude` command) when the bridge is
  installed and enabled in `~/.pi/agent/settings.json` `packages` AND has
  `askClaude.enabled` truthy in `~/.pi/agent/claude-bridge.json` (merged
  with the project file). Detection replicates the bridge's own inputs and
  its truthy registration gate (`if (askConf?.enabled)`, verified against
  `pi-claude-bridge` `src/index.ts`). Fail-open: a broken `settings.json`
  never silently disables the standalone. The check also re-runs at
  `execute()` time, and a circular-delegation guard refuses to run when the
  active provider is already `claude-bridge`.
- **Process lifecycle** - spawned `claude` runs in a detached process group
  so its own tool subprocesses are killed on abort/timeout (not orphaned);
  a watchdog enforces the timeout cap with SIGTERM then SIGKILL after a
  grace period; stdout/stderr decoded at the stream level for UTF-8 safety
  across pipe chunks; the prompt is delivered via stdin so variadic flags
  (`--allowedTools` / `--tools`) cannot swallow a positional prompt; the
  `result.is_error` flag is captured and surfaced so a failed run is never
  reported as a clean answer; throttled status updates avoid O(n^2)
  re-renders.
- **Environment support** - `CLAUDE_BIN`, `CLAUDE_EXTRA_ARGS`.

### Security

- **Session-id validation** - the `sessionId` param is anchored to UUID
  shape (`/^[0-9a-fA-F]{8}-...-[0-9a-fA-F]{12}$/`). A leading-dash value
  (e.g. `--verbose`) can never bind to `--resume`, preventing argument
  injection when threaded after the resume positional. Non-matching values
  fall through to a fresh run.
- **`--verbose` is always set** - `claude -p --output-format stream-json`
  refuses to run without `--verbose`; the extension always includes it.
- **Prompt delivered via stdin** - `--allowedTools` / `--tools` are
  variadic and would swallow a positional prompt; sending the prompt via
  stdin removes that injection vector entirely.
- **`defaultModel` sanitized** - a config value starting with `-` (corrupted
  or hostile edit of `.pi/ask-claude.json`) falls back to the default
  rather than reaching argv, matching the per-call `model` leading-dash
  rejection.
- **Argument-injection surface minimized** - `model` values starting with `-`
  are rejected before reaching argv; `shell:false` throughout;
  `CLAUDE_EXTRA_ARGS` is parsed with a shell-like splitter (no backslash
  unescaping, documented).
