// Issue #51: one-shot `agy models` discovery must leave pi's process group
// (detached on POSIX) so the child holds no controlling tty and agy's embedded
// termenv cannot write OSC/DA queries that race pi's stdin reader.

import { chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { discoverModels } from "../extensions/index.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-agy-tty.mjs", import.meta.url));
chmodSync(FIXTURE, 0o755);

describe.skipIf(process.platform === "win32")("discoverModels detaches into its own process group", () => {
	test("spawns `agy models` with pgid === pid", async () => {
		const entries = await discoverModels(FIXTURE);
		expect(entries).toHaveLength(1);
		const m = /^pgid-(\d+)-pid-(\d+)$/.exec(entries[0]!.full);
		expect(m, `unexpected slug: ${entries[0]!.full}`).toBeTruthy();
		const pgid = Number(m![1]);
		const pid = Number(m![2]);
		expect(pgid).toBe(pid);
	});
});
