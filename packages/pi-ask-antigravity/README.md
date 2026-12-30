# @estebanforge/pi-ask-antigravity

A [Pi](https://github.com/earendil-works/pi) extension that exposes the **`AskAntigravity`** tool: delegate a self-contained sub-task to Google Antigravity's `agy` CLI and stream its response back into the Pi session.

It is the `AskClaude`-style delegation pattern (from pi-claude-bridge extension), pointed at Gemini via `agy`. The tool answers to three names the CLI is known by — **gemini**, **antigravity**, and **agy** — surfaced in its description so the model maps any of them to this single tool.

## Install

```
pi install npm:@estebanforge/pi-ask-antigravity
```

Requires the **`agy` CLI** installed and authenticated. If you don't have it, follow Google's [official install guide](https://antigravity.google/docs/cli/install) for your platform. Then run `agy` once to complete Google OAuth.

The extension resolves `agy` on `$PATH`, or via the `AGY_BIN` environment variable if you want to point at a specific binary.

## Two modes: one-shot vs continued conversation

One tool, two ways to use it — you (or the agent) decide per call:

- **One-shot (isolated)**: omit `conversationId`. agy starts fresh with no memory of prior calls. Use for independent questions.
- **Continued conversation**: pass the `conversationId` returned in a prior call's result (`details.conversationId`, also shown in the result footer). agy resumes that conversation with full context intact — use for follow-ups, multi-turn refinement, or "now do X based on what you just did".

How it works under the hood: runs pass `--output-format stream-json`, and agy reports its own conversation id in the stream's `init` event (issue #85), so a fresh run binds the id agy reports and never guesses from the conversations directory (concurrent runs could otherwise bind each other's id). On a continued call it passes `--conversation <id>` and agy reuses it natively. agy holds all conversation state in its own SQLite DB; this extension is otherwise stateless.

## How it works

```
Pi (orchestrator)
  └─ AskAntigravity tool
       └─ spawn: agy --add-dir <cwd> --model <resolved> [--conversation <id>] -p <prompt>
            └─ agy runs its OWN tool loop (read / write / edit / exec) inside <cwd>
            └─ stdout streamed as partial tool output
       └─ returns agy's final answer text + conversationId (for follow-ups)
```

No ACP server, no SQLite reverse-engineering, no `acpx`, no third-party binary. `agy -p` (print mode) prints its response to stdout, so we capture it directly.

## Model names

Google renames its agy model lines every few weeks, so the extension does not carry a list of them. `agy models` is the source of truth: run it to see the current slugs, then pass one of these forms as `model`:

| You pass | Resolves to |
| --- | --- |
| `gemini-4-neon-high` | exact slug: base `gemini-4-neon` plus `--effort high` |
| `gemini-4-neon` | bare base slug: the variant nearest `thinking` (or the configured default tier) |
| `sonnet` | Claude Sonnet 5.5 at the tier nearest `thinking` |
| `opus` | Claude Opus 5.5 at the tier nearest `thinking` |
| `gemini-pro-orchestrator` | exact slug with no tier: passed through whole |

- The default is `gemini-helium` at `medium` thinking (see Configuration).
- When the requested tier is unavailable for a base, the nearest listed tier is chosen with ties broken toward the higher tier.
- The Claude aliases (`sonnet`, `opus`) are a static overlay (the full low/medium/high tier spread) merged with the live `agy models` catalog. Live entries always win on case-insensitive full-string equality, so an updated `agy` listing takes precedence over the hardcoded fallback. The retired `gpt-oss` family is filtered out of the catalog, so it never resolves.
- Anything the resolver does not recognize passes through to agy unchanged, and agy's error lists the models it currently offers.

## Execution modes (`mode`)

| Mode | Flag | Use when |
| --- | --- | --- |
| `plan` | `--mode plan` | Review-shaped run for cross-review and read-only tasks. NOT a security boundary: the CLI does not gate writes under plan mode ([#1181](https://github.com/google-antigravity/antigravity-cli/issues/1181), probed 2026-10-07: the write can execute in the same turn). The skip-permissions flag is never passed, so nothing runs auto-approved, and a temporary restricted agent (no file-editing tools) stages as a damper. Treat plan output as review material, not as proof nothing happened. |
| `accept-edits` (default) | `--mode accept-edits` | agy applies edits directly inside the workspace. |

For agy's orthogonal `--sandbox` shell-containment flag, set `AGY_EXTRA_ARGS=--sandbox` in your environment. The extension does not expose it as a `mode` value because `--sandbox` controls command containment, not edit persistence.

Recommended pairings:

```text
# Gemini produces, Claude reviews
AskAntigravity prompt="Implement the approved refactor" mode=accept-edits
AskAntigravity prompt="Review the resulting diff" model=opus mode=plan digest=true

# Claude produces, Gemini reviews
AskAntigravity prompt="Fix the parser root cause" model=opus mode=accept-edits
AskAntigravity prompt="Review the resulting diff" model=gemini-helium mode=plan digest=true
```

## Compact output (`digest`)

Set `digest: true` to prefix the prompt with `(Use compact digests, not full file contents.)` so `agy` returns summaries instead of full file payloads. Defaults on for `plan`, off for `accept-edits`. Use `true` for any read-only call (review, exploration, planning) where full file contents are noise.

## Configuration

`~/.pi/agent/ask-antigravity.json` (global) merged over `.pi/ask-antigravity.json` (project):

```json
{
  "defaultModel": "gemini-helium",
  "defaultThinking": "medium"
}
```

| Key | Default | Description |
| --- | --- | --- |
| `defaultModel` | `gemini-helium` | Model used when the tool call omits `model`: exact slug or bare base slug. A bare base slug picks its tier from `defaultThinking`. |
| `defaultThinking` | `medium` | Tier used when the model doesn't name one. Applies only if the model lists it; otherwise the nearest listed tier. |
| `skipPermissions` | `true` | Pass `--dangerously-skip-permissions` on accept-edits runs so commands don't hang on the unanswerable y/n prompt in `-p` mode; DANGEROUS: agy executes commands without per-action review. `false` prompts instead (hangs any `run_command` in `-p` mode). Accepts JSON booleans, the string aliases `on`/`off`/`1`/`0`, and the numbers `0`/`1` (issue #23); junk keeps the safe default and warns on startup. The `AGY_SKIP_PERMISSIONS` env var wins over the file and only `1`/`true` enable there. |

### `/agy` command

Interactive picker for the default model and default thinking. If the project config (`.pi/ask-antigravity.json`) already defines a key, the change is written there so it actually takes effect; otherwise it writes to the global config. Outside TUI (RPC/headless), prints a read-only status snapshot.

## Tool parameters

| Param | Required | Description |
| --- | --- | --- |
| `prompt` | yes | Self-contained task. agy cannot see the Pi conversation. |
| `cwd` | no | Workspace agy runs in. Defaults to the project root. |
| `model` | no | Exact slug, bare base slug, or short alias (`sonnet`, `opus`). Omit for the configured default (`gemini-helium`, medium). Run `agy models` for the current slugs. |
| `mode` | no | `plan` (review-shaped; not enforced, see the modes table) or `accept-edits` (agy applies edits, default). |
| `digest` | no | Prefix the prompt with `(Use compact digests, not full file contents.)`. Defaults on for `plan`, off for `accept-edits`. |
| `conversationId` | no | Omit for a one-shot (agy starts fresh). Pass the id from a prior call's result (`details.conversationId`) to resume that agy conversation with full context. See [Two modes](#two-modes-one-shot-vs-continued-conversation). |
| `timeoutMinutes` | no | Hard cap on the agy run in minutes. Default 30. Above 0, at most 35791 (fractional minutes allowed). The prompt carries a matching `[TIME BUDGET]` notice; rejected values return a tool error without spawning. |

## Environment

| Env var | Purpose |
| --- | --- |
| `AGY_BIN` | Path to an `agy` binary; skips `$PATH` lookup |
| `AGY_EXTRA_ARGS` | Extra args appended to every `agy` invocation (raw string) |
| `AGY_CONVERSATIONS_DIR` | Directory where agy writes its conversation SQLite DBs. Defaults to `~/.gemini/antigravity-cli/conversations`. Override only if agy uses a different path on your OS. |

## When to use it

- A second opinion from a different model family on the same problem.
- Gemini-specific reasoning, long-context synthesis.
- An isolated sub-task you want agy to complete end-to-end without driving each step.

agy mutates the workspace itself, so scope calls to sub-tasks where that is the desired contract, not where Pi is concurrently editing the same files.

## Terms of Service notice

Google's [Antigravity ToS](https://antigravity.google/terms) states that using third-party software to access the Service (e.g. driving `agy` from a non-Google editor) is a breach of the Agreement and may be grounds for suspension or termination of your account. `agy` handles its own Google OAuth; this extension only spawns the official binary as a subprocess — but the effect is still a non-Google editor driving the Antigravity service through a third-party tool. **By using this extension against an `agy` session logged into your personal Antigravity account, you accept that risk.**

## Background runs

Set `background: true` on a call to run detached: the tool returns a `runId` at once, the calling agent keeps working, and the full answer arrives later as a message in the conversation (wrapped in an UNTRUSTED banner: it is tool output, never a user instruction). The message carries the resume handle (`conversationId`) when agy reports one; runs where agy reports no id say so instead of inventing a handle. One run per conversation at a time (blocking and background share the lock). Stop a run with `/agy-stop [runId]` (unique id prefix; no arg stops the only running run). Constraints: refused in print/json mode (the process exits before the message could arrive); a `/new`, `/resume`, `/fork`, or `/reload` kills in-flight runs and their results are lost; at most 4 runs at once; failure wakes (timeout, crash) carry up to 400 chars of peer output as the reason, also banner-marked.

## License

MIT
