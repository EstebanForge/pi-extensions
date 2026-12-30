// /agy doctor wording for ~/.gemini/antigravity-acp (issue #77): the bridge
// never uses that directory (its agy runs with the default app-data-dir
// antigravity-cli), but another ACP client may use it via --app-data-dir, so
// doctor must not call it "unused" nor advise removing it.

import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import factory from "../extensions/index.ts";
import { __resetRealmForTests } from "../src/runtime.ts";

type Handler = (event: unknown, ctx: unknown) => void | Promise<void>;

const FAKE_SERVER = fileURLToPath(new URL("./helpers/fake-acp-server.mjs", import.meta.url));
const ENV_KEYS = ["PI_CODING_AGENT_DIR", "HOME", "AGY_BIN", "AGY_ENGINE", "AGY_BRIDGE_TOOLS", "ACP_FAKE_SCENARIO", "ACP_FAKE_LOG"] as const;

let cleanup: (() => void) | undefined;

afterEach(async () => {
	cleanup?.();
	cleanup = undefined;
	await __resetRealmForTests();
});

function nooped<T extends object>(base: T): T {
	return new Proxy(base, {
		get(target, prop, receiver) {
			if (prop in target) return Reflect.get(target, prop, receiver);
			return () => {};
		},
	}) as T;
}

async function setupHarness(opts: { withAntigravityAcp: boolean }) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-doctor-dir-"));
	const agentDir = path.join(dir, "agent");
	const home = path.join(dir, "home");
	const workspace = path.join(dir, "workspace");
	const logPath = path.join(dir, "fake-acp.jsonl");
	fs.mkdirSync(path.join(agentDir, "antigravity-bridge"), { recursive: true });
	fs.mkdirSync(home);
	fs.mkdirSync(workspace);
	fs.writeFileSync(
		path.join(agentDir, "antigravity-bridge", "config.json"),
		JSON.stringify({ engine: "acp", bridgeTools: "none", approvals: { gateMode: "off" } }),
	);
	if (opts.withAntigravityAcp) {
		fs.mkdirSync(path.join(home, ".gemini", "antigravity-acp"), { recursive: true });
		fs.writeFileSync(path.join(home, ".gemini", "antigravity-acp", "antigravity-oauth-token"), "{}");
	}
	const shim = path.join(dir, "agy-shim");
	fs.writeFileSync(
		shim,
		[
			"#!/bin/sh",
			'if [ "$1" = "--version" ]; then echo "1.6.6"; exit 0; fi',
			'if [ "$1" = "login" ]; then echo "Signed in as test@example.com (Google OAuth)."; exit 0; fi',
			`if [ "$1" = "acp" ]; then exec "${process.execPath}" "${FAKE_SERVER}"; fi`,
			"exit 1",
			"",
		].join("\n"),
		{ mode: 0o755 },
	);

	const prevEnv = ENV_KEYS.map((k) => [k, process.env[k]] as const);
	const prevCwd = process.cwd();
	for (const k of ENV_KEYS) delete process.env[k];
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HOME = home;
	process.env.AGY_BIN = shim;
	process.env.AGY_ENGINE = "acp";
	process.env.AGY_BRIDGE_TOOLS = "none";
	process.env.ACP_FAKE_SCENARIO = "happy";
	process.env.ACP_FAKE_LOG = logPath;
	process.chdir(workspace);
	cleanup = () => {
		process.chdir(prevCwd);
		for (const [k, v] of prevEnv) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		fs.rmSync(dir, { recursive: true, force: true });
	};

	const handlers: Record<string, Handler[]> = {};
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void> | void>();
	const pi = nooped({
		registerProvider: () => {},
		registerCommand: (name: string, o: { handler: (args: string, ctx: unknown) => Promise<void> | void }) => {
			commands.set(name, o.handler);
		},
		getSettings: () => ({}),
		getAllTools: () => [],
		getActiveTools: () => [],
		on: (name: string, handler: Handler) => {
			(handlers[name] ??= []).push(handler);
		},
	}) as unknown as ExtensionAPI;
	await factory(pi);
	return { commands, home };
}

async function doctorText(commands: Map<string, (args: string, ctx: unknown) => Promise<void> | void>): Promise<string> {
	const notes: string[] = [];
	const ui = { notify: (message: string) => notes.push(message), setStatus: () => {} };
	await commands.get("agy")!("doctor", { ui, mode: "tui", cwd: process.cwd() });
	return notes.join("\n");
}

describe("/agy doctor and ~/.gemini/antigravity-acp (issue #77)", () => {
	test("a token-bearing antigravity-acp dir is reported as another client's dir, not unused", async () => {
		const h = await setupHarness({ withAntigravityAcp: true });
		const text = await doctorText(h.commands);
		const dir = path.join(h.home, ".gemini", "antigravity-acp");
		expect(text).toContain(dir);
		expect(text).toContain("not used by this bridge");
		expect(text).toContain("--app-data-dir");
		expect(text).not.toMatch(/is unused/);
		expect(text).not.toMatch(/remove it manually/);
		// Doctor never touches the directory.
		expect(fs.existsSync(path.join(dir, "antigravity-oauth-token"))).toBe(true);
	});

	test("no antigravity-acp dir: the line is absent", async () => {
		const h = await setupHarness({ withAntigravityAcp: false });
		const text = await doctorText(h.commands);
		expect(text).not.toContain("antigravity-acp");
	});
});
