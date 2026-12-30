// Sealed home staging for an isolated nested completion (issue #92).
//
// A nested completion (a pi tool calling the provider in-process while the
// parent turn is parked on that very tool) must not share the parent's
// conversation, tools, approvals or history. Its agy process gets a sealed
// home: an empty MCP config, a no-tools agent file, and a deny-all PreToolUse
// hook as defense in depth (agy's pre-1.6.4 tools-key behavior resurrected the
// default tool set; the hook never soft-passes because it answers instantly).
// Everything here is plain fs: no driver imports, so connection.ts and
// isolated-completion.ts can both use it without a cycle.

import fs from "node:fs";
import path from "node:path";

export const ISOLATED_AGENT_NAME = "pi-bridge-isolated";

/** Agent file body: a text-only reviewer has no tools and must answer
 *  directly. */
export const ISOLATED_AGENT_BODY =
	"You are answering a single isolated completion requested by a tool running inside pi. " +
	"You have no tools and no access to files, shell or the network: answer from the prompt alone. " +
	"Never claim to have run a command or read a file; if the prompt needs something you cannot see, say so.";

/** Agent md for the isolated completion: no default components, no tools, no
 *  inherited customizations, no MCP servers. */
export function isolatedAgentMd(name: string = ISOLATED_AGENT_NAME, body: string = ISOLATED_AGENT_BODY): string {
	return [
		"---",
		`name: ${name}`,
		'description: "pi-bridge isolated completion (no tools)"',
		"mainAgent: true",
		"model: inherit",
		"subagent: false",
		"agents: []",
		"excludeDefaultComponents: true",
		"tools: []",
		"inheritCustomizations: false",
		"inheritMcp: false",
		"skills: []",
		"rules: []",
		"mcpServers: []",
		"---",
		"",
		body,
		"",
	].join("\n");
}

/** Static deny-all PreToolUse hook: prints ONE deny decision and exits at
 *  once (the timeout is only a guard when stdin never closes). agy fails open
 *  on hook parse errors, so exactly one JSON document on stdout matters. */
export function isolatedDenyHookSource(): string {
	return `#!/usr/bin/env node
// pi-bridge isolated completion deny-all hook (generated; do not edit).
let done = false;
let timer;
const finish = () => {
	if (done) return;
	done = true;
	if (timer) clearTimeout(timer);
	console.log(JSON.stringify({ decision: "deny", reason: "isolated completion: tools are disabled for this run" }));
	process.exit(0);
};
timer = setTimeout(finish, 500);
process.stdin.resume();
process.stdin.on("end", finish);
`;
}

/** Stage the no-tools agent and the deny-all hook INSIDE a sealed staged home.
 *  Never touches the user's global agents dir or hook files. */
export function stageSealedHome(stagedHome: string): void {
	const configDir = path.join(stagedHome, "config");
	const agentDir = path.join(configDir, "agents", ISOLATED_AGENT_NAME);
	fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
	fs.writeFileSync(path.join(agentDir, "agent.md"), isolatedAgentMd(), { mode: 0o600 });

	const hookScript = path.join(configDir, "isolated-deny-hook.mjs");
	fs.writeFileSync(hookScript, isolatedDenyHookSource(), { mode: 0o600 });
	const hooks = {
		"pi-bridge-isolated-deny": {
			enabled: true,
			PreToolUse: [
				{
					matcher: ".*",
					hooks: [
						{
							type: "command",
							command: `node ${JSON.stringify(hookScript)}`,
							timeout: 10,
						},
					],
				},
			],
		},
	};
	fs.writeFileSync(path.join(configDir, "hooks.json"), JSON.stringify(hooks, null, 2) + "\n", { mode: 0o600 });
}
