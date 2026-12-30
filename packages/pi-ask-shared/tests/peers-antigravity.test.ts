import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	AGY_MODEL_PARAM_DESCRIPTION,
	buildAgyArgs,
	buildFinalPrompt,
	CONV_ID_RE,
	filterHiddenModels,
	levelToTier,
	mergeCatalog,
	newConversationId,
	parseModelLine,
	procTreeOpenDbResolver,
	resolveAgyModel,
	snapshotConversations,
	type ModelEntry,
} from "../src/peers/antigravity.ts";

// Characterization suite for the Antigravity (agy) peer adapter, ported from
// pi-ask-antigravity before its extension refactored onto this module. Pins:
// the `agy models` line grammar, slug/base/short-alias resolution, the
// plan-mode prompt guards, the argv contract (--print-timeout, plan-run flag
// filter), and the SQLite conversation-id discovery technique.

const entry = (full: string, tier: ModelEntry["tier"] = null): ModelEntry => ({ full, tier });

describe("parseModelLine", () => {
	it("parses the two-column `agy models` shape, keeping only the slug", () => {
		expect(parseModelLine("gemini-4-neon-medium  Gemini Neon (Medium)")).toEqual({
			full: "gemini-4-neon-medium",
			tier: "medium",
		});
		// Bare-slug line (no label column) splits to itself.
		expect(parseModelLine("claude-opus-5-5-high")).toEqual({
			full: "claude-opus-5-5-high",
			tier: "high",
		});
		expect(parseModelLine("   ")).toBeNull();
	});
});

describe("catalog helpers", () => {
	it("drops hidden families (gpt-oss-*) outright", () => {
		expect(filterHiddenModels([entry("gpt-oss-120b"), entry("gemini-3.6-flash-low")])).toEqual([
			entry("gemini-3.6-flash-low"),
		]);
	});

	it("merges the static overlay; live entries win per exact slug, others fill in", () => {
		const merged = mergeCatalog([entry("CLAUDE-SONNET-5-5-LOW")]);
		// The live entry suppresses ONLY its exact overlay twin (case-insensitive);
		// the other tier variants and opus still come from the overlay.
		const low = merged.filter((e) => e.full.toLowerCase() === "claude-sonnet-5-5-low");
		expect(low.length).toBe(1);
		expect(low[0]!.full).toBe("CLAUDE-SONNET-5-5-LOW"); // live casing kept
		expect(merged.some((e) => e.full === "claude-sonnet-5-5-medium")).toBe(true);
		expect(merged.some((e) => e.full === "claude-opus-5-5-low")).toBe(true);
	});
});

describe("levelToTier", () => {
	it("clamps the pi vocabulary onto agy's three tiers", () => {
		expect(levelToTier("minimal")).toBe("low");
		expect(levelToTier("low")).toBe("low");
		expect(levelToTier("medium")).toBe("medium");
		expect(levelToTier("xhigh")).toBe("high");
		expect(levelToTier("max")).toBe("high");
		expect(levelToTier("nonsense")).toBe("low");
	});
});

describe("resolveModel", () => {
	const catalog = [
		entry("gemini-4-neon-low", "low"),
		entry("gemini-4-neon-medium", "medium"),
		entry("gemini-4-neon-high", "high"),
		entry("gemini-4-neon-xhigh", "xhigh"),
		entry("gemini-helium-low", "low"),
		entry("gemini-helium-medium", "medium"),
		entry("gemini-helium-high", "high"),
		entry("gemini-helium-xhigh", "xhigh"),
		// Model lines get renamed without notice (flash/pro -> helium/neon/
		// carbon); a retired family word inside a live slug must not be
		// mistaken for an alias.
		entry("gemini-pro-orchestrator"),
	];

	it("exact full-string match wins and splits the tier for gemini bases", () => {
		expect(resolveAgyModel("gemini-4-neon-high", catalog, "medium")).toEqual({
			model: "gemini-4-neon",
			effort: "high",
		});
		// A fixed-thinking slug (no tier suffix) passes through whole.
		expect(resolveAgyModel("gemini-pro-orchestrator", catalog, "medium")).toEqual({
			model: "gemini-pro-orchestrator",
		});
	});

	it("a bare base slug resolves to the variant nearest the tier", () => {
		expect(resolveAgyModel("gemini-4-neon", catalog, "medium")).toEqual({
			model: "gemini-4-neon",
			effort: "medium",
		});
		expect(resolveAgyModel("gemini-4-neon", catalog, "medium", "xhigh")).toEqual({
			model: "gemini-4-neon",
			effort: "xhigh",
		});
		expect(resolveAgyModel("gemini-helium", catalog, "medium")).toEqual({
			model: "gemini-helium",
			effort: "medium",
		});
		// A base that lacks the requested tier clamps to the nearest listed
		// tier (ties break toward the higher rank).
		const noXhigh = catalog.filter((e) => e.tier !== "xhigh");
		expect(resolveAgyModel("gemini-4-neon", noXhigh, "medium", "xhigh")?.effort).toBe("high");
	});

	it("retired family aliases return null so agy lists the live catalog", () => {
		// "flash"/"pro"/"gemini" aliased model lines Google retired; they must
		// not silently match an unrelated live slug ("pro" inside
		// gemini-pro-orchestrator) or guess a model.
		expect(resolveAgyModel("flash", catalog, "medium")).toBeNull();
		expect(resolveAgyModel("pro", catalog, "medium")).toBeNull();
		expect(resolveAgyModel("gemini", catalog, "medium")).toBeNull();
		expect(resolveAgyModel("3.5 flash high", catalog, "medium")).toBeNull();
		// A partial name spanning several bases falls through instead of
		// picking by catalog order.
		expect(resolveAgyModel("gemini-4", catalog, "medium")).toBeNull();
		// An unknown bare base keeps the raw passthrough (null -> agy decides).
		expect(resolveAgyModel("claude-9-phantom", catalog, "medium")).toBeNull();
	});

	it("short aliases resolve via the static overlay tiered base", () => {
		const r = resolveAgyModel("sonnet", mergeCatalog([]), "medium");
		expect(r?.model).toBe("claude-sonnet-5-5");
		expect(r?.effort).toBe("medium");
		const opus = resolveAgyModel("opus", mergeCatalog([]), "medium");
		expect(opus?.model).toBe("claude-opus-5-5");
		expect(opus?.effort).toBe("medium");
	});

	it("a base whose variants are not all tier variants is not resolved by guess", () => {
		// A single-word non-tier suffix ("-neon", "-preview") is not a tier:
		// the bare base must pass through instead of picking the first variant.
		const orchestratorOnly = [entry("gemini-pro-orchestrator-neon")];
		expect(resolveAgyModel("gemini-pro-orchestrator", orchestratorOnly, "medium")).toBeNull();
		const mixed = [entry("foo-preview"), entry("foo-high", "high")];
		expect(resolveAgyModel("foo", mixed, "medium")).toBeNull();
	});

	it("uppercase live slugs split their tier like lowercase ones", () => {
		// mergeCatalog keeps the live casing, so the tier suffix must match
		// case-insensitively or the slug would carry both suffix and --effort.
		const upper = [entry("GEMINI-4-NEON-HIGH", "high")];
		expect(resolveAgyModel("GEMINI-4-NEON-HIGH", upper, "medium")).toEqual({
			model: "GEMINI-4-NEON",
			effort: "high",
		});
	});

	it("bare tiered bases the provider advertises resolve to the nearest variant", () => {
		const r = resolveAgyModel("claude-sonnet-5-5", mergeCatalog([]), "high");
		expect(r?.model).toBe("claude-sonnet-5-5");
		expect(r?.effort).toBe("high");
	});

	it("unknown input returns null (caller passes raw input to agy)", () => {
		expect(resolveAgyModel("mystery-model", catalog, "medium")).toBeNull();
		expect(resolveAgyModel("", catalog, "medium")).toBeNull();
		expect(resolveAgyModel("   ", catalog, "medium")).toBeNull();
		expect(resolveAgyModel("default", catalog, "medium")).toBeNull();
	});

	it("the tool-parameter description points at agy models, not retired aliases", () => {
		expect(AGY_MODEL_PARAM_DESCRIPTION).toContain("agy models");
		expect(AGY_MODEL_PARAM_DESCRIPTION).toContain("gemini-helium");
		expect(AGY_MODEL_PARAM_DESCRIPTION).not.toMatch(/'flash'|'pro'/);
	});
});

describe("buildFinalPrompt", () => {
	it("accept-edits runs keep their tools and never get a guard", () => {
		expect(buildFinalPrompt("do X", "accept-edits", false)).toBe("do X");
		expect(buildFinalPrompt("do X", "accept-edits", true)).toBe(
			"(Use compact digests, not full file contents.)\ndo X",
		);
	});

	it("plan runs get the headless guard last (max recency position)", () => {
		const out = buildFinalPrompt("review this", "plan", false);
		expect(out.startsWith("review this")).toBe(true);
		expect(out).toContain("--- Headless session constraints ---");
		expect(out).toContain("Do not run shell commands.");
	});

	it("plan runs with the reviewer-agent damper get the review guard instead", () => {
		const out = buildFinalPrompt("review this", "plan", false, true);
		expect(out).toContain("--- Review constraints ---");
		expect(out).toContain("Read-only review.");
		expect(out).not.toContain("Headless session constraints");
	});
});

describe("buildAgyArgs", () => {
	const base = {
		cwd: "/workspace",
		resolved: { model: "gemini-3.6-flash", effort: "medium" as const },
		mode: "accept-edits" as const,
		skipPermissions: true,
		timeoutMinutes: 10,
		extraArgs: [] as string[],
		prompt: "do the thing",
	};

	it("base shape: add-dir, model/effort, mode, print-timeout, prompt last", () => {
		const args = buildAgyArgs({ ...base });
		expect(args.slice(0, 2)).toEqual(["--add-dir", "/workspace"]);
		expect(args[args.indexOf("--model") + 1]).toBe("gemini-3.6-flash");
		expect(args[args.indexOf("--effort") + 1]).toBe("medium");
		expect(args[args.indexOf("--mode") + 1]).toBe("accept-edits");
		expect(args[args.indexOf("--print-timeout") + 1]).toBe("10m");
		expect(args[args.indexOf("-p") + 1]).toBe("do the thing");
		expect(args[args.length - 2]).toBe("-p");
	});

	it("skip-permissions flag lands only when enabled AND mode is not plan", () => {
		expect(buildAgyArgs({ ...base })).toContain("--dangerously-skip-permissions");
		expect(buildAgyArgs({ ...base, skipPermissions: false })).not.toContain(
			"--dangerously-skip-permissions",
		);
		// Plan NEVER gets the flag, even when enabled: upstream writes are not
		// gated under plan mode, so an auto-approved plan run is write-capable.
		expect(buildAgyArgs({ ...base, mode: "plan" })).not.toContain("--dangerously-skip-permissions");
	});

	it("filters env-injected skip flags out of plan runs (fail-closed)", () => {
		const args = buildAgyArgs({
			...base,
			mode: "plan",
			extraArgs: ["--sandbox", "--dangerously-skip-permissions"],
		});
		expect(args).toContain("--sandbox");
		expect(args).not.toContain("--dangerously-skip-permissions");
		// accept-edits passes env extras through unfiltered.
		const plain = buildAgyArgs({ ...base, extraArgs: ["--sandbox"] });
		expect(plain).toContain("--sandbox");
	});

	it("threads the reviewer agent, continuation id, and extra add-dirs", () => {
		const args = buildAgyArgs({
			...base,
			reviewerAgentName: "pi-bridge-ask-123",
			conversationId: "9e6fdc2f-f9f9-4096-95fc-7852528b50cc",
			addDirs: ["/ctx/dir"],
		});
		expect(args[args.indexOf("--agent") + 1]).toBe("pi-bridge-ask-123");
		expect(args[args.indexOf("--conversation") + 1]).toBe("9e6fdc2f-f9f9-4096-95fc-7852528b50cc");
		expect(args[args.indexOf("--add-dir", args.indexOf("/workspace") + 1) + 1]).toBe("/ctx/dir");
	});

	it("omits --model/--effort when the resolution passes raw input through", () => {
		const args = buildAgyArgs({ ...base, resolved: { model: "" } });
		expect(args).not.toContain("--model");
		expect(args).not.toContain("--effort");
	});

	it("adds --output-format stream-json only when requested (issue #85)", () => {
		expect(buildAgyArgs({ ...base })).not.toContain("--output-format");
		const args = buildAgyArgs({ ...base, outputFormat: "stream-json" });
		expect(args[args.indexOf("--output-format") + 1]).toBe("stream-json");
		expect(args[args.length - 2]).toBe("-p");
	});
});

describe("CONV_ID_RE", () => {
	it("accepts UUID stems, rejects leading-dash injection", () => {
		expect(CONV_ID_RE.test("9e6fdc2f-f9f9-4096-95fc-7852528b50cc")).toBe(true);
		expect(CONV_ID_RE.test("--dangerous")).toBe(false);
		expect(CONV_ID_RE.test("")).toBe(false);
	});
});

describe("conversation discovery", () => {
	it("snapshots .db stems and finds the single new one", () => {
		const dir = mkdtempSync(join(tmpdir(), "agy-conv-"));
		writeFileSync(join(dir, "old.db"), "");
		const before = snapshotConversations(dir);
		expect(before.has("old")).toBe(true);

		writeFileSync(join(dir, "new.db"), "");
		expect(newConversationId(dir, before)).toBe("new");
	});

	it("refuses to guess when several new ids appear and no resolver disambiguates", () => {
		const dir = mkdtempSync(join(tmpdir(), "agy-conv-"));
		const before = snapshotConversations(dir);
		writeFileSync(join(dir, "a.db"), "");
		writeFileSync(join(dir, "b.db"), "");
		expect(newConversationId(dir, before)).toBeNull();
		// With a resolver that positively identifies one AND the spawned pid
		// (the resolver only engages alongside a pid), the pick is exact.
		expect(newConversationId(dir, before, { pid: 1, resolveOpenDb: () => "b" })).toBe("b");
		// A resolver naming an id outside the candidate set fails safe.
		expect(newConversationId(dir, before, { pid: 1, resolveOpenDb: () => "old" })).toBeNull();
	});

	it("returns null when nothing new appeared", () => {
		const dir = mkdtempSync(join(tmpdir(), "agy-conv-"));
		writeFileSync(join(dir, "old.db"), "");
		const before = snapshotConversations(dir);
		expect(newConversationId(dir, before)).toBeNull();
	});

	it("signals onAmbiguous only when ids appeared but the bind stayed unresolved", () => {
		// pi-antigravity-bridge's tested hook: callers bound their retry budget
		// to the genuinely-ambiguous case, not to the ordinary not-yet case.
		const dir = mkdtempSync(join(tmpdir(), "agy-conv-"));
		const before = snapshotConversations(dir);
		let calls = 0;
		const count = () => calls++;

		// Nothing new yet: not ambiguous.
		newConversationId(dir, before, { onAmbiguous: count });
		expect(calls).toBe(0);

		// Exactly one new id binds cleanly: not ambiguous.
		writeFileSync(join(dir, "ours.db"), "");
		expect(newConversationId(dir, before, { onAmbiguous: count })).toBe("ours");
		expect(calls).toBe(0);

		// Several new ids, resolver empty: ambiguous and unresolved.
		writeFileSync(join(dir, "a.db"), "");
		writeFileSync(join(dir, "b.db"), "");
		expect(
			newConversationId(dir, before, { pid: 1, resolveOpenDb: () => null, onAmbiguous: count }),
		).toBeNull();
		expect(calls).toBe(1);

		// Resolver succeeds: resolved, not ambiguous.
		expect(
			newConversationId(dir, before, { pid: 1, resolveOpenDb: () => "b", onAmbiguous: count }),
		).toBe("b");
		expect(calls).toBe(1);
	});

	it("procTreeOpenDbResolver refuses to guess outside its contract", () => {
		// <=1 candidate: nothing to disambiguate.
		expect(procTreeOpenDbResolver(1, os.tmpdir(), new Set())).toBeNull();
		expect(procTreeOpenDbResolver(1, os.tmpdir(), new Set(["only"]))).toBeNull();
	});
});
