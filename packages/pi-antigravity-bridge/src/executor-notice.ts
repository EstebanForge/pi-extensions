// Executor/backend error notice detection (issue #50). agy can settle a
// transient executor or backend failure as ⚠ notice text with end_turn
// instead of a driver error, so the provider reclassifies the settled
// response into a retryable pi error; otherwise pi's retry and provider
// failover never fire and unattended sessions publish the error line.
//
// The shape gate is the false-positive guard, not a status taxonomy: every
// matched notice gets the same constant message because pi-ai's
// isRetryableAssistantError has no 404 and nothing for NOT_FOUND, so the raw
// text cannot decide retryability. The raw notice is never echoed: its text
// can carry non-retryable markers ("insufficient_quota") that poison the
// classification. ⚠ is required (unlike the quota and auth gates) because
// these shapes never occur in real prose, which also lets one gate cover
// text-only and post-activity turns without the loose/strict split.

// Start-anchored and length-capped so only a notice-shaped (near-)whole
// response reclassifies. The executor prefix and the uppercase grpc status
// with a 3-digit code are the two observed agy shapes.
const EXECUTOR_NOTICE_PATTERN = /^\s*⚠\s*(?:agent executor error:|[A-Z][A-Z_]+ \(code \d{3}\):)/;
const EXECUTOR_NOTICE_MAX_CHARS = 500;

/** Classify a settled driver response as an agy executor/backend notice.
 *  Conservative by design: false negatives keep a normal reply, false
 *  positives would turn real answers into errors. */
export function detectExecutorNotice(response: string): boolean {
	const trimmed = response.trim();
	if (trimmed.length === 0 || trimmed.length > EXECUTOR_NOTICE_MAX_CHARS) return false;
	return EXECUTOR_NOTICE_PATTERN.test(trimmed);
}

/** Retryable-classified pi errorMessage for a detected notice. */
export function executorErrorMessage(): string {
	return "agy server error: Antigravity backend failed transiently";
}
