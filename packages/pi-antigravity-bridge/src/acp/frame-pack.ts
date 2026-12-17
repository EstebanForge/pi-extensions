// Outbound ACP session/prompt frame: the block array the connection sends, the
// exact byte measurement the budget uses, and the image-offload loop that
// keeps an image-heavy turn under the engine truncation band (issue #56).
//
// Packing is outbound-only and never mutates the plan or the transcript: the
// projection hashes { type: "image", mimeType, sha256 } without base64 data,
// so a moved image leaves HistoryCheckpoint untouched.

import { createHash } from "node:crypto";
import fs from "node:fs";
import { buildImageNote, stageContentAddressedImage } from "../prompt-images.js";
import type { StagedImageRef } from "../history-projection.js";

export const HISTORY_URI = "urn:pi-bridge:history:v1";

// The engine ACCEPTS outbound frames past ~3.8MiB but silently truncates the
// resource there (probe-acp-frame 2026-11-24: "truncated at 4002908 bytes"
// on a 4MiB block), so the lossless budget sits safely below the truncation
// point - well under frame-guard's 32MiB inbound cap.
export const OUTBOUND_FRAME_BUDGET_BYTES = 3 * 1024 * 1024;
// Covers the JSON-RPC id and sessionId the measurement cannot know.
const FRAME_MARGIN_BYTES = 16 * 1024;

/** Thrown when the framed turn cannot fit the budget; the provider uses it to
 *  report a budget refusal without string matching. */
export class OutboundFrameBudgetError extends Error {}

export interface PromptImage {
	data: string;
	mimeType: string;
}

export interface PromptContextBlock {
	uri: string;
	text: string;
}

export interface FrameImage extends PromptImage {
	sha256: string;
	/** History images are older than the current request, so they offload first. */
	origin: "history" | "request";
}

export interface PackPromptFrameOptions {
	/** False when the engine has no file-reading tool: images cannot be staged. */
	canReadFiles: boolean;
	/** Re-render the context block after a history image leaves the frame. */
	renderContextBlock?: (offloaded: ReadonlyMap<string, StagedImageRef>) => PromptContextBlock | undefined;
}

export interface PackedPromptFrame {
	prompt: string;
	images: PromptImage[];
	contextBlock?: PromptContextBlock;
	/** Images moved to a staged file the model can read. */
	offloaded: number;
	/** Images dropped because they could not be staged. */
	omitted: number;
}

/** session/prompt content blocks. Two orders: a history replay ships the
 *  request FIRST (a trailing request after a megabyte resource was received by
 *  the engine but lost by the model, issue #44); everything else keeps the
 *  question last because it refers to everything before it. */
export function buildPromptBlocks(
	text: string,
	images: readonly PromptImage[] = [],
	contextBlock?: PromptContextBlock,
): Array<Record<string, unknown>> {
	const requestFirst = contextBlock?.uri === HISTORY_URI;
	const requestBlock: Record<string, unknown> = { type: "text", text };
	const blocks: Array<Record<string, unknown>> = images.map((image) => ({
		type: "image",
		data: image.data,
		mimeType: image.mimeType,
	}));
	if (requestFirst) blocks.push(requestBlock);
	if (contextBlock) {
		blocks.push({
			type: "resource",
			resource: { uri: contextBlock.uri, mimeType: "text/markdown", text: contextBlock.text },
		});
	}
	if (!requestFirst) blocks.push(requestBlock);
	return blocks;
}

/** Bytes of the JSON-RPC frame the connection writes, plus the margin. */
export function measurePromptFrame(input: {
	prompt: string;
	images?: readonly PromptImage[];
	contextBlock?: PromptContextBlock;
}): number {
	const frame = {
		jsonrpc: "2.0",
		id: 1_000_000,
		method: "session/prompt",
		params: { sessionId: "", prompt: buildPromptBlocks(input.prompt, input.images ?? [], input.contextBlock) },
	};
	return Buffer.byteLength(JSON.stringify(frame), "utf8") + FRAME_MARGIN_BYTES;
}

export function toFrameImages(images: readonly PromptImage[], origin: FrameImage["origin"]): FrameImage[] {
	return images.map((image) => ({
		...image,
		sha256: createHash("sha256").update(image.data, "base64").digest("hex"),
		origin,
	}));
}

function stageFrameImage(image: FrameImage, canReadFiles: boolean): StagedImageRef {
	if (!canReadFiles) return { omitted: true };
	const stagedPath = stageContentAddressedImage(image);
	return stagedPath ? { stagedPath } : { omitted: true };
}

function omittedNote(count: number): string {
	return `[${count} image(s) omitted: the outbound frame budget is exhausted and no file-reading tool is bridged to deliver them.]`;
}

/** Keep the newest images inline and move the oldest to disk until the frame
 *  fits. An under-budget frame returns untouched, with zero disk I/O.
 *  Removal is driven by per-image byte estimates (the base64 payload is
 *  JSON-safe, so its raw length is its wire length) with one exact re-measure
 *  per pass to absorb the small per-block overhead the estimate ignores: a
 *  full-frame measure per removal would be quadratic in history size. */
export function packPromptFrame(
	input: { prompt: string; images?: readonly FrameImage[]; contextBlock?: PromptContextBlock },
	options: PackPromptFrameOptions,
): PackedPromptFrame {
	const inline = [...(input.images ?? [])];
	const refs = new Map<string, StagedImageRef>();
	const stagedPaths = new Set<string>();
	const notePaths: string[] = [];
	let offloaded = 0;
	let omitted = 0;
	let contextBlock = input.contextBlock;

	const compose = (): { prompt: string; images: PromptImage[]; contextBlock?: PromptContextBlock } => {
		const notes: string[] = [];
		if (notePaths.length > 0) notes.push(buildImageNote(notePaths));
		if (omitted > 0) notes.push(omittedNote(omitted));
		return {
			prompt: notes.length > 0 ? `${input.prompt}${notes.map((note) => `\n\n${note}`).join("")}` : input.prompt,
			images: inline.map(({ data, mimeType }) => ({ data, mimeType })),
			...(contextBlock ? { contextBlock } : {}),
		};
	};
	const nextRemovable = (): FrameImage | undefined =>
		inline.find((image) => image.origin === "history") ?? inline.find((image) => image.origin === "request");

	let measured = measurePromptFrame(compose());
	if (measured <= OUTBOUND_FRAME_BUDGET_BYTES) {
		const untouched = compose();
		return { ...untouched, offloaded: 0, omitted: 0 };
	}
	while (true) {
		while (measured > OUTBOUND_FRAME_BUDGET_BYTES && nextRemovable()) {
			const next = nextRemovable()!;
			measured -= next.data.length;
			inline.splice(inline.indexOf(next), 1);
			const ref = stageFrameImage(next, options.canReadFiles);
			refs.set(next.sha256, ref);
			if (ref.stagedPath) {
				offloaded++;
				stagedPaths.add(ref.stagedPath);
				if (next.origin === "request") notePaths.push(ref.stagedPath);
			} else {
				omitted++;
			}
		}
		if (options.renderContextBlock) contextBlock = options.renderContextBlock(refs) ?? contextBlock;
		const packed = compose();
		const exact = measurePromptFrame(packed);
		if (exact <= OUTBOUND_FRAME_BUDGET_BYTES) return { ...packed, offloaded, omitted };
		measured = exact;
		if (!nextRemovable()) break;
	}

	// A failed turn must not leave pixels staged for a read nobody will make;
	// content-addressed reuse only needs the bytes, which re-stage on demand.
	for (const file of stagedPaths) {
		try {
			fs.rmSync(file, { force: true });
		} catch {
			// The 24h sweep reaps it later.
		}
	}
	throw new OutboundFrameBudgetError(
		`prompt is too long: turn exceeds the outbound frame budget (${measured} bytes, limit ${OUTBOUND_FRAME_BUDGET_BYTES}) with every image removed; compact the session to shrink history, or shorten the prompt, then retry`,
	);
}
