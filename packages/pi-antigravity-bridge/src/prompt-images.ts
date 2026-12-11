// Prompt-image staging helpers shared by both engines: stream-json stages
// user-attached images (the CLI's turn input is text-only) and the ACP
// outbound packer offloads over-budget frames. The model reads the files
// back through its bridged tools, whose tool-result image content the CLI
// delivers (probe 2026-09-07).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const STAGE_DIR_PREFIX = "pi-bridge-img-";
/** Fixed user-private (0700) store for content-addressed staging: in the
 *  shared tmp root the sha-derived names are predictable, so any local user
 *  could pre-plant bytes for the model to read as the user's image. */
export const STAGE_STORE_DIR = `${STAGE_DIR_PREFIX}store`;

/** Retention for staged files: the model may re-read them on later turns of
 *  the same conversation, so sweeps cannot delete a dir this turn's prompt
 *  still references. */
export const STAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface StagedImage {
	data: string;
	mimeType: string;
}

const EXT_BY_MIME: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
	"image/bmp": ".bmp",
};

function sweepStale(root: string): void {
	const cutoff = Date.now() - STAGE_MAX_AGE_MS;
	const sweepDir = (dir: string): void => {
		let entries: string[];
		try {
			entries = fs.readdirSync(dir);
		} catch {
			return;
		}
		for (const entry of entries) {
			if (!entry.startsWith(STAGE_DIR_PREFIX)) continue;
			const full = path.join(dir, entry);
			try {
				// lstat: never follow a symlink planted at our prefix in a shared tmp.
				const stat = fs.lstatSync(full);
				if (!stat.isDirectory() && !stat.isFile()) continue;
				if (stat.mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true });
			} catch {
				// Raced with another process's sweep or deletion: nothing to do.
			}
		}
	};
	sweepDir(root);
	sweepDir(path.join(root, STAGE_STORE_DIR));
}

/** Create or validate the user-private store: created 0700, and a
 *  pre-existing store is accepted only when it is a directory owned by this
 *  uid with no group/other access, so foreign bytes can never sit at the
 *  predictable paths inside. Returns null when the store is unusable. */
function privateStore(base: string): string | null {
	const store = path.join(base, STAGE_STORE_DIR);
	try {
		// Non-recursive mkdir throws EEXIST on a pre-existing store: refuse one
		// we did not create ourselves.
		fs.mkdirSync(store, { mode: 0o700 });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") return null;
		try {
			const stat = fs.lstatSync(store);
			const uid = process.getuid?.();
			if (!stat.isDirectory()) return null;
			if (uid !== undefined && stat.uid !== uid) return null;
			if ((stat.mode & 0o077) !== 0) return null;
		} catch {
			return null;
		}
	}
	return store;
}

const mimeExt = (mimeType: string): string => (Object.hasOwn(EXT_BY_MIME, mimeType) ? EXT_BY_MIME[mimeType]! : ".bin");

/** Content-addressed staging for the ACP outbound packer: the same pixels
 *  always resolve to the same path, so a repeat turn writes nothing new.
 *  Returns null on any failure; the caller then omits the image. */
export function stageContentAddressedImage(
	image: { data: string; mimeType: string; sha256: string },
	root?: string,
): string | null {
	const base = root ?? os.tmpdir();
	try {
		sweepStale(base);
		const bytes = Buffer.from(image.data, "base64");
		if (bytes.length === 0) return null;
		const store = privateStore(base);
		if (!store) return null;
		const file = path.join(store, `${STAGE_DIR_PREFIX}${image.sha256.slice(0, 16)}${mimeExt(image.mimeType)}`);
		try {
			// wx: never write through a path someone else already owns. Only we
			// can create entries in the 0700 store, so an existing file is our
			// own past write; a size mismatch is a truncated write and gets
			// rewritten instead of served.
			fs.writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			if (!fs.lstatSync(file).isFile()) return null;
			if (fs.statSync(file).size !== bytes.length) {
				fs.rmSync(file, { force: true });
				fs.writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
			}
		}
		return file;
	} catch {
		return null;
	}
}

/** Write image blocks to a fresh staging dir under `root` (default the OS tmp
 *  dir). Returns null on any failure (including an empty/malformed payload):
 *  the turn then runs text-only instead of failing. */
export function stagePromptImages(
	images: Array<StagedImage>,
	root?: string,
): { dir: string; paths: string[] } | null {
	const base = root ?? os.tmpdir();
	let dir: string | null = null;
	try {
		sweepStale(base);
		dir = fs.mkdtempSync(path.join(base, STAGE_DIR_PREFIX));
		const paths = images.map((img, i) => {
			const bytes = Buffer.from(img.data, "base64");
			if (bytes.length === 0) throw new Error("empty image payload");
			const file = path.join(dir!, `image-${i + 1}${mimeExt(img.mimeType)}`);
			fs.writeFileSync(file, bytes, { mode: 0o600 });
			return file;
		});
		return { dir, paths };
	} catch {
		// A mid-write failure must not leak a partial dir; the 24h sweep would
		// reap it anyway, but the next staging call in this process is likely
		// seconds away.
		if (dir) {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
			} catch {
				// Sweep reaps it later.
			}
		}
		return null;
	}
}

export function buildImageNote(paths: string[]): string {
	const list = paths.map((p) => `- ${p}`).join("\n");
	return `[The user attached ${paths.length} image(s) to this message. They are staged at:\n${list}\nView them by calling the pi read tool on these exact paths; the image content is delivered to you directly.]`;
}
