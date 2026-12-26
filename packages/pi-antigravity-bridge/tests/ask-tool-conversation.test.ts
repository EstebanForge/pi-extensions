// Conversation-id binding from agy's own stream-json events (issue #85).
// A fresh run must take the id agy reports, never guess from the
// conversations directory: concurrent runs used to bind each other's id.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

vi.mock("../src/mcp-registration.ts", () => ({
	acquireBridgeSuppression: () => () => {},
}));

import { registerAskAntigravityTool } from "../src/ask-tool.ts";

const FIXTURE = path.join(import.meta.dirname, "fixtures/fake-agy-ask.mjs");

type ToolResult = {
	content: Array<{ type: string; text: string }>;
	details: { conversationId: string | null; [k: string]: unknown };
};
type RegisteredTool = {
	name: string;
	execute: (
		id: string,
		params: Record<string, unknown>,
		signal?: unknown,
		onUpdate?: unknown,
		ctx?: Record<string, unknown>,
	) => Promise<ToolResult>;
};

let saved: Record<string, string | undefined>;
let scratch: string;
let conversationsDir: string;

beforeEach(() => {
	saved = {
		HOME: process.env.HOME,
		AGY_BIN: process.env.AGY_BIN,
		AGY_AGENTS_ROOT: process.env.AGY_AGENTS_ROOT,
		AGY_CONVERSATIONS_DIR: process.env.AGY_CONVERSATIONS_DIR,
		AGY_MODE: process.env.AGY_MODE,
		FAKE_FOREIGN_DB: process.env.FAKE_FOREIGN_DB,
		FAKE_RESULT_STATUS: process.env.FAKE_RESULT_STATUS,
		FAKE_RESULT_ERROR: process.env.FAKE_RESULT_ERROR,
	};
	scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ask-conv-"));
	process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ask-conv-home-"));
	process.env.AGY_AGENTS_ROOT = path.join(scratch, "agents");
	conversationsDir = path.join(scratch, "conversations");
	fs.mkdirSync(conversationsDir, { recursive: true });
	process.env.AGY_CONVERSATIONS_DIR = conversationsDir;
	process.env.AGY_MODE = "accept-edits";
	delete process.env.FAKE_FOREIGN_DB;
	delete process.env.FAKE_RESULT_STATUS;
	delete process.env.FAKE_RESULT_ERROR;
	const bin = path.join(scratch, "fake-agy.mjs");
	fs.writeFileSync(
		bin,
		`#!/usr/bin/env node\nawait import(${JSON.stringify(FIXTURE)});\n`,
		{ mode: 0o755 },
	);
	process.env.AGY_BIN = bin;
});

afterEach(() => {
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	fs.rmSync(scratch, { recursive: true, force: true });
});

async function register(): Promise<RegisteredTool> {
	const tools: RegisteredTool[] = [];
	const fakePi = {
		registerTool: (tool: RegisteredTool) => tools.push(tool),
		registerCommand: () => {},
		on: () => {},
		sendMessage: () => {},
	} as unknown as ExtensionAPI;
	await registerAskAntigravityTool(fakePi, []);
	const tool = tools.find((t) => t.name === "AskAntigravity");
	expect(tool).toBeDefined();
	return tool!;
}

const run = (tool: RegisteredTool, prompt: string) =>
	tool.execute("t1", { prompt, cwd: scratch, timeoutMinutes: 1 }, undefined, undefined, {});

test("fresh run takes the conversationId agy reports on its stream", async () => {
	const tool = await register();
	const res = await run(tool, "tag-alpha");
	const text = res.content[0].text;
	expect(text).toContain("FAKE AGY OUTPUT:alpha");
	expect(text).toContain("[agy conversationId: conv-alpha");
	expect(res.details.conversationId).toBe("conv-alpha");
});

test("concurrent fresh runs each keep their own conversationId, in both finish orders (issue #85)", async () => {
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
		expect(textA).toContain("[agy conversationId: conv-A");
		expect(textA).not.toContain("conv-B");
		expect(textB).toContain("[agy conversationId: conv-B");
		expect(textB).not.toContain("conv-A");
	}
});

test("a foreign .db appearing during the run is never bound when agy reports no id", async () => {
	process.env.FAKE_FOREIGN_DB = conversationsDir;
	const tool = await register();
	const res = await run(tool, "plain run");
	const text = res.content[0].text;
	expect(text).toContain("FAKE AGY OUTPUT");
	expect(text).not.toContain("[agy conversationId:");
	expect(res.details.conversationId).toBeNull();
	const dbs = fs.readdirSync(conversationsDir).filter((f) => f.endsWith(".db"));
	expect(dbs.length).toBeGreaterThan(0);
});

test("a non-success result.status fails even when the process exits 0", async () => {
	process.env.FAKE_RESULT_STATUS = "ERROR";
	process.env.FAKE_RESULT_ERROR = "permission denied";
	const tool = await register();
	const res = await run(tool, "tag-x");
	const text = res.content[0].text;
	expect(text).toContain("agy reported ERROR: permission denied");
	expect(text).toContain("FAKE AGY OUTPUT:x");
});
