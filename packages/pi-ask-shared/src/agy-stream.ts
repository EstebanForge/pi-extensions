// Incremental NDJSON reader for `agy -p --output-format stream-json`
// (issue #85). agy reports its own conversation id in the init event, so
// callers never guess one from the conversations directory (two concurrent
// runs could bind each other's id that way).
//
// Live shape (agy 1.6.4, probed 2026-12-25):
//   {"event":"init","conversation_id":"<uuid>","init":{...}}
//   {"event":"step_update","step_update":{"step_type":"agent_response",
//     "text_delta":"..."}}
//   {"event":"result","result":{"conversation_id":"<uuid>","status":"SUCCESS",
//     "response":"<full answer>",...}}
// `conversation_id` sits at the top level of the init line, NOT inside the
// init object; both spellings are accepted. Noise lines (non-JSON, unknown
// events) are ignored so a future agy release degrades instead of crashing.

export interface AgyStreamState {
	/** Conversation id reported by agy (init/step/result); undefined when absent. */
	conversationId?: string;
	/** Terminal result status (e.g. SUCCESS, ERROR); undefined until result. */
	resultStatus?: string;
	resultError?: string;
	/** Final answer: result.response when present, else accumulated deltas. */
	answerText: string;
	/** Live accumulated agent_response text (progress tail, partial on abort). */
	partialText: string;
	/** True once a result event was parsed. */
	sawResult: boolean;
}

export interface AgyStreamReader {
	/** Feed one stdout chunk (lines may split across chunks). */
	push(chunk: string): void;
	/** Flush a trailing unterminated line at process end. */
	end(): void;
	readonly state: AgyStreamState;
}

function str(v: unknown): string | undefined {
	return typeof v === "string" ? v : undefined;
}

export function createAgyStreamReader(): AgyStreamReader {
	const state: AgyStreamState = { answerText: "", partialText: "", sawResult: false };
	let buffer = "";

	const setConversationId = (id: string | undefined): void => {
		if (id && !state.conversationId) state.conversationId = id;
	};

	const handleStep = (s: Record<string, unknown>): void => {
		setConversationId(str(s.conversation_id));
		if (s.step_type !== "agent_response") return;
		const delta = str(s.text_delta) ?? str(s.response_text) ?? "";
		if (delta) state.partialText += delta;
	};

	const handleResult = (r: Record<string, unknown>): void => {
		state.sawResult = true;
		const id = str(r.conversation_id);
		if (id) state.conversationId = id;
		const status = str(r.status);
		if (status !== undefined) state.resultStatus = status;
		const error = str(r.error);
		if (error !== undefined) state.resultError = error;
		const response = str(r.response);
		state.answerText = response !== undefined ? response : state.partialText;
	};

	const handleLine = (line: string): void => {
		const trimmed = line.trim();
		if (!trimmed) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			return; // noise line
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
		const rec = parsed as Record<string, unknown>;
		const event = str(rec.event);
		if (event === "init") {
			setConversationId(str(rec.conversation_id) ?? str((rec.init as Record<string, unknown> | undefined)?.conversation_id));
			return;
		}
		if (event === "step_update") {
			const step = rec.step_update;
			if (typeof step === "object" && step !== null) handleStep(step as Record<string, unknown>);
			return;
		}
		if (event === "result") {
			const result = rec.result;
			if (typeof result === "object" && result !== null) handleResult(result as Record<string, unknown>);
			return;
		}
		// Tolerate top-level shorthand (older builds put the payload at the root).
		if (typeof rec.step_type === "string") {
			handleStep(rec);
			return;
		}
		if (typeof rec.status === "string") handleResult(rec);
	};

	return {
		push(chunk: string): void {
			buffer += chunk;
			let idx: number;
			while ((idx = buffer.indexOf("\n")) !== -1) {
				const line = buffer.slice(0, idx);
				buffer = buffer.slice(idx + 1);
				handleLine(line);
			}
		},
		end(): void {
			if (buffer.trim()) handleLine(buffer);
			buffer = "";
		},
		state,
	};
}
