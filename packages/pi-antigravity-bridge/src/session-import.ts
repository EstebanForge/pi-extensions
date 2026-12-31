// Convert ACP session/load replay updates into pi transcript messages.
// Only the documented session/update stream is read; no local agy files.

import type {
	AssistantMessage,
	ImageContent,
	Message,
	TextContent,
	ThinkingContent,
	ToolCall,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@earendil-works/pi-ai";
import {
	DIGEST_PREAMBLE,
	SYSTEM_PROMPT_DELTA_PREAMBLE,
	SYSTEM_PROMPT_END,
	SYSTEM_PROMPT_PREAMBLE,
	SYSTEM_PROMPT_UPDATE_PREAMBLE,
} from "./provider.ts";

type Field = Record<string, unknown>;
type UserPart = TextContent | ImageContent;
type AssistantPart = TextContent | ThinkingContent | ToolCall;

const MAX_REPLAY_IMAGE_CHARS = 8 * 1024 * 1024;
const PROMPT_SEPARATOR = "\n\n---\n\n";

interface PendingToolResult {
	toolName: string;
	content: (TextContent | ImageContent)[];
	isError: boolean;
	message?: ToolResultMessage;
}

function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function asRecord(value: unknown): Field | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Field)
		: undefined;
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function toolNameFrom(title: unknown, kind: unknown): string {
	if (typeof title === "string") {
		const match = /(?:Run|Running)\s+([A-Za-z_][\w.]*)/i.exec(title);
		if (match) return match[1] as string;
	}
	return typeof kind === "string" && kind.length > 0 ? kind : "tool";
}

function imagePart(content: Field): ImageContent | undefined {
	if (content.type !== "image") return undefined;
	const data = stringField(content.data);
	const mimeType = stringField(content.mimeType);
	if (!data || !mimeType || data.length > MAX_REPLAY_IMAGE_CHARS) return undefined;
	return { type: "image", data, mimeType };
}

function imageOrOmitted(content: Field): TextContent | ImageContent | undefined {
	const image = imagePart(content);
	if (image) return image;
	if (content.type === "image") return { type: "text", text: "[image omitted: exceeds replay size limit]" };
	return undefined;
}

function rawOutputText(value: unknown): string | undefined {
	if (typeof value === "string") return value.trim().length > 0 ? value : undefined;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	if (value && typeof value === "object") {
		try {
			const serialized = JSON.stringify(value);
			return serialized && serialized.length > 0 ? serialized : undefined;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** Strip bridge prompt scaffolding (system prompt block, digest block) from a
 *  replayed user message that originally came from pi. */
export function stripBridgeScaffolding(text: string): string {
	let out = text;
	for (let i = 0; i < 4; i++) {
		if (
			out.startsWith(SYSTEM_PROMPT_PREAMBLE) ||
			out.startsWith(SYSTEM_PROMPT_UPDATE_PREAMBLE) ||
			out.startsWith(SYSTEM_PROMPT_DELTA_PREAMBLE)
		) {
			const end = out.indexOf(SYSTEM_PROMPT_END);
			if (end < 0) break;
			out = out.slice(end + SYSTEM_PROMPT_END.length);
			out = out.startsWith(PROMPT_SEPARATOR) ? out.slice(PROMPT_SEPARATOR.length) : out.replace(/^\n+/, "");
			continue;
		}
		if (out.startsWith(DIGEST_PREAMBLE)) {
			const sep = out.indexOf(PROMPT_SEPARATOR);
			out = sep >= 0 ? out.slice(sep + PROMPT_SEPARATOR.length) : "";
			continue;
		}
		break;
	}
	return out;
}

function toolResultParts(content: unknown): (TextContent | ImageContent)[] {
	if (!Array.isArray(content)) return [];
	const parts: (TextContent | ImageContent)[] = [];
	for (const item of content) {
		const entry = asRecord(item);
		if (!entry) continue;
		if (entry.type === "content") {
			const inner = asRecord(entry.content);
			if (!inner) continue;
			if (inner.type === "text" && typeof inner.text === "string") parts.push({ type: "text", text: inner.text });
			else {
				const image = imageOrOmitted(inner);
				if (image) parts.push(image);
			}
		} else if (entry.type === "diff") {
			const path = stringField(entry.path);
			if (path) parts.push({ type: "text", text: `Updated ${path}` });
		} else if (entry.type === "text" && typeof entry.text === "string") {
			parts.push({ type: "text", text: entry.text });
		} else {
			const image = imageOrOmitted(entry);
			if (image) parts.push(image);
		}
	}
	return parts;
}

function resultPlaceholder(isError: boolean): TextContent[] {
	return [{ type: "text", text: isError ? "(failed)" : "(completed)" }];
}

export class SessionReplayImporter {
	#messages: Message[] = [];
	#userParts: UserPart[] = [];
	#assistantParts: AssistantPart[] = [];
	#pendingToolCalls: string[] = [];
	#toolResults = new Map<string, PendingToolResult>();
	#seenToolCallIds = new Set<string>();
	#toolSeq = 0;
	#timestamp: number;
	#tick = 0;

	constructor(options: { timestamp?: number } = {}) {
		this.#timestamp =
			typeof options.timestamp === "number" && Number.isFinite(options.timestamp) ? options.timestamp : Date.now();
	}

	#ts(): number {
		return this.#timestamp + this.#tick++;
	}

	#flushUser(): void {
		if (this.#userParts.length === 0) return;
		const firstText = this.#userParts.findIndex((part) => part.type === "text");
		if (firstText >= 0) {
			const part = this.#userParts[firstText] as TextContent;
			part.text = stripBridgeScaffolding(part.text);
			if (part.text.length === 0) this.#userParts.splice(firstText, 1);
		}
		if (this.#userParts.length === 0) return;
		const message: UserMessage = {
			role: "user",
			content: this.#userParts,
			timestamp: this.#ts(),
		};
		this.#messages.push(message);
		this.#userParts = [];
	}

	#flushAssistant(stopReason: "stop" | "toolUse", model: string, sessionId: string): void {
		if (this.#assistantParts.length === 0) return;
		const message: AssistantMessage = {
			role: "assistant",
			content: this.#assistantParts,
			api: "agy-bridge",
			provider: "antigravity",
			model,
			responseId: sessionId,
			usage: zeroUsage(),
			stopReason,
			timestamp: this.#ts(),
		};
		this.#messages.push(message);
		this.#assistantParts = [];
		const pending = this.#pendingToolCalls;
		this.#pendingToolCalls = [];
		for (const callId of pending) {
			const result = this.#toolResults.get(callId);
			const isError = result?.isError ?? false;
			const toolResult: ToolResultMessage = {
				role: "toolResult",
				toolCallId: callId,
				toolName: result?.toolName ?? "antigravity",
				content: result && result.content.length > 0 ? result.content : resultPlaceholder(isError),
				isError,
				timestamp: this.#ts(),
			};
			this.#messages.push(toolResult);
			if (result) result.message = toolResult;
		}
	}

	push(update: unknown, context: { model?: string; sessionId?: string } = {}): void {
		const u = asRecord(update);
		if (!u) return;
		const model = context.model ?? "gemini-4-neon";
		const sessionId = context.sessionId ?? "imported";
		const kind = u.sessionUpdate;
		if (kind === "user_message_chunk") {
			this.#flushAssistant(this.#pendingToolCalls.length > 0 ? "toolUse" : "stop", model, sessionId);
			const content = asRecord(u.content);
			if (!content) return;
			if (content.type === "text" && typeof content.text === "string") {
				const last = this.#userParts[this.#userParts.length - 1];
				if (last?.type === "text") last.text += content.text;
				else this.#userParts.push({ type: "text", text: content.text });
			} else {
				const image = imageOrOmitted(content);
				if (image) this.#userParts.push(image);
			}
			return;
		}
		if (kind === "agent_thought_chunk") {
			this.#flushUser();
			if (this.#pendingToolCalls.length > 0) this.#flushAssistant("toolUse", model, sessionId);
			const content = asRecord(u.content);
			if (!content || content.type !== "text" || typeof content.text !== "string") return;
			const last = this.#assistantParts[this.#assistantParts.length - 1];
			if (last?.type === "thinking") last.thinking += content.text;
			else this.#assistantParts.push({ type: "thinking", thinking: content.text });
			return;
		}
		if (kind === "agent_message_chunk") {
			this.#flushUser();
			if (this.#pendingToolCalls.length > 0) this.#flushAssistant("toolUse", model, sessionId);
			const content = asRecord(u.content);
			if (!content || content.type !== "text" || typeof content.text !== "string") return;
			const last = this.#assistantParts[this.#assistantParts.length - 1];
			if (last?.type === "text") last.text += content.text;
			else this.#assistantParts.push({ type: "text", text: content.text });
			return;
		}
		if (kind === "tool_call") {
			this.#flushUser();
			const rawId = stringField(u.toolCallId);
			let id = rawId ?? `imported-tool-${++this.#toolSeq}`;
			if (rawId && this.#seenToolCallIds.has(id)) id = `${id}-${++this.#toolSeq}`;
			this.#seenToolCallIds.add(id);
			const args: Record<string, string> = {
				tool: toolNameFrom(u.title, u.kind),
				key: id,
			};
			this.#assistantParts.push({
				type: "toolCall",
				id,
				name: "antigravity",
				arguments: args,
			});
			this.#pendingToolCalls.push(id);
			const content = toolResultParts(u.content);
			const raw = rawOutputText(u.rawOutput);
			if (content.length === 0 && raw) content.push({ type: "text", text: raw });
			this.#toolResults.set(id, {
				toolName: "antigravity",
				content,
				isError: u.status === "failed",
			});
			return;
		}
		if (kind === "tool_call_update") {
			const id = stringField(u.toolCallId);
			if (!id) return;
			const result = this.#toolResults.get(id);
			if (!result) return;
			if (u.status === "failed") result.isError = true;
			const parts = toolResultParts(u.content);
			if (parts.length > 0) result.content = parts;
			else {
				const raw = rawOutputText(u.rawOutput);
				if (raw) result.content = [{ type: "text", text: raw }];
			}
			if (result.message) {
				result.message.isError = result.isError;
				result.message.content = result.content.length > 0 ? result.content : resultPlaceholder(result.isError);
			}
		}
	}

	finish(context: { model?: string; sessionId?: string } = {}): Message[] {
		const model = context.model ?? "gemini-4-neon";
		const sessionId = context.sessionId ?? "imported";
		this.#flushUser();
		this.#flushAssistant(this.#pendingToolCalls.length > 0 ? "toolUse" : "stop", model, sessionId);
		return this.#messages;
	}
}

export function convertReplayUpdates(
	updates: readonly unknown[],
	context: { model?: string; sessionId?: string; timestamp?: number } = {},
): Message[] {
	const importer = new SessionReplayImporter({ timestamp: context.timestamp });
	for (const update of updates) importer.push(update, context);
	return importer.finish(context);
}
