// ACP `session/update` payload → DriverActivity mapping + stopReason mapping.
//
// Pure functions, no I/O: unit-tested against the captured probe transcripts
// (probe-logs/acp-traffic-run5.jsonl, run6-restart-load-tools.jsonl).
//
// Shapes verified against native agy ACP and captured legacy frames:
//   session/update params = { sessionId, update: { sessionUpdate: <discriminator>, ... } }
//   - agent_message_chunk  { content: { type: "text", text } }         (pure deltas)
//   - agent_thought_chunk  { content: { type: "text", text } }          (thought TEXT)
//   - user_message_chunk   { content: { type: "text", text } }          (load replay only)
//   - tool_call            { toolCallId, title, kind, status, content?, locations?, rawInput? }
//   - tool_call_update     { toolCallId, status: completed|failed, rawOutput? }
//   - plan                 { entries: [...] }
//   - available_commands_update { availableCommands: [...] }
// Exact turn usage is read from PromptResponse by the connection.

import { StreamSanitizer, sanitizeSystemMessage } from "../stream-sanitizer.ts";

export { StreamSanitizer, sanitizeSystemMessage };

/** Map one `update` object to a driver-level event, or null when the update
 *  carries nothing the driver consumes (plan/commands are doctor/phase-2
 *  material; user_message_chunk is load replay and must never reach pi as
 *  live text). */
/** Native edit diff carried in tool_call content[] (run 6: edits arrive AS
 *  DIFFS: {type:"diff", path, newText, optional oldText}). The provider
 *  formats it in memory — no git subprocess needed on the ACP engine. */
export interface AcpEditDiff {
	path: string;
	oldText?: string;
	newText: string;
}

export type MappedUpdate =
	| { kind: "text"; delta: string }
	| { kind: "thought"; delta: string }
	| { kind: "usage"; used: number }
	| { kind: "tool_start"; toolCallId: string; name: string; args: Record<string, unknown>; diff?: AcpEditDiff; mcpServer?: string }
	| { kind: "tool_done"; toolCallId: string; output?: string; exitCode?: number; diff?: AcpEditDiff; mcpServer?: string }
	| { kind: "tool_error"; toolCallId: string; message: string; exitCode?: number; mcpServer?: string }
	| { kind: "replay_user" }
	| null;

export function mapUpdate(update: unknown): MappedUpdate {
	if (typeof update !== "object" || update === null) return null;
	const u = update as Record<string, unknown>;
	const kind = u.sessionUpdate;
	if (typeof kind !== "string") return null;
	switch (kind) {
		case "agent_message_chunk":
			return { kind: "text", delta: chunkText(u.content) };
		case "agent_thought_chunk":
			return { kind: "thought", delta: chunkText(u.content) };
		case "user_message_chunk":
			return { kind: "replay_user" };
		case "usage_update": {
			// Context-window occupancy after one inference. Absent on native agy
			// 1.5.4 (probe 2026-11-10); other ACP runtimes send it per inference.
			const used = u.used;
			return typeof used === "number" && Number.isSafeInteger(used) && used > 0
				? { kind: "usage", used }
				: null;
		}
		case "tool_call": {
			const id = stringField(u.toolCallId);
			if (!id) return null;
			const nativeMcp = nativeMcpTool(u);
			const lean = leanMcpTool(u);
			return {
				kind: "tool_start",
				toolCallId: id,
				name: metaToolName(u._meta) ?? lean?.name ?? nativeMcp?.name ?? stringField(u.name) ?? toolName(u.title, u.kind),
				args: lean?.args ?? rawArguments(u.rawInput ?? u.args),
				mcpServer: stringField(recordField(recordField(u._meta).mcp).server) ?? lean?.server ?? nativeMcp?.server,
				// Edits carry their native diff HERE, on the pending tool_call
				// frame (run 6:10) — the completed update carries only display
				// text. contentDiff on the update stays as a future-build
				// fallback.
				diff: contentDiff(u.content),
			};
		}
		case "tool_call_update": {
			const id = stringField(u.toolCallId);
			if (!id) return null;
			if (u.status === "failed") {
				// Legacy approved-echo: after an allow, the APPROVED call
				// id reports failed with this sentinel while the real work runs
				// under a different id that reports its own lifecycle. Track
				// effects, not ids: drop the echo instead of rendering a bogus
				// failure next to a successful edit.
				const raw = acpRawOutputText(u.rawOutput);
				if (raw?.includes("approved but never executed")) return null;
				const exitCode = acpRawOutputExitCode(u.rawOutput);
				const mcpServer = stringField(recordField(recordField(u._meta).mcp).server) ?? leanMcpTool(u)?.server ?? nativeMcpTool(u)?.server;
				const message = contentText(u.content) ?? raw ?? (exitCode !== undefined ? `Command exited with code ${exitCode}.` : "tool failed");
				return {
					kind: "tool_error",
					toolCallId: id,
					message,
					...(exitCode !== undefined ? { exitCode } : {}),
					...(mcpServer ? { mcpServer } : {}),
				};
			}
			if (u.status === "completed") {
				// content[] first (edits carry their diff there); rawOutput alone is
				// often just the server's display title, not the result (probe
				// 2026-09-03: completed MCP call, rawOutput "Call bridge_echo").
				const diff = contentDiff(u.content);
				const exitCode = acpRawOutputExitCode(u.rawOutput);
				const mcpServer = stringField(recordField(recordField(u._meta).mcp).server) ?? leanMcpTool(u)?.server ?? nativeMcpTool(u)?.server;
				return {
					kind: "tool_done",
					toolCallId: id,
					output: contentText(u.content) ?? acpRawOutputText(u.rawOutput),
					...(exitCode !== undefined ? { exitCode } : {}),
					...(mcpServer ? { mcpServer } : {}),
					...(diff ? { diff } : {}),
				};
			}
			return null; // in_progress or unknown status: nothing to render yet
		}
		default:
			// plan / available_commands_update / current_mode_update: consumed by
			// the driver snapshot / future phases, not mapped to activities.
			return null;
	}
}

/** MCP tools wrap their args in an `arguments` envelope
 *  ({arguments:{...}}); native tools carry them directly (probe 2026-09-03:
 *  bridge_echo rawInput {arguments:{text}}, edit_file rawInput {file_path}). */
function rawArguments(rawInput: unknown): Record<string, unknown> {
	const rec = recordField(rawInput);
	const args = rec.arguments;
	return typeof args === "object" && args !== null && !Array.isArray(args)
		? (args as Record<string, unknown>)
		: rec;
}

/** Only our known server prefix is unambiguous without _meta. */
function nativeMcpTool(update: Record<string, unknown>): { name: string; server: string } | undefined {
	const match = /^mcp_(pi-bridge(?:-\d+)?)_(.+)$/.exec(stringField(update.name) ?? "");
	return match ? { server: match[1]!, name: match[2]! } : undefined;
}

/** Lean-agent frames (excludeDefaultComponents agents): the pi-bridge tool is
 *  the generic call_mcp_tool wrapper (the lean agent's only declared native
 *  tool is read_file, issue #89) and the real call hides in
 *  rawInput {ServerName, ToolName, Arguments} — no _meta.mcp, no
 *  mcp_<server>_<tool> name. Without this unwrap the pi-bridge display
 *  filter, poll folding and round-trip tracking all miss the call
 *  (live-captured fixture, agy 1.5.22, 2026-12-02). */
function leanMcpTool(update: Record<string, unknown>): { server: string; name: string; args: Record<string, unknown> } | undefined {
	if (stringField(update.name) !== "call_mcp_tool") return undefined;
	const raw = recordField(update.rawInput);
	const server = stringField(raw.ServerName);
	const name = stringField(raw.ToolName);
	if (!server || !name) return undefined;
	return { server, name, args: recordField(raw.Arguments) };
}

/** Clean tool name for MCP tools: the title is "<server>_<tool>" (e.g.
 *  "pi-bridge_bridge_echo") and the real name hides in _meta.mcp.tool. */
function metaToolName(meta: unknown): string | undefined {
	const mcp = recordField(recordField(meta).mcp);
	const tool = mcp.tool;
	return typeof tool === "string" && tool.length > 0 ? tool : undefined;
}

/** First diff entry of a completed tool call: edits carry their native diff
 *  in content[] as {type:"diff", path, newText, optional oldText} (run 6). */
function contentDiff(content: unknown): AcpEditDiff | undefined {
	if (!Array.isArray(content)) return undefined;
	for (const entry of content) {
		const e = recordField(entry);
		if (e.type !== "diff") continue;
		const path = stringField(e.path);
		const newText = stringField(e.newText);
		if (!path || newText === undefined) continue;
		const oldText = stringField(e.oldText);
		return oldText !== undefined ? { path, oldText, newText } : { path, newText };
	}
	return undefined;
}

/** Display text of a completed tool call. content[] entries wrap their
 *  payload ({type:"content", content:{type:"text", text}}); diff entries
 *  carry no text and are skipped. */
function contentText(content: unknown): string | undefined {
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const entry of content) {
		const inner = recordField(recordField(entry).content ?? entry);
		if (typeof inner.text === "string" && inner.text.length > 0) parts.push(inner.text);
	}
	return parts.length > 0 ? parts.join("\n") : undefined;
}

/** Text from rawOutput: either a plain string or the run_command result
 *  object ({output, exit_code}) captured in probe-logs/acp-usage-traffic.jsonl. */
function acpRawOutputText(rawOutput: unknown): string | undefined {
	const direct = stringField(rawOutput);
	if (direct) return direct;
	const rec = recordField(rawOutput);
	return stringField(rec.output) ?? stringField(rec.text);
}

function acpRawOutputExitCode(rawOutput: unknown): number | undefined {
	const rec = recordField(rawOutput);
	return typeof rec.exit_code === "number" && Number.isFinite(rec.exit_code) ? rec.exit_code : undefined;
}

/** Extract the text of a content block ({type:"text", text}). */
function chunkText(content: unknown): string {
	if (typeof content === "object" && content !== null) {
		const c = content as Record<string, unknown>;
		if (typeof c.text === "string") return c.text;
	}
	return "";
}

function stringField(v: unknown): string | undefined {
	return typeof v === "string" && v.length > 0 ? v : undefined;
}

function recordField(v: unknown): Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: {};
}

/** Derive a tool name from the title ("Run create_file?", "Running edit_file")
 *  with the kind as fallback. Titles observed live: "Run create_file?",
 *  "Running edit_file", "Running view_file". */
export function toolName(title: unknown, kind: unknown): string {
	if (typeof title === "string") {
		const m = /(?:Run|Running)\s+([A-Za-z_][\w.]*)/i.exec(title);
		if (m) return m[1] as string;
	}
	return typeof kind === "string" && kind.length > 0 ? kind : "tool";
}

/** Map a `session/prompt` result stopReason to a TurnOutcome shape.
 *  Verified live: `end_turn`. Schema enumerates cancelled / max_tokens /
 *  max_turn_requests / refusal. Native cancellation returns `cancelled`. */
export function mapStopReason(stopReason: unknown): {
	status: "OK" | "ERROR";
	aborted: boolean;
	error?: string;
} {
	switch (stopReason) {
		case "end_turn":
			return { status: "OK", aborted: false };
		case "cancelled":
			return { status: "OK", aborted: true };
		case "max_tokens":
			return { status: "OK", aborted: false, error: "ACP: response hit the token cap" };
		case "refusal":
			return { status: "ERROR", aborted: false, error: "ACP: the model refused the request" };
		case "max_turn_requests":
			return { status: "ERROR", aborted: false, error: "ACP: turn exceeded the request limit" };
		default:
			return { status: "OK", aborted: false };
	}
}

/** Stop reasons the ACP spec defines. Anything else hitting mapStopReason's
 *  default (OK) is server drift; the driver logs it (issue #18 F4: agy sent
 *  the stream-json-style "stop"). */
export const KNOWN_STOP_REASONS: ReadonlySet<string> = new Set([
	"end_turn",
	"cancelled",
	"max_tokens",
	"refusal",
	"max_turn_requests",
]);

/** Defensive accumulation with the cumulative-resend port. Native agy streams
 *  deltas, so on
 *  a compliant server the resend branch stays inert; it exists because the
 *  same backend's private protocol exhibited exactly this failure mode.
 *
 *  Two guards keep a misflip from corrupting the rest of the turn:
 *  - the flip requires the accumulated text to be at least FLIP_MIN_CHARS,
 *    because short prefixes ("**", "\n", "#") are trivially extended by
 *    ordinary markdown deltas;
 *  - in cumulative mode, a frame that no longer extends the accumulator is
 *    evidence of a misflip: fall back to append mode instead of slicing. */
const FLIP_MIN_CHARS = 32;

export class TextAccumulator {
	#rawAcc = "";
	#sanitizedAcc = "";
	#cumulative: boolean | undefined;
	#sanitizer = new StreamSanitizer();

	/** Returns the delta to emit, or null when nothing new should be emitted. */
	append(delta: string): string | null {
		let rawEmit: string | null = null;
		if (this.#cumulative === undefined) this.#cumulative = false;
		else if (
			!this.#cumulative &&
			this.#rawAcc.length >= FLIP_MIN_CHARS &&
			delta.length > this.#rawAcc.length &&
			delta.startsWith(this.#rawAcc)
		) {
			this.#cumulative = true;
		}
		if (this.#cumulative) {
			if (!delta.startsWith(this.#rawAcc)) {
				// Misflip evidence: back to deltas.
				this.#cumulative = false;
				this.#rawAcc += delta;
				rawEmit = delta;
			} else if (delta.length <= this.#rawAcc.length) {
				return null; // duplicate frame
			} else {
				rawEmit = delta.slice(this.#rawAcc.length);
				this.#rawAcc = delta;
			}
		} else {
			this.#rawAcc += delta;
			rawEmit = delta;
		}

		if (rawEmit === null) return null;
		const sanitized = this.#sanitizer.push(rawEmit);
		if (sanitized.length > 0) {
			this.#sanitizedAcc += sanitized;
			return sanitized;
		}
		return null;
	}

	flush(): string | null {
		const flushed = this.#sanitizer.flush();
		if (flushed.length > 0) {
			this.#sanitizedAcc += flushed;
			return flushed;
		}
		return null;
	}

	get text(): string {
		return this.#sanitizedAcc;
	}
}

const USAGE_KEY = /usage|tokens?/i;

/** Gate B watch: true when a server payload carries usage/token fields.
 *  Key-name based so future shapes (usage blocks, _meta.tokenCount, top-level
 *  token totals) all trip it. String values are exempt so auth-style "token"
 *  args inside tool-call frames cannot false-positive the latch; depth-capped
 *  so the walk stays cheap on every frame until it latches. */
export function frameCarriesUsage(value: unknown, depth = 0): boolean {
	if (depth > 8 || typeof value !== "object" || value === null) return false;
	if (Array.isArray(value)) return value.some((v) => frameCarriesUsage(v, depth + 1));
	for (const [key, v] of Object.entries(value)) {
		if (USAGE_KEY.test(key) && (typeof v === "number" || typeof v === "object")) return true;
		if (frameCarriesUsage(v, depth + 1)) return true;
	}
	return false;
}
