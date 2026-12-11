// Unit tests for readPromptAppendix (src/prompt-append.ts).
//
// The appendix is user-owned text: when
// <dirname(agentDir)>/extensions-data/estebanforge/pi-antigravity-bridge/prompt-append.md
// exists, its text rides the system prompt block the provider ships to agy.
// Pure I/O helper: no provider imports.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { PROMPT_APPEND_CAP, PROMPT_APPEND_FILE, readPromptAppendix } from "../src/prompt-append.js";

function appendFileFor(agentDir: string): string {
	return path.join(
		path.dirname(agentDir),
		"extensions-data",
		"estebanforge",
		"pi-antigravity-bridge",
		PROMPT_APPEND_FILE,
	);
}

function mkAgentDir(): string {
	// Mirror the real layout: extensions-data is a sibling of the agent dir.
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-append-"));
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(agentDir);
	fs.mkdirSync(path.dirname(appendFileFor(agentDir)), { recursive: true });
	return agentDir;
}

test("missing file: empty text, no truncation", () => {
	const agentDir = mkAgentDir();
	assert.deepEqual(readPromptAppendix(agentDir), { text: "", truncated: false });
});

test("missing extensions-data tree entirely: same as a missing file", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-append-"));
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(agentDir);
	assert.deepEqual(readPromptAppendix(agentDir), { text: "", truncated: false });
});

test("present file: trimmed text rides", () => {
	const agentDir = mkAgentDir();
	fs.writeFileSync(appendFileFor(agentDir), "  prefer pi's todo tool over native update_steps  \n");
	assert.deepEqual(readPromptAppendix(agentDir), {
		text: "prefer pi's todo tool over native update_steps",
		truncated: false,
	});
});

test(`oversized file: capped at PROMPT_APPEND_CAP (${PROMPT_APPEND_CAP}) with the truncated flag`, () => {
	const agentDir = mkAgentDir();
	fs.writeFileSync(appendFileFor(agentDir), `${"x".repeat(PROMPT_APPEND_CAP + 500)}\n`);
	const out = readPromptAppendix(agentDir);
	assert.equal(out.truncated, true);
	assert.equal(out.text.length, PROMPT_APPEND_CAP);
});
