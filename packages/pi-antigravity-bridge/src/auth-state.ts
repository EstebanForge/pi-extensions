// Zero-credential auth-state detection for the local agy runtime.
//
// Two signals, both deliberately content-blind: deterministic driver error
// TEXT classifies a logged-out or expired account, and credential-file
// METADATA (statSync only, never a content read) reports whether any
// credential marker exists on disk. Newer agy versions keep tokens in the OS
// credential store, so missing marker files are a hint, not proof: the
// startup hint falls back to `agy login --status` before warning (issue #81).
//
// The reclassified errorMessage wording is load-bearing: pi-ai's
// isRetryableAssistantError gates provider failover, and login is a
// deterministic, human-fixable failure, so the message carries no
// retryable marker (fail fast, no retry loop, no provider handoff). Raw
// upstream error text is never echoed, so copy drift cannot poison the
// classification or leak credential-store details.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface AuthMetadataOptions {
	home?: string;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
}

/** Cross-platform user config dir (holds antigravity/credential-user-scope). */
export function resolveAntigravityUserConfigDir(
	platform: NodeJS.Platform = process.platform,
	home: string = os.homedir(),
	env: NodeJS.ProcessEnv = process.env,
): string {
	if (platform === "win32") {
		const appData = env.APPDATA?.trim();
		return appData ? path.resolve(appData) : path.join(home, "AppData", "Roaming");
	}
	if (platform === "darwin") return path.join(home, "Library", "Application Support");
	const xdg = env.XDG_CONFIG_HOME?.trim();
	return xdg ? path.resolve(xdg) : path.join(home, ".config");
}

/** Every file agy is known to keep account credential state in. Watched by
 *  stat metadata only; newer agy versions keep tokens in the OS credential
 *  store and leave only the scope or unified-session marker on disk. */
export function antigravityAuthMetadataPaths(options: AuthMetadataOptions = {}): string[] {
	const home = options.home ?? os.homedir();
	const env = options.env ?? process.env;
	const gemini = path.join(home, ".gemini");
	const appData = path.join(gemini, "antigravity-cli");
	const userConfig = resolveAntigravityUserConfigDir(options.platform ?? process.platform, home, env);
	return [
		path.join(gemini, "jetski-standalone-oauth-token"),
		path.join(gemini, "oauth_creds.json"),
		path.join(gemini, "google_accounts.json"),
		path.join(gemini, "antigravity-unified-session"),
		path.join(appData, "antigravity-oauth-token"),
		path.join(appData, "antigravity-oauth-token-unified"),
		path.join(appData, "antigravity-oauth-token-unified-session"),
		path.join(userConfig, "antigravity", "credential-user-scope"),
	];
}

function metadataSignature(file: string): string {
	try {
		const stat = fs.statSync(file);
		// Size + mtime + inode identify state without one content byte.
		return stat.isFile() ? `f:${stat.size}:${stat.mtimeMs}:${stat.ino}` : "nonfile";
	} catch {
		return "missing";
	}
}

/** True when at least one credential marker file exists on disk. */
export function hasAntigravityAuthMetadata(options: AuthMetadataOptions = {}): boolean {
	return antigravityAuthMetadataPaths(options).some((file) => metadataSignature(file) !== "missing");
}

// Evidence-based agy/gRPC auth failure wording. Unanchored by design: it
// runs on machine-generated driver error strings, never on settled agent
// prose (detectAuthNotice guards that path instead).
const AUTH_ERROR_PATTERN =
	/(?:authentication\s+required|not\s+logged\s+in(?:\s+to|to)?\s+antigravity|oauth\s+session\s+expired|token\s+(?:has\s+)?(?:expired|revoked|invalid)|invalid\s+token|invalid_grant|\bunauthenticated\b|\bHTTP\s*401\b|\bcode["\s:]+401\b|error\s+getting\s+token\s+source)/i;

/** Classify a driver/spawn error string as an agy login or session failure. */
export function isAuthErrorMessage(text: string): boolean {
	if (!text) return false;
	return AUTH_ERROR_PATTERN.test(text);
}

const AUTH_NOTICE_MAX_CHARS = 400;
// Start-anchored like the quota notice: only a notice-shaped (near-)whole
// response reclassifies; an answer that merely discusses 401s stays an answer.
const AUTH_NOTICE_PATTERN =
	/^\s*(?:⚠\s*)?(?:(?:error)\s*:\s*)?(?:[a-z][a-z-]*\s+)?(?:authentication\s+required|not\s+logged\s+in(?:\s+to|to)?\s+antigravity|oauth\s+session\s+expired|token\s+(?:has\s+)?(?:expired|revoked|invalid)|invalid_grant|\bunauthenticated\b)/i;

/** Classify a settled response as a login notice agy delivered as agent text.
 *  Conservative by design: false negatives keep a normal reply, false
 *  positives would turn real answers into errors. */
export function detectAuthNotice(response: string): boolean {
	const trimmed = response.trim();
	if (trimmed.length === 0 || trimmed.length > AUTH_NOTICE_MAX_CHARS) return false;
	return AUTH_NOTICE_PATTERN.test(trimmed);
}

// Post-activity second gate: short work reports start with the same phrases
// ("The token expired, so I refreshed it"), and evidenced notices name the
// vendor or its login command.
const AUTH_NOTICE_MARKER = /\b(?:agy|antigravity)\b/i;

/** Strict variant for turns that ran tools or thinking: the shape gate plus a vendor reference. */
export function detectStrictAuthNotice(response: string): boolean {
	return detectAuthNotice(response) && AUTH_NOTICE_MARKER.test(response);
}

/** Retryability-relevant pi errorMessage for a detected auth failure. */
export function authErrorMessage(): string {
	return "Antigravity login missing or expired. Run `agy acp --login` in a terminal, then retry this turn.";
}
