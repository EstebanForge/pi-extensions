// direct-tools.txt: the visibility door. Users name pi extension tools to
// promote into the direct catalog (first-class tools/list entries with real
// schemas) instead of the proxied info/call pair; the steering door is the
// sibling prompt-append.md. One name per line, # comments, no globs.
// The bridge never invents names: pi's live active set is the authority, and
// a listed-but-inactive name silently does not materialize.

import fs from "node:fs";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { extensionsDataDir, type Engine } from "./config.js";

export const DIRECT_TOOLS_FILE = "direct-tools.txt";

/** Parsed file content: trimmed, blanks and #-comments dropped, deduped. */
export function readDirectTools(agentDir: string = getAgentDir()): ReadonlySet<string> {
	const out = new Set<string>();
	let text: string;
	try {
		text = fs.readFileSync(path.join(extensionsDataDir(agentDir), DIRECT_TOOLS_FILE), "utf8").replace(/^\uFEFF/, "");
	} catch {
		// Missing file means the door is closed; an unreadable one too.
		return out;
	}
	for (const line of text.split(/\r?\n/)) {
		const name = line.trim();
		if (name === "" || name.startsWith("#")) continue;
		out.add(name);
	}
	return out;
}

/** Extras for the direct catalog, honoring the engine and lean gates:
 * stream-json keeps its catalog native-commands-first (same reason its
 * defaults stay out), and lean never advertises names or schemas (the lean
 * body is the protocol, mirroring the prompt-append skip). */
export function resolveDirectToolExtras(engine: Engine, leanAgent: boolean, agentDir: string = getAgentDir()): ReadonlySet<string> {
	if (engine !== "acp" || leanAgent) return new Set<string>();
	return readDirectTools(agentDir);
}
