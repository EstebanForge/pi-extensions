// Issue #51: one-shot `claude --version` probe must leave pi's process group
// (detached on POSIX) so the child holds no controlling tty.

import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { claudeAvailable } from "../extensions/index.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-claude-tty.mjs", import.meta.url));
chmodSync(FIXTURE, 0o755);

const tmpDirs: string[] = [];
afterAll(() => {
	for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("claudeAvailable detaches into its own process group", () => {
	test("spawns `claude --version` with pgid === pid", async () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "claude-tty-test-"));
		tmpDirs.push(dir);
		const probeOut = path.join(dir, "probe.json");
		const prev = process.env.TTY_PROBE_OUT;
		process.env.TTY_PROBE_OUT = probeOut;
		try {
			const ok = await claudeAvailable(FIXTURE);
			expect(ok).toBe(true);
			const report = JSON.parse(readFileSync(probeOut, "utf8")) as { pid: number; pgid: number };
			expect(report.pgid).toBe(report.pid);
		} finally {
			if (prev === undefined) delete process.env.TTY_PROBE_OUT;
			else process.env.TTY_PROBE_OUT = prev;
		}
	});
});
