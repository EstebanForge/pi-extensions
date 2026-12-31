// Unit tests for buildFullPrompt (src/provider.ts).
//
// G10: pi's composed system prompt (operating instructions + AGENTS.md files)
// is prepended as a delimited block on the FIRST prompt of a fresh agy
// conversation. Pure function: no I/O. Run: npm test

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { normalizeContext, type Api, type Message, type Model, type SimpleStreamOptions, type TranscriptContext, type Usage } from "@earendil-works/pi-ai";
import {
	acpToolNote,
	CODEMODE_MIXED_NOTE,
	CODEMODE_NOTE,
	SYS_PROMPT_UPDATE_CAP,
	SYSTEM_PROMPT_END,
	ELICITATION_NOTE,
	SYSTEM_PROMPT_DELTA_PREAMBLE,
	SYSTEM_PROMPT_PREAMBLE,
	SYSTEM_PROMPT_UPDATE_PREAMBLE,
	TOOL_PRIORITY_NOTE,
	ToolRoundTrips,
	_resetDeliveredSysPromptsForTests,
	buildFullPrompt,
	createStreamSimple,
	hashSysPrompt,
	normalizeSysPromptForHash,
	planSystemPrompt,
	rotateSessionOnCompaction,
	sessionKey,
	sysPromptSuffixDelta,
} from "../src/provider.ts";
import { stripBridgeScaffolding } from "../src/session-import.ts";
import { COMPACT_RETURN_SENTENCE, leanAgentBody } from "../src/lean-agent.ts";
import { PI_DEFAULT_TOOL_NAMES } from "../src/builtin-tools.ts";
import { PROMPT_APPEND_FILE, readPromptAppendix } from "../src/prompt-append.ts";
import { resetSyspromptAgentForTests } from "../src/sysprompt-agent.ts";
import { SessionStore } from "../src/sessions.ts";
import type { StreamDriver, DriverTurnRequest } from "../src/driver.ts";
import type { DriverActivity, TurnHandle, TurnOutcome } from "../src/driver-types.ts";

const SYS = "You are pi. Follow AGENTS.md.";
const ACP_NOTE_BASH = acpToolNote(["read", "bash", "edit", "write", "grep", "find", "ls"]);
const ACP_NOTE_ALL = acpToolNote(PI_DEFAULT_TOOL_NAMES);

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
	const out = buildFullPrompt(SYS, "", "hello", { acpNote: ACP_NOTE_BASH });
	assert.ok(out.includes(ACP_NOTE_BASH), "ACP note rides the prompt");
	// Inside the delimited block, after the shared note.
	const iShared = out.indexOf(TOOL_PRIORITY_NOTE);
	const iAcp = out.indexOf(ACP_NOTE_BASH);
	assert.ok(iAcp > iShared && iAcp < out.indexOf(SYSTEM_PROMPT_END));
	// Issue #65: real-filesystem-path guidance rides ACP_NOTE_BASH, not TOOL_PRIORITY_NOTE.
	assert.equal(TOOL_PRIORITY_NOTE.includes("view_file only read brain artifacts"), false);
	assert.equal(TOOL_PRIORITY_NOTE.includes("Pi Bridge tools ("), false);
	assert.match(ACP_NOTE_BASH, /view_file only read brain artifacts/);
	assert.match(ACP_NOTE_BASH, /Pi Bridge file tools/);
	// The fallback engines keep the byte-identical prompt of today.
	assert.equal(buildFullPrompt(SYS, "", "hello").includes(ACP_NOTE_BASH), false);
	assert.equal(buildFullPrompt(SYS, "", "hello").includes("view_file only read brain artifacts"), false);
	assert.equal(buildFullPrompt(SYS, "", "hello", { acpNote: "" }).includes(ACP_NOTE_BASH), false);
});

test("lean sessions suppress every tool note: the agent body is the protocol", () => {
	const out = buildFullPrompt(SYS, "", "hello", { lean: true });
	assert.equal(out.includes(TOOL_PRIORITY_NOTE), false);
	assert.equal(out.includes(ACP_NOTE_BASH), false);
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

test("ACP note builder: lists only active builtins, names the active shell, empty without a shell (issue #83)", () => {
	const bashOnly = acpToolNote(["read", "bash", "edit", "write"]);
	assert.match(bashOnly, /Pi Bridge tools \(read, bash, edit, write\)/);
	assert.match(bashOnly, /Pi Bridge bash tool/);
	assert.equal(bashOnly.includes("powershell"), false);
	const psOnly = acpToolNote(["read", "powershell", "edit", "write"]);
	assert.match(psOnly, /Pi Bridge tools \(read, powershell, edit, write\)/);
	assert.match(psOnly, /Pi Bridge powershell tool/);
	assert.equal(psOnly.includes("bash"), false);
	const both = acpToolNote([...PI_DEFAULT_TOOL_NAMES]);
	assert.match(both, /Pi Bridge shell tools \(bash or powershell\)/);
	assert.equal(acpToolNote(["read", "edit", "write"]), "", "no shell: no note");
});

test("ACP stall-guard note steers long commands to bridge bash", () => {
	// Observed live 2026-11-26: agy on ACP ran a 10-minute sleep with its
	// native execute tool; the silent command hit the 5-minute stall guard
	// and was killed with no result. The note must bound native waits.
	assert.match(ACP_NOTE_BASH, /Pi Bridge bash tool/);
	assert.match(ACP_NOTE_BASH, /five minutes/);
	assert.match(ACP_NOTE_BASH, /killed/);
	assert.match(ACP_NOTE_BASH, /STILL RUNNING|poll/);
});

test("codemode note names no pi tools: the live script surface is the truth (issue #48 follow-up)", () => {
	// pi's active set varies per session (defaultTools, --tools, /reload); ls is
	// a builtin the default set omits, so a hard-coded callable list makes the
	// model call tools.<name>() entries the scripts cannot resolve.
	for (const name of ["read", "ls", "grep", "find", "edit", "write", "bash", "powershell"]) {
		assert.equal(CODEMODE_NOTE.includes(`tools.${name}`), false);
	}
	// The note must still redirect work into scripts and hand the model the
	// dynamic discovery surface instead of any enumerated list.
	assert.match(CODEMODE_NOTE, /tools\.<name>\(args\)/);
	assert.match(CODEMODE_NOTE, /ALL_TOOLS/);
	// Discovery follows pi 1.12's api() lookup, not the legacy helpers (#84).
	assert.match(CODEMODE_NOTE, /api\(/);
	assert.match(CODEMODE_NOTE, /query:/);
	assert.doesNotMatch(CODEMODE_NOTE, /describeTool|searchTools/);
	assert.doesNotMatch(CODEMODE_NOTE, /takes one argument/);
});

test("codemode note states the codemode argument shape so no manifest read is needed (issue #52)", () => {
	// agy lists pi-bridge tools lazily; fresh sessions burned a first native
	// read_file on codemode.json just to learn the single-argument shape.
	assert.match(CODEMODE_NOTE, /\{\s*"code"\s*:/);
	assert.match(CODEMODE_NOTE, /codemode\.json/);
});

test("codemode note and lean body share the compact-return sentence (issue #52)", () => {
	assert.ok(CODEMODE_NOTE.includes(COMPACT_RETURN_SENTENCE));
	assert.ok(
		leanAgentBody({ codemodeDirect: true, tools: [{ name: "codemode" }] }).includes(COMPACT_RETURN_SENTENCE),
	);
});

test("codemode note keeps returns small and recovers spills in-script, naming no pi tool (issue #52)", () => {
	// ~8 KB aims under the spill threshold the reporter observed (~10-12 KB,
	// issue #52, one host); the hint is soft guidance, not a codemode contract
	// (tokens are not bytes).
	assert.match(CODEMODE_NOTE, /8 ?KB/);
	assert.match(CODEMODE_NOTE, /output\.txt/);
	for (const name of ["read", "ls", "grep", "find", "edit", "write", "bash", "powershell"]) {
		assert.equal(CODEMODE_NOTE.includes(`tools.${name}`), false);
	}
});

test("codemode and ACP notes compose after the shared note", () => {
	const out = buildFullPrompt(SYS, "", "hello", { codemodeOnly: true, acpNote: ACP_NOTE_BASH });
	const iShared = out.indexOf(TOOL_PRIORITY_NOTE);
	const iAcp = out.indexOf(ACP_NOTE_BASH);
	const iCode = out.indexOf(CODEMODE_NOTE);
	assert.ok(iShared >= 0 && iAcp > iShared && iCode > iAcp);
});

test("mixed codemode note states the pair call shape, defers single ops to direct calls (issue #55)", () => {
	assert.match(CODEMODE_MIXED_NOTE, /bridge_call_tool/);
	assert.match(CODEMODE_MIXED_NOTE, /"code"/);
	assert.match(CODEMODE_MIXED_NOTE, /directly for single operations/);
	assert.match(CODEMODE_MIXED_NOTE, /ALL_TOOLS/);
	assert.match(CODEMODE_MIXED_NOTE, /api\(/);
	assert.doesNotMatch(CODEMODE_MIXED_NOTE, /describeTool|searchTools/);
	// A proxied codemode has no manifest of its own to read.
	assert.doesNotMatch(CODEMODE_MIXED_NOTE, /codemode\.json/);
	assert.match(CODEMODE_MIXED_NOTE, /return only what the answer needs/);
	assert.match(CODEMODE_MIXED_NOTE, /under 8 KB/);
	// CODEMODE_NOTE's premise is false in a mixed catalog: direct tools ARE
	// in the engine's tool list there, so that wording must never ride.
	assert.doesNotMatch(CODEMODE_MIXED_NOTE, /not in your tool list/);
});

test("mixed codemode note and ACP note compose; the two codemode notes never ride together (issue #55)", () => {
	const out = buildFullPrompt(SYS, "", "hello", { codemodeMixed: true, acpNote: ACP_NOTE_BASH });
	const iShared = out.indexOf(TOOL_PRIORITY_NOTE);
	const iAcp = out.indexOf(ACP_NOTE_BASH);
	const iMixed = out.indexOf(CODEMODE_MIXED_NOTE);
	assert.ok(iShared >= 0 && iAcp > iShared && iMixed > iAcp);
	const solo = buildFullPrompt(SYS, "", "hello", { codemodeMixed: true });
	assert.equal(solo.includes(CODEMODE_NOTE), false);
	assert.equal(solo.includes(CODEMODE_MIXED_NOTE), true);
});

test("ACP note gating probes shell activity, not just config (factory level)", async () => {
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
					: (name: string) => probe || (name !== "bash" && name !== "powershell"),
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
		// Issue #83: a Windows-style set with only powershell (no bash) must
		// still get the note, naming powershell instead of bash.
		const psOnly = mkHarness((name) => ["read", "powershell", "edit", "write"].includes(name));
		try {
			await runTurn(on, "hello", SYS);
			await runTurn(off, "hello", SYS);
			// A throwing probe is the stale-handle case (codemodeNote guards the
			// same throw); the note must fall back to riding, not kill the turn.
			await runTurn(stale, "hello", SYS);
			await runTurn(psOnly, "hello", SYS);
			assert.ok(String(on.seen.opts?.prompt).includes(ACP_NOTE_ALL), "shells active: note rides the inline ACP prompt");
			assert.equal(String(off.seen.opts?.prompt).includes("[ACP note:"), false, "no shell active: the note must not advertise tools pi does not have");
			assert.equal(String(off.seen.opts?.prompt).includes("view_file only read brain artifacts"), false, "no shell active: no brain-artifact file-tool redirect");
			assert.ok(String(stale.seen.opts?.prompt).includes(ACP_NOTE_BASH), "throwing probe: note rides via the fallback (no powershell off Windows) and the turn completes");
			assert.ok(String(on.seen.opts?.prompt).includes(TOOL_PRIORITY_NOTE));
			const psPrompt = String(psOnly.seen.opts?.prompt);
			assert.ok(psPrompt.includes("Pi Bridge tools (read, powershell, edit, write)"), "powershell-only: note lists the active builtins");
			assert.ok(psPrompt.includes("Pi Bridge powershell tool"), "powershell-only: note steers long commands to powershell");
			assert.equal(psPrompt.includes("bash"), false, "powershell-only: no bash mention");
		} finally {
			fs.rmSync(on.dir, { recursive: true, force: true });
			fs.rmSync(off.dir, { recursive: true, force: true });
			fs.rmSync(stale.dir, { recursive: true, force: true });
			fs.rmSync(psOnly.dir, { recursive: true, force: true });
		}
	});
	await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined, AGY_BRIDGE_TOOLS: "none" }, async () => {
		resetSyspromptAgentForTests();
		const none = mkHarness(true);
		try {
			await runTurn(none, "hello", SYS);
			assert.equal(String(none.seen.opts?.prompt).includes("[ACP note:"), false, "bridgeTools=none: no ACP note");
			assert.equal(String(none.seen.opts?.prompt).includes("view_file only read brain artifacts"), false, "bridgeTools=none: no brain-artifact file-tool redirect");
		} finally {
			fs.rmSync(none.dir, { recursive: true, force: true });
		}
	});
});

test("mixed codemode note gates on the live bridged catalog (issue #55)", async () => {
	type Catalog = (name: string) => boolean;
	const mkHarness = (catalog: Catalog): Harness => {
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
						conversationId: "conv-mixed-note",
					}),
					next: async () => null,
					pushExternal: () => {},
				};
			},
		} as unknown as StreamDriver;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mixed-note-"));
		const streamSimple = createStreamSimple({
			entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
			store: new SessionStore(path.join(dir, "sessions.json")),
			driver,
			roundTrips: new ToolRoundTrips(driver),
			engine: "acp",
			acpDriver: driver,
			hasActiveTool: () => true,
			catalogHasTool: catalog,
		});
		return { seen, streamSimple, dir };
	};
	await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined }, async () => {
		resetSyspromptAgentForTests();
		const bridged = mkHarness((name) => name === "codemode");
		const absent = mkHarness(() => false);
		try {
			await runTurn(bridged, "hello", SYS);
			await runTurn(absent, "hello", SYS);
			assert.ok(String(bridged.seen.opts?.prompt).includes(CODEMODE_MIXED_NOTE), "codemode in the bridged catalog: the mixed note rides");
			assert.equal(String(absent.seen.opts?.prompt).includes(CODEMODE_MIXED_NOTE), false, "codemode absent (inactive or hidden): no note for a tool the engine cannot call");
		} finally {
			fs.rmSync(bridged.dir, { recursive: true, force: true });
			fs.rmSync(absent.dir, { recursive: true, force: true });
		}
	});
});

test("codemode-mode note gates on the bridged catalog too: a session hide suppresses it (issue #55 probe fix)", async () => {
	type Catalog = (name: string) => boolean;
	const mkHarness = (catalog: Catalog): Harness => {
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
						conversationId: "conv-cm-note-hide",
					}),
					next: async () => null,
					pushExternal: () => {},
				};
			},
		} as unknown as StreamDriver;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-note-hide-"));
		const streamSimple = createStreamSimple({
			entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
			store: new SessionStore(path.join(dir, "sessions.json")),
			driver,
			roundTrips: new ToolRoundTrips(driver),
			engine: "acp",
			acpDriver: driver,
			// Active in pi (hasActiveTool true) yet absent from the bridged
			// catalog: the /agy tools hide codemode case the old probe missed.
			hasActiveTool: () => true,
			catalogHasTool: catalog,
		});
		return { seen, streamSimple, dir };
	};
	await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined, AGY_BRIDGE_TOOLS: "codemode" }, async () => {
		resetSyspromptAgentForTests();
		const shown = mkHarness((name) => name === "codemode");
		const hidden = mkHarness(() => false);
		try {
			await runTurn(shown, "hello", SYS);
			await runTurn(hidden, "hello", SYS);
			assert.ok(String(shown.seen.opts?.prompt).includes(CODEMODE_NOTE));
			assert.equal(String(hidden.seen.opts?.prompt).includes(CODEMODE_NOTE), false, "a session hide must suppress the note even though pi still reports the tool active");
		} finally {
			fs.rmSync(shown.dir, { recursive: true, force: true });
			fs.rmSync(hidden.dir, { recursive: true, force: true });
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

// --- Mid-session system prompt updates (issue #45) ---------------------------
// The digest path re-reads pi's CURRENT system prompt every turn; a bound
// conversation whose prompt changed ships one update block (ACP only).
// planSystemPrompt is the pure decision; the tests below pin its table, the
// update block shape, and the end-to-end delivery/claim behavior.

const sha = (t: string): string => createHash("sha256").update(t).digest("hex");
const SYS2 = "You are pi in plan mode. Read-only until the plan is approved.";

interface PlanInput {
	enabled?: boolean;
	engineIsAcp?: boolean;
	current?: string;
	bound?: boolean;
	storedHash?: string;
	storedUpdates?: number;
	plain?: boolean;
}

const plan = (i: PlanInput = {}) =>
	planSystemPrompt({
		enabled: i.enabled ?? true,
		engineIsAcp: i.engineIsAcp ?? true,
		current: i.current,
		bound: i.bound ?? false,
		storedHash: i.storedHash,
		storedUpdates: i.storedUpdates,
		plain: i.plain ?? true,
	});

test("planner: disabled config ships nothing and preserves the record", () => {
	assert.deepEqual(plan({ enabled: false, current: SYS, bound: true, storedHash: sha(SYS), storedUpdates: 2 }), {
		ship: null,
		capped: false,
		claimHash: sha(SYS),
		claimUpdates: 2,
	});
	// Nothing stored: nothing claimed.
	assert.deepEqual(plan({ enabled: false, current: SYS }), { ship: null, capped: false, claimHash: undefined, claimUpdates: undefined });
});

test("planner: fresh conversation ships the block and zeroes the count", () => {
	assert.deepEqual(plan({ current: SYS }), { ship: "fresh", capped: false, claimHash: sha(SYS), claimUpdates: 0 });
});

test("planner: bound conversation with an unchanged prompt ships nothing", () => {
	assert.deepEqual(plan({ current: SYS, bound: true, storedHash: sha(SYS), storedUpdates: 3 }), {
		ship: null,
		capped: false,
		claimHash: sha(SYS),
		claimUpdates: 3,
	});
});

test("planner: bound conversation with a changed prompt ships one update", () => {
	assert.deepEqual(plan({ current: SYS2, bound: true, storedHash: sha(SYS), storedUpdates: 1 }), {
		ship: "update",
		capped: false,
		claimHash: sha(SYS2),
		claimUpdates: 2,
	});
	// A -> B -> A toggles ship again: the hash compares against the LAST
	// delivered prompt, not the conversation's first.
	assert.deepEqual(plan({ current: SYS, bound: true, storedHash: sha(SYS2), storedUpdates: 2 }).ship, "update");
});

test("planner: legacy bound record (no stored hash) adopts the baseline without shipping", () => {
	// A record written before this feature carries no hash. Re-shipping the
	// block to every existing conversation would fire once per session on
	// upgrade; adopting the current prompt as baseline costs at most one
	// missed change made while pi was down.
	assert.deepEqual(plan({ current: SYS, bound: true }), { ship: null, capped: false, claimHash: sha(SYS), claimUpdates: 0 });
});

test("planner: removed or empty prompt ships nothing", () => {
	// Nothing to replace with; the old block stays agy's latest instruction.
	assert.deepEqual(plan({ bound: true, storedHash: sha(SYS), storedUpdates: 1 }), {
		ship: null,
		capped: false,
		claimHash: sha(SYS),
		claimUpdates: 1,
	});
});

test("planner: stream-json never ships updates (staged agent carrier is per process)", () => {
	assert.deepEqual(plan({ current: SYS2, bound: true, storedHash: sha(SYS), storedUpdates: 0, engineIsAcp: false }), {
		ship: null,
		capped: false,
		claimHash: sha(SYS),
		claimUpdates: 0,
	});
});

test("planner: non-plain turns (resume, late redelivery) defer the update", () => {
	// The hash stays unclaimed so the next plain turn re-detects and ships.
	assert.deepEqual(plan({ current: SYS2, bound: true, storedHash: sha(SYS), storedUpdates: 0, plain: false }), {
		ship: null,
		capped: false,
		claimHash: sha(SYS),
		claimUpdates: 0,
	});
});

test(`planner: churning prompts stop at the cap (${SYS_PROMPT_UPDATE_CAP} updates)`, () => {
	const below = plan({ current: "P", bound: true, storedHash: sha("O"), storedUpdates: SYS_PROMPT_UPDATE_CAP - 1 });
	assert.equal(below.ship, "update");
	const at = plan({ current: "P", bound: true, storedHash: sha("O"), storedUpdates: SYS_PROMPT_UPDATE_CAP });
	assert.deepEqual(at, { ship: null, capped: true, claimHash: sha("O"), claimUpdates: SYS_PROMPT_UPDATE_CAP });
});

test("buildFullPrompt: the update flag swaps the preamble, keeps the block shape", () => {
	const out = buildFullPrompt(SYS2, "", "hello", { sysPromptUpdate: true });
	assert.ok(out.startsWith(SYSTEM_PROMPT_UPDATE_PREAMBLE));
	assert.ok(out.includes(SYS2));
	assert.ok(out.endsWith(`${SYSTEM_PROMPT_END}\n\n---\n\nhello`));
	assert.equal(out.includes(SYSTEM_PROMPT_PREAMBLE), false, "the fresh preamble must not coexist with the update preamble");
	assert.equal(out.split(SYSTEM_PROMPT_END).length, 2, "exactly one delimited block");
	// Notes stay inside the block (same composition as the fresh block).
	const noted = buildFullPrompt(SYS2, "", "hello", { sysPromptUpdate: true, acpNote: ACP_NOTE_BASH });
	assert.ok(noted.indexOf(ACP_NOTE_BASH) < noted.indexOf(SYSTEM_PROMPT_END));
});

test("buildFullPrompt: update flag without a prompt is a plain passthrough", () => {
	assert.equal(buildFullPrompt(undefined, "", "hello", { sysPromptUpdate: true }), "hello");
});

// --- ACP delivery + claim integration (fake driver, real store) --------------

function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function ownTurn(text: string, ts = 2000): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "agy-bridge" as never,
		provider: "antigravity",
		model: "gemini-flash",
		usage: zeroUsage(),
		stopReason: "stop",
		timestamp: ts,
	};
}

interface TurnScript {
	conversationId: string;
	outcome?: TurnOutcome;
	activities?: DriverActivity[];
	parkCall?: { id: string; name: string; args?: Record<string, unknown> };
}

function okOutcome(conversationId: string, opts: { aborted?: boolean } = {}): TurnOutcome {
	return {
		status: "OK",
		response: "ok",
		finished: true,
		aborted: opts.aborted ?? false,
		conversationId,
		modelOutputSeen: true,
		sawResult: true,
	};
}

const errorOutcome = (conversationId: string): TurnOutcome => ({
	status: "ERROR",
	response: "",
	finished: true,
	aborted: false,
	conversationId,
	modelOutputSeen: false,
	sawResult: true,
	promptAttempted: true,
	promptTerminal: true,
	error: "fake failure",
});

interface SysHarness {
	requests: DriverTurnRequest[];
	logs: Array<{ event: string; data?: unknown; level?: string }>;
	store: SessionStore;
	dir: string;
	rt?: ToolRoundTrips;
	parks: Array<Promise<unknown>>;
	handoff: Set<string>;
	key: string;
}

function sysHarness(scripts: TurnScript[], opts?: { leanAgent?: boolean; canFoldLean?: () => boolean; createIsolatedDriver?: () => StreamDriver }): SysHarness {
	const requests: DriverTurnRequest[] = [];
	const logs: SysHarness["logs"] = [];
	let idx = 0;
	const parks: Array<Promise<unknown>> = [];
	const roundTripsRef: { current?: ToolRoundTrips } = {};
	// Always-available handle (RecordingDriver style): park creation needs one,
	// and strands are built between passes on it without a live stream.
	// pushExternal queues (provider.ts feeds the bridge_call activity through
	// it at park creation), so scripted parkCall turns actually park.
	const stubExternal: DriverActivity[] = [];
	const stubHandle: TurnHandle = {
		id: "fake-turn",
		outcome: Promise.resolve({ status: "OK", response: "ok", finished: true, aborted: false, conversationId: "conv-1" }),
		next: async () => stubExternal.shift() ?? null,
		pushExternal: (ev: DriverActivity) => {
			stubExternal.push(ev);
		},
	} as unknown as TurnHandle;
	// activeHandle tracks the LIVE script handle once a turn runs (provider-sync
	// pattern): park creation must push the bridge_call activity into the queue
	// the provider's drain actually reads, or the turn never parks. The stub
	// covers strand creation between passes.
	let currentHandle: TurnHandle | null = null;
	const driver = {
		get activeHandle() {
			return currentHandle ?? stubHandle;
		},
		kickIdle: () => {},
		reentry: () => null,
		snapshot: () => ({ state: "ready", conversationId: scripts[Math.min(idx, scripts.length - 1)]?.conversationId, stats: {} }),
		run: async (opts: DriverTurnRequest) => {
			requests.push(opts);
			const script = scripts[Math.min(idx, scripts.length - 1)]!;
			idx += 1;
			const activities = [...(script.activities ?? [])];
			const external: DriverActivity[] = [];
			const handle: TurnHandle = {
				id: `fake-turn-${idx}`,
				outcome: Promise.resolve(script.outcome ?? okOutcome(script.conversationId)),
				next: async () => external.shift() ?? activities.shift() ?? null,
				pushExternal: (ev: DriverActivity) => {
					external.push(ev);
				},
			} as unknown as TurnHandle;
			currentHandle = handle;
			if (script.parkCall) {
				const { id, name, args } = script.parkCall;
				parks.push(roundTripsRef.current!.onToolCall(id, name, args ?? {}, new AbortController().signal));
			}
			return handle;
		},
	} as unknown as StreamDriver;
	const roundTrips = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 30 });
	roundTripsRef.current = roundTrips;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sysupdate-"));
	const store = new SessionStore(path.join(dir, "sessions.json"));
	const handoff = new Set<string>();
	const streamSimple = createStreamSimple({
		entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
		store,
		driver,
		acpDriver: driver,
		engine: "acp",
		leanAgent: opts?.leanAgent,
		canFoldLean: opts?.canFoldLean,
		createIsolatedDriver: opts?.createIsolatedDriver,
		roundTrips,
		pendingCompactionHandoff: handoff,
		log: (event, data, level) => logs.push({ event, data, level }),
	});
	const h: SysHarness = {
		requests,
		logs,
		store,
		dir,
		rt: roundTrips,
		parks,
		handoff,
		key: sessionKey({ cwd: dir, sessionId: "s-1" } as unknown as Parameters<typeof sessionKey>[0], dir, "acp", opts?.leanAgent === true),
	};
	(h as SysHarness & { stream: unknown }).stream = streamSimple;
	return h;
}

async function sysRunTurn(h: SysHarness, prompt: string, systemPrompt?: string): Promise<void> {
	return sysRunMessages(h, [{ role: "user", content: prompt, timestamp: Date.now() }], systemPrompt);
}

async function sysRunMessages(h: SysHarness, messages: Message[], systemPrompt?: string): Promise<void> {
	const streamFn = (h as SysHarness & { stream: ReturnType<typeof createStreamSimple> }).stream;
	const ctx = normalizeContext({ systemPrompt, messages });
	const stream = streamFn(model, ctx, { cwd: h.dir, sessionId: "s-1" } as unknown as SimpleStreamOptions);
	for await (const ev of stream) void ev;
}

async function sysRecord(h: SysHarness): Promise<Record<string, unknown>> {
	await h.store.flush();
	const raw = fs.readFileSync(path.join(h.dir, "sessions.json"), "utf8");
	const all = JSON.parse(raw) as Record<string, Record<string, unknown>>;
	return all[Object.keys(all)[0]!]!;
}

const sysCleanup = (h: SysHarness): void => {
	_resetDeliveredSysPromptsForTests();
	fs.rmSync(h.dir, { recursive: true, force: true });
};

test("ACP: fresh ships the inline block, same-prompt turn ships nothing, changed turn ships one update", async () => {
	const h = sysHarness([{ conversationId: "conv-1" }, { conversationId: "conv-1" }, { conversationId: "conv-1" }, { conversationId: "conv-1" }]);
	try {
		await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined }, async () => {
			resetSyspromptAgentForTests();
			await sysRunTurn(h, "hello", SYS);
			await sysRunTurn(h, "turn two", SYS);
			await sysRunTurn(h, "turn three", SYS2);
			await sysRunTurn(h, "turn four", SYS2);
			assert.ok(h.requests[0]!.prompt.startsWith(SYSTEM_PROMPT_PREAMBLE), "fresh conversation ships the block inline");
			assert.equal(h.requests[1]!.prompt, "turn two", "unchanged prompt rides bare");
			const upd = h.requests[2]!.prompt;
			assert.ok(upd.startsWith(SYSTEM_PROMPT_UPDATE_PREAMBLE), "the changed prompt ships exactly one update block");
			assert.ok(upd.includes(SYS2));
			assert.equal(upd.split(SYSTEM_PROMPT_END).length, 2);
			assert.equal(h.requests[3]!.prompt, "turn four", "the update claims its hash: no re-ship");
			const rec = await sysRecord(h);
			assert.equal(rec.systemPromptHash, sha(SYS2));
			assert.equal(rec.systemPromptUpdates, 1);
		});
	} finally {
		sysCleanup(h);
	}
});

test("ACP: a failed or aborted update turn leaves the hash unclaimed and re-ships", async () => {
	const h = sysHarness([
		{ conversationId: "conv-1" },
		{ conversationId: "conv-1", outcome: errorOutcome("conv-1") },
		{ conversationId: "conv-1", outcome: okOutcome("conv-1", { aborted: true }) },
		{ conversationId: "conv-1" },
	]);
	try {
		await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined }, async () => {
			resetSyspromptAgentForTests();
			await sysRunTurn(h, "hello", SYS); // fresh block
			await sysRunTurn(h, "turn two", SYS2); // ships update, turn fails
			await sysRunTurn(h, "turn three", SYS2); // ships again, turn aborts
			await sysRunTurn(h, "turn four", SYS2); // ships once more, settles
			assert.ok(h.requests[1]!.prompt.startsWith(SYSTEM_PROMPT_UPDATE_PREAMBLE));
			assert.ok(h.requests[2]!.prompt.startsWith(SYSTEM_PROMPT_UPDATE_PREAMBLE), "a failed delivery re-ships; a duplicate replace block is safe");
			assert.ok(h.requests[3]!.prompt.startsWith(SYSTEM_PROMPT_UPDATE_PREAMBLE));
			const rec = await sysRecord(h);
			assert.equal(rec.systemPromptHash, sha(SYS2), "only the settled OK turn claims");
			assert.equal(rec.systemPromptUpdates, 1, "failed attempts do not count toward the cap");
		});
	} finally {
		sysCleanup(h);
	}
});

test(`ACP: a churning prompt stops after ${SYS_PROMPT_UPDATE_CAP} updates with one warn`, async () => {
	const scripts = Array.from({ length: SYS_PROMPT_UPDATE_CAP + 2 }, (_, i) => ({ conversationId: "conv-1" }));
	const h = sysHarness(scripts);
	try {
		await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined }, async () => {
			resetSyspromptAgentForTests();
			for (let i = 0; i < SYS_PROMPT_UPDATE_CAP + 2; i++) {
				await sysRunTurn(h, `turn ${i}`, `prompt v${i}`);
			}
			// turn 1 fresh + CAP updates; the last turn is over the cap.
			assert.ok(h.requests[SYS_PROMPT_UPDATE_CAP]!.prompt.startsWith(SYSTEM_PROMPT_UPDATE_PREAMBLE), "the last allowed update ships");
			assert.equal(h.requests[SYS_PROMPT_UPDATE_CAP + 1]!.prompt, `turn ${SYS_PROMPT_UPDATE_CAP + 1}`, "past the cap the conversation stays stale (today's behavior)");
			const warns = h.logs.filter((l) => l.event === "sysprompt-update-capped");
			assert.equal(warns.length, 1, "the cap warns exactly once");
			assert.equal(warns[0]!.level, "warn");
			const rec = await sysRecord(h);
			assert.equal(rec.systemPromptUpdates, SYS_PROMPT_UPDATE_CAP);
		});
	} finally {
		sysCleanup(h);
	}
});

test("ACP: a late strand redelivery never carries the update", async () => {
	const h = sysHarness([{ conversationId: "conv-1" }, { conversationId: "conv-1" }]);
	try {
		await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined }, async () => {
			resetSyspromptAgentForTests();
			await sysRunTurn(h, "hello", SYS);
			// A bridge call parks after the turn, escalates in 30ms and settles
			// unpolled: a done-undelivered strand the next pass sweeps as a late
			// redelivery.
			const park = h.rt!.onToolCall("c1", "ask_user_question", {}, new AbortController().signal);
			await park; // escalation sentinel
			h.rt!.resolve("c1", "late result text", false);
			// Turn 2 sweeps the strand AND carries a changed prompt: a redelivery
			// prompt is synthetic, so the update waits for a plain turn.
			await sysRunTurn(h, "turn two", SYS2);
			const late = h.requests[1]!.prompt;
			assert.ok(late.includes("settled after your turn ended"), "the strand is the redelivery prompt");
			assert.equal(late.includes(SYS2), false, "no update block on a late turn");
			const rec = await sysRecord(h);
			assert.equal(rec.systemPromptHash, sha(SYS), "the deferral keeps the old hash so a plain turn re-ships");
		});
	} finally {
		sysCleanup(h);
	}
});

test("ACP: systemPrompt off ships nothing on any turn", async () => {
	const h = sysHarness([{ conversationId: "conv-1" }, { conversationId: "conv-1" }]);
	try {
		await withEnv({ AGY_SYSTEM_PROMPT: "off", AGY_AGENT: undefined }, async () => {
			resetSyspromptAgentForTests();
			await sysRunTurn(h, "hello", SYS);
			await sysRunTurn(h, "turn two", SYS2);
			assert.equal(h.requests[0]!.prompt, "hello");
			assert.equal(h.requests[1]!.prompt, "turn two");
			const rec = await sysRecord(h);
			assert.equal(rec.systemPromptHash, undefined);
		});
	} finally {
		sysCleanup(h);
	}
});

test("stream-json: a bound conversation with a changed prompt stays untouched (carrier agent is per process)", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-gate-agents-"));
	await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined, AGY_AGENTS_ROOT: root }, async () => {
		resetSyspromptAgentForTests();
		const h = gateHarness();
		try {
			await runTurn(h, "hello", SYS);
			await runTurn(h, "turn two", SYS2);
			// The staged carrier must not restage mid-conversation: the profile is
			// fixed at spawn and an inline block risks the ~25KB silent drop.
			assert.equal(h.seen.opts?.prompt, "turn two");
			const agent = h.seen.opts?.agent ?? "";
			assert.ok(agent.startsWith("pi-bridge-sys-"), "the turn-one carrier stays");
			assert.equal(fs.readdirSync(root).filter((n) => n.startsWith("pi-bridge-sys-")).length, 1, "exactly one staged agent");
		} finally {
			fs.rmSync(h.dir, { recursive: true, force: true });
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

test("ACP: a parked update claims its hash at the park, not only at settle", async () => {
	const h = sysHarness([
		{ conversationId: "conv-1" },
		{ conversationId: "conv-1", parkCall: { id: "c1", name: "ask_user_question", args: { question: "?" } } },
		{ conversationId: "conv-1" },
	]);
	try {
		await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined }, async () => {
			resetSyspromptAgentForTests();
			await sysRunTurn(h, "hello", SYS);
			let rec = await sysRecord(h);
			assert.equal(rec.systemPromptHash, sha(SYS));
			assert.equal(rec.systemPromptUpdates, 0);
			// The update turn parks on a bridge call: the park proves the
			// prompt reached the conversation, so the claim lands at park
			// time - without it, every parked toggle re-ships the block once.
			await sysRunTurn(h, "turn two", SYS2);
			assert.ok(h.requests[1]!.prompt.startsWith(SYSTEM_PROMPT_UPDATE_PREAMBLE), "the update block leads turn 2");
			await Promise.allSettled(h.parks);
			rec = await sysRecord(h);
			assert.equal(rec.conversationId, "conv-1");
			assert.equal(rec.systemPromptHash, sha(SYS2), "the park claimed the update hash");
			assert.equal(rec.systemPromptUpdates, 1, "the park claimed the update count");
			await sysRunTurn(h, "turn three", SYS2);
			assert.equal(h.requests[2]!.prompt, "turn three", "the matched hash ships no block");
			rec = await sysRecord(h);
			assert.equal(rec.systemPromptUpdates, 1, "the count stays at one");
		});
	} finally {
		sysCleanup(h);
	}
});

test("ACP: a resume turn defers the update to the next plain turn", async () => {
	const h = sysHarness([{ conversationId: "conv-1" }, { conversationId: "conv-1" }]);
	try {
		await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined }, async () => {
			resetSyspromptAgentForTests();
			await sysRunTurn(h, "hello", SYS);
			// Retry-dropped attempt: a toolResult tail with no user prompt
			// resumes the bound conversation. The synthetic resume prompt
			// defers the update even though the prompt changed underneath.
			await sysRunMessages(
				h,
				[
					{ role: "user", content: "do the task", timestamp: 1000 },
					ownTurn("half answer before the drop", 2000),
					{
						role: "toolResult",
						toolCallId: "call-x",
						content: [{ type: "text", text: "OUT" }],
						isError: false,
						timestamp: 3000,
					} as unknown as Message,
				],
				SYS2,
			);
			const res = h.requests[1]!.prompt;
			assert.match(res, /previous attempt of this turn failed and was discarded/);
			assert.equal(res.includes(SYS2), false, "no update block on a resume turn");
			const rec = await sysRecord(h);
			assert.equal(rec.systemPromptHash, sha(SYS), "the deferral keeps the old hash");
			assert.equal(rec.systemPromptUpdates, 0);
		});
	} finally {
		sysCleanup(h);
	}
});

test("ACP: a compaction rotation ships fresh and resets the update count", async () => {
	const h = sysHarness([{ conversationId: "conv-old" }, { conversationId: "conv-fresh" }]);
	try {
		await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined }, async () => {
			resetSyspromptAgentForTests();
			await sysRunTurn(h, "hello", SYS);
			// Near the cap on the old conversation, then pi compacts.
			const rec0 = await sysRecord(h);
			await h.store.set(h.key, { ...rec0, systemPromptHash: sha("old"), systemPromptUpdates: 7 } as Parameters<SessionStore["set"]>[1]);
			await h.store.flush();
			assert.equal(rotateSessionOnCompaction(h.store, h.key, h.handoff), "conv-old");
			assert.equal(h.handoff.has(h.key), true, "the one-shot handoff armed");
			const summary = "The conversation history before this point was compacted into the following summary:\n\n<summary>\nkept sqlite\n</summary>";
			await sysRunMessages(
				h,
				[summary, "continue task"].map((content, i) => ({ role: "user", content, timestamp: 1000 + i })),
				SYS2,
			);
			const req = h.requests[1]!;
			assert.equal(req.conversationId, null, "the rotation opens a fresh conversation");
			assert.ok(req.prompt.startsWith(SYSTEM_PROMPT_PREAMBLE), "the rotated conversation gets a fresh block");
			assert.ok(req.prompt.includes(SYS2));
			assert.ok(!req.prompt.includes(SYSTEM_PROMPT_UPDATE_PREAMBLE), "no update block on rotation");
			const rec = await sysRecord(h);
			assert.equal(rec.conversationId, "conv-fresh");
			assert.equal(rec.systemPromptHash, sha(SYS2), "the fresh ship claims the new hash");
			assert.equal(rec.systemPromptUpdates, 0, "the rotation resets the count");
			assert.equal(h.handoff.has(h.key), false, "the one-shot handoff consumed");
		});
	} finally {
		sysCleanup(h);
	}
});

// ---------------------------------------------------------------------------
// User prompt appendix (issue #59): extensionsDataDir()/prompt-append.md
// rides the system prompt block after the bridge notes, so users can steer
// toward their own extensions without the bridge inventing tool names.

test("user prompt-append rides last inside the system prompt block (issue #59)", () => {
	const out = buildFullPrompt(SYS, "", "hello", { acpNote: ACP_NOTE_BASH, userAppend: "PREFER PI'S TODO" });
	const order = [SYS, TOOL_PRIORITY_NOTE, ACP_NOTE_BASH, "PREFER PI'S TODO", SYSTEM_PROMPT_END].map((s) => out.indexOf(s));
	assert.ok(order.every((i) => i >= 0), "every piece present");
	assert.deepEqual(order, [...order].sort((a, b) => a - b), "append lands after the bridge notes, before END");
	assert.equal(out.split(SYSTEM_PROMPT_END).length, 2, "one block only");
});

test("empty userAppend is byte-identical to omitting it", () => {
	assert.equal(buildFullPrompt(SYS, "", "hello", { userAppend: "" }), buildFullPrompt(SYS, "", "hello"));
	assert.equal(
		buildFullPrompt(SYS, "", "hello", { acpNote: ACP_NOTE_BASH, userAppend: "" }),
		buildFullPrompt(SYS, "", "hello", { acpNote: ACP_NOTE_BASH }),
	);
});

test("system-prompt update ship carries the user append too", () => {
	const out = buildFullPrompt(SYS, "", "hello", { sysPromptUpdate: true, userAppend: "USER RULES" });
	assert.ok(out.startsWith(SYSTEM_PROMPT_UPDATE_PREAMBLE));
	const order = [SYS, "USER RULES", SYSTEM_PROMPT_END].map((s) => out.indexOf(s));
	assert.ok(order.every((i) => i >= 0));
	assert.deepEqual(order, [...order].sort((a, b) => a - b));
});

test("append participates in the system prompt hash: a file edit re-ships on a bound ACP conversation (issue #59)", () => {
	const raw = "You are pi.";
	const stored = sha(raw);
	// Empty append composes to the raw string: no spurious update after upgrade.
	assert.equal(
		planSystemPrompt({ enabled: true, engineIsAcp: true, current: raw, bound: true, storedHash: stored, storedUpdates: 0, plain: true }).ship,
		null,
	);
	// The file changed: the composed prompt hashes differently, so the
	// issue #45 machinery ships the block again on the next plain turn.
	assert.equal(
		planSystemPrompt({ enabled: true, engineIsAcp: true, current: `${raw}\n\nPREFER PI'S TODO`, bound: true, storedHash: stored, storedUpdates: 0, plain: true }).ship,
		"update",
	);
});

test("prompt-append file rides the shipped block; an absent file ships nothing (issue #59)", async () => {
	const mkHarness = (): Harness => {
		const seen: { opts?: DriverTurnRequest } = {};
		const driver: StreamDriver = {
			run: async (opts: DriverTurnRequest) => {
				seen.opts = opts;
				return {
					id: "fake-turn",
					outcome: Promise.resolve({ status: "OK", response: "ok", finished: true, aborted: false, conversationId: "conv-append" }),
					next: async () => null,
					pushExternal: () => {},
				};
			},
		} as unknown as StreamDriver;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-append-wire-"));
		const streamSimple = createStreamSimple({
			entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
			store: new SessionStore(path.join(dir, "sessions.json")),
			driver,
			acpDriver: driver,
			roundTrips: new ToolRoundTrips(driver),
			engine: "acp",
		});
		return { seen, streamSimple, dir };
	};
	// extensionsDataDir is a sibling of the agent dir, so the redirect points
	// PI_CODING_AGENT_DIR at <root>/agent and the file lands under <root>.
	const mkRoot = (withFile: boolean): string => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-append-home-"));
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(agentDir);
		const appendDir = path.join(root, "extensions-data", "estebanforge", "pi-antigravity-bridge");
		fs.mkdirSync(appendDir, { recursive: true });
		if (withFile) fs.writeFileSync(path.join(appendDir, PROMPT_APPEND_FILE), "PREFER PI'S TODO OVER NATIVE STEPS");
		return root;
	};
	const rootWith = mkRoot(true);
	const rootWithout = mkRoot(false);
	const withFile = mkHarness();
	const withoutFile = mkHarness();
	try {
		await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined, PI_CODING_AGENT_DIR: path.join(rootWith, "agent") }, async () => {
			resetSyspromptAgentForTests();
			await runTurn(withFile, "hello", SYS);
			const shipped = String(withFile.seen.opts?.prompt);
			const order = [TOOL_PRIORITY_NOTE, "PREFER PI'S TODO OVER NATIVE STEPS", SYSTEM_PROMPT_END].map((s) => shipped.indexOf(s));
			assert.ok(order.every((i) => i >= 0), "append rides the shipped block after the bridge notes");
			assert.deepEqual(order, [...order].sort((a, b) => a - b));
		});
		await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined, PI_CODING_AGENT_DIR: path.join(rootWithout, "agent") }, async () => {
			resetSyspromptAgentForTests();
			await runTurn(withoutFile, "hello", SYS);
			assert.equal(String(withoutFile.seen.opts?.prompt).includes("PREFER PI'S TODO"), false, "no file, no appendix");
		});
	} finally {
		fs.rmSync(withFile.dir, { recursive: true, force: true });
		fs.rmSync(withoutFile.dir, { recursive: true, force: true });
		fs.rmSync(rootWith, { recursive: true, force: true });
		fs.rmSync(rootWithout, { recursive: true, force: true });
	}
});

test("lean skips the user appendix: the lean agent body is the protocol (issue #59)", async () => {
	const mkHarness = (): Harness => {
		const seen: { opts?: DriverTurnRequest } = {};
		const driver: StreamDriver = {
			run: async (opts: DriverTurnRequest) => {
				seen.opts = opts;
				return {
					id: "fake-turn",
					outcome: Promise.resolve({ status: "OK", response: "ok", finished: true, aborted: false, conversationId: "conv-append-lean" }),
					next: async () => null,
					pushExternal: () => {},
				};
			},
		} as unknown as StreamDriver;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-append-lean-"));
		const streamSimple = createStreamSimple({
			entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
			store: new SessionStore(path.join(dir, "sessions.json")),
			driver,
			acpDriver: driver,
			roundTrips: new ToolRoundTrips(driver),
			engine: "acp",
			leanAgent: true,
		});
		return { seen, streamSimple, dir };
	};
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-append-lean-home-"));
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(agentDir);
	const appendDir = path.join(root, "extensions-data", "estebanforge", "pi-antigravity-bridge");
	fs.mkdirSync(appendDir, { recursive: true });
	fs.writeFileSync(path.join(appendDir, PROMPT_APPEND_FILE), "PREFER PI'S TODO OVER NATIVE STEPS");
	const h = mkHarness();
	try {
		await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined, PI_CODING_AGENT_DIR: agentDir }, async () => {
			resetSyspromptAgentForTests();
			await runTurn(h, "hello", SYS);
			const shipped = String(h.seen.opts?.prompt);
			assert.equal(shipped.includes("PREFER PI'S TODO"), false, "lean never carries the appendix");
			assert.equal(shipped.includes(TOOL_PRIORITY_NOTE), false, "lean suppresses the bridge notes as before");
		});
	} finally {
		fs.rmSync(h.dir, { recursive: true, force: true });
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("an appendix edit re-ships the block on a bound ACP conversation; removing the file ships without it (issue #59)", async () => {
	const mkRoot = (withFile: boolean): { root: string; agentDir: string; file: string } => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-append-update-"));
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(agentDir);
		const appendDir = path.join(root, "extensions-data", "estebanforge", "pi-antigravity-bridge");
		fs.mkdirSync(appendDir, { recursive: true });
		const file = path.join(appendDir, PROMPT_APPEND_FILE);
		if (withFile) fs.writeFileSync(file, "PREFER PI'S TODO");
		return { root, agentDir, file };
	};
	const APPEND = "PREFER PI'S TODO";
	const without = mkRoot(false);
	const with_ = mkRoot(true);
	const h = sysHarness([{ conversationId: "conv-1" }, { conversationId: "conv-1" }, { conversationId: "conv-1" }, { conversationId: "conv-1" }]);
	try {
		// Phase 1: no appendix file. The fresh ship claims the raw hash.
		await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined, PI_CODING_AGENT_DIR: without.agentDir }, async () => {
			resetSyspromptAgentForTests();
			await sysRunTurn(h, "hello", SYS);
			assert.equal(h.requests[0]!.prompt.includes(SYSTEM_PROMPT_UPDATE_PREAMBLE), false);
			assert.equal(await sysRecord(h).then((r) => r.systemPromptHash), sha(SYS), "fresh ship claims the raw hash");
		});
		// Seed the bound record to the pre-append baseline, as an upgrade would.
		const rec1 = await sysRecord(h);
		await h.store.set(h.key, { ...rec1, conversationId: "conv-1", systemPromptHash: sha(SYS), systemPromptUpdates: 0 } as Parameters<SessionStore["set"]>[1]);
		// Phase 2: the file appears. A plain turn on the bound conversation
		// must ship the block again as an update, carrying the append, and
		// claim the composed hash (non-lean ACP keeps full update blocks).
		await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined, PI_CODING_AGENT_DIR: with_.agentDir }, async () => {
			resetSyspromptAgentForTests();
			await sysRunTurn(h, "again", SYS);
			const req = h.requests[1]!;
			assert.ok(req.prompt.includes(SYSTEM_PROMPT_UPDATE_PREAMBLE), "the edit re-ships as an update block");
			const order = [SYS, APPEND, SYSTEM_PROMPT_END].map((s) => req.prompt.indexOf(s));
			assert.ok(order.every((i) => i >= 0));
			assert.deepEqual(order, [...order].sort((a, b) => a - b));
			const rec2 = await sysRecord(h);
			assert.equal(rec2.systemPromptHash, sha(`${SYS}\n\n${APPEND}`), "the update claims the composed hash");
			assert.equal(rec2.systemPromptUpdates, 1);
		});
		// Phase 3: the file is removed. The next plain turn re-ships the raw
		// block and claims the raw hash again.
		fs.rmSync(with_.file);
		await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_AGENT: undefined, PI_CODING_AGENT_DIR: with_.agentDir }, async () => {
			resetSyspromptAgentForTests();
			await sysRunTurn(h, "again2", SYS);
			const req = h.requests[2]!;
			assert.ok(req.prompt.includes(SYSTEM_PROMPT_UPDATE_PREAMBLE), "the removal re-ships as an update block");
			assert.equal(req.prompt.includes(APPEND), false, "the removed text is gone from the block");
			const rec3 = await sysRecord(h);
			assert.equal(rec3.systemPromptHash, sha(SYS), "the removal claims the raw hash");
			assert.equal(rec3.systemPromptUpdates, 2);
		});
	} finally {
		sysCleanup(h);
		fs.rmSync(without.root, { recursive: true, force: true });
		fs.rmSync(with_.root, { recursive: true, force: true });
	}
});

test("elicitation note rides the tool notes only when enabled", () => {
	const off = buildFullPrompt(SYS, "", "hello");
	assert.equal(off.includes(ELICITATION_NOTE), false);
	const on = buildFullPrompt(SYS, "", "hello", { elicitation: true });
	assert.ok(on.includes(ELICITATION_NOTE));
	assert.ok(on.includes("never reach the user unless ACP elicitation is enabled"));
	assert.ok(on.indexOf(ELICITATION_NOTE) > on.indexOf(TOOL_PRIORITY_NOTE));
});

test("hashSysPrompt normalizes transient MCP status lines only inside codemode namespaces (issue #97)", () => {
	const connecting = [
		"<codemode>",
		"Namespaces of tools scripts can call; a namespace is not a tool:",
		"- mcp__example (connecting: its tools are not listed yet; a call to one by name waits for it)",
		"- mcp__with_desc (connecting: still booting): Configured description",
		"- pi__coding__project: Projects folder",
		"</codemode>",
		"",
		"AGENTS.md:",
		"- mcp__example: never call this directly",
	].join("\n");
	const connected = connecting
		.replace(
			"- mcp__example (connecting: its tools are not listed yet; a call to one by name waits for it)",
			"- mcp__example: Example MCP server description",
		)
		.replace(
			"- mcp__with_desc (connecting: still booting): Configured description",
			"- mcp__with_desc: Loaded description",
		);
	assert.equal(hashSysPrompt(connected), hashSysPrompt(connecting));
	assert.equal(
		planSystemPrompt({
			enabled: true,
			engineIsAcp: true,
			current: connected,
			bound: true,
			storedHash: hashSysPrompt(connecting),
			storedUpdates: 0,
			plain: true,
		}).ship,
		null,
	);

	// Outside the namespace section, edits to - mcp__ lines still reship.
	const agentsEdit = connected.replace("- mcp__example: never call this directly", "- mcp__example: updated rule");
	assert.notEqual(hashSysPrompt(agentsEdit), hashSysPrompt(connecting));

	// Non-mcp__ namespace edits and added/removed servers still reship.
	const piEdit = connected.replace("- pi__coding__project: Projects folder", "- pi__coding__project: Updated");
	assert.notEqual(hashSysPrompt(piEdit), hashSysPrompt(connecting));
	const added = connected.replace("</codemode>", "- mcp__extra: Extra server\n</codemode>");
	assert.notEqual(hashSysPrompt(added), hashSysPrompt(connecting));

	assert.ok(normalizeSysPromptForHash(connecting).includes("- mcp__example: never call this directly"));
});

test("sysPromptSuffixDelta returns only line-bounded appended tails", () => {
	assert.equal(sysPromptSuffixDelta(undefined, "base\n"), undefined);
	assert.equal(sysPromptSuffixDelta("", "base"), undefined);
	assert.equal(sysPromptSuffixDelta("base", "base"), undefined);
	assert.equal(sysPromptSuffixDelta("base", "base\n   \n"), undefined);
	// Mid-line append is not a clean boundary.
	assert.equal(sysPromptSuffixDelta("base", "basex"), undefined);
	// Prefix edit forces full update.
	assert.equal(sysPromptSuffixDelta("base\none", "BASE\none\ntwo"), undefined);

	assert.equal(sysPromptSuffixDelta("base", "base\n\nextra rule"), "extra rule");
	assert.equal(sysPromptSuffixDelta("base\n", "base\nextra rule\nmore"), "extra rule\nmore");
});

test("buildFullPrompt delta mode ships only the appended tail and stripBridgeScaffolding removes it", () => {
	const out = buildFullPrompt("extra rule", "", "hello", {
		sysPromptDelta: true,
		userAppend: "USER APPENDIX MUST NOT REPEAT",
		acpNote: "ACP NOTE MUST NOT REPEAT",
	});
	assert.ok(out.startsWith(`${SYSTEM_PROMPT_DELTA_PREAMBLE}\n\nextra rule\n\n${SYSTEM_PROMPT_END}`));
	assert.equal(out.includes("USER APPENDIX MUST NOT REPEAT"), false);
	assert.equal(out.includes("ACP NOTE MUST NOT REPEAT"), false);
	assert.equal(out.includes(TOOL_PRIORITY_NOTE), false);
	assert.equal(stripBridgeScaffolding(out), "hello");
	_resetDeliveredSysPromptsForTests();
});

test("lean fold lifecycle: fresh folds, continuation re-sends pin, suffix append sends delta, non-additive edit and revert supersede inline (issue #96)", async () => {
	const BASE = "You are a helpful coding assistant.\nFollow repo conventions.";
	const APPENDED = `${BASE}\n\nExtra rule added mid-session.`;
	const REPLACED = "Completely replaced prompt.\nNew rule only.";
	const h = sysHarness(
		[
			{ conversationId: "conv-fold" },
			{ conversationId: "conv-fold" },
			{ conversationId: "conv-fold" },
			{ conversationId: "conv-fold" },
			{ conversationId: "conv-fold" },
		],
		{ leanAgent: true, canFoldLean: () => true },
	);
	try {
		await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_ACP_LEAN_AGENT_OPT_IN: "on", AGY_ACP_LEAN_SYSTEM_PROMPT: "on" }, async () => {
			// Turn 1 (fresh): folds scrubbed prompt into leanSystemPrompt, no inline block.
			await sysRunTurn(h, "t1", BASE);
			assert.equal(h.requests[0]!.leanSystemPrompt, BASE);
			assert.equal(h.requests[0]!.prompt.includes(SYSTEM_PROMPT_PREAMBLE), false);
			assert.equal(h.requests[0]!.prompt.includes(BASE), false);
			assert.equal((await sysRecord(h)).systemPromptFolded, true);

			// Turn 2 (continuation, ship=null): re-sends pinned prompt so any respawn restores it.
			await sysRunTurn(h, "t2", BASE);
			assert.equal(h.requests[1]!.leanSystemPrompt, BASE);
			assert.equal(h.requests[1]!.prompt.includes(SYSTEM_PROMPT_PREAMBLE), false);
			assert.equal(h.requests[1]!.prompt.includes(SYSTEM_PROMPT_DELTA_PREAMBLE), false);

			// Turn 3 (additive suffix append): keeps pinned native prompt and sends delta inline.
			await sysRunTurn(h, "t3", APPENDED);
			assert.equal(h.requests[2]!.leanSystemPrompt, BASE, "additive append must keep the pinned carrier hash");
			assert.ok(h.requests[2]!.prompt.includes(SYSTEM_PROMPT_DELTA_PREAMBLE));
			assert.ok(h.requests[2]!.prompt.includes("Extra rule added mid-session."));
			assert.equal(h.requests[2]!.prompt.includes(BASE), false, "delta must not repeat base");

			// Turn 4 (revert delta back to BASE): must send full update inline so the removed delta is superseded.
			await sysRunTurn(h, "t4", BASE);
			assert.equal(h.requests[3]!.leanSystemPrompt, BASE);
			assert.ok(h.requests[3]!.prompt.includes(SYSTEM_PROMPT_UPDATE_PREAMBLE), "revert after delta must supersede inline");
			assert.ok(h.requests[3]!.prompt.includes(BASE));

			// Turn 5 (non-additive edit): replaces pin AND sends full update inline so old rules are superseded.
			await sysRunTurn(h, "t5", REPLACED);
			assert.equal(h.requests[4]!.leanSystemPrompt, REPLACED, "non-additive edit must replace the pin");
			assert.ok(h.requests[4]!.prompt.includes(SYSTEM_PROMPT_UPDATE_PREAMBLE), "non-additive edit must supersede inline");
			assert.ok(h.requests[4]!.prompt.includes(REPLACED));
		});
	} finally {
		sysCleanup(h);
	}
});

test("lean fold falls back to inline when canFoldLean turns false before or during a conversation (issue #96 item 3)", async () => {
	const BASE = "Keep this rule inline when resolver skips.";
	let canFold = false;
	const h = sysHarness([{ conversationId: "conv-nofold" }], { leanAgent: true, canFoldLean: () => canFold });
	const hMid = sysHarness([{ conversationId: "conv-mid" }, { conversationId: "conv-mid" }, { conversationId: "conv-mid" }], {
		leanAgent: true,
		canFoldLean: () => canFold,
	});
	try {
		await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_ACP_LEAN_AGENT_OPT_IN: "on", AGY_ACP_LEAN_SYSTEM_PROMPT: "on" }, async () => {
			// Fresh conversation with folding unavailable: inline immediately.
			await sysRunTurn(h, "t1", BASE);
			assert.equal(h.requests[0]!.leanSystemPrompt, undefined);
			assert.ok(h.requests[0]!.prompt.includes(SYSTEM_PROMPT_PREAMBLE));
			assert.ok(h.requests[0]!.prompt.includes(BASE));
			assert.equal((await sysRecord(h)).systemPromptFolded, false);

			// Mid-conversation: fold on turn 1, disable folding on turn 2 -> ships inline once, clears systemPromptFolded.
			canFold = true;
			await sysRunTurn(hMid, "t1", BASE);
			assert.equal(hMid.requests[0]!.leanSystemPrompt, BASE);
			assert.equal(hMid.requests[0]!.prompt.includes(SYSTEM_PROMPT_PREAMBLE), false);
			assert.equal((await sysRecord(hMid)).systemPromptFolded, true);

			canFold = false;
			await sysRunTurn(hMid, "t2", BASE);
			assert.equal(hMid.requests[1]!.leanSystemPrompt, undefined);
			assert.ok(hMid.requests[1]!.prompt.includes(SYSTEM_PROMPT_PREAMBLE), "losing fold mid-conversation must re-send inline");
			assert.ok(hMid.requests[1]!.prompt.includes(BASE));
			assert.equal((await sysRecord(hMid)).systemPromptFolded, false);

			// Turn 3 with same hash and systemPromptFolded=false: no duplicate inline resend.
			await sysRunTurn(hMid, "t3", BASE);
			assert.equal(hMid.requests[2]!.prompt.includes(SYSTEM_PROMPT_PREAMBLE), false);
		});
	} finally {
		sysCleanup(h);
		sysCleanup(hMid);
	}
});

test("lean fold re-pins on continuation after LRU eviction or restart (issue #96 item 4)", async () => {
	const BASE = "Original folded rule.";
	const APPENDED = `${BASE}\n\nAppended after restart.`;
	const h = sysHarness([{ conversationId: "conv-evict" }, { conversationId: "conv-evict" }, { conversationId: "conv-evict" }], {
		leanAgent: true,
		canFoldLean: () => true,
	});
	try {
		await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_ACP_LEAN_AGENT_OPT_IN: "on", AGY_ACP_LEAN_SYSTEM_PROMPT: "on" }, async () => {
			await sysRunTurn(h, "t1", BASE);
			assert.equal(h.requests[0]!.leanSystemPrompt, BASE);

			// Simulate process restart / LRU eviction.
			_resetDeliveredSysPromptsForTests();

			// Continuation re-pins BASE instead of leaving the cache empty.
			await sysRunTurn(h, "t2", BASE);
			assert.equal(h.requests[1]!.leanSystemPrompt, BASE);

			// Next change: even with deliveredSysPromptByConversation cold (full update),
			// the re-pinned prompt is preserved in the session lifecycle.
			await sysRunTurn(h, "t3", APPENDED);
			assert.equal(h.requests[2]!.leanSystemPrompt, APPENDED);
			assert.ok(h.requests[2]!.prompt.includes(SYSTEM_PROMPT_UPDATE_PREAMBLE));
		});
	} finally {
		sysCleanup(h);
	}
});

test("lean fold continuation on a pre-hash bound record adopts baseline while folding (issue #96)", async () => {
	const BASE = "Adopted baseline on existing conversation.";
	const h = sysHarness([{ conversationId: "conv-existing" }], { leanAgent: true, canFoldLean: () => true });
	try {
		// Bound record predating systemPromptHash: planSystemPrompt returns ship=null
		// (adopts hash baseline) rather than ship="fresh".
		await h.store.set(h.key, {
			conversationId: "conv-existing",
			lastStepIdx: -1,
			lastMessageCount: 0,
		});
		await withEnv({ AGY_SYSTEM_PROMPT: "on", AGY_ACP_LEAN_AGENT_OPT_IN: "on", AGY_ACP_LEAN_SYSTEM_PROMPT: "on" }, async () => {
			await sysRunTurn(h, "t1", BASE);
			assert.equal(h.requests[0]!.conversationId, "conv-existing");
			assert.equal(h.requests[0]!.leanSystemPrompt, BASE);
			assert.equal(h.requests[0]!.prompt.includes(SYSTEM_PROMPT_PREAMBLE), false);
			assert.equal((await sysRecord(h)).systemPromptHash, sha(BASE));
			assert.equal((await sysRecord(h)).systemPromptFolded, true);
		});
	} finally {
		sysCleanup(h);
	}
});
