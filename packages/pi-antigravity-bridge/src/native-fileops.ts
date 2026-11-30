// Compaction file lists for native ACP tool activity (#32): those calls are
// display-only entries the summarizer never sees, so their paths are folded
// into session_before_compact's preparation.fileOps instead.

import type { CustomEntry, FileOperations, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { NativeDisplayEvent } from "./provider.js";

/** agy ACP tools whose call lands content on disk; their paths belong in the
 *  modified list, not read-only. Shared with the provider's diff gate. */
export const ACP_MUTATING_TOOLS = new Set([
	"edit_file",
	"write_to_file",
	"create_file",
	"write_file",
	"replace_file_content",
	"multi_replace_file_content",
]);

export function createFileOps(): FileOperations {
	return { read: new Set(), written: new Set(), edited: new Set() };
}

/** Fold agy-native-event entries into fileOps. Only completed non-MCP calls
 *  count; agy's own brain artifacts are internal, not user files. Mutating
 *  tools land in `edited` so computeFileLists keeps their paths out of
 *  read-only; Sets dedupe, so folding across compaction boundaries is safe
 *  (pi's carry-forward re-adds prior lists anyway). */
export function collectNativeFileOps(entries: readonly SessionEntry[], into?: FileOperations): FileOperations {
	const fileOps = into ?? createFileOps();
	for (const entry of entries) {
		if (entry.type !== "custom" || (entry as CustomEntry).customType !== "agy-native-event") continue;
		const event = (entry as CustomEntry<NativeDisplayEvent>).data;
		if (!event?.path || event.status !== "completed") continue;
		if (event.mcpServer) continue;
		if (event.path.includes("/.system_generated/") || event.path.includes("/brain/")) continue;
		if (ACP_MUTATING_TOOLS.has(event.name)) fileOps.edited.add(event.path);
		else fileOps.read.add(event.path);
	}
	return fileOps;
}
