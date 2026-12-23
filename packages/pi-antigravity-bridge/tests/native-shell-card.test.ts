// Renders the agy-native-event shell card through the real extension factory
// in an isolated temp agent dir (no agy spawn, no user config).

import { afterAll, beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import factory from "../extensions/index.js";
import type { NativeDisplayEvent } from "../src/provider.js";

type Renderer = (entry: { data: NativeDisplayEvent }, opts: { expanded: boolean; keyHint: (key: string, desc: string) => string }, theme: unknown) => { render(width: number): readonly string[] };

let renderer: Renderer;
let cleanup: () => void;
let activeTools: string[] = ["bash"];

function nooped<T extends object>(base: T): T {
	return new Proxy(base, {
		get(target, prop, receiver) {
			if (prop in target) return Reflect.get(target, prop, receiver);
			return () => {};
		},
	}) as T;
}

beforeAll(async () => {
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevHome = process.env.HOME;
	const prevAgyBin = process.env.AGY_BIN;
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-shell-card-"));
	const agentDir = path.join(rootDir, "agent");
	const bridgeDir = path.join(agentDir, "antigravity-bridge");
	fs.mkdirSync(bridgeDir, { recursive: true });
	fs.writeFileSync(path.join(bridgeDir, "config.json"), JSON.stringify({ engine: "acp" }));
	fs.writeFileSync(path.join(bridgeDir, "models-cache.json"), JSON.stringify({ raw: "", savedAt: Date.now() }));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HOME = rootDir;
	process.env.AGY_BIN = path.join(rootDir, "nonexistent-agy");
	const renderers = new Map<string, Renderer>();
	const pi = nooped({
		registerEntryRenderer: (type: string, fn: Renderer) => {
			renderers.set(type, fn);
		},
		on: () => {},
		getActiveTools: () => activeTools,
	}) as unknown as ExtensionAPI;
	await factory(pi);
	renderer = renderers.get("agy-native-event")!;
	assert.ok(renderer, "agy-native-event renderer must be registered");
	cleanup = () => {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
		if (prevAgyBin === undefined) delete process.env.AGY_BIN;
		else process.env.AGY_BIN = prevAgyBin;
		fs.rmSync(rootDir, { recursive: true, force: true });
	};
});

afterAll(() => cleanup?.());

function render(event: NativeDisplayEvent, expanded = false): { text: string; bgs: string[] } {
	const bgs: string[] = [];
	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		bg: (color: string, text: string) => {
			bgs.push(color);
			return text;
		},
	};
	const component = renderer(
		{ data: event },
		{ expanded, keyHint: (_key: string, desc: string) => `[${desc}]` },
		theme,
	);
	return { text: component.render(80).join("\n"), bgs };
}

describe("agy-native-event shell card", () => {
	test("completed command shows header, tail preview, hidden count, and duration", () => {
		const { text, bgs } = render({
			name: "run_command",
			status: "completed",
			command: "echo hi",
			output: "Command exited with code 0.\n\nCommand output:\na\nb\nc\nd\ne\nf\ng\n",
			durationMs: 1200,
		});
		assert.match(text, /\$ echo hi/);
		assert.match(text, /\.\.\. \(2 earlier lines, \[to expand\]\)/);
		assert.match(text, /Took 1\.2s/);
		assert.ok(text.includes("e") && text.includes("f") && text.includes("g"));
		assert.equal(bgs.at(-1), "toolSuccessBg");
	});

	test("failed command renders the error card with exit note and command output", () => {
		const { text, bgs } = render({
			name: "run_command",
			status: "failed",
			command: "false",
			exitCode: 1,
			output: "boom",
			durationMs: 500,
		});
		assert.match(text, /\$ false \(exit 1\)/);
		assert.match(text, /boom/);
		assert.match(text, /Took 0\.5s/);
		assert.equal(bgs.at(-1), "toolErrorBg");
	});

	test("expanded persisted tail reports omitted lines instead of a fake count", () => {
		const { text } = render(
			{
				name: "run_command",
				status: "completed",
				command: "seq 1 10000",
				exitCode: 0,
				output: "9999\n10000",
				outputOmittedLines: 3,
				outputTruncated: true,
				durationMs: 2000,
			},
			true,
		);
		assert.match(text, /3 earlier lines not saved/);
		assert.match(text, /9999/);
		assert.match(text, /10000/);
	});

	test("single oversized line shows a truncation hint without a line count", () => {
		const { text } = render({
			name: "run_command",
			status: "completed",
			command: "long-line",
			exitCode: 0,
			output: "tail-of-long-line",
			outputTruncated: true,
		});
		assert.match(text, /earlier output truncated/);
		assert.doesNotMatch(text, /0 earlier lines/);
	});

	test("expanded single oversized line keeps the truncation notice", () => {
		const { text } = render(
			{
				name: "run_command",
				status: "completed",
				command: "long-line",
				exitCode: 0,
				output: "tail-of-long-line",
				outputTruncated: true,
			},
			true,
		);
		assert.match(text, /earlier output truncated/);
	});

	test("one hidden line uses singular wording", () => {
		const { text } = render({
			name: "run_command",
			status: "completed",
			command: "echo hi",
			exitCode: 0,
			output: "a\nb\nc\nd\ne\nf",
		});
		assert.match(text, /1 earlier line,/);
	});

	test("persisted shell body is not re-parsed as an exit banner", () => {
		const { text } = render({
			name: "run_command",
			status: "completed",
			command: "echo weird",
			shellBody: true,
			output: "Command exited with code 7.",
		});
		assert.doesNotMatch(text, /\(exit 7\)/);
		assert.match(text, /Command exited with code 7\./);
	});

	test("non-shell native events keep the compact one-line card", () => {
		const { text } = render({ name: "view_file", status: "completed", path: "/w/a.ts", output: "body" });
		assert.match(text, /view_file/);
		assert.doesNotMatch(text, /\$ /);
	});

	test("prompt symbol follows the active shell tool", () => {
		const event: NativeDisplayEvent = { name: "run_command", status: "completed", command: "echo hi", output: "hi" };
		activeTools = ["powershell"];
		try {
			assert.match(render(event).text, /PS> echo hi/);
			activeTools = ["bash"];
			assert.match(render(event).text, /\$ echo hi/);
		} finally {
			activeTools = ["bash"];
		}
	});
});
