// Unit tests for buildFullPrompt (src/provider.ts).
//
// G10: pi's composed system prompt (operating instructions + AGENTS.md files)
// is prepended as a delimited block on the FIRST prompt of a fresh agy
// conversation. Pure function: no I/O. Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { normalizeContext, type Api, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import {
	ACP_TOOL_NOTE,
	CODEMODE_NOTE,
	SYSTEM_PROMPT_END,
	SYSTEM_PROMPT_PREAMBLE,
	TOOL_PRIORITY_NOTE,
	ToolRoundTrips,
	buildFullPrompt,
	createStreamSimple,
} from "../src/provider.js";
import { resetSyspromptAgentForTests } from "../src/sysprompt-agent.js";
import { SessionStore } from "../src/sessions.js";
import type { StreamDriver, DriverTurnRequest } from "../src/driver.js";

const SYS = "You are pi. Follow AGENTS.md.";

test("fresh conversation: system prompt block is prepended", () => {
	const out = buildFullPrompt(SYS, "", "hello");
	assert.ok(out.startsWith(SYSTEM_PROMPT_PREAMBLE));
	assert.ok(out.includes(SYS));
	assert.ok(out.endsWith(`${SYSTEM_PROMPT_END}\n\n---\n\nhello`));
	// Delimiters wrap exactly one block.
	assert.equal(out.split(SYSTEM_PROMPT_PREAMBLE).length, 2);
	assert.equal(out.split(SYSTEM_PROMPT_END).length, 2);
});

test("no system prompt: plain passthrough (disabled or absent)", () => {
	// The call site passes undefined when config.systemPrompt is off or the
	// conversation is already bound.
	assert.equal(buildFullPrompt(undefined, "", "hello"), "hello");
});

test("tool priority note rides the system prompt gate, before END", () => {
	const out = buildFullPrompt(SYS, "", "hello");
	const iNote = out.indexOf(TOOL_PRIORITY_NOTE);
	assert.ok(iNote > out.indexOf(SYS), "note comes after the user's system prompt");
	assert.ok(iNote < out.indexOf(SYSTEM_PROMPT_END), "note stays inside the delimited block");
	// Same gate: no system prompt, no note.
	assert.equal(buildFullPrompt(undefined, "", "hello").includes(TOOL_PRIORITY_NOTE), false);
});

test("tool priority note routes subagent delegation through pi (issue #6)", () => {
	// Native tools are named so the model recognizes what to avoid.
	assert.match(TOOL_PRIORITY_NOTE, /invoke_subagent/);
	assert.match(TOOL_PRIORITY_NOTE, /manage_subagents/);
	// Conditional: a session with no pi delegation tool bridged must still
	// be allowed to use native spawns, or the model refuses legitimate work.
	assert.match(TOOL_PRIORITY_NOTE, /only if no pi delegation tool/i);
	// Native spawns run inside agy and are invisible to pi-side harnesses.
	assert.match(TOOL_PRIORITY_NOTE, /invisible to pi/i);
	// Ecosystem delegation tool names are listed verbatim so the model
	// recognizes them in its own tool list (pi-subagents' "subagent",
	// Claude Code-style "Agent").
	assert.match(TOOL_PRIORITY_NOTE, /for example subagent, Agent, agent_spawn/);
});

test("tool priority note makes image visibility and poll discipline explicit (2026-10-22 couch regression)", () => {
	// gemini-3.8-flash refused screenshots from priors and, after a STILL
	// RUNNING ack, never polled, so the pixels never arrived.
	assert.match(TOOL_PRIORITY_NOTE, /read tool returns image files as visible images/i);
	assert.match(TOOL_PRIORITY_NOTE, /never claim you cannot view images/i);
	assert.match(TOOL_PRIORITY_NOTE, /STILL RUNNING[^"]*?poll bridge_poll_result before (doing )?other work/i);
});

test("tool priority note forbids native background runs and timers", () => {
	// agy's background run_command and schedule timers rely on agy waking
	// itself after the reply ends. Nothing in pi waits for that: a
	// pi-subagents child exits as complete, and a self-wake in the main
	// session fails every bridge call with "no active antigravity turn".
	assert.doesNotMatch(TOOL_PRIORITY_NOTE, /background agents so you keep working/);
	assert.match(TOOL_PRIORITY_NOTE, /never let a native run_command go to the background/);
	assert.match(TOOL_PRIORITY_NOTE, /never use the native schedule tool/);
});

test("tool priority note caps native foreground waits under the idle cap", () => {
	// A foreground run_command emits no update frames; past pi's 5-minute
	// idle cap the turn and connection are killed. The note must bound
	// native waits instead of asking for full-command waits (issue #21).
	assert.match(TOOL_PRIORITY_NOTE, /WaitMsBeforeAsync at 0/);
	assert.match(TOOL_PRIORITY_NOTE, /under two minutes/);
});

test("empty-string system prompt is treated as absent", () => {
	assert.equal(buildFullPrompt("", "", "hello"), "hello");
});

test("ACP direct-builtin sessions append the stall-guard note; other shapes do not", () => {
	const out = buildFullPrompt(SYS, "", "hello", { acpToolsDirect: true });
	assert.ok(out.includes(ACP_TOOL_NOTE), "ACP note rides the prompt");
	// Inside the delimited block, after the shared note.
	const iShared = out.indexOf(TOOL_PRIORITY_NOTE);
	const iAcp = out.indexOf(ACP_TOOL_NOTE);
	assert.ok(iAcp > iShared && iAcp < out.indexOf(SYSTEM_PROMPT_END));
	// The fallback engines keep the byte-identical prompt of today.
	assert.equal(buildFullPrompt(SYS, "", "hello").includes(ACP_TOOL_NOTE), false);
	assert.equal(buildFullPrompt(SYS, "", "hello", { acpToolsDirect: false }).includes(ACP_TOOL_NOTE), false);
});

test("lean sessions suppress every tool note: the agent body is the protocol", () => {
	const out = buildFullPrompt(SYS, "", "hello", { lean: true });
	assert.equal(out.includes(TOOL_PRIORITY_NOTE), false);
	assert.equal(out.includes(ACP_TOOL_NOTE), false);
	assert.equal(out.includes(CODEMODE_NOTE), false);
	// The system-prompt block itself is untouched (gate unchanged).
	assert.ok(out.includes(SYS));
	assert.ok(out.includes(SYSTEM_PROMPT_PREAMBLE));
	assert.ok(out.includes(SYSTEM_PROMPT_END));
	// Digest and prompt delivery unchanged.
	const withDigest = buildFullPrompt(undefined, "DIGEST", "hello", { lean: true });
	assert.ok(withDigest.includes("DIGEST"));
	assert.ok(withDigest.includes("hello"));
	// Non-lean shapes keep every note (regression).
	assert.ok(buildFullPrompt(SYS, "", "hello", { lean: false }).includes(TOOL_PRIORITY_NOTE));
});

test("ACP stall-guard note steers long commands to bridge bash", () => {
	// Observed live 2026-11-26: agy on ACP ran a 10-minute sleep with its
	// native execute tool; the silent command hit the 5-minute stall guard
	// and was killed with no result. The note must bound native waits.
	assert.match(ACP_TOOL_NOTE, /Pi Bridge bash tool/);
	assert.match(ACP_TOOL_NOTE, /five minutes/);
	assert.match(ACP_TOOL_NOTE, /killed/);
	assert.match(ACP_TOOL_NOTE, /STILL RUNNING|poll/);
});

test("codemode and ACP notes compose after the shared note", () => {
	const out = buildFullPrompt(SYS, "", "hello", { codemodeOnly: true, acpToolsDirect: true });
	const iShared = out.indexOf(TOOL_PRIORITY_NOTE);
	const iAcp = out.indexOf(ACP_TOOL_NOTE);
	const iCode = out.indexOf(CODEMODE_NOTE);
	assert.ok(iShared >= 0 && iAcp > iShared && iCode > iAcp);
});

test("ACP note gating probes bash activity, not just config (factory level)", async () => {
	type Probe = boolean | ((name: string) => boolean);
	const mkHarness = (probe: Probe): Harness => {
		const seen: { opts?: DriverTurnRequest } = {};
		const driver: StreamDriver = {
			run: async (opts: DriverTurnRequest) => {
				seen.opts = opts;
				return {
					id: "fake-turn",
					outcome: Promise.resolve({
						status: "OK",
						response: "ok",
						finished: true,
						aborted: false,
						conversationId: "conv-acp-note",
					}),
					next: async () => null,
					pushExternal: () => {},
				};
			},
		} as unknown as StreamDriver;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-note-"));
		const streamSimple = createStreamSimple({
			entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
			store: new SessionStore(path.join(dir, "sessions.json")),
			driver,
			acpDriver: driver,
			roundTrips: new ToolRoundTrips(driver),
			engine: "acp",
			hasActiveTool:
				typeof probe === "function"
					? probe
					: (name: string) => probe || name !== "bash",
		});
		return { seen, streamSimple, dir };
	};
	await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined }, async () => {
		resetSyspromptAgentForTests();
		const on = mkHarness(true);
		const off = mkHarness(false);
		const stale = mkHarness(() => {
			throw new Error("stale pi handle after /reload");
		});
		try {
			await runTurn(on, "hello", SYS);
			await runTurn(off, "hello", SYS);
			// A throwing probe is the stale-handle case (codemodeNote guards the
			// same throw); the note must fall back to riding, not kill the turn.
			await runTurn(stale, "hello", SYS);
			assert.ok(String(on.seen.opts?.prompt).includes(ACP_TOOL_NOTE), "bash active: note rides the inline ACP prompt");
			assert.equal(String(off.seen.opts?.prompt).includes(ACP_TOOL_NOTE), false, "bash inactive: the note must not advertise tools pi does not have");
			assert.ok(String(stale.seen.opts?.prompt).includes(ACP_TOOL_NOTE), "throwing probe: note rides via the true fallback and the turn completes");
			assert.ok(String(on.seen.opts?.prompt).includes(TOOL_PRIORITY_NOTE));
		} finally {
			fs.rmSync(on.dir, { recursive: true, force: true });
			fs.rmSync(off.dir, { recursive: true, force: true });
			fs.rmSync(stale.dir, { recursive: true, force: true });
		}
	});
});

test("order: system prompt block, then digest, then user prompt", () => {
	const out = buildFullPrompt(SYS, "[pi compaction summary]\nwe chose sqlite", "do it");
	const iSys = out.indexOf(SYS);
	const iDigest = out.indexOf("we chose sqlite");
	const iPrompt = out.indexOf("do it");
	assert.ok(iSys >= 0 && iDigest > iSys && iPrompt > iDigest);
});

test("digest without system prompt keeps digest preamble + prompt", () => {
	const out = buildFullPrompt(undefined, "digest-body", "hello");
	assert.ok(out.includes("\n\ndigest-body\n\n---\n\nhello"));
});

// --- G10 gating (fresh-vs-bound conversation) --------------------------------
// buildFullPrompt is pure; the DECISION lives in runTurnDriver
// (config.systemPrompt && !existing?.conversationId). On stream-json the
// delivery is a staged agent file via --agent, NOT prompt text: agy's
// ~25KB single-line cap silently drops over-cap turns and poisons the
// conversation (issue #2, probed 2026-09-30). Drive the real streamSimple
// with a fake driver and assert on the actual request handed to driver.run.

const model: Model<Api> = {
	id: "gemini-flash",
	name: "Gemini 3.6 Flash (Medium)",
	api: "agy-bridge" as Api,
	provider: "antigravity",
	baseUrl: "agy-bridge://antigravity",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

function contextWith(prompt: string, systemPrompt?: string): TranscriptContext {
	return normalizeContext({
		systemPrompt,
		messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
	});
}

interface Harness {
	seen: { opts?: DriverTurnRequest };
	streamSimple: ReturnType<typeof createStreamSimple>;
	dir: string;
}

type HarnessLogs = Array<{ event: string; data?: unknown; level?: string }>;

function gateHarness(logs: HarnessLogs = []): Harness {
	const seen: { opts?: DriverTurnRequest } = {};
	const driver: StreamDriver = {
		run: async (opts: DriverTurnRequest) => {
			seen.opts = opts;
			return {
				id: "fake-turn",
				outcome: Promise.resolve({
					status: "OK",
					response: "ok",
					finished: true,
					aborted: false,
					conversationId: "conv-g10",
				}),
				next: async () => null,
				pushExternal: () => {},
			};
		},
	} as unknown as StreamDriver;
	// One tmp dir = one stable session key (cwd-based) across both turns.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sysprompt-"));
	const streamSimple = createStreamSimple({
		entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
		store: new SessionStore(path.join(dir, "sessions.json")),
		driver,
		roundTrips: new ToolRoundTrips(driver),
		log: (event, data, level) => logs.push({ event, data, level }),
	});
	return { seen, streamSimple, dir };
}

async function runTurn(h: Harness, prompt: string, systemPrompt?: string): Promise<void> {
	const stream = h.streamSimple(
		model,
		contextWith(prompt, systemPrompt),
		{ cwd: h.dir } as unknown as SimpleStreamOptions,
	);
	for await (const ev of stream) void ev;
}

function withEnv(values: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
	const prev: Record<string, string | undefined> = {};
	for (const [k, v] of Object.entries(values)) {
		prev[k] = process.env[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	return fn().finally(() => {
		for (const [k, v] of Object.entries(prev)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});
}

test("gate: fresh conversation stages the system prompt as an agent, not prompt text", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-gate-agents-"));
	await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined, AGY_AGENTS_ROOT: root }, async () => {
		resetSyspromptAgentForTests();
		const h = gateHarness();
		try {
			await runTurn(h, "hello", SYS);
			// The prompt line carries ONLY the user message: the block must not
			// ride it (the cap drop is the bug being fixed).
			assert.equal(h.seen.opts?.prompt, "hello");
			const agent = h.seen.opts?.agent ?? "";
			assert.ok(agent.startsWith("pi-bridge-sys-"), "carrier agent passed via --agent");
			const md = fs.readFileSync(path.join(root, agent, "agent.md"), "utf8");
			assert.ok(md.includes(SYS));
			assert.ok(md.includes(TOOL_PRIORITY_NOTE));
		} finally {
			fs.rmSync(h.dir, { recursive: true, force: true });
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

test("staged carrier logs the sysprompt-scrub telemetry (issue #30)", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-gate-agents-"));
	await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined, AGY_AGENTS_ROOT: root }, async () => {
		resetSyspromptAgentForTests();
		const logs: HarnessLogs = [];
		const h = gateHarness(logs);
		try {
			const sys = [
				"You are a coding assistant running inside pi, a coding agent harness. Help users inspect files.",
				"",
				"- When asked about: extensions (docs/extensions.md, examples/extensions/), themes (docs/themes.md)",
			].join("\n");
			await runTurn(h, "hello", sys);
			const agent = h.seen.opts?.agent ?? "";
			assert.ok(agent.startsWith("pi-bridge-sys-"), "carrier agent passed via --agent");
			// Separates "scrub ran, still 429" from "pi reworded upstream and
			// the scrub no longer matches" when the backend rejects a carrier.
			const ev = logs.find((l) => l.event === "sysprompt-scrub");
			assert.ok(ev, "sysprompt-scrub telemetry event expected");
			assert.deepEqual(ev.data, { opening: true, docsLine: true });
			const md = fs.readFileSync(path.join(root, agent, "agent.md"), "utf8");
			assert.equal(md.includes("running inside pi, a coding agent harness"), false);
			assert.equal(md.includes("When asked about: extensions"), false);
			assert.ok(md.includes("running inside the pi coding agent harness"));
		} finally {
			fs.rmSync(h.dir, { recursive: true, force: true });
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

test("gate: bound conversation keeps the carrier agent and never re-sends the block", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-gate-agents-"));
	await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined, AGY_AGENTS_ROOT: root }, async () => {
		resetSyspromptAgentForTests();
		const h = gateHarness();
		try {
			await runTurn(h, "hello", SYS);
			await runTurn(h, "turn two", SYS);
			// Turn 1 bound conv-g10 via the outcome; turn 2 must ride agy's own
			// history with the bare user message only. The agent name stays
			// stable so the driver profile never drifts on "agent".
			assert.equal(h.seen.opts?.prompt, "turn two");
			assert.ok((h.seen.opts?.agent ?? "").startsWith("pi-bridge-sys-"));
		} finally {
			fs.rmSync(h.dir, { recursive: true, force: true });
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

test("gate: systemPrompt off suppresses the block and the carrier agent", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-gate-agents-"));
	await withEnv({ AGY_SYSTEM_PROMPT: "off", AGY_AGENT: undefined, AGY_AGENTS_ROOT: root }, async () => {
		resetSyspromptAgentForTests();
		const h = gateHarness();
		try {
			await runTurn(h, "hello", SYS);
			assert.equal(h.seen.opts?.prompt, "hello");
			assert.equal(h.seen.opts?.agent, undefined);
		} finally {
			fs.rmSync(h.dir, { recursive: true, force: true });
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

test("gate: a user-configured agent wins; the block falls back inline (never clobber)", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-gate-agents-"));
	await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: "my-own-agent", AGY_AGENTS_ROOT: root }, async () => {
		resetSyspromptAgentForTests();
		const h = gateHarness();
		try {
			await runTurn(h, "hello", SYS);
			assert.equal(h.seen.opts?.agent, "my-own-agent");
			const prompt = h.seen.opts?.prompt ?? "";
			assert.ok(prompt.startsWith(SYSTEM_PROMPT_PREAMBLE));
			assert.ok(prompt.includes(SYS));
			// Nothing staged: the user's agent directory stays untouched.
			assert.equal(fs.readdirSync(root).length, 0);
		} finally {
			fs.rmSync(h.dir, { recursive: true, force: true });
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

test("codemode note rides the gate only when requested", () => {
	// Default: the plain note, no codemode redirection.
	const plain = buildFullPrompt(SYS, "", "hello");
	assert.equal(plain.includes("codemode configuration"), false);
	// Codemode configuration: the note redirects the file-tool instruction
	// into scripts, still inside the delimited block.
	const cm = buildFullPrompt(SYS, "", "hello", { codemodeOnly: true });
	assert.ok(cm.includes("codemode configuration"), "the codemode note is present");
	assert.ok(cm.indexOf("codemode configuration") > cm.indexOf(TOOL_PRIORITY_NOTE), "it follows the tool priority note");
	assert.ok(cm.indexOf("codemode configuration") < cm.indexOf(SYSTEM_PROMPT_END), "it stays inside the delimited block");
	// No system prompt, no note either (same gate as the priority note).
	assert.equal(buildFullPrompt(undefined, "", "hello", { codemodeOnly: true }).includes("codemode configuration"), false);
});
