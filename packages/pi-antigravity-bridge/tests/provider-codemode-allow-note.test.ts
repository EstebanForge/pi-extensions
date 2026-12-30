// Prompt note for codemodeNativeRules exemptions (issue #93): the base
// tool-priority note tells the model to never use native invoke_subagent
// when pi has a delegation tool, so configured exemptions must be stated in
// the system prompt block - only while the routing policy is in scope.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";
import { normalizeContext, type Api, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { ToolRoundTrips, createStreamSimple } from "../src/provider.ts";
import { SessionStore } from "../src/sessions.ts";
import type { DriverSnapshot, DriverTurnRequest, TurnDriver, TurnHandle, TurnOutcome } from "../src/driver-types.ts";

const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const fakeAgentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-allow-note-home-"));
process.env.PI_CODING_AGENT_DIR = path.join(fakeAgentRoot, ".pi", "agent");
afterAll(() => {
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	fs.rmSync(fakeAgentRoot, { recursive: true, force: true });
});

const model: Model<Api> = {
	id: "gemini-flash",
	name: "Gemini 3.8 Flash",
	api: "agy-bridge" as Api,
	provider: "antigravity",
	baseUrl: "agy-bridge://antigravity",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};
const ENTRIES = [{ full: "gemini-3.8-flash", id: "gemini-flash" }];

class CaptureDriver implements TurnDriver {
	requests: DriverTurnRequest[] = [];
	get state() {
		return "ready" as const;
	}
	get activeHandle(): TurnHandle | null {
		return null;
	}
	set onTurnEnd(_fn: ((outcome: TurnOutcome) => void) | undefined) {}
	async run(request: DriverTurnRequest): Promise<TurnHandle> {
		this.requests.push(request);
		return {
			id: "turn",
			outcome: Promise.resolve({ status: "OK" as const, response: "ok", finished: true, aborted: false, conversationId: "c1" }),
			next: async () => null,
			pushExternal: () => {},
		};
	}
	reentry(): TurnHandle | null {
		return null;
	}
	kickIdle(): void {}
	snapshot(): DriverSnapshot {
		return { state: "ready", stats: { spawns: 0, turns: 0, reused: 0, recycles: 0, recycleReasons: {} }, lifecycle: [] };
	}
	async close(): Promise<void> {}
}

interface RunOpts {
	engine?: "acp" | "stream-json";
	config?: Record<string, unknown>;
	leanAgent?: boolean;
	/** Live bridged catalog membership (production: codemode only under
	 *  bridgeTools "codemode" - core builtins like read are NOT bridged). */
	catalogTools?: string[];
	activeTools?: string[];
}

const DEFAULT_RULES = {
	read_file: { allowExtensions: [".pdf", ".docx"] },
	invoke_subagent: { piTool: "subagent", allowTypes: ["image-generator"] },
};

async function runOnce(opts: RunOpts = {}): Promise<string> {
	const engine = opts.engine ?? "acp";
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agy-allow-note-"));
	const cfgDir = path.join(process.env.PI_CODING_AGENT_DIR!, "antigravity-bridge");
	fs.mkdirSync(cfgDir, { recursive: true });
	fs.writeFileSync(
		path.join(cfgDir, "config.json"),
		JSON.stringify({
			bridgeTools: "codemode",
			codemodeNativeTools: "deny",
			codemodeNativeRules: DEFAULT_RULES,
			...opts.config,
		}),
	);
	const driver = new CaptureDriver();
	const store = new SessionStore(path.join(cwd, "sessions.json"));
	const activeTools = opts.activeTools ?? ["codemode", "read", "subagent"];
	const catalogTools = opts.catalogTools ?? ["codemode"];
	const streamSimple = createStreamSimple({
		entries: ENTRIES,
		store,
		driver,
		...(engine === "acp" ? { acpDriver: driver, engine: "acp" as const } : { engine: "stream-json" as const }),
		roundTrips: new ToolRoundTrips(driver),
		hasActiveTool: (name) => activeTools.includes(name),
		catalogHasTool: (name) => catalogTools.includes(name),
		...(opts.leanAgent === undefined ? {} : { leanAgent: opts.leanAgent }),
	});
	const context = normalizeContext({ systemPrompt: "BASE SYSTEM PROMPT", messages: [{ role: "user", content: "hi", timestamp: 1 }] as never });
	const result = streamSimple(model, context, { cwd } as unknown as SimpleStreamOptions);
	for await (const _ev of result) {
		/* drain */
	}
	return driver.requests[0]?.prompt ?? "";
}

test("codemode allowance note ships in the prompt on ACP with the policy in scope", async () => {
	// Realistic wiring: catalogHasTool only sees bridged tools (codemode under
	// bridgeTools "codemode"); pi's active set still has read/subagent.
	const prompt = await runOnce({ catalogTools: ["codemode"], activeTools: ["codemode", "read", "subagent"] });
	assert.match(prompt, /Native read_file is allowed only for these file types: \.pdf, \.docx/);
	assert.match(prompt, /Native invoke_subagent is allowed only for TypeName: image-generator/);
	assert.match(prompt, /BASE SYSTEM PROMPT/);
});

test("codemode allowance note stays out when the policy is out of scope", async () => {
	for (const opts of [
		{ engine: "stream-json" as const },
		{ config: { codemodeNativeTools: "allow" } },
		{ config: { bridgeTools: "all" } },
		{ leanAgent: true },
	]) {
		const prompt = await runOnce(opts);
		assert.equal(prompt.includes("Native read_file is allowed only"), false, JSON.stringify(opts));
		assert.equal(prompt.includes("Native invoke_subagent is allowed only"), false, JSON.stringify(opts));
	}
});

test("codemode allowance note drops a rule whose Pi gate tool is inactive", async () => {
	const prompt = await runOnce({ activeTools: ["codemode", "read"] });
	assert.match(prompt, /Native read_file is allowed only/);
	assert.equal(prompt.includes("Native invoke_subagent is allowed only"), false);
});

test("unconditional invoke_subagent allowance note does not redirect to a missing Pi tool", async () => {
	const prompt = await runOnce({
		activeTools: ["codemode", "read"],
		config: {
			codemodeNativeRules: {
				read_file: { allowExtensions: [".pdf"] },
				invoke_subagent: { allowTypes: ["image-generator"] },
			},
		},
	});
	assert.match(prompt, /Native invoke_subagent is allowed only for TypeName: image-generator; it is off for all other subagent types\./);
	assert.equal(prompt.includes("tools.subagent"), false);
});
