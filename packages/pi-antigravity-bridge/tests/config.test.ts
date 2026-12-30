// Config tests: engine + bridgeTools knobs round-trip through load/save and
// unrelated saves never clobber them (the merge regression class).

import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configWarningsMessage, loadConfig, migrateStaleDigestDefault, saveConfig } from "../src/config.ts";

function tmpConfig(): string {
	return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agy-cfg-")), "config.json");
}

/** Clear every AGY_* env var loadConfig reads; restores them after. Boolean
 *  file-path tests must not inherit ambient env overrides (issue #23). */
function withoutAgyEnvs(run: () => void): void {
	const keys = [
		"AGY_ASK_TOOL",
		"AGY_WEB_TOOLS",
		"AGY_BACKGROUND_WATCH",
		"AGY_DIGEST",
		"AGY_SYSTEM_PROMPT",
		"AGY_SKIP_PERMISSIONS",
		"AGY_READONLY",
		"AGY_ACP_SESSION_RETRY",
		"AGY_TURN_TIMEOUT_MIN",
		"AGY_INACTIVITY_TIMEOUT_MIN",
		"AGY_DEFAULT_THINKING",
		"AGY_HANDOFF",
		"AGY_CODEMODE_NATIVE_TOOLS",
	] as const;
	const prevs = keys.map((k) => [k, process.env[k]] as const);
	for (const k of keys) delete process.env[k];
	try {
		run();
	} finally {
		for (const [k, prev] of prevs) {
			if (prev === undefined) delete process.env[k];
			else process.env[k] = prev;
		}
	}
}

/** Pin process.stdout.isTTY for the duration of run(): the TTY-aware turn-cap
 *  default must not depend on ambient stdio (CI, piped vitest, TTY shells). */
function stubTTY(value: boolean | undefined, run: () => void): void {
	const out = process.stdout as unknown as { isTTY?: boolean };
	const prev = out.isTTY;
	out.isTTY = value;
	try {
		run();
	} finally {
		if (prev === undefined) delete out.isTTY;
		else out.isTTY = prev;
	}
}

test("config: defaults select the full bridge surface", () => {
	const p = tmpConfig();
	try {
		const c = loadConfig(p);
		assert.equal(c.bridgeTools, "all");
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: bridgeTools round-trips through load/save", () => {
	const p = tmpConfig();
	try {
		for (const surface of ["all", "mcp", "none", "codemode"] as const) {
			saveConfig({ bridgeTools: surface }, p);
			assert.equal(loadConfig(p).bridgeTools, surface);
		}
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: AGY_BRIDGE_TOOLS accepts codemode", () => {
	const p = tmpConfig();
	try {
		process.env.AGY_BRIDGE_TOOLS = "codemode";
		assert.equal(loadConfig(p).bridgeTools, "codemode");
		process.env.AGY_BRIDGE_TOOLS = "CODEMODE";
		assert.equal(loadConfig(p).bridgeTools, "codemode");
		process.env.AGY_BRIDGE_TOOLS = "garbage";
		const c = loadConfig(p);
		assert.equal(c.bridgeTools, "all");
		assert.ok((c.parseWarnings ?? []).some((w) => w.includes("bridgeTools")), "junk mode warns");
	} finally {
		delete process.env.AGY_BRIDGE_TOOLS;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: unrelated save does not clobber bridgeTools", () => {
	const p = tmpConfig();
	try {
		saveConfig({ bridgeTools: "none" }, p);
		saveConfig({ mode: "plan" }, p);
		const c = loadConfig(p);
		assert.equal(c.bridgeTools, "none");
		assert.equal(c.mode, "plan");
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: invalid bridgeTools value falls back to the default surface", () => {
	const p = tmpConfig();
	try {
		saveConfig({ bridgeTools: "bogus" as never }, p);
		assert.equal(loadConfig(p).bridgeTools, "all");
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: askTool defaults on and round-trips through load/save", () => {
	const p = tmpConfig();
	try {
		assert.equal(loadConfig(p).askTool, true);
		saveConfig({ askTool: false }, p);
		assert.equal(loadConfig(p).askTool, false);
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: digest defaults on (self-gating) and round-trips through load/save", () => {
	const p = tmpConfig();
	try {
		assert.equal(loadConfig(p).digest, true);
		saveConfig({ digest: false }, p);
		assert.equal(loadConfig(p).digest, false);
		saveConfig({ mode: "plan" }, p);
		assert.equal(loadConfig(p).digest, false);
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: systemPrompt defaults on and round-trips through load/save", () => {
	const p = tmpConfig();
	try {
		assert.equal(loadConfig(p).systemPrompt, true);
		saveConfig({ systemPrompt: false }, p);
		assert.equal(loadConfig(p).systemPrompt, false);
		saveConfig({ mode: "plan" }, p);
		assert.equal(loadConfig(p).systemPrompt, false);
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

// --- issue #23: config.json boolean keys accept the /agy vocabulary -------
// The README and /agy speak on/off, so hand editors write "off"/"false" as
// STRINGS. Any non-empty string is truthy, which silently enabled every
// option the user tried to disable. Strings now parse; junk falls back to
// the per-key default and surfaces a parse warning (surfaced by /agy doctor).

test("config: string booleans parse per the /agy vocabulary (issue #23)", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			fs.writeFileSync(
				p,
				JSON.stringify({
					askTool: "off",
					webTools: "on",
					digest: "false",
					systemPrompt: "0",
					skipPermissions: "false",
					readOnly: "off",
					acp: { sessionRetryOnTimeout: "on" },
				}),
			);
			const c = loadConfig(p);
			assert.equal(c.askTool, false);
			assert.equal(c.webTools, true);
			assert.equal(c.digest, false);
			assert.equal(c.systemPrompt, false);
			assert.equal(c.skipPermissions, false);
			assert.equal(c.readOnly, false);
			assert.equal(c.acp.sessionRetryOnTimeout, true);
			assert.equal(c.parseWarnings, undefined);
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: boolean junk falls back to the per-key default with a parse warning (issue #23)", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			// Per-key defaults: skipPermissions true, askTool true, webTools false,
			// digest true, systemPrompt true.
			const cases: Array<[string, unknown, boolean]> = [
				["skipPermissions", "maybe", true],
				["askTool", 7, true],
				["webTools", "disabled", false],
				["digest", "", true],
				["systemPrompt", [], true],
			];
			for (const [key, junk, expectedDefault] of cases) {
				fs.writeFileSync(p, JSON.stringify({ [key]: junk }));
				const c = loadConfig(p);
				assert.equal(c[key as "askTool"], expectedDefault, `${key} must fall back to its default`);
				assert.ok(c.parseWarnings?.some((w) => w.includes(key)), `${key} junk must warn`);
			}
			// null is absent-like: falls back silently, no warning.
			fs.writeFileSync(p, JSON.stringify({ askTool: null }));
			const c = loadConfig(p);
			assert.equal(c.askTool, true);
			assert.equal(c.parseWarnings, undefined);
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: acp.sessionRetryOnTimeout accepts string booleans (issue #23)", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			fs.writeFileSync(p, JSON.stringify({ acp: { sessionRetryOnTimeout: "on" } }));
			assert.equal(loadConfig(p).acp.sessionRetryOnTimeout, true);
			fs.writeFileSync(p, JSON.stringify({ acp: { sessionRetryOnTimeout: "1" } }));
			assert.equal(loadConfig(p).acp.sessionRetryOnTimeout, true);
			fs.writeFileSync(p, JSON.stringify({ acp: { sessionRetryOnTimeout: "false" } }));
			assert.equal(loadConfig(p).acp.sessionRetryOnTimeout, false);
			fs.writeFileSync(p, JSON.stringify({ acp: { sessionRetryOnTimeout: "junk" } }));
			const c = loadConfig(p);
			assert.equal(c.acp.sessionRetryOnTimeout, false);
			assert.ok(c.parseWarnings?.some((w) => w.includes("acp.sessionRetryOnTimeout")));
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: parse warnings stay in memory and user values stay untouched on disk (issue #23)", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			fs.writeFileSync(p, JSON.stringify({ askTool: "junk" }));
			const c = loadConfig(p);
			assert.equal(c.parseWarnings?.length, 1);
			// An unrelated toggle must not rewrite the user's hand-edited value
			// and must never persist the in-memory warnings field.
			saveConfig({ mode: "plan" }, p);
			const onDisk = JSON.parse(fs.readFileSync(p, "utf8"));
			assert.equal(onDisk.askTool, "junk");
			assert.equal("parseWarnings" in onDisk, false);
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: non-string enum values fall back instead of throwing (issue #23 review)", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			fs.writeFileSync(
				p,
				JSON.stringify({
					defaultThinking: 5,
					bridgeTools: true,
					approvals: { gateMode: 1, mode: 2 },
					agent: 3,
					engine: 7,
				}),
			);
			const c = loadConfig(p);
			assert.equal(c.defaultThinking, "medium");
			assert.equal(c.bridgeTools, "all");
			assert.equal(c.approvals.gateMode, "auto");
			assert.equal(c.approvals.mode, "ask");
			assert.equal(c.approvals.gateTools, "changes");
			assert.equal(c.agent, undefined);
			assert.equal(c.engine, "acp");
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: backgroundWatch defaults on and round-trips through load/save (issue #53)", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			assert.equal(loadConfig(p).backgroundWatch, true);
			saveConfig({ backgroundWatch: false }, p);
			assert.equal(loadConfig(p).backgroundWatch, false);
			saveConfig({ mode: "plan" }, p);
			assert.equal(loadConfig(p).backgroundWatch, false);
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: AGY_BACKGROUND_WATCH env overrides the file in both directions (issue #53)", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_BACKGROUND_WATCH;
	try {
		saveConfig({ backgroundWatch: true }, p);
		process.env.AGY_BACKGROUND_WATCH = "off";
		assert.equal(loadConfig(p).backgroundWatch, false);
		saveConfig({ backgroundWatch: false }, p);
		process.env.AGY_BACKGROUND_WATCH = "on";
		assert.equal(loadConfig(p).backgroundWatch, true);
	} finally {
		if (prev === undefined) delete process.env.AGY_BACKGROUND_WATCH;
		else process.env.AGY_BACKGROUND_WATCH = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: junk AGY_BACKGROUND_WATCH warns and keeps the default (issue #53)", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_BACKGROUND_WATCH;
	try {
		process.env.AGY_BACKGROUND_WATCH = "banana";
		const c = loadConfig(p);
		assert.equal(c.backgroundWatch, true);
		assert.ok(c.parseWarnings?.some((w) => w.includes("AGY_BACKGROUND_WATCH")));
	} finally {
		if (prev === undefined) delete process.env.AGY_BACKGROUND_WATCH;
		else process.env.AGY_BACKGROUND_WATCH = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: AGY_SYSTEM_PROMPT env overrides the file in both directions", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_SYSTEM_PROMPT;
	try {
		saveConfig({ systemPrompt: true }, p);
		process.env.AGY_SYSTEM_PROMPT = "off";
		assert.equal(loadConfig(p).systemPrompt, false);
		saveConfig({ systemPrompt: false }, p);
		process.env.AGY_SYSTEM_PROMPT = "on";
		assert.equal(loadConfig(p).systemPrompt, true);
	} finally {
		if (prev === undefined) delete process.env.AGY_SYSTEM_PROMPT;
		else process.env.AGY_SYSTEM_PROMPT = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: turn caps default TTY-aware (headless 20m) and round-trip", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_TURN_TIMEOUT_MIN;
	try {
		delete process.env.AGY_TURN_TIMEOUT_MIN;
		// Headless branch pinned explicitly: the default must not depend on
		// ambient stdio (CI, piped vitest, TTY shells).
		stubTTY(false, () => {
			const c = loadConfig(p);
			assert.equal(c.turnTimeoutMin, 20);
			assert.equal(c.inactivityTimeoutMin, 10);
		});
		saveConfig({ turnTimeoutMin: 45, inactivityTimeoutMin: 0 }, p);
		const next = loadConfig(p);
		assert.equal(next.turnTimeoutMin, 45);
		assert.equal(next.inactivityTimeoutMin, 0);
	} finally {
		if (prev === undefined) delete process.env.AGY_TURN_TIMEOUT_MIN;
		else process.env.AGY_TURN_TIMEOUT_MIN = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: turn cap defaults to 0 when stdout is a TTY", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_TURN_TIMEOUT_MIN;
	try {
		delete process.env.AGY_TURN_TIMEOUT_MIN;
		stubTTY(true, () => assert.equal(loadConfig(p).turnTimeoutMin, 0));
		stubTTY(false, () => assert.equal(loadConfig(p).turnTimeoutMin, 20));
	} finally {
		if (prev === undefined) delete process.env.AGY_TURN_TIMEOUT_MIN;
		else process.env.AGY_TURN_TIMEOUT_MIN = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: turn cap sanity range 1-1440; out-of-range falls back to the TTY-aware default", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_TURN_TIMEOUT_MIN;
	try {
		delete process.env.AGY_TURN_TIMEOUT_MIN;
		stubTTY(false, () => {
			saveConfig({ turnTimeoutMin: 1440 }, p);
			assert.equal(loadConfig(p).turnTimeoutMin, 1440);
			saveConfig({ turnTimeoutMin: 1441 }, p);
			assert.equal(loadConfig(p).turnTimeoutMin, 20);
			saveConfig({ turnTimeoutMin: 0.5 }, p);
			assert.equal(loadConfig(p).turnTimeoutMin, 20);
		});
	} finally {
		if (prev === undefined) delete process.env.AGY_TURN_TIMEOUT_MIN;
		else process.env.AGY_TURN_TIMEOUT_MIN = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: invalid turn cap values fall back to the defaults, 0 stays disabled", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_TURN_TIMEOUT_MIN;
	try {
		delete process.env.AGY_TURN_TIMEOUT_MIN;
		stubTTY(false, () => {
			saveConfig({ turnTimeoutMin: -3, inactivityTimeoutMin: "abc" as never }, p);
			const c = loadConfig(p);
			assert.equal(c.turnTimeoutMin, 20);
			assert.equal(c.inactivityTimeoutMin, 10);
		});
	} finally {
		if (prev === undefined) delete process.env.AGY_TURN_TIMEOUT_MIN;
		else process.env.AGY_TURN_TIMEOUT_MIN = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: AGY_TURN_TIMEOUT_MIN env overrides the file, 0 disables", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_TURN_TIMEOUT_MIN;
	try {
		saveConfig({ turnTimeoutMin: 45 }, p);
		process.env.AGY_TURN_TIMEOUT_MIN = "0";
		assert.equal(loadConfig(p).turnTimeoutMin, 0);
		process.env.AGY_TURN_TIMEOUT_MIN = "junk";
		stubTTY(false, () => assert.equal(loadConfig(p).turnTimeoutMin, 20));
		// Whitespace-only must fall back too, never read as an explicit 0/disable.
		process.env.AGY_TURN_TIMEOUT_MIN = "  ";
		stubTTY(false, () => assert.equal(loadConfig(p).turnTimeoutMin, 20));
	} finally {
		if (prev === undefined) delete process.env.AGY_TURN_TIMEOUT_MIN;
		else process.env.AGY_TURN_TIMEOUT_MIN = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: string booleans take the /agy vocabulary, JSON numbers 0/1 count (issue #23)", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			fs.writeFileSync(p, JSON.stringify({ skipPermissions: "off", askTool: "false", webTools: "1", digest: "on", systemPrompt: "0" }));
			const c = loadConfig(p);
			assert.equal(c.skipPermissions, false);
			assert.equal(c.askTool, false);
			assert.equal(c.webTools, true);
			assert.equal(c.digest, true);
			assert.equal(c.systemPrompt, false);
			assert.equal(c.parseWarnings, undefined);

			fs.writeFileSync(p, JSON.stringify({ skipPermissions: 0, askTool: 1 }));
			const n = loadConfig(p);
			assert.equal(n.skipPermissions, false);
			assert.equal(n.askTool, true);
			assert.equal(n.parseWarnings, undefined);

			fs.writeFileSync(p, JSON.stringify({ skipPermissions: 2 }));
			const junk = loadConfig(p);
			assert.equal(junk.skipPermissions, true, "junk numbers fall back to the safe default");
			assert.ok(junk.parseWarnings?.some((w) => w.includes("skipPermissions")), "junk number warns");
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: env override suppresses the file warning (file value never parsed)", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_SKIP_PERMISSIONS;
	try {
		fs.writeFileSync(p, JSON.stringify({ skipPermissions: "banana" }));
		process.env.AGY_SKIP_PERMISSIONS = "0";
		const c = loadConfig(p);
		assert.equal(c.skipPermissions, false, "env wins");
		assert.equal(c.parseWarnings, undefined, "no warning for a value that was never parsed");
	} finally {
		if (prev === undefined) delete process.env.AGY_SKIP_PERMISSIONS;
		else process.env.AGY_SKIP_PERMISSIONS = prev;
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: a hand-carried parseWarnings key never persists through saveConfig", () => {
	const p = tmpConfig();
	try {
		fs.writeFileSync(p, JSON.stringify({ parseWarnings: ["junk"], engine: "acp" }));
		withoutAgyEnvs(() => saveConfig({ inactivityTimeoutMin: 9 }, p));
		const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
		assert.ok(!("parseWarnings" in raw), "computed warnings must not round-trip to disk");
		assert.equal(raw.inactivityTimeoutMin, 9);
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: the startup warning message names the problem and the escape hatch", () => {
	const msg = configWarningsMessage(['skipPermissions: "banana" is not a recognized boolean (true/false, on/off, 1/0); using default true']);
	assert.match(msg, /unparseable/);
	assert.match(msg, /\/agy doctor/);
	assert.match(configWarningsMessage(["a", "b"]), /2 unparseable values/);
	assert.match(configWarningsMessage(["a"]), /1 unparseable value(?!s)/);
	assert.match(
		configWarningsMessage(["acp.leanAgent is retired and ignored; set acp.leanAgentOptIn to enable lean (gray area under the Antigravity ToS, see the README)"]),
		/1 retired config name ignored(?!.*unparseable)/,
		"a retired-name pointer is not an unparseable fallback",
	);
	assert.match(configWarningsMessage(["a", "retired x is retired"]), /1 unparseable value.*1 retired config name/s);
});

test("config: saveConfig never persists the turnTimeoutMin placeholder", () => {
	const p = tmpConfig();
	const asRecord = (v: unknown) => v as Record<string, unknown>;
	try {
		withoutAgyEnvs(() => {
			// A fresh install (no file at all) stays key-less through a save:
			// the DEFAULTS 0 is a load-time placeholder and would flip absence
			// into "cap disabled" (parseCapMinutes reads 0 as off) on the next
			// load. The return object omits the key at runtime too.
			let next = asRecord(saveConfig({ digest: true }, p));
			let raw = asRecord(JSON.parse(fs.readFileSync(p, "utf8")));
			assert.ok(!("turnTimeoutMin" in raw), `fresh-install save must not invent turnTimeoutMin, got ${JSON.stringify(raw.turnTimeoutMin)}`);
			assert.ok(!("turnTimeoutMin" in next), "the in-memory return omits the key for an unspecified cap");
			stubTTY(false, () => assert.equal(loadConfig(p).turnTimeoutMin, 20, "the headless default still resolves on load"));
			// Absent stays absent on unrelated saves of an existing file.
			fs.writeFileSync(p, JSON.stringify({ digest: true }));
			saveConfig({ mode: "plan" }, p);
			raw = asRecord(JSON.parse(fs.readFileSync(p, "utf8")));
			assert.ok(!("turnTimeoutMin" in raw), `unrelated save must not invent turnTimeoutMin, got ${JSON.stringify(raw.turnTimeoutMin)}`);
			// An explicit 0 is deliberate ("cap off") and must survive: the
			// counter-test against over-stripping, from file and patch alike.
			fs.writeFileSync(p, JSON.stringify({ turnTimeoutMin: 0 }));
			saveConfig({ digest: true }, p);
			assert.equal(asRecord(JSON.parse(fs.readFileSync(p, "utf8"))).turnTimeoutMin, 0);
			fs.writeFileSync(p, JSON.stringify({ digest: true }));
			saveConfig({ turnTimeoutMin: 0 }, p);
			assert.equal(asRecord(JSON.parse(fs.readFileSync(p, "utf8"))).turnTimeoutMin, 0);
			// An explicit file value survives unrelated saves; a patch persists.
			fs.writeFileSync(p, JSON.stringify({ turnTimeoutMin: 30 }));
			saveConfig({ digest: true }, p);
			assert.equal(asRecord(JSON.parse(fs.readFileSync(p, "utf8"))).turnTimeoutMin, 30);
			next = asRecord(saveConfig({ turnTimeoutMin: 45 }, p));
			assert.equal(asRecord(JSON.parse(fs.readFileSync(p, "utf8"))).turnTimeoutMin, 45);
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: saveConfig writes through a symlinked config instead of replacing it", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cfg-link-"));
	const real = path.join(dir, "real.json");
	const link = path.join(dir, "config.json");
	try {
		fs.writeFileSync(real, JSON.stringify({ digest: true }));
		fs.symlinkSync(real, link);
		withoutAgyEnvs(() => saveConfig({ mode: "plan" }, link));
		assert.equal(fs.lstatSync(link).isSymbolicLink(), true, "the symlink itself must survive the save");
		assert.equal((JSON.parse(fs.readFileSync(real, "utf8")) as Record<string, unknown>).mode, "plan", "the write landed in the link target");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("config: a dangling config symlink is written through, never replaced", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cfg-dangle-"));
	const link = path.join(dir, "config.json");
	const target = path.join(dir, "target.json");
	try {
		// Fresh dotfiles checkout order: the link exists, its target not yet.
		fs.symlinkSync(target, link);
		withoutAgyEnvs(() => saveConfig({ mode: "plan" }, link));
		assert.equal(fs.lstatSync(link).isSymbolicLink(), true, "the dangling symlink must survive the save");
		assert.equal(fs.lstatSync(target).isFile(), true, "the write created the missing link target");
		assert.equal((JSON.parse(fs.readFileSync(target, "utf8")) as Record<string, unknown>).mode, "plan");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("config: a symlink loop fails the write visibly instead of replacing the link", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cfg-loop-"));
	const a = path.join(dir, "config.json");
	const b = path.join(dir, "other.json");
	try {
		fs.symlinkSync(b, a);
		fs.symlinkSync(a, b);
		assert.throws(() => withoutAgyEnvs(() => saveConfig({ mode: "plan" }, a)), /ELOOP/);
		assert.equal(fs.lstatSync(a).isSymbolicLink(), true, "the loop link must survive the failed save");
		assert.equal(fs.lstatSync(b).isSymbolicLink(), true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("config: a fresh install under a symlinked parent dir stays linked", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cfg-parent-"));
	const realDir = path.join(dir, "real");
	fs.mkdirSync(realDir);
	const parent = path.join(dir, "linked");
	fs.symlinkSync(realDir, parent);
	try {
		withoutAgyEnvs(() => saveConfig({ digest: true }, path.join(parent, "config.json")));
		assert.equal(fs.lstatSync(parent).isSymbolicLink(), true, "the parent link must survive the first save");
		assert.equal(fs.lstatSync(path.join(realDir, "config.json")).isFile(), true, "the file landed inside the real dir");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("config: stale digest:false migrates once to the ON default (issue #25)", () => {
	const p = tmpConfig();
	try {
		fs.writeFileSync(p, JSON.stringify({ digest: false }));
		let result: { migrated: boolean };
		withoutAgyEnvs(() => {
			result = migrateStaleDigestDefault(p);
		});
		assert.equal(result!.migrated, true, "the stale default must migrate");
		const file = JSON.parse(fs.readFileSync(p, "utf8")) as { digest?: boolean; digestMigrated?: boolean };
		assert.equal(file.digest, true, "digest flips to the shipped default");
		assert.equal(file.digestMigrated, true, "the marker persists so the flip happens once");
		assert.equal(loadConfig(p).digest, true);
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: the migration marker keeps a deliberate digest off (issue #25)", () => {
	const p = tmpConfig();
	try {
		fs.writeFileSync(p, JSON.stringify({ digest: false, digestMigrated: true }));
		let result: { migrated: boolean };
		withoutAgyEnvs(() => {
			result = migrateStaleDigestDefault(p);
		});
		assert.equal(result!.migrated, false);
		const file = JSON.parse(fs.readFileSync(p, "utf8")) as { digest?: boolean };
		assert.equal(file.digest, false, "an explicit post-migration off must survive");
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: AGY_DIGEST env suppresses the migration entirely (issue #25)", () => {
	const p = tmpConfig();
	try {
		fs.writeFileSync(p, JSON.stringify({ digest: false }));
		const prev = process.env.AGY_DIGEST;
		process.env.AGY_DIGEST = "1";
		try {
			assert.equal(migrateStaleDigestDefault(p).migrated, false);
		} finally {
			if (prev === undefined) delete process.env.AGY_DIGEST;
			else process.env.AGY_DIGEST = prev;
		}
		const file = JSON.parse(fs.readFileSync(p, "utf8")) as { digest?: boolean };
		assert.equal(file.digest, false, "env owns the knob; the file stays untouched");
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: digest absent or true never triggers the migration (issue #25)", () => {
	const p = tmpConfig();
	const p2 = tmpConfig();
	try {
		fs.writeFileSync(p, JSON.stringify({}));
		fs.writeFileSync(p2, JSON.stringify({ digest: true }));
		withoutAgyEnvs(() => {
			assert.equal(migrateStaleDigestDefault(p).migrated, false);
			assert.equal(migrateStaleDigestDefault(p2).migrated, false);
		});
		assert.equal(fs.readFileSync(p, "utf8").includes("digestMigrated"), false, "no marker written for clean files");
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
		fs.rmSync(path.dirname(p2), { recursive: true, force: true });
	}
});

test("config: defaultThinking accepts the native xhigh tier from env and file", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			fs.writeFileSync(p, JSON.stringify({ defaultThinking: "xhigh" }));
			const c = loadConfig(p);
			assert.equal(c.defaultThinking, "xhigh");
		});
		withoutAgyEnvs(() => {
			process.env.AGY_DEFAULT_THINKING = "xhigh";
			const c = loadConfig(p);
			assert.equal(c.defaultThinking, "xhigh");
			delete process.env.AGY_DEFAULT_THINKING;
		});
		withoutAgyEnvs(() => {
			fs.writeFileSync(p, JSON.stringify({ defaultThinking: "ultra" }));
			const c = loadConfig(p);
			assert.equal(c.defaultThinking, "medium");
		});
	} finally {
		fs.rmSync(p, { force: true });
	}
});

test("config: handoff mode defaults to digest, env and file opt into sync, junk falls back", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			assert.equal(loadConfig(p).handoff, "digest");
		});
		withoutAgyEnvs(() => {
			process.env.AGY_HANDOFF = "sync";
			assert.equal(loadConfig(p).handoff, "sync");
			delete process.env.AGY_HANDOFF;
		});
		withoutAgyEnvs(() => {
			fs.writeFileSync(p, JSON.stringify({ handoff: "sync" }));
			assert.equal(loadConfig(p).handoff, "sync");
		});
		let warned: string[] = [];
		withoutAgyEnvs(() => {
			fs.writeFileSync(p, JSON.stringify({ handoff: "stream" }));
			const c = loadConfig(p);
			assert.equal(c.handoff, "digest");
			warned = c.parseWarnings ?? [];
			assert.ok(warned.some((line) => line.includes("handoff")), "junk handoff must warn");
		});
	} finally {
		fs.rmSync(p, { force: true });
	}
});

test("config: codemodeNativeTools defaults allow, round-trips, env wins, junk warns (issue #86)", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			assert.equal(loadConfig(p).codemodeNativeTools, "allow");
			fs.writeFileSync(p, JSON.stringify({ codemodeNativeTools: "deny" }));
			assert.equal(loadConfig(p).codemodeNativeTools, "deny");
			saveConfig({ askTool: false }, p);
			const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
			assert.equal(raw.codemodeNativeTools, "deny", "unrelated save keeps the value");
		});
		withoutAgyEnvs(() => {
			process.env.AGY_CODEMODE_NATIVE_TOOLS = "allow";
			assert.equal(loadConfig(p).codemodeNativeTools, "allow", "env wins over file");
			delete process.env.AGY_CODEMODE_NATIVE_TOOLS;
		});
		withoutAgyEnvs(() => {
			fs.writeFileSync(p, JSON.stringify({ codemodeNativeTools: "sometimes" }));
			const c = loadConfig(p);
			assert.equal(c.codemodeNativeTools, "allow");
			assert.ok((c.parseWarnings ?? []).some((line) => line.includes("codemodeNativeTools")));
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: codemodeNativeRules parse, warn on bad entries and while switch is allow, and round-trip (issue #88)", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			assert.deepEqual(loadConfig(p).codemodeNativeRules, {});
			fs.writeFileSync(
				p,
				JSON.stringify({ codemodeNativeTools: "deny", codemodeNativeRules: { search_web: "web_search", schedule: true } }),
			);
			assert.deepEqual(loadConfig(p).codemodeNativeRules, { search_web: "web_search", schedule: true });
			saveConfig({ askTool: false }, p);
			const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
			assert.deepEqual(raw.codemodeNativeRules, { search_web: "web_search", schedule: true }, "unrelated save keeps the rules");
		});
		withoutAgyEnvs(() => {
			fs.writeFileSync(p, JSON.stringify({ codemodeNativeRules: { search_web: "web_search" } }));
			const c = loadConfig(p);
			assert.deepEqual(c.codemodeNativeRules, { search_web: "web_search" });
			assert.ok(
				(c.parseWarnings ?? []).some((line) => line.includes('codemodeNativeRules: ignored while codemodeNativeTools is not "deny"')),
			);
		});
		withoutAgyEnvs(() => {
			fs.writeFileSync(
				p,
				JSON.stringify({
					codemodeNativeTools: "deny",
					codemodeNativeRules: { search_web: "web_search", "bad.name": true, read_file: "read", call_mcp_tool: true, schedule: false },
				}),
			);
			const c = loadConfig(p);
			assert.deepEqual(c.codemodeNativeRules, { search_web: "web_search" });
			assert.ok((c.parseWarnings ?? []).length >= 4, "each bad entry warns");
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});


test("config: codemodeNativeRules exemption objects parse and round-trip (issue #93)", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			fs.writeFileSync(
				p,
				JSON.stringify({
					codemodeNativeTools: "deny",
					codemodeNativeRules: {
						read_file: { allowExtensions: [".pdf", ".docx"] },
						invoke_subagent: { piTool: "subagent", allowTypes: ["image-generator"] },
					},
				}),
			);
			assert.deepEqual(loadConfig(p).codemodeNativeRules, {
				read_file: { allowExtensions: [".pdf", ".docx"] },
				invoke_subagent: { piTool: "subagent", allowTypes: ["image-generator"] },
			});
			saveConfig({ askTool: false }, p);
			const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
			assert.deepEqual(raw.codemodeNativeRules, {
				read_file: { allowExtensions: [".pdf", ".docx"] },
				invoke_subagent: { piTool: "subagent", allowTypes: ["image-generator"] },
			}, "unrelated save keeps the exemption objects");
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("config: codemodeNativeRules env override and per-entry warnings (issue #88)", () => {
	const p = tmpConfig();
	try {
		withoutAgyEnvs(() => {
			fs.writeFileSync(
				p,
				JSON.stringify({
					codemodeNativeTools: "allow",
					codemodeNativeRules: { search_web: "web_search" },
				}),
			);
			// AGY_CODEMODE_NATIVE_TOOLS=deny wins over the file: rules are used, no ignored warning.
			process.env.AGY_CODEMODE_NATIVE_TOOLS = "deny";
			const denied = loadConfig(p);
			assert.equal(denied.codemodeNativeTools, "deny");
			assert.deepEqual(denied.codemodeNativeRules, { search_web: "web_search" });
			assert.equal(
				(denied.parseWarnings ?? []).some((line) => line.includes("codemodeNativeRules: ignored")),
				false,
				"env deny activates the rules",
			);
			delete process.env.AGY_CODEMODE_NATIVE_TOOLS;
			// env allow wins over a file deny: rules are ignored with a warning.
			fs.writeFileSync(
				p,
				JSON.stringify({
					codemodeNativeTools: "deny",
					codemodeNativeRules: { search_web: "web_search" },
				}),
			);
			process.env.AGY_CODEMODE_NATIVE_TOOLS = "allow";
			const allowed = loadConfig(p);
			assert.equal(allowed.codemodeNativeTools, "allow");
			assert.ok(
				(allowed.parseWarnings ?? []).some((line) => line.includes("codemodeNativeRules: ignored")),
				"env allow ignores the rules",
			);
			delete process.env.AGY_CODEMODE_NATIVE_TOOLS;
		});
		withoutAgyEnvs(() => {
			fs.writeFileSync(
				p,
				JSON.stringify({
					codemodeNativeTools: "deny",
					codemodeNativeRules: {
						search_web: "web_search",
						"bad.name": true,
						read_file: "read",
						call_mcp_tool: true,
						schedule: false,
					},
				}),
			);
			const c = loadConfig(p);
			assert.deepEqual(c.codemodeNativeRules, { search_web: "web_search" });
			const warnings = c.parseWarnings ?? [];
			assert.ok(warnings.some((line) => line.includes('"bad.name"')));
			assert.ok(warnings.some((line) => line.includes("read_file is already covered")));
			assert.ok(warnings.some((line) => line.includes("call_mcp_tool cannot be denied")));
			assert.ok(warnings.some((line) => line.includes("codemodeNativeRules.schedule")));
		});
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

