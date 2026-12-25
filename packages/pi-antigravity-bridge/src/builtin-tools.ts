// pi's core file and shell builtins (issue #83: powershell is Windows-only and
// opt-in via defaultTools/--tools). One list shared by the bridge catalog
// (direct ACP catalog), the lean agent body, and the ACP prompt note so the
// three cannot drift. Order matches the note's listing.
export const PI_DEFAULT_TOOL_NAMES = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"] as const;
