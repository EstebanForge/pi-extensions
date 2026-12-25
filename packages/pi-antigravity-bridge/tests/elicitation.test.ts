import { test } from "vitest";
import assert from "node:assert/strict";
import { parseElicitationRequest, questionChoices } from "../src/acp/elicitation.ts";
import { answerElicitationForm, type ElicitationUi } from "../src/elicitation-ui.ts";

function scriptedUi(script: { selects?: string[]; inputs?: string[] }): ElicitationUi & { notes: string[] } {
	const selects = [...(script.selects ?? [])];
	const inputs = [...(script.inputs ?? [])];
	const notes: string[] = [];
	return {
		notes,
		select: async () => selects.shift(),
		input: async () => inputs.shift(),
		notify: (message) => {
			notes.push(message);
		},
	};
}

test("parseElicitationRequest accepts form requests and rejects URL or missing schemas", () => {
	const form = parseElicitationRequest({
		sessionId: "s1",
		mode: "form",
		message: "Pick",
		requestedSchema: { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
	});
	assert.ok(form);
	assert.equal(form?.sessionId, "s1");
	assert.equal(form?.message, "Pick");
	assert.equal(parseElicitationRequest({ mode: "url", message: "x", requestedSchema: {} }), undefined);
	assert.equal(parseElicitationRequest({ mode: "form", message: "x" }), undefined);
	assert.equal(parseElicitationRequest({ mode: "form", message: "x", requestedSchema: { properties: [] } }), undefined);
	assert.equal(
		parseElicitationRequest({
			mode: "form",
			message: "x",
			requestedSchema: { type: "object", properties: { a: { type: "string" } }, required: ["missing"] },
		}),
		undefined,
	);
});

test("questionChoices reads booleans, enums and const variants", () => {
	assert.deepEqual(questionChoices({ type: "boolean" }), [
		{ value: true, label: "Yes" },
		{ value: false, label: "No" },
	]);
	assert.deepEqual(questionChoices({ type: "string", enum: ["red", "blue"] }), [
		{ value: "red", label: "red" },
		{ value: "blue", label: "blue" },
	]);
	assert.deepEqual(questionChoices({ oneOf: [{ const: "a", title: "Alpha" }, { const: "b" }] }), [
		{ value: "a", label: "Alpha" },
		{ value: "b", label: "b" },
	]);
	assert.equal(questionChoices({ type: "string" }), undefined);
});

test("answerElicitationForm accepts required choices and optional fields", async () => {
	const ui = scriptedUi({
		selects: ["2. blue", "Skip", "Submit answers"],
	});
	const result = await answerElicitationForm(
		{
			message: "Pick",
			requestedSchema: {
				type: "object",
				properties: {
					color: { type: "string", enum: ["red", "blue"], title: "Color" },
					confirm: { type: "boolean", title: "Confirm" },
				},
				required: ["color"],
			},
		},
		ui,
	);
	assert.deepEqual(result, { action: "accept", content: { color: "blue" } });
});

test("answerElicitationForm retries invalid numbers and handles cancellation", async () => {
	const ui = scriptedUi({
		selects: ["Submit answers"],
		inputs: ["not-a-number", "42"],
	});
	const result = await answerElicitationForm(
		{
			message: "Count",
			requestedSchema: {
				type: "object",
				properties: { count: { type: "number", title: "Count" } },
				required: ["count"],
			},
		},
		ui,
	);
	assert.deepEqual(result, { action: "accept", content: { count: 42 } });
	assert.equal(ui.notes.length, 1);

	const cancelUi = scriptedUi({ selects: undefined });
	const cancelled = await answerElicitationForm(
		{ message: "Pick", requestedSchema: { type: "object", properties: { a: { type: "string" } }, required: ["a"] } },
		cancelUi,
	);
	assert.deepEqual(cancelled, { action: "cancel" });
});

test("answerElicitationForm supports optional arrays and edit loop", async () => {
	const ui = scriptedUi({
		selects: [
			"[ ] 1. alpha",
			"Done",
			"Edit answers",
			"[ ] 2. beta",
			"Done",
			"Submit answers",
		],
	});
	const result = await answerElicitationForm(
		{
			message: "Tags",
			requestedSchema: {
				type: "object",
				properties: {
					tags: { type: "array", title: "Tags", items: { type: "string", enum: ["alpha", "beta"] } },
				},
				required: ["tags"],
			},
		},
		ui,
	);
	assert.deepEqual(result, { action: "accept", content: { tags: ["beta"] } });
});

test("answerElicitationForm cancels when aborted", async () => {
	const controller = new AbortController();
	controller.abort();
	const ui = scriptedUi({ selects: ["Submit answers"] });
	const result = await answerElicitationForm(
		{ message: "Pick", requestedSchema: { type: "object", properties: {}, required: [] } },
		ui,
		controller.signal,
	);
	assert.deepEqual(result, { action: "cancel" });
});

test("answerElicitationForm refuses an empty required array until one is picked", async () => {
	const ui = scriptedUi({
		selects: ["Done", "[ ] 1. alpha", "Done", "Submit answers"],
	});
	const result = await answerElicitationForm(
		{
			message: "Pick tags",
			requestedSchema: {
				type: "object",
				properties: {
					tags: { type: "array", title: "Tags", items: { type: "string", enum: ["alpha", "beta"] } },
				},
				required: ["tags"],
			},
		},
		ui,
	);
	assert.deepEqual(result, { action: "accept", content: { tags: ["alpha"] } });
	assert.equal(ui.notes.length, 1);
});
