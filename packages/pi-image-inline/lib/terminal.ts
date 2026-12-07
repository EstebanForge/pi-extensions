// herdr surfaces report TERM_PROGRAM variants ("herdr", "herdr-mobile") and
// pi-tui only detects the exact string "herdr", so other variants end with
// images: null and every inline render degrades to a text fallback.

const HERDR_TERM_PROGRAM = /^herdr([-/].*)?$/;

/**
 * Opt herdr panes into kitty inline images when nothing else configured a
 * protocol. Runs at factory load: pi-tui caches capabilities on first
 * use, and pi replaces setCapabilityOverrides state at startup and on
 * session replacement — detection re-reads this env var both times, so
 * the setting survives where an override call would not.
 */
export function ensureHerdrImageProtocol(): void {
	if (process.env.PI_IMAGE_PROTOCOL !== undefined) return;
	const termProgram = process.env.TERM_PROGRAM?.toLowerCase() ?? "";
	if (!HERDR_TERM_PROGRAM.test(termProgram)) return;
	process.env.PI_IMAGE_PROTOCOL = "kitty";
}
