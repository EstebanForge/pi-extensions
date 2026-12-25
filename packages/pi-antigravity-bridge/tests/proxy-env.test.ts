import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { withLoopbackNoProxy } from "../src/proxy-env.ts";
import { spawnAgyRaw } from "../src/models.ts";

test("withLoopbackNoProxy: preserves existing entries and appends loopback", () => {
	const env = withLoopbackNoProxy({ NO_PROXY: "corp.local, localhost", no_proxy: "example.test" });
	assert.equal(env.NO_PROXY, "corp.local,localhost,example.test,127.0.0.1,::1");
	assert.equal(env.no_proxy, "corp.local,localhost,example.test,127.0.0.1,::1");
});

test("withLoopbackNoProxy: a single spelling is copied to both", () => {
	const upperOnly = withLoopbackNoProxy({ NO_PROXY: "corp.local" });
	assert.equal(upperOnly.NO_PROXY, "corp.local,localhost,127.0.0.1,::1");
	assert.equal(upperOnly.no_proxy, "corp.local,localhost,127.0.0.1,::1");

	const lowerOnly = withLoopbackNoProxy({ no_proxy: "corp.local" });
	assert.equal(lowerOnly.NO_PROXY, "corp.local,localhost,127.0.0.1,::1");
	assert.equal(lowerOnly.no_proxy, "corp.local,localhost,127.0.0.1,::1");
});

test("withLoopbackNoProxy: populates both spellings when absent", () => {
	const env = withLoopbackNoProxy({});
	assert.equal(env.NO_PROXY, "localhost,127.0.0.1,::1");
	assert.equal(env.no_proxy, "localhost,127.0.0.1,::1");
});

test("spawnAgyRaw: child inherits loopback NO_PROXY", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-proxy-env-"));
	const bin = path.join(dir, "agy");
	fs.writeFileSync(
		bin,
		`#!/bin/sh\nprintf '%s\\n%s\\n' "$NO_PROXY" "$no_proxy"\n`,
		{ mode: 0o755 },
	);
	const prevUpper = process.env.NO_PROXY;
	const prevLower = process.env.no_proxy;
	process.env.NO_PROXY = "corp.local";
	process.env.no_proxy = "corp.local";
	try {
		const out = await spawnAgyRaw(bin, [], 5_000);
		const [upper, lower] = out.trim().split("\n");
		assert.equal(upper, "corp.local,localhost,127.0.0.1,::1");
		assert.equal(lower, "corp.local,localhost,127.0.0.1,::1");
		delete process.env.no_proxy;
		const onlyUpper = await spawnAgyRaw(bin, [], 5_000);
		const [onlyUpperOut, onlyLowerOut] = onlyUpper.trim().split("\n");
		assert.equal(onlyUpperOut, "corp.local,localhost,127.0.0.1,::1");
		assert.equal(onlyLowerOut, "corp.local,localhost,127.0.0.1,::1");
	} finally {
		if (prevUpper === undefined) delete process.env.NO_PROXY;
		else process.env.NO_PROXY = prevUpper;
		if (prevLower === undefined) delete process.env.no_proxy;
		else process.env.no_proxy = prevLower;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
