// ACP form elicitation types and pure helpers. The connection only relays
// requests; the extension answers them through pi dialogs.

export type AcpElicitationAction = "accept" | "decline" | "cancel";

export interface AcpElicitationRequest {
	sessionId?: string;
	mode?: string;
	message: string;
	requestedSchema: Record<string, unknown>;
}

export type AcpElicitationResponse =
	| { action: "accept"; content: Record<string, unknown> }
	| { action: "decline" }
	| { action: "cancel" };

export type AcpElicitationHandler = (
	req: AcpElicitationRequest,
	signal?: AbortSignal,
) => Promise<AcpElicitationResponse>;

export interface ElicitationChoice {
	value: string | number | boolean;
	label: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function parseElicitationRequest(params: unknown): AcpElicitationRequest | undefined {
	const p = asRecord(params);
	if (!p) return undefined;
	if (p.mode !== undefined && p.mode !== "form") return undefined;
	const message = typeof p.message === "string" ? p.message : undefined;
	const schema = asRecord(p.requestedSchema);
	if (!message || !schema) return undefined;
	const properties = schema.properties === undefined ? {} : asRecord(schema.properties);
	if (!properties) return undefined;
	if (schema.required !== undefined) {
		if (!Array.isArray(schema.required) || schema.required.some((v) => typeof v !== "string")) return undefined;
		if (schema.required.some((name) => !(name in properties))) return undefined;
	}
	return {
		...(typeof p.sessionId === "string" && p.sessionId.length > 0 ? { sessionId: p.sessionId } : {}),
		...(typeof p.mode === "string" ? { mode: p.mode } : {}),
		message,
		requestedSchema: schema,
	};
}

export function questionChoices(field: Record<string, unknown>): ElicitationChoice[] | undefined {
	if (field.type === "boolean") {
		return [
			{ value: true, label: "Yes" },
			{ value: false, label: "No" },
		];
	}
	if (Array.isArray(field.enum)) {
		const choices: ElicitationChoice[] = [];
		for (const value of field.enum) {
			if (typeof value === "string") choices.push({ value, label: value });
			else if (typeof value === "number") choices.push({ value, label: String(value) });
			else if (typeof value === "boolean") choices.push({ value, label: value ? "Yes" : "No" });
			else return undefined;
		}
		return choices.length > 0 ? choices : undefined;
	}
	const variants = Array.isArray(field.oneOf) ? field.oneOf : Array.isArray(field.anyOf) ? field.anyOf : undefined;
	if (!variants) return undefined;
	const choices: ElicitationChoice[] = [];
	for (const item of variants) {
		const variant = asRecord(item);
		if (!variant || !("const" in variant)) return undefined;
		const value = variant.const;
		if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return undefined;
		const title = typeof variant.title === "string" && variant.title.length > 0 ? variant.title : String(value);
		choices.push({ value, label: title });
	}
	return choices.length > 0 ? choices : undefined;
}

export function normalizeElicitationResponse(value: unknown): AcpElicitationResponse {
	const r = asRecord(value);
	if (!r) return { action: "cancel" };
	if (r.action === "accept") {
		const content = asRecord(r.content);
		return content ? { action: "accept", content } : { action: "cancel" };
	}
	if (r.action === "decline") return { action: "decline" };
	return { action: "cancel" };
}
