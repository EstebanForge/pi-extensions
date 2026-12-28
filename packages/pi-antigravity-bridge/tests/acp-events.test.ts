// Unit tests for the session/update → driver-event mapping and the
// cumulative-resend accumulator. Shapes are the live-captured ones from
// probe-logs/acp-traffic-run5.jsonl and run6-restart-load-tools.jsonl.

import { describe, test } from "vitest";
import assert from "node:assert/strict";
import { frameCarriesUsage, KNOWN_STOP_REASONS, mapStopReason, mapUpdate, TextAccumulator, toolName } from "../src/acp/events.ts";


describe("acp/events frameCarriesUsage", () => {
	test("flags usage and token keys at any depth", () => {
		assert.equal(frameCarriesUsage({ sessionId: "s", update: { sessionUpdate: "completed", usage: { totalTokens: 12 } } }), true);
		assert.equal(frameCarriesUsage({ _meta: { tokenCount: 5 } }), true);
		assert.equal(frameCarriesUsage({ a: [{ b: { outputTokens: 1 } }] }), true);
		assert.equal(frameCarriesUsage({ cacheReadTokens: 3 }), true);
	});

	test("clean frames, string token values, and primitives stay false", () => {
		assert.equal(frameCarriesUsage({ sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } }), false);
		// A tool-call arg like { token: "secret" } must not latch the latch:
		// string values are exempt from the key-name match.
		assert.equal(frameCarriesUsage({ toolCall: { arguments: { token: "secret" } } }), false);
		assert.equal(frameCarriesUsage({ update: { stopReason: "end_turn" } }), false);
		assert.equal(frameCarriesUsage("plain string"), false);
		assert.equal(frameCarriesUsage(null), false);
	});
});

describe("acp/events mapUpdate", () => {
	test("agent_message_chunk maps to a text delta", () => {
		assert.deepEqual(
			mapUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "HE" } }),
			{ kind: "text", delta: "HE" },
		);
	});

	test("agent_thought_chunk maps to a thought delta", () => {
		assert.deepEqual(
			mapUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } }),
			{ kind: "thought", delta: "thinking..." },
		);
	});

	test("user_message_chunk maps to replay (never live text)", () => {
		const mapped = mapUpdate({
			sessionUpdate: "user_message_chunk",
			content: { type: "text", text: "OLD USER" },
		});
		assert.deepEqual(mapped, { kind: "replay_user" });
	});

	test("tool_call derives the tool name from the title and carries rawInput", () => {
		const mapped = mapUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "33eb71a0",
			title: "Run create_file?",
			kind: "edit",
			status: "pending",
			rawInput: { TargetFile: "/x/probe.txt", CodeContent: "hello\n" },
		});
		assert.ok(mapped && mapped.kind === "tool_start");
		if (mapped.kind !== "tool_start") return;
		assert.equal(mapped.toolCallId, "33eb71a0");
		assert.equal(mapped.name, "create_file");
		assert.deepEqual(mapped.args, { TargetFile: "/x/probe.txt", CodeContent: "hello\n" });
	});

	test("tool_call_update completed carries rawOutput", () => {
		const mapped = mapUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "t1",
			status: "completed",
			rawOutput: "Create probe.txt",
		});
		assert.deepEqual(mapped, { kind: "tool_done", toolCallId: "t1", output: "Create probe.txt" });
	});

	test("MCP tool frames: args unwrap the arguments envelope, name from _meta", () => {
		// Verbatim shape from the phase-2 probe (bridge_echo through the real
		// server): title is "<server>_<tool>", the clean name hides in
		// _meta.mcp.tool, and rawInput wraps args in an MCP arguments envelope.
		const mapped = mapUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "e5a2e6d6eada432fbdb51c694b8e7300",
			title: "pi-bridge_bridge_echo",
			kind: "other",
			status: "pending",
			content: [],
			rawInput: { arguments: { text: "PROBE-9" } },
			_meta: { mcp: { tool: "bridge_echo", server: "pi-bridge" }, is_mcp_tool_call: true },
		});
		assert.ok(mapped && mapped.kind === "tool_start");
		if (mapped.kind !== "tool_start") return;
		assert.equal(mapped.name, "bridge_echo");
		assert.deepEqual(mapped.args, { text: "PROBE-9" });
	});

	test("native agy MCP name preserves bridge identity and clean tool name", () => {
		const start = mapUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "call-native",
			name: "mcp_pi-bridge_bridge_echo",
			title: "Run mcp_pi-bridge_bridge_echo",
			kind: "other",
			status: "in_progress",
			rawInput: { text: "RAW-FRAME-1", toolSummary: "Echo text" },
		});
		assert.ok(start && start.kind === "tool_start");
		if (start.kind === "tool_start") {
			assert.equal(start.name, "bridge_echo");
			assert.equal(start.mcpServer, "pi-bridge");
			assert.deepEqual(start.args, { text: "RAW-FRAME-1", toolSummary: "Echo text" });
		}
		const done = mapUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "call-native",
			name: "mcp_pi-bridge_bridge_echo",
			status: "completed",
			rawOutput: "ECHO:RAW-FRAME-1",
		});
		assert.deepEqual(done, { kind: "tool_done", toolCallId: "call-native", output: "ECHO:RAW-FRAME-1", mcpServer: "pi-bridge" });
	});

	test("unknown native MCP names are not guessed from server prefixes or titles", () => {
		const mapped = mapUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "call-foreign",
			name: "mcp_my_server_hyphen-tool",
			title: "Run arbitrary display text",
			kind: "other",
			status: "in_progress",
		});
		assert.ok(mapped && mapped.kind === "tool_start");
		if (mapped.kind !== "tool_start") return;
		assert.equal(mapped.name, "mcp_my_server_hyphen-tool");
		assert.equal(mapped.mcpServer, undefined);
	});

	test("completed tool content[] wins over rawOutput", () => {
		// Probe: rawOutput was the display title while content[] carried the
		// real payload text.
		const mapped = mapUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "t1",
			status: "completed",
			content: [{ type: "content", content: { type: "text", text: "THE RESULT" } }],
			rawOutput: "Run bridge_echo?",
		});
		assert.deepEqual(mapped, { kind: "tool_done", toolCallId: "t1", output: "THE RESULT" });
	});

	test("completed tool without text content falls back to rawOutput and carries the diff", () => {
		// Diff entries carry no text (rawOutput is the only display text), but
		// the native diff must still ride to the provider (Gate C rendering).
		const mapped = mapUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "t1",
			status: "completed",
			content: [{ type: "diff", path: "/x/a.txt", newText: "hello\n" }],
			rawOutput: "Running edit_file",
		});
		assert.deepEqual(mapped, {
			kind: "tool_done",
			toolCallId: "t1",
			output: "Running edit_file",
			diff: { path: "/x/a.txt", newText: "hello\n" },
		});
	});

	test("completed edit diff carries oldText when the server sends it", () => {
		// Run-6 native edit shape: {type:"diff", path, newText, oldText?}.
		const mapped = mapUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "t2",
			status: "completed",
			content: [{ type: "diff", path: "/x/b.txt", oldText: "a\n", newText: "a\nb\n" }],
		});
		assert.deepEqual(mapped, {
			kind: "tool_done",
			toolCallId: "t2",
			output: undefined,
			diff: { path: "/x/b.txt", oldText: "a\n", newText: "a\nb\n" },
		});
	});

	test("run-6 edit: diff rides on the PENDING tool_call frame", () => {
		// Verbatim shape from probe-logs/acp-traffic-run6...jsonl:10. The diff
		// arrives on the pending frame; the completed update repeats none of it
		// (supersede quirk), so this is the only place it can be captured.
		const mapped = mapUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "33eb71a04aae4d4c9b85081f20ab5169",
			title: "Run create_file?",
			kind: "edit",
			status: "pending",
			content: [{ newText: "hello\n", path: "/w/probe.txt", _meta: { kind: "add" }, type: "diff" }],
			locations: [{ path: "/w/probe.txt" }],
			rawInput: { file_path: "/w/probe.txt" },
		});
		assert.ok(mapped && mapped.kind === "tool_start");
		if (mapped.kind !== "tool_start") return;
		assert.equal(mapped.name, "create_file");
		assert.deepEqual(mapped.args, { file_path: "/w/probe.txt" });
		assert.deepEqual(mapped.diff, { path: "/w/probe.txt", newText: "hello\n" });
	});

	test("run-6 supersede echo is dropped, not rendered as a tool error", () => {
		// After the allow, the APPROVED id reports failed with this sentinel
		// while the real edit runs under a different id that succeeds.
		const mapped = mapUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "33eb71a04aae4d4c9b85081f20ab5169",
			status: "failed",
			rawOutput: "Tool call was approved but never executed.",
		});
		assert.equal(mapped, null);
	});

	test("run-6 completed update carries no diff (rawOutput only)", () => {
		// Verbatim: the completed update for the REAL call (supersede quirk -
		// different id than the approved one) has no content at all.
		const mapped = mapUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "fake-session-0001:7",
			status: "completed",
			rawOutput: "Create probe.txt",
		});
		assert.deepEqual(mapped, { kind: "tool_done", toolCallId: "fake-session-0001:7", output: "Create probe.txt" });
	});

	test("tool_call_update failed maps to tool_error with the raw output as message", () => {
		// A GENUINE failure (not the legacy approved-echo sentinel, which has its
		// own suppression test above).
		const mapped = mapUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "t1",
			status: "failed",
			rawOutput: "File not found: /x/nope.txt",
		});
		assert.deepEqual(mapped, {
			kind: "tool_error",
			toolCallId: "t1",
			message: "File not found: /x/nope.txt",
		});
	});

	test("failed tool with rawOutput object reads its output instead of saying tool failed", () => {
		const mapped = mapUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "t1",
			status: "failed",
			rawOutput: { output: "Command exited with code 1.\n\nCommand output:\nboom\n", exit_code: 1 },
		});
		assert.deepEqual(mapped, {
			kind: "tool_error",
			toolCallId: "t1",
			message: "Command exited with code 1.\n\nCommand output:\nboom\n",
			exitCode: 1,
		});
	});

	test("failed tool with empty rawOutput output still reports the exit code", () => {
		const mapped = mapUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "t1",
			status: "failed",
			rawOutput: { output: "", exit_code: 1 },
		});
		assert.deepEqual(mapped, {
			kind: "tool_error",
			toolCallId: "t1",
			message: "Command exited with code 1.",
			exitCode: 1,
		});
	});

	test("failed tool keeps rawOutput exit_code when content[] has no banner", () => {
		const mapped = mapUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "t1",
			status: "failed",
			content: [{ type: "content", content: { type: "text", text: "boom" } }],
			rawOutput: { output: "Command exited with code 1.\n\nCommand output:\nboom\n", exit_code: 1 },
		});
		assert.deepEqual(mapped, {
			kind: "tool_error",
			toolCallId: "t1",
			message: "boom",
			exitCode: 1,
		});
	});

	test("failed tool prefers content[] text over rawOutput", () => {
		const mapped = mapUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "t1",
			status: "failed",
			content: [{ type: "content", content: { type: "text", text: "THE FAILURE" } }],
			rawOutput: "display title",
		});
		assert.deepEqual(mapped, { kind: "tool_error", toolCallId: "t1", message: "THE FAILURE" });
	});

	test("completed tool with object rawOutput falls back to its output", () => {
		const mapped = mapUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "t1",
			status: "completed",
			rawOutput: { output: "Command exited with code 0.\n\nCommand output:\nok\n", exit_code: 0 },
		});
		assert.deepEqual(mapped, {
			kind: "tool_done",
			toolCallId: "t1",
			output: "Command exited with code 0.\n\nCommand output:\nok\n",
			exitCode: 0,
		});
	});

	test("tool_call_update in_progress maps to null (nothing to render)", () => {
		assert.equal(
			mapUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" }),
			null,
		);
	});

	test("plan and available_commands_update map to null in phase 1", () => {
		assert.equal(mapUpdate({ sessionUpdate: "plan", entries: [] }), null);
		assert.equal(mapUpdate({ sessionUpdate: "available_commands_update", availableCommands: [] }), null);
	});

	test("garbage payloads map to null instead of throwing", () => {
		assert.equal(mapUpdate(null), null);
		assert.equal(mapUpdate("nope"), null);
		assert.equal(mapUpdate({}), null);
	});
});

describe("acp/events lean call_mcp_tool frames", () => {
	// Live-captured on agy 1.5.22 (2026-12-02) with an excludeDefaultComponents
	// agent: the pi-bridge tool is the generic call_mcp_tool wrapper, the
	// real tool hides in rawInput {ServerName, ToolName, Arguments}, and no
	// _meta.mcp or mcp_<server>_<tool> name exists.
	test("tool_call: unwrap ServerName/ToolName/Arguments", () => {
		const mapped = mapUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "call-lean-1",
			name: "call_mcp_tool",
			title: "Run call_mcp_tool",
			kind: "other",
			status: "in_progress",
			rawInput: { ServerName: "pi-bridge", ToolName: "read", Arguments: { path: "/w/lean.txt" } },
		});
		assert.ok(mapped && mapped.kind === "tool_start");
		if (mapped.kind !== "tool_start") return;
		assert.equal(mapped.name, "read");
		assert.equal(mapped.mcpServer, "pi-bridge");
		assert.deepEqual(mapped.args, { path: "/w/lean.txt" });
	});

	test("tool_call_update completed: server still resolves for the display filter", () => {
		const mapped = mapUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "call-lean-1",
			name: "call_mcp_tool",
			status: "completed",
			rawInput: { ServerName: "pi-bridge", ToolName: "bash", Arguments: { command: "echo hi" } },
			rawOutput: "PONG",
		});
		assert.deepEqual(mapped, { kind: "tool_done", toolCallId: "call-lean-1", output: "PONG", mcpServer: "pi-bridge" });
	});

	test("tool_call_update failed carries the unwrapped server", () => {
		const mapped = mapUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "call-lean-2",
			name: "call_mcp_tool",
			status: "failed",
			rawInput: { ServerName: "pi-bridge", ToolName: "bridge_poll_result", Arguments: { callId: "rt-7" } },
			rawOutput: "boom",
		});
		assert.deepEqual(mapped, { kind: "tool_error", toolCallId: "call-lean-2", message: "boom", mcpServer: "pi-bridge" });
	});

	test("native read_file (lean, issue #89) is not unwrapped as an MCP call", () => {
		const mapped = mapUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "call-read-1",
			name: "read_file",
			title: "Read file",
			kind: "read",
			status: "in_progress",
			rawInput: { Path: "/w/media_0.png" },
		});
		assert.ok(mapped && mapped.kind === "tool_start");
		if (mapped.kind !== "tool_start") return;
		assert.equal(mapped.name, "read_file");
		assert.equal(mapped.mcpServer, undefined);
		assert.deepEqual(mapped.args, { Path: "/w/media_0.png" });
	});

	test("foreign server keeps its own identity", () => {
		const mapped = mapUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "call-lean-3",
			name: "call_mcp_tool",
			title: "Run call_mcp_tool",
			kind: "other",
			status: "in_progress",
			rawInput: { ServerName: "other-mcp", ToolName: "search", Arguments: { q: "x" } },
		});
		assert.ok(mapped && mapped.kind === "tool_start");
		if (mapped.kind !== "tool_start") return;
		assert.equal(mapped.name, "search");
		assert.equal(mapped.mcpServer, "other-mcp");
	});

	test("call_mcp_tool without the PascalCase envelope stays unmangled", () => {
		const mapped = mapUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "call-lean-4",
			name: "call_mcp_tool",
			title: "Run call_mcp_tool",
			kind: "other",
			status: "in_progress",
			rawInput: { arguments: { code: "return 1" } },
		});
		assert.ok(mapped && mapped.kind === "tool_start");
		if (mapped.kind !== "tool_start") return;
		assert.equal(mapped.name, "call_mcp_tool");
		assert.equal(mapped.mcpServer, undefined);
		assert.deepEqual(mapped.args, { code: "return 1" });
	});
});

describe("acp/events toolName", () => {
	test("extracts from Run/Running titles", () => {
		assert.equal(toolName("Run create_file?", "edit"), "create_file");
		assert.equal(toolName("Running edit_file", "edit"), "edit_file");
		assert.equal(toolName("Running view_file", "read"), "view_file");
	});

	test("falls back to the kind", () => {
		assert.equal(toolName(undefined, "read"), "read");
		assert.equal(toolName("mystery", undefined), "tool");
	});
});

describe("acp/events mapStopReason", () => {
	test("end_turn is a clean OK", () => {
		assert.deepEqual(mapStopReason("end_turn"), { status: "OK", aborted: false });
	});

	test("cancelled maps to aborted OK", () => {
		const mapped = mapStopReason("cancelled");
		assert.equal(mapped.aborted, true);
		assert.equal(mapped.status, "OK");
	});

	test("refusal is an error", () => {
		const mapped = mapStopReason("refusal");
		assert.equal(mapped.status, "ERROR");
		assert.match(mapped.error ?? "", /refused/);
	});

	test("non-ACP values like \"stop\" fall to OK and sit outside KNOWN_STOP_REASONS", () => {
		// Issue #18 F4: agy sent the stream-json-style "stop" over ACP.
		assert.deepEqual(mapStopReason("stop"), { status: "OK", aborted: false });
		assert.equal(KNOWN_STOP_REASONS.has("stop"), false);
	});
});

describe("acp/events usage_update occupancy", () => {
	test("used frame maps to a usage event", () => {
		assert.deepEqual(mapUpdate({ sessionUpdate: "usage_update", used: 42000 }), { kind: "usage", used: 42000 });
	});

	test("zero (session setup), missing, and non-numeric used map to null", () => {
		assert.equal(mapUpdate({ sessionUpdate: "usage_update", used: 0 }), null);
		assert.equal(mapUpdate({ sessionUpdate: "usage_update" }), null);
		assert.equal(mapUpdate({ sessionUpdate: "usage_update", used: "42000" }), null);
		assert.equal(mapUpdate({ sessionUpdate: "usage_update", used: 1.5 }), null);
	});
});

describe("acp/events TextAccumulator", () => {
	test("live deltas pass through unchanged", () => {
		const acc = new TextAccumulator();
		assert.equal(acc.append("HE"), "HE");
		assert.equal(acc.append("LLO"), "LLO");
		assert.equal(acc.text, "HELLO");
	});

	test("cumulative resend flips only after a respectable accumulation", () => {
		const first = "a".repeat(32);
		const acc = new TextAccumulator();
		assert.equal(acc.append(first), first);
		// A cumulative sender repeats the full text: only the suffix emits.
		const full = `${first}\nmore`;
		assert.equal(acc.append(full), "\nmore");
		assert.equal(acc.text, full);
	});

	test("short-prefix extensions never flip (markdown opener regression)", () => {
		// Round-7: '**' followed by '**Contents:**' flipped the old guard and
		// corrupted every remaining frame. Short accumulations never flip; in
		// append mode the wire truth is the plain concatenation.
		const acc = new TextAccumulator();
		assert.equal(acc.append("**"), "**");
		assert.equal(acc.append("**Contents:**"), "**Contents:**");
		assert.equal(acc.append("\n"), "\n");
		assert.equal(acc.text, "****Contents:**\n");
	});

	test("unflips when a cumulative frame stops extending the accumulator", () => {
		const first = "a".repeat(40);
		const acc = new TextAccumulator();
		acc.append(first);
		assert.equal(acc.append(`${first} tail`), " tail");
		// Non-prefix frame = misflip evidence: back to deltas.
		assert.equal(acc.append("fresh"), "fresh");
		assert.equal(acc.text, `${first} tailfresh`);
	});

	test("non-extending chunk in cumulative mode is misflip evidence: unflip to deltas", () => {
		const base = "a".repeat(40);
		const acc = new TextAccumulator();
		acc.append(base);
		assert.equal(acc.append(`${base}def`), "def");
		// 'ab' cannot extend a 43-char accumulator: the flip was wrong.
		assert.equal(acc.append("ab"), "ab");
		assert.equal(acc.text, `${base}defab`);
	});

	test("never flips on compliant deltas (mid-token splits)", () => {
		const acc = new TextAccumulator();
		const emitted: string[] = [];
		// Run-5 style: numbers split mid-token across chunk boundaries.
		for (const d of ["\n39\n40\n4", "1\n42\n43"]) {
			const e = acc.append(d);
			if (e !== null) emitted.push(e);
		}
		assert.deepEqual(emitted, ["\n39\n40\n4", "1\n42\n43"]);
		assert.equal(acc.text, "\n39\n40\n41\n42\n43");
	});

	test("strips <SYSTEM_MESSAGE> blocks across streamed chunks", () => {
		const acc = new TextAccumulator();
		const emitted: string[] = [];
		const chunks = [
			"The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n",
			"<SYSTEM_MESSAGE>\n[Message] timestamp=... content=Task id \"task-123\" finished with result: 0\n",
			"</SYSTEM_MESSAGE>\n",
			"Here is the real answer.",
		];
		for (const chunk of chunks) {
			const e = acc.append(chunk);
			if (e !== null) emitted.push(e);
		}
		const flushed = acc.flush();
		if (flushed !== null) emitted.push(flushed);

		assert.equal(emitted.join(""), "Here is the real answer.");
		assert.equal(acc.text, "Here is the real answer.");
	});
});
