// Routing preference for agy native file/shell tools under ACP + codemode
// (issue #86). When enabled, a session-scoped PreToolUse hook rejects the
// overlapping native tools and tells the model to do the work through Pi
// codemode. Shared by the generated hook script and the approval-gate server
// short-circuit so both produce the same reason.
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

export interface CodemodePolicyState {
	/** Capability of each covered native tool in this session. */
	read: boolean;
	write: boolean;
	edit: boolean;
	/** Active shell pi tool name, or null when neither bash nor powershell is active. */
	shell: "bash" | "powershell" | null;
}

/** Snapshot the policy state from pi's active tool names, or null when the
 *  policy cannot apply (codemode itself is not active). */
export function activeCodemodePolicy(activeTools: readonly string[]): CodemodePolicyState | null {
	const active = new Set(activeTools);
	if (!active.has("codemode")) return null;
	const shell = active.has("bash") ? "bash" : active.has("powershell") ? "powershell" : null;
	return { read: active.has("read"), write: active.has("write"), edit: active.has("edit"), shell };
}

function capabilityActive(state: CodemodePolicyState, cap: "read" | "write" | "edit" | "shell"): boolean {
	return cap === "shell" ? state.shell !== null : state[cap];
}

/** Capability name used in the model-facing message (tools.<name>). */
function capabilityToolName(state: CodemodePolicyState, cap: "read" | "write" | "edit" | "shell"): string {
	return cap === "shell" ? (state.shell ?? "bash") : cap;
}

/** Hook matcher for the covered native tools (anchored, verbatim names). */
export function routingMatcher(): string {
	return `^(${Object.keys(CODEMODE_NATIVE_POLICY_MAP).join("|")})$`;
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
	const cap = CODEMODE_NATIVE_POLICY_MAP[toolName];
	if (!cap) return null;
	if (!capabilityActive(state, cap)) return null;
	if (cap !== "shell" && isArtifactPath(args, payload.artifactDirectoryPath, payload.cwd)) return null;
	const capName = capabilityToolName(state, cap);
	return `Native ${toolName} is off for this session. Do this with Pi codemode: call codemode and use tools.${capName} inside the script. Run return await api("${capName}") first if you do not know the arguments.`;
}

/** Generated PreToolUse hook script for the routing policy: prints a deny
 *  decision for covered tools whose pi capability is active, and {} (allow
 *  pass-through) otherwise. Never exits non-zero: a routing preference must
 *  not break turns. */
export function routingHookScriptSource(state: CodemodePolicyState): string {
	const reasons: Record<string, string> = {};
	for (const tool of Object.keys(CODEMODE_NATIVE_POLICY_MAP)) {
		const reason = routingDenyReason(tool, {}, {}, state);
		if (reason !== null) reasons[tool] = reason;
	}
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
	const reason = REASONS[name];
	if (!reason) {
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
