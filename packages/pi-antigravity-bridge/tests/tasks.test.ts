// Unit tests for the task dashboard (src/tasks.ts). Filesystem behavior
// runs against real temp dirs; the lsof call is faked at the spawn seam.
// Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import {
	listAgyTasks,
	nativeOwners,
	parseLsofOwners,
	procFdOwners,
	scanAgyTasks,
	tailAgyTaskLog,
	type AgyTask,
} from "../src/tasks.js";

function tmpConversation(tasks: Array<{ id: number; bytes?: number; mtimeMs?: number }>): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tasks-"));
	const taskDir = path.join(dir, ".system_generated", "tasks");
	fs.mkdirSync(taskDir, { recursive: true });
	for (const t of tasks) {
		const file = path.join(taskDir, `task-${t.id}.log`);
		fs.writeFileSync(file, Buffer.alloc(t.bytes ?? 10));
		if (t.mtimeMs !== undefined) fs.utimesSync(file, new Date(t.mtimeMs), new Date(t.mtimeMs));
	}
	return dir;
}

// --- scanAgyTasks ------------------------------------------------------------

test("scanAgyTasks: ids parsed, foreign files ignored, newest first with id tiebreak", async () => {
	const dir = tmpConversation([
		{ id: 1, mtimeMs: 1000 },
		{ id: 2, mtimeMs: 3000 },
		{ id: 10, mtimeMs: 3000 },
	]);
	try {
		fs.writeFileSync(path.join(dir, ".system_generated", "tasks", "task-x.log"), "nope");
		fs.writeFileSync(path.join(dir, ".system_generated", "tasks", "notes.md"), "nope");
		fs.mkdirSync(path.join(dir, ".system_generated", "tasks", "task-99.log"));
		const tasks = await scanAgyTasks(dir);
		assert.deepEqual(tasks.map((t) => t.id), [10, 2, 1]); // tie on mtime -> higher id first
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("scanAgyTasks: missing dir and cap behavior", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tasks-empty-"));
	try {
		assert.deepEqual(await scanAgyTasks(path.join(dir, "nope")), []);
		const many = tmpConversation(Array.from({ length: 130 }, (_, i) => ({ id: i, mtimeMs: i })));
		try {
			assert.equal((await scanAgyTasks(many)).length, 128);
		} finally {
			fs.rmSync(many, { recursive: true, force: true });
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// --- parseLsofOwners ---------------------------------------------------------

test("parseLsofOwners: -Fpn blocks map paths to holder pids", () => {
	// n lines carry the absolute path verbatim after the leading n.
	const owners = parseLsofOwners(
		["p123", "n/tmp/a.log", "n/tmp/b.log", "p456", "n/tmp/a.log", "p0", "n/tmp/skip.log", "n", ""].join("\n"),
	);
	assert.deepEqual([...owners.get("/tmp/a.log") ?? []].sort(), [123, 456]);
	assert.deepEqual([...owners.get("/tmp/b.log") ?? []], [123]);
	assert.equal(owners.has("/tmp/skip.log"), false); // p0 is not a valid pid block
	assert.equal(owners.has(""), false);
});

// --- listAgyTasks ------------------------------------------------------------

test("listAgyTasks: lsof ran -> liveness known, held log is ACTIVE", async () => {
	const dir = tmpConversation([{ id: 1, mtimeMs: 2000 }, { id: 2, mtimeMs: 1000 }]);
	try {
		const log1 = path.join(dir, ".system_generated", "tasks", "task-1.log");
		const lsofOut = `p4242\nn${log1}\n`;
		const spawnRaw = async (cmd: string, args: string[]) => {
			assert.equal(cmd, "lsof");
			assert.ok(args.includes(log1));
			assert.ok(args.includes(path.join(dir, ".system_generated", "tasks", "task-2.log")));
			return lsofOut;
		};
		const tasks = await listAgyTasks(dir, spawnRaw);
		assert.deepEqual(tasks.map((t) => [t.id, t.active, t.livenessKnown]), [
			[1, true, true],
			[2, false, true],
		]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("listAgyTasks: lsof ran with empty output -> all idle, still known", async () => {
	const dir = tmpConversation([{ id: 1 }]);
	try {
		const tasks = await listAgyTasks(dir, async () => "");
		assert.deepEqual(tasks.map((t) => [t.active, t.livenessKnown]), [[false, true]]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("listAgyTasks: lsof missing -> liveness unknown, never active", async () => {
	const dir = tmpConversation([{ id: 1 }]);
	try {
		const tasks = await listAgyTasks(dir, async () => {
			throw new Error("ENOENT");
		});
		assert.deepEqual(tasks.map((t) => [t.active, t.livenessKnown]), [[false, false]]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("listAgyTasks: no tasks -> no lsof spawned", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tasks-none-"));
	try {
		const tasks = await listAgyTasks(dir, async () => {
			throw new Error("must not spawn");
		});
		assert.deepEqual(tasks, [] satisfies AgyTask[]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("listAgyTasks: lsof cap breach degrades to unknown liveness", async () => {
	const dir = tmpConversation([{ id: 1 }]);
	try {
		const tasks = await listAgyTasks(dir, async () => {
			throw new Error("lsof output cap exceeded");
		});
		assert.deepEqual(tasks.map((t) => [t.active, t.livenessKnown]), [[false, false]]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// --- procFdOwners (Linux /proc scan, issue #53) ------------------------------

interface FakePid {
	pid: string;
	links?: Array<{ fd: string; target: string }>;
	/** chmod mode for the pid dir (e.g. 0o000 to fake EACCES). */
	mode?: number;
}

/** A fake /proc tree: self/fd always readable; each pid dir carries fd
 *  symlinks pointing at raw physical paths (what readlink would return). */
function fakeProc(pids: FakePid[]): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-proc-"));
	fs.mkdirSync(path.join(root, "self", "fd"), { recursive: true });
	for (const p of pids) {
		const dir = path.join(root, p.pid);
		fs.mkdirSync(path.join(dir, "fd"), { recursive: true });
		for (const l of p.links ?? []) fs.symlinkSync(l.target, path.join(dir, "fd", l.fd));
		if (p.mode !== undefined) fs.chmodSync(dir, p.mode);
	}
	return root;
}

function cleanupProc(root: string): void {
	for (const entry of fs.readdirSync(root)) {
		if (/^\d+$/.test(entry)) {
			try {
				fs.chmodSync(path.join(root, entry), 0o700);
			} catch {
				/* already gone */
			}
		}
	}
	fs.rmSync(root, { recursive: true, force: true });
}

function heldLog(): { dir: string; log: string } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-held-"));
	const log = path.join(dir, "task-9.log");
	fs.writeFileSync(log, "x");
	return { dir, log };
}

const isLinux = process.platform === "linux";

test("procFdOwners: real /proc finds a fd we hold open", { skip: !isLinux }, async () => {
	const { dir, log } = heldLog();
	const handle = fs.openSync(log, "r");
	try {
		const owners = await procFdOwners([log]);
		assert.ok(owners);
		assert.deepEqual([...owners.get(log) ?? []], [process.pid]);
	} finally {
		fs.closeSync(handle);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("procFdOwners: fake /proc maps holder pids and leaves idle logs known-idle", async () => {
	const { dir, log } = heldLog();
	const idle = path.join(dir, "task-1.log");
	fs.writeFileSync(idle, "y");
	const procRoot = fakeProc([{ pid: "4242", links: [{ fd: "3", target: log }] }]);
	try {
		const owners = await procFdOwners([idle, log], { procRoot });
		assert.ok(owners);
		assert.deepEqual([...owners.get(log) ?? []], [4242]);
		assert.equal(owners.has(idle), false);
	} finally {
		cleanupProc(procRoot);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("procFdOwners: symlinked log path matches through realpath", async () => {
	const real = fs.mkdtempSync(path.join(os.tmpdir(), "agy-real-"));
	const link = fs.mkdtempSync(path.join(os.tmpdir(), "agy-link-"));
	const physical = path.join(real, "task-3.log");
	fs.writeFileSync(physical, "z");
	const viaLink = path.join(link, "task-3.log");
	fs.symlinkSync(physical, viaLink);
	const procRoot = fakeProc([{ pid: "777", links: [{ fd: "4", target: physical }] }]);
	try {
		const owners = await procFdOwners([viaLink], { procRoot });
		assert.ok(owners);
		assert.deepEqual([...owners.get(viaLink) ?? []], [777]);
	} finally {
		cleanupProc(procRoot);
		fs.rmSync(real, { recursive: true, force: true });
		fs.rmSync(link, { recursive: true, force: true });
	}
});

test("procFdOwners: unlinked-but-held fd stays unmatchable (rotation rule)", async () => {
	// Same decision as parseLsofOwners: the "path (deleted)" readlink never
	// equals a scanned path, so a rotation survivor cannot light up the
	// replacement file at the same path.
	const { dir, log } = heldLog();
	const procRoot = fakeProc([{ pid: "505", links: [{ fd: "5", target: `${log} (deleted)` }] }]);
	try {
		const owners = await procFdOwners([log], { procRoot });
		assert.ok(owners);
		assert.equal(owners.size, 0);
	} finally {
		cleanupProc(procRoot);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("procFdOwners: unreadable foreign dirs and no readable ones -> UNKNOWN, not empty", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
	// hidepid=2 / sandbox: a naive scan would return {} = known-idle and
	// silently baseline held logs. It must degrade to unknown instead.
	const { dir, log } = heldLog();
	const procRoot = fakeProc([{ pid: "900", mode: 0o000 }]);
	try {
		assert.equal(await procFdOwners([log], { procRoot }), undefined);
	} finally {
		cleanupProc(procRoot);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("procFdOwners: missing self/fd -> unknown", async () => {
	const { dir, log } = heldLog();
	const procRoot = fakeProc([]);
	fs.rmSync(path.join(procRoot, "self"), { recursive: true, force: true });
	try {
		assert.equal(await procFdOwners([log], { procRoot }), undefined);
	} finally {
		cleanupProc(procRoot);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("procFdOwners: deadline hit mid-scan -> unknown, never partial", async () => {
	const { dir, log } = heldLog();
	const procRoot = fakeProc([{ pid: "4242", links: [{ fd: "3", target: log }] }]);
	try {
		assert.equal(await procFdOwners([log], { procRoot, deadlineMs: -1 }), undefined);
	} finally {
		cleanupProc(procRoot);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("nativeOwners: a proc deadline does not fall through to lsof (peer review R3)", { skip: !isLinux }, async () => {
	// lsof on this machine would answer (that is the point of #53: it is slow,
	// not absent), so an undefined result here proves the scan's deadline hit
	// is reported as unknown instead of paying a second 5s stall.
	const { dir, log } = heldLog();
	const procRoot = fakeProc([{ pid: "4242", links: [{ fd: "3", target: log }] }]);
	try {
		assert.equal(await nativeOwners([log], { procRoot, deadlineMs: -1 }), undefined);
	} finally {
		cleanupProc(procRoot);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("listAgyTasks: production path on Linux uses the /proc scan (idle logs known)", { skip: !isLinux }, async () => {
	const dir = tmpConversation([{ id: 1, mtimeMs: 1000 }]);
	try {
		const tasks = await listAgyTasks(dir);
		assert.deepEqual(tasks.map((t) => [t.active, t.livenessKnown]), [[false, true]]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// --- tailAgyTaskLog ----------------------------------------------------------

test("tailAgyTaskLog: last bytes only, missing file empty", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tail-"));
	try {
		const file = path.join(dir, "task-7.log");
		fs.writeFileSync(file, "x".repeat(5000) + "THE-END");
		const tail = await tailAgyTaskLog(file);
		assert.ok(tail.endsWith("THE-END"));
		assert.ok(tail.length <= 2048);
		assert.equal(await tailAgyTaskLog(path.join(dir, "nope")), "");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
