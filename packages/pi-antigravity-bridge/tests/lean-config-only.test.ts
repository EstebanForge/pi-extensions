// Decision pin: lean agent mode is config/env-only (Antigravity ToS §6 gray
// area, see the README) and must never regain a UI surface.

import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const indexSource = fs.readFileSync(
	path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "extensions", "index.ts"),
	"utf8",
);

test("lean agent has no /agy subcommand surface", () => {
	assert.doesNotMatch(indexSource, /sub === "lean"/, "the /agy lean handler must stay removed");
	assert.doesNotMatch(indexSource, /\/agy lean/, "no usage string may advertise /agy lean");
});

test("lean agent has no settings surface", () => {
	assert.doesNotMatch(indexSource, /acp-lean-agent/, "no settings picker row may reference lean");
	assert.doesNotMatch(indexSource, /"lean agent:/, "no settings status row may reference lean");
});
