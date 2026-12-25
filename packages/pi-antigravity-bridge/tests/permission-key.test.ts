import assert from "node:assert/strict";
import { test } from "vitest";
import { permissionMemoryKey } from "../src/acp/connection.ts";

test("permissionMemoryKey: identical requests match regardless of key order", () => {
	const a = permissionMemoryKey({ kind: "edit", title: "Run?", rawInput: { path: "/a", mode: "x" } });
	const b = permissionMemoryKey({ kind: "edit", title: "Run?", rawInput: { mode: "x", path: "/a" } });
	assert.ok(a);
	assert.equal(a, b);
});

test("permissionMemoryKey: different input or locations change the key", () => {
	const base = permissionMemoryKey({ kind: "edit", title: "Run?", rawInput: { path: "/a" } });
	const otherInput = permissionMemoryKey({ kind: "edit", title: "Run?", rawInput: { path: "/b" } });
	const withLocations = permissionMemoryKey({
		kind: "edit",
		title: "Run?",
		rawInput: { path: "/a" },
		locations: [{ path: "/a" }],
	});
	assert.ok(base);
	assert.notEqual(base, otherInput);
	assert.notEqual(base, withLocations);
});

test("permissionMemoryKey: missing title has no memory identity", () => {
	assert.equal(permissionMemoryKey(undefined), undefined);
	assert.equal(permissionMemoryKey({ kind: "edit" }), undefined);
});
