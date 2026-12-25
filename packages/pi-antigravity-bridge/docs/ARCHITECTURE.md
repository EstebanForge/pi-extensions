# Architecture

How the provider works internally. For build/test/debug workflow see [DEVELOPMENT.md](./DEVELOPMENT.md).

## Engine

The provider ships two turn engines behind one contract (`TurnDriver`,
`src/driver-types.ts`): the default **ACP engine** (bottom of this doc) and the
fallback **stream-json engine** (below). Turns are fed over stdin; agy emits NDJSON events on stdout; the driver parses them and streams text into pi token by token. Conversation binding comes from the `init` event, tool steps arrive as typed events (no protobuf decoding), and token usage is live.

Shared infrastructure: session binding (`sessions.json`), runtime config, the `AskAntigravity` tool, the MCP tool bridge surface, and the G1 context digest (self-gating, on by default - see below).

## Module map

```
extensions/index.ts   pi extension entry: provider registration, model discovery, /agy command, lifecycle notices
src/provider.ts       streamSimple: pi Context -> agy turn -> pi event stream; owns the G9 round-trip store and the G1 digest
src/driver.ts         stream-json driver: persistent agy process, turn serialization, conversation binding, park-paused caps (the overall cap resumes its remaining budget on unpark; the idle cap re-arms a fresh window)
src/stream-events.ts  agy NDJSON event parser (init / step_update / result) + usage mapping onto pi's Usage
src/native-tools.ts   maps agy read-only tool steps to real pi builtins (read/ls/grep/find) for native re-execution
src/skills.ts         activate_skill bridge: exposes the pi Agent Skills catalog to agy, answered by the bridge directly
src/discovery.ts      DELETED (phase 4 done): conversation-id binding for the AskAntigravity one-shot tool now lives in pi-ask-shared's peer adapter (peers/antigravity), which ask-tool consumes
src/models.ts         agy models -> pi Model projection (full catalog, per-model effort)
src/sessions.ts       atomic JSON store: pi session -> agy conversation + watermark
src/config.ts         persisted runtime config (engine + acp block, bridgeTools, digest, mode, model/thinking defaults)
src/daily-log.ts      daily NDJSON support log (one file per day, 14-day retention, secret redaction, AGY_DEBUG verbose gate); fed by both drivers, the bridge, round-trips, /agy, and ask-tool
src/redact.ts         redactText(): pattern-based secret scrubbing for free text, word-boundary anchored, applied where stderr tails and error strings leave their holders
src/ask-tool.ts       the AskAntigravity one-shot delegation tool (model/thinking defaults)
src/mcp-server.ts     MCP tool bridge server: ferries tools/list + tools/call; calls park in the provider round-trip. Also the approval park: POST /approval (ticket early-ack) + GET /approval/<id>, fail-closed on timeout/unwired/close
src/bridge-catalog.ts the live bridge catalog: filters pi's tools per tools/list AND per tools/call by the active set, bridgeTools mode, /agy tools hides, the bridge's own tools, and the engine (ACP "all" declares pi's core file and shell builtins directly, powershell included (issue #83); stream-json keeps the default-builtin-free catalog; pi 1.x builtin MCP/tool_search tools bridge through the info/call pair on BOTH engines, issue #34)
src/mcp-registration.ts registers/unregisters the bridge in ~/.gemini/config/mcp_config.json for the stream-json CLI (per-pid, atomic, stale sweep) and flips our entries off around AskAntigravity spawns (refcounted; session start re-enables)
src/approval-gate.ts  shadow tool factory (bash/write/edit): marker calls are ticket-verified approval round-trips, non-marker calls delegate; maps agy native tools onto the shadow surface
src/approval-detect.ts third-party pi permission-extension detection; resolves approvals.gateMode auto (off until a gate extension exists)
src/approval-hook.ts  merge-safe .agents/hooks.json staging (PreToolUse) + generated 0600 early-ack/poll hook script; staged timeout exceeds the park budget (hook timeouts soft-pass)
src/diff-render.ts    stream-json: render agy's file edits as git diffs in pi's thinking stream; formatInlineDiff (no git) renders ACP's native diffs
src/engine-picker.ts  first-run onboarding: engine picker overlay (SelectList + DynamicBorder), first-run gate (no config file + no AGY_ENGINE), agy binary detection (PATH / AGY_BIN), missing-CLI toast copy
src/driver-types.ts   TurnDriver contract shared by both engines (request/handle/snapshot types)
src/frame-guard.ts    stdout frame ceiling + known-noise line filtering shared by both readers (ACP jsonrpc + stream-json driver)
src/acp/jsonrpc.ts    NDJSON JSON-RPC 2.0 framing with line buffering, a 32 MiB frame ceiling, noise filtering, and typed error results
src/acp/connection.ts ACP server process + protocol (initialize, session/new+load, prompt with image/resource blocks, config options, cancel probing, parked permission answering)
src/acp/events.ts     session/update -> DriverActivity mapping (pure; probe-frame regressions pinned)
src/acp/driver.ts     AcpDriver: serialized turns, park-paused caps (same semantics as stream-json), Gate D abort, connection-scoped exit handling, reconnect/agentInfo snapshots
```

No generated protobuf code, no SQLite dependency.

## Stream-json engine

### Process and events

The driver spawns `agy --input-format stream-json --output-format stream-json` once per provider and keeps it alive across turns (`/agy doctor` shows the reuse counter). A turn writes the prompt to stdin and reads NDJSON events until the terminal `result`:

| event | meaning |
| --- | --- |
| `init` | conversation binding (`conversation_id`); the driver remembers it and resumes later turns via `--conversation <id>` |
| `step_update` | `user_input` / `checkpoint` / `agent_response` / `tool` steps; agent text arrives as `text_delta` on live agy (1.1.13+), with `usage` attached |
| `result` | terminal; live builds report status `SUCCESS` (older builds `OK` - both accepted) |

Unknown event kinds parse as `{kind:"unknown"}` so a future agy release degrades instead of crashing the reader loop. Shapes were captured from live output and cross-checked against tianzuo/pi-antigravity `lib/events.ts` (MIT).

Usage maps onto pi's `Usage` (input/output/thinking/cache-read tokens). Cost stays zero unless the model carries a price (pi's `modelOverrides.<id>.cost` in `models.json`); priced models get `usage.cost` from the reported tokens (issue #49).

### Tool round-trip (G9)

The MCP bridge server executes no tools itself. A `tools/call` parks in the provider's round-trip store; the provider ends the current pi assistant message with a `toolUse` stop reason for the real pi tool; pi executes it in its own loop (native cards, permissions, hooks); the `toolResult` completes the parked MCP response on the next stream call. Public APIs only. Slow calls early-ack after ~20s (120s for delegation-shaped tools) with a `STILL RUNNING` poll handle; `bridge_poll_result` long-waits up to 110s per call, and after three still-running answers the poll answer arms a turn-end handoff whose settled result is strand-swept into the next conversation prompt (issue #29).

Display follows the same split: agy read-only steps (`view_file`, `list_dir`, `grep_search`, `find_by_name`) re-run as real pi builtins via `native-tools.ts`, so their cards render with pi's own renderers. Mutating and agy-specialty steps replay through a display-only `antigravity` wrapper tool - recorded output only, nothing re-executes. The skills bridge exposes one `activate_skill` tool whose enum is the pi Agent Skills catalog; the bridge answers it directly, no round-trip.

### Retry recovery (issue #8)

When pi retries a failed turn, pi core drops the failed attempt from the projected context (`_omitRecoveryAttempt`), which can leave a `toolResult` or assistant message as the transcript tail: no user prompt, no pending park, nothing late. The fresh pass used to hard-error "No user message to send to agy.", an error pi does not retry (one report stalled ~6h on it). With a bound conversation, the provider instead re-opens it with a synthetic resume prompt ("the previous attempt failed and was discarded... do not repeat completed actions"); the digest is skipped on resume turns, and the guard stays for unbound conversations and empty transcripts. The binding is written at the first park, not only on a completed OK pass, so a first-ever turn that parks and then dies still leaves a conversation the retry can resume into. Tombstones stay in-memory: after a process restart a tool result that never reached agy is lost (agy may repeat the call or proceed without it); persisting tombstones cannot help the crash case anyway, since a crash never runs the tombstone write.

### Context digest (G1)

By default the prompt agy receives is only the latest user message: agy keeps its own history. When `config.digest` is on (default; `AGY_DIGEST`, `/agy digest`), the provider prepends a DELTA digest of pi-side context agy was not spawned for - compaction summaries (each one ships once, content-keyed), other-provider turns, pi-tool results - and a conversation freshly opened by a mid-session switch also gets own-provider turns (fresh mode: agy's DB holds nothing yet). The digest is self-gating: an empty delta ships nothing, so pure antigravity sessions keep byte-stable prompts and agy's server-side prompt cache intact. Bridge round-trips deliver tool results through the bridge, not the digest. `/agy digest off` restores the old prompt-only behavior.

### Removed: the legacy-sqlite engine (1.3.2)

The pre-1.3.0 engine (spawn `agy -p`, poll the SQLite conversation DB, decode protobuf step payloads) was removed in 1.3.2. agy 1.1.18 changed the step-row storage to a two-phase write (a metadata-only placeholder row that grows in place), which the polling decoder read once as an empty placeholder and never re-read: turns completed with the full reply in the database and zero text streamed to pi (issue #1, reported by @imatimba). The engine reverse-engineered an undocumented storage format, so every agy storage change risked repeating that silent failure. The stream-json engine shares none of that code path and is unaffected by storage-format changes. `AGY_ENGINE` and the `engine` config key are gone; a stale value in an existing `config.json` is ignored.

## ACP engine (default, agy CLI)

`config.engine: "acp"` (or `/agy engine acp`) routes turns through `agy acp`
over JSON-RPC stdio. The server ships in the required agy CLI and shares its
cached credentials. Both engines remain maintained peers. The retired
standalone server is never spawned; its marked managed builds are removed at
startup and old binary overrides are ignored.

Modules: `src/acp/jsonrpc.ts` (framing/correlation), `src/acp/home.ts` (private MCP config with shared CLI state), `src/acp/connection.ts`
(process + protocol methods + parked permission answering),
`src/acp/events.ts` (update mapping, pure), `src/acp/driver.ts`
(`AcpDriver`). Both engines implement `TurnDriver`; `provider.ts` depends on
the interface only and is otherwise unchanged. ACP is also where the bridge
catalog declares pi's builtins directly (`bridgeTools: "all"`; see
[ENGINES.md](./ENGINES.md)) and where the `acpToolNote()` prompt steers long
commands onto the bridge shell (bash or powershell) - on this engine a silent native command past
the stall guard is killed agy-side with no result.

Phase-2/3 additions (all ACP-only, verified live):

- **Images**: pi image attachments ride as typed content blocks in the
  prompt array on ACP; on stream-json they stage to per-turn temp files and
  arrive through the bridge read tool result (`src/prompt-images.ts`), so
  both engines accept image attaches. Tool-RESULT images ride both engines;
  see PI-BRIDGE-GAPS.
- **Digest delivery**: with `config.digest` on, ACP ships the G1 digest as
  a native `embeddedContext` resource block (images → resource → text);
  stream-json keeps it inline. Same cache churn either way.
- **Tool display (Gate C)**: ACP tool steps render as thinking labels -
  native re-exec and wrapper replay are retired on ACP turns (the server
  already executed the tool). Edits render their server-supplied diff
  (`tool_call content[]` → `formatInlineDiff`, no git subprocesses).
- **Diagnostics**: the ACP snapshot reports reconnects (connections beyond
  the first: Gate D kills + stale-exit replacements) and the handshake
  `agentInfo` name/title; `/agy doctor` surfaces both.

Native agy inherits global MCP servers, so every ACP connection stages a private `--gemini-dir`. The staging directory links the shared CLI app-data and copies global MCP config without any `pi-bridge` or `pi-bridge-<pid>` entry. Foreign MCP servers remain available; another pi session cannot be called through this ACP process. Homes live under `<agentDir>/antigravity-bridge/acp-homes`, outside MCP server teardown. Connection exit removes the staged home; a pid-based startup sweep handles crash leftovers even when bridge tools are disabled.

Engine-specific behavior: session ids are scoped per engine
(`sid:<x>@acp`); model and thinking level ship as separate `model` and
`thought_level` options and are re-applied after every server restart;
`session/load` history replay is swallowed; abort sends the `session/cancel`
notification and falls back to teardown if the prompt does not settle;
agy 1.5.3 returns exact per-turn usage, with estimates retained as a fallback.
The historical standalone-server captures remain in
docs/ACP-PROTOCOL-REFERENCE.md for archaeology only.
