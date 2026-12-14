// Redaction: secret-shaped material embedded in free text (stderr tails,
// error messages, log string values) must never survive to disk or UI.

import assert from "node:assert/strict";
import { test } from "vitest";
import { redactText } from "../src/redact.js";

test("redactText: API keys embedded in prose", () => {
	assert.equal(redactText("boom AIzaSyA-1234567890abcdefghijklmnopqrstu done"), "boom <redacted> done");
	assert.equal(redactText("sk-abc123def456ghi789jkl failed"), "<redacted> failed");
	assert.equal(redactText("npm_XXXXXXXXXXXXXXXXXXXXXX rejected"), "<redacted> rejected");
	assert.equal(redactText("ghs_ABCDEFghijklmnopqrst"), "<redacted>");
	assert.equal(redactText("ghp_XXXXXXXXXXXXXXXXXXXXXX revoked"), "<redacted> revoked");
});

test("redactText: OAuth tokens", () => {
	assert.equal(redactText("auth failed for ya29.a0AfB_by-abcdef123456"), "auth failed for <redacted>");
	assert.equal(redactText("refresh token 1//abcXYZ9876543210-_ref expired"), "refresh token <redacted> expired");
});

test("redactText: authorization and cookie header lines collapse whole values", () => {
	const out = redactText("request rejected; authorization: Bearer sk-abc123def456ghi789jkl");
	assert.equal(out.includes("sk-abc"), false);
	assert.ok(out.includes("<redacted>"));
	assert.equal(redactText("set-cookie: session=abc123; path=/").includes("<redacted>"), true);
	assert.equal(redactText("Authorization: Basic dXNlcjpwYXNz"), "Authorization: <redacted>");
	assert.equal(redactText("Cookie: a=1; b=2; c=3"), "Cookie: <redacted>");
	assert.equal(redactText("authorization: Bearer ya29.a0AfB_by-abcdef123456"), "authorization: <redacted>");
});

test("redactText: token-ish JSON fields", () => {
	const out = redactText('{"client_secret":"s3cr3t-value-xyz","api_key":"AIzaSyA-1234567890abcdefghijklmnopqrstu"}');
	assert.equal(out.includes("s3cr3t"), false);
	assert.equal(out.includes("AIzaSyA"), false);
	assert.ok(out.includes("<redacted>"));
});

test("redactText: ordinary text untouched", () => {
	assert.equal(redactText("turn 3 completed, 1284 tokens used, status OK"), "turn 3 completed, 1284 tokens used, status OK");
	assert.equal(redactText(""), "");
});

test("redactText: Google authorization codes and client secrets", () => {
	assert.equal(redactText("grant failed 4/0AaBbCcDdEeFf123456"), "grant failed <redacted>");
	assert.equal(redactText("bad client secret GOCSPX-9f8e7d6c5b4a revoked"), "bad client secret <redacted> revoked");
});

test("redactText: bare JWTs without a named field", () => {
	const out = redactText(
		"token rejected: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OH0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c",
	);
	assert.equal(out.includes("eyJ"), false);
	assert.ok(out.includes("<redacted>"));
	// A real-sized 1 KB token redacts, and so do oversized payloads (Keycloak/
	// Azure/Okta exceed 1 KB): only the short header segment is capped.
	const fat = "tok eyJhbGciOiJSUzI1NiJ9." + "c".repeat(900) + ".SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c";
	assert.equal(redactText(fat).includes("eyJ"), false);
	const fatPayload = "tok eyJhbGciOiJSUzI1NiJ9." + "c".repeat(1100) + ".SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c";
	assert.equal(redactText(fatPayload).includes("eyJ"), false);
});

test("redactText: hostile dot-free JWT-shaped input does not backtrack quadratically", () => {
	const hostile = "-eyJ".repeat(50000);
	const t = Date.now();
	const out = redactText(hostile);
	assert.equal(out.length, hostile.length);
	assert.ok(Date.now() - t < 5000, "redaction ran quadratic; the segment cap regressed");
});

test("redactText: bare Bearer credentials outside header syntax", () => {
	const out = redactText('upstream said "Bearer abc123def456ghi" is stale');
	assert.equal(out.includes("abc123def456"), false);
	assert.ok(out.includes("Bearer <redacted>"));
	assert.equal(redactText("the Bearer of bad news"), "the Bearer of bad news");
	assert.equal(redactText("Bearer authentication failed"), "Bearer authentication failed");
	// Long opaque tokens with no digit still redact; 24 chars of class run is
	// beyond ordinary prose words.
	assert.equal(redactText("Bearer abcdefghijklmnopqrstuvwx"), "Bearer <redacted>");
});

test("redactText: credential header lines keep line structure and pin the prose trade", () => {
	assert.equal(redactText("Authorization: x\r\nkeep next"), "Authorization: <redacted>\r\nkeep next");
	// The accepted over-redaction: an ordinary word that collides with a
	// header key wipes the rest of the line. Pinned so it stays a decision.
	assert.equal(redactText("the cookie = chocolate chip recipe"), "the cookie = <redacted>");
});

test("redactText: authorization values in JSON shape", () => {
	assert.equal(redactText('{"authorization":"abc123def456"}'), '{"authorization":"<redacted>"}');
});

test("redactText: userinfo credentials in URLs", () => {
	const out = redactText("https://user:p4ssw0rd123@api.example.com/v1 failed");
	assert.equal(out.includes("p4ssw0rd123"), false);
	assert.ok(out.startsWith("https://<redacted>@api.example.com/v1 failed"));
	assert.equal(redactText("see https://example.com/@handle for docs"), "see https://example.com/@handle for docs");
});

test("redactText: password fields caught, PWD env paths survive", () => {
	assert.equal(redactText('{"password":"hunter2secret"}'), '{"password":"<redacted>"}');
	assert.equal(redactText("PWD=/home/esteban/Dev is the workdir"), "PWD=/home/esteban/Dev is the workdir");
});

test("redactText: word-boundary stops mid-word false positives", () => {
	// "desk-" contains "sk-"; without the left \b this corrupted ordinary text.
	assert.equal(redactText("desk-1234567890123456 is a desk id"), "desk-1234567890123456 is a desk id");
	assert.equal(redactText("risk-management-123456789012"), "risk-management-123456789012");
});
