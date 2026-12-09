#!/usr/bin/env node
// Fake `agy` for tty-detach tests: reports its own pid and process-group id
// so the host can assert the child is its own group leader (detached spawn).
// With `--agent` in argv it speaks minimal web-agent NDJSON instead, embedding
// the report in the result response; TTY_PROBE_OUT (when set) additionally
// receives the report as a sidecar file for callers that cannot surface
// stdout (probeGeminiDirFlag).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const report = () => {
	try {
		// /proc/self/stat (Linux only): "...(comm) state ppid pgrp ..." —
		// fields after the last ')' shift by two, pgrp is the third.
		const stat = readFileSync("/proc/self/stat", "utf8");
		const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return { pid: process.pid, pgid: Number(after[2]) };
	} catch {
		const pgid = Number(
			execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim(),
		);
		return { pid: process.pid, pgid };
	}
};

const line = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

const r = report();
const out = process.env.TTY_PROBE_OUT;
if (out) writeFileSync(out, JSON.stringify(r));

if (process.argv.slice(2).includes("--agent")) {
	line({ event: "init", init: { cwd: process.cwd() } });
	line({
		event: "step_update",
		step_update: { step_index: 0, state: "DONE", step_type: "tool", tool_name: "search_web" },
	});
	line({ event: "result", result: { status: "SUCCESS", response: `TTYPROBE ${JSON.stringify(r)}` } });
} else {
	line(r);
}
