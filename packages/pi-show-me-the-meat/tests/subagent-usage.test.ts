import { describe, it, expect, vi } from "vitest";

// The sub-agent burns tokens the parent session never sees (in-memory child
// session, disposed when done). These tests pin the usage handoff: the record
// is summed from the child branch, provider/model come from the child's last
// assistant message, and the callback fires even when the run fails, because
// tokens were still spent.

const branchEntries: Array<Record<string, unknown>> = [];
let promptError: Error | null = null;

vi.mock("@earendil-works/pi-coding-agent", () => ({
	createAgentSession: async (opts: { customTools: Array<{ name: string; execute: (id: string, params: unknown) => Promise<unknown> }> }) => {
		const session = {
			sessionManager: { getBranch: () => branchEntries },
			subscribe: () => () => {},
			prompt: () => {
				if (promptError) return Promise.reject(promptError);
				const submit = opts.customTools.find((t) => t.name === "submit");
				return submit
					? submit.execute("call-1", { remove: [], replace: [], fold: [], summary: "ok" }).then(() => {})
					: Promise.resolve();
			},
			isStreaming: false,
			waitForIdle: () => Promise.resolve(),
			abort: () => Promise.resolve(),
			dispose: () => {},
		};
		return { session };
	},
	SessionManager: { inMemory: () => ({}) },
}));

const { abridgeViaSubagent } = await import("../extensions/subagent.js");

const fakeModel = { id: "fake-model" } as never;

function usage(input: number, output: number) {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: input / 10, output: output / 10, cacheRead: 0, cacheWrite: 0, total: (input + output) / 10 },
	};
}

function assistantEntry(u: ReturnType<typeof usage>, model: string, responseModel?: string) {
	return { type: "message", message: { role: "assistant", provider: "acme", model, responseModel, usage: u } };
}

function meatOptions(onUsage?: (record: unknown) => void) {
	return {
		cwd: process.cwd(),
		rawDiff: "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\n+b\n",
		numberedDiff: "1 -a\n2 +b\n",
		totalLines: 2,
		model: fakeModel,
		onUsage,
	};
}

describe("abridgeViaSubagent usage recording", () => {
	it("sums assistant message usage and reports the last message's model identity", async () => {
		branchEntries.length = 0;
		promptError = null;
		branchEntries.push(
			{ type: "message", message: { role: "user", content: "task" } },
			assistantEntry(usage(10, 20), "m-1"),
			assistantEntry(usage(100, 200), "m-2", "resp-m-2"),
		);
		const records: unknown[] = [];
		const plan = await abridgeViaSubagent(meatOptions((r) => records.push(r)));
		expect(plan.summary).toBe("ok");
		expect(records).toHaveLength(1);
		const record = records[0] as {
			kind: string;
			provider: string;
			model: string;
			note?: string;
			usage: { input: number; output: number; totalTokens: number; cost: { total: number } };
		};
		expect(record.kind).toBe("subagent");
		expect(record.provider).toBe("acme");
		expect(record.model).toBe("resp-m-2");
		expect(record.usage.input).toBe(110);
		expect(record.usage.output).toBe(220);
		expect(record.usage.totalTokens).toBe(330);
		expect(record.usage.cost.total).toBeCloseTo(33);
	});

	it("counts explicit usage entries alongside message usage", async () => {
		branchEntries.length = 0;
		promptError = null;
		branchEntries.push(
			assistantEntry(usage(10, 20), "m-1"),
			{ type: "usage", kind: "cache_warm", provider: "acme", model: "m-1", usage: usage(5, 0) },
		);
		const records: unknown[] = [];
		await abridgeViaSubagent(meatOptions((r) => records.push(r)));
		expect(records).toHaveLength(1);
		expect((records[0] as { usage: { input: number } }).usage.input).toBe(15);
	});

	it("records usage even when the run fails, and stays silent without assistant messages", async () => {
		branchEntries.length = 0;
		promptError = new Error("stop");
		branchEntries.push(assistantEntry(usage(10, 20), "m-1"));
		const records: unknown[] = [];
		await expect(abridgeViaSubagent(meatOptions((r) => records.push(r)))).rejects.toThrow(/failed to start/);
		expect(records).toHaveLength(1);
		expect((records[0] as { usage: { input: number } }).usage.input).toBe(10);

		branchEntries.length = 0;
		branchEntries.push({ type: "message", message: { role: "user", content: "task" } });
		const empty: unknown[] = [];
		await expect(abridgeViaSubagent(meatOptions((r) => empty.push(r)))).rejects.toThrow(/failed to start/);
		expect(empty).toHaveLength(0);
	});

	it("does not crash when no callback is provided", async () => {
		branchEntries.length = 0;
		promptError = new Error("stop");
		branchEntries.push(assistantEntry(usage(1, 1), "m-1"));
		await expect(abridgeViaSubagent(meatOptions())).rejects.toThrow(/failed to start/);
	});
});
