// Read-only task dashboard over one agy conversation's background tasks
// (.system_generated/tasks/task-<N>.log under the brain dir).
//
// WATCH-ONLY by design. The stream RPC never reports agy's background
// tasks, so visibility comes from this filesystem scan; liveness comes
// from a /proc/<pid>/fd scan on Linux (issue #53: one batched lsof pass
// blows the whole 5s budget on busy hosts) and a batched lsof call over
// every log path elsewhere (per-file lsof would fork-storm). Ownership is
// deliberately NOT resolved: modern agy pipes task output through itself,
// so the process holding a log open proves nothing about which spawned
// job it is, and we never kill what we cannot prove we own. A task is
// "active" while any process holds its log open (a reader counts too —
// cat/less/tail -f will light it up; the dashboard is a watch, not a
// fact), "idle" otherwise; when liveness cannot be proven, liveness is
// unknown and the dashboard says so instead of guessing.

import { readdir, readlink, realpath, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { readTranscriptTail } from "./parked-turn.js";

const TASK_LOG_RE = /^task-(\d+)\.log$/;
const MAX_TASKS = 128;
const LSOFT_TIMEOUT_MS = 5_000;
const PROC_SCAN_BUDGET_MS = 5_000;
const LSOFT_CAP_BYTES = 1024 * 1024;
export const TASK_TAIL_BYTES = 2 * 1024;

export interface AgyTask {
	id: number;
	logPath: string;
	bytes: number;
	modifiedMs: number;
	/** Any process currently holds the log open. */
	active: boolean;
	/** false when lsof is unavailable (liveness could not be checked). */
	livenessKnown: boolean;
}

/** Scan task logs under one conversation dir. Missing dirs return []
 *  (tasks are created on demand). Newest activity first, capped. */
export async function scanAgyTasks(conversationDir: string): Promise<AgyTask[]> {
	const dir = path.join(conversationDir, ".system_generated", "tasks");
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const tasks: AgyTask[] = [];
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		const match = TASK_LOG_RE.exec(entry.name);
		if (!match) continue;
		const logPath = path.join(dir, entry.name);
		try {
			const stats = await stat(logPath);
			tasks.push({
				id: Number(match[1]),
				logPath,
				bytes: stats.size,
				modifiedMs: stats.mtimeMs,
				active: false,
				livenessKnown: false,
			});
		} catch {
			continue; // vanished mid-scan
		}
	}
	tasks.sort((a, b) => b.modifiedMs - a.modifiedMs || b.id - a.id);
	return tasks.slice(0, MAX_TASKS);
}

/** Parse `lsof -nP -Fpn` output into path -> pids holding it open.
 *  Format: `p<PID>` starts a process block; `n<PATH>` marks a file of the
 *  current process. Pure; exported for tests.
 *  Known gap: a log unlinked while held open gets an "n<path> (deleted)"
 *  line whose key never equals the scanned path, so that holder is
 *  invisible and the task reads idle. Left as-is: stripping the suffix
 *  would attribute a rotation survivor to the REPLACEMENT file at the
 *  same path, which is a worse lie. */
export function parseLsofOwners(output: string): Map<string, Set<number>> {
	const owners = new Map<string, Set<number>>();
	let pid: number | undefined;
	for (const line of output.split("\n")) {
		if (line.startsWith("p")) {
			const parsed = Number(line.slice(1));
			pid = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
			continue;
		}
		if (!line.startsWith("n")) continue;
		if (pid === undefined) continue;
		const filePath = line.slice(1);
		if (!filePath) continue;
		let set = owners.get(filePath);
		if (!set) owners.set(filePath, (set = new Set()));
		set.add(pid);
	}
	return owners;
}

type SpawnRaw = (cmd: string, args: string[], timeoutMs: number, capBytes: number) => Promise<string>;

/** One batched lsof over every task log. Resolves undefined when lsof is
 *  missing or failed (spawn error / timeout); resolves "" when lsof ran
 *  and nothing is open (its normal exit-1-empty answer). */
async function lsofOwners(
	logPaths: string[],
	spawnRaw: SpawnRaw = defaultSpawnRaw,
): Promise<string | undefined> {
	if (logPaths.length === 0) return "";
	try {
		return await spawnRaw("lsof", ["-nP", "-Fpn", ...logPaths], LSOFT_TIMEOUT_MS, LSOFT_CAP_BYTES);
	} catch {
		return undefined;
	}
}

async function defaultSpawnRaw(
	cmd: string,
	args: string[],
	timeoutMs: number,
	capBytes: number,
): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		// win32: prevent conhost flash in console-less hosts (issue #42, @JsonSong89).
		const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
		let out = "";
		let settled = false;
		const done = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn();
		};
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			done(() => reject(new Error(`${cmd} timed out`)));
		}, timeoutMs);
		child.stdout.on("data", (d: Buffer) => {
			if (out.length + d.length > capBytes) {
				try {
					child.kill("SIGKILL");
				} catch {
					/* already gone */
				}
				done(() => reject(new Error(`${cmd} output cap exceeded`)));
				return;
			}
			out += d.toString("utf8");
		});
		child.on("error", (err) => done(() => reject(err)));
		child.on("close", () => done(() => resolve(out)));
	});
}

/** Scan plus liveness in one call. Never throws; unknown liveness leaves
 *  livenessKnown false rather than guessing. An explicit spawnRaw is the
 *  test seam (drives lsof); without it Linux uses the /proc fd scan and
 *  falls back to lsof when the scan cannot prove readability. */
export async function listAgyTasks(
	conversationDir: string,
	spawnRaw?: SpawnRaw,
): Promise<AgyTask[]> {
	const tasks = await scanAgyTasks(conversationDir);
	if (tasks.length === 0) return tasks;
	const logPaths = tasks.map((t) => t.logPath);
	let owners: Map<string, Set<number>> | undefined;
	if (spawnRaw) {
		const raw = await lsofOwners(logPaths, spawnRaw);
		owners = raw === undefined ? undefined : parseLsofOwners(raw);
	} else {
		owners = await nativeOwners(logPaths);
	}
	for (const task of tasks) {
		task.livenessKnown = owners !== undefined;
		task.active = (owners?.get(task.logPath)?.size ?? 0) > 0;
	}
	return tasks;
}

/** Production liveness: /proc fd scan on Linux (issue #53), lsof on every
 *  other platform. Unreadable procfs (hidepid=1, EACCES sandboxes) degrades
 *  to lsof before it degrades to unknown; a scan that blew its own deadline
 *  reports unknown directly — lsof would only stall again on the same load. */
export async function nativeOwners(
	logPaths: string[],
	opts: ProcScanOptions = {},
): Promise<Map<string, Set<number>> | undefined> {
	if (process.platform === "linux") {
		const scan = await scanProcFd(logPaths, opts);
		if ("owners" in scan) return scan.owners;
		if (scan.unknown === "deadline") return undefined;
	}
	const raw = await lsofOwners(logPaths);
	return raw === undefined ? undefined : parseLsofOwners(raw);
}

export interface ProcScanOptions {
	/** Root of the procfs tree; tests inject a fake tree. */
	procRoot?: string;
	/** Wall-clock budget; a scan that outlives it reports unknown, never
	 *  partial (a partial scan would false-idle held logs). */
	deadlineMs?: number;
	now?: () => number;
}

type ProcScanOutcome = { owners: Map<string, Set<number>> } | { unknown: "deadline" | "unreadable" };

/** Linux liveness without lsof: match /proc/<pid>/fd readlinks against the
 *  target log paths (issue #53). Targets match by realpath — /proc
 *  readlinks expose the PHYSICAL path while scanned log paths may pass
 *  symlinks (Fedora ostree /var/home). An unlinked-but-held fd reads
 *  "path (deleted)" and stays unmatchable on purpose, same rule as
 *  parseLsofOwners: a rotation survivor must not light up the replacement
 *  file at the same path. Reports unknown — never an empty map — when
 *  liveness is UNKNOWN: /proc unreadable, no foreign fd dir readable
 *  (hidepid=1 lists pids but blocks their fd dirs; EACCES sandboxes are
 *  the same shape), or the deadline hit. hidepid=2 instead hides foreign-
 *  uid pids from readdir entirely, so neither counter moves and the scan
 *  proves same-uid holders only; that is the only uid that writes these
 *  logs, and unprivileged lsof had the same limit. */
export async function procFdOwners(
	logPaths: string[],
	opts: ProcScanOptions = {},
): Promise<Map<string, Set<number>> | undefined> {
	const scan = await scanProcFd(logPaths, opts);
	return "owners" in scan ? scan.owners : undefined;
}

async function scanProcFd(logPaths: string[], opts: ProcScanOptions): Promise<ProcScanOutcome> {
	if (logPaths.length === 0) return { owners: new Map() };
	const now = opts.now ?? Date.now;
	const deadline = now() + (opts.deadlineMs ?? PROC_SCAN_BUDGET_MS);
	const procRoot = opts.procRoot ?? "/proc";
	try {
		await readdir(path.join(procRoot, "self", "fd"));
	} catch {
		return { unknown: "unreadable" };
	}
	const targets = new Map<string, string>();
	await Promise.all(
		logPaths.map(async (p) => {
			try {
				targets.set(await realpath(p), p);
			} catch {
				/* vanished between scanAgyTasks' stat and here */
			}
		}),
	);
	if (targets.size === 0) return { owners: new Map() };
	let dirEntries;
	try {
		dirEntries = await readdir(procRoot, { withFileTypes: true });
	} catch {
		return { unknown: "unreadable" };
	}
	const owners = new Map<string, Set<number>>();
	let readableForeign = 0;
	let unreadableForeign = 0;
	for (const entry of dirEntries) {
		if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
		if (now() > deadline) return { unknown: "deadline" };
		const isSelf = entry.name === String(process.pid);
		const fdDir = path.join(procRoot, entry.name, "fd");
		let fds: string[];
		try {
			fds = await readdir(fdDir);
			if (!isSelf) readableForeign += 1;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			// EACCES/EPERM count toward the hidepid rule; ENOENT is a pid that
			// exited mid-scan or a zombie without an fd dir — skip, not unknown.
			if (!isSelf && (code === "EACCES" || code === "EPERM")) unreadableForeign += 1;
			continue;
		}
		const pid = Number(entry.name);
		for (const fd of fds) {
			if (now() > deadline) return { unknown: "deadline" };
			let target: string;
			try {
				target = await readlink(path.join(fdDir, fd));
			} catch {
				continue; // fd closed between readdir and readlink
			}
			const original = targets.get(target);
			if (!original) continue;
			let set = owners.get(original);
			if (!set) owners.set(original, (set = new Set()));
			set.add(pid);
		}
	}
	if (unreadableForeign > 0 && readableForeign === 0) return { unknown: "unreadable" };
	return { owners };
}

/** Last bytes of a task log for the tail command. Empty string on any
 *  error — tails are best-effort views, not facts. */
export async function tailAgyTaskLog(logPath: string): Promise<string> {
	return readTranscriptTail(logPath, TASK_TAIL_BYTES);
}
