// Unit tests for the stream-json prompt-image staging helper: user-attached
// image blocks cannot ride the CLI's text-only turn input, so they are staged
// to temp files and the prompt points the model at them (the bridge read tool
// then delivers the pixels as tool-result image content).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { STAGE_DIR_PREFIX, STAGE_MAX_AGE_MS, STAGE_STORE_DIR, buildImageNote, stageContentAddressedImage, stagePromptImages } from "../src/prompt-images.js";

const PNG = { data: Buffer.from("png-bytes-1").toString("base64"), mimeType: "image/png" };
const JPG = { data: Buffer.from("jpg-bytes-2").toString("base64"), mimeType: "image/jpeg" };

test("staging: writes decodable files with mime-derived extensions", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-imgstage-"));
	try {
		const staged = stagePromptImages([PNG, JPG], root);
		assert.ok(staged, "staging succeeded");
		assert.equal(staged.paths.length, 2);
		assert.deepEqual(fs.readFileSync(staged.paths[0]), Buffer.from("png-bytes-1"));
		assert.deepEqual(fs.readFileSync(staged.paths[1]), Buffer.from("jpg-bytes-2"));
		assert.match(staged.paths[0], /\.png$/);
		assert.match(staged.paths[1], /\.jpg$/);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("staging: unknown mime falls back to .bin, files are user-private", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-imgstage-"));
	try {
		const staged = stagePromptImages([{ data: PNG.data, mimeType: "image/x-weird" }], root);
		assert.ok(staged);
		assert.match(staged.paths[0], /\.bin$/);
		assert.equal(fs.statSync(staged.paths[0]).mode & 0o077, 0, "no group/other access");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("sweep: stale staging dirs are removed, fresh and foreign dirs survive", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-imgstage-"));
	try {
		const stale = path.join(root, `${STAGE_DIR_PREFIX}stale`);
		const fresh = path.join(root, `${STAGE_DIR_PREFIX}fresh`);
		const foreign = path.join(root, "unrelated");
		fs.mkdirSync(stale);
		fs.mkdirSync(fresh);
		fs.mkdirSync(foreign);
		const old = new Date(Date.now() - STAGE_MAX_AGE_MS - 60_000);
		fs.utimesSync(stale, old, old);
		const staged = stagePromptImages([PNG], root);
		assert.ok(staged);
		assert.equal(fs.existsSync(stale), false, "stale dir swept");
		assert.equal(fs.existsSync(fresh), true, "fresh dir kept");
		assert.equal(fs.existsSync(foreign), true, "foreign dir kept");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("fail-closed: unusable root returns null instead of throwing", () => {
	// A regular file where a directory is needed: mkdtemp fails ENOTDIR.
	const notADir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agy-imgstage-")), "file");
	fs.writeFileSync(notADir, "x");
	assert.equal(stagePromptImages([PNG], notADir), null);
});

test("note: lists absolute paths and points at the bridge read tool", () => {
	const note = buildImageNote(["/tmp/x/image-1.png", "/tmp/x/image-2.jpg"]);
	assert.match(note, /\/tmp\/x\/image-1\.png/);
	assert.match(note, /\/tmp\/x\/image-2\.jpg/);
	assert.match(note, /read tool/i);
});

test("content staging: files land in a user-private store dir", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-imgstage-"));
	try {
		const file = stageContentAddressedImage({ ...PNG, sha256: "a".repeat(64) }, root);
		assert.ok(file);
		assert.match(file, new RegExp(`${STAGE_STORE_DIR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), "inside the store dir");
		assert.equal(fs.statSync(file).mode & 0o077, 0, "no group/other access on the file");
		assert.equal(fs.statSync(path.join(root, STAGE_STORE_DIR)).mode & 0o077, 0, "no group/other access on the store dir");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("content staging: a shared-permission store dir is refused", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-imgstage-"));
	try {
		// A store we do not own the mode of could hold foreign bytes: refuse
		// and let the caller omit the image instead.
		fs.mkdirSync(path.join(root, STAGE_STORE_DIR), { mode: 0o755 });
		assert.equal(stageContentAddressedImage({ ...PNG, sha256: "b".repeat(64) }, root), null);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("content staging: a truncated reused file is rewritten, not served", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-imgstage-"));
	try {
		const sha = "c".repeat(64);
		const first = stageContentAddressedImage({ ...PNG, sha256: sha }, root);
		assert.ok(first);
		fs.truncateSync(first, 2);
		const second = stageContentAddressedImage({ ...PNG, sha256: sha }, root);
		assert.equal(second, first, "same content-addressed path");
		assert.deepEqual(fs.readFileSync(first), Buffer.from("png-bytes-1"), "full bytes restored");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("content staging: prototype member mimeTypes never reach the filename", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-imgstage-"));
	try {
		const file = stageContentAddressedImage({ ...PNG, mimeType: "constructor", sha256: "d".repeat(64) }, root);
		assert.ok(file);
		assert.match(path.basename(file), /^pi-bridge-img-[0-9a-f]{16}\.bin$/);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("content staging: the sweep reaps stale files inside the store", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-imgstage-"));
	try {
		const store = path.join(root, STAGE_STORE_DIR);
		fs.mkdirSync(store, { mode: 0o700 });
		const stale = path.join(store, `${STAGE_DIR_PREFIX}deadbeefdeadbeef.png`);
		const fresh = path.join(store, `${STAGE_DIR_PREFIX}0123456789abcdef.png`);
		fs.writeFileSync(stale, "old");
		fs.writeFileSync(fresh, "new");
		const old = new Date(Date.now() - STAGE_MAX_AGE_MS - 60_000);
		fs.utimesSync(stale, old, old);
		const file = stageContentAddressedImage({ ...PNG, sha256: "e".repeat(64) }, root);
		assert.ok(file);
		assert.equal(fs.existsSync(stale), false, "stale store file swept");
		assert.equal(fs.existsSync(fresh), true, "fresh store file kept");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
