// Issue #32: the collector's semantics, plus the real-compact() contract
// the fileOps injection depends on (file lists rendered by pi, not the LLM).
// compact() is driven positionally (streamFn is param 8); a pi signature
// change breaks that call for mechanical reasons, not behavioral ones.

import { describe, expect, test } from "vitest";
import { fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { CustomEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { compact } from "@earendil-works/pi-coding-agent";
import type { NativeDisplayEvent } from "../src/provider.js";
import { collectNativeFileOps, createFileOps } from "../src/native-fileops.js";

const customEntry = (data: Partial<NativeDisplayEvent>): SessionEntry =>
	({
		type: "custom",
		customType: "agy-native-event",
		data,
	}) as CustomEntry<NativeDisplayEvent>;

const otherEntry = (type: string): SessionEntry => ({ type }) as unknown as SessionEntry;

describe("collectNativeFileOps", () => {
	test("routes completed read/edit/write paths to the right sets", () => {
		const fileOps = collectNativeFileOps([
			customEntry({ name: "read_file", status: "completed", path: "/w/src/a.ts" }),
			customEntry({ name: "view_file", status: "completed", path: "/w/src/b.ts" }),
			customEntry({ name: "edit_file", status: "completed", path: "/w/src/c.ts" }),
			customEntry({ name: "write_to_file", status: "completed", path: "/w/src/d.ts" }),
			customEntry({ name: "create_file", status: "completed", path: "/w/src/e.ts" }),
			customEntry({ name: "write_file", status: "completed", path: "/w/src/f.ts" }),
		]);
		expect([...fileOps.read].sort()).toEqual(["/w/src/a.ts", "/w/src/b.ts"]);
		expect([...fileOps.edited].sort()).toEqual([
			"/w/src/c.ts",
			"/w/src/d.ts",
			"/w/src/e.ts",
			"/w/src/f.ts",
		]);
		expect([...fileOps.written]).toEqual([]);
	});

	test("skips failed calls, events without paths, started events, and foreign entries", () => {
		const fileOps = collectNativeFileOps([
			customEntry({ name: "read_file", status: "failed", path: "/w/failed.ts" }),
			customEntry({ name: "search_web", status: "completed", query: "pi compaction" }),
			customEntry({ name: "read_file", status: "started", path: "/w/started.ts" }),
			otherEntry("message"),
			otherEntry("compaction"),
			{
				type: "custom",
				customType: "agy-poll-run",
				data: { name: "read_file", status: "completed", path: "/w/poll.ts" },
			} as unknown as SessionEntry,
		]);
		expect(fileOps.read.size).toBe(0);
		expect(fileOps.edited.size).toBe(0);
	});

	test("dedupes repeated reads of the same path", () => {
		const fileOps = collectNativeFileOps([
			customEntry({ name: "read_file", status: "completed", path: "/w/src/a.ts" }),
			customEntry({ name: "read_file", status: "completed", path: "/w/src/a.ts" }),
		]);
		expect([...fileOps.read]).toEqual(["/w/src/a.ts"]);
	});

	test("merges into a caller-supplied target (preparation.fileOps)", () => {
		const target = createFileOps();
		target.read.add("/w/pre-existing.ts");
		collectNativeFileOps([customEntry({ name: "read_file", status: "completed", path: "/w/src/a.ts" })], target);
		expect([...target.read].sort()).toEqual(["/w/pre-existing.ts", "/w/src/a.ts"]);
	});

	test("mutating replace tools land in edited, not read", () => {
		const fileOps = collectNativeFileOps([
			customEntry({ name: "replace_file_content", status: "completed", path: "/w/src/r.ts" }),
			customEntry({ name: "multi_replace_file_content", status: "completed", path: "/w/src/m.ts" }),
		]);
		expect([...fileOps.edited].sort()).toEqual(["/w/src/m.ts", "/w/src/r.ts"]);
		expect(fileOps.read.size).toBe(0);
	});

	test("skips third-party MCP events and agy brain artifacts", () => {
		const fileOps = collectNativeFileOps([
			customEntry({ name: "read_file", status: "completed", path: "/w/ext.ts", mcpServer: "other-mcp" }),
			customEntry({ name: "view_file", status: "completed", path: "/home/x/.gemini/antigravity-acp/brain/0b/.system_generated/steps/4/content.md" }),
		]);
		expect(fileOps.read.size).toBe(0);
		expect(fileOps.edited.size).toBe(0);
	});
});

describe("compact() renders injected native fileOps", () => {
	const model = {
		id: "m",
		name: "m",
		api: "faux-api",
		provider: "faux",
		baseUrl: "faux://",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100000,
		maxTokens: 1000,
	} as unknown as Model<"faux-api">;

	test("summary lists native reads and excludes edited paths from read-only", async () => {
		const entries: SessionEntry[] = [
			otherEntry("message"),
			customEntry({ name: "read_file", status: "completed", path: "/w/src/read-only.ts" }),
			customEntry({ name: "edit_file", status: "completed", path: "/w/src/edited.ts" }),
		];
		const fileOps = collectNativeFileOps(entries);
		const preparation = {
			firstKeptEntryId: "e1",
			messagesToSummarize: [],
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			fileOps,
			settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
		} as unknown as Parameters<typeof compact>[0];

		const result = await compact(preparation, model, undefined, undefined, undefined, undefined, undefined, (async () => ({
			result: async () => fauxAssistantMessage("summary body"),
		})) as unknown as Parameters<typeof compact>[7]);

		const readSection = result.summary.split("<read-files>")[1]?.split("</read-files>")[0] ?? "";
		const modifiedSection = result.summary.split("<modified-files>")[1]?.split("</modified-files>")[0] ?? "";
		expect(readSection).toContain("/w/src/read-only.ts");
		expect(readSection).not.toContain("/w/src/edited.ts");
		expect(modifiedSection).toContain("/w/src/edited.ts");
	});
});
