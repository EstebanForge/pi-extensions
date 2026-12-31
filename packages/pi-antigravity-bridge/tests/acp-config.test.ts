// Engine config: narrowing, defaults, env precedence (plan §9.5). The engine
// key predates 1.3.2 (sqlite era): stale values must fall back to the tested
// default, never poison the config.

import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, removeLegacyAcpBin, saveConfig } from "../src/config.ts";

function tmpConfig(): string {
	return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-cfg-")), "config.json");
}
function rm(p: string): void {
	fs.rmSync(path.dirname(p), { recursive: true, force: true });
}

/** Clear AGY_ACP_SESSION_RETRY for the duration: loadConfig reads the env
 *  before the file, so an ambient export would break every file-path assert. */
function withoutSessionRetryEnv(run: () => void): void {
	const prev = process.env.AGY_ACP_SESSION_RETRY;
	delete process.env.AGY_ACP_SESSION_RETRY;
	try {
		run();
	} finally {
		if (prev !== undefined) process.env.AGY_ACP_SESSION_RETRY = prev;
	}
}

test("engine defaults to acp (stream-json is the fallback)", () => {
	const p = tmpConfig();
	try {
		const c = loadConfig(p);
		assert.equal(c.engine, "acp");
		assert.deepEqual(Object.keys(c.acp), ["usageEstimate", "sessionTimeoutMs", "sessionRetryOnTimeout", "digestMaxChars", "leanAgentOptIn", "leanSystemPrompt", "elicitation"]);
		assert.equal(c.acp.sessionTimeoutMs, 20_000);
		assert.equal(c.acp.sessionRetryOnTimeout, false);
		assert.equal(c.acp.digestMaxChars, 24_000);
		assert.equal(c.acp.elicitation, false);
	} finally {
		rm(p);
	}
});

test("engine switches to acp and round-trips", () => {
	const p = tmpConfig();
	try {
		saveConfig({ engine: "acp" }, p);
		assert.equal(loadConfig(p).engine, "acp");
		// Unrelated saves never clobber the engine choice.
		saveConfig({ mode: "plan" }, p);
		assert.equal(loadConfig(p).engine, "acp");
	} finally {
		rm(p);
	}
});

test("stale/garbage engine values fall back to the acp default", () => {
	const p = tmpConfig();
	try {
		saveConfig({ engine: "acp" }, p);
		const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
		raw.engine = "sqlite"; // pre-1.3.2 value
		fs.writeFileSync(p, JSON.stringify(raw));
		assert.equal(loadConfig(p).engine, "acp");
		raw.engine = 42;
		fs.writeFileSync(p, JSON.stringify(raw));
		assert.equal(loadConfig(p).engine, "acp");
	} finally {
		rm(p);
	}
});

test("a legacy config file without an engine key keeps stream-json", () => {
	const p = tmpConfig();
	try {
		// saveConfig always writes the engine key whole; a file missing it
		// predates the key, i.e. an existing install. The acp default is for
		// new installs only; existing installs keep their engine.
		fs.writeFileSync(p, JSON.stringify({ mode: "accept-edits" }));
		assert.equal(loadConfig(p).engine, "stream-json");
	} finally {
		rm(p);
	}
});

test("saveConfig keeps a legacy key-less file on stream-json", () => {
	const p = tmpConfig();
	try {
		// The blocker's exact sequence: a legacy file loads stream-json, then
		// ANY unrelated save (mode, digest, patch-cleanup notice) must not
		// bake DEFAULTS.engine (acp) into the file via the DEFAULTS spread.
		fs.writeFileSync(p, JSON.stringify({ mode: "accept-edits" }));
		saveConfig({ digest: true }, p);
		const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
		assert.equal(raw.engine, "stream-json");
		saveConfig({ engine: "acp" }, p); // an explicit switch still persists
		const raw2 = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
		assert.equal(raw2.engine, "acp");
	} finally {
		rm(p);
	}
});

test("AGY_ENGINE env overrides the file", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_ENGINE;
	process.env.AGY_ENGINE = "acp";
	try {
		assert.equal(loadConfig(p).engine, "acp");
		process.env.AGY_ENGINE = "stream-json";
		assert.equal(loadConfig(p).engine, "stream-json");
	} finally {
		if (prev === undefined) delete process.env.AGY_ENGINE;
		else process.env.AGY_ENGINE = prev;
		rm(p);
	}
});

test("escalateLongTools: junk file shapes fall back to empty, strings and env still parse (issue #6)", () => {
	const p = tmpConfig();
	const prevEnv = process.env.AGY_ESCALATE_LONG_TOOLS;
	delete process.env.AGY_ESCALATE_LONG_TOOLS;
	try {
		// Non-array, non-string junk must not throw the per-call loadConfig.
		fs.writeFileSync(p, JSON.stringify({ escalateLongTools: 42 }));
		assert.deepEqual(loadConfig(p).escalateLongTools, []);
		// Non-string elements are dropped; strings are trimmed.
		fs.writeFileSync(p, JSON.stringify({ escalateLongTools: [" mem_search ", 1, null, "agent_x", ""] }));
		assert.deepEqual(loadConfig(p).escalateLongTools, ["mem_search", "agent_x"]);
		// Env string still wins over the file.
		process.env.AGY_ESCALATE_LONG_TOOLS = " a ,, b ";
		assert.deepEqual(loadConfig(p).escalateLongTools, ["a", "b"]);
	} finally {
		if (prevEnv === undefined) delete process.env.AGY_ESCALATE_LONG_TOOLS;
		else process.env.AGY_ESCALATE_LONG_TOOLS = prevEnv;
		rm(p);
	}
});

test("saveConfig drops the retired acp.bin key", () => {
	const p = tmpConfig();
	try {
		fs.writeFileSync(p, JSON.stringify({ acp: { bin: "/opt/old-server.par", usageEstimate: "estimate" } }));
		assert.equal("bin" in loadConfig(p).acp, false);
		saveConfig({ digest: true }, p);
		const raw = JSON.parse(fs.readFileSync(p, "utf8")) as { acp: Record<string, unknown> };
		assert.equal("bin" in raw.acp, false);
	} finally {
		rm(p);
	}
});

test("removeLegacyAcpBin strips the retired key and keeps the rest of the file", () => {
	const p = tmpConfig();
	try {
		fs.writeFileSync(p, JSON.stringify({
			engine: "acp",
			acp: { bin: "", permissions: "auto", usageEstimate: "estimate" },
			mode: "accept-edits",
			patchCleanupNotified: false,
		}));
		assert.equal(removeLegacyAcpBin(p), true);
		const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
		assert.deepEqual(raw.acp, { permissions: "auto", usageEstimate: "estimate" });
		assert.equal(raw.engine, "acp");
		assert.equal(raw.mode, "accept-edits");
		assert.equal(raw.patchCleanupNotified, false);
		assert.equal("digest" in raw, false, "raw passthrough: no defaults baked in");
		assert.equal(removeLegacyAcpBin(p), false);
	} finally {
		rm(p);
	}
});

test("removeLegacyAcpBin leaves files without a bin key untouched", () => {
	const p = tmpConfig();
	try {
		fs.writeFileSync(p, JSON.stringify({ acp: { usageEstimate: "estimate" }, engine: "stream-json" }));
		const before = fs.readFileSync(p, "utf8");
		assert.equal(removeLegacyAcpBin(p), false);
		assert.equal(fs.readFileSync(p, "utf8"), before);
		fs.writeFileSync(p, "{ not json");
		assert.equal(removeLegacyAcpBin(p), false);
		assert.equal(fs.readFileSync(p, "utf8"), "{ not json");
	} finally {
		rm(p);
	}
});

test("removeLegacyAcpBin writes through a symlinked config instead of replacing it", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-link-"));
	const real = path.join(dir, "real.json");
	const link = path.join(dir, "config.json");
	try {
		fs.writeFileSync(real, JSON.stringify({ acp: { bin: "/opt/old-server.par", usageEstimate: "estimate" } }));
		fs.symlinkSync(real, link);
		assert.equal(removeLegacyAcpBin(link), true);
		assert.equal(fs.lstatSync(link).isSymbolicLink(), true, "the symlink itself must survive");
		assert.deepEqual(JSON.parse(fs.readFileSync(real, "utf8")), { acp: { usageEstimate: "estimate" } });
		assert.equal(removeLegacyAcpBin(link), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("acp.elicitation defaults off, round-trips, and accepts AGY_ACP_ELICITATION", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_ACP_ELICITATION;
	try {
		delete process.env.AGY_ACP_ELICITATION;
		assert.equal(loadConfig(p).acp.elicitation, false);
		saveConfig({ acp: { elicitation: true } }, p);
		assert.equal(loadConfig(p).acp.elicitation, true);
		process.env.AGY_ACP_ELICITATION = "0";
		assert.equal(loadConfig(p).acp.elicitation, false);
		process.env.AGY_ACP_ELICITATION = "on";
		assert.equal(loadConfig(p).acp.elicitation, true);
		process.env.AGY_ACP_ELICITATION = "junk";
		const c = loadConfig(p);
		assert.equal(c.acp.elicitation, false);
		assert.ok(c.parseWarnings?.some((w) => w.includes("AGY_ACP_ELICITATION")));
	} finally {
		if (prev === undefined) delete process.env.AGY_ACP_ELICITATION;
		else process.env.AGY_ACP_ELICITATION = prev;
		rm(p);
	}
});

test("usageEstimate defaults to estimate; unknown values fall back", () => {
	const p = tmpConfig();
	try {
		assert.equal(loadConfig(p).acp.usageEstimate, "estimate");
		saveConfig({ acp: { usageEstimate: "direct", sessionTimeoutMs: 20_000, sessionRetryOnTimeout: false } }, p);
		assert.equal(loadConfig(p).acp.usageEstimate, "direct");
		const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
		const acpRaw = raw.acp as Record<string, unknown>;
		acpRaw.usageEstimate = "bogus";
		fs.writeFileSync(p, JSON.stringify(raw));
		assert.equal(loadConfig(p).acp.usageEstimate, "estimate");
	} finally {
		rm(p);
	}
});

test("saveConfig preserves hand-edited boolish acp.sessionRetryOnTimeout on unrelated saves", () => {
	const p = tmpConfig();
	try {
		withoutSessionRetryEnv(() => {
			const truthy: unknown[] = ["on", "true", "1", 1, " ON "];
			const falsy: unknown[] = ["off", "false", "0", 0, " OFF "];
			for (const [values, expected] of [[truthy, true], [falsy, false]] as const) {
				for (const v of values) {
					fs.writeFileSync(p, JSON.stringify({ acp: { sessionRetryOnTimeout: v } }));
					saveConfig({ digest: true }, p); // unrelated save
					assert.equal(loadConfig(p).acp.sessionRetryOnTimeout, expected, `${JSON.stringify(v)} must survive an unrelated save`);
					const acpRaw = (JSON.parse(fs.readFileSync(p, "utf8")) as { acp: Record<string, unknown> }).acp;
					assert.equal(acpRaw.sessionRetryOnTimeout, expected, `${JSON.stringify(v)} must persist as a real boolean`);
				}
			}
		});
	} finally {
		rm(p);
	}
});

test("saveConfig normalizes junk acp.sessionRetryOnTimeout to the default", () => {
	const p = tmpConfig();
	try {
		withoutSessionRetryEnv(() => {
			for (const v of ["maybe", 2, { a: 1 }] as unknown[]) {
				fs.writeFileSync(p, JSON.stringify({ acp: { sessionRetryOnTimeout: v } }));
				saveConfig({ digest: true }, p);
				const c = loadConfig(p);
				assert.equal(c.acp.sessionRetryOnTimeout, false, `${JSON.stringify(v)} must normalize to the default`);
				const acpRaw = (JSON.parse(fs.readFileSync(p, "utf8")) as { acp: Record<string, unknown> }).acp;
				assert.equal(acpRaw.sessionRetryOnTimeout, false, `${JSON.stringify(v)} must persist as a real boolean`);
				assert.equal(c.parseWarnings, undefined, "the rewritten file is clean; nothing left to warn about");
			}
		});
	} finally {
		rm(p);
	}
});

test("an explicit acp.sessionRetryOnTimeout patch overrides the file value", () => {
	const p = tmpConfig();
	try {
		withoutSessionRetryEnv(() => {
			fs.writeFileSync(p, JSON.stringify({ acp: { sessionRetryOnTimeout: "on" } }));
			saveConfig({ acp: { sessionRetryOnTimeout: false } }, p);
			assert.equal(loadConfig(p).acp.sessionRetryOnTimeout, false);
			fs.writeFileSync(p, JSON.stringify({ acp: { sessionRetryOnTimeout: "off" } }));
			saveConfig({ acp: { sessionRetryOnTimeout: true } }, p);
			assert.equal(loadConfig(p).acp.sessionRetryOnTimeout, true);
		});
	} finally {
		rm(p);
	}
});

test("AGY_ACP_SESSION_RETRY never bakes into the file on save", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_ACP_SESSION_RETRY;
	process.env.AGY_ACP_SESSION_RETRY = "1";
	try {
		fs.writeFileSync(p, JSON.stringify({ acp: { sessionRetryOnTimeout: "off" } }));
		saveConfig({ digest: true }, p);
		const acpRaw = (JSON.parse(fs.readFileSync(p, "utf8")) as { acp: Record<string, unknown> }).acp;
		assert.equal(acpRaw.sessionRetryOnTimeout, false, "the env override must stay out of the file");
		assert.equal(loadConfig(p).acp.sessionRetryOnTimeout, true, "the env still wins on load");
	} finally {
		if (prev === undefined) delete process.env.AGY_ACP_SESSION_RETRY;
		else process.env.AGY_ACP_SESSION_RETRY = prev;
		rm(p);
	}
});

test("AGY_USAGE_ESTIMATE env overrides acp.usageEstimate", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_USAGE_ESTIMATE;
	process.env.AGY_USAGE_ESTIMATE = "off";
	try {
		assert.equal(loadConfig(p).acp.usageEstimate, "off");
		process.env.AGY_USAGE_ESTIMATE = "nonsense";
		assert.equal(loadConfig(p).acp.usageEstimate, "estimate");
	} finally {
		if (prev === undefined) delete process.env.AGY_USAGE_ESTIMATE;
		else process.env.AGY_USAGE_ESTIMATE = prev;
		rm(p);
	}
});

test("legacy acp keys are ignored on load and dropped on save", () => {
	const p = tmpConfig();
	try {
		fs.writeFileSync(
			p,
			JSON.stringify({ acp: { bin: "/bin/test", permissions: "auto", usageEstimate: "estimate" } }),
		);
		const c = loadConfig(p);
		assert.equal("permissions" in c.acp, false);
		assert.equal("bin" in c.acp, false);
		saveConfig({ digest: true }, p);
		const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
		const acpRaw = raw.acp as Record<string, unknown>;
		assert.equal("permissions" in acpRaw, false);
		assert.equal("bin" in acpRaw, false);
	} finally {
		rm(p);
	}
});

test("acp.sessionTimeoutMs defaults to 20000; valid overrides persist and invalid values fall back", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_ACP_SESSION_TIMEOUT_MS;
	delete process.env.AGY_ACP_SESSION_TIMEOUT_MS;
	try {
		assert.equal(loadConfig(p).acp.sessionTimeoutMs, 20_000);
		saveConfig({ acp: { usageEstimate: "estimate", sessionTimeoutMs: 45_000, sessionRetryOnTimeout: false } }, p);
		assert.equal(loadConfig(p).acp.sessionTimeoutMs, 45_000);
		// Unrelated save preserves sessionTimeoutMs.
		saveConfig({ digest: true }, p);
		assert.equal(loadConfig(p).acp.sessionTimeoutMs, 45_000);

		const raw = JSON.parse(fs.readFileSync(p, "utf8")) as { acp: Record<string, unknown> };
		for (const bad of [0, 500, 300_001, "nope", null]) {
			raw.acp.sessionTimeoutMs = bad;
			fs.writeFileSync(p, JSON.stringify(raw));
			assert.equal(loadConfig(p).acp.sessionTimeoutMs, 20_000);
		}

		process.env.AGY_ACP_SESSION_TIMEOUT_MS = "35000";
		assert.equal(loadConfig(p).acp.sessionTimeoutMs, 35_000);
		process.env.AGY_ACP_SESSION_TIMEOUT_MS = "100";
		assert.equal(loadConfig(p).acp.sessionTimeoutMs, 20_000);
	} finally {
		if (prev === undefined) delete process.env.AGY_ACP_SESSION_TIMEOUT_MS;
		else process.env.AGY_ACP_SESSION_TIMEOUT_MS = prev;
		rm(p);
	}
});

test("acp.digestMaxChars defaults to 24000; file and AGY_ACP_DIGEST_MAX_CHARS overrides work and invalid values warn", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_ACP_DIGEST_MAX_CHARS;
	delete process.env.AGY_ACP_DIGEST_MAX_CHARS;
	try {
		assert.equal(loadConfig(p).acp.digestMaxChars, 24_000);
		saveConfig({ acp: { digestMaxChars: 80_000 } }, p);
		assert.equal(loadConfig(p).acp.digestMaxChars, 80_000);
		// Unrelated save preserves digestMaxChars.
		saveConfig({ digest: true }, p);
		assert.equal(loadConfig(p).acp.digestMaxChars, 80_000);

		const raw = JSON.parse(fs.readFileSync(p, "utf8")) as { acp: Record<string, unknown> };
		for (const bad of [0, 3_999, 120_001, 24_000.5, "nope", true]) {
			raw.acp.digestMaxChars = bad;
			fs.writeFileSync(p, JSON.stringify(raw));
			const loaded = loadConfig(p);
			assert.equal(loaded.acp.digestMaxChars, 24_000);
			assert.ok(
				loaded.parseWarnings?.some((w) => w.startsWith("acp.digestMaxChars:")),
				`expected parse warning for ${JSON.stringify(bad)}`,
			);
		}

		// Valid file restored, then env wins without baking into disk on saveConfig.
		saveConfig({ acp: { digestMaxChars: 64_000 } }, p);
		process.env.AGY_ACP_DIGEST_MAX_CHARS = "96000";
		assert.equal(loadConfig(p).acp.digestMaxChars, 96_000);
		saveConfig({ mode: "plan" }, p);
		delete process.env.AGY_ACP_DIGEST_MAX_CHARS;
		assert.equal(loadConfig(p).acp.digestMaxChars, 64_000);

		process.env.AGY_ACP_DIGEST_MAX_CHARS = "999999";
		const envBad = loadConfig(p);
		assert.equal(envBad.acp.digestMaxChars, 24_000);
		assert.ok(envBad.parseWarnings?.some((w) => w.startsWith("AGY_ACP_DIGEST_MAX_CHARS:")));
	} finally {
		if (prev === undefined) delete process.env.AGY_ACP_DIGEST_MAX_CHARS;
		else process.env.AGY_ACP_DIGEST_MAX_CHARS = prev;
		rm(p);
	}
});

test("acp.sessionRetryOnTimeout defaults to false; file and env overrides work", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_ACP_SESSION_RETRY;
	delete process.env.AGY_ACP_SESSION_RETRY;
	try {
		assert.equal(loadConfig(p).acp.sessionRetryOnTimeout, false);
		saveConfig({ acp: { usageEstimate: "estimate", sessionTimeoutMs: 20_000, sessionRetryOnTimeout: true } }, p);
		assert.equal(loadConfig(p).acp.sessionRetryOnTimeout, true);
		saveConfig({ digest: true }, p);
		assert.equal(loadConfig(p).acp.sessionRetryOnTimeout, true);

		process.env.AGY_ACP_SESSION_RETRY = "0";
		assert.equal(loadConfig(p).acp.sessionRetryOnTimeout, false);
		process.env.AGY_ACP_SESSION_RETRY = "true";
		assert.equal(loadConfig(p).acp.sessionRetryOnTimeout, true);
	} finally {
		if (prev === undefined) delete process.env.AGY_ACP_SESSION_RETRY;
		else process.env.AGY_ACP_SESSION_RETRY = prev;
		rm(p);
	}
});

test("AGY_ACP_LEAN_AGENT_OPT_IN junk falls back to the default and warns (issue #23)", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_ACP_LEAN_AGENT_OPT_IN;
	try {
		process.env.AGY_ACP_LEAN_AGENT_OPT_IN = "yes";
		const c = loadConfig(p);
		assert.equal(c.acp.leanAgentOptIn, false);
		assert.ok(
			(c.parseWarnings ?? []).some((w) => w.includes("AGY_ACP_LEAN_AGENT_OPT_IN")),
			`warning missing, got: ${JSON.stringify(c.parseWarnings)}`,
		);
		// A valid env value never warns.
		process.env.AGY_ACP_LEAN_AGENT_OPT_IN = "on";
		const c2 = loadConfig(p);
		assert.equal(c2.acp.leanAgentOptIn, true);
		assert.equal(c2.parseWarnings, undefined);
	} finally {
		if (prev === undefined) delete process.env.AGY_ACP_LEAN_AGENT_OPT_IN;
		else process.env.AGY_ACP_LEAN_AGENT_OPT_IN = prev;
		rm(p);
	}
});

test("retired acp.leanAgent and AGY_ACP_LEAN_AGENT are ignored with a pointer warning", () => {
	const p = tmpConfig();
	const prevEnv = process.env.AGY_ACP_LEAN_AGENT;
	try {
		fs.writeFileSync(p, JSON.stringify({ engine: "acp", acp: { leanAgent: true } }));
		const c = loadConfig(p);
		assert.equal(c.acp.leanAgentOptIn, false, "the retired key must never carry its old value over");
		assert.ok(
			(c.parseWarnings ?? []).some((w) => w.includes("acp.leanAgent") && w.includes("acp.leanAgentOptIn")),
			`retired-key warning missing, got: ${JSON.stringify(c.parseWarnings)}`,
		);

		// The false spelling was persisted by every 1.21.x saveConfig, so only
		// a truthy retired value may warn: false is not an enablement.
		fs.writeFileSync(p, JSON.stringify({ engine: "acp", acp: { leanAgent: false } }));
		assert.equal(loadConfig(p).parseWarnings, undefined);
		// The file still carries leanAgent: true here on purpose; this step
		// isolates the env warning: retired env=0 must stay silent.
		process.env.AGY_ACP_LEAN_AGENT = "0";
		fs.writeFileSync(p, JSON.stringify({ engine: "acp", acp: { leanAgent: true } }));
		const cFalse = loadConfig(p);
		assert.ok(
			!(cFalse.parseWarnings ?? []).some((w) => w.includes("AGY_ACP_LEAN_AGENT ")),
			`retired env=0 must not warn, got: ${JSON.stringify(cFalse.parseWarnings)}`,
		);

		delete process.env.AGY_ACP_LEAN_AGENT_OPT_IN;
		process.env.AGY_ACP_LEAN_AGENT = "1";
		const c2 = loadConfig(p);
		assert.equal(c2.acp.leanAgentOptIn, false, "the retired env var must never enable lean");
		assert.ok(
			(c2.parseWarnings ?? []).some((w) => w.includes("AGY_ACP_LEAN_AGENT ") && w.includes("AGY_ACP_LEAN_AGENT_OPT_IN")),
			`retired-env warning missing, got: ${JSON.stringify(c2.parseWarnings)}`,
		);

		// Opting back in is a deliberate act on the new names only.
		fs.writeFileSync(p, JSON.stringify({ engine: "acp", acp: { leanAgent: true, leanAgentOptIn: true } }));
		const c3 = loadConfig(p);
		assert.equal(c3.acp.leanAgentOptIn, true);

		// The next save drops the retired key from the file (README claims this).
		delete process.env.AGY_ACP_LEAN_AGENT;
		saveConfig({ digest: true }, p);
		const raw = JSON.parse(fs.readFileSync(p, "utf8")) as { acp?: Record<string, unknown> };
		assert.equal(raw.acp?.leanAgent, undefined, "saveConfig must drop the retired key");
		assert.equal(raw.acp?.leanAgentOptIn, true, "the new-key opt-in survives the drop");
		assert.equal(loadConfig(p).parseWarnings, undefined, "no warning once the retired key is gone");
	} finally {
		if (prevEnv === undefined) delete process.env.AGY_ACP_LEAN_AGENT;
		else process.env.AGY_ACP_LEAN_AGENT = prevEnv;
		rm(p);
	}
});

test("acp.leanAgentOptIn defaults to false; file and AGY_ACP_LEAN_AGENT_OPT_IN overrides work", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_ACP_LEAN_AGENT_OPT_IN;
	delete process.env.AGY_ACP_LEAN_AGENT_OPT_IN;
	try {
		assert.equal(loadConfig(p).acp.leanAgentOptIn, false);
		saveConfig({ acp: { usageEstimate: "estimate", sessionTimeoutMs: 20_000, sessionRetryOnTimeout: false, leanAgentOptIn: true } }, p);
		assert.equal(loadConfig(p).acp.leanAgentOptIn, true);
		// Unrelated saves never clobber the lean choice.
		saveConfig({ digest: true }, p);
		assert.equal(loadConfig(p).acp.leanAgentOptIn, true);

		process.env.AGY_ACP_LEAN_AGENT_OPT_IN = "0";
		assert.equal(loadConfig(p).acp.leanAgentOptIn, false);
		process.env.AGY_ACP_LEAN_AGENT_OPT_IN = "true";
		assert.equal(loadConfig(p).acp.leanAgentOptIn, true);
	} finally {
		if (prev === undefined) delete process.env.AGY_ACP_LEAN_AGENT_OPT_IN;
		else process.env.AGY_ACP_LEAN_AGENT_OPT_IN = prev;
		rm(p);
	}
});

test("acp.leanSystemPrompt defaults to false, warns without leanAgentOptIn, and honors env override", () => {
	const p = tmpConfig();
	const prev = process.env.AGY_ACP_LEAN_SYSTEM_PROMPT;
	delete process.env.AGY_ACP_LEAN_SYSTEM_PROMPT;
	try {
		assert.equal(loadConfig(p).acp.leanSystemPrompt, false);
		saveConfig({ acp: { usageEstimate: "estimate", sessionTimeoutMs: 20_000, sessionRetryOnTimeout: false, leanSystemPrompt: true } }, p);
		const withoutParent = loadConfig(p);
		assert.equal(withoutParent.acp.leanSystemPrompt, true);
		assert.ok((withoutParent.parseWarnings ?? []).some((w) => w.includes("acp.leanSystemPrompt") && w.includes("acp.leanAgentOptIn")));

		saveConfig({ acp: { usageEstimate: "estimate", sessionTimeoutMs: 20_000, sessionRetryOnTimeout: false, leanAgentOptIn: true } }, p);
		const withParent = loadConfig(p);
		assert.equal(withParent.acp.leanSystemPrompt, true);
		assert.equal((withParent.parseWarnings ?? []).some((w) => w.includes("acp.leanSystemPrompt")), false);

		process.env.AGY_ACP_LEAN_SYSTEM_PROMPT = "0";
		assert.equal(loadConfig(p).acp.leanSystemPrompt, false);
		process.env.AGY_ACP_LEAN_SYSTEM_PROMPT = "bogus";
		const bad = loadConfig(p);
		assert.equal(bad.acp.leanSystemPrompt, false);
		assert.ok((bad.parseWarnings ?? []).some((w) => w.includes("AGY_ACP_LEAN_SYSTEM_PROMPT")));
	} finally {
		if (prev === undefined) delete process.env.AGY_ACP_LEAN_SYSTEM_PROMPT;
		else process.env.AGY_ACP_LEAN_SYSTEM_PROMPT = prev;
		rm(p);
	}
});

test("pollHandoffAfter, escalateLongToolsMs, and escalatedTimeoutMs parse, clamp, warn, and respect env overrides", () => {
	const p = tmpConfig();
	const prevHandoff = process.env.AGY_POLL_HANDOFF_AFTER;
	const prevLong = process.env.AGY_ESCALATE_LONG_TOOLS_MS;
	const prevTtl = process.env.AGY_ESCALATED_TIMEOUT_MS;
	delete process.env.AGY_POLL_HANDOFF_AFTER;
	delete process.env.AGY_ESCALATE_LONG_TOOLS_MS;
	delete process.env.AGY_ESCALATED_TIMEOUT_MS;
	try {
		const defaults = loadConfig(p);
		assert.equal(defaults.pollHandoffAfter, 3);
		assert.equal(defaults.escalateLongToolsMs, 120_000);
		assert.equal(defaults.escalatedTimeoutMs, 1_800_000);
		assert.equal(defaults.parseWarnings, undefined);

		fs.writeFileSync(p, JSON.stringify({
			pollHandoffAfter: 0,
			escalateLongToolsMs: 150_000,
			escalatedTimeoutMs: 3_600_000,
		}));
		const valid = loadConfig(p);
		assert.equal(valid.pollHandoffAfter, 0);
		assert.equal(valid.escalateLongToolsMs, 150_000);
		assert.equal(valid.escalatedTimeoutMs, 3_600_000);
		assert.equal(valid.parseWarnings, undefined);

		// Out-of-range values fall back to defaults and emit parseWarnings.
		fs.writeFileSync(p, JSON.stringify({
			pollHandoffAfter: -1,
			escalateLongToolsMs: 180_000,
			escalatedTimeoutMs: 1000,
		}));
		const bad = loadConfig(p);
		assert.equal(bad.pollHandoffAfter, 3);
		assert.equal(bad.escalateLongToolsMs, 120_000);
		assert.equal(bad.escalatedTimeoutMs, 1_800_000);
		assert.equal(bad.parseWarnings?.length, 3);

		// Env overrides win over the file.
		process.env.AGY_POLL_HANDOFF_AFTER = "1";
		process.env.AGY_ESCALATE_LONG_TOOLS_MS = "90000";
		process.env.AGY_ESCALATED_TIMEOUT_MS = "7200000";
		const envCfg = loadConfig(p);
		assert.equal(envCfg.pollHandoffAfter, 1);
		assert.equal(envCfg.escalateLongToolsMs, 90_000);
		assert.equal(envCfg.escalatedTimeoutMs, 7_200_000);
		assert.equal(envCfg.parseWarnings, undefined);

		// Empty/whitespace env vars do not shadow valid file values.
		fs.writeFileSync(p, JSON.stringify({
			pollHandoffAfter: 2,
			escalateLongToolsMs: 60_000,
			escalatedTimeoutMs: 900_000,
		}));
		process.env.AGY_POLL_HANDOFF_AFTER = "   ";
		process.env.AGY_ESCALATE_LONG_TOOLS_MS = "";
		process.env.AGY_ESCALATED_TIMEOUT_MS = "";
		const emptyEnvCfg = loadConfig(p);
		assert.equal(emptyEnvCfg.pollHandoffAfter, 2);
		assert.equal(emptyEnvCfg.escalateLongToolsMs, 60_000);
		assert.equal(emptyEnvCfg.escalatedTimeoutMs, 900_000);
		assert.equal(emptyEnvCfg.parseWarnings, undefined);

		// Invalid env values (including scientific/hex notation) warn and fall back to defaults.
		process.env.AGY_POLL_HANDOFF_AFTER = "abc";
		process.env.AGY_ESCALATE_LONG_TOOLS_MS = "1e4";
		process.env.AGY_ESCALATED_TIMEOUT_MS = "0x10000";
		const badEnvCfg = loadConfig(p);
		assert.equal(badEnvCfg.pollHandoffAfter, 3);
		assert.equal(badEnvCfg.escalateLongToolsMs, 120_000);
		assert.equal(badEnvCfg.escalatedTimeoutMs, 1_800_000);
		assert.equal(badEnvCfg.parseWarnings?.length, 3);
	} finally {
		if (prevHandoff === undefined) delete process.env.AGY_POLL_HANDOFF_AFTER;
		else process.env.AGY_POLL_HANDOFF_AFTER = prevHandoff;
		if (prevLong === undefined) delete process.env.AGY_ESCALATE_LONG_TOOLS_MS;
		else process.env.AGY_ESCALATE_LONG_TOOLS_MS = prevLong;
		if (prevTtl === undefined) delete process.env.AGY_ESCALATED_TIMEOUT_MS;
		else process.env.AGY_ESCALATED_TIMEOUT_MS = prevTtl;
		rm(p);
	}
});
