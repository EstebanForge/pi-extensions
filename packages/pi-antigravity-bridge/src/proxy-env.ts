// Loopback MCP bypass for child proxy settings: agy reaches our bridge over
// 127.0.0.1 HTTP. An inherited HTTP(S)_PROXY/ALL_PROXY can route that request
// off loopback and stall the tool bridge, so every agy spawn gets the loopback
// hosts merged into both NO_PROXY spellings.

const LOOPBACK_NO_PROXY = ["localhost", "127.0.0.1", "::1"] as const;

function collectNoProxyEntries(baseEnv: NodeJS.ProcessEnv): string[] {
	const entries: string[] = [];
	const seen = new Set<string>();
	for (const [key, value] of Object.entries(baseEnv)) {
		if (key.toLowerCase() !== "no_proxy" || typeof value !== "string") continue;
		for (const raw of value.split(",")) {
			const entry = raw.trim();
			if (entry.length === 0) continue;
			const folded = entry.toLowerCase();
			if (seen.has(folded)) continue;
			entries.push(entry);
			seen.add(folded);
		}
	}
	for (const host of LOOPBACK_NO_PROXY) {
		const folded = host.toLowerCase();
		if (seen.has(folded)) continue;
		entries.push(host);
		seen.add(folded);
	}
	return entries;
}

/** Return a copy of the environment with loopback hosts in NO_PROXY/no_proxy. */
export function withLoopbackNoProxy(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const merged = collectNoProxyEntries(baseEnv).join(",");
	const output: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (key.toLowerCase() === "no_proxy") continue;
		output[key] = value;
	}
	output.NO_PROXY = merged;
	output.no_proxy = merged;
	return output;
}
