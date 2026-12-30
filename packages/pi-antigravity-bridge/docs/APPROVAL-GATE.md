# Approval gate (agy native tools)

> Related, opt-in and separate from the gate: `codemodeNativeTools: "deny"` stages a static PreToolUse routing hook that rejects overlapping native file/shell calls and steers the model to Pi codemode (issue #86); `codemodeNativeRules` adds extra native tools (Pi-tool-gated or always denied) to the same hook (issue #88), and a rule object adds argument-aware exemptions (issue #93): `read_file` with `allowExtensions` (multimodal PDF/Office/audio/video reads) and `invoke_subagent` with `allowTypes` (e.g. the `image-generator` subagent). See the README section "Codemode native-tool routing". When both are active, the routing group sorts before the gate group and the approval server short-circuits covered tools, so no approval dialog appears for a policy-denied call.

agy is not a plain model: it runs its own agent loop with its own native tools (`run_command`, `create_file`, `edit_file`, ...). Those calls execute inside agy with no pi involvement, so pi's permission extensions never saw them. The approval gate closes that gap: agy native tool calls pass through a pi-side approval in a form the existing permission-extension ecosystem gates with zero changes.

Mechanics: the extension stages an `.agents/hooks.json` group into its session-private bridge dir (the per-pid directory that is passed to this session's agy as an extra `--add-dir`); the Antigravity server/CLI discovers hooks in its add-dir directories and fires a `PreToolUse` hook before each mutating native tool runs. Because only this session's agy receives the directory, standalone IDE or CLI sessions in the same workspace never load the gate: their tool calls cannot be denied while pi is idle, and cannot be parked into a live pi turn (issue #5 isolation). The hook script (generated, per-pid, mode 0600 because it embeds the bridge token) POSTs the call to the bridge and polls for a decision. The bridge parks it, the provider interrupts the pi-side view of the agy turn with a `toolUse` for a SHADOW tool named `bash`/`write`/`edit` (same schema as the real builtin plus internal `__agy*` marker fields), and pi's whole `tool_call` surface applies: any installed permission extension gates the call unchanged, and only if nothing blocks does the fallback policy run. The decision travels back to the hook and agy enforces it; on deny the reason text is what agy's model sees. Marker calls never execute locally (a ticket check denies forged ones); non-marker calls delegate to a factory twin of the real builtin, so normal pi bash/write/edit behavior is unchanged: the bash twin gets the session's `shellCommandPrefix` and `shellPath` settings, like pi's own bash. The gate stages even with `bridgeTools: "none"`: the MCP listener then starts for the gate alone and exposes no pi tools. If a required gate cannot be staged (for example, the listener fails to start), provider turns are refused until a restart stages it. Delegated `AskAntigravity` consults ride the same gate: a wanted gate adds the staged gate dir to the consult spawn, so when an antigravity turn is streaming the consult's mutating calls park into that turn's approval surface, and otherwise they are denied fail-closed with a reason aimed at delegated runs; an unstaged wanted gate refuses the tool up-front. A park lands in the streaming turn's session, not the consult's, so the approval dialog appears in whichever antigravity session is streaming; with the gate active, consults are effectively read-only unless such a turn happens to be streaming. Read-only agy tools stay ungated under the default `gateTools: "changes"`; `gateTools: "all"` gates them too. Every decision lands in the daily log with tool names, source, and latency.

Upgrades from 1.6.x: that line staged the gate group into the shared workspace `.agents/hooks.json`, where standalone sessions loaded it. The extension now sweeps gate groups left in the workspace file by sessions whose pid is dead at every session start; groups of live sessions and foreign groups are never touched.

Configuration (`/agy` config keys or environment):

```jsonc
{
  "approvals": {
    "gateMode": "auto",    // auto | shadow | dedicated | off
    "mode": "ask",         // ask | allow | deny  (fallback when no extension gates)
    "gateTools": "changes"  // changes | all  (which agy native tools are gated)
  }
}
// env: AGY_APPROVALS=shadow AGY_APPROVALS_MODE=ask AGY_APPROVALS_GATE_TOOLS=all
```

`auto` (default) keeps the gate OFF until one of the known pi permission packages is detected (pi settings `packages` name-match or known config markers), then resolves to `shadow`. `shadow` forces it on; `off` forces it off. In `shadow` mode, startup refuses all three shadow tools and keeps provider turns refused if `bash`, `write`, or `edit` is already owned by a non-builtin source (for example another extension overriding `bash`). This check only sees foreign tools registered before the bridge's `session_start` handler runs; if a conflicting extension registers later inside its own `session_start`, use `dedicated`. `dedicated` registers hidden `agy_bash`, `agy_write`, and `agy_edit` tools with the same input shapes (`command`, `path`, `edits`) plus `__agy*` marker fields; they never replace pi's builtins, are never exposed to models or bridged over MCP, and never execute locally. Third-party permission extensions that match `bash`/`write`/`edit` do not gate `agy_*`, so `approvals.mode` is the sole policy in `dedicated` mode (setting `approvals.mode: "allow"` leaves nothing gating). The fallback `mode` is consulted only when no extension blocked the call: `ask` shows a pi confirm dialog (headless runs deny, fail-closed), `allow` approves, `deny` blocks. Timeouts deny fail-closed: the staged hook timeout always exceeds the park budget, but a hook that outlives its timeout soft-passes upstream (verified against the ACP server), so the park always answers first.

`gateTools` (default `changes`, issue #79; the `/agy` settings picker shows it as "Approval gate covers"): `changes` gates only the tools in the hooks matcher (`run_command` and the write/edit family). `all` stages the catch-all matcher (`.*`) and parks every agy native tool call before agy runs it: native reads (`read_file`/`view_file`) map to the hidden dedicated `agy_read` tool with the resolved `path` (extra argument keys are ignored, and a read with no usable path denies), and every other native tool maps to the hidden dedicated `agy_tool` tool with `{tool, path?, args}` where `args` is the raw agy argument object. Mutating tools keep their `agy_bash`/`agy_write`/`agy_edit` (or shadow) mapping. `agy_read` and `agy_tool` are dedicated-only whatever `gateMode` is: they never shadow pi's `read`/`ls`/`grep`/`find` builtins. The bridge's own MCP tools (`mcp_pi-bridge(-pid)_*`, or `call_mcp_tool` with `ServerName` `pi-bridge(-pid)`) are excluded server-side and allowed directly, because they already run in pi's loop; other MCP servers' tools stay gated. Duplicate hook fires that carry the same agy `toolCall.id` share one park and one decision. Each gated call adds a round trip (and, under `mode: "ask"`, a dialog), which is why `all` is opt-in. `gateTools: "all"` refuses `AskAntigravity` consults while the gate is wanted: a delegated run has no streaming turn to park every native call into. Live-probed on agy 1.6.4 (scripts/probe-gate-all.mjs, 2026-12-24): the staged-home catch-all hook fires once per native call, a hook deny on `read_file` is honored (the deny reason reaches the model and the file content never leaks), hooks also fire for calls made inside agy subagents, MCP calls arrive as `call_mcp_tool` with `{ServerName, ToolName, Arguments}`, and the native tool set on 1.6.4 is `read_file`, `edit_file`, `write_file`, `run_command`, `search_web`, `ask_question`, `update_steps`, `schedule`, `run_workflow`, the subagent tools (`invoke_subagent`, `define_subagent`, `manage_subagents`, `send_message`, `swarm`), and `manage_task`; `view_file`, `list_dir`, `grep_search` and `find_by_name` do not exist on 1.6.4, so `agy_read` covers `read_file` and `agy_tool` carries everything else.

If you write your own gate extension, it sees a normal pi tool call:

```typescript
export default function (pi) {
	pi.on("tool_call", async (event) => {
		if (event.input?.__agyGate && event.input.command?.startsWith("rm ")) {
			return { block: true, reason: "rm is not allowed through the agy gate" };
		}
	});
}
```

ACP turns get the same gate through the staged home: the connection merges
this session's gate group into `<stagedHome>/config/hooks.json` at spawn,
next to the staged MCP config (`mergeGateGroupIntoAcpHome`; foreign groups -
the user's global hooks - are preserved). Probed live on agy 1.5.12 with a
workspace positive control: the server honors PreToolUse hooks from the
staged home's config/ (the probe validates the group shape end to end -
PreToolUse, matcher, command - via `scripts/probe-acp-hooks.mjs`; issue
#18). Delivery is verified on agy 1.5.12 only; the wiring warns when an
older agy serves a gated ACP session. The full park round trip on a live
ACP turn is still pending; see docs/TODO.md sections 1 and 3.
