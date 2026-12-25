import { describe, test } from "vitest";
import assert from "node:assert/strict";
import { formatToolDuration, parseShellOutput, tailShellOutput } from "../src/shell-display.ts";

describe("shell-display parseShellOutput", () => {
	test("parses the ACP exit banner and command output header", () => {
		const parsed = parseShellOutput("Command exited with code 0.\n\nCommand output:\nhello\nworld\r\n");
		assert.equal(parsed.exitCode, 0);
		assert.equal(parsed.body, "hello\nworld");
	});

	test("parses a single-line exit banner with no trailing newline", () => {
		const parsed = parseShellOutput("Command exited with code 1.");
		assert.equal(parsed.exitCode, 1);
		assert.equal(parsed.body, "");
	});

	test("keeps a plain failure message intact", () => {
		const parsed = parseShellOutput("boom: exit 1");
		assert.equal(parsed.exitCode, undefined);
		assert.equal(parsed.body, "boom: exit 1");
	});
});

describe("shell-display tailShellOutput", () => {
	test("keeps the tail lines and counts omitted lines", () => {
		const body = ["l1", "l2", "l3", "l4", "l5", "l6"].join("\n");
		const tail = tailShellOutput(body, 5);
		assert.equal(tail.text, "l5\nl6");
		assert.equal(tail.omittedLines, 4);
		assert.equal(tail.truncated, true);
	});

	test("returns the body unchanged when it fits", () => {
		const tail = tailShellOutput("a\nb", 100);
		assert.deepEqual(tail, { text: "a\nb", omittedLines: 0, truncated: false });
	});

	test("flags a single oversized line as truncated", () => {
		const tail = tailShellOutput("x".repeat(50), 10);
		assert.equal(tail.text, "x".repeat(10));
		assert.equal(tail.omittedLines, 0);
		assert.equal(tail.truncated, true);
	});

	test("counts earlier lines when only the oversized last line is kept", () => {
		const tail = tailShellOutput(["l1", "l2", "l3", "x".repeat(50)].join("\n"), 10);
		assert.equal(tail.text, "x".repeat(10));
		assert.equal(tail.omittedLines, 3);
		assert.equal(tail.truncated, true);
	});
});

describe("shell-display formatToolDuration", () => {
	test("matches pi's shell card durations", () => {
		assert.equal(formatToolDuration(1234), "1.2s");
		assert.equal(formatToolDuration(125_000), "2m 5s");
		assert.equal(formatToolDuration(3_725_000), "1h 2m 5s");
		assert.equal(formatToolDuration(59_960), "1m 0s");
	});
});
