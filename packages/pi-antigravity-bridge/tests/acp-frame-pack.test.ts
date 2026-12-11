// Unit tests for the outbound ACP session/prompt frame packer
// (src/acp/frame-pack.ts): the shared block builder the connection sends, the
// exact byte measurement the budget uses, and the image-offload loop that
// keeps an image-heavy turn under the engine truncation band.
// Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { Message } from "@earendil-works/pi-ai";
import { historyCheckpoint, projectHistory, serializeHistory } from "../src/history-projection.js";
import { STAGE_STORE_DIR } from "../src/prompt-images.js";
import { AcpHistorySync } from "../src/acp/history-sync.js";
import {
	buildPromptBlocks,
	measurePromptFrame,
	OUTBOUND_FRAME_BUDGET_BYTES,
	packPromptFrame,
	toFrameImages,
	type FrameImage,
} from "../src/acp/frame-pack.js";

const roots: string[] = [];
const originalTmpdir = process.env.TMPDIR;

/** Staging lands in os.tmpdir(); pinning TMPDIR keeps the assertions on the
 *  files this test wrote instead of the shared temp dir. */
function withStageRoot<T>(fn: (root: string) => T): T {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-frame-pack-"));
	roots.push(root);
	process.env.TMPDIR = root;
	try {
		return fn(root);
	} finally {
		if (originalTmpdir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = originalTmpdir;
	}
}

afterEach(() => {
	while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

const storeDir = (root: string): string => path.join(root, STAGE_STORE_DIR);

function png(seed: number, bytes = 300 * 1024): { data: string; mimeType: string; sha256: string } {
	const data = Buffer.alloc(bytes, seed).toString("base64");
	return { data, mimeType: "image/png", sha256: createHash("sha256").update(data, "base64").digest("hex") };
}

const user = (text: string, ts = 1000): Message => ({ role: "user", content: text, timestamp: ts });
const assistant = (text: string, ts = 2000): Message => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "agy-bridge" as never,
	provider: "antigravity" as never,
	model: "m",
	usage: {} as never,
	stopReason: "stop" as never,
	timestamp: ts,
});
const imageMessage = (image: { data: string; mimeType: string }, ts: number): Message =>
	({ role: "user", content: [{ type: "image", data: image.data, mimeType: image.mimeType }], timestamp: ts }) as Message;

describe("buildPromptBlocks", () => {
	it("puts the request first for a history replay and last otherwise", () => {
		expect(buildPromptBlocks("ask", [], { uri: "urn:pi-bridge:history:v1", text: "H" }).map((b) => b.type)).toEqual(["text", "resource"]);
		expect(buildPromptBlocks("ask", [], { uri: "urn:pi-bridge:context-digest/1", text: "D" }).map((b) => b.type)).toEqual(["resource", "text"]);
		expect(buildPromptBlocks("ask", [{ data: "aGk=", mimeType: "image/png" }]).map((b) => b.type)).toEqual(["image", "text"]);
	});

	it("wraps the context block as a markdown resource", () => {
		const [resource] = buildPromptBlocks("ask", [], { uri: "urn:x", text: "BODY" });
		expect(resource).toMatchObject({ type: "resource", resource: { uri: "urn:x", mimeType: "text/markdown", text: "BODY" } });
	});
});

describe("measurePromptFrame", () => {
	it("measures the JSON-RPC envelope the connection actually sends", () => {
		const input = { prompt: "ask", images: [{ data: "aGk=", mimeType: "image/png" }], contextBlock: { uri: "urn:pi-bridge:history:v1", text: "H" } };
		const real = Buffer.byteLength(
			JSON.stringify({
				jsonrpc: "2.0",
				id: 12,
				method: "session/prompt",
				params: { sessionId: "fake-session-0001", prompt: buildPromptBlocks(input.prompt, input.images, input.contextBlock) },
			}),
			"utf8",
		);
		const measured = measurePromptFrame(input);
		expect(measured).toBeGreaterThan(real);
		expect(measured - real).toBeLessThanOrEqual(16 * 1024);
	});
});

describe("packPromptFrame", () => {
	it("passes an under-budget frame through with no disk writes", () => {
		withStageRoot((root) => {
			const image = png(1, 1024);
			const packed = packPromptFrame({ prompt: "ask", images: [{ ...image, origin: "request" }] }, { canReadFiles: true });
			expect(packed.images).toEqual([{ data: image.data, mimeType: image.mimeType }]);
			expect(packed.prompt).toBe("ask");
			expect(packed.offloaded).toBe(0);
			expect(fs.readdirSync(root)).toEqual([]);
		});
	});

	// Real 1.2 MB base64 staging under parallel-suite load can pass 5 s
	// (flaked twice); the 30-screenshot sibling already carries 20 s.
	it("offloads the oldest history image before any request image", { timeout: 20_000 }, () => {
		withStageRoot((root) => {
			// Two 1.2 MB payloads overflow the 3 MiB budget; one fits.
			const history = { ...png(1, 1_200_000), origin: "history" as const };
			const request = { ...png(2, 1_200_000), origin: "request" as const };
			const packed = packPromptFrame({ prompt: "ask", images: [history, request] }, { canReadFiles: true });
			expect(measurePromptFrame(packed)).toBeLessThanOrEqual(OUTBOUND_FRAME_BUDGET_BYTES);
			expect(packed.offloaded).toBe(1);
			expect(packed.images).toEqual([{ data: request.data, mimeType: request.mimeType }]);
			const staged = fs.readdirSync(storeDir(root));
			expect(staged).toHaveLength(1);
			expect(staged[0]).toContain(history.sha256.slice(0, 16));
			expect(fs.statSync(path.join(storeDir(root), staged[0]!)).mode & 0o077).toBe(0);
			expect(fs.readFileSync(path.join(storeDir(root), staged[0]!))).toEqual(Buffer.from(history.data, "base64"));
		});
	});

	it("announces an offloaded request image with its staged path", () => {
		withStageRoot(() => {
			const history = { ...png(1, 1024), origin: "history" as const };
			const request = { ...png(2, 3_000_000), origin: "request" as const };
			const packed = packPromptFrame({ prompt: "ask", images: [history, request] }, { canReadFiles: true });
			expect(packed.images).toEqual([]);
			expect(packed.prompt).toMatch(/read tool/i);
			expect(packed.prompt).toContain(request.sha256.slice(0, 16));
		});
	});

	it("stages content-addressed files so a repeat turn writes nothing new", () => {
		withStageRoot((root) => {
			const images: FrameImage[] = [
				{ ...png(1, 1_200_000), origin: "history" },
				{ ...png(2, 1_200_000), origin: "history" },
			];
			const first = packPromptFrame({ prompt: "ask", images }, { canReadFiles: true });
			const afterFirst = fs.readdirSync(storeDir(root)).sort();
			const second = packPromptFrame({ prompt: "ask", images }, { canReadFiles: true });
			expect(fs.readdirSync(storeDir(root)).sort()).toEqual(afterFirst);
			expect(second.offloaded).toBe(first.offloaded);
		});
	});

	it("omits images instead of staging when the engine cannot read files", () => {
		withStageRoot((root) => {
			const images: FrameImage[] = [
				{ ...png(1, 1_200_000), origin: "history" },
				{ ...png(2, 1_200_000), origin: "request" },
			];
			const seen = new Map<string, { stagedPath?: string; omitted?: true }>();
			const packed = packPromptFrame(
				{ prompt: "ask", images },
				{
					canReadFiles: false,
					renderContextBlock: (offloaded) => {
						for (const [sha, ref] of offloaded) seen.set(sha, ref);
						return undefined;
					},
				},
			);
			expect(measurePromptFrame(packed)).toBeLessThanOrEqual(OUTBOUND_FRAME_BUDGET_BYTES);
			expect(packed.images).toEqual([{ data: images[1]!.data, mimeType: images[1]!.mimeType }]);
			expect(packed.omitted).toBe(1);
			expect(packed.offloaded).toBe(0);
			expect(fs.readdirSync(root)).toEqual([]);
			expect([...seen.values()].every((ref) => ref.omitted === true && !ref.stagedPath)).toBe(true);
			expect(packed.prompt).toMatch(/omitted/i);
		});
	});

	it("throws when text alone exceeds the budget", () => {
		expect(() => packPromptFrame({ prompt: "x".repeat(4 * 1024 * 1024) }, { canReadFiles: true })).toThrow(/compact/i);
	});

	it("unlinks the files it staged when the frame still cannot fit", () => {
		withStageRoot((root) => {
			const images: FrameImage[] = [
				{ ...png(1, 1_200_000), origin: "history" },
				{ ...png(2, 1_200_000), origin: "request" },
			];
			// 3 MB of text alone is over budget, so no image set can rescue it.
			expect(() => packPromptFrame({ prompt: "y".repeat(3 * 1024 * 1024), images }, { canReadFiles: true })).toThrow(/compact/i);
			expect(fs.existsSync(storeDir(root)) ? fs.readdirSync(storeDir(root)) : []).toEqual([]);
		});
	});

	it("keeps a 30-screenshot frame under budget without blowing the loop", { timeout: 20_000 }, () => {
		withStageRoot(() => {
			const images: FrameImage[] = [
				...Array.from({ length: 30 }, (_, i) => ({ ...png(i + 1, 200 * 1024), origin: "history" as const })),
				{ ...png(31, 200 * 1024), origin: "request" as const },
			];
			const packed = packPromptFrame({ prompt: "go", images }, { canReadFiles: true });
			expect(measurePromptFrame(packed)).toBeLessThanOrEqual(OUTBOUND_FRAME_BUDGET_BYTES);
			expect(packed.offloaded + packed.omitted).toBeGreaterThan(0);
		});
	});
});

describe("toFrameImages", () => {
	it("computes the sha256 the projection uses", () => {
		const image = png(7, 512);
		expect(toFrameImages([{ data: image.data, mimeType: image.mimeType }], "request")).toEqual([
			{ data: image.data, mimeType: image.mimeType, sha256: image.sha256, origin: "request" },
		]);
	});
});

describe("serializeHistory staged markers", () => {
	it("annotates offloaded images without changing entry identity", () => {
		const image = png(9, 512);
		const entries = projectHistory([imageMessage(image, 1)]).entries;
		const plain = serializeHistory(entries)!;
		const staged = serializeHistory(entries, new Map([[image.sha256, { stagedPath: "/tmp/x.png" }]]))!;
		const omitted = serializeHistory(entries, new Map([[image.sha256, { omitted: true as const }]]))!;
		expect(plain).not.toContain("stagedPath");
		expect(staged).toContain('"stagedPath":"/tmp/x.png"');
		expect(omitted).toContain('"omitted":true');
		expect(entries[0]!.hash).toBe(projectHistory([imageMessage(image, 1)]).entries[0]!.hash);
	});
});

describe("AcpHistorySync image-heavy frames", () => {
	function imageHistory(count: number): Message[] {
		const messages: Message[] = [];
		for (let i = 0; i < count; i++) {
			messages.push(imageMessage(png(i + 1), i + 1));
			messages.push(assistant(`r${i}`, i + 2));
		}
		messages.push(user("go", 9000));
		return messages;
	}

	it("fits a 15-screenshot history by offloading instead of hard-failing", () => {
		withStageRoot(() => {
			const messages = imageHistory(15);
			const before = historyCheckpoint(projectHistory(messages));
			const sync = new AcpHistorySync(messages, undefined);
			const input = sync.inputFor({ prompt: "do the thing" });
			expect(measurePromptFrame(input)).toBeLessThanOrEqual(OUTBOUND_FRAME_BUDGET_BYTES);
			expect(input.images?.length ?? 0).toBeGreaterThan(0);
			expect(input.contextBlock?.text).toContain("stagedPath");
			// packing is outbound-only: the checkpoint and the plan are untouched
			expect(historyCheckpoint(projectHistory(messages))).toEqual(before);
			expect(sync.plan.historyImages).toHaveLength(15);
		});
	});

	it("keeps the newest screenshot inline", () => {
		withStageRoot(() => {
			const messages = imageHistory(15);
			const newest = projectHistory(messages).entries.flatMap((entry) => entry.images).at(-1)!.data;
			const sync = new AcpHistorySync(messages, undefined);
			const input = sync.inputFor({ prompt: "go on" });
			expect(input.images?.some((image) => image.data === newest)).toBe(true);
		});
	});

	it("omits images when the engine cannot read files", () => {
		withStageRoot(() => {
			const messages = imageHistory(15);
			const sync = new AcpHistorySync(messages, undefined, { canReadFiles: false });
			const input = sync.inputFor({ prompt: "go on" });
			expect(measurePromptFrame(input)).toBeLessThanOrEqual(OUTBOUND_FRAME_BUDGET_BYTES);
			expect(input.images?.length ?? 0).toBeLessThan(15);
			expect(input.contextBlock?.text).toContain('"omitted":true');
		});
	});
});
