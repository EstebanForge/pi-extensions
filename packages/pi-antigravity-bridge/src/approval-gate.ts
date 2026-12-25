// Approval-gate shadow tools (docs/TODO.md section 2.5, design v2).
//
// When the approval gate is active, the bridge re-registers pi's mutating
// builtins (bash, write, edit) as SHADOW tools: same name, same schema plus
// internal __agy* marker fields. Two behaviors, keyed on the marker:
//
//   - marker absent: delegate to the captured real builtin. Normal pi
//     behavior (including the G9 path, where pi tools execute for real) is
//     untouched.
//   - marker present: the call is an approval round-trip for an agy NATIVE
//     tool. NEVER execute locally. Ask the policy for a decision; agy runs
//     the tool in its own loop either way.
//
// Decision mapping (consumed by the provider's /approval park):
//   resolve (success result)      -> {"decision":"allow"}
//   throw                         -> {"decision":"deny","reason": message}
// pi's tool executor converts thrown errors into error tool results with
// the message as text, matching how builtins report failures (write.js,
// edit-diff.js). A tool_call handler that blocks the shadow call upstream
// (any third-party permission extension) produces the same error result
// without execute() running, so both paths land on the same deny mapping.
//
// Run: npm test

import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionToolContext,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";

/** Marker flag: this shadow-tool call is an approval round-trip, not a real
 *  invocation. The bridge's provider sets it when composing the toolUse. */
export const GATE_MARKER = "__agyGate";

/** Internal context fields the provider may attach next to the marker.
 *  Stripped before delegating to the real builtin. */
export const MARKER_FIELDS = [GATE_MARKER, "__agyTicket", "__agyTool"] as const;

export type AnyToolDefinition = ToolDefinition<any, any, any>;

export interface GateDecision {
	allow: boolean;
	reason?: string;
}

/** Fallback policy: consulted only when NO extension blocked the shadow
 *  tool_call. Implementations map approvals.mode: ask -> ctx.ui.confirm
 *  (guarded by ctx.hasUI), allow -> {allow:true}, deny -> {allow:false}. */
export type GatePolicy = (call: {
	tool: string;
	params: Record<string, unknown>;
	ctx: unknown;
}) => Promise<GateDecision> | GateDecision;

/** Marker schemas injected into the shadow parameters. Optional, so the
 *  model's own calls stay valid; audited permission extensions match only
 *  their known fields (command/path) and ignore these. */
const MARKER_SCHEMAS: Record<string, unknown> = {
	[GATE_MARKER]: {
		type: "boolean",
		description:
			"Internal bridge approval marker. Never set this yourself; calls without local execution intent must not set it.",
	},
	__agyTicket: { type: "string" },
	__agyTool: { type: "string", description: "Native agy tool this approval round-trip is for." },
};

/** Clone a tool's parameter schema with the marker fields added as optional
 *  properties. Field-exact for everything the permission extensions match on
 *  (command, path, edits, ...). Does not mutate the base schema. */
export function withGateMarkerSchema(base: AnyToolDefinition["parameters"]): AnyToolDefinition["parameters"] {
	const src = base as { properties?: Record<string, unknown> };
	return { ...base, properties: { ...src.properties, ...MARKER_SCHEMAS } } as AnyToolDefinition["parameters"];
}

/** Copy of params without the internal marker fields, for delegation. */
export function stripMarkerFields(params: Record<string, unknown>): Record<string, unknown> {
	const out = { ...params };
	for (const field of MARKER_FIELDS) delete out[field];
	return out;
}

export interface ShadowMapping {
	shadow: GateToolKind;
	input: Record<string, unknown>;
}

/** Mutating builtin kinds covered by the approval gate. */
export const GATE_TOOL_KINDS = ["bash", "write", "edit"] as const;
export type GateToolKind = (typeof GATE_TOOL_KINDS)[number];

/** Dedicated-only gate kinds (issue #79, approvals.gateTools "all"): agy_read
 *  for native file reads, agy_tool for every other native tool. They never
 *  shadow pi's read/ls/grep/find builtins: a shadow would activate for every
 *  model in every session and collide with extensions owning them. */
export const DEDICATED_ONLY_GATE_KINDS = ["read", "tool"] as const;
export type GateAllKind = GateToolKind | (typeof DEDICATED_ONLY_GATE_KINDS)[number];

/** Dedicated tool names that never replace pi's bash/write/edit builtins. */
export const DEDICATED_GATE_TOOLS: Readonly<Record<GateAllKind, string>> = {
	bash: "agy_bash",
	write: "agy_write",
	edit: "agy_edit",
	read: "agy_read",
	tool: "agy_tool",
};

export const DEDICATED_GATE_TOOL_NAMES: readonly string[] = Object.values(DEDICATED_GATE_TOOLS);

/** Dedicated tool names registered for a given tool coverage. */
export function dedicatedGateToolNames(gateTools: "changes" | "all"): string[] {
	const kinds: readonly GateAllKind[] = gateTools === "all" ? [...GATE_TOOL_KINDS, ...DEDICATED_ONLY_GATE_KINDS] : GATE_TOOL_KINDS;
	return kinds.map((kind) => DEDICATED_GATE_TOOLS[kind]);
}

/** Tool name the provider emits for a parked approval in the active gate mode.
 *  read/tool kinds are dedicated-only, whatever the gate mode. */
export function gateToolName(kind: GateAllKind, mode: "shadow" | "dedicated"): string {
	return mode === "dedicated" || kind === "read" || kind === "tool" ? DEDICATED_GATE_TOOLS[kind] : kind;
}

export interface ToolCollision {
	name: string;
	source?: string;
	path?: string;
}

/** Return any gate-target tool already owned by a non-builtin source. */
export function findToolCollisions(
	allTools: ReadonlyArray<{ name: string; sourceInfo?: { source?: string; path?: string } }>,
	names: readonly string[] = GATE_TOOL_KINDS,
): ToolCollision[] {
	const wanted = new Set(names);
	const collisions: ToolCollision[] = [];
	for (const tool of allTools) {
		if (!wanted.has(tool.name)) continue;
		const info = tool.sourceInfo;
		if (info?.source === "builtin" && info.path === `builtin:${tool.name}`) continue;
		collisions.push({ name: tool.name, source: info?.source, path: info?.path });
	}
	return collisions;
}

/** Map an agy native tool call (hook stdin payload) onto the shadow surface.
 *  Field names are runtime-attested: create_file is live-captured (F1), the
 *  write/edit pairs come from agy 1.5.11 PreToolUse captures (issue #18,
 *  Path/Content and Path/Target/Replacement) with the older docs-attested
 *  names kept as fallbacks. A gated write/edit whose target path cannot be
 *  resolved returns null - the caller denies before parking, because an
 *  empty-path shadow is decision garbage for path-prefix permission
 *  extensions. Other unknown names return null: read-only tools are not
 *  gated. */
export function mapNativeToShadow(name: string, args: Record<string, unknown>): ShadowMapping | null {
	const a = args ?? {};
	const str = (v: unknown): string => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));
	const pick = (...vals: unknown[]): string => {
		for (const v of vals) {
			const s = str(v);
			if (s !== "") return s;
		}
		return "";
	};
	const targetPath = (fallback: unknown): string | null => {
		// A target path must be a non-empty string; anything else (numbers,
		// objects, whitespace) is an unresolved target and denies below.
		for (const v of [a.Path, fallback]) {
			if (typeof v === "string" && v.trim() !== "") return v.trim();
		}
		return null;
	};
	switch (name) {
		case "run_command": {
			const input: Record<string, unknown> = { command: str(a.CommandLine) };
			if (a.Cwd !== undefined && a.Cwd !== null && a.Cwd !== "") input.cwd = str(a.Cwd);
			return { shadow: "bash", input };
		}
		case "write_to_file":
		case "write_file":
		case "create_file": {
			const path = targetPath(a.TargetFile);
			if (path === null) return null;
			return { shadow: "write", input: { path, content: pick(a.Content, a.CodeContent) } };
		}
		case "replace_file_content":
		case "edit_file": {
			const path = targetPath(a.TargetFile);
			if (path === null) return null;
			return {
				shadow: "edit",
				input: {
					path,
					edits: [{ oldText: pick(a.Target, a.SearchText), newText: pick(a.Replacement, a.ReplacementContent) }],
				},
			};
		}
		case "multi_replace_file_content": {
			const path = targetPath(a.TargetFile);
			if (path === null) return null;
			const chunks = Array.isArray(a.ReplacementChunks) ? a.ReplacementChunks : [];
			const edits = chunks.map((c) => {
				const chunk = (c ?? {}) as Record<string, unknown>;
				return { oldText: pick(chunk.Target, chunk.SearchText), newText: pick(chunk.Replacement, chunk.ReplacementContent) };
			});
			// Fail closed: a path with no resolvable chunk is a shadow edit
			// carrying no change information - deny instead of parking it.
			if (edits.length === 0 || edits.every((e) => e.oldText === "" && e.newText === "")) return null;
			return { shadow: "edit", input: { path, edits } };
		}
		default:
			return null;
	}
}

/** Mapping of one agy native tool call onto a gate tool. */
export interface GateMapping {
	kind: GateAllKind;
	input: Record<string, unknown>;
}

const READ_PATH_KEYS = [
	"Path",
	"path",
	"AbsolutePath",
	"absolute_path",
	"TargetFile",
	"target_file",
	"FilePath",
	"file_path",
] as const;

/** First non-empty string under any path-like key. */
function pathLike(args: Record<string, unknown>): string | null {
	for (const [key, value] of Object.entries(args)) {
		if (/file|path/i.test(key) && typeof value === "string" && value.trim() !== "") return value.trim();
	}
	return null;
}

/** Map a native agy tool call onto a gate tool for the active coverage
 *  (issue #79). Mutating tools keep the exact mapNativeToShadow mapping and
 *  fail-closed null on unresolved targets. Under gateTools "all", native
 *  reads map to agy_read with the resolved path (extra keys ignored: a
 *  read's path is what permission rules match) and everything else maps to
 *  the generic agy_tool with the raw args preserved. Returns null when the
 *  tool is outside the active coverage or a gated call has no usable target. */
export function mapNativeToGate(
	name: string,
	args: Record<string, unknown>,
	gateTools: "changes" | "all" = "changes",
): GateMapping | null {
	const mutating = mapNativeToShadow(name, args);
	if (mutating) return { kind: mutating.shadow, input: mutating.input };
	if (gateTools !== "all") return null;
	const a = args ?? {};
	if (name === "read_file" || name === "view_file") {
		let path: string | null = null;
		for (const key of READ_PATH_KEYS) {
			const v = a[key];
			if (typeof v === "string" && v.trim() !== "") {
				path = v.trim();
				break;
			}
		}
		if (path === null) return null;
		return { kind: "read", input: { path } };
	}
	const input: Record<string, unknown> = { tool: name, args: a };
	const path = pathLike(a);
	if (path !== null) input.path = path;
	return { kind: "tool", input };
}

/** Options for the shadow factory. */
export interface ShadowOptions {
	/** Registry lookup for the park's ticket. When set, a marker call whose
	 *  __agyTicket is missing or unrecognized throws (deny) BEFORE the policy
	 *  runs: a model that sets __agyGate:true itself can then never produce a
	 *  fake-approved result, even under approvals.mode "allow". */
	verifyTicket?: (ticket: string) => boolean;
}

async function decideGateMarker(
	params: Record<string, unknown>,
	fallbackName: string,
	policy: GatePolicy,
	opts: ShadowOptions,
	signal: AbortSignal | undefined,
	ctx: ExtensionToolContext,
): Promise<AgentToolResult<unknown>> {
	const native = typeof params.__agyTool === "string" && params.__agyTool.length > 0 ? params.__agyTool : fallbackName;
	// Ticket binding (peer review 2026-09-07): only calls the provider parked
	// carry a live ticket. Anything else with the marker set was forged by
	// the model (or the park is gone); fail closed without consulting the
	// policy, so approvals.mode "allow" can never bless it either.
	const ticket = typeof params.__agyTicket === "string" ? params.__agyTicket : "";
	if (!ticket || !opts.verifyTicket?.(ticket)) {
		throw new Error(
			`approval gate: unrecognized or stale approval ticket; refusing to decide (${native}).`,
		);
	}
	if (signal?.aborted) {
		throw new Error(`approval gate aborted before a decision was reached (${native}).`);
	}
	let decision: GateDecision;
	// Race the policy against the abort signal: a cancelled turn must
	// unblock execute() instead of hanging on a human decision.
	const aborted = new Error(`approval gate aborted before a decision was reached (${native}).`);
	const abortp = new Promise<never>((_, reject) => {
		signal?.addEventListener("abort", () => reject(aborted), { once: true });
	});
	abortp.catch(() => {}); // late rejection must not become unhandled
	try {
		decision = await Promise.race([Promise.resolve(policy({ tool: native, params, ctx })), abortp]);
	} catch (err) {
		if (signal?.aborted) throw aborted;
		// Fail closed: a broken policy must never look like an approval.
		throw new Error(`approval gate policy failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (signal?.aborted) {
		// Sync-abort inside the policy settles the policy promise BEFORE the
		// race starts, so the rejection loses the ordering tie. Re-check.
		throw aborted;
	}
	if (!decision.allow) {
		throw new Error(decision.reason || `blocked by approval gate (${native}).`);
	}
	return {
		content: [
			{
				type: "text",
				text: `Approved by approval gate: ${native}. No local execution happened; the tool runs in the Antigravity agent loop.`,
			},
		],
		details: { gate: "allow", native },
	};
}

/** Build the shadow definition for one builtin. `base` MUST be a definition
 *  of the real builtin - the extension passes factory twins created with
 *  pi's public createBashToolDefinition/createWriteToolDefinition/
 *  createEditToolDefinition (pi.getAllTools() returns ToolInfo, which strips
 *  execute, so the live definition cannot be captured). */
export function createShadowTool(base: AnyToolDefinition, policy: GatePolicy, opts: ShadowOptions = {}): AnyToolDefinition {
	const execute = async (
		toolCallId: string,
		params: any,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<any> | undefined,
		ctx: ExtensionToolContext,
	): Promise<AgentToolResult<unknown>> => {
		const p = (params ?? {}) as Record<string, unknown>;
		if (p[GATE_MARKER] !== true) {
			return base.execute(toolCallId, stripMarkerFields(p), signal, onUpdate, ctx);
		}
		return decideGateMarker(p, base.name, policy, opts, signal, ctx);
	};
	return { ...base, parameters: withGateMarkerSchema(base.parameters), execute } as AnyToolDefinition;
}

/** Build a dedicated gate tool (agy_bash/agy_write/agy_edit) that never
 *  replaces pi's builtin and never executes locally. Declarations stay hidden
 *  from model requests; the provider dispatches parked calls to it directly. */
export function createDedicatedGateTool(
	kind: GateAllKind,
	base: AnyToolDefinition,
	policy: GatePolicy,
	opts: ShadowOptions = {},
): AnyToolDefinition {
	const name = DEDICATED_GATE_TOOLS[kind];
	const execute = async (
		_toolCallId: string,
		params: any,
		signal: AbortSignal | undefined,
		_onUpdate: AgentToolUpdateCallback<any> | undefined,
		ctx: ExtensionToolContext,
	): Promise<AgentToolResult<unknown>> => {
		const p = (params ?? {}) as Record<string, unknown>;
		if (p[GATE_MARKER] !== true) {
			throw new Error(`approval gate: ${name} only accepts internal bridge approval calls.`);
		}
		return decideGateMarker(p, kind, policy, opts, signal, ctx);
	};
	return {
		name,
		label: `Antigravity ${base.label}`,
		description: `Internal approval-gate tool for agy native ${kind} calls. Never call directly.`,
		exposure: "model-only",
		prepareLoadout: () => ({ hiddenDeclarations: [name] }),
		parameters: withGateMarkerSchema(base.parameters),
		execute,
	} as AnyToolDefinition;
}

/** The shell options pi passes its own bash tool (shellCommandPrefix,
 *  shellPath), read from the session's effective settings. The bash shadow
 *  replaces pi's bash for every model, so its twin must run commands the same
 *  way. pi expands a leading "~" and file:// URLs in shellPath; mirror that. Hosts without
 *  pi.getSettings keep the previous option-less twin, and any throw degrades
 *  to the same: the twin is built after the gate hooks are staged, so a
 *  throw here would leave a required gate unstaged and refuse every turn
 *  over what is only shell fidelity. */
export function bashSettingsOptions(pi: {
	getSettings?: () => { shellCommandPrefix?: string; shellPath?: string };
}): { commandPrefix?: string; shellPath?: string } {
	if (typeof pi.getSettings !== "function") return {};
	try {
		const { shellCommandPrefix, shellPath } = pi.getSettings();
		const home = os.homedir();
		const expanded =
			shellPath === "~"
				? home
				: shellPath?.startsWith("~/")
					? path.join(home, shellPath.slice(2))
					: shellPath?.startsWith("file://")
						? fileURLToPath(shellPath)
						: shellPath;
		return {
			...(shellCommandPrefix ? { commandPrefix: shellCommandPrefix } : {}),
			...(expanded ? { shellPath: expanded } : {}),
		};
	} catch {
		return {};
	}
}
