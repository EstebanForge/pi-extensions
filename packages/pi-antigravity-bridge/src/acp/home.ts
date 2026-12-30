import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bridgeDir } from "../config.ts";
import { isPidAlive } from "../mcp-server.ts";
import { bridgeServerEntry, bridgeServerName, readGlobalMcpConfig } from "../mcp-registration.ts";

function record(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must contain a JSON object`);
	return value as Record<string, unknown>;
}

function linkDirectory(source: string, target: string): void {
	try {
		const stat = fs.lstatSync(target);
		if (stat.isSymbolicLink()) {
			if (fs.readlinkSync(target) === source) return;
			fs.unlinkSync(target);
		} else {
			fs.rmSync(target, { recursive: true, force: true });
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	fs.symlinkSync(source, target, "junction");
}

function writeFileAtomic(target: string, data: string, mode: number): void {
	const tmp = `${target}.tmp-${process.pid}`;
	try {
		fs.writeFileSync(tmp, data, { mode });
		fs.renameSync(tmp, target);
	} catch (err) {
		fs.rmSync(tmp, { force: true });
		throw err;
	}
}

function copyFileAtomic(source: string, target: string): void {
	const tmp = `${target}.tmp-${process.pid}`;
	try {
		fs.copyFileSync(source, tmp);
		fs.renameSync(tmp, target);
	} catch (err) {
		fs.rmSync(tmp, { force: true });
		throw err;
	}
}

/** Staging root for isolated agy homes. The directory name predates the
 *  stream-json engine adopting homes; renaming it would strand existing
 *  installs' unswept dirs, so both engines stage under it. */
export function agyHomeStagingDir(): string {
	return path.join(bridgeDir(), "acp-homes");
}

export interface StageAgyHomeOptions {
	geminiHome?: string;
	parentDir?: string;
	/** Dir-name prefix: "acp-home" (ACP engine, default) or "agy-home"
	 *  (stream-json). The sweep accepts both. */
	prefix?: string;
	/** Per-driver tag for reusing `<prefix>-<pid>-<tag>` across respawns.
	 *  agy embeds `--gemini-dir` verbatim in its system prompt, so keeping the
	 *  path stable preserves Gemini's prefix cache on session/load while
	 *  keeping same-pid drivers isolated (issue #71). */
	stableTag?: string;
	/** This session's bridge entry, written ENABLED straight into the staged
	 *  config (issue #14). Never ride the suppression marker here: the marker
	 *  hides bridges from an agy reading the GLOBAL config, and a private-home
	 *  agy never reads global - a marker-disabled own entry would break G9
	 *  silently inside our own home. Omit when the bridge is off. */
	ownBridge?: { pid: number; port: number; token: string; tokenHeader: string };
	/** Sealed home for an isolated nested completion (issue #92): no inherited
	 *  global MCP servers, no global hooks/agents/GEMINI.md - only credentials
	 *  (antigravity-cli link) and an empty mcp_config.json. */
	sealed?: boolean;
}

/** Isolate a spawned agy from per-pid bridge entries in the global MCP
 *  config: the staged home carries the global servers minus every
 *  pi-bridge-* and every disabled entry, plus (optionally) exactly this
 *  session's bridge entry. Disabled servers cannot run anywhere, but per
 *  the issue #54 report agy lists their names in the <mcp_servers> prompt
 *  section only after the first request, so turn 2 of every conversation
 *  would miss the prompt cache if they were staged. */
export function stageAgyHome(opts: StageAgyHomeOptions = {}): string {
	const geminiHome = opts.geminiHome ?? path.join(os.homedir(), ".gemini");
	const globalConfigDir = path.join(geminiHome, "config");
	const globalMcpPath = path.join(globalConfigDir, "mcp_config.json");
	let config: Record<string, unknown> = { mcpServers: {} };
	let filtered: Record<string, unknown> = {};
	if (!opts.sealed) {
		try {
			// Tolerant of the CLI's 0-byte fresh-install file and a UTF-8 BOM;
			// only a missing file means "no config at all" (issue #11).
			config = record(readGlobalMcpConfig(globalMcpPath), globalMcpPath);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
				throw new Error(`Cannot isolate inherited MCP config ${globalMcpPath}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		const servers = record(config.mcpServers ?? {}, `${globalMcpPath} mcpServers`);
		filtered = Object.fromEntries(
			Object.entries(servers).filter(([name, entry]) => {
				if (/^pi-bridge(?:-\d+)?$/.test(name)) return false;
				// Strict: a non-true spelling may still read as enabled to agy, and a
				// wrong drop removes a live server.
				return !(entry && typeof entry === "object" && (entry as { disabled?: unknown }).disabled === true);
			}),
		);
		if (opts.ownBridge) {
			filtered[bridgeServerName(opts.ownBridge.pid)] = bridgeServerEntry({ ...opts.ownBridge, disabled: false });
		}
	}

	const parentDir = opts.parentDir ?? agyHomeStagingDir();
	const prefix = opts.prefix ?? "acp-home";
	fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
	let staged: string;
	let existed = false;
	if (opts.stableTag !== undefined) {
		if (!/^[A-Za-z0-9_-]+$/.test(opts.stableTag)) {
			throw new Error(`Invalid stableTag: ${opts.stableTag}`);
		}
		staged = path.join(parentDir, `${prefix}-${process.pid}-${opts.stableTag}`);
		existed = fs.existsSync(staged);
	} else {
		staged = fs.mkdtempSync(path.join(parentDir, `${prefix}-${process.pid}-`));
	}
	try {
		const stagedConfigDir = path.join(staged, "config");
		fs.mkdirSync(stagedConfigDir, { recursive: true, mode: 0o700 });
		if (opts.sealed) {
			// Sealed: no inherited MCP servers, no global hooks/agents/instructions.
			writeFileAtomic(path.join(stagedConfigDir, "mcp_config.json"), JSON.stringify({ mcpServers: {} }), 0o600);
		} else {
			writeFileAtomic(path.join(stagedConfigDir, "mcp_config.json"), JSON.stringify({ ...config, mcpServers: filtered }), 0o600);
		}

		const appData = path.join(geminiHome, "antigravity-cli");
		const stagedAppData = path.join(staged, "antigravity-cli");
		if (fs.existsSync(appData)) linkDirectory(appData, stagedAppData);
		else if (existed) fs.rmSync(stagedAppData, { recursive: true, force: true });

		const instructions = path.join(geminiHome, "GEMINI.md");
		const stagedInstructions = path.join(staged, "GEMINI.md");
		if (!opts.sealed && fs.existsSync(instructions)) copyFileAtomic(instructions, stagedInstructions);
		else if (existed) fs.rmSync(stagedInstructions, { force: true });

		const stagedConfigNames = new Set<string>(["mcp_config.json"]);
		if (!opts.sealed && fs.existsSync(globalConfigDir)) {
			for (const entry of fs.readdirSync(globalConfigDir, { withFileTypes: true })) {
				if (entry.name === "mcp_config.json") continue;
				const source = path.join(globalConfigDir, entry.name);
				const target = path.join(stagedConfigDir, entry.name);
				let stat: fs.Stats | fs.Dirent = entry;
				if (entry.isSymbolicLink()) {
					try {
						stat = fs.statSync(source);
					} catch (err) {
						if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
						throw err;
					}
				}
				stagedConfigNames.add(entry.name);
				if (stat.isDirectory()) linkDirectory(source, target);
				else if (stat.isFile()) copyFileAtomic(source, target);
			}
		}
		if (existed) {
			for (const entry of fs.readdirSync(stagedConfigDir)) {
				if (!stagedConfigNames.has(entry)) {
					fs.rmSync(path.join(stagedConfigDir, entry), { recursive: true, force: true });
				}
			}
		}
		return staged;
	} catch (err) {
		if (!existed) fs.rmSync(staged, { recursive: true, force: true });
		throw err;
	}
}

/** Sweep staged homes whose owning pi process died. Accepts both engine
 *  prefixes; a home staged by the CURRENT process is skipped (it may be in
 *  use by a live driver - process-exit leftovers are the next start's
 *  problem). */
export function sweepStagedAgyHomes(baseDir: string = agyHomeStagingDir(), alive: (pid: number) => boolean = isPidAlive): void {
	let entries: string[];
	try {
		entries = fs.readdirSync(baseDir);
	} catch {
		return;
	}
	for (const name of entries) {
		const match = /^(?:acp|agy)-home-(\d+)-/.exec(name);
		if (!match) continue;
		const pid = Number(match[1]);
		if (pid === process.pid || alive(pid)) continue;
		removeStagedAgyHome(path.join(baseDir, name));
	}
}

/** Add or refresh this session's own bridge entry in an ALREADY-STAGED
 *  home (the bridge was enabled after the first spawn staged the home
 *  without one). Single-writer file (our pid owns the session), plain
 *  write is fine. */
export function writeOwnBridgeEntry(staged: string, entry: { pid: number; port: number; token: string; tokenHeader: string }): void {
	const cfgPath = path.join(staged, "config", "mcp_config.json");
	const cfg = record(readGlobalMcpConfig(cfgPath), cfgPath);
	const servers = record(cfg.mcpServers ?? {}, `${cfgPath} mcpServers`);
	servers[bridgeServerName(entry.pid)] = bridgeServerEntry({ ...entry, disabled: false });
	// Same-dir tmp + rename: agy watches config dirs, so a truncated
	// mid-write read must be impossible (issue #14 review round 3).
	const tmp = `${cfgPath}.tmp-${process.pid}`;
	fs.writeFileSync(tmp, JSON.stringify({ ...cfg, mcpServers: servers }), { mode: 0o600 });
	fs.renameSync(tmp, cfgPath);
}

export function removeStagedAgyHome(staged: string): void {
	const base = path.basename(staged);
	if (!base.startsWith("acp-home-") && !base.startsWith("agy-home-")) return;
	try {
		if (!fs.lstatSync(staged).isDirectory()) return;
		fs.rmSync(staged, { recursive: true, force: true });
	} catch {
		// Connection teardown is best-effort; startup sweeps crash leftovers.
	}
}
