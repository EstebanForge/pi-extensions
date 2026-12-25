// Pins for the approval-gate shadow factory (docs/TODO.md 2.8 V1).
// The shadow tool is the load-bearing piece of the approval gate: marker
// calls must NEVER reach the real builtin, non-marker calls must behave
// exactly like the builtin, and denials must throw (pi converts thrown
// errors into error tool results carrying the message).
//
// Run: npm test

import assert from "node:assert/strict";
import { test } from "vitest";
import {
	DEDICATED_GATE_TOOLS,
	GATE_MARKER,
	MARKER_FIELDS,
	createDedicatedGateTool,
	createShadowTool,
	dedicatedGateToolNames,
	findToolCollisions,
	gateToolName,
	mapNativeToGate,
	mapNativeToShadow,
	stripMarkerFields,
	withGateMarkerSchema,
	type AnyToolDefinition,
	type GateDecision,
} from "../src/approval-gate.ts";
import { GATED_AGY_TOOL_SET } from "../src/approval-hook.ts";

// pi 1.0.0: tool execute() receives ExtensionToolContext (ExtensionContext + tools/executeTool).
// The shadow factory only forwards ctx (to the policy and the real builtin), so the stub
// carries the members the gate itself touches and casts through unknown; pi adds required
// context members across versions and a full stub would rot with each release.
const ctxStub = {
	hasUI: false,
	tools: [],
	executeTool: async () => {
		throw new Error("executeTool is not available in the approval-gate test stub");
	},
} as unknown as import("@earendil-works/pi-coding-agent").ExtensionToolContext;

interface ExecuteLog {
	params: Record<string, unknown>;
	toolCallId: string;
}

function baseBashTool() {
	const log: ExecuteLog[] = [];
	const base: AnyToolDefinition = {
		name: "bash",
		label: "Bash",
		description: "runs a shell command",
		parameters: {
			type: "object",
			properties: { command: { type: "string" }, timeout: { type: "number" } },
			required: ["command"],
		},
		execute: async (toolCallId, params) => {
			log.push({ toolCallId, params: params as Record<string, unknown> });
			return {
				content: [{ type: "text", text: `RAN:${(params as { command: string }).command}` }],
				details: { ran: true },
			};
		},
	};
	return { base, log };
}

const allow = (): GateDecision => ({ allow: true });
const denyWith = (reason: string) => (): GateDecision => ({ allow: false, reason });

/** Registry-style ticket verifier for pins: only "live" is parked. */
const verifyLive = (ticket: string): boolean => ticket === "live";

/** Marker params for a parked call: marker + ticket + native name. */
const parked = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
	[GATE_MARKER]: true,
	__agyTicket: "live",
	__agyTool: "run_command",
	...extra,
});

test("shadow keeps identity and injects marker fields into the schema", () => {
	const { base } = baseBashTool();
	const shadow = createShadowTool(base, allow);
	assert.equal(shadow.name, "bash");
	assert.equal(shadow.label, "Bash");
	assert.equal(shadow.description, "runs a shell command");
	const props = (shadow.parameters as { properties: Record<string, unknown> }).properties;
	assert.ok(props.command, "command prop preserved");
	for (const field of MARKER_FIELDS) assert.ok(props[field], `marker field ${field} present`);
	// base schema untouched
	const baseProps = (base.parameters as { properties: Record<string, unknown> }).properties;
	assert.equal(baseProps[GATE_MARKER], undefined);
});

test("marker call with allow: synthetic result, builtin never executes", async () => {
	const { base, log } = baseBashTool();
	let policyCalls = 0;
	const shadow = createShadowTool(
		base,
		(call) => {
			policyCalls += 1;
			assert.equal(call.tool, "run_command");
			return { allow: true };
		},
		{ verifyTicket: verifyLive },
	);
	const result = await shadow.execute(
		"t1",
		parked({ command: "npm test", cwd: "/w" }),
		undefined,
		undefined,
		ctxStub,
	);
	assert.equal(policyCalls, 1);
	assert.equal(log.length, 0, "builtin must not run for marker calls");
	const text = (result.content as Array<{ text?: string }>)[0]?.text ?? "";
	assert.match(text, /Approved by approval gate: run_command/);
	assert.match(text, /No local execution/);
});

test("marker call with deny: throws with the reason, builtin never executes", async () => {
	const { base, log } = baseBashTool();
	const shadow = createShadowTool(base, denyWith("rm is not allowed"), { verifyTicket: verifyLive });
	await assert.rejects(
		shadow.execute("t2", parked({ command: "rm -rf /" }), undefined, undefined, ctxStub),
		/rm is not allowed/,
	);
	assert.equal(log.length, 0);
});

test("policy throw fails closed: throws, builtin never executes", async () => {
	const { base, log } = baseBashTool();
	const shadow = createShadowTool(
		base,
		() => {
			throw new Error("policy exploded");
		},
		{ verifyTicket: verifyLive },
	);
	await assert.rejects(
		shadow.execute("t3", parked({ command: "ls" }), undefined, undefined, ctxStub),
		/approval gate policy failed: policy exploded/,
	);
	assert.equal(log.length, 0);
});

test("pre-aborted signal throws without consulting the policy", async () => {
	const { base, log } = baseBashTool();
	let policyCalls = 0;
	const shadow = createShadowTool(
		base,
		() => {
			policyCalls += 1;
			return allow();
		},
		{ verifyTicket: verifyLive },
	);
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(
		shadow.execute("t4", parked({ command: "ls" }), controller.signal, undefined, ctxStub),
		/aborted before a decision/,
	);
	assert.equal(policyCalls, 0);
	assert.equal(log.length, 0);
});

test("forged marker without a ticket throws before the policy runs", async () => {
	const { base, log } = baseBashTool();
	let policyCalls = 0;
	const shadow = createShadowTool(
		base,
		() => {
			policyCalls += 1;
			return allow();
		},
		{ verifyTicket: verifyLive },
	);
	await assert.rejects(
		shadow.execute("t10", { command: "ls", [GATE_MARKER]: true, __agyTool: "run_command" }, undefined, undefined, ctxStub),
		/unrecognized or stale approval ticket/,
	);
	assert.equal(policyCalls, 0, "policy must never see a forged call");
	assert.equal(log.length, 0);
});

test("marker with a stale ticket (not in the registry) denies even under allow policy", async () => {
	const { base, log } = baseBashTool();
	const shadow = createShadowTool(base, allow, { verifyTicket: verifyLive });
	await assert.rejects(
		shadow.execute("t11", parked({ command: "ls", __agyTicket: "expired" }), undefined, undefined, ctxStub),
		/unrecognized or stale approval ticket/,
	);
	assert.equal(log.length, 0);
});

test("gate branch keys on the marker value, not on other __agy fields", async () => {
	const { base, log } = baseBashTool();
	const shadow = createShadowTool(base, allow, { verifyTicket: verifyLive });
	const result = await shadow.execute(
		"t5",
		parked({ command: "echo hi" }),
		undefined,
		undefined,
		ctxStub,
	);
	// marker true -> gate path (approved here), never delegation
	assert.equal(log.length, 0);
	assert.ok((result.content as Array<{ text?: string }>)[0]?.text?.includes("Approved"));
});

test("non-marker call delegates verbatim to the builtin", async () => {
	const { base, log } = baseBashTool();
	const shadow = createShadowTool(base, denyWith("no"));
	const result = await shadow.execute("t6", { command: "echo hi" }, undefined, undefined, ctxStub);
	assert.equal(log.length, 1);
	assert.deepEqual(log[0].params, { command: "echo hi" }, "builtin receives clean params");
	assert.equal((result.content as Array<{ text?: string }>)[0]?.text, "RAN:echo hi");
});

test("abort while the policy is pending unblocks execute with a throw", async () => {
	const { base, log } = baseBashTool();
	const controller = new AbortController();
	const shadow = createShadowTool(
		base,
		() => {
			controller.abort();
			return allow();
		},
		{ verifyTicket: verifyLive },
	);
	await assert.rejects(
		shadow.execute("t8", parked({ command: "ls" }), controller.signal, undefined, ctxStub),
		/aborted before a decision/,
	);
	assert.equal(log.length, 0);
});


test("abort while the policy is still pending (async policy) unblocks execute", async () => {
	const { base, log } = baseBashTool();
	const controller = new AbortController();
	const shadow = createShadowTool(
		base,
		async () => {
			await new Promise((r) => setTimeout(r, 250));
			return allow();
		},
		{ verifyTicket: verifyLive },
	);
	setTimeout(() => controller.abort(), 20);
	await assert.rejects(
		shadow.execute("t9", parked({ command: "ls" }), controller.signal, undefined, ctxStub),
		/aborted before a decision/,
	);
	assert.equal(log.length, 0);
});


test("deny without reason falls back to a generic message naming the tool", async () => {
	const { base } = baseBashTool();
	const shadow = createShadowTool(base, () => ({ allow: false }), { verifyTicket: verifyLive });
	await assert.rejects(
		shadow.execute("t7", parked({ command: "ls" }), undefined, undefined, ctxStub),
		/blocked by approval gate \(run_command\)/,
	);
});

test("stripMarkerFields removes exactly the marker fields", () => {
	const stripped = stripMarkerFields({
		command: "x",
		[GATE_MARKER]: true,
		__agyTicket: "t",
		__agyTool: "run_command",
	});
	assert.deepEqual(stripped, { command: "x" });
});

test("withGateMarkerSchema does not mutate the base schema object", () => {
	const { base } = baseBashTool();
	const before = JSON.stringify(base.parameters);
	withGateMarkerSchema(base.parameters);
	assert.equal(JSON.stringify(base.parameters), before);
});

test("mapNativeToShadow covers the gated matcher set", () => {
	// Live-captured shape (F1):
	assert.deepEqual(mapNativeToShadow("create_file", { TargetFile: "/w/a.txt", CodeContent: "hi", Description: "d", Overwrite: true }), {
		shadow: "write",
		input: { path: "/w/a.txt", content: "hi" },
	});
	assert.deepEqual(mapNativeToShadow("write_to_file", { TargetFile: "/w/b.txt", CodeContent: "x" }), {
		shadow: "write",
		input: { path: "/w/b.txt", content: "x" },
	});
	// agy 1.5.11 tool family (issue #18 live captures): write_file with
	// Path/Content; old names still accepted as fallbacks for older agy.
	assert.deepEqual(mapNativeToShadow("write_file", { Path: "/w/f.txt", Content: "abc" }), {
		shadow: "write",
		input: { path: "/w/f.txt", content: "abc" },
	});
	assert.deepEqual(mapNativeToShadow("write_file", { TargetFile: "/w/g.txt", CodeContent: "x" }), {
		shadow: "write",
		input: { path: "/w/g.txt", content: "x" },
	});
	assert.deepEqual(mapNativeToShadow("run_command", { CommandLine: "npm test", Cwd: "/w" }), {
		shadow: "bash",
		input: { command: "npm test", cwd: "/w" },
	});
	assert.deepEqual(mapNativeToShadow("run_command", { CommandLine: "ls" }), {
		shadow: "bash",
		input: { command: "ls" },
	});
	assert.deepEqual(
		mapNativeToShadow("replace_file_content", { TargetFile: "/w/c.txt", SearchText: "a", ReplacementContent: "b" }),
		{ shadow: "edit", input: { path: "/w/c.txt", edits: [{ oldText: "a", newText: "b" }] } },
	);
	assert.deepEqual(
		mapNativeToShadow("multi_replace_file_content", {
			TargetFile: "/w/d.txt",
			ReplacementChunks: [{ SearchText: "a", ReplacementContent: "b" }, { SearchText: "c", ReplacementContent: "d" }],
		}),
		{ shadow: "edit", input: { path: "/w/d.txt", edits: [{ oldText: "a", newText: "b" }, { oldText: "c", newText: "d" }] } },
	);
	assert.deepEqual(mapNativeToShadow("edit_file", { TargetFile: "/w/e.txt", ReplacementContent: "z" }), {
		shadow: "edit",
		input: { path: "/w/e.txt", edits: [{ oldText: "", newText: "z" }] },
	});
	assert.deepEqual(mapNativeToShadow("edit_file", { Path: "/w/h.txt", Target: "old", Replacement: "new" }), {
		shadow: "edit",
		input: { path: "/w/h.txt", edits: [{ oldText: "old", newText: "new" }] },
	});
	assert.deepEqual(
		mapNativeToShadow("edit_file", { TargetFile: "/w/i.txt", SearchText: "a", ReplacementContent: "b" }),
		{ shadow: "edit", input: { path: "/w/i.txt", edits: [{ oldText: "a", newText: "b" }] } },
	);
});

test("mapNativeToShadow denies gated write/edit whose target path cannot be resolved", () => {
	// Fail closed BEFORE parking (issue #18): a shadow with an empty path is
	// decision garbage for path-prefix permission extensions. run_command has
	// no path argument and stays mappable. Non-string or whitespace paths are
	// unresolved targets, not coercible ones.
	assert.equal(mapNativeToShadow("write_file", { Content: "x" }), null);
	assert.equal(mapNativeToShadow("write_to_file", {}), null);
	assert.equal(mapNativeToShadow("write_file", { Path: 5, Content: "x" }), null);
	assert.equal(mapNativeToShadow("write_file", { Path: {}, Content: "x" }), null);
	assert.equal(mapNativeToShadow("write_file", { Path: "   ", Content: "x" }), null);
	assert.equal(mapNativeToShadow("edit_file", { Target: "a", Replacement: "b" }), null);
	assert.equal(mapNativeToShadow("edit_file", {}), null);
	assert.equal(mapNativeToShadow("multi_replace_file_content", { ReplacementChunks: [] }), null);
	assert.equal(
		// Valid path but no chunk carries any change information.
		mapNativeToShadow("multi_replace_file_content", { Path: "/w/m.txt", ReplacementChunks: [{}, "junk"] }),
		null,
	);
	assert.deepEqual(mapNativeToShadow("run_command", {}), { shadow: "bash", input: { command: "" } });
});

test("every gated tool name maps for a well-formed payload", () => {
	// Matcher and mapping must not drift: a name added to GATED_AGY_TOOLS
	// without a mapNativeToShadow case would deny legitimate calls silently.
	for (const name of GATED_AGY_TOOL_SET) {
		const payload: Record<string, unknown> =
			name === "run_command"
				? { CommandLine: "ls" }
				: name === "multi_replace_file_content"
					? { Path: "/w/m.txt", ReplacementChunks: [{ SearchText: "a", ReplacementContent: "b" }] }
					: name === "replace_file_content"
						? { Path: "/w/r.txt", Target: "a", Replacement: "b" }
						: { Path: "/w/x.txt", Content: "x" };
		assert.ok(mapNativeToShadow(name, payload), `gated tool ${name} has no shadow mapping`);
	}
});

test("mapNativeToShadow returns null for ungated names and tolerates junk args", () => {
	assert.equal(mapNativeToShadow("view_file", {}), null);
	assert.equal(mapNativeToShadow("grep_search", {}), null);
	assert.equal(mapNativeToShadow("totally_unknown", {}), null);
	assert.deepEqual(mapNativeToShadow("run_command", {} as Record<string, unknown>), {
		shadow: "bash",
		input: { command: "" },
	});
});

test("gateToolName maps kinds for shadow and dedicated modes", () => {
	assert.equal(gateToolName("bash", "shadow"), "bash");
	assert.equal(gateToolName("write", "shadow"), "write");
	assert.equal(gateToolName("edit", "shadow"), "edit");
	assert.equal(gateToolName("bash", "dedicated"), DEDICATED_GATE_TOOLS.bash);
	assert.equal(gateToolName("write", "dedicated"), DEDICATED_GATE_TOOLS.write);
	assert.equal(gateToolName("edit", "dedicated"), DEDICATED_GATE_TOOLS.edit);
});

test("findToolCollisions flags non-builtin owners and accepts real builtins", () => {
	assert.deepEqual(
		findToolCollisions([
			{ name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" } },
			{ name: "write", sourceInfo: { source: "builtin", path: "builtin:write" } },
			{ name: "edit", sourceInfo: { source: "builtin", path: "builtin:edit" } },
			{ name: "custom_tool", sourceInfo: { source: "npm:other", path: "/x/other" } },
		]),
		[],
	);
	assert.deepEqual(
		findToolCollisions([
			{ name: "bash", sourceInfo: { source: "npm:pi-processes", path: "/x/pi-processes" } },
			{ name: "write", sourceInfo: { source: "builtin", path: "builtin:write" } },
			{ name: "edit", sourceInfo: { source: "sdk", path: "sdk:edit" } },
		]),
		[
			{ name: "bash", source: "npm:pi-processes", path: "/x/pi-processes" },
			{ name: "edit", source: "sdk", path: "sdk:edit" },
		],
	);
	assert.deepEqual(findToolCollisions([{ name: "bash" }]), [
		{ name: "bash", source: undefined, path: undefined },
	]);
});

test("gateTools all maps native reads to agy_read and everything else to agy_tool", () => {
	// "changes" coverage unchanged: reads stay unmapped.
	assert.equal(mapNativeToGate("read_file", { Path: "/w/a.ts" }, "changes"), null);
	assert.equal(mapNativeToGate("update_steps", {}, "changes"), null);
	// Reads map with the path; extra keys are ignored so path rules still see them.
	assert.deepEqual(mapNativeToGate("read_file", { Path: "/w/a.ts", StartLine: 3 }, "all"), {
		kind: "read",
		input: { path: "/w/a.ts" },
	});
	assert.deepEqual(mapNativeToGate("view_file", { TargetFile: " /w/b.ts " }, "all"), {
		kind: "read",
		input: { path: "/w/b.ts" },
	});
	// Unresolved read target denies (null), never parks an empty path.
	assert.equal(mapNativeToGate("read_file", { StartLine: 1 }, "all"), null);
	// Generic: raw args preserved, path hoisted when a path-like key exists.
	assert.deepEqual(mapNativeToGate("update_steps", { steps: [1, 2] }, "all"), {
		kind: "tool",
		input: { tool: "update_steps", args: { steps: [1, 2] } },
	});
	assert.deepEqual(mapNativeToGate("web_search", { Query: "x", file_path: "/w/c" }, "all"), {
		kind: "tool",
		input: { tool: "web_search", args: { Query: "x", file_path: "/w/c" }, path: "/w/c" },
	});
	// Mutating tools keep their mapping under "all".
	assert.deepEqual(mapNativeToGate("run_command", { CommandLine: "ls" }, "all"), {
		kind: "bash",
		input: { command: "ls" },
	});
});

test("read/tool gate tools are dedicated-only and coverage controls the name set", () => {
	assert.equal(gateToolName("read", "shadow"), "agy_read");
	assert.equal(gateToolName("tool", "shadow"), "agy_tool");
	assert.equal(gateToolName("bash", "shadow"), "bash");
	assert.equal(gateToolName("read", "dedicated"), "agy_read");
	assert.deepEqual(dedicatedGateToolNames("changes"), ["agy_bash", "agy_write", "agy_edit"]);
	assert.deepEqual(dedicatedGateToolNames("all"), ["agy_bash", "agy_write", "agy_edit", "agy_read", "agy_tool"]);
	assert.equal(DEDICATED_GATE_TOOLS.read, "agy_read");
	assert.equal(DEDICATED_GATE_TOOLS.tool, "agy_tool");
});

test("dedicated gate tool hides declarations, keeps schema, and rejects non-marker calls", async () => {
	const { base, log } = baseBashTool();
	const tool = createDedicatedGateTool("bash", base, allow, { verifyTicket: verifyLive });
	assert.equal(tool.name, "agy_bash");
	assert.equal(tool.exposure, "model-only");
	assert.deepEqual(tool.prepareLoadout?.({} as never), { hiddenDeclarations: ["agy_bash"] });
	const props = (tool.parameters as { properties: Record<string, unknown> }).properties;
	assert.ok(props.command, "command prop preserved");
	for (const field of MARKER_FIELDS) assert.ok(props[field], `marker field ${field} present`);
	const baseProps = (base.parameters as { properties: Record<string, unknown> }).properties;
	assert.equal(baseProps[GATE_MARKER], undefined);

	await assert.rejects(
		tool.execute("c1", { command: "echo hi" }, undefined, undefined, ctxStub),
		/only accepts internal bridge approval calls/,
	);
	assert.equal(log.length, 0, "base builtin must never execute through dedicated tool");

	await assert.rejects(
		tool.execute("c2", { ...parked({ command: "echo hi" }), __agyTicket: "forged" }, undefined, undefined, ctxStub),
		/unrecognized or stale approval ticket/,
	);
	assert.equal(log.length, 0);

	const allowed = await tool.execute("c3", parked({ command: "npm test" }), undefined, undefined, ctxStub);
	assert.equal(log.length, 0);
	const text = (allowed.content as Array<{ text?: string }>)[0]?.text ?? "";
	assert.match(text, /Approved by approval gate: run_command/);

	const denying = createDedicatedGateTool("bash", base, denyWith("blocked"), { verifyTicket: verifyLive });
	await assert.rejects(
		denying.execute("c4", parked({ command: "rm -rf /" }), undefined, undefined, ctxStub),
		/blocked/,
	);
	assert.equal(log.length, 0);
});
