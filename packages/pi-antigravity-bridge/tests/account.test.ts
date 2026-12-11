import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "vitest";

import {
	fetchAgyAccount,
	formatAgyAccountLine,
	parseAcpAuthenticateTier,
	parseAgyLoginStatus,
} from "../src/account.js";

const tempDirs: string[] = [];

function makeFakeAgy(scriptBody: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-account-test-"));
	tempDirs.push(dir);
	const bin = path.join(dir, "agy");
	fs.writeFileSync(bin, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
	return bin;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("parseAgyLoginStatus", () => {
	it("extracts email and auth method from signed-in output", () => {
		assert.deepEqual(
			parseAgyLoginStatus("Signed in as thecososfamily@gmail.com (Google OAuth).\n", 0),
			{ status: "signed_in", email: "thecososfamily@gmail.com", method: "Google OAuth" },
		);
	});

	it("extracts email when method parenthetical is omitted", () => {
		assert.deepEqual(
			parseAgyLoginStatus("Signed in as user@example.com\n", 0),
			{ status: "signed_in", email: "user@example.com", method: undefined },
		);
	});

	it("returns signed_out on non-zero exit without match", () => {
		assert.deepEqual(parseAgyLoginStatus("Not signed in.\n", 1), { status: "signed_out" });
		assert.deepEqual(parseAgyLoginStatus("", 1), { status: "signed_out" });
	});

	it("returns unknown when exit is 0 but output is unrecognized", () => {
		assert.deepEqual(parseAgyLoginStatus("unexpected output", 0), { status: "unknown" });
	});
});

describe("parseAcpAuthenticateTier", () => {
	it("extracts tier name from authenticate result", () => {
		assert.equal(
			parseAcpAuthenticateTier({
				_meta: {
					antigravity: {
						tier: { name: "Google AI Pro", id: "g1-pro-tier", upgradeUri: "https://antigravity.google/g1-upgrade" },
					},
				},
			}),
			"Google AI Pro",
		);
	});

	it("returns undefined for missing or malformed shapes", () => {
		assert.equal(parseAcpAuthenticateTier(undefined), undefined);
		assert.equal(parseAcpAuthenticateTier(null), undefined);
		assert.equal(parseAcpAuthenticateTier({}), undefined);
		assert.equal(parseAcpAuthenticateTier({ _meta: { antigravity: { tier: { name: "   " } } } }), undefined);
	});
});

describe("formatAgyAccountLine", () => {
	it("prefers plan over auth method when both exist", () => {
		assert.equal(
			formatAgyAccountLine({
				status: "signed_in",
				email: "thecososfamily@gmail.com",
				method: "Google OAuth",
				plan: "Google AI Pro",
			}),
			"thecososfamily@gmail.com (Google AI Pro)",
		);
	});

	it("falls back to method or bare email when plan is absent", () => {
		assert.equal(
			formatAgyAccountLine({
				status: "signed_in",
				email: "thecososfamily@gmail.com",
				method: "Google OAuth",
			}),
			"thecososfamily@gmail.com (Google OAuth)",
		);
		assert.equal(
			formatAgyAccountLine({ status: "signed_in", email: "thecososfamily@gmail.com" }),
			"thecososfamily@gmail.com",
		);
	});

	it("renders signed_out, unavailable, and unknown states", () => {
		assert.equal(
			formatAgyAccountLine({ status: "signed_out" }),
			"not signed in (run `agy login` or `agy acp --login`)",
		);
		assert.equal(formatAgyAccountLine({ status: "unavailable" }), "unavailable");
		assert.equal(formatAgyAccountLine({ status: "unknown" }), "unknown");
	});
});

describe("fetchAgyAccount", () => {
	it("collects email from login --status and plan from ACP authenticate", async () => {
		const bin = makeFakeAgy(`
const args = process.argv.slice(2);
if (args[0] === "login" && args[1] === "--status") {
	process.stdout.write("Signed in as thecososfamily@gmail.com (Google OAuth).\\n");
	process.exit(0);
}
if (args[0] === "acp") {
	let buf = "";
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk) => {
		buf += chunk;
		const lines = buf.split("\\n");
		buf = lines.pop() ?? "";
		for (const line of lines) {
			if (!line.trim()) continue;
			const msg = JSON.parse(line);
			if (msg.method === "initialize") {
				process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
			} else if (msg.method === "authenticate") {
				process.stdout.write(JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: { _meta: { antigravity: { tier: { name: "Google AI Pro", id: "g1-pro-tier" } } } },
				}) + "\\n");
			}
		}
	});
}
`);
		const account = await fetchAgyAccount(bin, { statusTimeoutMs: 3000, acpTimeoutMs: 3000 });
		assert.deepEqual(account, {
			status: "signed_in",
			email: "thecososfamily@gmail.com",
			method: "Google OAuth",
			plan: "Google AI Pro",
		});
	});

	it("keeps email when ACP authenticate returns an error", async () => {
		const bin = makeFakeAgy(`
const args = process.argv.slice(2);
if (args[0] === "login" && args[1] === "--status") {
	process.stdout.write("Signed in as user@example.com (Google OAuth).\\n");
	process.exit(0);
}
if (args[0] === "acp") {
	let buf = "";
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk) => {
		buf += chunk;
		const lines = buf.split("\\n");
		buf = lines.pop() ?? "";
		for (const line of lines) {
			if (!line.trim()) continue;
			const msg = JSON.parse(line);
			if (msg.method === "initialize") {
				process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
			} else if (msg.method === "authenticate") {
				process.stdout.write(JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					error: { code: -32000, message: "Authentication required" },
				}) + "\\n");
			}
		}
	});
}
`);
		const account = await fetchAgyAccount(bin, { statusTimeoutMs: 3000, acpTimeoutMs: 3000 });
		assert.deepEqual(account, {
			status: "signed_in",
			email: "user@example.com",
			method: "Google OAuth",
			plan: undefined,
		});
	});

	it("returns signed_out when login --status exits non-zero", async () => {
		const bin = makeFakeAgy(`
const args = process.argv.slice(2);
if (args[0] === "login" && args[1] === "--status") {
	process.stderr.write("Not signed in.\\n");
	process.exit(1);
}
if (args[0] === "acp") {
	process.exit(1);
}
`);
		const account = await fetchAgyAccount(bin, { statusTimeoutMs: 3000, acpTimeoutMs: 3000 });
		assert.deepEqual(account, { status: "signed_out" });
	});

	it("returns unavailable when binary does not exist", async () => {
		const account = await fetchAgyAccount(path.join(os.tmpdir(), "nonexistent-agy-bin-xyz"), {
			statusTimeoutMs: 1000,
			acpTimeoutMs: 1000,
		});
		assert.deepEqual(account, { status: "unavailable" });
	});
});
