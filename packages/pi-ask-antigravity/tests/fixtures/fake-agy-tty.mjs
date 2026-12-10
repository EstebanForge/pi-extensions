#!/usr/bin/env node
// Fake `agy` for tty-detach tests: reports its own pid and process-group id
// as a model slug so discoverModels() can assert the child is its own group leader.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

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

const pgid = readPgid();
process.stdout.write(`pgid-${pgid}-pid-${process.pid}  Fake Model\n`);
