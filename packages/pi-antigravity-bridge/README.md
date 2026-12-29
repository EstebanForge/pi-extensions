# pi-antigravity-bridge

A Gemini model provider **and** the `AskAntigravity` delegation tool for [pi](https://github.com/earendil-works/pi), built on the official `agy` CLI: **`agy acp`** by default, with the stream-json CLI engine kept as the fallback. It registers `antigravity/gemini-*` models in pi's `/model` picker (streaming), and provides the `AskAntigravity` tool for one-shot delegation - the same combined shape as `pi-claude-bridge`.


If you also have [`@estebanforge/pi-ask-antigravity`](https://github.com/EstebanForge/pi-extensions/tree/main/packages/pi-ask-antigravity) installed, this bridge takes over: pi-ask-antigravity detects the bridge and registers nothing, so the `AskAntigravity` tool is never duplicated.

## What it does

You pick a Gemini model in pi's `/model` picker. pi routes each turn through this provider. A single persistent `agy` process runs in your workspace; pi feeds it each turn, parses its stream-json events, and streams the agent text back into pi token by token. Token usage is live.

Multi-turn works. The provider binds a pi session to an agy conversation id (persisted under `<agentDir>/antigravity-bridge/sessions.json`, following `PI_CODING_AGENT_DIR`/`getAgentDir()`) and resumes it on the next turn via `--conversation <id>`. agy keeps its own history, so only the latest user message is sent each turn.

### Two engines

Turns run through one of two engines behind the same provider surface (`config.engine`, default `acp`):

- **acp** (default): the ACP server built into the `agy` CLI (`agy acp`), JSON-RPC 2.0 over stdio. Verified live on agy 1.5.3: text streaming, exact token usage, multi-turn resume via `session/load`, bridge tools, separate model/thinking options, and notification-based cancellation. Client-side usage estimates remain as a fallback if the server omits usage.
- **stream-json** (fallback): the persistent `agy` CLI process. Live token usage; conversation resume via `--conversation`. Its turns go through `--agent` (the staged system prompt), so they bill as custom-agent requests. Google weighted those at 4× Gemini quota per token on agy 1.5.17 and reverted the change server-side on 2026-11-30 ([google-antigravity/antigravity-cli#1890](https://github.com/google-antigravity/antigravity-cli/issues/1890)); the vendor said it will look for other ways to curb abuse, so check `/usage` before trusting a quota assumption. The acp engine never passes `--agent`.

The choice of engine is left to the user: a first-run picker asks once on a fresh install (acp preselected; `esc` defers), and `/agy engine` reopens it anytime. Both engines use the same `agy` installation and cached Google credentials. A restart applies an engine switch. Sessions are engine-scoped, so switching engines never crosses conversations.

Full capability comparison, switching, and setup/auth details: [docs/ENGINES.md](docs/ENGINES.md). Existing installs remove only old ACP builds with managed-install evidence under the bridge's old install root. Unmarked binaries and unrelated files stay untouched. Retired standalone credentials are reported for manual removal, never deleted automatically.

## What it cannot do

agy runs its own closed tool loop (`read_file`, `write_file`, `edit_file`, `run_command`) against `--add-dir`. Its read-only steps (`view_file`, `list_dir`, `grep_search`, `find_by_name`) re-run as real pi builtins (`read`, `ls`, `grep`, `find`) so their cards render natively; mutating steps never execute in pi - they replay through a display-only `antigravity` wrapper tool. What used to be a hard wall for pi's other tools is bridgeable; see [MCP tool bridge](#mcp-tool-bridge-agy-uses-pis-tools) below.

Residual limits (with or without the bridge):

- agy's own edits still land directly on disk; pi's inline diff review does not engage for them.
- agy commands run without per-action approval by default, same as every other tool in pi. The [Approval gate](docs/APPROVAL-GATE.md) can put pi-side review in front of agy's mutating native tools (off by default; `auto` enables it only when a pi permission extension is installed). See also [Permissions](#permissions) below.
- Cost stays zero by default because agy runs on your subscription quota; set a price with pi's `modelOverrides.<id>.cost` in `models.json` (USD per 1M tokens) and the reported token usage is priced into `usage.cost`. Token usage is live.

**Compatibility boundary.** The bridge behaves like a built-in tool, not like a compatibility layer. Antigravity's own features (its native planner `update_steps`, its `/` slash-command parsing, its artifact sandbox) are engine behavior; other pi extensions' tools and slash commands belong to their owners. Clashes between those two sides are out of scope: the bridge forwards prompts verbatim and exposes pi's live tool surface, and it will not grow per-extension prompt notes, tool-name allowlists, or prompt escaping to smooth one extension's coexistence with the engine (issue #59). If you need the model to prefer your installed extensions over agy natives, write that preference in the user prompt appendix below, and make the tool itself first-class with the direct tools file below; a design that keeps this boundary while fixing a real defect is welcome, and issues can be reopened with it.

## MCP tool bridge (agy uses pi's tools)

While agy is the active model it normally cannot see pi's universe of extensions: agentmemory, codegraph, web search, slack/asana, the `Ask*` delegations, and any other installed pi tool. This extension optionally bridges that gap.

The bridge starts a localhost MCP server inside pi's process. The exposed catalog is computed live from pi's active tools on every `tools/list` and re-checked immediately before every `tools/call`: the `bridgeTools` mode, the session's `/agy tools` hidden set, and the bridge's own internal tools (`AskAntigravity`, the display-only `antigravity` wrapper, `activate_skill`, `bridge_poll_result`, the `agy_web_search`/`agy_read_url` wrappers) are filtered each time, and a call for anything outside the fresh set is rejected - a cached MCP catalog is not authorization. A call that passes routes into pi's own tool loop via the round-trip described below. Discovery has two layers. The provider's agy gets a per-invocation config: the bridge writes `.agents/mcp_config.json` into a bridge-controlled dir (`<agentDir>/antigravity-bridge/agy-mcp-<pid>/`) and the driver passes that dir as an extra `--add-dir` when it spawns agy. A per-pid entry (`pi-bridge-<pid>`) is also registered in the user's global agy config (`~/.gemini/config/mcp_config.json`; foreign servers preserved, stale entries swept at start), so agy builds that read only the global config still find the bridge.

**Upstream pi APIs only.** Bridge calls park in the provider's round-trip store; the provider ends the pi assistant message with a `toolUse` stop reason for the real pi tool, pi executes it in its own loop (native cards, permissions, hooks), and the toolResult completes the parked MCP response on the next stream call.

**Long calls don't die.** agy's MCP client abandons a `tools/call` request at a flat ~180s, which used to kill any pi tool that ran longer (a long peer review, a build, a commit preview waiting for you). A call still running after ~20 seconds now settles its HTTP request with a `STILL RUNNING` answer carrying a `callId` while pi keeps executing; agy fetches the result through the bridge-local `bridge_poll_result` tool, which now waits up to 110s for the settle before reporting `STILL RUNNING` again (issue #29: an immediate answer made agy burn an LLM turn per poll; settle wakes the held request instantly, so a 40s command costs one poll instead of dozens) and polls until it lands. After three still-running answers the poll answer arms a handoff: the model is told to end its turn, and the settled result is delivered as the next message through the strand sweep, so a 30-minute human-gated park costs a handful of calls instead of one per minute. Delegation-shaped tools (pi subagent/delegation tools, e.g. `subagent_run`, `agent_spawn`) hold the synchronous window 120s instead (issue #6: orchestrators expect a plain result across the 30-120s subagent range, and 120s stays under the 180s wall); `escalateLongTools` in config.json adds custom names. Escalated calls get their own 30-minute budget, so human-gated tools can take as long as the human takes. Fast calls stay fully synchronous and never see any of this. If a park does fail (abort, timeout, recycle), the late result is re-routed to agy as a follow-up prompt in the same conversation instead of being lost. If pi retries a failed turn and drops the attempt from the projected context (pi core `_omitRecoveryAttempt`), leaving a toolResult or assistant tail with no live turn, the provider re-opens the bound conversation with a synthetic resume prompt instead of the unretryable "No user message" hard error (issue #8); a first-ever turn that parks binds its conversation at park time, so a retry-dropped tail has a conversation to resume into unless the park produced no conversation id or the later failure proved the conversation dead. Consecutive polls render as ONE ♊︎-marked counted line (`♊︎ bridge_poll_result Poll git_commit (x30)`) instead of one entry per poll, with a live muted status counter while a run is open.

**Session isolation.** Both engines keep their agy in a private MCP home with every global `pi-bridge` and `pi-bridge-<pid>` entry filtered out (issue #14): ACP via per-session `mcpServers`, stream-json via the top-level `--gemini_dir` flag, which a quota-free capability probe verifies per agy version. If the running CLI refuses the flag or the home cannot be staged, stream-json falls back to the legacy global per-pid registration plus the delegation suppression machinery, with a one-time warning. The home shares CLI credentials, settings, and conversation state without inheriting another pi session's bridge.

**Engine split.** ACP is the primary engine; stream-json is the maintained fallback. The engines agree on one structural fact: on BOTH, agy's native tool calls execute agy-side (on ACP after a permission frame; on stream-json pi only re-executes read-only calls for card rendering and displays mutating ones through the wrapper). The escalation, poll long-wait, and turn-end handoff machinery covers MCP-routed bridge calls on both engines; a silent native command outlasting the idle guard dies on both (ACP: the bridge's stall guard, 10m default; stream-json: pi's idle cap, issue #21). The engines differ in the catalog: `bridgeTools: "all"` declares pi's core file and shell builtins (read, ls, grep, find, edit, write, bash, powershell) directly on ACP, making pi's tool surface reachable and long commands protectable; the stream-json CATALOG stays default-builtin-free (the fallback contract), though the engine-wide prompt note, 110s poll window, and turn-end handoff apply on both engines (the staged stream-json agent file re-stages once). Pi 1.x builtin MCP and `tool_search` tools are the exception on both engines: they run pi-side with no agy-native twin, so they bridge through the info/call pair like any extension tool (issue #34). The system prompt ships an ACP note (only when bash or powershell is actually active; it lists only the active builtins and names the active shell) steering anything longer than a minute onto the bridge shell. One asymmetry to know: bridged tools execute pi-side and are not gated by `approvals.mode` or `skipPermissions` (true for extension tools since the first bridge, and for bash/edit/write/powershell on ACP since this change; permission extensions matching only `bash` do not match the bridged `powershell`; pi 1.x builtin MCP tools since the #34 change - your pi-configured MCP servers, including filesystem/shell/write-capable ones, become reachable by agy); tighten pi-side with a permission extension or the approval gate if you need those gated too.

**Recursion safety.** Only the provider's agy receives the extra `--add-dir`. `AskAntigravity` is also filtered from the exposed tool list. Its delegated `agy -p` spawns with just the workspace, and for the whole delegated run the bridge hides its global per-pid entries: disabled before the spawn, released only on process close or error - agy watches the config and hot-reloads MCP servers on file changes, so a mid-run re-enable would poke the live delegation back into pi. A cross-process marker (`suppression.json` in the bridge's extensions-data dir) coordinates concurrent delegations: entries come back only when no live delegation remains, a session starting mid-delegation registers its own entry disabled, and the session-start heal re-enables only once the last delegator is gone (dead entries pruned by pid liveness with a 24h age bound). The inner agy therefore sees no bridge and cannot re-enter pi. Foreign servers in the global config are never touched.

**Approval gate and consults.** When a gate is wanted (`approvals.gateMode`), the consult spawn also carries the staged gate dir (print-mode agy loads add-dir hooks, live-verified on agy 1.5.17): its mutating tool calls park into a streaming antigravity turn's approval surface when one is streaming, and are denied fail-closed otherwise, so a gated consult is effectively read-only; an unstaged wanted gate refuses the tool up-front.

**Cost / fan-out.** Every registered pi tool except the bridge's own internal tools is exposed (respecting the `bridgeTools` mode and any `/agy tools` hides; builtins ride along on ACP under `all`, where they are declared directly), including other delegation tools like `AskClaude`/`AskCodex`. agy can therefore chain into other models via the bridge, which is a new cost/time fan-out vector that did not exist before this feature.

**Security.** The MCP server binds to `127.0.0.1` only and requires a per-session shared-secret header (`x-bridge-token`) that agy sends from the bridge config; browsers cannot set custom headers on a simple cross-origin POST, so this blocks web CSRF against the loopback server. Request bodies are size-capped. This is intended for single-user developer machines: any local process running as the same user can read the token from the per-pid config and call the exposed tools, so do not run it on a shared host where you do not trust other same-user processes.

### Native cards, wrapper replay, and skills

Read-only agy steps (view_file, list_dir, grep_search, find_by_name) re-run as
real pi builtins (`read`, `ls`, `grep`, `find`) when those builtins are active,
so their cards render with pi's own renderers. Mutating and agy-specialty steps
render through a display-only `antigravity` wrapper tool: its `execute()`
replays the output agy already recorded, so the transcript gets proper
toolCall/toolResult pairs without any double execution. Neither path re-runs
anything with side effects.

When the bridge is on, agy also gets one `activate_skill` tool whose enum is
your pi Agent Skills catalog; calling it returns the SKILL.md body. The bridge
answers it directly, no pi round-trip. `/agy doctor` prints driver counters,
bridge port, and the last lifecycle events without spending tokens.

On the ACP engine there is no re-exec: agy's own native tool steps render as
display-only cards in pi instead - a status icon plus the file path with
colored diff lines, the command line, or the captured output - streamed as the
steps start and complete. The stream-json engine keeps its native re-exec
cards for read-only steps.

## User prompt appendix

When the file `prompt-append.md` in the bridge's extensions-data directory (`~/.pi/extensions-data/estebanforge/pi-antigravity-bridge/prompt-append.md`; the pi config root moves with `PI_CODING_AGENT_DIR`) exists, its content is appended verbatim to the system prompt block the bridge ships to agy, after the bridge's own notes. This is the general escape hatch behind the compatibility boundary above: teach the model about your installed extensions, house rules, or any preference the bridge cannot know about. Landing after the notes is placement, not authority: the bridge's turn mechanics (poll discipline, idle caps) still apply whatever your text says. The content caps at 16,384 characters (warn and truncate past it: a bigger file would blow the outbound frame budget). It is read per dispatch, so an edit applies on the next system-prompt ship: a fresh conversation, or on ACP the next plain turn after the change (the same hash machinery that ships pi's own prompt changes; on stream-json the staged agent picks it up on the next conversation). It is skipped entirely in lean agent mode (the lean body is the protocol) and whenever pi's system prompt is disabled, because the appendix rides the system prompt gate. The text ships verbatim to the agy endpoint, so keep secrets out of it.

## Direct tools file (the visibility door)

One name per line in `<extensions-data>/estebanforge/pi-antigravity-bridge/direct-tools.txt` (with `#` comments; no globs) promotes that pi tool into the direct catalog: it appears in tools/list as a first-class tool with its real schema, instead of being reachable only through the `bridge_tool_info` / `bridge_call_tool` pair. The bridge names nothing itself - your file does - and pi's live tool set stays the authority: a name that is not active simply does not materialize, and `/agy tools hide` still wins. The file is read per tools/list, so edits apply on the next conversation or `/reload`; unlike the prompt appendix, a running conversation keeps its declared catalog. Promotion is ACP-only (stream-json keeps its native-commands catalog) and skipped under lean agent; in `all` and `mcp` modes naming `codemode` is ignored (issue #57: the prompt notes teach its pair shape). Two caveats. agy acp silently drops large tool declarations over its per-model byte budget, so a very large schema may not reach the engine (a non-empty file logs `direct-tools-promoted` with the full tools/list size on each tools/list, and `/agy doctor` classifies every name live vs ignored together with the direct-catalog byte size). And visible is not preferred: a direct tool competes with agy's natives, but the model still chooses - pair the file with a `prompt-append.md` line when you also need steering.

## Approval gate (agy native tools)

agy runs its own agent loop with native tools (`run_command`, `create_file`, `edit_file`, ...), which pi's permission extensions never saw. The optional approval gate routes those calls through a pi-side approval: a staged PreToolUse hook parks the call, the provider surfaces it as a shadow `bash`/`write`/`edit` toolUse, and your permission extension (or the built-in ask/allow/deny fallback) decides before agy executes it. Off by default (`approvals.gateMode: auto` enables it only when a pi permission extension is detected); denials fail closed; read-only agy tools stay ungated. Both engines are covered: stream-json receives the staged hooks via `--add-dir`, and the ACP server reads them from the staged home's `config/hooks.json` (issue #18). On ACP turns the server also has its own per-tool permission ask: when one fires (`skipPermissions` off), the request parks on a real pi dialog instead of a silent deny, and allow-always choices are remembered per connection. On ACP turns the server has its own per-tool permission ask: when one fires (`skipPermissions` off), the request parks on a real pi dialog instead of a silent deny, and allow-always choices are remembered per connection.

Full mechanics, configuration, and a sample gate extension: [docs/APPROVAL-GATE.md](docs/APPROVAL-GATE.md).

## Codemode native-tool routing (opt-in, issue #86)

With `bridgeTools: "codemode"` on ACP, agy still has its native file and shell tools, so the model can bypass Pi codemode. `codemodeNativeTools: "deny"` (default `"allow"`; env `AGY_CODEMODE_NATIVE_TOOLS`) stages a session-scoped PreToolUse hook that rejects the overlapping native tools — `read_file`, `write_file`, `edit_file`, `run_command` and the legacy write/edit aliases — and tells the model to do the work through Pi codemode (for example `tools.read` inside a codemode script). It only denies a tool when codemode and the matching pi capability are active in the session (partial coverage is normal: `read_file` needs `read`, `run_command` needs `bash` or `powershell`), and writes inside agy's own `artifactDirectoryPath` (brain artifacts, plans, spilled output) are allowed. Bridge MCP tools, unrelated native tools and approval rules are untouched. If the approval gate is also active, the routing group sorts before the gate group and the approval server short-circuits covered tools, so no approval dialog appears for a call the policy rejects. It controls execution, not tool visibility: the native tools stay in agy's tool list, and agy fails open on hook errors/timeouts, so treat it as a routing preference, not a sandbox. Requires `engine: "acp"`, `bridgeTools: "codemode"`, codemode active and lean mode off (lean mode's native `read_file`, needed for offloaded images, is not covered by this policy); `/agy doctor` shows the state and capabilities. A staging failure warns once and the turn continues. Applies to provider turns only, not AskAntigravity runs.

Extra native tools can be covered through `codemodeNativeRules` (default `{}`; only used while `codemodeNativeTools` is `"deny"`): a map from agy native tool name to either the Pi tool name it is gated on (denied only while that Pi tool is active, e.g. `"search_web": "web_search"`, `"invoke_subagent": "subagent"`) or `true` (always denied while the policy is active, for tools unusable in a Pi turn, e.g. `"schedule": true`). The `ask_question` rule is skipped while `acp.elicitation` is on, because agy questions reach Pi dialogs then (a headless run with no UI still skips it, since the form is only cancelled there). Invalid names, base-map names and names that would break the bridge (`call_mcp_tool`, `view_file`, `list_resources`, `read_resource`, `manage_task`) are dropped with a config warning; extra rules never get the artifact-path allowance and resolve at each ACP spawn (a Pi tool toggled mid-connection applies on the next connection). `/agy doctor` lists each configured rule as denied or skipped with its reason. Rules ride the same hook group and server short-circuit as the base policy; with no rules the behavior is unchanged (issue #88). The routing hook is per connection (each spawn gets its own script), while the approval server's short-circuit reads the policy latched by the most recent provider ACP spawn in this pi process; with `gateTools: "all"` AskAntigravity is refused anyway, and with `changes` only base file/shell tools reach the gate, so extra rules reach agy through the routing hook alone.

## Install

> The bridge runs on pi's public APIs; the extension never edits your pi install.

Install with pi's package manager:

```bash
pi install npm:@estebanforge/pi-antigravity-bridge
```

Requires the **`agy` CLI** installed and authenticated. On an interactive start without it, the extension offers once per process to run Google's official installer after your confirmation, without blocking bridge startup. Linux and macOS download the install script to a temp file and run it under bash; Windows PowerShell uses `irm https://antigravity.google/cli/install.ps1 | iex`. Installation is verified before the success message. Then run `agy` once to complete Google OAuth and restart pi. The extension resolves `agy` on `$PATH`, or via `AGY_BIN`; a bad explicit override gets correction instructions instead of an install, and a too-old `agy` points at `agy update` (the installer cannot upgrade an existing install). Headless sessions print the instructions without installing.

## Usage

Pick a model and talk to pi as usual:

```
/model
```

Look for the models namespaced as: antigravity

Or specify a model directly:

```
/model antigravity/gemini-3-6-flash-medium
```

Model ids are slugified from the `agy models` output (`Gemini 3.6 Flash (Medium)` becomes `gemini-3-6-flash-medium`). Discovery runs once at extension load. Run `/reload` after an `agy update` to refresh the list.

If `agy models` fails at load (binary missing, auth not done, network stall), a fallback catalog still populates the picker so you get a clear runtime error instead of an empty list.

ACP connections identify themselves in `initialize` with `clientInfo` `{name: "pi-antigravity-bridge", title: "Pi Antigravity Bridge", version}` so `session/list`, `session/load`, and `session/fork` are attributed to this client.

### Bridge surface

`config.json` selects the bridge surface:

| Key | Values | Default |
| --- | --- | --- |
| `askTool` | `true` (register the AskAntigravity delegation tool), `false` (no delegation tool; provider and models only) | `true` |
| `webTools` | `false` (no web tools), `true` (register `agy_web_search` + `agy_read_url` as Pi tools, usable by ANY provider's model). Each call spawns a one-shot search-only `agy` agent (plan mode, bridge MCP inheritance off), gates the answer on an observed native `search_web`/`read_url_content` step, and spends Antigravity quota. Off by default: Antigravity sessions already have native web tools on both engines; these serve other providers | `false` |
| `backgroundWatch` | `true` (after a settled turn that backgrounded a native `run_command`, watch the conversation's task logs and wake the model when they go quiet), `false` (no watcher: no wake, no armed records). Turn off for long-lived headless RPC orchestrators (issue #53): every wake is a `triggerTurn` follow-up, so even a genuine completion notice starts a new turn that replaces the orchestrator's canonical reply, and hosts that exit at `agent_settled` lose the notice anyway | `true` |
| `bridgeTools` | `none` (no pi tools; an active approval gate still starts the listener gate-only, and no global registration is written), `all` (every pi tool except the core builtins, incl. other `Ask*` delegations; pi 1.x builtin MCP and `tool_search` tools bridge on both engines through the info/call pair, and on ACP pi's core builtins - read, ls, grep, find, edit, write, bash, powershell - are declared directly, because undeclared tools fall through to agy's native twins, which run agy-side and never reach pi; pi's `codemode` tool also bridges through the info/call pair on both engines whenever pi has it active, mirroring pi's own default coexistence, issue #55), `mcp` (pi-mcp-adapter tools, pi 1.x builtin MCP and `tool_search` tools + skills bridge only), `codemode` (pi's `codemode` tool, active `model-only` tools such as `tool_search`, and `direct-tools.txt` extras directly + the info/call pair for remaining non-`codemode`/`deferred` tools; requires pi's codemode tool to be active, e.g. `--tools codemode`) | `all` |
| `digest` | Self-gating delta of pi-side context (compaction summaries, other-provider turns, handoffs after a mid-session switch) shipped to agy only when the delta is non-empty, each piece once. Pure antigravity sessions get byte-stable prompts and an intact prompt cache. `false` = agy prompts contain only your message; a conversation opened mid-session starts without prior pi-side context | `true` |
| `systemPrompt` | `on` (send pi's system prompt - operating instructions plus the global agent-dir `AGENTS.md` and ancestor `AGENTS.md`/`CLAUDE.md` - to the first prompt of each new agy conversation, plus a tool-priority note: Pi Bridge tools win over agy's native interactive ones, which never reach the user; on ACP with `bridgeTools: "all"` and bash or powershell active, an extra ACP note (built from the active builtins) steers long commands onto the bridge shell (a silent native command past the stall guard is killed). Delivery: stream-json stages it as an agy agent file via `--agent`, off the prompt line - the CLI silently drops single prompts past a ~25KB cap and the dropped turn kills the conversation; the carrier declares the productive toolset explicitly (omitting `tools:` reads as a read-only set upstream, issue #13) plus `subagent: false` + `agents: []` so the native subagent tools stay masked (ACP carries no agent file, so its natives remain and the tool-priority note steers the model to pi delegation). ACP prepends it to the first prompt, and on ACP a mid-session prompt change (plan-mode switches, context-hook rewrites) ships one hashed update block to the bound conversation so extensions that rewrite the prompt work mid-session (issue #45; capped at 8 updates per conversation, churn past that warns once and stays stale; stream-json conversations keep the version they started with)) or `false` (agy-native behavior) | `true` |
| `readOnly` | `true`: fail-closed kill switch - every provider turn and the `AskAntigravity` tool are refused with a visible error (the CLI has no review-only enforcement, see [Permissions](#permissions) and [readOnly](#readonly)). In the file, any value that is not a recognized boolean spelling (or an explicit blank) also fails closed to `true` | `false` |
| `skipPermissions` | `true`: pass `--dangerously-skip-permissions` so agy tool calls never hang on an unanswerable prompt in non-interactive runs; DANGEROUS: agy executes commands without per-action review (see [Permissions](#permissions)). `false`: prompt instead - hangs any `run_command` in `-p` mode | `true` |
| `turnTimeoutMin` | Overall cap on ONE agy turn, minutes, both engines. Parked time (pi-tool round-trips, escalated calls, human-gated approvals) does not count against it on either engine: the cap pauses with remaining-budget semantics and resumes on unpark. When it fires, the bridge kills the agy process mid-task ("ACP turn exceeded the 10m deadline" / "agy exceeded the 10m turn timeout") - it is a bridge cap, not a Google server limit. Default is TTY-aware: `0` (no cap) on an interactive pi - you are the backstop with Esc; `20` headless, where nobody can abort and one runaway turn blocks the serialized turn queue. Opt into a gate with 1-1440 (free type via `config.json` or `/agy timeout <1-1440|off>`, or the `/agy` picker's preset list); `0` disables explicitly; anything else falls back to the TTY-aware default. The 10m inactivity stall guard always still bounds a hung server | `0` TTY / `20` headless |
| `inactivityTimeoutMin` | Silence cap, minutes, both engines: no stream-json stdout / no ACP session/update for this long fails the turn as a stall (`ACP stalled: timed out after 10m with no output`, which Pi's auto-retry treats as retryable). `0` disables the guard. Parks (bridge calls, escalated calls, ACP permission dialogs) pause it; agy-native long steps such as builds do not, and neither does agy generating a large `tool_call` or long high-effort reasoning with no incremental frames. On ACP the stall cancels the turn in place first (2.5s grace) so the process stays warm for the retry, then kills the process only if the cancel never settles; under `handoff: "sync"` a clean cancelled stall (the cancel returned a `cancelled` result) keeps the warm conversation and its prompt cache on Pi's auto-retry instead of rebuilding (issue #91), falling back to a rebuild on any mismatch or a repeated stall. A false kill costs the whole turn, and on stream-json a stall kill with no result frame clears the conversation binding. Keep `10`; use `2`-`3` only when native steps are known to be short; do not use `1` | `10` |
| `acp.sessionTimeoutMs` | Timeout in ms for ACP `session/new`, `session/load`, `session/set_config_option`, and `session/close`. Valid range: `1000`-`300000`. Raise only on slow or proxied networks | `20000` |
| `acp.sessionRetryOnTimeout` | Advanced: transparently retry `session/new` once when it times out while `agy acp` is still alive. **Warning:** doubles total wait time on dead networks and may not recover if `agy`'s internal socket is wedged | `false` |
| `acp.digestMaxChars` | Max characters for ACP context-continuity digests (`embeddedContext` block). Valid range: `4000`-`120000`. Raise when sessions keep a large post-compaction tail (e.g. `keepRecentTokens >= 40000`) so recent kept turns are not starved after compaction rotation. The digest persists in agy's conversation DB, so a raised cap raises the context cost of every later turn, and it also lifts the compaction-summary clamp. Applies to `handoff: digest` (default) only; `handoff: sync` ships history as a framed block under its own 3 MiB budget | `24000` |
| `acp.leanAgentOptIn` | Opt-in via config file or `AGY_ACP_LEAN_AGENT_OPT_IN` only - no UI surface, on purpose. See [Lean agent mode](#lean-agent-mode-opt-in-at-your-own-risk) for mechanics, the ToS gray area, risks, and the retired `acp.leanAgent` name. ACP only | `false` |
| `acp.elicitation` | Advertise ACP form elicitation and answer agy's structured questions through Pi dialogs (`/agy elicitation on|off`, settings picker, or `AGY_ACP_ELICITATION`). Off by default: agy asks in normal chat text until enabled. The capability is fixed per ACP connection; changing the setting makes an idle connection recycle on next use, while an active turn keeps its current handshake. `AGY_ACP_ELICITATION` wins over the config file | `false` |
| `pollHandoffAfter` | Still-running `bridge_poll_result` answers before switching to the turn-end handoff. Valid range: `0`-`20`. Setting `0` emits the turn-end handoff immediately on escalation instead of polling (note: applies globally, so any non-delegation tool crossing the fixed `20s` `ESCALATE_AFTER_MS` window or delegation/long tool crossing `escalateLongToolsMs` hands off immediately) | `3` |
| `escalateLongToolsMs` | Synchronous wait window (ms) before delegation-shaped tools and `escalateLongTools` entries escalate to a poll/handoff. Valid range: `5000`-`150000` (capped under agy's ~180s MCP HTTP deadline) | `120000` |
| `escalatedTimeoutMs` | TTL (ms) for escalated bridge calls before the bridge times them out. Valid range: `60000`-`14400000` (1m-4h) | `1800000` |

Boolean keys (`readOnly`, `skipPermissions`, `askTool`, `webTools`, `backgroundWatch`, `digest`, `systemPrompt`, `acp.sessionRetryOnTimeout`, `acp.leanAgentOptIn`, `acp.elicitation`) take JSON booleans, the `/agy` vocabulary as strings (`on`/`off`, `1`/`0`, case and whitespace tolerated), and the JSON numbers `0`/`1`, so a hand-edited `"off"` means off instead of silently on (issue #23). Unrecognized values fall back to the key's default - `readOnly` falls closed to `true` - and surface a `config warnings:` row in `/agy doctor` plus a startup warning toast. The `AGY_*` env vars keep their own grammars: notably `AGY_SKIP_PERMISSIONS` does not accept `on` (only `1`/`true` enable there), and while an env var is set the matching file value is never parsed, so it emits no warning for the value it overrides (the retired lean names are the exception: a truthy retired name always warns, see [Lean agent mode](#lean-agent-mode-opt-in-at-your-own-risk)).

Env overrides: `AGY_BRIDGE_TOOLS`, `AGY_ASK_TOOL`, `AGY_WEB_TOOLS`, `AGY_BACKGROUND_WATCH`, `AGY_DIGEST`, `AGY_SYSTEM_PROMPT`, `AGY_TURN_TIMEOUT_MIN`, `AGY_INACTIVITY_TIMEOUT_MIN`, `AGY_POLL_HANDOFF_AFTER`, `AGY_ESCALATE_LONG_TOOLS_MS`, `AGY_ESCALATED_TIMEOUT_MS`, `AGY_ACP_SESSION_TIMEOUT_MS`, `AGY_ACP_DIGEST_MAX_CHARS`, `AGY_ACP_SESSION_RETRY`, `AGY_ACP_ELICITATION`. Env wins over the file, so while `AGY_DIGEST` or `AGY_SYSTEM_PROMPT` is set, the matching `/agy digest` or `/agy system-prompt` toggle persists a value that never takes effect.

The `activate_skill` catalog mirrors pi's directory-based skill discovery: the two global dirs plus project dirs, the latter only when pi has trusted the project (same gate pi itself applies). Pi's other skill sources - the `skills` settings array, `package.json` entries, and `--skill` CLI paths - are not mirrored and won't appear in the catalog.

### The /agy command

`/agy` configures the provider at runtime. Settings persist to `<agentDir>/antigravity-bridge/config.json` (pi's agent dir, so `PI_CODING_AGENT_DIR` is honored) and take effect on the next turn.

```
/agy                      status summary, or open the full settings picker (TUI)
/agy doctor               single status surface: bridge state, driver counters, versions, acp state, lifecycle, settings, log dir
/agy auth                 show the shared agy CLI sign-in instruction
/agy mode plan            provider turns are REFUSED (the CLI cannot enforce review-only, #1181)
/agy mode accept-edits    agy applies edits directly (default)
/agy permissions on|off   auto-approve / prompt for tool calls (see warning)
/agy ask on|off           register the AskAntigravity delegation tool (default on; off keeps only the provider and models, even with pi-ask-antigravity installed)
/agy model flash|pro|gemini   fallback model for the AskAntigravity tool; callers may override per call
/agy thinking low|medium|high fallback thinking tier for the AskAntigravity tool; callers may override per call
/agy digest on|off        ship pi-side context to agy when the delta is non-empty (default on; see table above)
/agy system-prompt on|off send pi's system prompt + AGENTS.md + the Pi Bridge tool-priority note to new agy conversations, with mid-session prompt-change updates on ACP (default on)
/agy bridge all|mcp|codemode|none  which pi tools the MCP bridge exposes to agy (default all; `all` also bridges pi's active `codemode` through the info/call pair; codemode = codemode + model-only tools direct, other tools via scripts; none = bridge off; a running server picks up the new catalog immediately, a stopped one on the next start)
/agy tools [hide|show <name>|reset]   session-only bridge-catalog hides (multi-word names OK; reset restores the full set; bare lists exposed + hidden; never touches saved config)
/agy web on|off            register the agy_web_search + agy_read_url pi tools for ANY provider's model (default off; applies on the next pi start or /reload; every call spawns agy and spends Antigravity quota)
/agy engine acp|stream-json   switch the turn engine (restart to apply; default acp, stream-json is the fallback; both use the agy CLI). No arguments opens the engine picker modal (TUI)
/agy auth-manual             manual agy install and authentication commands
/agy sessions              list saved Antigravity sessions over ACP session/list (newest first, paged) and import one into a new Pi session via session/load + session/fork (never reads local SQLite; the original session is not modified)
/agy elicitation on|off    advertise ACP form elicitation and route agy questions through Pi dialogs (default off; next connection applies it, idle connections recycle on next use)
/agy clear                drop all session bindings (force fresh conversations)
/agy-stop [runId]         stop a background AskAntigravity run (id prefix, or the only running one with no argument)
```

### Permissions

pi itself has no built-in approval gate. Unlike codex, claude, or agy running interactively, pi does not prompt you to confirm each tool action before it runs. That is the host environment this extension lives in.

Because agy runs non-interactively under this provider (nothing can answer a `y/n` prompt), this extension passes `--dangerously-skip-permissions` by default on `accept-edits` runs. It is technically necessary there: `accept-edits` auto-approves file edits but not shell commands, so a `run_command` would otherwise hang forever waiting for a prompt nothing can answer (upstream [google-antigravity/antigravity-cli#318](https://github.com/google-antigravity/antigravity-cli/issues/318)). The net effect is that agy executes commands the same way pi already executes your other tools: without per-action review.

Plan mode never receives the flag: the flag auto-approves every permission request, so an auto-approved plan run is a write-capable run (the CLI does not gate writes under plan mode, see next paragraph). Do not combine `--sandbox` with skip-permissions ([#36](https://github.com/google-antigravity/antigravity-cli/issues/36)).

**Provider turns cannot run review-only.** Probed 2026-10-07 ([google-antigravity/antigravity-cli#1181](https://github.com/google-antigravity/antigravity-cli/issues/1181)): on every tested path (one-shot `-p` and the stream-json I/O format, with and without `--add-dir`), `--mode plan` stages a plan, asks for review and approval, and executes the requested file write in the same turn (`permission_mode: "request-review"` is reported; no permission event appears for the write). With `--disable-slash-commands` the CLI additionally warns that `--mode plan` has no effect. The `readOnly` knob below exists because of this: plan-shaped provider turns refuse visibly instead of pretending. `AskAntigravity` with `mode: "plan"` adds a staged restricted agent whose toolset omits file-editing tools (probed 2026-09-28 on agy 1.2.12; re-verify on 1.3.x), but plan mode itself does not gate writes anywhere. Treat host-side pi tool restrictions as the only hard read-only wall.

### readOnly

`"readOnly": true` in the config (or `AGY_READONLY=1`, or `/agy readonly on`) is a fail-closed kill switch: every provider turn AND the `AskAntigravity` tool are refused with a visible error instead of running write-capable under a read-only label. Built for callers like `pi -p --no-tools --model antigravity/...` health checks that must never mutate a workspace: with no review-only enforcement available in the CLI (see Permissions), a visible refusal is the only honest behavior. The knob covers provider turns and the ask tool; the web tools still spawn agy for searches. Default false. In the config file, junk values fail closed too: anything that is not `true`/`false`/`on`/`off`/`1`/`0` (or an explicit empty string) reads as ON and adds a `config warnings:` row in `/agy doctor` (issue #23).

For per-action review of agy's mutating native tools (`run_command`, `create_file`, `edit_file`, ...), see the [Approval gate](docs/APPROVAL-GATE.md): with it on, the call must pass a pi-side approval (your permission extension, or the built-in ask/allow/deny fallback) before agy executes it.

### Run pi inside a sandbox

For isolation when running any agent that executes commands without a confirmation gate, run pi inside [**construct-cli**](https://github.com/EstebanForge/construct-cli) - EstebanForge's sandbox for AI agents. Isolated container, no path escape, ephemeral filesystem, `strict` / `offline` network modes, secret redaction. The blast radius of a bad command stays in the container, not your host. Install and usage instructions are in that repo.

### Environment variables

| Variable | Purpose |
| --- | --- |
| `AGY_BIN` | Path to the agy binary. Defaults to `agy` on PATH. |
| `AGY_ENGINE` | Engine: `acp` (default) or `stream-json`. Wins over the config file. |
| `AGY_EXTRA_ARGS` | Extra args appended to every invocation. Whitespace-split. |
| `AGY_CONVERSATIONS_DIR` | Override the conversations DB directory. |
| `AGY_MODE` | Override execution mode: `plan` (provider turns are refused, see Permissions) or `accept-edits` (default). Wins over the config file. |
| `AGY_READONLY` | `1`/`true`/`on` (or any set value except `0`/`false`/`off`/empty) turns every provider turn and the `AskAntigravity` tool into a visible refusal (fail-closed: the CLI has no review-only enforcement on any path, [#1181](https://github.com/google-antigravity/antigravity-cli/issues/1181)). Wins over the config file. |
| `AGY_SKIP_PERMISSIONS` | `1`/`true` (default) to pass `--dangerously-skip-permissions` so commands don't hang on an unanswerable prompt in `-p` mode. `0`/`false` to prompt (hangs any `run_command` non-interactively). Wins over the config file. |
| `AGY_USAGE_ESTIMATE` | Fallback ACP token display when the server omits usage: `estimate` (default; live client-side per-delta estimates), `direct`, `off`. Exact server usage always wins. Wins over the config file. |
| `AGY_ACP_SESSION_TIMEOUT_MS` | Timeout in ms for ACP `session/new`, `session/load`, `session/set_config_option`, and `session/close` (`1000`-`300000`, default `20000`). Wins over `config.acp.sessionTimeoutMs`. |
| `AGY_ACP_DIGEST_MAX_CHARS` | Max characters for ACP context-continuity digests (`4000`-`120000`, default `24000`). Wins over `config.acp.digestMaxChars`. |
| `AGY_ACP_LEAN_AGENT_OPT_IN` | `1`/`true`/`on` spawns the ACP engine with the staged lean agent: bridge MCP tools plus agy's native `read_file` (for large images agy offloads to a file, issue #89), no other native agy tools (default off; restart applies). Wins over `config.acp.leanAgentOptIn`. The retired `AGY_ACP_LEAN_AGENT` is ignored with a warning. |
| `AGY_ACP_SESSION_RETRY` | `1`/`true`/`on` to retry ACP `session/new` once on silent timeout while `agy acp` is alive (default off). Warning: doubles wait time on dead networks and may not clear a wedged socket. Wins over `config.acp.sessionRetryOnTimeout`. |
| `AGY_ACP_ELICITATION` | `1`/`true`/`on` advertises ACP form elicitation and answers agy's structured questions through Pi dialogs (default off). New connections apply the capability; an idle connection recycles on next use. Wins over `config.acp.elicitation`. |
| `AGY_DEFAULT_MODEL` | Default model for the `AskAntigravity` tool: `flash`/`pro`/`gemini`, or an exact id such as `gemini-helium`. Default `gemini-helium`; the tier suffix rides `AGY_DEFAULT_THINKING`. Wins over the config file. |
| `AGY_DEFAULT_THINKING` | Default thinking tier for the `AskAntigravity` tool: `low`/`medium`/`high`. Anything else falls back to `medium`. Wins over the config file. |
| `AGY_DEBUG` | `1`/`true`/`on` writes the full trail to the daily log (driver lifecycle, raw bridge traffic). Default off: **only `error` records land on disk** - routine disk writes are zero for regular users, and warnings surface as UI toasts instead. |
| `AGY_APPROVALS` | Approval gate mode: `auto` (default; resolves to `shadow` only when a pi permission extension is detected), `shadow` (force the shadow-tool gate on; refuses to stage on non-builtin `bash`/`write`/`edit` collisions), `dedicated` (hidden `agy_bash`/`agy_write`/`agy_edit` tools that never replace builtins; third-party extensions matching `bash`/`write`/`edit` do not gate them, so `approvals.mode` is the sole policy), `off`. Unknown values fall back to `auto`, so a typo can never force the gate on. Wins over `config.approvals.gateMode`. Works on both engines: stream-json via `--add-dir`, ACP via the staged home's `config/hooks.json` (issue #18). |
| `AGY_APPROVALS_MODE` | Fallback decision when no permission extension answers a gated call: `ask` (interactive prompt), `allow`, `deny` (headless default). Wins over `config.approvals.mode`. |
| `AGY_APPROVALS_GATE_TOOLS` | Which agy native tools the gate covers: `changes` (default; `run_command` and the write/edit family) or `all` (every native tool call: reads map to `agy_read`, everything else to `agy_tool`; bridge MCP tools excluded; adds one round trip per native call; refuses `AskAntigravity` consults while the gate is active). Unknown values fall back to `changes` with a config warning. Wins over `config.approvals.gateTools`. |
| `AGY_CODEMODE_NATIVE_TOOLS` | `allow` (default) or `deny`: under ACP + `bridgeTools: "codemode"`, `deny` rejects the overlapping native file/shell tools with a PreToolUse hook and steers the model to Pi codemode (issue #86; execution-only routing preference, fails open, not a sandbox). Unknown values fall back to `allow` with a config warning. Wins over `config.codemodeNativeTools`. |

## Debug logs

The extension keeps a daily log on your machine, sorted by day:

```
<configRoot>/extensions-data/estebanforge/pi-antigravity-bridge/logs/<YYYY-MM-DD>.ndjson
```

`configRoot` is dirname of pi's agent dir (`~/.pi` by default; `PI_CODING_AGENT_DIR` relocates it).

One JSON record per line. Two verbosity tiers keep the disk cost at zero for regular users: by default only `error` records land on disk - everything routine (turn starts, tool calls, escalations, commands, driver failures) is withheld. Warnings are not lost: the extension toasts each one in the pi UI (bridge tool failures, stalls, timeouts, process exits), so users see them and can report them; deliberate aborts and failures pi already renders as the turn's own error block stay silent. Set `AGY_DEBUG=1` before reproducing a problem for the full trail: per-event driver lifecycle (spawn, exit, session load/new, unparks), turn starts and outcomes, bridge tool calls, escalations and poll traffic, late deliveries, list-tools traffic, recycle causes, and the raw bridge chatter. `/agy doctor` prints the log directory.

Notes:

- Retention: 14 days. Older files are pruned automatically.
- Privacy: prompt text, tool arguments, and tool output never land in the log. Secret-shaped values (tokens, API keys, credentials, header blocks) are redacted, and long strings are truncated. The `auth-url` record strips the login URL's query string.
- Logging never throws: an unwritable directory is skipped silently and retried on the next record.
- SSD wear: default volume is effectively zero until something actually errors. Verbose mode (`AGY_DEBUG=1`) writes more; turn it off after reproducing.

When you report an issue, attach the last day or two of files from that directory. For anything that needs reproduction, run with `AGY_DEBUG=1` once and attach that day's file. They usually contain the exact failure sequence (engine, session, bridge call, error) with no need to guess.

## Development

Build, test, and debug instructions live in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md). For the internal architecture (engines, bridge round-trips, conversation discovery) see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Terms of Service notice

Google's [Antigravity ToS](https://antigravity.google/terms) (Section 6) prohibits abusing the service, and its clause (a) targets "using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software, tools, or services outside the official Antigravity runtime"; the FAQ names tools like Hermes/OpenClaw/OpenCode/Claude Code as the pattern. That targets reusing your credentials in a non-Google harness that calls Google's backend directly.

This extension does not do that. It spawns official, unmodified Google binaries as subprocesses - the `agy` CLI, or the official ACP server when enabled - which perform their own OAuth and make their own calls to Google. This code never sees, extracts, or reuses your token, and never contacts Antigravity's backend. It only reads what the binary itself produces locally: its stream-json output, or its ACP JSON-RPC messages. In the default mode there is no signal that distinguishes "agy launched by pi" from "agy launched by a terminal, an IDE task runner, or cron": same signed binaries, same authenticated calls. Lean agent mode below is different: its request shape is observable (see that section).

Google's reported enforcement to date (the February 2026 suspensions) targeted token-reuse tools, not spawning the official CLI.

pi-antigravity-bridge practical risk is low, near zero. But not zero: the "abuse, harm, interfere with, or disrupt" wording is broad, and Google can suspend accounts at its discretion regardless of whether a breach is provable. Grey area. Safe for now. You should read "news" about this online from time to time.

This is engineering analysis, not legal advice. Use against your own Antigravity account at your own risk; I am not responsible for any consequence to your account.

Lean agent mode carries its own, narrower gray area: see [Lean agent mode](#lean-agent-mode-opt-in-at-your-own-risk).

### Lean agent mode (opt-in, at your own risk)

Lean agent mode spawns the ACP engine with a staged custom agent that excludes agy's default components: the model's tools are the generic `call_mcp_tool` wrapper reaching the bridge MCP server plus agy's native `read_file` (needed to open large images agy offloads to a brain file and hands the model as a `file://` link, issue #89) - no native command/write/subagent tools, and a much smaller first-turn context (measured ~0.6-0.9k vs ~19.3k input tokens on agy 1.5.22; `read_file` adds roughly 2-4k input tokens per request). `read_file` is a native read capability outside pi's tool loop: the model can read any file agy's process can reach (the lean body scopes it to offloaded resources and keeps workspace reads on the pi tools), `codemodeNativeTools: "deny"` does not cover it, and under `approvals.gateTools: "all"` it is gated like any native call (the default `changes` leaves reads ungated). Lean mode with `tools: [read_file]` requires `agy >= 1.6.4`: older pinned builds resurrect the full default native toolset when a `tools:` key is set (no version gate, because `agy` auto-updates). The agent body is generated from the live bridge catalog at spawn (under `bridgeTools: "codemode"` the model works through one codemode script tool; under `"all"` the seven pi builtins are callable by name and extension tools via `bridge_tool_info`, with pi's `codemode` riding as an additive batch surface when active), stages inside the isolated ACP home per spawn (nothing lands in the global agents dir; a global agent named `pi-bridge-lean` is never touched), the tool protocol rides the agent body (all provider prompt notes are suppressed), and session keys gain an `@lean` marker so a flip starts a fresh conversation. Restart applies; bridge-surface changes after a spawn (`/agy bridge`, `/agy tools`) leave the staged body stale until the next pi start. `manage_task`/`list_resources`/`read_resource` stay model-visible (agy keeps them under exclusion), and `read_file` is declared explicitly for offloaded images. ACP engine only.

To enable it, set `"acp": { "leanAgentOptIn": true }` in `~/.pi/agent/antigravity-bridge/config.json` (or the matching `PI_CODING_AGENT_DIR` path), or export `AGY_ACP_LEAN_AGENT_OPT_IN=1`. There is no `/agy lean` subcommand and no settings row: the feature is deliberately invisible in the UI. The pre-rename `acp.leanAgent` and `AGY_ACP_LEAN_AGENT` names are retired - ignored with a config warning, never migrated - so an enablement made before the rename lands disabled until you opt in again under the new names. Any unrelated config save rewrites the file without the retired key, which also removes the warning; only a truthy retired value warns (`false`, what every 1.21.x save persisted, never does).

Why the friction: Antigravity's Additional Terms §6 prohibits "modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop", while the same section explicitly permits running the unmodified harness through supported interfaces - wrapping it via an agent client protocol, calling it as a tool or subagent from another harness, the headless CLI, and "supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins ...)". Lean agent mode uses only supported mechanisms: official unmodified binary, agy's own loop and model calls, a custom agent file selected through the supported `--agent` flag with the supported exclusion frontmatter, tools bridged over MCP. But lean replaces agy's default components and prompt and leaves its native toolset unused (`excludeDefaultComponents: true` also skips your own agents, rules, and customizations), and that replacement is the core of the gray area - it is visible from the outside, too: the first-turn input footprint drops from ~19.3k to ~0.6-0.9k tokens plus `read_file`'s ~2-4k tool schema, a telemetry signature Google can observe, and agy's permission gates see one `call_mcp_tool` call for bridged pi tools (plus native `read_file`, ungated under the default `changes`) instead of the underlying action. A Google reviewer judging by effect rather than mechanism could read this as the §6 repurposing case. The ToS does not settle how the custom-agent carve-out interacts with the repurposing prohibition - a supported feature with unclear terms.

Risks: the worst documented outcome is suspension of your Antigravity access (appeal path exists; the ToS states the broader Google account is untouched), but Google can act at its discretion, the terms can change without notice, and this analysis can go stale. Keep it inside the defensible reading: one user, one account, one quota; do not use lean mode to hide actions from agy's gates; do not pool, share, or automate beyond one person's normal use.

Enable it only if you accept that. Use against your own Antigravity account at your own risk; I am not responsible for any consequence to your account, up to and including loss of Antigravity access. This is engineering analysis, not legal advice.

## Delegation tool: background runs

`AskAntigravity` accepts `background: true` (1:1 with the standalone pi-ask-antigravity extension): the call returns a `bg_` runId at once and the full answer arrives later as an UNTRUSTED-tagged message (secret-redacted) carrying the resume handle. `/agy-stop [runId]` stops a run by id prefix, or the only running one with no argument; the concurrency cap is 4. A stop landing after agy already closed but before the result settles (the discovery window) is refused with "already finished; its result is being delivered" instead of dropping the answer. Background is refused in pi's print/json modes (the process exits before the message could arrive), and `/new`, `/resume`, `/fork`, `/reload` kill in-flight runs. Delegation always spawns a one-shot `agy -p` process - never the ACP or stream-json turn engine.

## License

MIT.
