// Routing preference for agy native tools under ACP + codemode (issue #86;
// extra rules issue #88; argument-aware exemptions issue #93). When enabled,
// a session-scoped PreToolUse hook rejects overlapping native tools and tells
// the model to do the work through Pi codemode (or to continue without a
// turn-unsafe native tool). Shared by the generated hook script and the
// approval-gate server short-circuit so both produce the same reason.
//
// It controls execution only (not tool visibility) and agy fails open on hook
// errors/timeouts: a routing preference, not a sandbox.

import path from "node:path";

/** Native agy tool -> pi capability it duplicates. Includes the legacy write
 *  and edit aliases older agy builds use (GATED_AGY_TOOLS families); view_file
 *  stays out (it reads brain artifacts). */
export const CODEMODE_NATIVE_POLICY_MAP: Readonly<Record<string, "read" | "write" | "edit" | "shell">> = Object.freeze({
	read_file: "read",
	write_file: "write",
	write_to_file: "write",
	create_file: "write",
	edit_file: "edit",
	replace_file_content: "edit",
	multi_replace_file_content: "edit",
	run_command: "shell",
});

/** Rule object for a native tool (issue #93): the deny stays in place, with
 *  a narrow argument-aware exemption. `piTool` gates the deny on an active Pi
 *  tool (extra rules only; base-policy tools are fixed by the map).
 *  `allowExtensions` (read_file only) passes native read_file for files with
 *  those extensions (lower-case, leading dot) - agy reads PDF/Office/audio/
 *  video that Pi's read tool cannot. `allowTypes` (invoke_subagent only)
 *  passes native invoke_subagent only for those exact TypeName values (e.g.
 *  image-generator, agy's Nano Banana subagent). */
export interface CodemodeNativeRuleObject {
	piTool?: string;
	allowExtensions?: readonly string[];
	allowTypes?: readonly string[];
}

/** Extra rules (issue #88) and exemptions (issue #93): native tool name ->
 *  Pi tool name it is gated on, true for an unconditional deny while the
 *  policy is active, or a rule object carrying a selective exemption. */
export type CodemodeNativeRule = string | true | CodemodeNativeRuleObject;
export type CodemodeNativeRules = Readonly<Record<string, CodemodeNativeRule>>;

/** Native names a rule may never deny: they would break bridge calls, artifact
 *  reads or background tasks. */
export const RESERVED_NATIVE_RULE_NAMES: ReadonlySet<string> = new Set([
	"call_mcp_tool",
	"view_file",
	"list_resources",
	"read_resource",
	"manage_task",
]);

/** Native names go into the hook matcher regex, so only plain snake_case is
 *  accepted (never a regex metacharacter). */
const NATIVE_RULE_NAME = /^[a-z][a-z0-9_]*$/;

/** Pi tool names a rule may gate on (a Pi tool's registered name). */
const PI_TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

/** Extension entries are lower-cased and must be a plain dotted suffix. */
const EXTENSION_NAME = /^\.[a-z0-9]+$/;

/** How one configured extra rule resolved, for /agy doctor. */
export interface CodemodeRuleReport {
	readonly native: string;
	/** The Pi tool the rule is gated on, when it is. */
	readonly pi?: string;
	readonly denied: boolean;
	/** Argument-aware exemption summary (e.g. ".pdf, .docx" or
	 *  "TypeName image-generator") when the rule carries one. */
	readonly allow?: string;
	/** Why the rule is not active (missing Pi tool, elicitation on, ...). */
	readonly skipped?: string;
}

/** Argument-aware exemption resolved into the policy state (issue #93). */
export interface CodemodeAllowance {
	/** read_file: lower-case extensions (with dot) allowed through. */
	readonly extensions?: readonly string[];
	/** invoke_subagent: exact TypeName values allowed through. */
	readonly types?: readonly string[];
}

export interface CodemodePolicyState {
	/** Capability of each covered base native tool in this session. */
	read: boolean;
	write: boolean;
	edit: boolean;
	/** Active shell pi tool name, or null when neither bash nor powershell is active. */
	shell: "bash" | "powershell" | null;
	/** Resolved extra denies (native tool -> model-facing reason), from
	 *  codemodeNativeRules. Absent on a hand-built state. */
	extra?: Readonly<Record<string, string>>;
	/** Resolved argument-aware exemptions per native tool (issue #93). Absent
	 *  when none are configured. */
	allow?: Readonly<Record<string, CodemodeAllowance>>;
	/** How each configured extra rule resolved (for /agy doctor). */
	rules?: readonly CodemodeRuleReport[];
}

export interface CodemodePolicyOptions {
	readonly rules?: CodemodeNativeRules;
	/** Whether ACP form elicitation is on: ask_question reaches the user then,
	 *  so its rule is skipped. */
	readonly elicitation?: boolean;
}

const RULE_OBJECT_KEYS: ReadonlySet<string> = new Set(["piTool", "allowExtensions", "allowTypes"]);

function warnUnknownRuleKeys(rec: Record<string, unknown>, native: string, warn: (message: string) => void): void {
	for (const key of Object.keys(rec)) {
		if (!RULE_OBJECT_KEYS.has(key)) {
			warn(`codemodeNativeRules.${native}: unknown key ${JSON.stringify(key)}; ignored`);
		}
	}
}

function parseExtensions(raw: unknown, native: string, warn: (message: string) => void): readonly string[] | null {
	if (!Array.isArray(raw)) {
		warn(`codemodeNativeRules.${native}.allowExtensions: expected an array of file extensions like ".pdf"; ignored`);
		return null;
	}
	const out: string[] = [];
	for (const entry of raw) {
		if (typeof entry !== "string") {
			warn(`codemodeNativeRules.${native}.allowExtensions: entries must be strings like ".pdf"; ignored`);
			continue;
		}
		const ext = entry.trim().toLowerCase();
		if (!EXTENSION_NAME.test(ext)) {
			warn(`codemodeNativeRules.${native}.allowExtensions: ${JSON.stringify(entry)} is not a valid extension (expected ".pdf" style); ignored`);
			continue;
		}
		if (!out.includes(ext)) out.push(ext);
	}
	if (out.length === 0) {
		warn(`codemodeNativeRules.${native}.allowExtensions: no valid extensions; ignored`);
		return null;
	}
	return out;
}

function parseTypes(raw: unknown, native: string, warn: (message: string) => void): readonly string[] | null {
	if (!Array.isArray(raw)) {
		warn(`codemodeNativeRules.${native}.allowTypes: expected an array of TypeName values like "image-generator"; ignored`);
		return null;
	}
	const out: string[] = [];
	for (const entry of raw) {
		if (typeof entry !== "string" || entry.trim() === "" || entry.length > 128) {
			warn(`codemodeNativeRules.${native}.allowTypes: entries must be non-empty strings; ignored`);
			continue;
		}
		const value = entry.trim();
		if (!out.includes(value)) out.push(value);
	}
	if (out.length === 0) {
		warn(`codemodeNativeRules.${native}.allowTypes: no valid types; ignored`);
		return null;
	}
	return out;
}

/**
 * Normalizes codemodeNativeRules from config: drops invalid entries with a
 * warning (never disabling the base policy), rejects reserved native names,
 * keeps true or a valid Pi tool name for extra tools, and accepts a rule
 * object for argument-aware exemptions (issue #93): `read_file` with
 * `allowExtensions`, `invoke_subagent` with `allowTypes` (plus `piTool` for
 * extra tools). A malformed allowance never removes the deny: the rule stays
 * and only the allowance is dropped.
 */
export function parseCodemodeNativeRules(raw: unknown, warn: (message: string) => void): CodemodeNativeRules {
	if (raw === undefined || raw === null) return {};
	if (typeof raw !== "object" || Array.isArray(raw)) {
		warn("codemodeNativeRules: expected an object mapping native tool names to a Pi tool name, true or a rule object; ignoring");
		return {};
	}
	const out: Record<string, CodemodeNativeRule> = {};
	for (const [native, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!NATIVE_RULE_NAME.test(native)) {
			warn(`codemodeNativeRules: ${JSON.stringify(native)} is not a valid native tool name (lower-case letters, digits and _); ignored`);
			continue;
		}
		if (RESERVED_NATIVE_RULE_NAMES.has(native)) {
			warn(`codemodeNativeRules: ${native} cannot be denied by a rule (it would break bridge calls, artifact reads or tasks); ignored`);
			continue;
		}
		const isBase = Object.hasOwn(CODEMODE_NATIVE_POLICY_MAP, native);
		if (value === true) {
			if (isBase) {
				warn(`codemodeNativeRules: ${native} is already covered by the base policy; ignored`);
				continue;
			}
			out[native] = true;
			continue;
		}
		if (typeof value === "string") {
			if (isBase) {
				warn(`codemodeNativeRules: ${native} is already covered by the base policy; ignored`);
				continue;
			}
			if (PI_TOOL_NAME.test(value)) {
				out[native] = value;
				continue;
			}
			warn(`codemodeNativeRules.${native}: expected a Pi tool name or true; ignored`);
			continue;
		}
		if (value !== null && typeof value === "object" && !Array.isArray(value)) {
			const rec = value as Record<string, unknown>;
			warnUnknownRuleKeys(rec, native, warn);
			if (isBase) {
				if (native !== "read_file") {
					warn(`codemodeNativeRules.${native}: exemptions are only supported on read_file and invoke_subagent; ignored`);
					continue;
				}
				if (rec.piTool !== undefined) {
					warn(`codemodeNativeRules.${native}: piTool is not allowed on a base-policy tool (the policy map fixes it); ignored`);
					continue;
				}
				if (rec.allowTypes !== undefined) {
					warn(`codemodeNativeRules.${native}: allowTypes is only supported on invoke_subagent; ignored`);
					continue;
				}
				const extensions = parseExtensions(rec.allowExtensions, native, warn);
				if (extensions === null) continue;
				out[native] = { allowExtensions: extensions };
				continue;
			}
			// Extra-tool rule object: no piTool = unconditional deny; an invalid
			// allowance is dropped but the deny stays in place.
			const rule: { piTool?: string; allowTypes?: readonly string[] } = {};
			if (rec.piTool !== undefined) {
				if (typeof rec.piTool === "string" && PI_TOOL_NAME.test(rec.piTool)) rule.piTool = rec.piTool;
				else warn(`codemodeNativeRules.${native}.piTool: expected a Pi tool name; ignored (the rule stays an unconditional deny)`);
			}
			if (rec.allowExtensions !== undefined) {
				warn(`codemodeNativeRules.${native}: allowExtensions is only supported on read_file; ignored`);
			}
			if (rec.allowTypes !== undefined) {
				if (native !== "invoke_subagent") {
					warn(`codemodeNativeRules.${native}: allowTypes is only supported on invoke_subagent; ignored`);
				} else {
					const types = parseTypes(rec.allowTypes, native, warn);
					if (types !== null) rule.allowTypes = types;
				}
			}
			out[native] = rule;
			continue;
		}
		warn(`codemodeNativeRules.${native}: expected a Pi tool name, true or a rule object; ignored`);
	}
	return out;
}

/** Snapshot the policy state from pi's active tool names, or null when the
 *  policy cannot apply (codemode itself is not active). Extra rules resolve
 *  here: a Pi-gated rule is active only while its Pi tool is active, and the
 *  ask_question rule is skipped while ACP elicitation is on. Exemptions
 *  (issue #93) resolve alongside their deny: an exemption without an active
 *  deny has nothing to exempt. */
export function activeCodemodePolicy(
	activeTools: readonly string[],
	options: CodemodePolicyOptions = {},
): CodemodePolicyState | null {
	const active = new Set(activeTools);
	if (!active.has("codemode")) return null;
	const shell = active.has("bash") ? "bash" : active.has("powershell") ? "powershell" : null;
	const extra: Record<string, string> = {};
	const allow: Record<string, CodemodeAllowance> = {};
	const reports: CodemodeRuleReport[] = [];
	const state: CodemodePolicyState = {
		read: active.has("read"),
		write: active.has("write"),
		edit: active.has("edit"),
		shell,
		extra,
		rules: reports,
	};
	for (const [native, value] of Object.entries(options.rules ?? {})) {
		const baseCap = Object.hasOwn(CODEMODE_NATIVE_POLICY_MAP, native) ? CODEMODE_NATIVE_POLICY_MAP[native] : undefined;
		if (baseCap !== undefined) {
			// Base-policy exemption (only read_file can carry one; parse enforces).
			const obj = value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
			const extensions = obj?.allowExtensions;
			if (!extensions || extensions.length === 0) continue;
			const capName = capabilityToolName(state, baseCap);
			if (capabilityActive(state, baseCap)) {
				allow[native] = { extensions };
				reports.push({ native, pi: capName, denied: true, allow: extensions.join(", ") });
			} else {
				reports.push({ native, pi: capName, denied: false, skipped: `${capName} is not active` });
			}
			continue;
		}
		const pi = typeof value === "string" ? value : value !== null && typeof value === "object" && !Array.isArray(value) ? value.piTool : undefined;
		const types = value !== null && typeof value === "object" && !Array.isArray(value) ? value.allowTypes : undefined;
		if (native === "ask_question" && options.elicitation === true) {
			reports.push({ native, ...(pi === undefined ? {} : { pi }), denied: false, skipped: "ACP elicitation is on" });
			continue;
		}
		if (pi === undefined) {
			extra[native] = unconditionalReason(native, types);
			if (types !== undefined && types.length > 0) allow[native] = { types };
			reports.push({ native, denied: true, ...(types && types.length > 0 ? { allow: `TypeName ${types.join(", ")}` } : {}) });
			continue;
		}
		if (active.has(pi)) {
			extra[native] = redirectReason(native, pi, types);
			if (types !== undefined && types.length > 0) allow[native] = { types };
			reports.push({ native, pi, denied: true, ...(types && types.length > 0 ? { allow: `TypeName ${types.join(", ")}` } : {}) });
		} else {
			reports.push({ native, pi, denied: false, skipped: `${pi} is not active` });
		}
	}
	if (Object.keys(allow).length > 0) state.allow = allow;
	return state;
}

function capabilityActive(state: CodemodePolicyState, cap: "read" | "write" | "edit" | "shell"): boolean {
	return cap === "shell" ? state.shell !== null : state[cap];
}

/** Capability name used in the model-facing message (tools.<name>). */
function capabilityToolName(state: CodemodePolicyState, cap: "read" | "write" | "edit" | "shell"): string {
	return cap === "shell" ? (state.shell ?? "bash") : cap;
}

/** Model-facing reason for a base file/shell tool. */
function baseReason(toolName: string, capName: string, allowExtensions?: readonly string[]): string {
	const allow = allowExtensions && allowExtensions.length > 0 ? ` Native ${toolName} is still allowed for these file types: ${allowExtensions.join(", ")}.` : "";
	return `Native ${toolName} is off for this session. Do this with Pi codemode: call codemode and use tools.${capName} inside the script. Run return await api("${capName}") first if you do not know the arguments.${allow}`;
}

/** How a codemode script calls Pi tool \`piTool\`: dot access for an identifier,
 *  bracket access for a hyphenated name. */
function toolAccessor(piTool: string): string {
	return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(piTool) ? `tools.${piTool}` : `tools[${JSON.stringify(piTool)}]`;
}

/** Model-facing reason for a Pi-tool-gated extra rule. */
function redirectReason(native: string, piTool: string, allowTypes?: readonly string[]): string {
	const allow = allowTypes && allowTypes.length > 0 ? ` Native ${native} is still allowed for TypeName: ${allowTypes.join(", ")}.` : "";
	return `Native ${native} is off for this session. Do this with Pi codemode: call codemode and use ${toolAccessor(piTool)} inside the script. Run return await api("${piTool}") first if you do not know the arguments.${allow}`;
}

/** Model-facing reason for an unconditional extra rule (turn-unsafe tool). */
function unconditionalReason(native: string, allowTypes?: readonly string[]): string {
	const allow = allowTypes && allowTypes.length > 0 ? ` Native ${native} is still allowed for TypeName: ${allowTypes.join(", ")}.` : "";
	return `Native ${native} is off for this session. Continue without it.${allow}`;
}

/** Hook matcher for the covered native tools (anchored, verbatim names): the
 *  base map plus the state's resolved extra rules. */
export function routingMatcher(state?: CodemodePolicyState): string {
	const names = [...Object.keys(CODEMODE_NATIVE_POLICY_MAP), ...Object.keys(state?.extra ?? {})];
	return `^(${names.join("|")})$`;
}

const PATH_KEYS = [
	"Path",
	"path",
	"TargetFile",
	"target_file",
	"AbsolutePath",
	"absolute_path",
	"FilePath",
	"file_path",
] as const;

function targetPath(args: Record<string, unknown>): string | null {
	for (const key of PATH_KEYS) {
		const v = args[key];
		if (typeof v === "string" && v.trim() !== "") return v.trim();
	}
	return null;
}

/** TypeName values of an invoke_subagent call: every entry of a Subagents[]
 *  array when present (a mixed batch must match every item), else the
 *  top-level TypeName. Never throws and never reads Role (a free-text label).
 *  An empty result means "no recognizable type" and never matches an
 *  allowlist. */
function subagentTypes(args: Record<string, unknown>): string[] {
	const raw = args.Subagents ?? args.subagents;
	if (Array.isArray(raw)) {
		const out: string[] = [];
		for (const item of raw) {
			if (item === null || typeof item !== "object") {
				out.push("");
				continue;
			}
			const rec = item as Record<string, unknown>;
			const type = typeof rec.TypeName === "string" ? rec.TypeName : typeof rec.type_name === "string" ? rec.type_name : "";
			out.push(type);
		}
		return out;
	}
	if (typeof args.TypeName === "string") return [args.TypeName];
	if (typeof args.type_name === "string") return [args.type_name];
	return [];
}

/** True when the call matches a configured argument-aware exemption
 *  (issue #93). Total: any malformed input just returns false (the deny
 *  stands). */
function isAllowedByRule(toolName: string, args: Record<string, unknown>, state: CodemodePolicyState): boolean {
	const rule = state.allow !== undefined && Object.hasOwn(state.allow, toolName) ? state.allow[toolName] : undefined;
	if (!rule) return false;
	if (args === null || typeof args !== "object" || Array.isArray(args)) return false;
	if (rule.extensions !== undefined && rule.extensions.length > 0) {
		const raw = targetPath(args);
		if (raw !== null) {
			const ext = path.extname(raw).toLowerCase();
			if (ext !== "" && rule.extensions.includes(ext)) return true;
		}
	}
	if (rule.types !== undefined && rule.types.length > 0) {
		const types = subagentTypes(args);
		if (types.length > 0 && types.every((t) => t !== "" && rule.types!.includes(t))) return true;
	}
	return false;
}

/** True when the file target resolves inside the conversation's artifact
 *  directory (agy's own brain artifacts, plans and spilled output.txt files
 *  must keep working). */
export function isArtifactPath(args: Record<string, unknown>, artifactDirectoryPath: unknown, cwd: unknown): boolean {
	if (typeof artifactDirectoryPath !== "string" || artifactDirectoryPath === "") return false;
	const raw = targetPath(args);
	if (raw === null) return false;
	const base = typeof cwd === "string" && cwd !== "" ? cwd : process.cwd();
	const target = path.resolve(base, raw);
	const artifactDir = path.resolve(artifactDirectoryPath);
	return target === artifactDir || target.startsWith(artifactDir + path.sep);
}

export function routingDenyReason(
	toolName: string,
	args: Record<string, unknown>,
	payload: { artifactDirectoryPath?: unknown; cwd?: unknown },
	state: CodemodePolicyState,
): string | null {
	// An argument-aware exemption passes the call before any deny (issue #93);
	// an allowance only adds permission, so its order against the artifact
	// check does not matter.
	if (isAllowedByRule(toolName, args, state)) return null;
	// User-supplied extra rule names are looked up as own keys only.
	if (state.extra !== undefined && Object.hasOwn(state.extra, toolName)) {
		return state.extra[toolName] ?? null;
	}
	if (!Object.hasOwn(CODEMODE_NATIVE_POLICY_MAP, toolName)) return null;
	const cap = CODEMODE_NATIVE_POLICY_MAP[toolName];
	if (cap === undefined) return null;
	if (!capabilityActive(state, cap)) return null;
	if (cap !== "shell" && isArtifactPath(args, payload.artifactDirectoryPath, payload.cwd)) return null;
	return baseReason(toolName, capabilityToolName(state, cap), state.allow?.[toolName]?.extensions);
}

/** Generated PreToolUse hook script for the routing policy: prints a deny
 *  decision for covered tools with an active rule, and {} (allow pass-through)
 *  otherwise. Never exits non-zero: a routing preference must not break
 *  turns. The exemption evaluator below is the standalone copy of
 *  `isAllowedByRule` (the hook cannot import the TS module); tests pin their
 *  parity. */
export function routingHookScriptSource(state: CodemodePolicyState): string {
	const reasons: Record<string, string> = {};
	for (const tool of Object.keys(CODEMODE_NATIVE_POLICY_MAP)) {
		const reason = routingDenyReason(tool, {}, {}, state);
		if (reason !== null) reasons[tool] = reason;
	}
	for (const [tool, reason] of Object.entries(state.extra ?? {})) reasons[tool] = reason;
	return `#!/usr/bin/env node
// Bridge codemode routing policy (generated; do not edit). Denies covered
// native tools when pi can do the work through codemode; {} otherwise.
import path from "node:path";
const REASONS = ${JSON.stringify(reasons)};
const ALLOW = ${JSON.stringify(state.allow ?? {})};
const FILE_TOOLS = ${JSON.stringify(Object.keys(CODEMODE_NATIVE_POLICY_MAP).filter((t) => CODEMODE_NATIVE_POLICY_MAP[t] !== "shell"))};
const PATH_KEYS = ${JSON.stringify(PATH_KEYS)};
const subagentTypes = (args) => {
	const raw = args.Subagents ?? args.subagents;
	if (Array.isArray(raw)) {
		const out = [];
		for (const item of raw) {
			if (item === null || typeof item !== "object") { out.push(""); continue; }
			out.push(typeof item.TypeName === "string" ? item.TypeName : typeof item.type_name === "string" ? item.type_name : "");
		}
		return out;
	}
	if (typeof args.TypeName === "string") return [args.TypeName];
	if (typeof args.type_name === "string") return [args.type_name];
	return [];
};
const allowed = (name, args) => {
	const rule = Object.hasOwn(ALLOW, name) ? ALLOW[name] : undefined;
	if (!rule || !args || typeof args !== "object" || Array.isArray(args)) return false;
	if (Array.isArray(rule.extensions) && rule.extensions.length > 0) {
		let raw = null;
		for (const k of PATH_KEYS) {
			if (typeof args[k] === "string" && args[k].trim() !== "") { raw = args[k].trim(); break; }
		}
		if (raw !== null) {
			const ext = path.extname(raw).toLowerCase();
			if (ext !== "" && rule.extensions.includes(ext)) return true;
		}
	}
	if (Array.isArray(rule.types) && rule.types.length > 0) {
		const types = subagentTypes(args);
		if (types.length > 0 && types.every((t) => t !== "" && rule.types.includes(t))) return true;
	}
	return false;
};
let body = "";
process.stdin.setEncoding("utf8");
for await (const c of process.stdin) body += c;
try {
	const payload = JSON.parse(body);
	const name = payload?.toolCall?.name ?? "";
	const reason = Object.hasOwn(REASONS, name) ? REASONS[name] : undefined;
	if (typeof reason !== "string") {
		console.log("{}");
		process.exit(0);
	}
	const args = payload?.toolCall?.args && typeof payload.toolCall.args === "object" ? payload.toolCall.args : {};
	let exempt = false;
	try { exempt = allowed(name, args); } catch {}
	if (exempt) {
		console.log("{}");
		process.exit(0);
	}
	if (FILE_TOOLS.includes(name)) {
		let raw = null;
		for (const k of PATH_KEYS) {
			if (typeof args[k] === "string" && args[k].trim() !== "") { raw = args[k].trim(); break; }
		}
		const artifactDir = payload?.artifactDirectoryPath;
		if (raw && typeof artifactDir === "string" && artifactDir !== "") {
			const base = typeof payload?.cwd === "string" && payload.cwd !== "" ? payload.cwd : process.cwd();
			const target = path.resolve(base, raw);
			const dir = path.resolve(artifactDir);
			if (target === dir || target.startsWith(dir + path.sep)) {
				console.log("{}");
				process.exit(0);
			}
		}
	}
	console.log(JSON.stringify({ decision: "deny", reason }));
} catch {
	console.log("{}");
}
`;
}

/** Prompt note for configured exemptions (issue #93): the base tool-priority
 *  note tells the model never to use native invoke_subagent when pi has a
 *  delegation tool, so the allowance has to be stated explicitly. Returns
 *  undefined when no exemption applies to the active tool set. */
export function codemodeAllowanceNote(
	rules: CodemodeNativeRules | undefined,
	active: (name: string) => boolean,
): string | undefined {
	if (!rules || !active("codemode")) return undefined;
	const parts: string[] = [];
	for (const [native, value] of Object.entries(rules)) {
		if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
		const isBase = Object.hasOwn(CODEMODE_NATIVE_POLICY_MAP, native);
		const gate = isBase ? CODEMODE_NATIVE_POLICY_MAP[native] : value.piTool;
		if (gate !== undefined && !active(gate)) continue;
		if (native === "read_file" && value.allowExtensions && value.allowExtensions.length > 0) {
			parts.push(
				`Native read_file is allowed only for these file types: ${value.allowExtensions.join(", ")}; for every other file use Pi codemode tools.read inside a codemode script.`,
			);
		}
		if (native === "invoke_subagent" && value.allowTypes && value.allowTypes.length > 0) {
			parts.push(
				gate === undefined
					? `Native invoke_subagent is allowed only for TypeName: ${value.allowTypes.join(", ")}; it is off for all other subagent types.`
					: `Native invoke_subagent is allowed only for TypeName: ${value.allowTypes.join(", ")}; for all other subagents use Pi codemode ${toolAccessor(gate)}.`,
			);
		}
	}
	return parts.length > 0 ? parts.join(" ") : undefined;
}
