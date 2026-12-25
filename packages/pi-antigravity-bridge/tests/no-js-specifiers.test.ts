// Guard (issue #82): relative imports must use explicit .ts specifiers.
// Published packages ship raw TypeScript; .js specifiers make jiti probe
// ~114 fs.statSync paths (ENOENT) per import before falling back to .ts.
import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const packages = ["pi-antigravity-bridge", "pi-tui-dialogs", "pi-ask-shared"];
const dirs = ["src", "extensions", "lib", "tests", "scripts"];

// Legitimate non-import .js strings: pi's own dist file names carried as
// fixture content or patch sentinels (patch-cleanup module and its test).
const ALLOWED: Array<{ file: string; spec: string }> = [
	{ file: "packages/pi-antigravity-bridge/src/patch-cleanup.ts", spec: "../cli.js" },
	{ file: "packages/pi-antigravity-bridge/tests/patch-cleanup.test.ts", spec: "../cli.js" },
	{ file: "packages/pi-antigravity-bridge/tests/patch-cleanup.test.ts", spec: "./chunks/entry-abc.js" },
];

function walk(dir: string, out: string[] = []): string[] {
	if (!fs.existsSync(dir)) return out;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules") continue;
		const p = path.join(dir, entry.name);
		if (entry.isDirectory()) walk(p, out);
		else if (/\.(ts|mjs)$/.test(entry.name)) out.push(p);
	}
	return out;
}

test("relative imports use .ts specifiers, never .js or extensionless (issue #82)", () => {
	// Whole-file scan: a specifier split across lines still matches.
	const re =
		/(?:from\s+|import\s*\(\s*|import\s+|vi\.mock\s*\(\s*|vi\.doMock\s*\(\s*|vi\.importActual\s*\(\s*|require\s*\(\s*|typeof\s+import\s*\(\s*)(["'])(\.\.?\/[^"'\n]*?)\1/g;
	const offenders: string[] = [];
	for (const pkg of packages) {
		for (const dir of dirs) {
			for (const file of walk(path.join(repoRoot, "packages", pkg, dir))) {
				const rel = path.relative(repoRoot, file);
				const text = fs.readFileSync(file, "utf8");
				for (const m of text.matchAll(re)) {
					const spec = m[2];
					if (ALLOWED.some((a) => a.file === rel && a.spec === spec)) continue;
					if (spec.endsWith(".ts") || spec.endsWith(".mjs") || spec.endsWith(".json")) continue;
					const line = text.slice(0, m.index).split("\n").length;
					offenders.push(`${rel}:${line}: ${spec}`);
				}
			}
		}
	}
	assert.deepEqual(offenders, [], "relative imports must use explicit .ts specifiers (issue #82)");
});
