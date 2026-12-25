import { DEDICATED_GATE_TOOL_NAMES } from "./approval-gate.ts";
import { PI_DEFAULT_TOOL_NAMES } from "./builtin-tools.ts";
import type { BridgeTools, Engine } from "./config.ts";
import { POLL_TOOL_NAME } from "./provider.ts";
import { ACTIVATE_SKILL_TOOL_NAME } from "./skills.ts";
import {
	inspectToolArguments,
	missingArgumentsError,
	normalizeToolArguments,
} from "./tool-args.ts";

export interface BridgeToolInfo {
	name: string;
	description?: string;
	parameters?: object;
	exposure?: string;
	// Pi 1.x carries the full source identity: core builtins and builtin
	// extensions share source "builtin"; only path distinguishes them.
	sourceInfo?: { source?: string; path?: string };
}

export const TOOL_INFO_TOOL_NAME = "bridge_tool_info";
export const CALL_TOOL_NAME = "bridge_call_tool";
const MAX_DESC_NAMES_CHARS = 4000;
const MAX_INFO_TOOLS_PER_CALL = 20;

/** Pi's core file and shell builtins; only these stay always-loaded when
 *  active. */
const PI_DEFAULT_TOOLS = new Set<string>(PI_DEFAULT_TOOL_NAMES);
/** Strictly read-only core builtins eligible for MCP readOnlyHint. */
const PI_READ_ONLY_BUILTINS = new Set(["read", "grep", "find", "ls"]);
/** MCP tool annotations for provably read-only tools; probe-verified 2026-12-20
 *  that agy 1.6.1 skips session/request_permission for these in auto mode. */
export interface McpToolAnnotations {
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
}
export const READ_ONLY_ANNOTATIONS: Readonly<McpToolAnnotations> = Object.freeze({
	readOnlyHint: true,
	destructiveHint: false,
});
/** Pi 1.x builtin extensions whose tools run pi-side (the engine has no native
 *  twin), so they bridge on both engines through the proxied info/call pair. */
const PI_BUILTIN_MCP_PATHS = new Set(["builtin:mcp", "builtin:tool-search"]);

function compareCodepoint(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function isReadOnlyBuiltin(tool: BridgeToolInfo): boolean {
	return (
		tool.sourceInfo?.source === "builtin" &&
		tool.sourceInfo.path === `builtin:${tool.name}` &&
		PI_READ_ONLY_BUILTINS.has(tool.name)
	);
}

function isBuiltinMcp(tool: BridgeToolInfo): boolean {
	const info = tool.sourceInfo;
	return info?.source === "builtin" && PI_BUILTIN_MCP_PATHS.has(info.path ?? "");
}

/** Core builtins (builtin:read, builtin:powershell, builtin:codemode, ...):
 *  the native-execution concern of the engine carve-outs applies to these
 *  only; builtin MCP/discovery tools are not core builtins for filtering. */
function isCoreBuiltin(tool: BridgeToolInfo): boolean {
	return tool.sourceInfo?.source === "builtin" && !isBuiltinMcp(tool);
}

const BRIDGE_INTERNAL_TOOLS = new Set([
	"AskAntigravity",
	"antigravity",
	"agy_web_search",
	"agy_read_url",
	...DEDICATED_GATE_TOOL_NAMES,
	POLL_TOOL_NAME,
	ACTIVATE_SKILL_TOOL_NAME,
	TOOL_INFO_TOOL_NAME,
	CALL_TOOL_NAME,
]);

const DEFAULT_INPUT_SCHEMA: object = { type: "object", properties: {}, additionalProperties: true };

/** Serialize a tool's TypeBox/JSON schema safely for MCP exposure. */
export function serializeToolSchema(parameters?: object): object {
	if (!parameters) return DEFAULT_INPUT_SCHEMA;
	try {
		return JSON.parse(JSON.stringify(parameters)) as object;
	} catch {
		return DEFAULT_INPUT_SCHEMA;
	}
}

/** The bridge has one live HTTP endpoint. Catalog and dispatch must both use
 * the CURRENT Pi active set: /mcp and pi.setActiveTools() can change it mid-session.
 * A stale tools/call must not bypass a disabled Pi tool. */
export function bridgedPiTools(
	all: BridgeToolInfo[], active: readonly string[], mode: BridgeTools, hidden: ReadonlySet<string>,
	engine: Engine,
): BridgeToolInfo[] {
	if (mode === "none") return [];
	const enabled = new Set(active);
	return all.filter((tool) =>
		enabled.has(tool.name) && !hidden.has(tool.name) &&
		// Never bridge the bridge's own tools. agy has native web tools, so
		// our quota-burning one-shot wrappers must not tempt it through MCP.
		!BRIDGE_INTERNAL_TOOLS.has(tool.name) &&
		(mode === "codemode"
			// Codemode mode: pi's builtin codemode tool is the one builtin that
			// bridges (scripts reach the rest pi-side); the info/call pair covers
			// tools the engine should not call directly. Builtin MCP/discovery
			// tools run pi-side, so they ride the pair here too (#34).
			? tool.name === "codemode" || !isCoreBuiltin(tool)
			: mode === "mcp"
				? /pi-mcp-adapter/.test(tool.sourceInfo?.source ?? "") || isBuiltinMcp(tool)
				// ACP must declare pi's default builtins directly: undeclared tools
				// fall through to agy's native twins (run_command, view_file),
				// unreachable pi-side and past the poll machinery. Limited to the
				// core file and shell builtins (powershell included, issue #83). codemode is the one core builtin that also
				// bridges in `all` (issue #55): pi's own default coexistence
				// surface, proxied by partitionBridgeTools on both engines so the
				// script source stays one bridge_call_tool argument. stream-json
				// keeps the DEFAULTS out: its native commands run agy-side (pi
				// only re-executes read-only calls for card rendering). Builtin
				// MCP/discovery tools run pi-side on both engines, so they bridge
				// like any extension tool.
				: !isCoreBuiltin(tool) || (engine === "acp" && PI_DEFAULT_TOOLS.has(tool.name)) || tool.name === "codemode"),
	);
}

/** Split authorized bridge tools into always-loaded Pi defaults and proxied extension tools.
 *  extraDirect promotes user-named extension tools into the direct catalog
 *  (direct-tools.txt). codemode is exempt: CODEMODE_MIXED_NOTE and the lean
 *  codemodeDirect flag teach the pair shape for it (#57), so a file naming it
 *  must not contradict the catalog notes. */
export function partitionBridgeTools<T extends BridgeToolInfo>(tools: readonly T[], extraDirect?: ReadonlySet<string>): { direct: T[]; proxied: T[] } {
	const direct: T[] = [];
	const proxied: T[] = [];
	for (const tool of tools) {
		if (tool.name === "codemode") proxied.push(tool);
		else if (PI_DEFAULT_TOOLS.has(tool.name) || extraDirect?.has(tool.name)) direct.push(tool);
		else proxied.push(tool);
	}
	return { direct, proxied };
}

export interface McpToolDef {
	name: string;
	description: string;
	inputSchema: object;
	annotations?: McpToolAnnotations;
	_meta?: Record<string, unknown>;
}

export interface DirectBridgeToolDef extends McpToolDef {
	/** Opt direct tools back into eager loading on agy 1.5.26+, which defaults
	 *  client-configured ACP MCP tools to lazy behind call_mcp_tool (issue #62). */
	_meta: { "antigravity/alwaysLoad": true };
}

function toDirectToolDef(tool: BridgeToolInfo): DirectBridgeToolDef {
	const def: DirectBridgeToolDef = {
		name: tool.name,
		description: tool.description ?? tool.name,
		inputSchema: serializeToolSchema(tool.parameters),
		_meta: { "antigravity/alwaysLoad": true },
	};
	if (isReadOnlyBuiltin(tool)) def.annotations = READ_ONLY_ANNOTATIONS;
	return def;
}

/** Codemode-only catalog projection: pi's codemode tool, active model-only
 *  tools (tool_search, subagent, etc., which cannot run inside codemode), and
 *  any user-promoted direct-tools.txt entries stay direct; codemode/deferred
 *  exposure tools stay out of the info/call pair because codemode scripts
 *  reach them directly. */
export function codemodeCatalog<T extends BridgeToolInfo>(
	authorized: readonly T[],
	extraDirect?: ReadonlySet<string>,
): { direct: DirectBridgeToolDef[]; proxied: T[] } {
	const direct: DirectBridgeToolDef[] = [];
	const proxied: T[] = [];
	for (const tool of authorized) {
		if (tool.name === "codemode" || tool.exposure === "model-only" || extraDirect?.has(tool.name)) {
			direct.push(toDirectToolDef(tool));
		} else if (tool.exposure !== "codemode" && tool.exposure !== "deferred") {
			proxied.push(tool);
		}
	}
	return { direct, proxied };
}

/** The catalog split BOTH surfaces must agree on (tools/list and the
 *  bridge_tool_info handler): one function so the pair listing can never
 *  contradict the advertised catalog. Extras are skipped under lean (defaults
 *  stay direct in tools/list, but info serves the full authorized discovery set). */
export function bridgeCatalogSplit<T extends BridgeToolInfo>(
	authorized: readonly T[],
	opts: { mode: BridgeTools; lean: boolean; extras?: ReadonlySet<string> },
): { directDefs: DirectBridgeToolDef[]; proxiedForInfo: T[] } {
	if (opts.mode === "codemode") {
		const cm = codemodeCatalog(authorized, opts.lean ? undefined : opts.extras);
		cm.direct.sort((a, b) => compareCodepoint(a.name, b.name));
		return { directDefs: cm.direct, proxiedForInfo: opts.lean ? [...authorized] : cm.proxied };
	}
	const { direct, proxied } = partitionBridgeTools(authorized, opts.lean ? undefined : opts.extras);
	return {
		directDefs: direct.map(toDirectToolDef).sort((a, b) => compareCodepoint(a.name, b.name)),
		proxiedForInfo: opts.lean ? [...authorized] : proxied,
	};
}

/** Build the bridge_tool_info MCP tool definition listing proxied extension tool names. */
export function bridgeToolInfoDef(proxied: readonly BridgeToolInfo[]): McpToolDef {
	const cleaned = proxied
		.map((t) => t.name.replace(/[\r\n]+/g, " ").trim())
		.filter(Boolean)
		.sort(compareCodepoint);
	let namesText = "";
	let shown = 0;
	for (const n of cleaned) {
		const next = shown === 0 ? n : `${namesText}, ${n}`;
		if (next.length > MAX_DESC_NAMES_CHARS && shown > 0) break;
		namesText = next;
		shown++;
	}
	const remainder = cleaned.length - shown;
	const suffix = remainder > 0 ? `, ... (+${remainder} more; pass names: ["*"] to list all)` : "";
	return {
		name: TOOL_INFO_TOOL_NAME,
		description: `Inspect description and parameter schema for extension Pi tools before calling them via ${CALL_TOOL_NAME}. Pass ["*"] to list all names. Available extension tools (${cleaned.length}): ${namesText}${suffix}`,
		inputSchema: {
			type: "object",
			properties: {
				names: {
					type: "array",
					items: { type: "string" },
					description: 'Exact Pi tool names to inspect (or ["*"] to list all available extension tools).',
				},
			},
			required: ["names"],
		},
		annotations: READ_ONLY_ANNOTATIONS,
	};
}

/** Build the bridge_call_tool MCP tool definition for invoking proxied extension tools. */
export function bridgeCallToolDef(): McpToolDef {
	return {
		name: CALL_TOOL_NAME,
		description: `Invoke an extension Pi tool listed in ${TOOL_INFO_TOOL_NAME}. Inspect its schema with ${TOOL_INFO_TOOL_NAME} first, then pass its exact name and a stringified JSON object in arguments_json.`,
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string", description: "Exact Pi tool name to invoke." },
				arguments_json: {
					type: "string",
					description: "Stringified JSON object of tool arguments (omit or '{}' if none).",
				},
			},
			required: ["name"],
		},
	};
}

/** Format full descriptions and schemas for requested Pi tools. */
export function formatBridgeToolInfo(
	authorized: readonly BridgeToolInfo[],
	rawNames: unknown,
): { content: Array<{ type: "text"; text: string }>; isError: boolean } {
	const names = Array.isArray(rawNames)
		? rawNames.filter((n): n is string => typeof n === "string" && n.trim().length > 0).map((n) => n.trim())
		: [];
	if (names.length === 0) {
		return { content: [{ type: "text", text: "Error: names must be a non-empty array of tool names" }], isError: true };
	}
	if (names.includes("*")) {
		const list = authorized.map((t) => t.name).sort(compareCodepoint).join(", ") || "(none)";
		return {
			content: [{ type: "text", text: `Available extension tools (${authorized.length}): ${list}` }],
			isError: false,
		};
	}
	const capped = names.slice(0, MAX_INFO_TOOLS_PER_CALL);
	const byName = new Map(authorized.map((t) => [t.name, t]));
	const sections: string[] = [];
	const missing: string[] = [];
	for (const name of capped) {
		const tool = byName.get(name);
		if (!tool) {
			missing.push(name);
			continue;
		}
		sections.push(
			`### ${tool.name}\n${tool.description ?? tool.name}\n\nParameters schema:\n${JSON.stringify(serializeToolSchema(tool.parameters), null, 2)}`,
		);
	}
	if (missing.length > 0) sections.push(`Unknown or inactive tools: ${missing.join(", ")}`);
	if (names.length > MAX_INFO_TOOLS_PER_CALL) {
		sections.push(`Note: truncated to first ${MAX_INFO_TOOLS_PER_CALL} requested tools (${names.length} requested).`);
	}
	return {
		content: [{ type: "text", text: sections.join("\n\n---\n\n") }],
		isError: missing.length === capped.length,
	};
}

/** Validate and parse a bridge_call_tool payload against currently authorized Pi tools. */
export function parseBridgeCallRequest(
	raw: Record<string, unknown>,
	authorized: readonly BridgeToolInfo[],
): { ok: true; name: string; args: Record<string, unknown> } | { ok: false; error: string } {
	const name = typeof raw.name === "string" ? raw.name.trim() : "";
	if (!name) return { ok: false, error: "Error: name must be a non-empty string" };
	const target = authorized.find((t) => t.name === name);
	if (BRIDGE_INTERNAL_TOOLS.has(name) || !target) {
		return { ok: false, error: `Pi tool ${name} is not active or not exposed to Antigravity` };
	}
	const finish = (args: Record<string, unknown>): { ok: true; name: string; args: Record<string, unknown> } | { ok: false; error: string } => {
		const normalized = normalizeToolArguments(target.parameters, args);
		const { missing } = inspectToolArguments(target.parameters, normalized.arguments);
		if (missing.length > 0) {
			return { ok: false, error: `Error: ${missingArgumentsError(name, target.parameters, missing)}` };
		}
		return { ok: true, name, args: normalized.arguments };
	};
	const rawJson = raw.arguments_json;
	if (rawJson === undefined || rawJson === null || rawJson === "") {
		return finish({});
	}
	if (typeof rawJson === "object" && !Array.isArray(rawJson)) {
		return finish(rawJson as Record<string, unknown>);
	}
	if (typeof rawJson !== "string") {
		return { ok: false, error: "Error: arguments_json must be a stringified JSON object" };
	}
	try {
		const parsed = JSON.parse(rawJson) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { ok: false, error: "Error: arguments_json must decode to a JSON object" };
		}
		return finish(parsed as Record<string, unknown>);
	} catch (err) {
		return { ok: false, error: `Error: invalid arguments_json (${err instanceof Error ? err.message : String(err)})` };
	}
}
