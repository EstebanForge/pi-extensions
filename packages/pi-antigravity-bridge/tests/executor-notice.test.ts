// Executor/backend error notice detection (issue #50). agy can settle a
// transient executor or backend failure (HTTP 404 NOT_FOUND, HTTP 503 Service
// Unavailable) as ⚠ notice text with end_turn instead of a driver error, so
// unattended sessions publish the error line as a successful reply and pi's
// retry and provider failover never fire.
//
// The errorMessage wording is load-bearing: pi-ai's isRetryableAssistantError
// has no 404 and nothing for NOT_FOUND, so the message must carry a retryable
// marker ("server error") while staying clear of every non-retryable pattern.
// The raw upstream notice is never echoed: its text can carry fail-fast
// markers ("insufficient_quota") that poison the classification.
// Run: npm test

import assert from "node:assert/strict";
import { test } from "vitest";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { detectExecutorNotice, executorErrorMessage } from "../src/executor-notice.js";

const ISSUE_404 = "⚠ NOT_FOUND (code 404): Requested entity was not found.";
const ISSUE_503 = `⚠ agent executor error: generating and executing: request failed: Post "https://dailycloudcode-pa.googleapis.com/v1internal:generateContent": Service Unavailable`;
const GRPC_503 = "⚠ UNAVAILABLE (code 503): The service is currently unavailable.";
const GRPC_429 = "⚠ RESOURCE_EXHAUSTED (code 429): The backend reported capacity exhaustion.";

function errorOf(errorMessage: string): AssistantMessage {
	return { stopReason: "error", errorMessage } as AssistantMessage;
}

test("detectExecutorNotice: both observed issue #50 shapes match", () => {
	assert.ok(detectExecutorNotice(ISSUE_404));
	assert.ok(detectExecutorNotice(ISSUE_503));
});

test("detectExecutorNotice: grpc status shapes match", () => {
	assert.ok(detectExecutorNotice(GRPC_503));
	assert.ok(detectExecutorNotice(GRPC_429));
	assert.ok(detectExecutorNotice("⚠ INTERNAL (code 500): Upstream error."));
	assert.ok(detectExecutorNotice("⚠ DEADLINE_EXCEEDED (code 504): Deadline exceeded."));
});

test("detectExecutorNotice: leading emoji and surrounding whitespace", () => {
	assert.ok(detectExecutorNotice(`\n ${ISSUE_404} \n`));
});

test("detectExecutorNotice: permanent grpc statuses still match (retry burn beats a fake success)", () => {
	assert.ok(detectExecutorNotice("⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument."));
});

test("detectExecutorNotice: long answer with a notice mid-text does not match", () => {
	const body = `${"Backend health discussion. ".repeat(30)}${ISSUE_404}`;
	assert.equal(detectExecutorNotice(body), false);
});

test("detectExecutorNotice: prose before the notice keeps the start anchor unmet", () => {
	assert.equal(detectExecutorNotice(`Done editing. ${ISSUE_404}`), false);
	assert.equal(detectExecutorNotice(`Let me check that file. ${ISSUE_503}`), false);
});

test("detectExecutorNotice: warning-style ⚠ prose does not match", () => {
	assert.equal(detectExecutorNotice("⚠ Warning: this will delete files in the target directory."), false);
});

test("detectExecutorNotice: notice text without the ⚠ marker stays a reply", () => {
	assert.equal(detectExecutorNotice("agent executor error: generating and executing: request failed"), false);
	assert.equal(detectExecutorNotice("NOT_FOUND (code 404): Requested entity was not found."), false);
});

test("detectExecutorNotice: lowercase status name does not match", () => {
	assert.equal(detectExecutorNotice("⚠ not_found (code 404): Requested entity was not found."), false);
});

test("detectExecutorNotice: empty response", () => {
	assert.equal(detectExecutorNotice(""), false);
	assert.equal(detectExecutorNotice("   \n"), false);
});

test("detectExecutorNotice: over the length cap", () => {
	assert.equal(detectExecutorNotice(`⚠ agent executor error: ${"x".repeat(520)}`), false);
});

test("executorErrorMessage: satisfies pi's retryable classifier", () => {
	assert.equal(isRetryableAssistantError(errorOf(executorErrorMessage())), true);
});

test("executorErrorMessage: carries no upstream fail-fast marker", () => {
	const message = executorErrorMessage();
	assert.equal(/quota exceeded|billing|insufficient_quota|available balance/i.test(message), false);
});

test("executorErrorMessage: never echoes the raw notice", () => {
	const message = executorErrorMessage();
	assert.equal(message.includes(ISSUE_404), false);
	assert.equal(message.includes("NOT_FOUND"), false);
	assert.equal(message.includes("Service Unavailable"), false);
});
