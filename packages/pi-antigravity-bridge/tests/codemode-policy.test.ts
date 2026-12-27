// Codemode native-tool routing policy (issue #86): capability gating, the
// shared deny reason, the generated PreToolUse hook script, the hook-group
// merge, and the approval-server short-circuit.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import {
	CODEMODE_NATIVE_POLICY_MAP,
	RESERVED_NATIVE_RULE_NAMES,
	activeCodemodePolicy,
	parseCodemodeNativeRules,
	routingDenyReason,
	routingHookScriptSource,
	routingMatcher,
	type CodemodePolicyState,
} from "../src/codemode-policy.ts";
import {
	buildRoutingGroup,
	gateGroupKey,
	mergeHookGroupIntoAcpHome,
	removeRoutingHookScripts,
	routingGroupKey,
	routingHookScriptPath,
} from "../src/approval-hook.ts";
import { AcpConnection } from "../src/acp/connection.ts";
import { TOKEN_HEADER, startMcpServer } from "../src/mcp-server.ts";

const FAKE_SERVER = fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url));

test("activeCodemodePolicy: requires codemode, maps capabilities and the active shell", () => {
	assert.equal(activeCodemodePolicy(["read", "write", "bash"]), null, "no codemode -> inactive");
	assert.deepEqual(activeCodemodePolicy(["codemode", "read", "write", "edit", "bash"]), {
		read: true,
		write: true,
		edit: true,
		shell: "bash",
		extra: {},
		rules: [],
	});
	// PowerShell-only Windows set; bash wins when both are active.
	assert.deepEqual(activeCodemodePolicy(["codemode", "powershell", "read"]), {
		read: true,
		write: false,
		edit: false,
		shell: "powershell",
		extra: {},
		rules: [],
	});
	assert.equal(activeCodemodePolicy(["codemode", "bash", "powershell"])?.shell, "bash");
});

test("routingMatcher covers the native map and never matches bridge MCP tools", () => {
	const re = new RegExp(routingMatcher());
	for (const name of Object.keys(CODEMODE_NATIVE_POLICY_MAP)) assert.ok(re.test(name), name);
	for (const name of ["call_mcp_tool", "mcp_pi-bridge_bash", "mcp_probe-bridge_probe_code", "search_web", "invoke_subagent", "view_file"]) {
		assert.equal(re.test(name), false, `matcher must not match ${name}`);
	}
});

test("routingDenyReason: per-capability messages, inactive capability, artifact allow", () => {
	const state = { read: true, write: true, edit: false, shell: "bash" as const };
	const readReason = routingDenyReason("read_file", { Path: "/w/a.ts" }, { cwd: "/w" }, state);
	assert.match(readReason ?? "", /Native read_file is off for this session/);
	assert.match(readReason ?? "", /use tools\.read inside the script/);
	assert.match(readReason ?? "", /api\("read"\)/);
	assert.equal(routingDenyReason("edit_file", { Path: "/w/a" }, { cwd: "/w" }, state), null, "edit inactive -> no deny");
	assert.match(routingDenyReason("run_command", { CommandLine: "ls" }, { cwd: "/w" }, state) ?? "", /use tools\.bash/);
	assert.match(
		routingDenyReason("run_command", { CommandLine: "ls" }, { cwd: "/w" }, { ...state, shell: "powershell" }) ?? "",
		/use tools\.powershell/,
	);
	assert.equal(routingDenyReason("update_steps", {}, {}, state), null, "uncovered tool untouched");
	// Artifacts (brain dir, plans, spilled output) stay writable.
	const artifactPayload = { cwd: "/w", artifactDirectoryPath: "/home/u/.gemini/antigravity-cli/brain/conv-1" };
	assert.equal(
		routingDenyReason("write_file", { Path: "/home/u/.gemini/antigravity-cli/brain/conv-1/output.txt", Content: "x" }, artifactPayload, state),
		null,
	);
	assert.equal(
		routingDenyReason("read_file", { Path: "brain/conv-1/plan.md" }, { cwd: "/w", artifactDirectoryPath: "/w/brain/conv-1" }, state) === null,
		true,
		"relative artifact path resolves against cwd",
	);
	assert.match(
		routingDenyReason("write_file", { Path: "/w/src/app.ts", Content: "x" }, artifactPayload, state) ?? "",
		/Native write_file is off/,
	);
});

test("generated hook script: deny on match, {} otherwise, artifact allow, bad JSON fails open", () => {
	const state = { read: true, write: true, edit: false, shell: "bash" as const };
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-route-hook-"));
	const script = path.join(dir, "hook.mjs");
	fs.writeFileSync(script, routingHookScriptSource(state));
	const run = (stdin: string) => spawnSync(process.execPath, [script], { input: stdin, encoding: "utf8" });
	try {
		const deny = run(JSON.stringify({ toolCall: { name: "read_file", args: { Path: "/w/a.ts" } }, cwd: "/w" }));
		assert.equal(deny.status, 0);
		const denyJson = JSON.parse(deny.stdout) as { decision?: string; reason?: string };
		assert.equal(denyJson.decision, "deny");
		assert.match(denyJson.reason ?? "", /tools\.read/);
		assert.deepEqual(JSON.parse(run(JSON.stringify({ toolCall: { name: "edit_file", args: { Path: "/w/a" } } })).stdout), {}, "inactive capability passes");
		assert.deepEqual(JSON.parse(run(JSON.stringify({ toolCall: { name: "mcp_pi-bridge_bash", args: {} } })).stdout), {}, "MCP tool passes");
		assert.deepEqual(
			JSON.parse(
				run(
					JSON.stringify({
						toolCall: { name: "write_file", args: { Path: "/home/u/brain/c1/output.txt", Content: "x" } },
						artifactDirectoryPath: "/home/u/brain/c1",
						cwd: "/w",
					}),
				).stdout,
			),
			{},
			"artifact path allowed",
		);
		assert.deepEqual(JSON.parse(run("not json").stdout), {}, "bad JSON fails open (pass-through)");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("routing group key sorts before the gate group key; merge preserves other groups", () => {
	assert.ok(routingGroupKey(42) < gateGroupKey(42), "routing group is evaluated first by agy");
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-route-home-"));
	try {
		fs.mkdirSync(path.join(home, "config"), { recursive: true });
		fs.writeFileSync(
			path.join(home, "config", "hooks.json"),
			JSON.stringify({ "user-linter": { enabled: true }, [gateGroupKey(42)]: { enabled: true, PreToolUse: [] } }),
		);
		const group = buildRoutingGroup("/tmp/hook.mjs", routingMatcher());
		assert.ok(JSON.stringify(group).includes("^(read_file|"), "anchored native matcher");
		const withExtra = buildRoutingGroup(
			"/tmp/hook.mjs",
			routingMatcher(activeCodemodePolicy(["codemode", "web_search"], { rules: { search_web: "web_search" } })!),
		);
		assert.ok(JSON.stringify(withExtra).includes("search_web"), "group matcher carries resolved extra rules");
		assert.ok(JSON.stringify(withExtra).includes("read_file"), "group matcher keeps the base map");
		const res = mergeHookGroupIntoAcpHome(home, routingGroupKey(42), group);
		assert.equal(res.wrote, true);
		const written = JSON.parse(fs.readFileSync(path.join(home, "config", "hooks.json"), "utf8")) as Record<string, unknown>;
		assert.ok(written["user-linter"], "user group preserved");
		assert.ok(written[gateGroupKey(42)], "gate group preserved");
		assert.deepEqual(written[routingGroupKey(42)], group);
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test("AcpConnection merges extra staged hook groups at spawn", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-route-conn-"));
	const geminiHome = path.join(dir, "gemini");
	fs.mkdirSync(path.join(geminiHome, "config"), { recursive: true });
	let seenHome: string | undefined;
	const conn = new AcpConnection({
		bin: process.execPath,
		binArgs: [FAKE_SERVER],
		cwd: dir,
		isolateHome: { geminiHome, parentDir: path.join(dir, "staged") },
		extraEnv: { ACP_FAKE_SCENARIO: "happy" },
		log: () => {},
		onUpdate: () => {},
		onExit: () => {},
		extraStagedHooks: (stagedHome) => {
			seenHome = stagedHome;
			mergeHookGroupIntoAcpHome(stagedHome, "probe-route", { enabled: true, PreToolUse: [] });
		},
	});
	try {
		await conn.start();
		assert.ok(seenHome, "extraStagedHooks ran at spawn");
		const written = JSON.parse(fs.readFileSync(path.join(seenHome!, "config", "hooks.json"), "utf8")) as Record<string, unknown>;
		assert.deepEqual(written["probe-route"], { enabled: true, PreToolUse: [] });
	} finally {
		conn.kill();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("approval server short-circuits covered tools under the routing policy without parking", async () => {
	let parked = 0;
	let policy: CodemodePolicyState | null = {
		read: true,
		write: true,
		edit: true,
		shell: "bash",
	};
	const handle = await startMcpServer(
		{
			listTools: () => [],
			onToolCall: async () => ({ content: [{ type: "text", text: "ok" }], isError: false }),
			onApproval: () => {
				parked += 1;
			},
		},
		{ approvalGateTools: () => "all", codemodeNativePolicy: () => policy },
	);
	try {
		const post = (body: unknown) =>
			fetch(`http://127.0.0.1:${handle.handle!.port}/approval`, {
				method: "POST",
				headers: { "content-type": "application/json", [TOKEN_HEADER]: handle.handle!.token },
				body: JSON.stringify(body),
			});
		const denied = await post({ toolCall: { name: "read_file", args: { Path: "/w/a.ts" } }, cwd: "/w" });
		const deniedBody = (await denied.json()) as { decision?: string; reason?: string; ticket?: string };
		assert.equal(deniedBody.decision, "deny");
		assert.match(deniedBody.reason ?? "", /Native read_file is off for this session/);
		assert.equal(deniedBody.ticket, undefined, "no park for a policy-denied call");
		assert.equal(parked, 0);
		// Uncovered tool still parks under gateTools all.
		const other = await post({ toolCall: { name: "update_steps", args: {} } });
		assert.ok(((await other.json()) as { ticket?: string }).ticket);
		assert.equal(parked, 1);
		// Artifact write inside artifactDirectoryPath is not policy-denied (parks).
		const artifact = await post({
			toolCall: { name: "write_file", args: { Path: "/home/u/brain/c1/output.txt", Content: "x" } },
			artifactDirectoryPath: "/home/u/brain/c1",
			cwd: "/w",
		});
		assert.ok(((await artifact.json()) as { ticket?: string }).ticket);
		assert.equal(parked, 2);
		// Policy off: read_file parks again under gateTools all.
		policy = null;
		const allowed = await post({ toolCall: { name: "read_file", args: { Path: "/w/a.ts" } }, cwd: "/w" });
		assert.ok(((await allowed.json()) as { ticket?: string }).ticket);
		assert.equal(parked, 3);
		// Extra rule (issue #88): schedule denied before any park; unmatched still parks.
		policy = activeCodemodePolicy(["codemode", "read", "write", "edit", "bash"], { rules: { schedule: true } });
		const scheduled = await post({ toolCall: { name: "schedule", args: { Prompt: "x" } }, cwd: "/w" });
		const scheduledBody = (await scheduled.json()) as { decision?: string; reason?: string; ticket?: string };
		assert.equal(scheduledBody.decision, "deny");
		assert.match(scheduledBody.reason ?? "", /Native schedule is off/);
		assert.equal(scheduledBody.ticket, undefined, "no park for a policy-denied extra rule");
		assert.equal(parked, 3);
		const otherAgain = await post({ toolCall: { name: "update_steps", args: {} } });
		assert.ok(((await otherAgain.json()) as { ticket?: string }).ticket);
		assert.equal(parked, 4);
	} finally {
		await handle.handle?.close();
	}
});

test("parseCodemodeNativeRules: keeps valid entries, drops invalid ones with warnings", () => {
	const warnings: string[] = [];
	const rules = parseCodemodeNativeRules(
		{
			search_web: "web_search",
			invoke_subagent: "subagent",
			schedule: true,
			"bad.name": "x",
			Bad: "x",
			read_file: "read",
			call_mcp_tool: true,
			view_file: true,
			manage_task: "manage",
			falseRule: false,
			nullRule: null,
			badPi: "not a tool",
			emptyPi: "",
		},
		(w) => warnings.push(w),
	);
	assert.deepEqual(rules, { search_web: "web_search", invoke_subagent: "subagent", schedule: true });
	assert.equal(warnings.length, 10);
	for (const needle of ["bad.name", "Bad", "read_file", "call_mcp_tool", "view_file", "manage_task", "falseRule", "nullRule", "badPi", "emptyPi"]) {
		assert.ok(warnings.some((w) => w.includes(needle)), `warned about ${needle}`);
	}
	assert.deepEqual(parseCodemodeNativeRules(undefined, () => assert.fail("no warning for undefined")), {});
	const shapeWarnings: string[] = [];
	assert.deepEqual(parseCodemodeNativeRules([], (w) => shapeWarnings.push(w)), {});
	assert.deepEqual(parseCodemodeNativeRules("x", (w) => shapeWarnings.push(w)), {});
	assert.equal(shapeWarnings.length, 2, "array and string shapes warn");
	for (const name of RESERVED_NATIVE_RULE_NAMES) assert.equal(Object.hasOwn(rules, name), false);
});

test("activeCodemodePolicy: extra rules resolve (pi-gated, unconditional, ask_question and elicitation)", () => {
	const rules = { search_web: "web_search", invoke_subagent: "subagent", schedule: true, ask_question: true } as const;
	assert.equal(activeCodemodePolicy(["read", "web_search"], { rules }), null, "no codemode -> inactive even with rules");
	const on = activeCodemodePolicy(["codemode", "read", "web_search", "subagent"], { rules, elicitation: false });
	assert.ok(on);
	assert.match(on?.extra?.search_web ?? "", /use tools\.web_search inside the script/);
	const hyphen = activeCodemodePolicy(["codemode", "my-tool"], { rules: { search_web: "my-tool" } });
	assert.match(hyphen?.extra?.search_web ?? "", /use tools\["my-tool"\] inside the script/);
	assert.match(on?.extra?.invoke_subagent ?? "", /use tools\.subagent/);
	assert.match(on?.extra?.schedule ?? "", /Native schedule is off for this session\. Continue without it\./);
	assert.match(on?.extra?.ask_question ?? "", /Native ask_question is off/);
	const off = activeCodemodePolicy(["codemode", "read"], { rules, elicitation: false });
	assert.equal(off?.extra?.search_web, undefined, "inactive pi tool -> no deny");
	assert.equal(off?.extra?.invoke_subagent, undefined);
	assert.match(off?.extra?.schedule ?? "", /Continue without it/, "unconditional stays active");
	assert.deepEqual(on?.rules?.find((r) => r.native === "search_web"), { native: "search_web", pi: "web_search", denied: true });
	assert.deepEqual(off?.rules?.find((r) => r.native === "search_web"), {
		native: "search_web",
		pi: "web_search",
		denied: false,
		skipped: "web_search is not active",
	});
	const elicit = activeCodemodePolicy(["codemode", "read"], { rules, elicitation: true });
	assert.equal(elicit?.extra?.ask_question, undefined, "ask_question skipped while ACP elicitation is on");
	assert.deepEqual(elicit?.rules?.find((r) => r.native === "ask_question"), {
		native: "ask_question",
		denied: false,
		skipped: "ACP elicitation is on",
	});
});

test("extra rules join the matcher and deny reason; artifact allow stays base-only", () => {
	const state = activeCodemodePolicy(["codemode", "read", "web_search"], {
		rules: { search_web: "web_search", schedule: true, invoke_subagent: "subagent" } as const,
		elicitation: false,
	})!;
	const re = new RegExp(routingMatcher(state));
	assert.ok(re.test("search_web"));
	assert.ok(re.test("schedule"));
	assert.ok(re.test("read_file"));
	assert.equal(re.test("invoke_subagent"), false, "inactive pi-gated rule not in matcher");
	assert.equal(re.test("call_mcp_tool"), false);
	assert.equal(re.test("mcp_pi-bridge_bash"), false);
	assert.match(routingDenyReason("search_web", { query: "x" }, { cwd: "/w" }, state) ?? "", /tools\.web_search/);
	assert.match(routingDenyReason("schedule", { DurationSeconds: 60 }, {}, state) ?? "", /Continue without it/);
	assert.equal(routingDenyReason("invoke_subagent", {}, {}, state), null);
	// Extra rules never get the artifact-path allow (even with Path args inside the brain dir).
	const payload = { cwd: "/w", artifactDirectoryPath: "/home/u/brain/c1" };
	assert.match(routingDenyReason("search_web", { Path: "/home/u/brain/c1/x" }, payload, state) ?? "", /tools\.web_search/);
});

test("generated hook script: extra rules deny with their reason, inactive rules pass, prototype names are own keys", () => {
	const state = activeCodemodePolicy(["codemode", "read", "web_search"], {
		rules: { search_web: "web_search", schedule: true, invoke_subagent: "subagent", constructor: true } as const,
		elicitation: false,
	})!;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-route-extra-"));
	const script = path.join(dir, "hook.mjs");
	fs.writeFileSync(script, routingHookScriptSource(state));
	const run = (name: string, args: Record<string, unknown> = {}) =>
		JSON.parse(
			spawnSync(process.execPath, [script], {
				input: JSON.stringify({ toolCall: { name, args }, cwd: "/w" }),
				encoding: "utf8",
			}).stdout,
		) as { decision?: string; reason?: string };
	try {
		const search = run("search_web", { query: "x" });
		assert.equal(search.decision, "deny");
		assert.match(search.reason ?? "", /tools\.web_search/);
		const scheduled = run("schedule", { DurationSeconds: 60 });
		assert.equal(scheduled.decision, "deny");
		assert.match(scheduled.reason ?? "", /Continue without it/);
		assert.deepEqual(run("invoke_subagent"), {}, "inactive pi-gated rule passes");
		assert.equal(run("constructor").decision, "deny", "own key, not the prototype");
		assert.deepEqual(run("write_file", { Path: "/w/a" }), {}, "inactive base capability still passes");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});


test("routing hook scripts are named per spawn and teardown removes all of this process's scripts", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-route-scripts-"));
	try {
		const a = routingHookScriptPath(dir, "aaaaaaaa");
		const b = routingHookScriptPath(dir, "bbbbbbbb");
		assert.notEqual(a, b, "two spawns never share a script path");
		const foreign = path.join(dir, "foreign.mjs");
		fs.writeFileSync(a, "a");
		fs.writeFileSync(b, "b");
		fs.writeFileSync(foreign, "x");
		removeRoutingHookScripts(dir);
		assert.equal(fs.existsSync(a), false);
		assert.equal(fs.existsSync(b), false);
		assert.equal(fs.existsSync(foreign), true, "foreign files left alone");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

