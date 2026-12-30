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
	codemodeAllowanceNote,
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


// --- issue #93: argument-aware exemptions -----------------------------------

const EXEMPT_RULES = {
	read_file: { allowExtensions: [".pdf", ".docx", ".xlsx", ".mp3", ".mp4"] },
	invoke_subagent: { piTool: "subagent", allowTypes: ["image-generator"] },
} as const;

function exemptState() {
	return activeCodemodePolicy(["codemode", "read", "subagent"], { rules: EXEMPT_RULES, elicitation: false })!;
}

test("parseCodemodeNativeRules: exemption objects parse, normalize and warn", () => {
	const warnings: string[] = [];
	const rules = parseCodemodeNativeRules(
		{
			read_file: { allowExtensions: [".PDF", " .docx ", ".pdf", "docx", 42] },
			invoke_subagent: { piTool: "subagent", allowTypes: ["image-generator", " image-generator ", ""] },
		},
		(w) => warnings.push(w),
	);
	assert.deepEqual(rules, {
		read_file: { allowExtensions: [".pdf", ".docx"] },
		invoke_subagent: { piTool: "subagent", allowTypes: ["image-generator"] },
	});
	assert.ok(warnings.some((w) => w.includes('allowExtensions: "docx"')), "bad extension warned");
	assert.ok(warnings.some((w) => w.includes("allowExtensions: entries must be strings")), "non-string extension warned");
	assert.ok(warnings.some((w) => w.includes("allowTypes: entries must be non-empty strings")), "empty type warned");
	// Unknown keys warn (a typo like allowType must not silently drop the exemption).
	const typo: string[] = [];
	assert.deepEqual(parseCodemodeNativeRules({ invoke_subagent: { piTool: "subagent", allowType: ["image-generator"] } }, (w) => typo.push(w)), {
		invoke_subagent: { piTool: "subagent" },
	});
	assert.ok(typo.some((w) => w.includes('invoke_subagent: unknown key "allowType"')));
});

test("parseCodemodeNativeRules: invalid exemption shapes never remove the deny", () => {
	const warnings: string[] = [];
	const rules = parseCodemodeNativeRules(
		{
			// piTool is fixed by the base map.
			read_file: { piTool: "read", allowExtensions: [".pdf"] },
			// exemptions only on read_file / invoke_subagent
			write_file: { allowExtensions: [".pdf"] },
			// malformed allowTypes on a valid extra rule: deny stays, allowance drops
			invoke_subagent: { piTool: "subagent", allowTypes: [] },
			// allowTypes on a non-invoke_subagent extra rule: unconditional deny stays
			search_web: { piTool: "web_search", allowTypes: ["image-generator"] },
			// invalid piTool: unconditional deny stays
			schedule: { piTool: 7, allowTypes: [] },
			// empty object: unconditional deny
			empty_rule: {},
			// allowExtensions on an extra rule is dropped, the rule stays
			run_something: { piTool: "bash", allowExtensions: [".pdf"] },
		},
		(w) => warnings.push(w),
	);
	assert.deepEqual(rules, {
		invoke_subagent: { piTool: "subagent" },
		search_web: { piTool: "web_search" },
		schedule: {},
		empty_rule: {},
		run_something: { piTool: "bash" },
	});
	for (const needle of [
		"read_file: piTool is not allowed on a base-policy tool",
		"write_file: exemptions are only supported",
		"invoke_subagent.allowTypes: no valid types",
		"search_web: allowTypes is only supported on invoke_subagent",
		"schedule.piTool: expected a Pi tool name",
		"run_something: allowExtensions is only supported on read_file",
	]) {
		assert.ok(warnings.some((w) => w.includes(needle)), `warned: ${needle}`);
	}
	// Reserved names stay rejected even as objects.
	const reserved: string[] = [];
	assert.deepEqual(parseCodemodeNativeRules({ call_mcp_tool: { allowExtensions: [".pdf"] } }, (w) => reserved.push(w)), {});
	assert.ok(reserved.some((w) => w.includes("call_mcp_tool cannot be denied")));
});

test("activeCodemodePolicy: exemptions resolve alongside their deny (read_file, invoke_subagent)", () => {
	const state = exemptState();
	assert.deepEqual(state.allow, {
		read_file: { extensions: [".pdf", ".docx", ".xlsx", ".mp3", ".mp4"] },
		invoke_subagent: { types: ["image-generator"] },
	});
	assert.deepEqual(state.rules?.find((r) => r.native === "read_file"), {
		native: "read_file",
		pi: "read",
		denied: true,
		allow: ".pdf, .docx, .xlsx, .mp3, .mp4",
	});
	assert.deepEqual(state.rules?.find((r) => r.native === "invoke_subagent"), {
		native: "invoke_subagent",
		pi: "subagent",
		denied: true,
		allow: "TypeName image-generator",
	});
	assert.match(state.extra?.invoke_subagent ?? "", /still allowed for TypeName: image-generator/);
	assert.match(
		routingDenyReason("read_file", { Path: "/w/a.ts" }, { cwd: "/w" }, state) ?? "",
		/still allowed for these file types: \.pdf/,
	);
	// Inactive pi gate: no deny, no exemption.
	const noSubagent = activeCodemodePolicy(["codemode", "read"], { rules: EXEMPT_RULES });
	assert.equal(noSubagent?.extra?.invoke_subagent, undefined);
	assert.equal(noSubagent?.allow?.invoke_subagent, undefined);
	assert.deepEqual(noSubagent?.rules?.find((r) => r.native === "invoke_subagent"), {
		native: "invoke_subagent",
		pi: "subagent",
		denied: false,
		skipped: "subagent is not active",
	});
	// Inactive read: read_file is not denied at all, no exemption needed.
	const noRead = activeCodemodePolicy(["codemode", "subagent"], { rules: EXEMPT_RULES });
	assert.equal(noRead?.allow?.read_file, undefined);
	assert.deepEqual(noRead?.rules?.find((r) => r.native === "read_file"), {
		native: "read_file",
		pi: "read",
		denied: false,
		skipped: "read is not active",
	});
	// Unconditional extra deny with allowTypes keeps the deny and the allowance.
	const unconditional = activeCodemodePolicy(["codemode", "read"], {
		rules: { invoke_subagent: { allowTypes: ["image-generator"] } },
	})!;
	assert.match(unconditional.extra?.invoke_subagent ?? "", /Continue without it\. Native invoke_subagent is still allowed for TypeName: image-generator/);
	assert.deepEqual(unconditional.allow?.invoke_subagent, { types: ["image-generator"] });
	assert.deepEqual(unconditional.rules?.find((r) => r.native === "invoke_subagent"), {
		native: "invoke_subagent",
		denied: true,
		allow: "TypeName image-generator",
	});
});

test("routingDenyReason: allowExtensions exempts read_file only for listed extensions", () => {
	const state = exemptState();
	const payload = { cwd: "/w", artifactDirectoryPath: "/w/brain/c1" };
	assert.equal(routingDenyReason("read_file", { Path: "/w/doc.pdf" }, payload, state), null);
	assert.equal(routingDenyReason("read_file", { Path: "/w/DOC.PDF" }, payload, state), null, "case-insensitive extension");
	assert.equal(routingDenyReason("read_file", { Path: "/w/sheet.xlsx" }, payload, state), null);
	assert.equal(routingDenyReason("read_file", { file_path: "/w/clip.mp4" }, payload, state), null, "file_path path key");
	assert.equal(routingDenyReason("read_file", { absolute_path: "/w/audio.mp3" }, payload, state), null, "absolute_path path key");
	assert.match(routingDenyReason("read_file", { Path: "/w/src/app.ts" }, payload, state) ?? "", /Native read_file is off/);
	assert.match(routingDenyReason("read_file", {}, payload, state) ?? "", /Native read_file is off/, "missing path stays denied");
	assert.match(routingDenyReason("read_file", { Path: "/w/noext" }, payload, state) ?? "", /Native read_file is off/);
	// Other base tools never get an allowance.
	const writable = activeCodemodePolicy(["codemode", "read", "write", "subagent"], { rules: EXEMPT_RULES })!;
	assert.match(routingDenyReason("write_file", { Path: "/w/doc.pdf" }, payload, writable) ?? "", /Native write_file is off/);
	// Artifact path still allowed for any extension (unchanged).
	assert.equal(routingDenyReason("read_file", { Path: "/w/brain/c1/plan.md" }, payload, state), null);
});

test("routingDenyReason: allowTypes exempts invoke_subagent only for listed TypeName values", () => {
	const state = exemptState();
	const payload = { cwd: "/w" };
	assert.equal(routingDenyReason("invoke_subagent", { TypeName: "image-generator", Role: "Image Generator", Prompt: "x" }, payload, state), null);
	assert.match(routingDenyReason("invoke_subagent", { TypeName: "research" }, payload, state) ?? "", /still allowed for TypeName: image-generator/);
	assert.match(routingDenyReason("invoke_subagent", { TypeName: "self" }, payload, state) ?? "", /Native invoke_subagent is off/);
	assert.match(routingDenyReason("invoke_subagent", {}, payload, state) ?? "", /Native invoke_subagent is off/);
	assert.match(routingDenyReason("invoke_subagent", { Role: "image-generator" }, payload, state) ?? "", /Native invoke_subagent is off/, "Role is not a TypeName");
	assert.match(routingDenyReason("invoke_subagent", { TypeName: "Image-Generator" }, payload, state) ?? "", /Native invoke_subagent is off/, "exact case match");
	// Subagents[] array: every item must match; empty / malformed denies.
	assert.equal(
		routingDenyReason("invoke_subagent", { Subagents: [{ Role: "Image Generator", TypeName: "image-generator" }] }, payload, state),
		null,
	);
	assert.match(
		routingDenyReason("invoke_subagent", { Subagents: [{ TypeName: "image-generator" }, { TypeName: "research" }] }, payload, state) ?? "",
		/Native invoke_subagent is off/,
		"mixed batch denies",
	);
	assert.match(routingDenyReason("invoke_subagent", { Subagents: [] }, payload, state) ?? "", /Native invoke_subagent is off/, "empty list denies");
	assert.match(
		routingDenyReason("invoke_subagent", { Subagents: [null] }, payload, state) ?? "",
		/Native invoke_subagent is off/,
		"malformed item denies",
	);
	assert.match(
		routingDenyReason("invoke_subagent", { Subagents: [{ TypeName: "research" }], TypeName: "image-generator" }, payload, state) ?? "",
		/Native invoke_subagent is off/,
		"Subagents[] wins over top-level TypeName",
	);
	// Malformed args never throw and never allow.
	assert.match(routingDenyReason("invoke_subagent", { Subagents: "x" }, payload, state) ?? "", /Native invoke_subagent is off/);
	assert.match(routingDenyReason("read_file", { Path: 42 } as never, payload, state) ?? "", /Native read_file is off/);
});

test("generated hook script: exemption parity with routingDenyReason", () => {
	const state = exemptState();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-route-exempt-hook-"));
	const script = path.join(dir, "hook.mjs");
	fs.writeFileSync(script, routingHookScriptSource(state));
	const run = (stdin: string) => spawnSync(process.execPath, [script], { input: stdin, encoding: "utf8" });
	const cases: Array<{ name: string; args: unknown; payload?: Record<string, unknown> }> = [
		{ name: "read_file", args: { Path: "/w/doc.pdf" } },
		{ name: "read_file", args: { Path: "/w/DOC.PDF" } },
		{ name: "read_file", args: { file_path: "/w/clip.mp4" } },
		{ name: "read_file", args: { absolute_path: "/w/audio.mp3" } },
		{ name: "read_file", args: { Path: "/w/src/app.ts" } },
		{ name: "read_file", args: {} },
		{ name: "read_file", args: { Path: "/w/brain/c1/plan.md" }, payload: { artifactDirectoryPath: "/w/brain/c1", cwd: "/w" } },
		{ name: "read_file", args: null },
		{ name: "invoke_subagent", args: { TypeName: "image-generator", Role: "Image Generator" } },
		{ name: "invoke_subagent", args: { TypeName: "research" } },
		{ name: "invoke_subagent", args: { Role: "image-generator" } },
		{ name: "invoke_subagent", args: { Subagents: [{ TypeName: "image-generator" }] } },
		{ name: "invoke_subagent", args: { Subagents: [{ TypeName: "image-generator" }, { TypeName: "research" }] } },
		{ name: "invoke_subagent", args: { Subagents: [] } },
		{ name: "invoke_subagent", args: { Subagents: [null] } },
		{ name: "write_file", args: { Path: "/w/doc.pdf" } },
		{ name: "search_web", args: {} },
	];
	try {
		for (const c of cases) {
			const stdin = JSON.stringify({ toolCall: { name: c.name, args: c.args }, ...(c.payload ?? { cwd: "/w" }) });
			const out = JSON.parse(run(stdin).stdout) as { decision?: string };
			const expected = routingDenyReason(
				c.name,
				(c.args ?? {}) as Record<string, unknown>,
				{ artifactDirectoryPath: c.payload?.artifactDirectoryPath, cwd: c.payload?.cwd ?? "/w" },
				state,
			);
			assert.equal(out.decision === "deny", expected !== null, `parity for ${JSON.stringify(c)}`);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("codemodeAllowanceNote: states active exemptions, respects scope and active tools", () => {
	const note = codemodeAllowanceNote(EXEMPT_RULES, () => true);
	assert.ok(note);
	assert.match(note!, /Native read_file is allowed only for these file types: \.pdf, \.docx/);
	assert.match(note!, /Native invoke_subagent is allowed only for TypeName: image-generator/);
	assert.equal(codemodeAllowanceNote(EXEMPT_RULES, (n) => n !== "codemode"), undefined, "no codemode -> no note");
	assert.equal(codemodeAllowanceNote(undefined, () => true), undefined);
	assert.equal(codemodeAllowanceNote({ schedule: true }, () => true), undefined, "plain denies produce no note");
	const readOnly = codemodeAllowanceNote(EXEMPT_RULES, (n) => n !== "subagent");
	assert.ok(readOnly && !readOnly.includes("invoke_subagent"), "inactive pi gate drops its note");
	// Unconditional invoke_subagent rule (no piTool): no redirect to a missing Pi tool.
	const unconditional = codemodeAllowanceNote({ invoke_subagent: { allowTypes: ["image-generator"] } }, () => true);
	assert.ok(unconditional);
	assert.match(unconditional!, /it is off for all other subagent types\./);
	assert.equal(unconditional!.includes("tools.subagent"), false);
});

test("approval server short-circuit: an exempted call is not policy-denied", async () => {
	let parked = 0;
	const policy = exemptState();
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
		const denied = await post({ toolCall: { name: "read_file", args: { Path: "/w/src/app.ts" } }, cwd: "/w" });
		assert.equal(((await denied.json()) as { decision?: string }).decision, "deny");
		assert.equal(parked, 0);
		// Exempted PDF falls through the policy to the gate (parks under all).
		const exempt = await post({ toolCall: { name: "read_file", args: { Path: "/w/doc.pdf" } }, cwd: "/w" });
		assert.ok(((await exempt.json()) as { ticket?: string }).ticket, "exempted call parks under gateTools all");
		assert.equal(parked, 1);
		const image = await post({ toolCall: { name: "invoke_subagent", args: { TypeName: "image-generator" } }, cwd: "/w" });
		assert.ok(((await image.json()) as { ticket?: string }).ticket);
		assert.equal(parked, 2);
		const research = await post({ toolCall: { name: "invoke_subagent", args: { TypeName: "research" } }, cwd: "/w" });
		assert.equal(((await research.json()) as { decision?: string }).decision, "deny");
		assert.equal(parked, 2);
	} finally {
		await handle.handle?.close();
	}
});
