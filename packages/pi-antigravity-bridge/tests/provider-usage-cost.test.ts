// Assistant messages carry agy's token counts; when the model carries a price
// (pi's `modelOverrides.<id>.cost` in models.json) usage.cost must come from
// it. The clamp at settle rescales input/cacheRead (issue #20), so the final
// price must be computed from the emitted counts, not the raw billing sums.
// Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { normalizeContext, type Api, type AssistantMessage, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import { ToolRoundTrips, createStreamSimple } from "../src/provider.js";
import { SessionStore } from "../src/sessions.js";
import type { StreamDriver, DriverTurnRequest } from "../src/driver.js";
import type { DriverActivity, TurnHandle, TurnOutcome } from "../src/driver-types.js";

function modelWith(cost: Model<Api>["cost"]): Model<Api> {
	return {
		id: "gemini-flash",
		name: "Gemini 3.6 Flash (Medium)",
		api: "agy-bridge" as Api,
		provider: "antigravity",
		baseUrl: "agy-bridge://antigravity",
		reasoning: false,
		input: ["text"],
		cost,
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	};
}

const PRICED = modelWith({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 });
const FREE = modelWith({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

const OK: TurnOutcome = {
	status: "OK",
	response: "ok",
	finished: true,
	aborted: false,
	conversationId: "conv-cost",
	modelOutputSeen: true,
	sawResult: true,
};

const USAGE: DriverActivity = {
	type: "usage",
	usage: { input_tokens: 20_000, output_tokens: 500, cache_read_tokens: 10_000, total_tokens: 30_500 },
};

// rawInput 1.3M over the 1M window while totalTokens 5k fits: the settle clamp
// rescales input/cacheRead into 4900 (600000/1300000 ratio kept).
const CLAMPED: DriverActivity = {
	type: "usage",
	usage: { input_tokens: 600_000, output_tokens: 100, cache_read_tokens: 700_000, total_tokens: 5_000 },
};

async function finalMessage(model: Model<Api>, activities: DriverActivity[]): Promise<AssistantMessage> {
	const driver = {
		run: async (_opts: DriverTurnRequest) => {
			const queue = [...activities];
			return {
				id: "fake-turn",
				outcome: Promise.resolve(OK),
				next: async () => queue.shift() ?? null,
				pushExternal: () => {},
			} satisfies TurnHandle as unknown as TurnHandle;
		},
	} as unknown as StreamDriver;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cost-"));
	try {
		const streamSimple = createStreamSimple({
			entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
			store: new SessionStore(path.join(dir, "sessions.json")),
			driver,
			roundTrips: new ToolRoundTrips(driver),
		});
		const context: TranscriptContext = normalizeContext({
			messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
		});
		const stream = streamSimple(model, context, { cwd: dir } as unknown as SimpleStreamOptions);
		let final: AssistantMessage | undefined;
		for await (const ev of stream) {
			if (ev.type === "done") final = ev.message;
		}
		assert.ok(final, "turn must settle with done");
		return final;
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

// pi-ai's calculateCost also stamps `totalFromProvider: false`; only the
// numeric fields are the contract.
function assertZeroCost(cost: AssistantMessage["usage"]["cost"]): void {
	assert.deepEqual(
		{ input: cost.input, output: cost.output, cacheRead: cost.cacheRead, cacheWrite: cost.cacheWrite, total: cost.total },
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	);
}

test("a priced model gets usage.cost from the reported tokens", async () => {
	const { usage } = await finalMessage(PRICED, [USAGE]);
	assert.equal(usage.input, 20_000);
	assert.equal(usage.output, 500);
	assert.equal(usage.cacheRead, 10_000);
	assert.equal(usage.totalTokens, 30_500);
	assert.ok(Math.abs(usage.cost.input - 0.04) < 1e-12);
	assert.ok(Math.abs(usage.cost.output - 0.005) < 1e-12);
	assert.ok(Math.abs(usage.cost.cacheRead - 0.001) < 1e-12);
	assert.equal(usage.cost.cacheWrite, 0);
	assert.ok(Math.abs(usage.cost.total - 0.046) < 1e-12);
});

test("a zero-priced model keeps an all-zero cost", async () => {
	const { usage } = await finalMessage(FREE, [USAGE]);
	assert.equal(usage.input, 20_000);
	assertZeroCost(usage.cost);
});

test("a turn without usage keeps zero usage and zero cost", async () => {
	const { usage } = await finalMessage(PRICED, []);
	assert.equal(usage.input, 0);
	assert.equal(usage.output, 0);
	assert.equal(usage.totalTokens, 0);
	assertZeroCost(usage.cost);
});

test("a clamped turn prices the rescaled counts, not the raw billing sums", async () => {
	const { usage } = await finalMessage(PRICED, [CLAMPED]);
	// The clamp engaged: 600k/700k sums rescaled into the 4900-token budget.
	assert.equal(usage.totalTokens, 5_000);
	assert.equal(usage.input, 2262);
	assert.equal(usage.cacheRead, 2638);
	assert.equal(usage.output, 100);
	assert.ok(Math.abs(usage.cost.input - 0.004524) < 1e-12);
	assert.ok(Math.abs(usage.cost.output - 0.001) < 1e-12);
	assert.ok(Math.abs(usage.cost.cacheRead - 0.0002638) < 1e-12);
	assert.ok(Math.abs(usage.cost.total - 0.0057878) < 1e-12);
});
