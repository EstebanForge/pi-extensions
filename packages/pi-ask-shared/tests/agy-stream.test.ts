// Reader for agy -p --output-format stream-json NDJSON (issue #85).
// Shapes come from a live agy 1.6.4 probe (2026-12-25): conversation_id sits
// at the TOP LEVEL of the init line, agent_response text arrives as
// text_delta chunks, and result carries the full response + status.
import { describe, expect, it } from "vitest";
import { createAgyStreamReader } from "../src/agy-stream.ts";

const ID = "88014f4a-78ec-4bb3-995d-6e0627cc5491";
const line = (obj: unknown) => JSON.stringify(obj) + "\n";
const init = (id = ID) => line({ event: "init", conversation_id: id, init: { model: "gemini-helium", cwd: "/w" } });
const delta = (text: string) =>
	line({ event: "step_update", step_update: { conversation_id: ID, step_type: "agent_response", state: "ACTIVE", text_delta: text } });
const result = (response: string, status = "SUCCESS", id = ID) =>
	line({ event: "result", result: { conversation_id: id, status, response } });

describe("createAgyStreamReader", () => {
	it("reads the top-level init conversation_id and the full result response", () => {
		const r = createAgyStreamReader();
		r.push(init() + delta("PROBE_OK") + delta("\n") + result("PROBE_OK\n"));
		r.end();
		expect(r.state.conversationId).toBe(ID);
		expect(r.state.partialText).toBe("PROBE_OK\n");
		expect(r.state.answerText).toBe("PROBE_OK\n");
		expect(r.state.resultStatus).toBe("SUCCESS");
		expect(r.state.sawResult).toBe(true);
	});

	it("accepts the nested init.conversation_id spelling", () => {
		const r = createAgyStreamReader();
		r.push(line({ event: "init", init: { conversation_id: "nested-id" } }));
		r.end();
		expect(r.state.conversationId).toBe("nested-id");
	});

	it("handles lines split across chunks, CRLF, and noise lines", () => {
		const r = createAgyStreamReader();
		const payload = "not json\n" + init() + "[]\n" + delta("hel") + delta("lo") + result("hello");
		for (let i = 0; i < payload.length; i += 7) r.push(payload.slice(i, i + 7));
		r.end();
		expect(r.state.conversationId).toBe(ID);
		expect(r.state.answerText).toBe("hello");
	});

	it("flushes a trailing unterminated line on end()", () => {
		const r = createAgyStreamReader();
		r.push(init().trimEnd() + "\n" + JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "tail" } }));
		expect(r.state.sawResult).toBe(false);
		r.end();
		expect(r.state.sawResult).toBe(true);
		expect(r.state.answerText).toBe("tail");
	});

	it("falls back to accumulated deltas when result has no response", () => {
		const r = createAgyStreamReader();
		r.push(init() + delta("partial ") + delta("answer") + line({ event: "result", result: { status: "SUCCESS" } }));
		r.end();
		expect(r.state.answerText).toBe("partial answer");
	});

	it("captures a non-success result status and error", () => {
		const r = createAgyStreamReader();
		r.push(init() + line({ event: "result", result: { status: "ERROR", error: "permission denied" } }));
		r.end();
		expect(r.state.resultStatus).toBe("ERROR");
		expect(r.state.resultError).toBe("permission denied");
	});

	it("leaves conversationId undefined when agy reports none", () => {
		const r = createAgyStreamReader();
		r.push(line({ event: "result", result: { status: "SUCCESS", response: "no id here" } }));
		r.end();
		expect(r.state.conversationId).toBeUndefined();
		expect(r.state.answerText).toBe("no id here");
	});

	it("stays linear over a stream larger than 1MB", () => {
		const r = createAgyStreamReader();
		r.push(init());
		const chunk = delta("x".repeat(1000));
		for (let i = 0; i < 1200; i++) r.push(chunk);
		r.push(result("done"));
		r.end();
		expect(r.state.conversationId).toBe(ID);
		expect(r.state.answerText).toBe("done");
		expect(r.state.partialText.length).toBe(1_200_000);
	});
});
