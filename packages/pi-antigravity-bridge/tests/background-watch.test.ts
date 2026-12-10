// Background-watch unit tests. Virtual clock: sleep() advances it, listTasks
// reads it, so every timing assertion is deterministic.
import assert from "node:assert/strict";
import { test } from "vitest";
import type { AgyTask } from "../src/tasks.js";
import {
	armBackgroundWatch,
	buildTaskWakeContent,
	looksBackgroundNativeCall,
	rearmPlansFromEntries,
	type BackgroundWatchOptions,
} from "../src/background-watch.js";

interface VirtualClock {
	now(): number;
	sleep(ms: number): Promise<void>;
}

/** Sleep advances the virtual clock to the pending timer, so back-to-back
 *  polls run without real waits. One timer at a time (the watcher polls
 *  serially). */
function makeClock(): VirtualClock {
	let t = 0;
	return {
		now: () => t,
		sleep(ms: number) {
			t += ms;
			return Promise.resolve();
		},
	};
}

function task(overrides: Partial<AgyTask> = {}): AgyTask {
	return {
		id: 2,
		logPath: "/brain/conv/.system_generated/tasks/task-2.log",
		bytes: 100,
		modifiedMs: 0,
		active: false,
		livenessKnown: true,
		...overrides,
	};
}

type Scanner = () => Promise<AgyTask[]>;

/** finish() sets stopped BEFORE awaiting tails and sending the wake, so the
 *  drive loop can observe the stop while the wake is still in flight. Yield
 *  one macrotask before asserting. */
const tick = (): Promise<void> => new Promise<void>((r) => setTimeout(r, 0));

function makeOpts(clock: VirtualClock, scanner: Scanner, wake: (content: string) => void): BackgroundWatchOptions {
	return {
		conversationId: "conv-1",
		conversationDir: "/brain/conv",
		turnStartMs: -60_000,
		listTasks: scanner,
		tail: async (logPath) => `tail of ${logPath}`,
		sendWake: wake,
		log: () => {},
		sleep: clock.sleep,
		now: clock.now,
	};
}

test("looksBackgroundNativeCall matches the probe-verified WaitMsBeforeAsync shape", () => {
	assert.equal(looksBackgroundNativeCall({ CommandLine: "sleep 45", WaitMsBeforeAsync: 500 }), true);
	assert.equal(looksBackgroundNativeCall({ CommandLine: "sleep 45", WaitMsBeforeAsync: 0 }), false);
	assert.equal(looksBackgroundNativeCall({ CommandLine: "sleep 45" }), false);
	assert.equal(looksBackgroundNativeCall({ WaitMsBeforeAsync: "500" }), false);
	assert.equal(looksBackgroundNativeCall({}), false);
});

test("watcher wakes once after the quiet window and stops", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	const settles: Array<{ outcome: string; taskIds: number[] }> = [];
	let polls = 0;
	// Active only on the first poll; stats never change after creation, so
	// settled = inactive AND unchanged across quietMs (30s = 6 polls at 5s).
	const scanner: Scanner = async () => {
		polls += 1;
		return [task({ active: polls <= 1, bytes: 100, modifiedMs: 0 })];
	};
	const watch = armBackgroundWatch({
		...makeOpts(clock, scanner, (c) => wakes.push(c)),
		onSettle: (r) => settles.push(r),
	});
	for (let i = 0; i < 12 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 1);
	assert.match(wakes[0]!, /no writer observed/);
	assert.match(wakes[0]!, /task-2/);
	assert.match(wakes[0]!, /tail of \/brain\/conv/);
	assert.deepEqual(settles, [{ outcome: "settled", taskIds: [2] }]);
});

test("watcher never says finished; wording is liveness-only", () => {
	const content = buildTaskWakeContent([{ id: 7, logPath: "/t/task-7.log", tailText: "done" }], "settled", 42);
	assert.doesNotMatch(content, /\bfinished\b/i);
	assert.match(content, /no writer observed/);
	assert.match(content, /UNTRUSTED/);
});

test("watcher caps and wakes with gave-up wording", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	const scanner: Scanner = async () => [task({ active: true })];
	const watch = armBackgroundWatch({ ...makeOpts(clock, scanner, (c) => wakes.push(c)), capMs: 60_000 });
	for (let i = 0; i < 40 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 1);
	assert.match(wakes[0]!, /gave up|stopped watching/);
	assert.match(wakes[0]!, /UNTRUSTED/);
});

test("spurious arm with no task logs stops silently without waking", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	const scanner: Scanner = async () => [];
	const watch = armBackgroundWatch(makeOpts(clock, scanner, (c) => wakes.push(c)));
	for (let i = 0; i < 12 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 0);
});

test("a task log appearing mid-watch joins the tracked set", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	let polls = 0;
	const scanner: Scanner = async () => {
		polls += 1;
		return polls < 3 ? [] : [task({ id: 9, active: false, bytes: 5, modifiedMs: 0 })];
	};
	const watch = armBackgroundWatch(makeOpts(clock, scanner, (c) => wakes.push(c)));
	for (let i = 0; i < 20 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 1);
	assert.match(wakes[0]!, /task-9/);
});

test("stop() mid-flight wakes nobody", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	const scanner: Scanner = async () => [task({ active: true })];
	const watch = armBackgroundWatch(makeOpts(clock, scanner, (c) => wakes.push(c)));
	watch.stop();
	watch.stop();
	await clock.sleep(100_000);
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 0);
});

test("a growing log never settles on liveness-unknown alone; cap catches it", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	let polls = 0;
	const scanner: Scanner = async () => {
		polls += 1;
		return [task({ active: false, livenessKnown: false, bytes: polls * 10, modifiedMs: 0 })];
	};
	const watch = armBackgroundWatch({ ...makeOpts(clock, scanner, (c) => wakes.push(c)), capMs: 45_000 });
	for (let i = 0; i < 20 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 1);
	assert.match(wakes[0]!, /gave up|stopped watching/);
});

test("a finished sync-command log present at poll 1 never wakes; the settled twin still lands", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	const settles: Array<{ outcome: string; taskIds: number[] }> = [];
	const scanner: Scanner = async () => [task({ active: false, livenessKnown: true, bytes: 100, modifiedMs: 0 })];
	const watch = armBackgroundWatch({
		...makeOpts(clock, scanner, (c) => wakes.push(c)),
		onSettle: (r) => settles.push(r),
	});
	for (let i = 0; i < 12 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 0);
	assert.deepEqual(settles, [{ outcome: "settled", taskIds: [] }]);
});

test("mixed turn: the finished sync log is skipped, the live background task still wakes", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	const settles: Array<{ outcome: string; taskIds: number[] }> = [];
	let polls = 0;
	const scanner: Scanner = async () => {
		polls += 1;
		return [
			task({ id: 2, active: false, livenessKnown: true, bytes: 100, modifiedMs: 0 }),
			task({ id: 3, logPath: "/brain/conv/.system_generated/tasks/task-3.log", active: polls <= 6, bytes: 50, modifiedMs: 1_000 }),
		];
	};
	const watch = armBackgroundWatch({
		...makeOpts(clock, scanner, (c) => wakes.push(c)),
		onSettle: (r) => settles.push(r),
	});
	for (let i = 0; i < 40 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 1);
	assert.match(wakes[0]!, /task-3/);
	assert.doesNotMatch(wakes[0]!, /task-2/);
	assert.deepEqual(settles, [{ outcome: "settled", taskIds: [3] }]);
});

test("a poll-1 finished log that grows later re-enters the watch and wakes", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	let polls = 0;
	// The virtual clock interleaves driver and watcher sleeps, so polls land
	// at t=0/15s/30s; growth at poll 2 is the first poll inside the 30s
	// quiet window (real runtime polls every 5s).
	const scanner: Scanner = async () => {
		polls += 1;
		return [task({ active: false, livenessKnown: true, bytes: polls <= 1 ? 100 : 200, modifiedMs: 0 })];
	};
	const watch = armBackgroundWatch(makeOpts(clock, scanner, (c) => wakes.push(c)));
	for (let i = 0; i < 40 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 1);
	assert.match(wakes[0]!, /task-2/);
});

test("a watch whose task vanishes before settle still lands the settled twin at the cap", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	const settles: Array<{ outcome: string; taskIds: number[] }> = [];
	let polls = 0;
	const scanner: Scanner = async () => {
		polls += 1;
		return polls <= 2 ? [task({ id: 4, active: true, bytes: 10, modifiedMs: 0 })] : [];
	};
	const watch = armBackgroundWatch({
		...makeOpts(clock, scanner, (c) => wakes.push(c)),
		capMs: 60_000,
		onSettle: (r) => settles.push(r),
	});
	for (let i = 0; i < 40 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 0);
	assert.deepEqual(settles, [{ outcome: "gaveup", taskIds: [] }]);
});

test("rearmPlansFromEntries pairs the settled twin of an expired armed record (issue #53)", () => {
	// Once the expired twin is persisted, the record can never re-arm again.
	const first = rearmPlansFromEntries(
		[{ customType: "agy-background-watch", data: { kind: "armed", conversationId: "c1", turnStartMs: 10, armedAt: 1_000 } }],
		{ now: 5_000_000, capMs: 600_000 },
	);
	assert.deepEqual(first.plans, []);
	assert.equal(first.expired.length, 1);
	const second = rearmPlansFromEntries(
		[
			{ customType: "agy-background-watch", data: { kind: "armed", conversationId: "c1", turnStartMs: 10, armedAt: 1_000 } },
			{ customType: "agy-background-watch", data: { kind: "settled", conversationId: "c1", armedAt: 1_000, settledAt: 5_000_000, taskIds: [] } },
		],
		{ now: 6_000_000, capMs: 600_000 },
	);
	assert.deepEqual(second.plans, []);
	assert.deepEqual(second.expired, []);
});

test("poll-1 unknown liveness: a finished log never wakes, it silent-settles (issue #53)", async () => {
	// lsof outage (or Windows): the #46 baseline used to demand livenessKnown,
	// so a log that finished inside the turn fired a noise wake 30s later.
	const clock = makeClock();
	const wakes: string[] = [];
	const settles: Array<{ outcome: string; taskIds: number[] }> = [];
	const scanner: Scanner = async () => [task({ active: false, livenessKnown: false, bytes: 100, modifiedMs: 0 })];
	const watch = armBackgroundWatch({
		...makeOpts(clock, scanner, (c) => wakes.push(c)),
		onSettle: (r) => settles.push(r),
	});
	for (let i = 0; i < 40 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 0);
	assert.deepEqual(settles, [{ outcome: "settled", taskIds: [] }]);
});

test("poll-1 unknown liveness: a log that grows later still re-enters the watch and wakes (issue #53)", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	let polls = 0;
	const scanner: Scanner = async () => {
		polls += 1;
		return [task({ active: false, livenessKnown: false, bytes: polls <= 1 ? 100 : 200, modifiedMs: 0 })];
	};
	const watch = armBackgroundWatch(makeOpts(clock, scanner, (c) => wakes.push(c)));
	for (let i = 0; i < 40 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 1);
	assert.match(wakes[0]!, /task-2/);
});

test("a task that turns known-active after an unknown baseline wakes when it goes idle (peer review R1)", async () => {
	// Poll 1 baselines on (bytes, mtime) during an outage; poll 2 recovers the
	// reading and shows a quiet-but-RUNNING task (e.g. sleep 600). The baseline
	// must not suppress it: once tracked, it stays tracked and its eventual
	// idle settles the watch with a wake, like any live background task.
	const clock = makeClock();
	const wakes: string[] = [];
	const settles: Array<{ outcome: string; taskIds: number[] }> = [];
	let polls = 0;
	const scanner: Scanner = async () => {
		polls += 1;
		// Polls 2-4: known active, unchanged bytes. Poll 5+: the holder closed
		// the log without a final write (idle, same key).
		const active = polls >= 2 && polls <= 4;
		const known = polls >= 2;
		return [task({ active, livenessKnown: known, bytes: 100, modifiedMs: 0 })];
	};
	const watch = armBackgroundWatch({
		...makeOpts(clock, scanner, (c) => wakes.push(c)),
		onSettle: (r) => settles.push(r),
	});
	for (let i = 0; i < 40 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 1, `expected one wake, got ${JSON.stringify(wakes)}`);
	assert.deepEqual(settles, [{ outcome: "settled", taskIds: [2] }]);
});

test("a one-poll lsof outage on a baselined finished log does not resurrect a wake", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	const settles: Array<{ outcome: string; taskIds: number[] }> = [];
	let polls = 0;
	const scanner: Scanner = async () => {
		polls += 1;
		return [task({ active: false, livenessKnown: polls !== 2, bytes: 100, modifiedMs: 0 })];
	};
	const watch = armBackgroundWatch({
		...makeOpts(clock, scanner, (c) => wakes.push(c)),
		capMs: 45_000,
		onSettle: (r) => settles.push(r),
	});
	for (let i = 0; i < 40 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 0);
	// #53: the baseline set from a REAL poll-1 reading survives a later
	// outage, so the finished log never re-enters tracking; the watch
	// silent-settles at the quiet window instead of dragging to the cap.
	assert.deepEqual(settles, [{ outcome: "settled", taskIds: [] }]);
});

test("rearmPlansFromEntries plans only armed-without-settled records", () => {
	const plans = rearmPlansFromEntries(
		[
			{ customType: "agy-background-watch", data: { kind: "armed", conversationId: "c1", turnStartMs: 10, armedAt: 100 } },
			{ customType: "agy-background-watch", data: { kind: "settled", conversationId: "c1", armedAt: 100, settledAt: 200, taskIds: [2] } },
			{ customType: "agy-background-watch", data: { kind: "armed", conversationId: "c2", turnStartMs: 20, armedAt: 300 } },
			{ customType: "unrelated", data: { kind: "armed", conversationId: "c3", turnStartMs: 30, armedAt: 400 } },
		],
		{ now: 400, capMs: 600_000 },
	).plans;
	assert.deepEqual(plans, [{ conversationId: "c2", turnStartMs: 20, armedAt: 300 }]);
});

test("rearmPlansFromEntries expires armed records older than the watch cap (issue #53)", () => {
	// A live watch cannot outlive WATCH_CAP_MS, so an armed record past the
	// cap is a dead host's leftover; re-arming it days later fires zombie
	// wakes during unrelated turns. Negative age (clock skew) never expires.
	const out = rearmPlansFromEntries(
		[
			{ customType: "agy-background-watch", data: { kind: "armed", conversationId: "live", turnStartMs: 10, armedAt: 1_500_000 } },
			{ customType: "agy-background-watch", data: { kind: "armed", conversationId: "zombie", turnStartMs: 20, armedAt: 1_000_000 } },
			{ customType: "agy-background-watch", data: { kind: "armed", conversationId: "future", turnStartMs: 30, armedAt: 2_100_000 } },
		],
		{ now: 2_000_000, capMs: 600_000 },
	);
	assert.deepEqual(out.plans, [
		{ conversationId: "live", turnStartMs: 10, armedAt: 1_500_000 },
		{ conversationId: "future", turnStartMs: 30, armedAt: 2_100_000 },
	]);
	assert.deepEqual(out.expired, [{ conversationId: "zombie", turnStartMs: 20, armedAt: 1_000_000 }]);
});
