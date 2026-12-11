// User-owned prompt appendix (issue #59): when the file exists, its text
// rides the provider's system prompt block after the bridge notes. The
// bridge never enumerates tools it cannot see (pi's active set varies per
// session), so this file is where users teach agy about their own installed
// extensions instead of the bridge doing it per extension.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { extensionsDataDir } from "./config.js";

export const PROMPT_APPEND_FILE = "prompt-append.md";
// A multi-megabyte appendix would blow the outbound frame budget (issue
// #56): past the cap the text truncates and the provider logs a warn-once.
export const PROMPT_APPEND_CAP = 16 * 1024;

export interface PromptAppendix {
	text: string;
	truncated: boolean;
}

export function readPromptAppendix(agentDir: string = getAgentDir()): PromptAppendix {
	const file = join(extensionsDataDir(agentDir), PROMPT_APPEND_FILE);
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return { text: "", truncated: false };
	}
	const trimmed = raw.trim();
	if (trimmed.length <= PROMPT_APPEND_CAP) return { text: trimmed, truncated: false };
	return { text: trimmed.slice(0, PROMPT_APPEND_CAP), truncated: true };
}
