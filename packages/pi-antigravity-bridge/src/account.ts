// Zero-credential account and subscription-tier probe for /agy doctor.
//
// `agy login --status` reports the signed-in Google email (shared across
// stream-json and ACP), while ACP `authenticate` (`oauth-personal`) returns
// `_meta.antigravity.tier.name` (e.g. "Google AI Pro") without starting a
// conversation or spending tokens.

import { spawn } from "node:child_process";
import { agySpawnDetached, killAgyTree, trackAgy } from "./agy-spawn.ts";
import { withLoopbackNoProxy } from "./proxy-env.ts";

const DEFAULT_STATUS_TIMEOUT_MS = 5_000;
const DEFAULT_ACP_TIMEOUT_MS = 15_000;
const STATUS_CAP_BYTES = 16 * 1024;

export type AgyLoginStatus =
	| { status: "signed_in"; email: string; method?: string }
	| { status: "signed_out" }
	| { status: "unavailable" }
	| { status: "unknown" };

export type AgyAccountInfo =
	| { status: "signed_in"; email: string; method?: string; plan?: string }
	| { status: "signed_out" }
	| { status: "unavailable" }
	| { status: "unknown" };

export interface FetchAgyAccountOptions {
	statusTimeoutMs?: number;
	acpTimeoutMs?: number;
}

const SIGNED_IN_RE = /Signed in as\s+([^\s(]+)(?:\s*\(([^)]+)\))?/i;

/** Parse `agy login --status` stdout and exit code into a structured status. */
export function parseAgyLoginStatus(stdout: string, exitCode: number | null): AgyLoginStatus {
	const match = SIGNED_IN_RE.exec(stdout);
	if (match?.[1]) {
		const method = match[2]?.trim();
		return {
			status: "signed_in",
			email: match[1],
			method: method && method.length > 0 ? method : undefined,
		};
	}
	if (exitCode !== null && exitCode !== 0) return { status: "signed_out" };
	return { status: "unknown" };
}

/** Extract `_meta.antigravity.tier.name` from an ACP `authenticate` result. */
export function parseAcpAuthenticateTier(result: unknown): string | undefined {
	if (result === null || typeof result !== "object") return undefined;
	const meta = (result as Record<string, unknown>)._meta;
	if (meta === null || typeof meta !== "object") return undefined;
	const agy = (meta as Record<string, unknown>).antigravity;
	if (agy === null || typeof agy !== "object") return undefined;
	const tier = (agy as Record<string, unknown>).tier;
	if (tier === null || typeof tier !== "object") return undefined;
	const name = (tier as Record<string, unknown>).name;
	if (typeof name !== "string") return undefined;
	const trimmed = name.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** One-line `/agy doctor` rendering for account + plan. */
export function formatAgyAccountLine(account: AgyAccountInfo): string {
	if (account.status === "signed_in") {
		const qualifier = account.plan ?? account.method;
		return qualifier ? `${account.email} (${qualifier})` : account.email;
	}
	if (account.status === "signed_out") {
		return "not signed in (run `agy login` or `agy acp --login`)";
	}
	return account.status;
}

/** Run `agy login --status` and parse the signed-in account (non-secret).
 *  Shared by /agy doctor's account probe and the startup credential hint
 *  fallback (issue #81). */
export function probeLoginStatus(
	binary: string,
	timeoutMs: number = DEFAULT_STATUS_TIMEOUT_MS,
): Promise<AgyLoginStatus> {
	return new Promise((resolve) => {
		let out = "";
		let settled = false;
		let proc: ReturnType<typeof spawn> | undefined;

		const finish = (status: AgyLoginStatus) => {
			if (settled) return;
			settled = true;
			clearTimeout(watchdog);
			resolve(status);
		};

		try {
			proc = spawn(binary, ["login", "--status"], {
				stdio: ["ignore", "pipe", "ignore"],
				shell: false,
				detached: agySpawnDetached,
				windowsHide: true,
				env: withLoopbackNoProxy(process.env),
			});
			trackAgy(proc);
		} catch {
			finish({ status: "unavailable" });
			return;
		}

		const watchdog = setTimeout(() => {
			if (proc) killAgyTree(proc);
			finish({ status: "unknown" });
		}, timeoutMs);

		proc.stdout?.setEncoding("utf8");
		proc.stdout?.on("data", (chunk: string) => {
			if (out.length < STATUS_CAP_BYTES) out = (out + chunk).slice(0, STATUS_CAP_BYTES);
		});
		proc.on("error", (err: NodeJS.ErrnoException) => {
			finish(err.code === "ENOENT" ? { status: "unavailable" } : { status: "unknown" });
		});
		proc.on("close", (code) => {
			finish(parseAgyLoginStatus(out, code));
		});
	});
}

function probeAcpTier(binary: string, timeoutMs: number): { promise: Promise<string | undefined>; cancel: () => void } {
	let settled = false;
	let proc: ReturnType<typeof spawn> | undefined;
	let watchdog: ReturnType<typeof setTimeout> | undefined;
	let resolveFn: (tier: string | undefined) => void = () => {};

	const finish = (tier: string | undefined) => {
		if (settled) return;
		settled = true;
		if (watchdog) clearTimeout(watchdog);
		if (proc) killAgyTree(proc);
		resolveFn(tier);
	};

	const promise = new Promise<string | undefined>((resolve) => {
		resolveFn = resolve;
		try {
			proc = spawn(binary, ["acp", "--stdio"], {
				stdio: ["pipe", "pipe", "ignore"],
				shell: false,
				detached: agySpawnDetached,
				windowsHide: true,
				env: withLoopbackNoProxy(process.env),
			});
			trackAgy(proc);
		} catch {
			finish(undefined);
			return;
		}

		watchdog = setTimeout(() => finish(undefined), timeoutMs);

		let buf = "";
		proc.stdout?.setEncoding("utf8");
		proc.stdout?.on("data", (chunk: string) => {
			buf += chunk;
			const lines = buf.split("\n");
			buf = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.trim()) continue;
				let msg: Record<string, unknown>;
				try {
					msg = JSON.parse(line) as Record<string, unknown>;
				} catch {
					continue;
				}
				if (msg.id === 1) {
					if (msg.error) {
						finish(undefined);
						return;
					}
					proc?.stdin?.write(
						`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "authenticate", params: { methodId: "oauth-personal" } })}\n`,
					);
				} else if (msg.id === 2) {
					finish(msg.error ? undefined : parseAcpAuthenticateTier(msg.result));
					return;
				}
			}
		});

		proc.on("error", () => finish(undefined));
		proc.on("close", () => finish(undefined));

		proc.stdin?.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } },
			})}\n`,
		);
	});

	return { promise, cancel: () => finish(undefined) };
}

/** Probe the signed-in Google account email and ACP subscription tier. */
export async function fetchAgyAccount(
	binary: string = "agy",
	options: FetchAgyAccountOptions = {},
): Promise<AgyAccountInfo> {
	const statusTimeoutMs = options.statusTimeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS;
	const acpTimeoutMs = options.acpTimeoutMs ?? DEFAULT_ACP_TIMEOUT_MS;

	const tierProbe = probeAcpTier(binary, acpTimeoutMs);
	const login = await probeLoginStatus(binary, statusTimeoutMs);
	if (login.status !== "signed_in") {
		tierProbe.cancel();
		return login;
	}

	const plan = await tierProbe.promise;
	return {
		status: "signed_in",
		email: login.email,
		method: login.method,
		plan,
	};
}
