// Live ACP native tool status metadata (command / path / query) and
// toolCallId-keyed active-tool formatting.
import assert from "node:assert/strict";
import path from "node:path";
import { describe, test } from "vitest";
import { mapUpdate } from "../src/acp/events.ts";
import {
	acpDisplayMeta,
	formatActiveNativeToolStatus,
	type NativeDisplayEvent,
} from "../src/provider.ts";

describe("ACP live native tool status", () => {
	test("mapUpdate falls back to args when rawInput is absent on tool_call", () => {
		const mapped = mapUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "tc-args",
			title: "Run run_command",
			name: "run_command",
			status: "pending",
			args: { CommandLine: "npm test" },
		});
		assert.ok(mapped && mapped.kind === "tool_start");
		if (mapped.kind !== "tool_start") return;
		assert.deepEqual(mapped.args, { CommandLine: "npm test" });
	});

	test("acpDisplayMeta extracts command, path, and query cleanly by tool class", () => {
		const cwd = path.resolve("workspace-probe");

		assert.deepEqual(
			acpDisplayMeta("run_command", { CommandLine: "pytest -q" }, cwd),
			{ file: undefined, path: undefined, query: undefined, command: "pytest -q" },
		);

		assert.deepEqual(
			acpDisplayMeta("run_command", { cmd: "git status" }, cwd),
			{ file: undefined, path: undefined, query: undefined, command: "git status" },
		);

		const readMeta = acpDisplayMeta("read_file", { Path: "src/index.ts" }, cwd);
		assert.equal(readMeta.path, path.resolve(cwd, "src/index.ts"));
		assert.equal(readMeta.command, undefined);

		const editMeta = acpDisplayMeta("edit_file", { file_path: "src/app.ts" }, cwd);
		assert.equal(editMeta.file, path.resolve(cwd, "src/app.ts"));
		assert.equal(editMeta.path, path.resolve(cwd, "src/app.ts"));

		const searchMeta = acpDisplayMeta("grep_search", { query: "steerInterrupt" }, cwd);
		assert.equal(searchMeta.query, "steerInterrupt");
		assert.equal(searchMeta.path, undefined);
	});

	test("formatActiveNativeToolStatus shows command/path/query, count tag, and clears when empty", () => {
		const active = new Map<string, NativeDisplayEvent>();
		assert.equal(formatActiveNativeToolStatus(active), undefined);

		active.set("tc-1", {
			name: "run_command",
			status: "started",
			toolCallId: "tc-1",
			command: "npm   run\n  test",
		});
		assert.equal(formatActiveNativeToolStatus(active), "agy run_command: npm run test");

		active.set("tc-2", {
			name: "read_file",
			status: "started",
			toolCallId: "tc-2",
			path: "/repo/src/provider.ts",
		});
		assert.equal(formatActiveNativeToolStatus(active), "agy read_file (2): provider.ts");

		// Completing tc-2 restores tc-1's live command status
		active.delete("tc-2");
		assert.equal(formatActiveNativeToolStatus(active), "agy run_command: npm run test");

		// Search query fallback and bare-name fallback
		active.clear();
		active.set("tc-3", {
			name: "grep_search",
			status: "started",
			toolCallId: "tc-3",
			query: "NativeDisplayEvent\nsecond line",
		});
		assert.equal(formatActiveNativeToolStatus(active), "agy grep_search: NativeDisplayEvent");

		active.clear();
		active.set("tc-4", { name: "custom_tool", status: "started", toolCallId: "tc-4" });
		assert.equal(formatActiveNativeToolStatus(active), "agy custom_tool… (1)");
	});
});
