import { describe, expect, it } from "vitest";
import factory, {
	ARGUMENTS_PREVIEW_CHARS,
	canonicalize,
	detailedReminder,
	GENTLE_REMINDER,
	previewArguments,
	sortJsonValue,
} from "../extensions/index";

type Handler = (event: any, ctx?: any) => any;

function makePi() {
	const handlers = new Map<string, Handler>();
	const pi = {
		on(name: string, handler: Handler) {
			handlers.set(name, handler);
		},
	};
	factory(pi as never);
	return {
		call(name: string, event: any) {
			return handlers.get(name)?.(event);
		},
	};
}

function result(toolName: string, input: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
	return {
		type: "tool_result",
		toolCallId: `call-${Math.random()}`,
		toolName,
		input,
		content: [{ type: "text", text: "tool output" }],
		details: undefined,
		isError: false,
		...overrides,
	};
}

function reminderText(patch: { content?: Array<{ type: string; text?: string }> } | undefined): string | undefined {
	return patch?.content?.find((block) => block.type === "text" && block.text?.includes("<system-reminder>"))?.text;
}

describe("canonicalize", () => {
	it("sorts nested object keys and preserves array order", () => {
		expect(canonicalize({ b: { z: 1, a: 2 }, a: [2, 1] })).toBe('{"a":[2,1],"b":{"a":2,"z":1}}');
	});

	it("distinguishes different array order and values", () => {
		expect(canonicalize({ a: [1, 2] })).not.toBe(canonicalize({ a: [2, 1] }));
		expect(canonicalize({ a: 1 })).not.toBe(canonicalize({ a: "1" }));
	});

	it("handles null and primitives", () => {
		expect(sortJsonValue(null)).toBeNull();
		expect(canonicalize(undefined)).toBe("null");
	});
});

describe("previewArguments", () => {
	it("keeps short arguments unchanged", () => {
		expect(previewArguments('{"a":1}')).toBe('{"a":1}');
	});

	it("truncates long arguments and reports omitted characters", () => {
		const long = "x".repeat(ARGUMENTS_PREVIEW_CHARS + 10);
		expect(previewArguments(long)).toBe(`${"x".repeat(ARGUMENTS_PREVIEW_CHARS)}... (+10 more chars)`);
	});
});

describe("reminders", () => {
	it("first threshold is gentle, later thresholds name the tool and count", () => {
		const api = makePi();
		api.call("tool_result", result("read", { path: "a.ts" }));
		api.call("tool_result", result("read", { path: "a.ts" }));
		const third = reminderText(api.call("tool_result", result("read", { path: "a.ts" })));
		expect(third).toBe(`<system-reminder>\n${GENTLE_REMINDER}\n</system-reminder>`);
		expect(reminderText(api.call("tool_result", result("read", { path: "a.ts" })))).toBeUndefined();
	});

	it("fires at 3, 5, and 8 only", () => {
		const api = makePi();
		const reminders: number[] = [];
		for (let i = 1; i <= 9; i++) {
			const patch = api.call("tool_result", result("bash", { command: "ls" }));
			if (reminderText(patch)) reminders.push(i);
		}
		expect(reminders).toEqual([3, 5, 8]);
	});

	it("detailed reminder names tool, run length, and canonical arguments", () => {
		const api = makePi();
		let text: string | undefined;
		for (let i = 1; i <= 5; i++) {
			text = reminderText(api.call("tool_result", result("bash", { b: 2, a: 1 })));
		}
		expect(text).toContain(detailedReminder("bash", 5, '{"a":1,"b":2}'));
	});

	it("resets the count when arguments change", () => {
		const api = makePi();
		api.call("tool_result", result("read", { path: "a.ts" }));
		api.call("tool_result", result("read", { path: "a.ts" }));
		api.call("tool_result", result("read", { path: "b.ts" }));
		expect(reminderText(api.call("tool_result", result("read", { path: "b.ts" })))).toBeUndefined();
		expect(reminderText(api.call("tool_result", result("read", { path: "b.ts" })))).toContain(GENTLE_REMINDER);
	});

	it("treats todo calls as transparent", () => {
		const api = makePi();
		api.call("tool_result", result("bash", { command: "ls" }));
		api.call("tool_result", result("todo", { action: "list" }));
		api.call("tool_result", result("bash", { command: "ls" }));
		expect(reminderText(api.call("tool_result", result("bash", { command: "ls" })))).toContain(GENTLE_REMINDER);
	});

	it("ends the chain after a successful ask_user_question call", () => {
		const api = makePi();
		api.call("tool_result", result("read", { path: "a.ts" }));
		api.call("tool_result", result("read", { path: "a.ts" }));
		api.call("tool_result", result("ask_user_question", { questions: [] }));
		expect(reminderText(api.call("tool_result", result("read", { path: "a.ts" })))).toBeUndefined();
	});

	it("counts failed ask_user_question calls like any other call", () => {
		const api = makePi();
		api.call("tool_result", result("ask_user_question", { questions: [] }, { isError: true }));
		api.call("tool_result", result("ask_user_question", { questions: [] }, { isError: true }));
		expect(reminderText(api.call("tool_result", result("ask_user_question", { questions: [] }, { isError: true })))).toContain(GENTLE_REMINDER);
	});

	it("ignores nested tool calls", () => {
		const api = makePi();
		api.call("tool_result", result("read", { path: "a.ts" }));
		api.call("tool_result", result("read", { path: "a.ts" }));
		api.call("tool_result", result("read", { path: "a.ts" }, { parentToolCallId: "outer/1" }));
		api.call("tool_result", result("read", { path: "a.ts" }));
		expect(reminderText(api.call("tool_result", result("read", { path: "a.ts" })))).toBeUndefined();
	});

	it("resets on a new user message", () => {
		const api = makePi();
		api.call("tool_result", result("read", { path: "a.ts" }));
		api.call("tool_result", result("read", { path: "a.ts" }));
		api.call("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "next" });
		expect(reminderText(api.call("tool_result", result("read", { path: "a.ts" })))).toBeUndefined();
	});

	it("keeps original content and structured content", () => {
		const api = makePi();
		const structuredContent = { ok: true };
		api.call("tool_result", result("bash", { command: "ls" }));
		api.call("tool_result", result("bash", { command: "ls" }));
		const patch = api.call("tool_result", result("bash", { command: "ls" }, { structuredContent }));
		expect(patch?.content?.[0]).toEqual({ type: "text", text: "tool output" });
		expect(patch?.structuredContent).toEqual(structuredContent);
	});
});
