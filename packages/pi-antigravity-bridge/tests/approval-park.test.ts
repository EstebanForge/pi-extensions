// Approval-gate park round-trip (docs/TODO.md 2.8): /approval endpoints,
// the provider-side park (onApproval -> shadow toolUse -> decision), and
// the marker-field strip on real G9 bridge args.
//
// Run: npm test

import { test, vi, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import type { McpServerHandle, McpBridgeDeps } from "../src/mcp-server.ts";
import { APPROVAL_PARK_TIMEOUT_MS, startMcpServer, TOKEN_HEADER } from "../src/mcp-server.ts";
import {
	APPROVAL_PARK_MS,
	ToolRoundTrips,
	type BridgeCallResultShape,
} from "../src/provider.ts";
import { GATE_MARKER } from "../src/approval-gate.ts";
import type { StreamDriver, DriverActivity, DriverTurnRequest } from "../src/driver.ts";

// --- shared harness -----------------------------------------------------------

let handle: McpServerHandle | null = null;

afterEach(async () => {
	await handle?.close();
	handle = null;
});

function deps(overrides: Partial<McpBridgeDeps> = {}): McpBridgeDeps {
	return {
		listTools: () => [],
		onToolCall: async () => ({ content: [{ type: "text", text: "ok" }], isError: false }),
		...overrides,
	};
}

const hookPayload = (name = "run_command", args: Record<string, unknown> = { CommandLine: "npm test" }) =>
	JSON.stringify({
		toolCall: { name, args },
		stepIdx: 3,
		conversationId: "conv-1",
		workspacePaths: ["/w"],
	});

function approvalUrl(port: number, path: string): string {
	return `http://127.0.0.1:${port}${path}`;
}

// --- endpoints ------------------------------------------------------------------

test("approval: POST parks and early-acks a ticket; onApproval gets the payload", async () => {
	const seen: Array<{ ticket: string; name: string }> = [];
	const r = await startMcpServer(
		deps({ onApproval: (ticket, payload) => seen.push({ ticket, name: payload.toolCall.name }) }),
	);
	handle = r.handle!;
	const res = await fetch(approvalUrl(handle.port, "/approval"), {
		method: "POST",
		headers: { "content-type": "application/json", [TOKEN_HEADER]: handle.token },
		body: hookPayload(),
	});
	assert.equal(res.status, 200);
	const body = (await res.json()) as { ticket?: string };
	assert.ok(body.ticket, "early-ack carries a ticket");
	assert.equal(seen.length, 1);
	assert.equal(seen[0]?.name, "run_command");
	assert.equal(seen[0]?.ticket, body.ticket);

	// Pending until resolved.
	const poll = await fetch(approvalUrl(handle.port, `/approval/${body.ticket}`), {
		headers: { [TOKEN_HEADER]: handle.token },
	});
	assert.deepEqual(await poll.json(), { status: "pending" });
});

test("approval: resolve allow -> terminal decision served until the TTL, then gone", async () => {
	const r = await startMcpServer(deps({ onApproval: () => {} }), { approvalTerminalTtlMs: 60 });
	handle = r.handle!;
	const res = await fetch(approvalUrl(handle.port, "/approval"), {
		method: "POST",
		headers: { "content-type": "application/json", [TOKEN_HEADER]: handle.token },
		body: hookPayload(),
	});
	const { ticket } = (await res.json()) as { ticket: string };
	assert.equal(handle.approvals.resolve(ticket, { allow: true }), true);
	assert.equal(handle.approvals.has(ticket), false, "settled ticket is no longer pending");
	const poll = await fetch(approvalUrl(handle.port, `/approval/${ticket}`), {
		headers: { [TOKEN_HEADER]: handle.token },
	});
	assert.deepEqual(await poll.json(), { decision: "allow" });
	// Duplicate hook pollers share the decision until the TTL (issue #79).
	const again = await fetch(approvalUrl(handle.port, `/approval/${ticket}`), {
		headers: { [TOKEN_HEADER]: handle.token },
	});
	assert.deepEqual(await again.json(), { decision: "allow" });
	await new Promise((r2) => setTimeout(r2, 120));
	const expired = await fetch(approvalUrl(handle.port, `/approval/${ticket}`), {
		headers: { [TOKEN_HEADER]: handle.token },
	});
	assert.equal(expired.status, 404, "expired ticket 404s (hook fails closed)");
});

test("approval gateTools all: reads and unknown tools park; bridge MCP calls allow directly", async () => {
	const parkedNames: string[] = [];
	const r = await startMcpServer(deps({ onApproval: (_t, p) => parkedNames.push(p.toolCall.name) }), {
		approvalGateTools: () => "all",
	});
	const h = r.handle!;
	handle = h;
	const post = (body: string) =>
		fetch(approvalUrl(h.port, "/approval"), {
			method: "POST",
			headers: { "content-type": "application/json", [TOKEN_HEADER]: h.token },
			body,
		});
	const read = await post(hookPayload("read_file", { Path: "/w/a.ts" }));
	const readBody = (await read.json()) as { ticket?: string };
	assert.ok(readBody.ticket, "read_file parks under gateTools all");
	const unknown = await post(hookPayload("update_steps", { steps: [] }));
	assert.ok(((await unknown.json()) as { ticket?: string }).ticket, "unknown tool parks");
	// Bridge's own MCP calls run in pi's loop: allow directly, never park.
	const own = await post(hookPayload("mcp_pi-bridge_bash", {}));
	assert.deepEqual(await own.json(), { decision: "allow" });
	const ownLean = await post(hookPayload("call_mcp_tool", { ServerName: "pi-bridge", ToolName: "bash" }));
	assert.deepEqual(await ownLean.json(), { decision: "allow" });
	// Other MCP servers' calls stay gated.
	const other = await post(hookPayload("mcp_github_search", { q: "x" }));
	assert.ok(((await other.json()) as { ticket?: string }).ticket, "other MCP servers park");
	assert.deepEqual(parkedNames, ["read_file", "update_steps", "mcp_github_search"]);
});

test("approval: duplicate hook fires with the same toolCall.id share one park", async () => {
	let parks = 0;
	const r = await startMcpServer(deps({ onApproval: () => (parks += 1) }));
	const h = r.handle!;
	handle = h;
	const body = JSON.stringify({ toolCall: { id: "call-42", name: "run_command", args: { CommandLine: "ls" } } });
	const first = await fetch(approvalUrl(h.port, "/approval"), {
		method: "POST",
		headers: { "content-type": "application/json", [TOKEN_HEADER]: h.token },
		body,
	});
	const { ticket } = (await first.json()) as { ticket: string };
	const second = await fetch(approvalUrl(h.port, "/approval"), {
		method: "POST",
		headers: { "content-type": "application/json", [TOKEN_HEADER]: h.token },
		body,
	});
	const secondBody = (await second.json()) as { ticket: string };
	assert.equal(parks, 1, "second hook fire must not park a new approval");
	assert.equal(secondBody.ticket, ticket, "both fires poll the same ticket");
	// Both pollers receive the same terminal decision.
	assert.equal(h.approvals.resolve(ticket, { allow: true }), true);
	for (let i = 0; i < 2; i++) {
		const poll: Response = await fetch(approvalUrl(h.port, `/approval/${ticket}`), {
			headers: { [TOKEN_HEADER]: h.token },
		});
		assert.deepEqual(await poll.json(), { decision: "allow" });
	}
});

test("approval: resolve deny carries the reason (the model's only feedback)", async () => {
	const r = await startMcpServer(deps({ onApproval: () => {} }));
	handle = r.handle!;
	const res = await fetch(approvalUrl(handle.port, "/approval"), {
		method: "POST",
		headers: { "content-type": "application/json", [TOKEN_HEADER]: handle.token },
		body: hookPayload(),
	});
	const { ticket } = (await res.json()) as { ticket: string };
	handle.approvals.resolve(ticket, { allow: false, reason: "rm is not allowed" });
	const poll = await fetch(approvalUrl(handle.port, `/approval/${ticket}`), {
		headers: { [TOKEN_HEADER]: handle.token },
	});
	assert.deepEqual(await poll.json(), { decision: "deny", reason: "rm is not allowed" });
});

test("approval: park timeout denies fail closed before the hook is killed", async () => {
	const r = await startMcpServer(deps({ onApproval: () => {} }), { approvalTimeoutMs: 30 });
	handle = r.handle!;
	const res = await fetch(approvalUrl(handle.port, "/approval"), {
		method: "POST",
		headers: { "content-type": "application/json", [TOKEN_HEADER]: handle.token },
		body: hookPayload(),
	});
	const { ticket } = (await res.json()) as { ticket: string };
	await new Promise((r2) => setTimeout(r2, 60));
	const poll = await fetch(approvalUrl(handle.port, `/approval/${ticket}`), {
		headers: { [TOKEN_HEADER]: handle.token },
	});
	const body = (await poll.json()) as { decision?: string; reason?: string };
	assert.equal(body.decision, "deny");
	assert.match(body.reason ?? "", /timed out/);
});

test("approval: bad token 403s; invalid payload 400s; ungated tool denies without parking", async () => {
	let parked = 0;
	const r = await startMcpServer(deps({ onApproval: () => (parked += 1) }));
	handle = r.handle!;
	const noToken = await fetch(approvalUrl(handle.port, "/approval"), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: hookPayload(),
	});
	assert.equal(noToken.status, 403);
	const badBody = await fetch(approvalUrl(handle.port, "/approval"), {
		method: "POST",
		headers: { "content-type": "application/json", [TOKEN_HEADER]: handle.token },
		body: JSON.stringify({ something: "else" }),
	});
	assert.equal(badBody.status, 400);
	const ungated = await fetch(approvalUrl(handle.port, "/approval"), {
		method: "POST",
		headers: { "content-type": "application/json", [TOKEN_HEADER]: handle.token },
		body: hookPayload("view_file", { TargetFile: "/w/x" }),
	});
	const ungatedBody = (await ungated.json()) as { decision?: string; ticket?: string };
	assert.equal(ungatedBody.decision, "deny", "ungated tools get a direct deny");
	assert.equal(ungatedBody.ticket, undefined, "no park for ungated tools");
	assert.equal(parked, 0, "onApproval never fires for ungated tools");
});

test("approval: unwired gate denies directly; close() settles pending parks deny", async () => {
	// No onApproval dep: the POST answers a terminal deny itself.
	const r = await startMcpServer(deps());
	handle = r.handle!;
	const unwired = await fetch(approvalUrl(handle.port, "/approval"), {
		method: "POST",
		headers: { "content-type": "application/json", [TOKEN_HEADER]: handle.token },
		body: hookPayload(),
	});
	const unwiredBody = (await unwired.json()) as { decision?: string };
	assert.equal(unwiredBody.decision, "deny");

	// Pending park at close: the hook must see a deny, never a hang.
	const r2 = await startMcpServer(deps({ onApproval: () => {} }));
	const h2 = r2.handle!;
	const res = await fetch(approvalUrl(h2.port, "/approval"), {
		method: "POST",
		headers: { "content-type": "application/json", [TOKEN_HEADER]: h2.token },
		body: hookPayload(),
	});
	const { ticket } = (await res.json()) as { ticket: string };
	await h2.close();
	try {
		const poll = await fetch(approvalUrl(h2.port, `/approval/${ticket}`), {
			headers: { [TOKEN_HEADER]: h2.token },
		});
		// A 200 deny is a settled fail-closed answer; any 4xx also fails the
		// hook closed (its JSON has no decision -> deny).
		const body = (await poll.json()) as { decision?: string };
		assert.ok(poll.status >= 400 || body.decision === "deny");
	} catch {
		// Server closed: ECONNREFUSED. The hook's fetch throws -> deny
		// unreachable -> fail closed. Also correct.
	}
});

// --- provider-side park ---------------------------------------------------------

/** Fake driver with a recording handle (mirrors the escalation harness). */
class RecordingDriver {
	pushed: DriverActivity[] = [];
	#handle = {
		id: "fake-turn",
		outcome: Promise.resolve({ status: "OK" as const, response: "ok", finished: true, aborted: false }),
		next: async (): Promise<DriverActivity | null> => null,
		pushExternal: (a: DriverActivity) => this.pushed.push(a),
	};
	get activeHandle() {
		return this.#handle;
	}
	kickIdle(): void {}
	reentry(): null {
		return null;
	}
	async run(_opts: DriverTurnRequest) {
		return this.#handle;
	}
}

interface ParkSpy {
	decisions: Array<{ ticket: string; allow: boolean; reason?: string }>;
	has(ticket: string): boolean;
	pending: Set<string>;
	resolve(ticket: string, d: { allow: true } | { allow: false; reason: string }): boolean;
}

/** Park double seeded with the in-flight tickets (in production the POST
 *  adds them; the provider only resolves). */
function parkSpy(tickets: string[]): ParkSpy {
	const spy: ParkSpy = {
		decisions: [],
		pending: new Set<string>(tickets),
		has(ticket) {
			return spy.pending.has(ticket);
		},
		resolve(ticket, d) {
			if (!spy.pending.has(ticket)) return false;
			spy.pending.delete(ticket);
			spy.decisions.push({ ticket, allow: d.allow, ...(d.allow ? {} : { reason: d.reason }) });
			return true;
		},
	};
	return spy;
}

test("provider park: onApproval emits the shadow toolUse and the result maps to allow", () => {
	const d = new RecordingDriver();
	const rt = new ToolRoundTrips(d as unknown as StreamDriver);
	const park = parkSpy(["t1"]);
	rt.approvalPark = park;
	rt.onApproval("t1", JSON.parse(hookPayload()) as never);
	// Parked + pushed as a bridge_call for the SHADOW tool with markers.
	assert.equal(rt.pendingIds.includes("t1"), true);
	assert.equal(park.pending.has("t1"), true);
	const push = d.pushed[0];
	assert.equal(push.type, "bridge_call");
	assert.equal((push as { name: string }).name, "bash");
	const args = (push as { args: Record<string, unknown> }).args;
	assert.equal(args.command, "npm test");
	assert.equal(args.cwd, undefined);
	assert.equal(args[GATE_MARKER], true);
	assert.equal(args.__agyTicket, "t1");
	assert.equal(args.__agyTool, "run_command");

	// Synthetic success -> allow.
	assert.equal(rt.resolve("t1", "Approved by approval gate: run_command", false), true);
	assert.deepEqual(park.decisions, [{ ticket: "t1", allow: true }]);
	assert.equal(rt.pendingIds.includes("t1"), false);
});

test("provider park: error result (extension block or policy deny) maps to deny with the text", () => {
	const d = new RecordingDriver();
	const rt = new ToolRoundTrips(d as unknown as StreamDriver);
	const park = parkSpy(["t2"]);
	rt.approvalPark = park;
	rt.onApproval("t2", JSON.parse(hookPayload("create_file", { TargetFile: "/w/a", CodeContent: "x" })) as never);
	const push = d.pushed[0] as { name: string; args: Record<string, unknown> };
	assert.equal(push.name, "write");
	assert.equal(push.args.path, "/w/a");
	assert.equal(push.args.content, "x");
	rt.resolve("t2", "rm is not allowed", true);
	assert.deepEqual(park.decisions, [{ ticket: "t2", allow: false, reason: "rm is not allowed" }]);
});

test("provider park: unwired park denies fail-closed and parks nothing", () => {
	const d = new RecordingDriver();
	const rt = new ToolRoundTrips(d as unknown as StreamDriver);
	rt.onApproval("t3", JSON.parse(hookPayload()) as never);
	assert.deepEqual(d.pushed, [], "no toolUse without a wired park");
	assert.equal(rt.pendingIds.includes("t3"), false);
});

test("provider park: ungated native tool denies without parking", () => {
	const d = new RecordingDriver();
	const rt = new ToolRoundTrips(d as unknown as StreamDriver);
	const park = parkSpy(["t4"]);
	rt.approvalPark = park;
	rt.onApproval("t4", JSON.parse(hookPayload("view_file", { TargetFile: "/w/x" })) as never);
	assert.deepEqual(d.pushed, []);
	assert.equal(rt.pendingIds.includes("t4"), false);
	assert.equal(park.decisions.length, 1);
	assert.equal(park.decisions[0]?.allow, false);
	assert.match(park.decisions[0]?.reason ?? "", /gate tool call/);
});

test("provider park: timeout denies fail-closed; the late result logs approval-late", async () => {
	const d = new RecordingDriver();
	const rt = new ToolRoundTrips(d as unknown as StreamDriver);
	const park = parkSpy(["t5"]);
	rt.approvalPark = park;
	// Fire the park timer (APPROVAL_PARK_MS) with fake time. Fake timers arm
	// BEFORE onApproval so the park's setTimeout is captured by the fake clock.
	vi.useFakeTimers();
	try {
		rt.onApproval("t5", JSON.parse(hookPayload()) as never);
		await vi.advanceTimersByTimeAsync(APPROVAL_PARK_MS + 1);
	} finally {
		vi.useRealTimers();
	}
	assert.deepEqual(park.decisions.map((x) => ({ ...x, reason: typeof x.reason })), [
		{ ticket: "t5", allow: false, reason: "string" },
	]);
	assert.match(park.decisions[0].reason ?? "", /timed out/);
	assert.equal(rt.pendingIds.includes("t5"), false);
	// The late shadow result must not crash or re-resolve.
	assert.equal(rt.resolve("t5", "late approval", false), false);
});

test("provider park: G9 args are stripped of marker fields before the toolUse", () => {
	const d = new RecordingDriver();
	const rt = new ToolRoundTrips(d as unknown as StreamDriver);
	const p = rt.onToolCall("c9", "bash", { command: "ls", [GATE_MARKER]: true, __agyTicket: "forged" }, new AbortController().signal);
	rt.resolve("c9", "out", false);
	return p.then((r) => {
		const res = r as BridgeCallResultShape;
		assert.equal(res.isError, false);
		const push = d.pushed[0] as { args: Record<string, unknown> };
		assert.equal(push.args[GATE_MARKER], undefined, "marker stripped from real bridge args");
		assert.equal(push.args.__agyTicket, undefined, "ticket stripped from real bridge args");
		assert.equal(push.args.command, "ls");
	});
});

test("provider park: failAll settles parked approvals with a deny", () => {
	const d = new RecordingDriver();
	const rt = new ToolRoundTrips(d as unknown as StreamDriver);
	const park = parkSpy(["t6"]);
	rt.approvalPark = park;
	rt.onApproval("t6", JSON.parse(hookPayload()) as never);
	rt.failAll("antigravity session shut down");
	assert.equal(park.decisions.length, 1);
	assert.equal(park.decisions[0]?.allow, false);
	assert.match(park.decisions[0]?.reason ?? "", /shut down/);
});

// Sanity on the exported constant the extension stages hooks with.
test("approval park budget matches the G9 envelope and the staged hook margin", () => {
	assert.equal(APPROVAL_PARK_MS, APPROVAL_PARK_TIMEOUT_MS);
	assert.equal(APPROVAL_PARK_MS, 480_000);
});

test("provider park: gateTools all pushes agy_read and agy_tool; changes coverage denies reads", () => {
	const d = new RecordingDriver();
	const rt = new ToolRoundTrips(d as unknown as StreamDriver);
	const park = parkSpy(["ta1", "ta2"]);
	rt.approvalGateMode = "dedicated";
	rt.approvalGateTools = "all";
	rt.approvalPark = park;
	rt.onApproval("ta1", JSON.parse(hookPayload("read_file", { Path: "/w/a.ts" })) as never);
	rt.onApproval("ta2", JSON.parse(hookPayload("update_steps", { steps: [] })) as never);
	const readPush = d.pushed[0] as { name: string; args: Record<string, unknown> };
	assert.equal(readPush.name, "agy_read");
	assert.equal(readPush.args.path, "/w/a.ts");
	assert.equal(readPush.args[GATE_MARKER], true);
	const toolPush = d.pushed[1] as { name: string; args: Record<string, unknown> };
	assert.equal(toolPush.name, "agy_tool");
	assert.equal(toolPush.args.tool, "update_steps");
	assert.deepEqual(toolPush.args.args, { steps: [] });

	// Default changes coverage keeps denying native reads.
	const d2 = new RecordingDriver();
	const rt2 = new ToolRoundTrips(d2 as unknown as StreamDriver);
	const park2 = parkSpy(["ta3"]);
	rt2.approvalPark = park2;
	rt2.onApproval("ta3", JSON.parse(hookPayload("read_file", { Path: "/w/a.ts" })) as never);
	assert.deepEqual(d2.pushed, []);
	assert.equal(park2.decisions[0]?.allow, false);
});

test("provider park: dedicated mode pushes agy_bash/agy_write/agy_edit tool names", () => {
	const d = new RecordingDriver();
	const rt = new ToolRoundTrips(d as unknown as StreamDriver);
	const park = parkSpy(["td1", "td2"]);
	rt.approvalGateMode = "dedicated";
	rt.approvalPark = park;
	rt.onApproval("td1", JSON.parse(hookPayload("run_command", { CommandLine: "npm test" })) as never);
	rt.onApproval("td2", JSON.parse(hookPayload("write_file", { Path: "/w/a.txt", Content: "hi" })) as never);
	assert.equal((d.pushed[0] as { name: string }).name, "agy_bash");
	assert.equal((d.pushed[1] as { name: string }).name, "agy_write");
	assert.equal((d.pushed[0] as { args: Record<string, unknown> }).args[GATE_MARKER], true);
});
