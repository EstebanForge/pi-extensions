import { describe, expect, it } from "vitest";
import {
	READ_ONLY_ANNOTATIONS,
	bridgeCallToolDef,
	bridgeToolInfoDef,
	bridgeCatalogSplit,
	bridgedPiTools,
	codemodeCatalog,
	formatBridgeToolInfo,
	parseBridgeCallRequest,
	partitionBridgeTools,
	serializeToolSchema,
} from "../src/bridge-catalog.ts";

const all = [
	{ name: "web_search", sourceInfo: { source: "pi-web-search" } },
	{ name: "mcp:files", sourceInfo: { source: "pi-mcp-adapter" } },
	{ name: "read", sourceInfo: { source: "builtin" } },
	{ name: "antigravity", sourceInfo: { source: "pi-antigravity-bridge" } },
	{ name: "AskAntigravity", sourceInfo: { source: "pi-antigravity-bridge" } },
	{ name: "agy_web_search", sourceInfo: { source: "pi-antigravity-bridge" } },
	{ name: "agy_read_url", sourceInfo: { source: "pi-antigravity-bridge" } },
	{ name: "agy_bash", sourceInfo: { source: "pi-antigravity-bridge" } },
	{ name: "agy_write", sourceInfo: { source: "pi-antigravity-bridge" } },
	{ name: "agy_edit", sourceInfo: { source: "pi-antigravity-bridge" } },
	{ name: "bridge_tool_info", sourceInfo: { source: "pi-antigravity-bridge" } },
	{ name: "bridge_call_tool", sourceInfo: { source: "pi-antigravity-bridge" } },
	{ name: "bash", sourceInfo: { source: "builtin" } },
];

describe("live Pi bridge catalog", () => {
	it("uses the active set, not the registered set", () => {
		expect(bridgedPiTools(all, ["read", "web_search"], "all", new Set(), "stream-json").map((t) => t.name)).toEqual(["web_search"]);
		expect(bridgedPiTools(all, ["mcp:files"], "all", new Set(), "stream-json").map((t) => t.name)).toEqual(["mcp:files"]);
	});
	it("supports session-only hide, MCP-only mode, and bridge-off", () => {
		const active = all.map((tool) => tool.name);
		expect(bridgedPiTools(all, active, "all", new Set(["web_search"]), "stream-json").map((t) => t.name)).toEqual(["mcp:files"]);
		expect(bridgedPiTools(all, active, "mcp", new Set(), "stream-json").map((t) => t.name)).toEqual(["mcp:files"]);
		expect(bridgedPiTools(all, active, "none", new Set(), "stream-json").map((t) => t.name)).toEqual([]);
	});
	it("never exposes the bridge's own tools, including the web wrappers and proxy tools", () => {
		const active = all.map((tool) => tool.name);
		expect(bridgedPiTools(all, active, "all", new Set(), "stream-json").map((t) => t.name)).toEqual(["web_search", "mcp:files"]);
	});
	it("ACP 'all' declares pi's default builtins directly; stream-json keeps them native", () => {
		const active = all.map((tool) => tool.name);
		expect(bridgedPiTools(all, active, "all", new Set(), "acp").map((t) => t.name)).toEqual(["web_search", "mcp:files", "read", "bash"]);
		expect(bridgedPiTools(all, active, "all", new Set(), "stream-json").map((t) => t.name)).toEqual(["web_search", "mcp:files"]);
	});
	it("ACP 'all' admits the seven defaults directly plus codemode; codemode mode keeps its projection", () => {
		const active = all.map((tool) => tool.name);
		const withCm = [...all, { name: "codemode", sourceInfo: { source: "builtin" } }];
		const allActive = [...active, "codemode"];
		expect(bridgedPiTools(withCm, allActive, "all", new Set(), "acp").map((t) => t.name)).toEqual(["web_search", "mcp:files", "read", "bash", "codemode"]);
		expect(bridgedPiTools(withCm, allActive, "codemode", new Set(), "acp").map((t) => t.name)).toEqual(["web_search", "mcp:files", "codemode"]);
	});
	it("ACP non-'all' modes keep the current catalog shape", () => {
		const active = all.map((tool) => tool.name);
		expect(bridgedPiTools(all, active, "none", new Set(), "acp").map((t) => t.name)).toEqual([]);
		expect(bridgedPiTools(all, active, "mcp", new Set(), "acp").map((t) => t.name)).toEqual(["mcp:files"]);
		expect(bridgedPiTools(all, active, "codemode", new Set(), "acp").map((t) => t.name)).toEqual(["web_search", "mcp:files"]);
	});
});

describe("hybrid partition and proxy helpers", () => {
	it("keeps only Pi default tool names in direct and moves all extension tools to proxied", () => {
		const tools = [
			{ name: "read", description: "Read file" },
			{ name: "edit", description: "Edit file" },
			{ name: "write", description: "Write file" },
			{ name: "bash", description: "Run bash" },
			{ name: "grep", description: "Grep" },
			{ name: "find", description: "Find" },
			{ name: "ls", description: "List" },
			{ name: "git_commit", description: "Commit", parameters: { type: "object", properties: { subject: { type: "string" } }, required: ["subject"] } },
			{ name: "AskClaude", description: "Ask Claude" },
		];
		const { direct, proxied } = partitionBridgeTools(tools);
		expect(direct.map((t) => t.name)).toEqual(["read", "edit", "write", "bash", "grep", "find", "ls"]);
		expect(proxied.map((t) => t.name)).toEqual(["git_commit", "AskClaude"]);
	});

	it("promotes user extras to direct and never codemode, even when the file names them", () => {
		const tools = [
			{ name: "read", description: "Read file" },
			{ name: "bash", description: "Run bash" },
			{ name: "todo", description: "Track tasks", parameters: { type: "object", properties: { title: { type: "string" } } } },
			{ name: "codemode", description: "Run scripts" },
			{ name: "git_commit", description: "Commit" },
		];
		const { direct, proxied } = partitionBridgeTools(tools, new Set(["todo", "codemode", "absent_tool"]));
		expect(direct.map((t) => t.name)).toEqual(["read", "bash", "todo"]);
		expect(proxied.map((t) => t.name)).toEqual(["codemode", "git_commit"]);
		// Without extras the old split holds.
		const plain = partitionBridgeTools(tools);
		expect(plain.direct.map((t) => t.name)).toEqual(["read", "bash"]);
		expect(plain.proxied.map((t) => t.name)).toEqual(["todo", "codemode", "git_commit"]);
	});

	it("an extra appears in exactly one surface: direct in tools/list, absent from bridge_tool_info", () => {
		// The invariant behind the two partition call sites (listTools and the
		// bridge_tool_info handler must see the same split for the same file).
		const authorized = [
			{ name: "read", description: "Read file" },
			{ name: "todo", description: "Track tasks", parameters: { type: "object", properties: { title: { type: "string" } } } },
			{ name: "codemode", description: "Run scripts" },
		];
		const extras = new Set(["todo"]);
		const promoted = partitionBridgeTools(authorized, extras);
		expect(promoted.direct.map((t) => t.name)).toContain("todo");
		const info = formatBridgeToolInfo(promoted.proxied, ["*"]);
		expect(info.content[0].text).not.toContain("todo");
		// Without the file, todo is proxied and info lists it.
		const plain = partitionBridgeTools(authorized);
		expect(plain.direct.map((t) => t.name)).not.toContain("todo");
		expect(formatBridgeToolInfo(plain.proxied, ["*"]).content[0].text).toContain("todo");
	});

	it("formats requested tool schemas and reports missing or inactive names", () => {
		const tools = [
			{ name: "git_commit", description: "Commit staged changes", parameters: { type: "object", properties: { subject: { type: "string" } }, required: ["subject"] } },
		];
		const res = formatBridgeToolInfo(tools, ["git_commit", "AskClaude"]);
		expect(res.isError).toBe(false);
		expect(res.content[0].text).toContain("git_commit");
		expect(res.content[0].text).toContain("Commit staged changes");
		expect(res.content[0].text).toContain('"subject"');
		expect(res.content[0].text).toContain("Unknown or inactive tools: AskClaude");
	});

	it("validates bridge_call_tool requests against active authorized tools and JSON object args", () => {
		const authorized = [{ name: "git_commit" }, { name: "AskClaude" }];

		expect(parseBridgeCallRequest({ name: "git_commit", arguments_json: '{"subject":"fix: bug"}' }, authorized)).toEqual({
			ok: true,
			name: "git_commit",
			args: { subject: "fix: bug" },
		});
		expect(parseBridgeCallRequest({ name: "AskClaude" }, authorized)).toEqual({
			ok: true,
			name: "AskClaude",
			args: {},
		});

		const badJson = parseBridgeCallRequest({ name: "git_commit", arguments_json: "{bad" }, authorized);
		expect(badJson.ok).toBe(false);

		const arrayArgs = parseBridgeCallRequest({ name: "git_commit", arguments_json: "[1,2]" }, authorized);
		expect(arrayArgs.ok).toBe(false);

		const inactive = parseBridgeCallRequest({ name: "exec_command", arguments_json: "{}" }, authorized);
		expect(inactive.ok).toBe(false);

		const internal = parseBridgeCallRequest({ name: "bridge_call_tool", arguments_json: "{}" }, authorized);
		expect(internal.ok).toBe(false);

		expect(parseBridgeCallRequest({ name: "  AskClaude  ", arguments_json: "" }, authorized)).toEqual({
			ok: true,
			name: "AskClaude",
			args: {},
		});
		expect(parseBridgeCallRequest({ name: "AskClaude", arguments_json: null }, authorized)).toEqual({
			ok: true,
			name: "AskClaude",
			args: {},
		});
		expect(parseBridgeCallRequest({ name: "git_commit", arguments_json: { subject: "obj" } }, authorized)).toEqual({
			ok: true,
			name: "git_commit",
			args: { subject: "obj" },
		});
		expect(parseBridgeCallRequest({ name: "git_commit", arguments_json: 42 }, authorized).ok).toBe(false);
		expect(parseBridgeCallRequest({ name: "git_commit", arguments_json: "null" }, authorized).ok).toBe(false);
		expect(parseBridgeCallRequest({ name: "git_commit", arguments_json: "1" }, authorized).ok).toBe(false);
	});

	it("handles formatBridgeToolInfo edge cases, wildcard listing, and per-call cap", () => {
		const tools = Array.from({ length: 25 }, (_, i) => ({
			name: `ext_tool_${i}`,
			description: `Tool ${i}`,
		}));

		expect(formatBridgeToolInfo(tools, []).isError).toBe(true);
		expect(formatBridgeToolInfo(tools, "ext_tool_0").isError).toBe(true);
		expect(formatBridgeToolInfo(tools, ["missing_a", "missing_b"]).isError).toBe(true);

		const wildcard = formatBridgeToolInfo(tools, ["*"]);
		expect(wildcard.isError).toBe(false);
		expect(wildcard.content[0].text).toContain("Available extension tools (25):");
		expect(wildcard.content[0].text).toContain("ext_tool_24");

		const capped = formatBridgeToolInfo(tools, tools.map((t) => t.name));
		expect(capped.isError).toBe(false);
		expect(capped.content[0].text).toContain("ext_tool_19");
		expect(capped.content[0].text).not.toContain("### ext_tool_20");
		expect(capped.content[0].text).toContain("truncated to first 20");
	});

	it("caps bridgeToolInfoDef description for huge catalogs, strips newlines, and falls back on circular schemas", () => {
		const circular: Record<string, unknown> = { type: "object" };
		circular.self = circular;
		expect(serializeToolSchema(circular)).toEqual({ type: "object", properties: {}, additionalProperties: true });

		const huge = Array.from({ length: 250 }, (_, i) => ({ name: `very_long_extension_tool_name_${i}\n` }));
		const infoDef = bridgeToolInfoDef(huge);
		expect(infoDef.description.length).toBeLessThan(4500);
		expect(infoDef.description).not.toContain("\n");
		expect(infoDef.description).toContain('pass names: ["*"] to list all');
		expect(bridgeCallToolDef().name).toBe("bridge_call_tool");
	});

	it("integrates bridgedPiTools with partitionBridgeTools for builtin vs extension-overridden defaults", () => {
		const catalog = [
			{ name: "bash", sourceInfo: { source: "builtin" } },
			{ name: "read", sourceInfo: { source: "extension" } },
			{ name: "git_commit", sourceInfo: { source: "extension" } },
		];
		const authorized = bridgedPiTools(catalog, ["bash", "read", "git_commit"], "all", new Set(), "stream-json");
		const { direct, proxied } = partitionBridgeTools(authorized);
		expect(direct.map((t) => t.name)).toEqual(["read"]);
		expect(proxied.map((t) => t.name)).toEqual(["git_commit"]);
	});
});

describe("codemode catalog mode", () => {
	const allWithCm = [{ name: "codemode", sourceInfo: { source: "builtin" } }, ...all];
	const active = allWithCm.map((tool) => tool.name);

	it("bridges codemode plus extension tools, nothing builtin besides codemode", () => {
		expect(bridgedPiTools(allWithCm, active, "codemode", new Set(), "stream-json").map((t) => t.name)).toEqual([
			"codemode",
			"web_search",
			"mcp:files",
		]);
	});

	it("still respects the active set, hiding, and bridge-off", () => {
		expect(bridgedPiTools(allWithCm, ["codemode"], "codemode", new Set(), "stream-json").map((t) => t.name)).toEqual(["codemode"]);
		expect(bridgedPiTools(allWithCm, active, "codemode", new Set(["codemode"]), "stream-json").map((t) => t.name)).toEqual(["web_search", "mcp:files"]);
		expect(bridgedPiTools(allWithCm, active, "none", new Set(), "stream-json").map((t) => t.name)).toEqual([]);
	});

	it("keeps the all-mode builtin exclusion on stream-json, codemode excepted (issue #55)", () => {
		expect(bridgedPiTools(allWithCm, active, "all", new Set(), "stream-json").map((t) => t.name)).toEqual(["codemode", "web_search", "mcp:files"]);
	});
});

describe("codemodeCatalog projection", () => {
	it("projects codemode direct and everything else proxied", () => {
		const authorized = [
			{ name: "codemode", description: "Run scripts.", parameters: { type: "object", properties: { code: { type: "string" } } } },
			{ name: "subagent", description: "Delegate.", parameters: { type: "object" } },
			{ name: "read", description: "Read files.", parameters: { type: "object" } },
		];
		const { direct, proxied } = codemodeCatalog(authorized);
		expect(direct.map((t) => t.name)).toEqual(["codemode"]);
		expect(direct[0]?.description).toBe("Run scripts.");
		expect(direct[0]?.inputSchema).toEqual({ type: "object", properties: { code: { type: "string" } } });
		expect(proxied.map((t) => t.name)).toEqual(["subagent", "read"]);
	});

	it("falls back to an info/call-only catalog when codemode is not active", () => {
		const authorized = [{ name: "subagent", description: "Delegate." }];
		const { direct, proxied } = codemodeCatalog(authorized);
		expect(direct).toEqual([]);
		expect(proxied.map((t) => t.name)).toEqual(["subagent"]);
	});
});

describe("deterministic ordering and read-only annotations (issue #70)", () => {
	it("produces byte-identical directDefs and bridgeToolInfoDef output regardless of input order", () => {
		const toolsA = [
			{ name: "read", sourceInfo: { source: "builtin", path: "builtin:read" } },
			{ name: "z_ext", description: "Z tool", sourceInfo: { source: "ext" } },
			{ name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" } },
			{ name: "a_ext", description: "A tool", sourceInfo: { source: "ext" } },
			{ name: "grep", sourceInfo: { source: "builtin", path: "builtin:grep" } },
			{ name: "M_ext", description: "M tool", sourceInfo: { source: "ext" } },
		];
		const toolsB = [...toolsA].reverse();
		const toolsC = [toolsA[3], toolsA[5], toolsA[0], toolsA[4], toolsA[1], toolsA[2]];

		const splitA = bridgeCatalogSplit(toolsA, { mode: "all", lean: false });
		const splitB = bridgeCatalogSplit(toolsB, { mode: "all", lean: false });
		const splitC = bridgeCatalogSplit(toolsC, { mode: "all", lean: false });
		expect(JSON.stringify(splitA.directDefs)).toBe(JSON.stringify(splitB.directDefs));
		expect(JSON.stringify(splitA.directDefs)).toBe(JSON.stringify(splitC.directDefs));
		// Codepoint order puts uppercase before lowercase and keeps direct sorted.
		expect(splitA.directDefs.map((t) => t.name)).toEqual(["bash", "grep", "read"]);

		const infoA = bridgeToolInfoDef(splitA.proxiedForInfo);
		const infoB = bridgeToolInfoDef(splitB.proxiedForInfo);
		const infoC = bridgeToolInfoDef(splitC.proxiedForInfo);
		expect(JSON.stringify(infoA)).toBe(JSON.stringify(infoB));
		expect(JSON.stringify(infoA)).toBe(JSON.stringify(infoC));
		expect(infoA.description).toContain("M_ext, a_ext, z_ext");

		const starA = formatBridgeToolInfo(splitA.proxiedForInfo, ["*"]);
		const starB = formatBridgeToolInfo(splitB.proxiedForInfo, ["*"]);
		const starC = formatBridgeToolInfo(splitC.proxiedForInfo, ["*"]);
		expect(starA.content[0].text).toBe(starB.content[0].text);
		expect(starA.content[0].text).toBe(starC.content[0].text);
		expect(starA.content[0].text).toBe("Available extension tools (3): M_ext, a_ext, z_ext");
	});

	it("sorts bridgeToolInfoDef names before truncation so the visible subset is stable", () => {
		const many = Array.from({ length: 250 }, (_, i) => ({ name: `ext_tool_${String(249 - i).padStart(3, "0")}_padding_name` }));
		const reversed = [...many].reverse();
		const defA = bridgeToolInfoDef(many);
		const defB = bridgeToolInfoDef(reversed);
		expect(defA.description).toBe(defB.description);
		expect(defA.description).toContain("ext_tool_000_padding_name, ext_tool_001_padding_name");
	});

	it("marks only strict builtin read-only tools and bridge_tool_info with readOnlyHint", () => {
		const tools = [
			{ name: "read", sourceInfo: { source: "builtin", path: "builtin:read" } },
			{ name: "grep", sourceInfo: { source: "builtin", path: "builtin:grep" } },
			{ name: "find", sourceInfo: { source: "builtin", path: "builtin:find" } },
			{ name: "ls", sourceInfo: { source: "builtin", path: "builtin:ls" } },
			{ name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" } },
			{ name: "edit", sourceInfo: { source: "builtin", path: "builtin:edit" } },
			{ name: "write", sourceInfo: { source: "builtin", path: "builtin:write" } },
			{ name: "codemode", sourceInfo: { source: "builtin", path: "builtin:codemode" } },
		];
		const { directDefs } = bridgeCatalogSplit(tools, { mode: "all", lean: false });
		const byName = new Map(directDefs.map((t) => [t.name, t]));
		for (const ro of ["read", "grep", "find", "ls"]) {
			expect(byName.get(ro)?.annotations).toEqual(READ_ONLY_ANNOTATIONS);
		}
		for (const rw of ["bash", "edit", "write"]) {
			expect(byName.get(rw)?.annotations).toBeUndefined();
		}

		const cmSplit = bridgeCatalogSplit(tools, { mode: "codemode", lean: false });
		expect(cmSplit.directDefs.find((t) => t.name === "codemode")?.annotations).toBeUndefined();

		// Extension overriding a builtin name must never receive readOnlyHint.
		const spoofed = [{ name: "read", sourceInfo: { source: "extension", path: "ext:read" } }];
		expect(bridgeCatalogSplit(spoofed, { mode: "all", lean: false }).directDefs[0]?.annotations).toBeUndefined();

		// Missing builtin path must also stay unannotated (fail closed).
		const noPath = [{ name: "read", sourceInfo: { source: "builtin" } }];
		expect(bridgeCatalogSplit(noPath, { mode: "all", lean: false }).directDefs[0]?.annotations).toBeUndefined();

		expect(bridgeToolInfoDef([]).annotations).toEqual(READ_ONLY_ANNOTATIONS);
		expect(bridgeCallToolDef().annotations).toBeUndefined();
	});
});

describe("pi 1.x builtin MCP and tool_search admission (issue #34)", () => {
	const mcpTool = (name: string, path = "builtin:mcp") => ({ name, sourceInfo: { source: "builtin", path } });
	const tools = [
		mcpTool("mcp__srv__tool"),
		mcpTool("list_mcp_resources"),
		mcpTool("read_mcp_resource"),
		mcpTool("tool_search", "builtin:tool-search"),
		{ name: "web_search", sourceInfo: { source: "pi-web-search" } },
		{ name: "read", sourceInfo: { source: "builtin", path: "builtin:read" } },
		{ name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" } },
		{ name: "powershell", sourceInfo: { source: "builtin", path: "builtin:powershell" } },
		{ name: "codemode", sourceInfo: { source: "builtin", path: "builtin:codemode" } },
	];
	const active = tools.map((tool) => tool.name);
	const names = (result: Array<{ name: string }>) => result.map((t) => t.name);

	it("admits builtin MCP and discovery tools in all mode on both engines", () => {
		// stream-json keeps only the seven DEFAULT builtins native; builtin
		// MCP/discovery tools run pi-side and ride the proxied pair.
		expect(names(bridgedPiTools(tools, active, "all", new Set(), "stream-json"))).toEqual([
			"mcp__srv__tool", "list_mcp_resources", "read_mcp_resource", "tool_search", "web_search", "codemode",
		]);
		expect(names(bridgedPiTools(tools, active, "all", new Set(), "acp"))).toEqual([
			"mcp__srv__tool", "list_mcp_resources", "read_mcp_resource", "tool_search", "web_search", "read", "bash", "powershell", "codemode",
		]);
	});

	it("bridges powershell directly on ACP all mode, keeps core builtins out of stream-json (issue #83)", () => {
		// powershell is a core file/shell builtin (Windows-only, opt-in via
		// defaultTools/--tools): it rides the direct catalog on ACP like bash,
		// while stream-json keeps every core builtin out.
		expect(names(bridgedPiTools(tools, active, "all", new Set(), "acp"))).toContain("powershell");
		expect(names(bridgedPiTools(tools, active, "all", new Set(), "stream-json"))).not.toContain("powershell");
		expect(names(bridgedPiTools(tools, active, "all", new Set(), "stream-json"))).not.toContain("bash");
		// Inactive powershell never bridges (non-Windows / default toolset).
		expect(names(bridgedPiTools(tools, ["read", "bash"], "all", new Set(), "acp"))).not.toContain("powershell");
		for (const engine of ["stream-json", "acp"] as const) {
			expect(names(bridgedPiTools(tools, active, "all", new Set(), engine))).toContain("codemode");
		}
	});

	it("all mode routes codemode through the proxied pair on both engines (issue #55)", () => {
		for (const engine of ["stream-json", "acp"] as const) {
			const { direct, proxied } = partitionBridgeTools(bridgedPiTools(tools, active, "all", new Set(), engine));
			expect(direct.map((t) => t.name)).toEqual(engine === "acp" ? ["read", "bash", "powershell"] : []);
			expect(proxied.map((t) => t.name)).toContain("codemode");
		}
	});

	it("all mode drops codemode when inactive or session-hidden (issue #55)", () => {
		const withoutCm = active.filter((n) => n !== "codemode");
		expect(names(bridgedPiTools(tools, withoutCm, "all", new Set(), "acp"))).not.toContain("codemode");
		expect(names(bridgedPiTools(tools, active, "all", new Set(["codemode"]), "stream-json"))).not.toContain("codemode");
	});

	it("admits builtin MCP and discovery tools in mcp mode alongside the adapter", () => {
		const withAdapter = [
			...tools,
			{ name: "mcp:files", sourceInfo: { source: "pi-mcp-adapter" } },
		];
		const allActive = [...active, "mcp:files"];
		expect(names(bridgedPiTools(withAdapter, allActive, "mcp", new Set(), "stream-json"))).toEqual([
			"mcp__srv__tool", "list_mcp_resources", "read_mcp_resource", "tool_search", "mcp:files",
		]);
	});

	it("matches the allowlist exactly: near-miss paths and foreign sources stay out", () => {
		const tricky = [
			mcpTool("mcp__a", "builtin:mcp2"),
			mcpTool("mcp__b", "builtin:mcp-evil"),
			{ name: "mcp__c", sourceInfo: { source: "local", path: "builtin:mcp" } },
			{ name: "mcp__d", sourceInfo: { source: "builtin", path: "builtin:mcp" } },
		];
		const activeTricky = tricky.map((tool) => tool.name);
		expect(names(bridgedPiTools(tricky, activeTricky, "mcp", new Set(), "stream-json"))).toEqual(["mcp__d"]);
	});

	it("the deny gates still bind over the allowlist", () => {
		// Inactive.
		expect(names(bridgedPiTools(tools, ["read"], "all", new Set(), "acp"))).toEqual(["read"]);
		// Hidden.
		expect(names(bridgedPiTools(tools, active, "all", new Set(["tool_search"]), "stream-json"))).not.toContain("tool_search");
		// Bridge-off.
		expect(bridgedPiTools(tools, active, "none", new Set(), "acp")).toEqual([]);
		// A builtin:mcp source cannot smuggle in a bridge-internal name.
		const smuggled = [...tools, mcpTool("bridge_call_tool")];
		expect(names(bridgedPiTools(smuggled, [...active, "bridge_call_tool"], "all", new Set(), "stream-json"))).not.toContain("bridge_call_tool");
	});

	it("follows the live active set", () => {
		const before = active.filter((n) => n !== "mcp__srv__tool");
		expect(bridgedPiTools(tools, before, "all", new Set(), "stream-json").map((t) => t.name)).not.toContain("mcp__srv__tool");
		const after = bridgedPiTools(tools, active, "all", new Set(), "stream-json");
		expect(after.map((t) => t.name)).toContain("mcp__srv__tool");
		// Dispatch authorization reads the same live catalog.
		const parsed = parseBridgeCallRequest({ name: "mcp__srv__tool" }, after);
		expect(parsed).toEqual({ ok: true, name: "mcp__srv__tool", args: {} });
		expect(parseBridgeCallRequest({ name: "mcp__other" }, after).ok).toBe(false);
	});

	it("routes builtin MCP tools to the proxied pair, never direct", () => {
		const { direct, proxied } = partitionBridgeTools(bridgedPiTools(tools, active, "all", new Set(), "acp"));
		expect(direct.map((t) => t.name)).toEqual(["read", "bash", "powershell"]);
		expect(proxied.map((t) => t.name)).toEqual(["mcp__srv__tool", "list_mcp_resources", "read_mcp_resource", "tool_search", "web_search", "codemode"]);
	});

	it("admits builtin MCP tools in codemode mode too (the info/call pair carries them)", () => {
		const bridged = bridgedPiTools(tools, active, "codemode", new Set(), "stream-json");
		expect(names(bridged)).toEqual([
			"mcp__srv__tool", "list_mcp_resources", "read_mcp_resource", "tool_search", "web_search", "codemode",
		]);
		// The projection listTools serves: codemode direct, everything else proxied.
		const { direct, proxied } = codemodeCatalog(bridged);
		expect(direct.map((t) => t.name)).toEqual(["codemode"]);
		expect(proxied.map((t) => t.name)).toEqual(["mcp__srv__tool", "list_mcp_resources", "read_mcp_resource", "tool_search", "web_search"]);
	});

	describe("bridgeCatalogSplit: the split both surfaces must agree on", () => {
		const authorized = [
			{ name: "read", description: "Read file" },
			{ name: "todo", description: "Track tasks", parameters: { type: "object", properties: { title: { type: "string" } } } },
			{ name: "codemode", description: "Run scripts" },
		];
		const extras = new Set(["todo"]);

		it("all mode: extras land direct and out of the pair listing", () => {
			const { directDefs, proxiedForInfo } = bridgeCatalogSplit(authorized, { mode: "all", lean: false, extras });
			expect(directDefs.map((t) => t.name)).toEqual(["read", "todo"]);
			expect(proxiedForInfo.map((t) => t.name)).toEqual(["codemode"]);
		});

		it("codemode mode: extras promote to directDefs and leave the pair listing", () => {
			const { directDefs, proxiedForInfo } = bridgeCatalogSplit(authorized, { mode: "codemode", lean: false, extras });
			expect(directDefs.map((t) => t.name)).toEqual(["codemode", "todo"]);
			expect(proxiedForInfo.map((t) => t.name)).toEqual(["read"]);
		});

		it("codemode mode: promotes model-only tools and omits codemode/deferred tools from proxied", () => {
			const exposureTools = [
				{ name: "read", description: "Read file", exposure: "direct" },
				{ name: "legacy", description: "No exposure field" },
				{ name: "secret", description: "Hidden exposure", exposure: "hidden" },
				{ name: "codemode", description: "Run scripts", exposure: "model-only" },
				{ name: "tool_search", description: "Search tools", exposure: "model-only" },
				{ name: "subagent", description: "Run subagent", exposure: "model-only" },
				{ name: "mcp__srv__tool", description: "MCP tool", exposure: "codemode" },
				{ name: "mcp__lazy__tool", description: "Deferred MCP tool", exposure: "deferred" },
			];
			const { directDefs, proxiedForInfo } = bridgeCatalogSplit(exposureTools, { mode: "codemode", lean: false });
			expect(directDefs.map((t) => t.name)).toEqual(["codemode", "subagent", "tool_search"]);
			for (const def of directDefs) {
				expect(def._meta).toEqual({ "antigravity/alwaysLoad": true });
			}
			expect(proxiedForInfo.map((t) => t.name)).toEqual(["read", "legacy", "secret"]);
		});

		it("codemode mode: extras can promote codemode or deferred tools to directDefs", () => {
			const exposureTools = [
				{ name: "codemode", description: "Run scripts", exposure: "model-only" },
				{ name: "mcp__srv__tool", description: "MCP tool", exposure: "codemode" },
				{ name: "mcp__lazy__tool", description: "Deferred MCP tool", exposure: "deferred" },
			];
			const { directDefs, proxiedForInfo } = bridgeCatalogSplit(exposureTools, {
				mode: "codemode",
				lean: false,
				extras: new Set(["mcp__lazy__tool"]),
			});
			expect(directDefs.map((t) => t.name)).toEqual(["codemode", "mcp__lazy__tool"]);
			expect(proxiedForInfo).toEqual([]);
		});

		it("codemode + lean: skips extras while keeping model-only tools in directDefs and full proxied list", () => {
			const exposureTools = [
				{ name: "read", description: "Read file", exposure: "direct" },
				{ name: "todo", description: "Track tasks", exposure: "direct" },
				{ name: "codemode", description: "Run scripts", exposure: "model-only" },
				{ name: "tool_search", description: "Search tools", exposure: "model-only" },
			];
			const { directDefs, proxiedForInfo } = bridgeCatalogSplit(exposureTools, {
				mode: "codemode",
				lean: true,
				extras: new Set(["todo"]),
			});
			expect(directDefs.map((t) => t.name)).toEqual(["codemode", "tool_search"]);
			expect(proxiedForInfo.map((t) => t.name)).toEqual(["read", "todo", "codemode", "tool_search"]);
		});

		it("all and mcp modes: ignore exposure when partitioning", () => {
			const exposureTools = [
				{ name: "read", description: "Read file", exposure: "direct" },
				{ name: "tool_search", description: "Search tools", exposure: "model-only" },
				{ name: "mcp__lazy__tool", description: "Deferred MCP tool", exposure: "deferred" },
			];
			const allSplit = bridgeCatalogSplit(exposureTools, { mode: "all", lean: false });
			expect(allSplit.directDefs.map((t) => t.name)).toEqual(["read"]);
			expect(allSplit.proxiedForInfo.map((t) => t.name)).toEqual(["tool_search", "mcp__lazy__tool"]);

			const mcpTools = [
				{ name: "todo", description: "Track tasks", exposure: "direct" },
				{ name: "tool_search", description: "Search tools", exposure: "model-only" },
				{ name: "mcp__lazy__tool", description: "Deferred MCP tool", exposure: "deferred" },
			];
			const mcpSplit = bridgeCatalogSplit(mcpTools, { mode: "mcp", lean: false });
			expect(mcpSplit.directDefs).toEqual([]);
			expect(mcpSplit.proxiedForInfo.map((t) => t.name)).toEqual(["todo", "tool_search", "mcp__lazy__tool"]);
		});

		it("lean: defaults stay direct but the pair listing serves the full authorized set", () => {
			const { directDefs, proxiedForInfo } = bridgeCatalogSplit(authorized, { mode: "all", lean: true, extras });
			expect(directDefs.map((t) => t.name)).toEqual(["read"]);
			expect(proxiedForInfo.map((t) => t.name)).toEqual(["read", "todo", "codemode"]);
		});

		it("codemode + lean: codemode direct, pair listing full", () => {
			const { directDefs, proxiedForInfo } = bridgeCatalogSplit(authorized, { mode: "codemode", lean: true, extras });
			expect(directDefs.map((t) => t.name)).toEqual(["codemode"]);
			expect(proxiedForInfo.map((t) => t.name)).toEqual(["read", "todo", "codemode"]);
		});

		it("mcp mode: extras apply to whatever the mode authorized", () => {
			const mcpAuthorized = [{ name: "todo", description: "Track tasks" }];
			const { directDefs, proxiedForInfo } = bridgeCatalogSplit(mcpAuthorized, { mode: "mcp", lean: false, extras });
			expect(directDefs.map((t) => t.name)).toEqual(["todo"]);
			expect(proxiedForInfo).toEqual([]);
		});

		it("directDefs carry _meta['antigravity/alwaysLoad']: true in both all and codemode modes", () => {
			const allSplit = bridgeCatalogSplit(authorized, { mode: "all", lean: false, extras });
			expect(allSplit.directDefs.length).toBeGreaterThan(0);
			for (const def of allSplit.directDefs) {
				expect(def._meta).toEqual({ "antigravity/alwaysLoad": true });
			}
			const cmSplit = bridgeCatalogSplit(authorized, { mode: "codemode", lean: false, extras });
			expect(cmSplit.directDefs.length).toBeGreaterThan(0);
			for (const def of cmSplit.directDefs) {
				expect(def._meta).toEqual({ "antigravity/alwaysLoad": true });
			}
			expect((bridgeToolInfoDef(allSplit.proxiedForInfo) as { _meta?: unknown })._meta).toBeUndefined();
			expect((bridgeCallToolDef() as { _meta?: unknown })._meta).toBeUndefined();
		});
	});

	it("pi builds without sourceInfo keep the old behavior", () => {
		const legacy = [{ name: "git_commit" }, { name: "read", sourceInfo: { source: "builtin" } }];
		const legacyActive = legacy.map((tool) => tool.name);
		expect(names(bridgedPiTools(legacy, legacyActive, "all", new Set(), "stream-json"))).toEqual(["git_commit"]);
		expect(names(bridgedPiTools(legacy, legacyActive, "mcp", new Set(), "stream-json"))).toEqual([]);
	});
});

it("parseBridgeCallRequest normalizes target tool aliases and reports missing keys", () => {
	const authorized = [
		{
			name: "edit",
			parameters: {
				type: "object",
				properties: { file_path: { type: "string" }, old: { type: "string" } },
				required: ["file_path"],
			},
		},
	];
	expect(parseBridgeCallRequest({ name: "edit", arguments_json: '{"path":"/a","old":"x"}' }, authorized)).toEqual({
		ok: true,
		name: "edit",
		args: { file_path: "/a", old: "x" },
	});
	const missing = parseBridgeCallRequest({ name: "edit", arguments_json: "{}" }, authorized);
	expect(missing.ok).toBe(false);
	if (!missing.ok) {
		expect(missing.error).toContain("missing required argument file_path");
		expect(missing.error).toContain("edit(file_path: string, old?: string)");
	}
	expect(parseBridgeCallRequest({ name: "edit", arguments_json: { path: "/a", old: "x" } }, authorized)).toEqual({
		ok: true,
		name: "edit",
		args: { file_path: "/a", old: "x" },
	});
});
