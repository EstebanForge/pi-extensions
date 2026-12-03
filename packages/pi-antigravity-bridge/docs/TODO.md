# TODO

## 1. Approval gate: live end-to-end verification

The gate is wired and unit-pinned but has never run against a live
agy turn. Enable it, drive an agy turn that mutates a file, and watch the
round trip: PreToolUse hook -> POST /approval park -> shadow toolUse ->
decision -> hook stdout -> agy enforces.

- Enable without a third-party extension: `AGY_APPROVALS=shadow AGY_APPROVALS_MODE=ask` (interactive pi; headless denies). Deny path: a fake gate extension that blocks marker calls (`pi.on("tool_call")` + `{block: true, reason}`).
- Probe artifacts live outside the repo: `~/tmp/pi-antigravity-bridge-probes/` (run scripts via `npx tsx` from the repo cwd - they import src/*.ts).
- Live-behavior risks to watch: hook timeout soft-passes (V3) - the staged timeout must keep exceeding the park budget; denied calls emit no `tool_call` session/update frames on ACP (V2); edit-class arg names beyond `create_file` are docs-attested, never live-captured - check the confirm-dialog text on a real `run_command` and a real `replace_file_content`.
- On pass: clear the "NOT yet live-verified" notes (AGENTS.md, this file).

Update 2026-11-25 (partial): the round trip has run live once - the issue #28
author reported a gated `write_file` denied and an allowed one running with a
worktree guard - and the print-mode hook probe (agy 1.5.17, 2026-11-25) fired
a real PreToolUse hook from an add-dir. Still missing: OUR probe artifact
with the full chain captured (hook stdout -> agy enforcement) per the
checklist above.

## 2. Explicit `antigravity_approve` variant (dedicated mode)

`approvals.gateMode: "dedicated"` currently stages the same shadow tools
(warn-logged remap). Planned: one registered tool `antigravity_approve` with
input `{toolName, args}`, for setups that prefer explicit names (gotgenes
`shellTools` alias users). Full v2 spec preserved in git history:
`dd7845b:docs/TODO.md` (sections 2.1-2.9).

## 3. ACP permission parking: live end-to-end verification

The park is wired and pinned against the fake ACP server but has never run
against a live agy server. Drive an ACP turn that triggers
`session/request_permission` (skipPermissions off), pick from the dialog,
and confirm the server resumes; then repeat the identical request and
confirm the always-memory answers without a second dialog.

- Probe setup lives outside the repo: `~/tmp/pi-antigravity-bridge-probes/` (run scripts via `npx tsx` from the repo cwd).
- Live-behavior risks to watch: how the real server handles a `cancelled`
  outcome (our deny when it offers no reject option), and whether the
  dialog park holds the turn open as long as the fake server does.
- On pass: note it here and clear the caveat in docs/APPROVAL-GATE.md.

## 3b. Approval gate on ACP: DELIVERED via the staged home (issue #18)

RESOLVED for hook delivery: the agy ACP server honors PreToolUse hooks from
the staged home's `config/hooks.json` - the same per-pid private channel
stageAgyHome already uses for the MCP config (probed live on agy 1.5.12,
2026-11-19, `scripts/probe-acp-hooks.mjs`: workspace control and the staged
home both FIRED on turns that called run_command; an `--add-dir` passthrough
fires too but the staged home is the isolation-correct channel). The
connection now merges the session's gate group into the staged home at spawn
(`mergeGateGroupIntoAcpHome`, no-op when the gate is off). The gate wiring
itself stays load-latched: enabling or disabling the gate mid-session takes
effect on the next pi session, same as stream-json staging.

Still open:

- Drive a REAL gated mutating turn end-to-end on a live ACP server (hook
  fires -> POST /approval park -> shadow toolUse -> extension decision),
  per section 1's stream-json equivalent.
- Probe evidence covers `run_command` turns on agy 1.5.12 only; file-write
  tools share the hook matcher so a gap is unlikely, but an agy floor check
  or a re-probe on 1.5.11 would close it (the wiring already warns when an
  older agy serves a gated ACP session).
- Defense in depth: log `approval-bypass-detected` when a native mutating
  ACP tool_call arrives with no matching /approval ticket, so a silent
  delivery failure on any agy build is visible.

## 4. agy `verbosity` setting: probe and adopt for both engines

agy's Settings screen exposes Verbosity (low / medium / high; docs key
`verbosity`): "Controls how much detail is shown for the agent's tool calls,
commands, and thoughts" - high shows every tool call, command, and thought in
full. Upstream changed the default from high to medium at some version (their
CHANGELOG: conversation view now groups related tool calls and thoughts into
concise summaries), so bridge turns likely receive SUMMARIZED thought/step
payloads on default installs. Screenshots: clip-20261007-0803/04/05
(settings, picker, high selected; local clip2zen dir, not in repo).

Worth probing because it touches several bridge surfaces on BOTH engines:

- stream-json: do `agent_thought` frames carry full text at high (today the
  driver's THINKING_TOKEN_FLOOR=64 implies text is often missing), and do
  tool steps arrive per-call instead of grouped? diff-render and the
  /agy tasks logs could get richer inputs.
- ACP: same question for `session/update` thought chunks and `tool_call
  content[]` (Gate C) - fuller diffs/paths/commands per frame.
- Mechanism: locate where the setting persists (agy settings.json? which
  path?), whether it is readable programmatically, and whether a non-TUI
  override exists (flag or settings key we can set per session without
  touching the user's interactive choice).
- Decision after the probe: a bridge config knob (passthrough or a
  documented "set agy Verbosity to high" note), or leave as-is if medium
  frames already carry everything the bridge consumes (verify, do not
  assume: compare one real turn's frames at low vs medium vs high).

## 5. readOnly with real enforcement (blocked on upstream / gate verification)

`readOnly` shipped fail-closed (2026-10-07): provider turns under it are
refused, because NO agy primitive enforces review-only on provider turns
(probe-proven: plan is a no-op with --disable-slash-commands and still writes
without it; --agent toolsets are ignored on stream-json; file writes bypass
permissions). Upstream report filed with the probe artifacts.

Enforcement paths to re-evaluate:

- Upstream fix (preferred): a real stream-json review-only gate, or honored
  --agent toolsets, or permission coverage for file writes. Re-test the four
  probes in ~/tmp/pi-antigravity-bridge-probes/ro-*.mts after any upstream
  release; if writes get gated, readOnly flips from refusal to plan-forcing.
- Approval-gate enforcement (our side): force `approvals` on under readOnly
  with a deny policy for mutating native tools. The hook staging exists and
  the hook firing is live-verified (2026-09-22), but the full
  park -> shadow toolUse -> decision round-trip is NOT yet live-verified
  (TODO 1). Do not build on it before that round-trip is proven; a deny-only
  hook script is a small variant of the staged gate.

Update 2026-10-07 (post-upstream-report): the report is filed as
google-antigravity/antigravity-cli#1181 (headless angle on #295). The probe
round also disproved two earlier beliefs, now corrected in README and the
refusal texts: (1) the -p path does NOT gate plan writes either (an earlier
"gated" observation was the command auto-deny, not plan mode); (2) an --agent
file outside the discovery root silently no-ops (agy accepts unknown agent
names), so the 2026-09-28 restricted-toolset claim needs a re-probe on 1.3.x
at the real discovery root before being relied on. Enforcement paths above
are unchanged, but AskAntigravity's plan mode must no longer be described as
"enforcing": only its staged restricted agent adds a toolset-level damper.

6. Parked-turn stranding on mid-turn config flip (peer-review caveat, 2026-10-07): turning readOnly or mode=plan on while a bridge tool call is parked mid-agy-turn makes the CONTINUATION turn refuse; the live agy turn is never resolved or aborted and waits out turnTimeoutMin. Consider aborting parked turns when the refusal fires.

7. systemPrompt 429s (issue #18 P3): NO bridge fault found, probed 2026-11-19 (`scripts/probe-sysprompt-429.mjs`, agy 1.5.12, healthy account). The staged carrier turns the reporter blamed all pass - baseline 12s, carrier `model: inherit` at 14KB 7s and at 80KB 7s, all answering exactly - killing the reporter's per-request-size theory (the carrier is an agent FILE, so the issue #2 ~25KB prompt-input cap never applied), and agy's session logs show the inherit carrier runs on `gemini-3.8-flash-high`, with a staged-home `--effort low` run resolving to `gemini-3.8-flash-low`: inherit follows the CLI `--model`/`--effort`, no separate quota bucket, and staged-home agent resolution works. The reporter's 429 RESOURCE_EXHAUSTED storms (agy 1.5.11, every turn ~2.5 min x4 while a direct `agy --print` succeeded) are NOT reproduced and NOT explained: their `/usage` showed 99% weekly and 100% five-hour quota REMAINING, so plain exhaustion contradicts the report too - cause unidentified, likely version- or account-specific; 1.5.11 could not be probed (agy auto-updates). Side finding from the pinned comparison variant: agy 1.5.12 silently drops custom agents whose frontmatter pins a model slug (`model: gemini-3.8-flash` never enumerates; only `model: inherit` does), so hand-pinning a carrier model is impossible on this build - production always writes inherit and is unaffected.

8. Release-verification leftovers (2026-11-26, pre-1.15.3):

- Live handoff smoke on stream-json: the ACP smoke passed end to end (2026-11-26, real agy: escalation → four polls → handoff → strand delivery → the model continued and reported the late-delivered marker); the stream-json leg is unverified (429 quota on all three catalog models) and the CHANGELOG discloses it.
- Approvals-asymmetry decision: bridged tools execute pi-side and are not gated by `approvals.mode` or `skipPermissions` (pre-existing for extension tools; since the ACP catalog change also true for bash/edit/write, and the ACP prompt note steers agy there). Documented in README/CHANGELOG; the stricter arm - withhold mutating builtins on ACP when `skipPermissions` is false and no pi gate is active - needs a product decision.
- Deferred review nits: serve the handoff answer at poll entry when the count is already at the cap (saves the last 110s hold); reconcile the ack's "do other work between polls only when genuinely useful" with the system note's poll-first wording; consider a minor bump instead of patch (the ACP catalog widens the model-visible tool surface); no test pins `getBridgeTools`' engine wiring (index.ts) - only the catalog unit tests and the factory prompt probe cover it indirectly.

## 9. Native ACP session fork for /fork and /tree branches (mechanism verified, unbuilt)

- Verified on agy 1.5.23 (2026-12-03, ad-hoc probe; reproduction `scripts/probe-acp-fork.mjs` with frame logging): `session/fork {sessionId}` returns a fresh session id, the fork inherits the parent's context (code-word probe: parent learned PAPAYA, unprompted fork answered it), the parent stays live, and `initialize` advertises `sessionCapabilities.fork: {}`. Full facts in docs/ACP-PROTOCOL-REFERENCE.md (`## session/fork`).
- Today: pi `/fork` and `/tree` branch jumps wipe extension module state, the ACP driver respawns, and the provider replays the duplicated history into a fresh agy session (replay cost plus drift risk between pi's view and agy's conversation state).
- Goal: on branch creation, call `session/fork` against the live agy session at the branch point and rebind the new pi session to the forked id in the sessions store, so agy-side context is inherited instead of replayed.
- Fast path: branch point == current tip -> fork the live session directly, zero replay. Slow path: branch point behind the tip (mid-history `/tree` jump) -> fork first, then `session/load` the fork to the right turn or replay only the delta; needs the message-count digest machinery in provider.ts (already tracks boundary mutations under /tree, /fork, context-hook rewrites) to resolve the fork point.
- Open questions (probe before building): does `session/fork` work against a session owned by a dead connection (the driver respawn may kill the connection before we can fork; if not, fork BEFORE respawn or keep the connection alive across the rebind); does the forked id `session/load` after a process restart (persistence); fork of a lean staged session; parked turns at the branch point.
- Rejected pattern: onprs's `VACUUM INTO` clone of agy's conversation SQLite db (their turn-coordinator.ts `forkSqliteConversationAtCheckpoint`, config-gated `enableSqliteFork`) - manipulates agy's private runtime state outside supported interfaces, ToS-gray under clause 6, and schema-fragile across agy releases. They need it because official fork cannot fabricate history for preloaded templates; we do not need that. Official `session/fork` only.
- Verification: unit-test the rebind path against the fake ACP server; live checklist in scripts/probe-acp-fork.mjs (AGY_FORK_DEEP=1 exercises fork-after-close; add a persistence leg).
