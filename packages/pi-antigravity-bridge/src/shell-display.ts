/** Parsed ACP `run_command` output: the exit banner and the command body. */
export interface ParsedShellOutput {
	exitCode?: number;
	body: string;
}

export interface TailShellOutput {
	text: string;
	omittedLines: number;
	truncated: boolean;
}

export const SHELL_PREVIEW_LINES = 5;
export const SHELL_OUTPUT_MAX_CHARS = 8000;

const EXIT_BANNER = /^Command exited with code (-?\d+)\.(?:\r?\n|$)/;
const OUTPUT_HEADER = /^\s*Command output:\r?\n?/;

export function parseShellOutput(output: string | undefined): ParsedShellOutput {
	const out = output ?? "";
	const match = EXIT_BANNER.exec(out);
	const exitCode = match ? Number(match[1]) : undefined;
	const rest = match ? out.slice(match[0].length) : out;
	return { exitCode, body: rest.replace(OUTPUT_HEADER, "").replace(/\s+$/, "") };
}

export function tailShellOutput(body: string, maxChars = SHELL_OUTPUT_MAX_CHARS): TailShellOutput {
	if (body.length <= maxChars) return { text: body, omittedLines: 0, truncated: false };
	const lines = body.split(/\r?\n/);
	const kept: string[] = [];
	let size = 0;
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]!;
		const added = line.length + (kept.length > 0 ? 1 : 0);
		if (size + added > maxChars) {
			if (kept.length === 0) return { text: line.slice(-maxChars), omittedLines: lines.length - 1, truncated: true };
			break;
		}
		kept.unshift(line);
		size += added;
	}
	return { text: kept.join("\n"), omittedLines: lines.length - kept.length, truncated: true };
}

export function formatToolDuration(ms: number): string {
	const rounded = Math.round(ms / 100) / 10;
	if (rounded < 60) return `${rounded.toFixed(1)}s`;
	const totalSeconds = Math.round(ms / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	const remainder = totalSeconds % 60;
	return minutes < 60 ? `${minutes}m ${remainder}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainder}s`;
}
