// Secret redaction for free text: stderr tails, error messages, log string
// values. No length cap here on purpose: callers already bound their own
// output sizes (8192 stderr tails, MAX_STRING truncation), and a cap inside
// this function would silently shorten their output.

const SECRET_PATTERNS: Array<[RegExp, string]> = [
	// API-key prefixes: Google (AIza), OpenAI-style (sk-), npm, GitHub. The
	// left word-boundary stops mid-word matches ("desk-123456789012").
	[/\b(?:AIza|sk-|npm_|gh[opurs]_)[A-Za-z0-9_-]{12,}/gu, "<redacted>"],
	// Google OAuth tokens (access ya29., refresh 1//).
	[/\b(?:ya29\.|1\/\/)[A-Za-z0-9._~+/-]{12,}/gu, "<redacted>"],
	// Google authorization codes (4/0A...) and OAuth client secrets (GOCSPX-).
	[/\b4\/0A[A-Za-z0-9_-]{10,}/gu, "<redacted>"],
	[/\bGOCSPX-[A-Za-z0-9_-]{10,}/gu, "<redacted>"],
	// Bare JWTs (three dot-separated base64url segments). Only the header
	// segment is capped (they are short by construction): that alone bounds
	// the per-start backtracking on hostile dot-free runs, while real-world
	// long payloads (Keycloak/Azure/Okta exceed 1 KB) still redact.
	[/\beyJ[A-Za-z0-9_-]{8,256}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu, "<redacted>"],
	// Credentials in a URL's userinfo; a later @ inside the path cannot match
	// because / breaks the run.
	[/\b(https?:\/\/)[^/?#\s]*@/giu, "$1<redacted>@"],
	// Credential header lines: the whole rest of the line collapses (Basic
	// credentials, every cookie pair). The key text stays for context.
	[/((?:authorization|cookie|set-cookie)\s*[:=]\s*)[^\r\n]+/giu, "$1<redacted>"],
	// Bearer credentials outside header syntax; the digit-or-24-char lookahead
	// spares prose ("the Bearer of bad news", "Bearer authentication failed").
	// Runs after the header rule.
	[/\b(Bearer\s+)(?=[A-Za-z0-9._~+/-]*\d|[A-Za-z0-9._~+/-]{24})[A-Za-z0-9._~+/-]{8,}/giu, "$1<redacted>"],
	// Token-ish JSON fields; the key stays. No bare pwd: PWD= env paths in
	// dumps are worth more than the rare digitless pwd secret.
	[
		/((?:["']?(?:access_token|refresh_token|id_token|client_secret|api[-_]?key|passw(?:or)?d|authorization)["']?)\s*[:=]\s*["']?)[^"'\s,;&}]+/giu,
		"$1<redacted>",
	],
];

/** Replace secret-shaped material with `<redacted>`, preserving structure. */
export function redactText(text: string): string {
	let out = text;
	for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
	return out;
}
