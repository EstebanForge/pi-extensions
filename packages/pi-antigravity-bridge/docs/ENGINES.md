# Engines

Turns run through one of two engines behind the same provider surface (`config.engine`, default `acp`). A first-run picker explains the choices, and `/agy engine` reopens it. Direct switches work too: `/agy engine acp|stream-json`. Restart applies the switch.

Both engines require the same `agy` CLI installation and use its cached Google credentials. There is no separate ACP binary or second sign-in.

## Native tools and the bridge catalog

On BOTH engines, agy's native tool calls execute agy-side: on ACP after a permission frame (provider Gate C - "the server already executed the tool; nothing parks"), on stream-json through its own loop while pi renders the steps (pi re-executes only read-only calls for card rendering; mutating ones replay through a display-only wrapper). The escalation, poll long-wait, and turn-end handoff machinery covers MCP-routed bridge calls on both engines; a silent native command outlasting the idle guard dies on both (ACP: the bridge's stall guard, observed live 2026-11-26, 10m default since issue #90; stream-json: pi's idle cap, issue #21).

The bridge catalog is where the engines differ: `bridgeTools: "all"` declares pi's core file and shell builtins (read, ls, grep, find, edit, write, bash, powershell) directly on ACP - pi's tool surface is otherwise unreachable there - while stream-json keeps the default-builtin-free catalog (the fallback contract; pi 1.x builtin MCP and tool_search tools bridge on BOTH engines through the proxied pair, issue #34). The system prompt gains an ACP note (only when bash or powershell is actually active; it lists only the active builtins and names the active shell) steering anything longer than a minute onto the bridge shell.

- **acp** (default): `agy acp`, JSON-RPC 2.0 over stdio. Verified live on agy 1.5.3 with text streaming, exact token usage, session resume, bridge tools, separate model/thinking options, and notification-based cancellation.
- **stream-json** (fallback): a persistent `agy` CLI process using the stream-json protocol. Live token usage and conversation resume via `--conversation`.

## First run and CLI setup

On a fresh install, the first interactive pi start opens the engine picker. `acp` is preselected; `esc` decides later and writes nothing.

If `agy` is missing, interactive pi asks once per process before running Google's official installer without blocking bridge startup. Linux and macOS download `https://antigravity.google/cli/install.sh` to a temp file and run it under bash, so an installer that exits early (already-installed notice) cannot surface as a download failure. Windows PowerShell runs `irm https://antigravity.google/cli/install.ps1 | iex`. Headless sessions print instructions once and never install automatically. A bad explicit `AGY_BIN` gets correction instructions instead of a useless install.

After installation, the bridge verifies that agy is available, then asks you to run `agy` in a terminal, complete Google sign-in, and restart pi. ACP requires agy 1.5.3 or newer. An older installation points at `agy update` instead of the installer, which cannot upgrade an existing install. `/agy engine acp` checks availability immediately.

Existing installs clean up the retired ACP server only under `~/.local/opt/agy-acp`. A build must contain `agy_acp_server.par` plus `zip.sha256`, the unpacked `localharness_external` directory, or a matching interrupted `.download-<build>.zip` archive. Interrupted archives and empty build directories are removed too. The managed `current` symlink is removed with those builds. Unmarked binaries, unrelated files, and custom installation paths stay untouched. The retired `acp.bin` key is removed from `<agentDir>/antigravity-bridge/config.json` automatically at startup; the rest of the file keeps its shape. A set `AGY_ACP_BIN` environment variable cannot be removed by the bridge; it is ignored and warns with removal instructions. If the config rewrite fails, the warning names the file and the manual fix. The bridge does not use or delete `~/.gemini/antigravity-acp`: older bridge versions created it, and another ACP client can use it through `--app-data-dir`. `/agy doctor` lists it as another agy dir and never advises removing it.

## Capabilities

| Capability | `stream-json` | `acp` |
| --- | --- | --- |
| Show thinking text | No (token count only) | Yes, when the server sends thought chunks |
| Token usage | Live CLI metrics | Exact server usage; client estimates remain a fallback |
| Image prompt input | Staged temp files plus bridge read tool | Native image blocks |
| Image tool results | Yes | Yes |
| Review-only provider turns | Refused; the CLI does not enforce plan read-only | Refused by the bridge |
| Dynamic model / effort switch | Recycles process on drift | Per-turn `model` and `thought_level` config options |
| Process lifecycle | Persistent `agy` process | Persistent `agy acp` process |
| Session resume | `--conversation <id>` | `session/load` and `session/new` |
| Turn cancel | Kills process group | `session/cancel` notification, with teardown fallback |
| MCP tool bridge | Isolated per-session MCP home (`--gemini_dir`); global registration is the probe-verified fallback | Direct `mcpServers` plus a sanitized private MCP home |
| Pi builtins in the bridge catalog | Core builtins not bridged (native commands run agy-side; catalog keeps the default-builtin-free contract); pi 1.x builtin MCP/tool_search tools bridge through the info/call pair (#34) | Declared directly under `bridgeTools: "all"` (when bash is active in pi); pi 1.x builtin MCP/tool_search tools ride the info/call pair |
| Long silent native commands | Killed by pi's idle cap (issue #21) | Killed by the bridge's stall guard (observed live; 10m default since issue #90) |
| Tool visibility | Native re-exec plus wrapper replay | Display-only native tool cards |
| Context digest | Inline prompt text | `embeddedContext` resource block |
| System prompt | Staged agy agent file | Prepended to the first prompt |
| Gemini quota rate | Custom-agent requests (the staged system prompt rides `--agent`). Google weighted these at 4× quota per token on agy ≥ 1.5.17 and reverted that server-side on 2026-11-30 ([#1890](https://github.com/google-antigravity/antigravity-cli/issues/1890)); it will look for other ways to curb abuse, so verify with `/usage` | Standard rate (no `--agent`) |
| Authentication | Shared `agy` CLI credentials | Shared `agy` CLI credentials |
| Wire protocol | CLI NDJSON stream | JSON-RPC 2.0 over stdio |

## Switching and authentication

Switch with `/agy engine acp|stream-json`, then restart pi. `/agy auth` and `/agy auth-manual` show the shared CLI authentication instructions. `/agy doctor` checks the CLI version and reports the active ACP server version without spending tokens. Sessions are engine-scoped, so switching engines never crosses conversations.
