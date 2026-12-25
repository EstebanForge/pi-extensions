// Approval-gate startup through the real factory: the shadow bash replaces
// pi's bash for every model, so it must keep pi's shell settings, and the
// gate must stage even when bridgeTools hides every pi tool. Runs via the
// shared helper (tests/helpers/gate-session.ts): real session_start handlers
// in a scratch HOME, agent dir, and workspace with a stub agy (AGY_BIN).

import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeContext, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { globalBridgeEntry, probeModel, startSession } from "./helpers/gate-session.ts";
import type { AnyToolDefinition } from "../src/approval-gate.ts";

async function runBash(tool: AnyToolDefinition, command: string): Promise<string> {
	const result = await tool.execute("call-1", { command }, undefined, undefined, undefined as never);
	return result.content.map((c: { type: string; text?: string }) => (c.type === "text" ? c.text : "")).join("");
}

const gateOn = { engine: "stream-json", approvals: { gateMode: "shadow", mode: "allow" } };

test("gate startup: shadow bash keeps pi's shellCommandPrefix", { timeout: 30000 }, async () => {
	const session = await startSession(gateOn, { shellCommandPrefix: "export AGY_GATE_PROBE=prefixed" });
	try {
		const bash = session.tools.get("bash");
		assert.ok(bash, "gate on must register the bash shadow");
		assert.equal((await runBash(bash, 'printf %s "$AGY_GATE_PROBE"')).trim(), "prefixed");
	} finally {
		await session.shutdown();
	}
});

test("gate startup: shadow bash keeps pi's shellPath", { timeout: 30000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-shell-"));
	const shell = path.join(dir, "probe-shell");
	// A shell wrapper that marks every command it runs.
	fs.writeFileSync(shell, '#!/bin/sh\nexport AGY_SHELL_PROBE=wrapped\nexec /bin/sh "$@"\n', { mode: 0o755 });
	const session = await startSession(gateOn, { shellPath: shell });
	try {
		const bash = session.tools.get("bash");
		assert.ok(bash, "gate on must register the bash shadow");
		assert.equal((await runBash(bash, 'printf %s "$AGY_SHELL_PROBE"')).trim(), "wrapped");
	} finally {
		await session.shutdown();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("gate startup: shadow bash accepts a file:// shellPath like pi", { timeout: 30000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-shell-"));
	const shell = path.join(dir, "probe-shell");
	fs.writeFileSync(shell, '#!/bin/sh\nexport AGY_SHELL_PROBE=wrapped\nexec /bin/sh "$@"\n', { mode: 0o755 });
	const session = await startSession(gateOn, { shellPath: pathToFileURL(shell).href });
	try {
		const bash = session.tools.get("bash");
		assert.ok(bash, "gate on must register the bash shadow");
		assert.equal((await runBash(bash, 'printf %s "$AGY_SHELL_PROBE"')).trim(), "wrapped");
	} finally {
		await session.shutdown();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("gate startup: bridgeTools none still stages a forced gate", { timeout: 30000 }, async () => {
	const session = await startSession({ ...gateOn, bridgeTools: "none" }, {});
	try {
		for (const name of ["bash", "write", "edit"]) {
			assert.ok(session.tools.has(name), `bridgeTools none must not drop the ${name} shadow`);
		}
	} finally {
		await session.shutdown();
	}
});

test("gate startup: bridgeTools none with the gate off registers no shadows", { timeout: 30000 }, async () => {
	const session = await startSession(
		{ engine: "stream-json", bridgeTools: "none", approvals: { gateMode: "off" } },
		{},
	);
	try {
		for (const name of ["bash", "write", "edit"]) assert.ok(!session.tools.has(name), `unexpected ${name} shadow`);
	} finally {
		await session.shutdown();
	}
});

test("gate startup: a throwing getSettings still stages the gate", { timeout: 30000 }, async () => {
	// Shell fidelity is cosmetic; the gate must survive a host whose
	// getSettings throws (the twin falls back to default shell options).
	const session = await startSession(gateOn, () => {
		throw new Error("host skew: settings unavailable");
	});
	try {
		for (const name of ["bash", "write", "edit"]) {
			assert.ok(session.tools.has(name), `a throwing getSettings must not drop the ${name} shadow`);
		}
		const bash = session.tools.get("bash");
		assert.ok(bash, "gate on must register the bash shadow");
		assert.equal((await runBash(bash, "printf %s ok")).trim(), "ok");
	} finally {
		await session.shutdown();
	}
});

test("gate startup: bridgeTools none never registers the listener globally", { timeout: 30000 }, async () => {
	// none exposes no pi tools, so the global config entry would only
	// announce the listener to agy processes the user opted out of.
	const session = await startSession({ ...gateOn, bridgeTools: "none" }, {});
	try {
		assert.ok(session.tools.has("bash"), "gate must still stage under none");
		assert.equal(
			globalBridgeEntry(session.home).includes(`pi-bridge-${process.pid}`),
			false,
			"none must not write a global pi-bridge entry",
		);
	} finally {
		await session.shutdown();
	}
});

test("gate startup: normal bridge tools register the listener globally", { timeout: 30000 }, async () => {
	// Guard for the none skip: with tools exposed the global per-pid entry
	// is still written so global-config-only agy builds find the bridge.
	const session = await startSession(gateOn, {});
	try {
		assert.ok(
			globalBridgeEntry(session.home).includes(`pi-bridge-${process.pid}`),
			"normal bridge tools must keep the global pi-bridge entry",
		);
	} finally {
		await session.shutdown();
	}
});

test("gate startup: a staged gate clears the turn refusal", { timeout: 30000 }, async () => {
	// The success-path counterpart to the provider refusal: after a clean
	// stage, gateUnavailable must be cleared, or every gated session refuses
	// every turn until restart.
	const session = await startSession(gateOn, {});
	try {
		assert.ok(session.providerDef?.streamSimple, "session_start must register the provider");
		const stream = session.providerDef.streamSimple(
			{ ...probeModel },
			normalizeContext({
				systemPrompt: undefined,
				messages: [{ role: "user", content: "gate probe", timestamp: Date.now() }],
			}),
			{ cwd: process.cwd() } as unknown as SimpleStreamOptions,
		);
		const events: unknown[] = [];
		for await (const ev of stream) events.push(ev);
		assert.equal(
			events.some((e) => JSON.stringify(e).includes("approval gate is required but not active")),
			false,
			"a staged gate must not refuse turns",
		);
	} finally {
		await session.shutdown();
	}
});

test("gate startup: shadow mode refuses all three on collision and keeps turn refused", { timeout: 30000 }, async () => {
	const session = await startSession(gateOn, {}, [
		{ name: "bash", sourceInfo: { source: "npm:pi-processes", path: "/ext/pi-processes" } },
		{ name: "write", sourceInfo: { source: "builtin", path: "builtin:write" } },
		{ name: "edit", sourceInfo: { source: "builtin", path: "builtin:edit" } },
	]);
	try {
		for (const name of ["bash", "write", "edit"]) {
			assert.equal(session.tools.has(name), false, `collision must refuse ${name} shadow`);
		}
		assert.ok(session.providerDef?.streamSimple, "session_start must register the provider");
		const stream = session.providerDef.streamSimple(
			{ ...probeModel },
			normalizeContext({
				systemPrompt: undefined,
				messages: [{ role: "user", content: "gate probe", timestamp: Date.now() }],
			}),
			{ cwd: process.cwd() } as unknown as SimpleStreamOptions,
		);
		const events: unknown[] = [];
		for await (const ev of stream) events.push(ev);
		const dumped = JSON.stringify(events);
		assert.match(dumped, /approval gate is required but not active/);
		assert.match(dumped, /pi-processes/);
		assert.match(dumped, /dedicated/);
	} finally {
		await session.shutdown();
	}
});

test("gate startup: shadow mode stages when bash/write/edit are genuine builtins", { timeout: 30000 }, async () => {
	const session = await startSession(gateOn, {}, [
		{ name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" } },
		{ name: "write", sourceInfo: { source: "builtin", path: "builtin:write" } },
		{ name: "edit", sourceInfo: { source: "builtin", path: "builtin:edit" } },
	]);
	try {
		for (const name of ["bash", "write", "edit"]) {
			assert.ok(session.tools.has(name), `genuine builtin ${name} must allow shadow registration`);
		}
	} finally {
		await session.shutdown();
	}
});

test("gate startup: dedicated mode avoids bash/write/edit collisions and clears turn refusal", { timeout: 30000 }, async () => {
	const session = await startSession(
		{ engine: "stream-json", approvals: { gateMode: "dedicated", mode: "allow" } },
		{},
		[
			{ name: "bash", sourceInfo: { source: "npm:pi-processes", path: "/ext/pi-processes" } },
			{ name: "write", sourceInfo: { source: "npm:pi-processes", path: "/ext/pi-processes" } },
			{ name: "edit", sourceInfo: { source: "npm:pi-processes", path: "/ext/pi-processes" } },
		],
	);
	try {
		for (const name of ["bash", "write", "edit"]) {
			assert.equal(session.tools.has(name), false, `dedicated mode must not register ${name}`);
		}
		for (const name of ["agy_bash", "agy_write", "agy_edit"]) {
			assert.ok(session.tools.has(name), `dedicated mode must register ${name}`);
		}
		assert.ok(session.providerDef?.streamSimple, "session_start must register the provider");
		const stream = session.providerDef.streamSimple(
			{ ...probeModel },
			normalizeContext({
				systemPrompt: undefined,
				messages: [{ role: "user", content: "gate probe", timestamp: Date.now() }],
			}),
			{ cwd: process.cwd() } as unknown as SimpleStreamOptions,
		);
		const events: unknown[] = [];
		for await (const ev of stream) events.push(ev);
		assert.equal(
			events.some((e) => JSON.stringify(e).includes("approval gate is required but not active")),
			false,
			"a staged dedicated gate must not refuse turns",
		);
	} finally {
		await session.shutdown();
	}
});

test("gate startup: dedicated allow stays silent on every session start (issue #80)", { timeout: 30000 }, async () => {
	const errors: string[] = [];
	const origError = console.error;
	console.error = (...args: unknown[]) => {
		errors.push(args.map(String).join(" "));
	};
	try {
		const session = await startSession(
			{ engine: "stream-json", approvals: { gateMode: "dedicated", mode: "allow" } },
			{},
		);
		try {
			await session.restart();
			assert.equal(
				errors.some((line) => line.includes("approval-dedicated-allow")),
				false,
				"dedicated+allow must not warn on startup or /new",
			);
		} finally {
			await session.shutdown();
		}
	} finally {
		console.error = origError;
	}
});

test("gate startup: dedicated with gateTools all registers agy_read and agy_tool (issue #79)", { timeout: 30000 }, async () => {
	const session = await startSession(
		{ engine: "stream-json", approvals: { gateMode: "dedicated", mode: "ask", gateTools: "all" } },
		{},
	);
	try {
		for (const name of ["agy_bash", "agy_write", "agy_edit", "agy_read", "agy_tool"]) {
			assert.ok(session.tools.has(name), `gateTools all must register ${name}`);
		}
		const tool = session.tools.get("agy_tool");
		assert.ok(tool, "agy_tool registered");
		const props = (tool.parameters as { properties: Record<string, unknown> }).properties;
		assert.ok(props.tool, "agy_tool schema carries tool");
		assert.ok(props.args, "agy_tool schema carries args");
	} finally {
		await session.shutdown();
	}
});

test("gate startup: dedicated default coverage registers no agy_read or agy_tool", { timeout: 30000 }, async () => {
	const session = await startSession(
		{ engine: "stream-json", approvals: { gateMode: "dedicated", mode: "ask" } },
		{},
	);
	try {
		for (const name of ["agy_bash", "agy_write", "agy_edit"]) assert.ok(session.tools.has(name), `must register ${name}`);
		for (const name of ["agy_read", "agy_tool"]) assert.equal(session.tools.has(name), false, `must not register ${name}`);
	} finally {
		await session.shutdown();
	}
});

test("gate startup: shadow mode survives /new restart without colliding with itself", { timeout: 30000 }, async () => {
	const session = await startSession(gateOn, {}, [
		{ name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" } },
		{ name: "write", sourceInfo: { source: "builtin", path: "builtin:write" } },
		{ name: "edit", sourceInfo: { source: "builtin", path: "builtin:edit" } },
	]);
	try {
		for (const name of ["bash", "write", "edit"]) {
			assert.ok(session.tools.has(name), `initial startup must register ${name} shadow`);
		}
		await session.restart();
		assert.ok(session.providerDef?.streamSimple, "provider must remain registered");
		const stream = session.providerDef.streamSimple(
			{ ...probeModel },
			normalizeContext({
				systemPrompt: undefined,
				messages: [{ role: "user", content: "gate probe after /new", timestamp: Date.now() }],
			}),
			{ cwd: process.cwd() } as unknown as SimpleStreamOptions,
		);
		const events: unknown[] = [];
		for await (const ev of stream) events.push(ev);
		assert.equal(
			events.some((e) => JSON.stringify(e).includes("approval gate is required but not active")),
			false,
			"restarting after /new must not flag the bridge's own shadows as a collision",
		);
	} finally {
		await session.shutdown();
	}
});

test("gate startup: dedicated mode refuses when pi filters out agy_* tools", { timeout: 30000 }, async () => {
	const session = await startSession(
		{ engine: "stream-json", approvals: { gateMode: "dedicated", mode: "ask" } },
		{},
		[],
		{ blockedTools: ["agy_bash", "agy_write"] },
	);
	try {
		assert.ok(session.providerDef?.streamSimple, "session_start must register the provider");
		const stream = session.providerDef.streamSimple(
			{ ...probeModel },
			normalizeContext({
				systemPrompt: undefined,
				messages: [{ role: "user", content: "gate probe", timestamp: Date.now() }],
			}),
			{ cwd: process.cwd() } as unknown as SimpleStreamOptions,
		);
		const events: unknown[] = [];
		for await (const ev of stream) events.push(ev);
		const dumped = JSON.stringify(events);
		assert.match(dumped, /approval gate is required but not active/);
		assert.match(dumped, /agy_bash/);
		assert.match(dumped, /agy_write/);
		assert.match(dumped, /--tools/);
	} finally {
		await session.shutdown();
	}
});

test("gate startup: AskAntigravity surfaces shadow collision reason", { timeout: 30000 }, async () => {
	const session = await startSession({ ...gateOn, askTool: true }, {}, [
		{ name: "bash", sourceInfo: { source: "npm:pi-processes", path: "/ext/pi-processes" } },
		{ name: "write", sourceInfo: { source: "builtin", path: "builtin:write" } },
		{ name: "edit", sourceInfo: { source: "builtin", path: "builtin:edit" } },
	]);
	try {
		const ask = session.tools.get("AskAntigravity");
		assert.ok(ask, "askTool on must register AskAntigravity");
		const result = await ask.execute(
			"t1",
			{ prompt: "gate probe" },
			undefined,
			undefined,
			{ cwd: session.cwd, model: undefined } as never,
		);
		const text = result.content
			.map((c: { type: string; text?: string }) => (c.type === "text" ? c.text : ""))
			.join("\n");
		assert.match(text, /approval gate is required but not staged/);
		assert.match(text, /pi-processes/);
		assert.match(text, /dedicated/);
		assert.doesNotMatch(text, /Restart pi/);
	} finally {
		await session.shutdown();
	}
});
