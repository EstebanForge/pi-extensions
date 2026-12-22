// Answer an ACP form elicitation with pi's select/input dialogs.
// Callers serialize each dialog call; the form itself holds no lock.

import { Value } from "typebox/value";
import { questionChoices, type AcpElicitationRequest, type AcpElicitationResponse } from "./acp/elicitation.js";

export interface ElicitationUi {
	select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
	input(title: string, placeholder?: string, opts?: { signal?: AbortSignal }): Promise<string | undefined>;
	notify(message: string, type?: "info" | "warning" | "error"): void;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function fieldTitle(name: string, field: Record<string, unknown>): string {
	return typeof field.title === "string" && field.title.length > 0 ? field.title : name;
}

function fieldDescription(field: Record<string, unknown>): string {
	return typeof field.description === "string" && field.description.length > 0 ? `\n${field.description}` : "";
}

export async function answerElicitationForm(
	req: AcpElicitationRequest,
	ui: ElicitationUi,
	signal?: AbortSignal,
): Promise<AcpElicitationResponse> {
	const properties = asRecord(req.requestedSchema.properties) ?? {};
	const required = new Set(Array.isArray(req.requestedSchema.required) ? req.requestedSchema.required.filter((v): v is string => typeof v === "string") : []);
	const opts = signal ? { signal } : undefined;
	const header = `Antigravity: ${req.message}`;
	try {
		for (;;) {
			if (signal?.aborted) return { action: "cancel" };
			const content: Record<string, unknown> = {};
			for (const [name, rawField] of Object.entries(properties)) {
				if (signal?.aborted) return { action: "cancel" };
				const field = asRecord(rawField);
				if (!field) return { action: "cancel" };
				const title = `${header}\n\n${fieldTitle(name, field)}${fieldDescription(field)}`;
				const isRequired = required.has(name);
				let value: unknown;
				for (;;) {
					if (signal?.aborted) return { action: "cancel" };
					const choices = questionChoices(field);
					if (choices) {
						const labels = choices.map((choice, index) => `${index + 1}. ${choice.label}`);
						if (!isRequired) labels.push("Skip");
						const picked = await ui.select(title, labels, opts);
						if (picked === undefined) return { action: "cancel" };
						if (picked === "Skip" && !isRequired) {
							value = undefined;
							break;
						}
						const index = labels.indexOf(picked);
						if (index < 0 || index >= choices.length) return { action: "cancel" };
						value = choices[index]!.value;
					} else if (field.type === "array") {
						const items = asRecord(field.items);
						const itemChoices = items ? questionChoices(items) : undefined;
						if (!itemChoices) return { action: "cancel" };
						const picked = new Set<number>();
						for (;;) {
							const labels = itemChoices.map((choice, index) => `${picked.has(index) ? "[x]" : "[ ]"} ${index + 1}. ${choice.label}`);
							labels.push("Done");
							if (!isRequired) labels.push("Skip");
							const selected = await ui.select(title, labels, opts);
							if (selected === undefined) return { action: "cancel" };
							if (selected === "Skip" && !isRequired) {
								value = undefined;
								break;
							}
							const index = labels.indexOf(selected);
							if (selected === "Done") {
								const minItems = typeof field.minItems === "number" && Number.isFinite(field.minItems)
									? Math.max(0, Math.floor(field.minItems))
									: isRequired
										? 1
										: 0;
								if (picked.size < minItems) {
									ui.notify(`Select at least ${minItems} answer${minItems === 1 ? "" : "s"}.`, "warning");
									continue;
								}
								value = [...picked].sort((a, b) => a - b).map((i) => itemChoices[i]!.value);
								break;
							}
							if (index < 0 || index >= itemChoices.length) return { action: "cancel" };
							if (picked.has(index)) picked.delete(index);
							else picked.add(index);
						}
					} else if (field.type === "string" || field.type === "number" || field.type === "integer") {
						const answer = await ui.input(title, isRequired ? "Enter an answer" : "Optional; leave empty to skip", opts);
						if (answer === undefined) return { action: "cancel" };
						if (!isRequired && answer === "") {
							value = undefined;
							break;
						}
						if (field.type === "string") value = answer;
						else {
							const trimmed = answer.trim();
							value = trimmed === "" ? Number.NaN : Number(trimmed);
						}
					} else {
						return { action: "cancel" };
					}
					if (value === undefined && !isRequired) break;
					if (Value.Check(field, value)) break;
					ui.notify("The answer does not match the requested format. Please try again.", "warning");
				}
				if (value !== undefined) content[name] = value;
			}
			const summary = Object.entries(content)
				.map(([name, value]) => `${fieldTitle(name, asRecord(properties[name]) ?? {})}: ${JSON.stringify(value)}`)
				.join("\n");
			const picked = await ui.select(`${header}\n\n${summary}`, ["Submit answers", "Edit answers", "Cancel"], opts);
			if (signal?.aborted || picked === undefined || picked === "Cancel") return { action: "cancel" };
			if (picked === "Submit answers") return { action: "accept", content };
		}
	} catch {
		return { action: "cancel" };
	}
}
