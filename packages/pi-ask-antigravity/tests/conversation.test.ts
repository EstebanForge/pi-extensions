// Conversation-id binding from agy's stream-json events (issue #85). The
// standalone extension used the same conversations-dir guessing as the bridge;
// concurrent fresh runs could bind each other's id and edit the wrong
// workspace on continuation.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import factory from "../extensions/index.js";

const FIXTURE = join(import.meta.dirname, "fixtures/fake-agy.mjs");
const ENV_KEYS = [
	"HOME",
	"AGY_BIN",
	"AGY_AGENTS_ROOT",
	"AGY_CONVERSATIONS_DIR",
	"FAKE_FOREIGN_DB",
	"FAKE_RESULT_STATUS",
	"FAKE_RESULT_ERROR",
] as const;

let saved: Record<string, string | undefined>;
let scratch: string;
let fakeBin: string;

const makePi = () => {
	const state = { tools: [] as any[], commands: new Map<string, any>(), handlers: new Map<string, any>(), sendMessage: vi.fn() };
	const pi: any = new Proxy(
		{
			registerTool: (def: any) => state.tools.push(def),
			registerCommand: (name: string, opts: any) => state.commands.set(name, opts.handler),
			on: (event: string, handler: any) => state.handlers.set(event, handler),
			sendMessage: (msg: any, opts: any) => state.sendMessage(msg, opts),
			getFlag: () => undefined,
			exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		},
		{
			get(target, prop) {
				return prop in target ? (target as any)[prop] : () => {};
			},
		},
	);
	return { pi, state };
};

const runCtx = () => ({
	cwd: tmpdir(),
	mode: "tui",
	hasUI: true,
	ui: { notify: vi.fn() },
	model: undefined,
	sessionManager: { getBranch: () => [] },
});

const register = async () => {
	const { pi, state } = makePi();
	await factory(pi);
	const tool = state.tools.find((t) => t.name === "AskAntigravity");
	expect(tool).toBeDefined();
	return tool;
};

const run = (tool: any, prompt: string) =>
	tool.execute("t1", { prompt, cwd: scratch, timeoutMinutes: 1 }, undefined, undefined, runCtx());

beforeEach(() => {
	saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
	scratch = mkdtempSync(join(tmpdir(), "ask-conv-"));
	process.env.HOME = mkdtempSync(join(tmpdir(), "ask-conv-home-"));
	process.env.AGY_AGENTS_ROOT = join(scratch, "agents");
	process.env.AGY_CONVERSATIONS_DIR = join(scratch, "conversations");
	delete process.env.FAKE_FOREIGN_DB;
	delete process.env.FAKE_RESULT_STATUS;
	delete process.env.FAKE_RESULT_ERROR;
	fakeBin = join(scratch, "fake-agy.mjs");
	writeFileSync(fakeBin, `#!/usr/bin/env node\nawait import(${JSON.stringify(FIXTURE)});\n`, { mode: 0o755 });
	process.env.AGY_BIN = fakeBin;
});

afterEach(() => {
	for (const k of ENV_KEYS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	rmSync(scratch, { recursive: true, force: true });
});

describe("AskAntigravity conversation ids (issue #85)", () => {
	it("fresh run takes the conversationId agy reports on its stream", async () => {
		const tool = await register();
		const res = await run(tool, "tag-alpha");
		const text = res.content[0].text;
		expect(text).toContain("FAKE AGY OUTPUT:alpha");
		expect(text).toContain("agy conversationId: conv-alpha");
		expect(res.details.conversationId).toBe("conv-alpha");
	});

	it("concurrent fresh runs each keep their own conversationId, in both finish orders", async () => {
		const tool = await register();
		for (const [delayA, delayB] of [
			[250, 50],
			[50, 250],
		]) {
			const [a, b] = await Promise.all([
				run(tool, `tag-A delay-${delayA}`),
				run(tool, `tag-B delay-${delayB}`),
			]);
			const textA = a.content[0].text;
			const textB = b.content[0].text;
			expect(textA).toContain("FAKE AGY OUTPUT:A");
			expect(textB).toContain("FAKE AGY OUTPUT:B");
			expect(a.details.conversationId).toBe("conv-A");
			expect(b.details.conversationId).toBe("conv-B");
			expect(textA).not.toContain("conv-B");
			expect(textB).not.toContain("conv-A");
		}
	});

	it("a foreign .db appearing during the run is never bound when agy reports no id", async () => {
		process.env.FAKE_FOREIGN_DB = join(scratch, "conversations");
		const tool = await register();
		const res = await run(tool, "plain run");
		const text = res.content[0].text;
		expect(text).toContain("FAKE AGY OUTPUT");
		expect(text).not.toContain("agy conversationId:");
		expect(res.details.conversationId).toBeNull();
	});

	it("a non-success result.status fails even when the process exits 0", async () => {
		process.env.FAKE_RESULT_STATUS = "ERROR";
		process.env.FAKE_RESULT_ERROR = "permission denied";
		const tool = await register();
		const res = await run(tool, "tag-x");
		const text = res.content[0].text;
		expect(text).toContain("agy reported ERROR: permission denied");
		expect(text).toContain("FAKE AGY OUTPUT:x");
	});
});
