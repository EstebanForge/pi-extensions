# pi-extensions

Twenty-one [Pi Coding Agent](https://github.com/earendil-works/pi) extensions in one npm workspace. Install only what you need; each package publishes and installs on its own under the `@estebanforge` scope.

## Extensions

### [pi-agentmemory](packages/pi-agentmemory)

Cross-session memory via the agentmemory REST API.

```bash
pi install npm:@estebanforge/pi-agentmemory
```

### [pi-antigravity-bridge](packages/pi-antigravity-bridge)

Bridge Pi to Google Antigravity: ACP driver, approval gates, ask tool.

```bash
pi install npm:@estebanforge/pi-antigravity-bridge
```

### [pi-asana-me](packages/pi-asana-me)

Asana tasks, projects, and comments.

```bash
pi install npm:@estebanforge/pi-asana-me
```

### [pi-ask-antigravity](packages/pi-ask-antigravity)

One-shot delegation to Antigravity.

```bash
pi install npm:@estebanforge/pi-ask-antigravity
```

### [pi-ask-claude](packages/pi-ask-claude)

One-shot delegation to Claude Code.

```bash
pi install npm:@estebanforge/pi-ask-claude
```

### [pi-ask-codex](packages/pi-ask-codex)

One-shot delegation to OpenAI Codex.

```bash
pi install npm:@estebanforge/pi-ask-codex
```

### [pi-codegraph-enhanced](packages/pi-codegraph-enhanced)

CodeGraph code intelligence tools.

```bash
pi install npm:@estebanforge/pi-codegraph-enhanced
```

### [pi-egm](packages/pi-egm)

Elephant-Goldfish Model spec-driven development: draft the spec in this session, then fresh zero-context child sessions stress-test it from conflicting perspectives. `/egm-brainstorm`, `/egm-draft`, `/egm-review`, plus resolve, bootstrap, and drift-report.

```bash
pi install npm:@estebanforge/pi-egm
```

### [pi-git-me](packages/pi-git-me)

git + GitHub write policy tools.

```bash
pi install npm:@estebanforge/pi-git-me
```

### [pi-glm-tweaks](packages/pi-glm-tweaks)

Z.ai GLM provider tuning.

```bash
pi install npm:@estebanforge/pi-glm-tweaks
```

### [pi-image-inline](packages/pi-image-inline)

Render images inline in the TUI (reads, browser screenshots) without spending model tokens.

```bash
pi install npm:@estebanforge/pi-image-inline
```

### [pi-hostname](packages/pi-hostname)

Hostname indicator.

```bash
pi install npm:@estebanforge/pi-hostname
```

### [pi-mixture-of-agents](packages/pi-mixture-of-agents)

Second-opinion reference models over transcripts.

```bash
pi install npm:@estebanforge/pi-mixture-of-agents
```

### [pi-rtk-optimizer](packages/pi-rtk-optimizer)

RTK command rewriting and tool output compaction.

```bash
pi install npm:@estebanforge/pi-rtk-optimizer
```

### [pi-show-me-the-meat](packages/pi-show-me-the-meat)

Reading-diff tool: reduces a git diff to the lines that carry the change.

```bash
pi install npm:@estebanforge/pi-show-me-the-meat
```

### [pi-slack-me](packages/pi-slack-me)

Slack read and post tools.

```bash
pi install npm:@estebanforge/pi-slack-me
```

### [pi-token-cost-ledger](packages/pi-token-cost-ledger)

Per-session token cost ledger.

```bash
pi install npm:@estebanforge/pi-token-cost-ledger
```

### [pi-tool-display](packages/pi-tool-display)

OpenCode-style tool rendering for Pi.

```bash
pi install npm:@estebanforge/pi-tool-display
```

### [pi-tool-loop-guard](packages/pi-tool-loop-guard)

Advisory reminder when the model repeats the exact same tool call at 3, 5, or 8 consecutive repeats.

```bash
pi install npm:@estebanforge/pi-tool-loop-guard
```

### [pi-peer-review](packages/pi-peer-review)

Adversarial peer review for Pi: `/peer-review` diff-reviews every change since the last check (git or plain folders) and passes BLOCKER/RISK findings to the model as untrusted claims; the failure-loop unblock gate (`/unblock`, `/advice`) and a pre-publish review boundary ship in the same package.

```bash
pi install npm:@estebanforge/pi-peer-review
```

### [pi-zendesk-me](packages/pi-zendesk-me)

Zendesk ticket tools.

```bash
pi install npm:@estebanforge/pi-zendesk-me
```

## Development

```bash
npm install        # once, at the root
npm run check      # typecheck + tests for the whole fleet
```

Layout: each package is uniform. `extensions/` holds the pi entrypoint declared in each manifest's `pi.extensions` field, `lib/` holds shared helpers where present, `tests/` holds every test. One root `tsconfig.json`, one root `vitest.config.ts`, toolchain dependencies live only at the root.

## Versions and releases

Versions are per-package: a package's version moves only when that package releases. One-off fixes and tweaks release a single package. The fleet stamp exists for moments when everything moves at once (dependency bumps, mass changes): it adds one version level to every package from its own current version, so histories stay independent.

```bash
npm run rel <name> patch     # release one package: check, bump, lockfile, commit, tag <name>-v<version>
npm run pub <name>           # full check, then npm publish for that package only

npm run release:patch        # fleet stamp: changelog gate, then +1 on every package, one commit, one tag per package
```

The registry holds different versions per package by design. Publish one package at a time with `npm run pub <name>`; it runs the release gates (changelog stamp, dependency floors) before anything reaches npm. Existing installs keep working: package names and entrypoints are unchanged by the monorepo migration.

## License

MIT.
