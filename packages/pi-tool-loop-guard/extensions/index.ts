/**
 * pi-tool-loop-guard — nudge the model out of identical tool-call loops.
 *
 * The reminder rides on the tool result itself, so only the uncached tail of
 * the request changes and the provider prefix cache stays warm.
 */
import type { ExtensionAPI, ToolResultEventResult } from "@earendil-works/pi-coding-agent";

/** Consecutive identical calls that trigger a reminder. */
export const THRESHOLDS = [3, 5, 8] as const;

/** Bookkeeping tools that must not hide a loop between repeated real calls. */
export const EXCLUDED_TOOLS: ReadonlySet<string> = new Set(["todo"]);

/** Tools that observe changing state; a successful call ends the chain. */
export const RESTART_TOOLS: ReadonlySet<string> = new Set(["ask_user_question"]);

/** Maximum canonical-argument characters quoted in the detailed reminder. */
export const ARGUMENTS_PREVIEW_CHARS = 500;

export const GENTLE_REMINDER =
	"You are repeating the exact same tool call with identical arguments. " +
	"Carefully analyze the previous result before calling again: if the task is " +
	"not complete, try a different approach or different arguments instead of " +
	"repeating the call.";

export function detailedReminder(toolName: string, count: number, canonicalArguments: string): string {
	return (
		"Repeated tool call detected:\n" +
		`- tool: ${toolName}\n` +
		`- consecutive_calls: ${count}\n` +
		`- arguments: ${canonicalArguments}\n` +
		"The repeated calls are not making progress. Do not call this tool with " +
		"these exact arguments again. Inspect the latest result and choose a " +
		"different action, different arguments, or finish the task if enough " +
		"evidence has been gathered."
	);
}

export function sortJsonValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortJsonValue);
	if (value !== null && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const sorted: Record<string, unknown> = {};
		for (const key of Object.keys(record).sort()) sorted[key] = sortJsonValue(record[key]);
		return sorted;
	}
	return value;
}

export function canonicalize(argumentsValue: unknown): string {
	return JSON.stringify(sortJsonValue(argumentsValue)) ?? "null";
}

export function previewArguments(canonical: string, cap = ARGUMENTS_PREVIEW_CHARS): string {
	if (canonical.length <= cap) return canonical;
	return `${canonical.slice(0, cap)}... (+${canonical.length - cap} more chars)`;
}

export default function (pi: ExtensionAPI): void {
	let chain: { key: string; count: number } | undefined;
	const reset = () => {
		chain = undefined;
	};

	pi.on("before_agent_start", (event) => {
		if (event.messageType === "user") reset();
	});

	pi.on("session_start", () => reset());

	pi.on("tool_result", (event): ToolResultEventResult | undefined => {
		if (event.parentToolCallId) return undefined;
		if (EXCLUDED_TOOLS.has(event.toolName)) return undefined;
		if (!event.isError && RESTART_TOOLS.has(event.toolName)) {
			reset();
			return undefined;
		}

		const canonical = canonicalize(event.input);
		const key = JSON.stringify([event.toolName, canonical]);
		const count = chain?.key === key ? chain.count + 1 : 1;
		chain = { key, count };
		if (!(THRESHOLDS as readonly number[]).includes(count)) return undefined;

		const text = count === THRESHOLDS[0]
			? GENTLE_REMINDER
			: detailedReminder(event.toolName, count, previewArguments(canonical));
		const reminder = `<system-reminder>\n${text}\n</system-reminder>`;
		return {
			content: [...event.content, { type: "text", text: reminder }],
			...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
		};
	});
}
