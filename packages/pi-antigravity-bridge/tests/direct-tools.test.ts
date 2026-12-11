// Unit tests for direct-tools.txt (src/direct-tools.ts).
//
// The visibility door: when
// <dirname(agentDir)>/extensions-data/estebanforge/pi-antigravity-bridge/direct-tools.txt
// exists, the named pi extension tools join the direct catalog (first-class
// schemas in tools/list) instead of riding the proxied info/call pair.
// ACP-only and lean-skipped; pure I/O helpers, no provider imports.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { DIRECT_TOOLS_FILE, readDirectTools, resolveDirectToolExtras } from "../src/direct-tools.js";

function directFileFor(agentDir: string): string {
	return path.join(
		path.dirname(agentDir),
		"extensions-data",
		"estebanforge",
		"pi-antigravity-bridge",
		DIRECT_TOOLS_FILE,
	);
}

function mkAgentDir(): { agentDir: string; file: string; root: string } {
	// Mirror the real layout: extensions-data is a sibling of the agent dir.
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-direct-tools-"));
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(agentDir);
	const file = directFileFor(agentDir);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	return { agentDir, file, root };
}

function withAgentDir<T>(agentDir: string, fn: () => T): T {
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		return fn();
	} finally {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
	}
}

test("missing file: empty set", () => {
	const { agentDir } = mkAgentDir();
	assert.deepEqual([...readDirectTools(agentDir)], []);
});

test("missing extensions-data tree entirely: same as a missing file", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-direct-tools-"));
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(agentDir);
	assert.deepEqual([...readDirectTools(agentDir)], []);
	fs.rmSync(root, { recursive: true, force: true });
});

test("parse: trims, drops blanks and # comments, dedupes, strips BOM, tolerates CRLF", () => {
	const { agentDir, file, root } = mkAgentDir();
	fs.writeFileSync(file, "\uFEFF todo \r\n\r\n# task tracker via bridge_call_tool\ntodo\r\n\ngoal_complete\n# trailing comment\ntodo\n");
	assert.deepEqual([...readDirectTools(agentDir)], ["todo", "goal_complete"]);
	fs.rmSync(root, { recursive: true, force: true });
});

test("resolveDirectToolExtras: ACP non-lean promotes; stream-json and lean stay empty", () => {
	const { agentDir, file, root } = mkAgentDir();
	fs.writeFileSync(file, "todo\n");
	try {
		assert.deepEqual([...withAgentDir(agentDir, () => resolveDirectToolExtras("acp", false))], ["todo"]);
		assert.deepEqual([...withAgentDir(agentDir, () => resolveDirectToolExtras("acp", true))], []);
		assert.deepEqual([...withAgentDir(agentDir, () => resolveDirectToolExtras("stream-json", false))], []);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
