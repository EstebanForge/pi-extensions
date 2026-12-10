#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

function readPgid() {
	try {
		const stat = readFileSync("/proc/self/stat", "utf8");
		const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return Number(after[2]);
	} catch {
		return Number(
			execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim(),
		);
	}
}

const out = process.env.TTY_PROBE_OUT;
if (out) writeFileSync(out, JSON.stringify({ pid: process.pid, pgid: readPgid() }));
process.stdout.write("claude 0.0.0-test\n");
