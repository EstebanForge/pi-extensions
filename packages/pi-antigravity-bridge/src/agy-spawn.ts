// Shared spawn hygiene for one-shot agy subprocesses (issue #51, @atztao):
// a child that keeps pi's controlling terminal lets agy's embedded
// termenv/lipgloss write OSC background and DA queries to it, and the
// terminal's reply races pi's own tty reader — leftover bytes leak into
// pi's stdin. detached (setsid on POSIX) drops the controlling terminal;
// group kills then reach agy's own subprocesses, not pi's group.

import type { ChildProcess } from "node:child_process";

/** Take the child out of pi's process group on POSIX so it has no
 *  controlling tty. win32 stays attached: no detached-group contract there
 *  (driver.ts group ops are POSIX-only) and conhost avoidance is windowsHide. */
export const agySpawnDetached = process.platform !== "win32";

/** Kill the child's whole process group on POSIX (agy subprocesses can
 *  outlive the leader); falls back to child.kill() without a pid or on
 *  win32. A dead group answers ESRCH and an undefined pid throws on the
 *  unary form — both swallow here, callers are mid-cleanup. */
export function killAgyTree(child: ChildProcess, signal: NodeJS.Signals = "SIGKILL"): void {
	try {
		if (child.pid && process.platform !== "win32") process.kill(-child.pid, signal);
		else child.kill(signal);
	} catch {
		/* already gone */
	}
}
