// Issue #51: one-shot agy spawns must leave pi's process group (detached) so
// the child holds no controlling tty — agy's embedded termenv then cannot
// write OSC/DA queries to the terminal pi is reading, and the terminal's
// reply can no longer leak into pi's stdin. The invariant pinned here is
// "spawned child is its own process-group leader" (pgid === pid), the state
// setsid produces; the reporter verified it silences tty_written. Fixture
// needs a POSIX process-group concept; win32 has no detached group contract.

import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import {
	checkAgyCliVersion,
	probeGeminiDirFlag,
	resetAgyVersionCache,
	resetGeminiDirProbeCache,
} from "../src/agy-version.js";
import { spawnAgyRaw } from "../src/models.js";
import { runWebAgent } from "../src/web-tools.js";

const FIXTURE = fileURLToPath(new URL("./helpers/fake-agy-tty.mjs", import.meta.url));
chmodSync(FIXTURE, 0o755);

const tmpDirs: string[] = [];
const tmpDir = () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "agy-tty-test-"));
	tmpDirs.push(dir);
	return dir;
};
afterAll(() => {
	for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

interface TtyReport {
	pid: number;
	pgid: number;
}

function parseReport(text: string): TtyReport {
	const m = /TTYPROBE (\{.*\})/.exec(text) ?? /(\{.*\})/.exec(text);
	expect(m, `fixture output carries a TTYPROBE report: ${JSON.stringify(text.slice(0, 200))}`).toBeTruthy();
	const report = JSON.parse(m![1]) as TtyReport;
	expect(Number.isInteger(report.pid)).toBe(true);
	expect(Number.isInteger(report.pgid)).toBe(true);
	return report;
}

describe.skipIf(process.platform === "win32")("one-shot agy spawns detach into their own process group", () => {
	beforeEach(() => {
		// Both lookups memoize per binary; every test uses the same fixture path.
		resetAgyVersionCache();
		resetGeminiDirProbeCache();
	});

	test("spawnAgyRaw (agy models/usage/agent listings)", async () => {
		const raw = await spawnAgyRaw(FIXTURE, ["models"]);
		const report = parseReport(raw);
		expect(report.pgid).toBe(report.pid);
	});

	test("checkAgyCliVersion (agy --version gate)", async () => {
		const check = await checkAgyCliVersion(FIXTURE);
		const report = parseReport(check.raw);
		expect(report.pgid).toBe(report.pid);
	});

	test("probeGeminiDirFlag (--gemini_dir capability probe)", async () => {
		const out = path.join(tmpDir(), "probe-report.json");
		const probe = await probeGeminiDirFlag(FIXTURE, { tmpRoot: tmpDir(), env: { TTY_PROBE_OUT: out } });
		// The fixture exits 0, so the flag must read as supported through the
		// same parse path a real agy takes.
		expect(probe.supported).toBe(true);
		const report = parseReport(`TTYPROBE ${readFileSync(out, "utf8")}`);
		expect(report.pgid).toBe(report.pid);
	});

	test("runWebAgent (one-shot search/read web delegate)", async () => {
		const run = await runWebAgent({
			bin: FIXTURE,
			prompt: "report your process group",
			gatedTool: "search_web",
			agentsRoot: tmpDir(),
			cwd: tmpDir(),
			timeoutMs: 15_000,
		});
		expect(run.ok).toBe(true);
		const report = parseReport(run.ok ? run.response : "");
		expect(report.pgid).toBe(report.pid);
	});
});
