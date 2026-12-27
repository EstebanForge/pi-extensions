// Routing preference for agy native tools under ACP + codemode (issue #86;
// extra rules issue #88). When enabled, a session-scoped PreToolUse hook
// rejects overlapping native tools and tells the model to do the work through
// Pi codemode (or to continue without a turn-unsafe native tool). Shared by
// the generated hook script and the approval-gate server short-circuit so both
// produce the same reason.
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

/** Extra rules (issue #88): native tool name -> Pi tool name it is gated on,
 *  or true for an unconditional deny while the policy is active. */
export type CodemodeNativeRules = Readonly<Record<string, string | true>>;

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

/** How one configured extra rule resolved, for /agy doctor. */
export interface CodemodeRuleReport {
	readonly native: string;
	/** The Pi tool the rule is gated on, when it is. */
	readonly pi?: string;
	readonly denied: boolean;
	/** Why the rule is not active (missing Pi tool, elicitation on, ...). */
	readonly skipped?: string;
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
	/** How each configured extra rule resolved (for /agy doctor). */
	rules?: readonly CodemodeRuleReport[];
}

export interface CodemodePolicyOptions {
	readonly rules?: CodemodeNativeRules;
	/** Whether ACP form elicitation is on: ask_question reaches the user then,
	 *  so its rule is skipped. */
	readonly elicitation?: boolean;
}

/**
 * Normalizes codemodeNativeRules from config: drops invalid entries with a
 * warning (never disabling the base policy), rejects base-map names and the
 * reserved native names, and keeps true or a valid Pi tool name.
 */
export function parseCodemodeNativeRules(raw: unknown, warn: (message: string) => void): CodemodeNativeRules {
	if (raw === undefined || raw === null) return {};
	if (typeof raw !== "object" || Array.isArray(raw)) {
		warn("codemodeNativeRules: expected an object mapping native tool names to a Pi tool name or true; ignoring");
		return {};
	}
	const out: Record<string, string | true> = {};
	for (const [native, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!NATIVE_RULE_NAME.test(native)) {
			warn(`codemodeNativeRules: ${JSON.stringify(native)} is not a valid native tool name (lower-case letters, digits and _); ignored`);
			continue;
		}
		if (Object.hasOwn(CODEMODE_NATIVE_POLICY_MAP, native)) {
			warn(`codemodeNativeRules: ${native} is already covered by the base policy; ignored`);
			continue;
		}
		if (RESERVED_NATIVE_RULE_NAMES.has(native)) {
			warn(`codemodeNativeRules: ${native} cannot be denied by a rule (it would break bridge calls, artifact reads or tasks); ignored`);
			continue;
		}
		if (value === true) {
			out[native] = true;
			continue;
		}
		if (typeof value === "string" && PI_TOOL_NAME.test(value)) {
			out[native] = value;
			continue;
		}
		warn(`codemodeNativeRules.${native}: expected a Pi tool name or true; ignored`);
	}
	return out;
}

/** Snapshot the policy state from pi's active tool names, or null when the
 *  policy cannot apply (codemode itself is not active). Extra rules resolve
 *  here: a Pi-gated rule is active only while its Pi tool is active, and the
 *  ask_question rule is skipped while ACP elicitation is on. */
export function activeCodemodePolicy(
	activeTools: readonly string[],
	options: CodemodePolicyOptions = {},
): CodemodePolicyState | null {
	const active = new Set(activeTools);
	if (!active.has("codemode")) return null;
	const shell = active.has("bash") ? "bash" : active.has("powershell") ? "powershell" : null;
	const extra: Record<string, string> = {};
	const reports: CodemodeRuleReport[] = [];
	for (const [native, value] of Object.entries(options.rules ?? {})) {
		const pi = typeof value === "string" ? value : undefined;
		if (native === "ask_question" && options.elicitation === true) {
			reports.push({ native, ...(pi === undefined ? {} : { pi }), denied: false, skipped: "ACP elicitation is on" });
			continue;
		}
		if (value === true) {
			extra[native] = unconditionalReason(native);
			reports.push({ native, denied: true });
			continue;
		}
		if (active.has(value)) {
			extra[native] = redirectReason(native, value);
			reports.push({ native, pi: value, denied: true });
		} else {
			reports.push({ native, pi: value, denied: false, skipped: `${value} is not active` });
		}
	}
	return { read: active.has("read"), write: active.has("write"), edit: active.has("edit"), shell, extra, rules: reports };
}

function capabilityActive(state: CodemodePolicyState, cap: "read" | "write" | "edit" | "shell"): boolean {
	return cap === "shell" ? state.shell !== null : state[cap];
}

/** Capability name used in the model-facing message (tools.<name>). */
function capabilityToolName(state: CodemodePolicyState, cap: "read" | "write" | "edit" | "shell"): string {
	return cap === "shell" ? (state.shell ?? "bash") : cap;
}

/** Model-facing reason for a base file/shell tool. */
function baseReason(toolName: string, capName: string): string {
	return `Native ${toolName} is off for this session. Do this with Pi codemode: call codemode and use tools.${capName} inside the script. Run return await api("${capName}") first if you do not know the arguments.`;
}

/** How a codemode script calls Pi tool \`piTool\`: dot access for an identifier,
 *  bracket access for a hyphenated name. */
function toolAccessor(piTool: string): string {
	return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(piTool) ? `tools.${piTool}` : `tools[${JSON.stringify(piTool)}]`;
}

/** Model-facing reason for a Pi-tool-gated extra rule. */
function redirectReason(native: string, piTool: string): string {
	return `Native ${native} is off for this session. Do this with Pi codemode: call codemode and use ${toolAccessor(piTool)} inside the script. Run return await api("${piTool}") first if you do not know the arguments.`;
}

/** Model-facing reason for an unconditional extra rule (turn-unsafe tool). */
function unconditionalReason(native: string): string {
	return `Native ${native} is off for this session. Continue without it.`;
}

/** Hook matcher for the covered native tools (anchored, verbatim names): the
 *  base map plus the state's resolved extra rules. */
export function routingMatcher(state?: CodemodePolicyState): string {
	const names = [...Object.keys(CODEMODE_NATIVE_POLICY_MAP), ...Object.keys(state?.extra ?? {})];
	return `^(${names.join("|")})$`;
}

const PATH_KEYS = ["Path", "path", "TargetFile", "target_file", "AbsolutePath", "FilePath"] as const;

function targetPath(args: Record<string, unknown>): string | null {
	for (const key of PATH_KEYS) {
		const v = args[key];
		if (typeof v === "string" && v.trim() !== "") return v.trim();
	}
	return null;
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
	// User-supplied extra rule names are looked up as own keys only.
	if (state.extra !== undefined && Object.hasOwn(state.extra, toolName)) {
		return state.extra[toolName] ?? null;
	}
	if (!Object.hasOwn(CODEMODE_NATIVE_POLICY_MAP, toolName)) return null;
	const cap = CODEMODE_NATIVE_POLICY_MAP[toolName];
	if (cap === undefined) return null;
	if (!capabilityActive(state, cap)) return null;
	if (cap !== "shell" && isArtifactPath(args, payload.artifactDirectoryPath, payload.cwd)) return null;
	return baseReason(toolName, capabilityToolName(state, cap));
}

/** Generated PreToolUse hook script for the routing policy: prints a deny
 *  decision for covered tools with an active rule, and {} (allow pass-through)
 *  otherwise. Never exits non-zero: a routing preference must not break
 *  turns. */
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
const FILE_TOOLS = ${JSON.stringify(Object.keys(CODEMODE_NATIVE_POLICY_MAP).filter((t) => CODEMODE_NATIVE_POLICY_MAP[t] !== "shell"))};
const PATH_KEYS = ${JSON.stringify(PATH_KEYS)};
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
	if (FILE_TOOLS.includes(name)) {
		const args = payload?.toolCall?.args ?? {};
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
