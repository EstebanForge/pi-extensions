// Issue #61: a long quota reset (hours) makes pi retry the same model against
// a quota that cannot recover within the retry budget, re-spawning agy and
// re-streaming the warning on every attempt. The memo records the reset
// window at settle so later attempts for the same model fail instantly with
// the same retryable wording, before any agy spawn.
// Run: npm test

import assert from "node:assert/strict";
import { test, beforeEach } from "vitest";
import { quotaMemoArm, quotaMemoRemaining, parseResetDuration, formatResetDuration, _resetQuotaMemoForTesting } from "../src/quota-memo.js";

beforeEach(_resetQuotaMemoForTesting);

const MIN = 60_000;
const HOUR = 60 * MIN;

test("parseResetDuration: full h/m/s form", () => {
	assert.equal(parseResetDuration("153h38m14s"), 153 * HOUR + 38 * MIN + 14_000);
});

test("parseResetDuration: short forms omitting zero components", () => {
	assert.equal(parseResetDuration("2h5s"), 2 * HOUR + 5_000);
	assert.equal(parseResetDuration("45s"), 45_000);
	assert.equal(parseResetDuration("3h41m42s"), 3 * HOUR + 41 * MIN + 42_000);
});

test("parseResetDuration: junk returns undefined", () => {
	assert.equal(parseResetDuration(""), undefined);
	assert.equal(parseResetDuration("soon"), undefined);
});

test("formatResetDuration: round-trips and drops zero components", () => {
	assert.equal(formatResetDuration(153 * HOUR + 38 * MIN + 14_000), "153h38m14s");
	assert.equal(formatResetDuration(2 * HOUR + 5_000), "2h5s");
	assert.equal(formatResetDuration(90_000), "1m30s");
	assert.equal(formatResetDuration(45_000), "45s");
});

test("quotaMemoRemaining: live entry returns the remaining window", () => {
	_resetQuotaMemoForTesting();
	quotaMemoArm("m-live", "2h");
	const remaining = parseResetDuration(quotaMemoRemaining("m-live") ?? "");
	assert.ok(remaining !== undefined && remaining <= 2 * HOUR && remaining > 2 * HOUR - 5_000);
});

test("quotaMemoRemaining: expired entry is swept and returns undefined", () => {
	_resetQuotaMemoForTesting();
	quotaMemoArm("m-expired", "1s");
	assert.ok(quotaMemoRemaining("m-expired") !== undefined);
	assert.equal(quotaMemoRemaining("m-expired", Date.now() + 2_000), undefined);
	assert.equal(quotaMemoRemaining("m-expired"), undefined);
});

test("quotaMemoRemaining: unknown model returns undefined", () => {
	assert.equal(quotaMemoRemaining("m-unknown"), undefined);
});

test("quotaMemoArm: re-arming overwrites the window", () => {
	_resetQuotaMemoForTesting();
	quotaMemoArm("m-rearm", "10h");
	quotaMemoArm("m-rearm", "5s");
	assert.ok(quotaMemoRemaining("m-rearm") !== undefined);
	assert.equal(quotaMemoRemaining("m-rearm", Date.now() + 10_000), undefined);
});
