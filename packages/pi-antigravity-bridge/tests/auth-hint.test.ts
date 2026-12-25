// Startup credential hint (issue #81): metadata marker files are a hint,
// not proof. On a keyring-only login (Windows) none exist, so the hint must
// fall back to `agy login --status` before warning, stay once per extension
// instance, and never delay the version check.
import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startSession } from "./helpers/gate-session.ts";

const HINT = "No Antigravity credentials found";
const VERSION_WARN = "is too old for this engine";

function captureErrors(): { lines: string[]; restore: () => void } {
	const lines: string[] = [];
	const orig = console.error;
	console.error = (...args: unknown[]) => {
		lines.push(args.map(String).join(" "));
	};
	return { lines, restore: () => (console.error = orig) };
}

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < ms) {
		if (cond()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
}

const stub = (loginBody: string, version = "1.6.4") => `#!/bin/sh
case "$1" in
  login) ${loginBody} ;;
  --version) printf '${version}\n'; exit 0 ;;
esac
exit 1
`;

const sessionCfg = { engine: "stream-json", approvals: { gateMode: "off" } };

test("auth hint: keyring-only login with status signed_in stays silent (issue #81)", { timeout: 30000 }, async () => {
	const cap = captureErrors();
	const session = await startSession(sessionCfg, {}, [], {
		agyStub: stub("printf 'Signed in as test@example.com (Google OAuth).\\n'; exit 0"),
	});
	try {
		// Give the fire-and-forget status probe time to settle.
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(
			cap.lines.some((l) => l.includes(HINT)),
			false,
			`a signed-in status must not warn, got: ${cap.lines.join(" | ").slice(0, 300)}`,
		);
	} finally {
		await session.shutdown();
		cap.restore();
	}
});

test("auth hint: status signed_out warns exactly once per instance", { timeout: 30000 }, async () => {
	const cap = captureErrors();
	const session = await startSession(sessionCfg, {}, [], {
		agyStub: stub("exit 1"),
	});
	try {
		await waitFor(() => cap.lines.some((l) => l.includes(HINT)));
		assert.equal(cap.lines.filter((l) => l.includes(HINT)).length, 1, "one hint on startup");
		// /new reuses the extension instance: the hint must not repeat.
		await session.restart();
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(cap.lines.filter((l) => l.includes(HINT)).length, 1, "one hint after /new");
	} finally {
		await session.shutdown();
		cap.restore();
	}
});

test("auth hint: unknown status (exit 0, no match) keeps the hint (fail-soft)", { timeout: 30000 }, async () => {
	const cap = captureErrors();
	const session = await startSession(sessionCfg, {}, [], {
		agyStub: stub("exit 0"),
	});
	try {
		await waitFor(() => cap.lines.some((l) => l.includes(HINT)));
		assert.equal(cap.lines.filter((l) => l.includes(HINT)).length, 1);
	} finally {
		await session.shutdown();
		cap.restore();
	}
});

test("auth hint: existing metadata marker skips the status probe", { timeout: 30000 }, async () => {
	const cap = captureErrors();
	const session = await startSession(sessionCfg, {}, [], {
		agyStub: `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/argv.log"
case "$1" in
  --version) printf '1.6.4\\n'; exit 0 ;;
esac
exit 1
`,
		seed: ({ home }) => {
			fs.mkdirSync(path.join(home, ".gemini"), { recursive: true });
			fs.writeFileSync(path.join(home, ".gemini", "oauth_creds.json"), "{}");
		},
	});
	try {
		await new Promise((r) => setTimeout(r, 300));
		const calls = fs.existsSync(path.join(session.home, "argv.log"))
			? fs.readFileSync(path.join(session.home, "argv.log"), "utf8")
			: "";
		assert.equal(/^login/m.test(calls), false, `marker present must not probe login status, calls: ${calls}`);
		assert.equal(cap.lines.some((l) => l.includes(HINT)), false, "no hint with a marker present");
	} finally {
		await session.shutdown();
		cap.restore();
	}
});

test("auth hint: a slow status probe does not delay the version warning", { timeout: 30000 }, async () => {
	const cap = captureErrors();
	const session = await startSession(sessionCfg, {}, [], {
		// Slow login probe; old version triggers the version warning.
		agyStub: stub("sleep 1.5; exit 1", "1.0.0"),
	});
	try {
		await waitFor(() => cap.lines.some((l) => l.includes(VERSION_WARN)), 1000);
		assert.ok(cap.lines.some((l) => l.includes(VERSION_WARN)), "version warning must not wait on the probe");
		assert.equal(cap.lines.some((l) => l.includes(HINT)), false, "hint must not have fired yet");
		await waitFor(() => cap.lines.some((l) => l.includes(HINT)), 3000);
		assert.equal(cap.lines.filter((l) => l.includes(HINT)).length, 1, "hint follows once the probe settles");
	} finally {
		await session.shutdown();
		cap.restore();
	}
});

test("auth hint: concurrent startup and /new probe once and warn once", { timeout: 30000 }, async () => {
	const cap = captureErrors();
	const session = await startSession(sessionCfg, {}, [], {
		agyStub: stub("sleep 0.3; exit 1"),
	});
	try {
		// Restart while the first probe is still in flight.
		await session.restart();
		await waitFor(() => cap.lines.some((l) => l.includes(HINT)), 3000);
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(cap.lines.filter((l) => l.includes(HINT)).length, 1, "at most one hint");
	} finally {
		await session.shutdown();
		cap.restore();
	}
});
