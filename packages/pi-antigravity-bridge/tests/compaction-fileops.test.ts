// Issue #32 wiring pin: the factory's session_before_compact handler must
// fold agy-native-event entries into preparation.fileOps so a REAL
// session.compact() renders them in the summary's file lists. Deleting the
// handler, or the preparation.fileOps argument, fails this test.

import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFauxCore, fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import factory from "../extensions/index.js";

const SCRATCH_ENV_KEYS = ["PI_CODING_AGENT_DIR", "HOME", "USERPROFILE", "AGY_AGENTS_ROOT", "AGY_BIN", "AGY_ENGINE"] as const;

type Extension = (pi: ExtensionAPI) => void;

async function compactSeeded(entries: Array<{ customType: string; data: unknown }>): Promise<string> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-compact-e2e-"));
	const agentDir = path.join(dir, "agent");
	const home = path.join(dir, "home");
	fs.mkdirSync(path.join(agentDir, "antigravity-bridge"), { recursive: true });
	fs.mkdirSync(home);
	fs.writeFileSync(path.join(agentDir, "antigravity-bridge", "config.json"), JSON.stringify({ engine: "acp" }));
	const agy = path.join(dir, "agy");
	fs.writeFileSync(agy, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	const prevEnvs = SCRATCH_ENV_KEYS.map((k) => [k, process.env[k]] as const);
	delete process.env.AGY_ENGINE;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	process.env.AGY_AGENTS_ROOT = path.join(dir, "agents");
	process.env.AGY_BIN = agy;
	const prevCwd = process.cwd();
	process.chdir(dir);

	const faux = createFauxCore({ provider: "faux", api: "faux-api", models: [{ id: "m" }] });
	faux.setResponses([() => fauxAssistantMessage("seeded summary body")]);
	const fauxExtension: Extension = (pi) => {
		pi.registerProvider("faux", {
			name: "faux",
			baseUrl: "faux://",
			apiKey: "k",
			api: "faux-api",
			models: [
				{
					id: "m",
					name: "m",
					api: "faux-api",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 100000,
					maxTokens: 1000,
				},
			],
			streamSimple: faux.streamSimple,
		});
	};

	try {
		const resourceLoader = new DefaultResourceLoader({
			cwd: dir,
			agentDir,
			extensionFactories: [factory, fauxExtension],
			noExtensions: true,
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir,
			resourceLoader,
			sessionManager: SessionManager.inMemory(),
			// Tiny keep-recent budget so the seeded one-message session has
			// something to summarize (pi refuses to compact below it).
			settingsManager: SettingsManager.inMemory({ compaction: { keepRecentTokens: 1, reserveTokens: 1 } }),
		});
		try {
			await session.bindExtensions({});
			const model = session.modelRuntime.getModel("faux", "m");
			assert.ok(model, "faux model registered");
			await session.setModel(model);

			const seed: Message = { role: "user", content: [{ type: "text", text: "summarize this" }], timestamp: Date.now() };
			// A second user message pins the cut point after the first (pi's
			// keep-recent budget holds the tail), so entry 0 lands in the
			// summarizable window instead of "session too small".
			const tail: Message = { role: "user", content: [{ type: "text", text: "tail" }], timestamp: Date.now() };
			session.sessionManager.appendMessage(seed);
			session.sessionManager.appendMessage(tail);
			for (const e of entries) session.sessionManager.appendCustomEntry(e.customType, e.data);

			const result = await session.compact();
			return result.summary;
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
	} finally {
		process.chdir(prevCwd);
		for (const [k, prev] of prevEnvs) {
			if (prev === undefined) delete process.env[k];
			else process.env[k] = prev;
		}
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

const read = { customType: "agy-native-event", data: { name: "read_file", status: "completed", path: "/w/src/only-read.ts" } };
const edit = { customType: "agy-native-event", data: { name: "replace_file_content", status: "completed", path: "/w/src/replaced.ts" } };
const noise = { customType: "agy-native-event", data: { name: "view_file", status: "completed", path: "/home/x/.gemini/antigravity-acp/brain/0b/.system_generated/steps/4/content.md" } };

test("session.compact() lists native reads and edits (#32)", { timeout: 30000 }, async () => {
	const summary = await compactSeeded([read, edit, noise]);
	const readSection = summary.split("<read-files>")[1]?.split("</read-files>")[0] ?? "";
	const modifiedSection = summary.split("<modified-files>")[1]?.split("</modified-files>")[0] ?? "";
	assert.equal(readSection.trim(), "/w/src/only-read.ts");
	assert.equal(modifiedSection.trim(), "/w/src/replaced.ts");
});
