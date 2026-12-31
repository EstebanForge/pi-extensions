// Scripted fake ACP server for driver tests (stdio JSONL, same wire shape as
// agy_acp_server). Scenario selection via ACP_FAKE_SCENARIO; every received
// request is logged to ACP_FAKE_LOG (one JSON per line) so tests can assert on
// the exact protocol traffic the driver produced.
//
// Scenarios:
//   happy              prompt -> chunks "HE","LLO" -> end_turn
//   permission         prompt -> request_permission (waits for the client's
//                      answer) -> chunks "PER","MIS" -> end_turn
//   cancel            prompt -> chunk "C1" then chunks every 150ms until
//                      session/cancel settles the prompt as cancelled
//   slow               prompt -> nothing, ever (deadline tests)
//   load-replay        session/load -> full-text history replay pairs, then
//                      prompt -> chunks "LIVE-1","LIVE-2" -> end_turn
//   load-replay-rich   session/load -> replay with thought, tool call and result
//   session-list       session/list -> saved session summaries
//   elicitation        prompt -> elicitation/create, then echoes the answer
//   auth-required      session/new -> -32000
//   load-fails         session/load -> -32000 (driver must fall back to new)
//   park               prompt -> chunk "P1", then after 2500ms "P2" + end_turn
//                      (overall-timer pause tests: park past a tight deadline)
//   think              prompt -> thought chunks ("TH1","TH2") + text chunk
//                      "HE LLO" -> end_turn (usage synthesis tests; the
//                      multi-word chunk diverges estimate from direct)
//   usage-frame        prompt -> chunk carrying a usage-like key -> chunks
//                      "HE","LLO" -> end_turn (Gate B latch tests: real
//                      usage in any frame must suppress synthesis)
//   tool-diff          prompt -> tool_call (pending, WITH diff content) ->
//                      tool_call_update (in_progress) -> tool_call_update
//                      (completed, rawOutput only, no content) -> chunk
//                      "DONE" -> end_turn (Gate C: diff arrives on the
//                      PENDING frame, run 6:10)
//   usage-single       prompt -> chunk -> end_turn WITH PromptResponse.usage
//                      (1 inference: the aggregate IS the occupancy)
//   usage-total        prompt -> ONE tool_call/tool_call_update pair -> chunk
//                      -> end_turn WITH the aggregated PromptResponse.usage
//                      (2 inferences; total must be de-quadratized)
//   usage-occupancy    prompt -> usage_update (used) -> chunk -> end_turn WITH
//                      the same aggregate (occupancy override wins)
//   usage-parallel     prompt -> TWO parallel tool_call frames (one batch) ->
//                      chunk -> end_turn WITH the same aggregate (batch
//                      counting: divisor stays 2, not 3)
//   usage-parallel-split same but u1 COMPLETES before u2 starts (interleaved:
//                      still one batch, divisor 2)
//   usage-occ-only     prompt -> usage_update (used) -> chunk -> end_turn
//                      WITHOUT PromptResponse.usage (occupancy must survive
//                      the Gate B synthesis)
//   usage-occ-once     prompt 1 -> usage_update + aggregate; prompt 2 ->
//                      aggregate only (per-turn occupancy must not leak)
//   reuse-retry       prompt 1 ok; prompt 2 -> -32000 (dropped session);
//                      prompt 3+ ok (driver must reload and re-prompt)
//   reuse-retry-late   prompt 2 emits a chunk THEN -32000 (activity gate:
//                      a turn that already produced output must not retry)
//   reuse-retry-dead   prompt 2 -> -32000 AND session/load -> -32000 (a
//                      failed retry reload settles ERROR)

import fs from "node:fs";
import readline from "node:readline";

const scenario = process.env.ACP_FAKE_SCENARIO || "happy";
const sessionId = "fake-session-0001";
let pendingPromptId = null;
let streaming = false;
let cancellationIgnored = false;
let promptCount = 0;
let newSessionCount = 0;
let configCalls = 0;
const configState = new Map();
const timers = [];

// Mimic a slow signal handler: intercept SIGTERM and linger before dying, so
// driver tests can exercise a replacement connection spawning while the old
// one is still alive (stale-exit race).
if (process.env.ACP_FAKE_SLOW_DEATH_MS) {
	const ms = Number(process.env.ACP_FAKE_SLOW_DEATH_MS) || 1500;
	process.on("SIGTERM", () => {
		process.stderr.write(`fake: slow death ${ms}ms\n`);
		setTimeout(() => process.exit(0), ms);
	});
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}
function error(id, code, message, data) {
  send({ jsonrpc: "2.0", id, error: { code, message, data } });
}
function notifyChunk(text) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
  });
}
function notifyThoughtChunk(text) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } } },
  });
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const logPath = process.env.ACP_FAKE_LOG || null;
function logReq(obj) {
	// Synchronous append, never a buffered WriteStream: the driver tears the
	// connection down right after a probe reply (Gate D -32601), and the
	// default SIGTERM exit drops unflushed stream data. Lossy log lines made
	// the "driver should have probed session/cancel" assertion flake ~1-in-3.
	if (logPath) fs.appendFileSync(logPath, JSON.stringify(obj) + "\n");
}
if (process.env.ACP_FAKE_LOG_ARGV === "1") logReq({ _argv: process.argv.slice(2) });

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  logReq(msg);
  void handle(msg).catch(() => {});
});
rl.on("close", () => {
  for (const t of timers) clearTimeout(t);
});

async function handle(msg) {
  const { id, method, params } = msg;

  // Client response to our elicitation probe.
  if (method === undefined && id === 700) {
    logReq({ _elicitationResponse: msg.result });
    const action = msg.result?.action ?? "missing";
    const content = msg.result?.content ?? null;
    notifyChunk(`ELICIT-${action}-${JSON.stringify(content)}`);
    if (pendingPromptId !== null) {
      result(pendingPromptId, { stopReason: "end_turn" });
      pendingPromptId = null;
    }
    return;
  }

  // Client response to our request_permission probe (permission scenarios).
  // permission: one request (id 100). permission-twice: a second, identical
  // request (id 101) after the first answer, for allow_always memory tests.
  if (method === undefined && (id === 100 || id === 101)) {
    const optionId = msg.result?.outcome?.optionId;
    const outcome = msg.result?.outcome?.outcome;
    logReq({ _permissionAnswer: optionId, _permissionOutcome: outcome });
    if (scenario === "permission-cancel" && outcome === "cancelled") {
      if (pendingPromptId !== null) result(pendingPromptId, { stopReason: "cancelled" });
      pendingPromptId = null;
      return;
    }
    if (scenario === "permission-twice" && id === 100) {
      send({
        jsonrpc: "2.0",
        id: 101,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "t2", kind: "edit", status: "pending", title: "Run create_file?" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "always", name: "Always allow", kind: "allow_always" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      });
      return;
    }
    if (scenario === "permission-different-input" && id === 100) {
      send({
        jsonrpc: "2.0",
        id: 101,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: {
            toolCallId: "t2",
            kind: "edit",
            status: "pending",
            title: "Run create_file?",
            rawInput: { path: "/b" },
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "always", name: "Always allow", kind: "allow_always" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      });
      return;
    }
    if (scenario === "permission-late" && id === 100) {
      // The client's dialog loses the park race (its answer lands late).
      // The second, identical request must NOT inherit the late answer.
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          id: 101,
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: { toolCallId: "t2", kind: "edit", status: "pending", title: "Run create_file?" },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "always", name: "Always allow", kind: "allow_always" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
        });
      }, 400);
      return;
    }
    await streamPrompt();
    return;
  }

  switch (method) {
    case "initialize": {
      const hangOnceFile = process.env.ACP_FAKE_INIT_HANG_ONCE_FILE;
      if (hangOnceFile && !fs.existsSync(hangOnceFile)) {
        fs.writeFileSync(hangOnceFile, String(process.pid));
        return; // hang first spawn's initialize; subsequent spawns proceed normally
      }
      result(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          mcpCapabilities: { http: true, sse: true },
          sessionCapabilities: { list: {}, resume: {}, fork: {} },
          auth: { logout: {} },
        },
        authMethods: [],
        agentInfo: { name: "fake-acp", title: "Fake ACP", version: "fake-1" },
      });
      return;
    }

    case "authenticate":
      result(id, {});
      return;

    case "session/new":
      newSessionCount += 1;
      if (scenario === "session-new-hang") {
        // Never reply: exercises session/new timeout handling.
        return;
      }
      if (scenario === "session-new-hang-once" && newSessionCount === 1) {
        // Drop only the first session/new: exercises optional retry on timeout.
        return;
      }
      if (scenario === "auth-required") {
        error(id, -32000, "Authentication required", { message: "run /agy auth-manual" });
        return;
      }
      if (scenario === "session-new-fail-once" && process.env.ACP_FAKE_MARKER) {
        if (!fs.existsSync(process.env.ACP_FAKE_MARKER)) {
          fs.writeFileSync(process.env.ACP_FAKE_MARKER, "1");
          error(id, -32000, "session/new unavailable offline");
          return;
        }
      }
      result(id, {
        sessionId,
        modes: { currentModeId: "default", availableModes: [] },
        models: { availableModels: [], currentModelId: "fake-model" },
        configOptions: [],
      });
      return;

    case "session/list":
      if (scenario === "session-list-fails") {
        error(id, -32601, "Method not found");
        return;
      }
      if (scenario === "session-list-paged") {
        const cursor = typeof params?.cursor === "string" ? params.cursor : "";
        if (!cursor) {
          result(id, {
            sessions: [
              { sessionId: "saved-session-old", cwd: params?.cwd ?? "/tmp", title: "Older", updatedAt: "2026-12-19T10:00:00Z" },
            ],
            nextCursor: "page-2",
          });
        } else if (cursor === "page-2") {
          result(id, {
            sessions: [
              { sessionId: "saved-session-new", cwd: params?.cwd ?? "/tmp", title: "Newer", updatedAt: "2026-12-21T10:00:00Z" },
              { sessionId: "saved-session-old", cwd: params?.cwd ?? "/tmp", title: "Duplicate", updatedAt: "2026-12-18T10:00:00Z" },
            ],
          });
        } else {
          result(id, { sessions: [] });
        }
        return;
      }
      result(id, {
        sessions: [
          { sessionId: "saved-session-0001", cwd: params?.cwd ?? "/tmp", title: "Saved Session", updatedAt: "2026-12-20T10:00:00Z" },
          { sessionId: "saved-session-0002", cwd: params?.cwd ?? "/tmp" },
        ],
      });
      return;

    case "session/load":
      if (scenario === "load-replay") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "OLD USER" } },
          },
        });
        notifyChunk("OLD REPLY FULL TEXT");
      }
      if (scenario === "load-replay-rich") {
        const sid = typeof params?.sessionId === "string" ? params.sessionId : sessionId;
        const replay = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update } });
        replay({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello" } });
        replay({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
        replay({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "checking" } });
        replay({
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "Run read_file?",
          kind: "read",
          status: "pending",
          rawInput: { path: "/tmp/a" },
        });
        replay({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "completed",
          rawOutput: "file body",
        });
        replay({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
      }
      if (scenario === "load-fails" || scenario === "reuse-retry-dead") {
        error(id, -32000, "unknown session");
        return;
      }
      configState.clear();
      result(id, { configOptions: [] });
      return;

    case "session/fork":
      if (scenario === "fork-fails") {
        error(id, -32000, "fork failed");
        return;
      }
      if (scenario === "fork-hang") {
        return;
      }
      result(id, { sessionId: `forked-${params?.sessionId ?? sessionId}` });
      return;

    case "session/set_config_option":
      if (params?.configId === "model") configCalls += 1;
      if (scenario === "config-fail-once" && process.env.ACP_FAKE_MARKER) {
        if (!fs.existsSync(process.env.ACP_FAKE_MARKER)) {
          fs.writeFileSync(process.env.ACP_FAKE_MARKER, "1");
          error(id, -32000, "config unavailable offline");
          return;
        }
      }
      if (scenario === "config-fail-second-turn" && configCalls >= 2) {
        error(id, -32000, "config unavailable offline");
        return;
      }
      configState.set(params.configId, params.value);
      if (scenario === "model-resets-effort" && params?.configId === "model") {
        configState.set("thought_level", "medium");
      }
      result(id, {
        configOptions: [...configState.entries()].map(([cid, currentValue]) => ({
          id: cid,
          currentValue,
          options: [],
          type: "select",
          name: cid,
          category: cid,
        })),
      });
      return;

    case "session/prompt": {
      pendingPromptId = id;
      // Multi-turn: each new prompt replays the scenario's frames again.
      streaming = false;
      if (scenario === "disabled") {
        // ToS-disabled account: session/new succeeds, session/prompt returns
        // the disablement notice as normal content with stopReason end_turn.
        notifyChunk("This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.");
        result(id, { stopReason: "end_turn" });
        pendingPromptId = null;
        return;
      }
      if (scenario === "elicitation" || scenario === "elicitation-mismatch" || scenario === "elicitation-then-die") {
        send({
          jsonrpc: "2.0",
          id: 700,
          method: "elicitation/create",
          params: {
            sessionId: scenario === "elicitation-mismatch" ? "wrong-session" : sessionId,
            mode: "form",
            message: "Pick a color",
            requestedSchema: {
              type: "object",
              properties: {
                color: { type: "string", enum: ["red", "blue"], title: "Color" },
              },
              required: ["color"],
            },
          },
        });
        if (scenario === "elicitation-then-die") {
          setTimeout(() => process.exit(0), 50);
        }
        return;
      }
      if (scenario === "tool-diff") {
        // Run-6 wire shapes verbatim: diff on the PENDING tool_call, the
        // completed update carries only rawOutput under a DIFFERENT id
        // (the supersede quirk).
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              toolCallId: "33eb71a04aae4d4c9b85081f20ab5169",
              title: "Run create_file?",
              kind: "edit",
              status: "pending",
              content: [{ newText: "hello\n", path: "/w/probe.txt", _meta: { kind: "add" }, type: "diff" }],
              locations: [{ path: "/w/probe.txt" }],
              rawInput: { file_path: "/w/probe.txt" },
              sessionUpdate: "tool_call",
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { toolCallId: "fake-session-0001:7", kind: "edit", status: "in_progress", sessionUpdate: "tool_call_update" },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { toolCallId: "fake-session-0001:7", status: "completed", rawOutput: "Create probe.txt", sessionUpdate: "tool_call_update" },
          },
        });
        notifyChunk("DONE");
        result(id, { stopReason: "end_turn" });
        pendingPromptId = null;
        streaming = false;
        return;
      }
      if (scenario === "silent-tool-fail" || scenario === "tool-fail-with-text" || scenario === "tool-fail-whitespace"
        || scenario === "tool-fail-then-success") {
        // Issue #18 F4: a native tool fails, the model never speaks, and the
        // server ends the turn with the non-ACP stopReason "stop". The
        // caller must not receive an empty final report.
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              toolCallId: "fake-session-0001:9",
              title: "Run boom-cmd?",
              kind: "execute",
              status: "pending",
              rawInput: { CommandLine: "boom-cmd" },
              sessionUpdate: "tool_call",
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { toolCallId: "fake-session-0001:9", status: "failed", rawOutput: "boom: exit 1", sessionUpdate: "tool_call_update" },
          },
        });
        if (scenario === "tool-fail-then-success") {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: { toolCallId: "fake-session-0001:10", title: "Read file", kind: "read", status: "completed", rawOutput: "ok", sessionUpdate: "tool_call_update" },
            },
          });
        }
        if (scenario === "tool-fail-with-text") notifyChunk("Recovered and here is the summary.");
        if (scenario === "tool-fail-whitespace") notifyChunk("   \n\t  ");
        result(id, { stopReason: "stop" });
        pendingPromptId = null;
        streaming = false;
        return;
      }
      if (scenario === "tool-fail-rekey") {
        // The approved call fails under a different id; the driver must adopt
        // the sole pending entry to keep the command, exit code, and duration.
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              toolCallId: "fake-session-0001:20",
              title: "Run run_command?",
              kind: "execute",
              status: "pending",
              rawInput: { CommandLine: "boom-cmd" },
              sessionUpdate: "tool_call",
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              toolCallId: "fake-session-0001:21",
              status: "failed",
              rawOutput: { output: "Command exited with code 1.\n\nCommand output:\nboom\n", exit_code: 1 },
              sessionUpdate: "tool_call_update",
            },
          },
        });
        result(id, { stopReason: "stop" });
        pendingPromptId = null;
        streaming = false;
        return;
      }
      if (scenario === "bridge-tool-fail-silent") {
        // A pi-bridge MCP tool fails; not a native failure, so the
        // silent-failure note must not fire.
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              toolCallId: "fake-session-0001:11",
              title: "Run antigravity_tools?",
              kind: "other",
              status: "failed",
              rawOutput: "bridge tool refused",
              _meta: { mcp: { server: "pi-bridge" } },
              sessionUpdate: "tool_call_update",
            },
          },
        });
        result(id, { stopReason: "stop" });
        pendingPromptId = null;
        streaming = false;
        return;
      }
      if (scenario === "bridge-tool-fail-lean") {
        // Lean shape: the start frame is the generic call_mcp_tool wrapper
        // (server only visible after unwrap), and the failed update frame
        // carries NEITHER name NOR rawInput. The stored start entry's
        // server must decide: not a native failure, so no synthesized note.
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              toolCallId: "fake-session-0001:12",
              name: "call_mcp_tool",
              title: "Run call_mcp_tool",
              kind: "other",
              status: "in_progress",
              rawInput: { ServerName: "pi-bridge", ToolName: "bash", Arguments: { command: "boom-cmd" } },
              sessionUpdate: "tool_call",
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { toolCallId: "fake-session-0001:12", status: "failed", rawOutput: "bridge tool refused", sessionUpdate: "tool_call_update" },
          },
        });
        notifyChunk("DONE");
        result(id, { stopReason: "end_turn" });
        pendingPromptId = null;
        streaming = false;
        return;
      }
      if (scenario === "permission" || scenario === "permission-twice" || scenario === "permission-different-input" || scenario === "permission-late" || scenario === "permission-cancel") {
        send({
          jsonrpc: "2.0",
          id: 100,
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: {
              toolCallId: "t1",
              kind: "edit",
              status: "pending",
              title: "Run create_file?",
              ...(scenario === "permission-different-input" ? { rawInput: { path: "/a" } } : {}),
            },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "always", name: "Always allow", kind: "allow_always" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        return; // resumed by the client's response above
      }
      if (scenario === "permission-then-die") {
        send({
          jsonrpc: "2.0",
          id: 100,
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: { toolCallId: "t1", kind: "edit", status: "pending", title: "Run create_file?" },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          },
        });
        // Die with the request still parked: the client must settle the
        // pending permission and fail the turn, never hang.
        setTimeout(() => process.exit(0), 50);
        return;
      }
      if (scenario === "reuse-retry" && promptCount === 1) {
        promptCount += 1;
        error(id, -32000, "unknown session");
        pendingPromptId = null;
        return;
      }
      if ((scenario === "reuse-retry-late" || scenario === "reuse-retry-dead") && promptCount === 1) {
        promptCount += 1;
        if (scenario === "reuse-retry-late") notifyChunk("PARTIAL");
        error(id, -32000, "unknown session");
        pendingPromptId = null;
        return;
      }
      await streamPrompt();
      return;
    }

    case "session/cancel":
      if (scenario === "permission-cancel") return;
      if (process.env.ACP_FAKE_CANCEL_UNSUPPORTED === "1") {
        if (id === undefined || id === null) cancellationIgnored = true;
        else error(id, -32601, "Method not found", { method: "session/cancel" });
        return;
      }
      if (pendingPromptId !== null) {
        if (scenario === "cancel-error") {
          error(pendingPromptId, -32000, "cancel failed");
        } else {
          result(pendingPromptId, { stopReason: "cancelled" });
        }
        pendingPromptId = null;
      }
      if (id !== undefined && id !== null) result(id, {});
      return;

    case "session/close":
      result(id, {});
      return;

    default:
      error(id, -32601, "Method not found", { method });
  }
}

async function streamPrompt() {
  if (streaming) return;
  streaming = true;
  promptCount += 1;
  if (scenario === "slow" || scenario === "cancel-error") return; // never emits, never completes
  if (scenario === "queue") {
    if (promptCount === 1) {
      await sleep(300);
      notifyChunk("A-DONE");
    } else {
      notifyChunk(`C-DONE-${promptCount}`);
    }
    if (pendingPromptId !== null) {
      result(pendingPromptId, { stopReason: "end_turn" });
      pendingPromptId = null;
    }
    streaming = false;
    return;
  }
  if (scenario === "cancel") {
    notifyChunk("C1");
    const t = setInterval(() => {
      if (pendingPromptId === null) {
        clearInterval(t);
        return;
      }
      notifyChunk("tick");
    }, 150);
    timers.push(t);
    return;
  }
  if (scenario === "park") {
    notifyChunk("P1");
    const t = setTimeout(() => {
      if (cancellationIgnored) return;
      notifyChunk("P2");
      if (pendingPromptId !== null) {
        result(pendingPromptId, { stopReason: "end_turn" });
        pendingPromptId = null;
      }
    }, 2500);
    timers.push(t);
    return;
  }
  if (scenario === "load-replay") {
    notifyChunk("LIVE-1");
    await sleep(20);
    notifyChunk("LIVE-2");
    if (pendingPromptId !== null) {
      result(pendingPromptId, { stopReason: "end_turn" });
      pendingPromptId = null;
    }
    return;
  }
  if (scenario === "think") {
    notifyThoughtChunk("TH1");
    await sleep(20);
    notifyThoughtChunk("TH2");
    await sleep(20);
    notifyChunk("HE LLO");
    if (pendingPromptId !== null) {
      result(pendingPromptId, { stopReason: "end_turn" });
      pendingPromptId = null;
    }
    return;
  }
  if (scenario === "usage-frame") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_message_chunk", usage: { totalTokens: 99 }, content: { type: "text", text: "HE" } } },
    });
    await sleep(20);
    notifyChunk("LLO");
    if (pendingPromptId !== null) {
      result(pendingPromptId, { stopReason: "end_turn" });
      pendingPromptId = null;
    }
    return;
  }
  if (scenario === "usage-single" || scenario === "usage-total" || scenario === "usage-occupancy" || scenario === "usage-parallel" || scenario === "usage-parallel-split" || scenario === "usage-occ-only" || scenario === "usage-occ-once") {
    // Aggregate shape from the live probe (2026-11-10, values hard-coded so
    // CI needs no captures): total = in+out+cache = 1850.
    const usage = { inputTokens: 1000, outputTokens: 50, cachedReadTokens: 800, totalTokens: 1850 };
    if (scenario === "usage-total" || scenario === "usage-parallel" || scenario === "usage-parallel-split") {
      const ids = scenario === "usage-total" ? ["u1"] : ["u1", "u2"];
      if (scenario === "usage-parallel-split") {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { toolCallId: "u1", title: "Run run_command?", kind: "execute", status: "pending", rawInput: { CommandLine: "echo x" }, sessionUpdate: "tool_call" } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { toolCallId: "u1", status: "completed", rawOutput: "x", sessionUpdate: "tool_call_update" } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { toolCallId: "u2", title: "Run run_command?", kind: "execute", status: "pending", rawInput: { CommandLine: "echo y" }, sessionUpdate: "tool_call" } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { toolCallId: "u2", status: "completed", rawOutput: "y", sessionUpdate: "tool_call_update" } } });
      } else {
        for (const id of ids) {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { toolCallId: id, title: "Run run_command?", kind: "execute", status: "pending", rawInput: { CommandLine: "echo x" }, sessionUpdate: "tool_call" } } });
        }
        for (const id of ids) {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { toolCallId: id, status: "completed", rawOutput: "x", sessionUpdate: "tool_call_update" } } });
        }
      }
    }
    if ((scenario === "usage-occupancy" || scenario === "usage-occ-only") || (scenario === "usage-occ-once" && promptCount === 1)) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "usage_update", used: 42000, size: 1000000 } } });
    }
    notifyChunk("DONE");
    if (pendingPromptId !== null) {
      result(pendingPromptId, { stopReason: "end_turn", ...(scenario === "usage-occ-only" ? {} : { usage }) });
      pendingPromptId = null;
    }
    streaming = false;
    return;
  }
  // happy / permission
  notifyChunk(scenario === "permission" ? "PER" : "HE");
  await sleep(20);
  notifyChunk(scenario === "permission" ? "MIS" : "LLO");
  if (pendingPromptId !== null) {
    result(pendingPromptId, { stopReason: "end_turn" });
    pendingPromptId = null;
  }
}
