// Engine picker tests: the first-run predicate and the picker copy/order.
// The overlay itself is TUI-bound; its logic lives in the two exports below.

import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	agyMissingMessage,
	ENGINE_PICKER_ITEMS,
	ENGINE_PICKER_INTRO,
	ENGINE_SETTINGS_ROW_ID,
	engineSettingsRow,
	isAgyInstalled,
	savedEngineMessage,
	shouldOfferEnginePicker,
	showEnginePicker,
	showStreamJsonWarning,
	toEngine,
} from "../src/engine-picker.js";

function tmpConfig(): string {
	return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agy-picker-")), "config.json");
}

test("picker: first run (no config file, no env) offers the picker", () => {
	const p = tmpConfig();
	try {
		assert.equal(shouldOfferEnginePicker(p, {}), true);
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("picker: existing config file suppresses the picker", () => {
	const p = tmpConfig();
	try {
		fs.writeFileSync(p, "{}\n");
		assert.equal(shouldOfferEnginePicker(p, {}), false);
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("picker: AGY_ENGINE env suppresses the picker even on a fresh install", () => {
	const p = tmpConfig();
	try {
		assert.equal(shouldOfferEnginePicker(p, { AGY_ENGINE: "acp" }), false);
		assert.equal(shouldOfferEnginePicker(p, { AGY_ENGINE: "" }), false);
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("picker: acp is the first (default preselected) option", () => {
	assert.equal(ENGINE_PICKER_ITEMS.length, 2);
	assert.equal(ENGINE_PICKER_ITEMS[0]?.value, "acp");
	assert.equal(ENGINE_PICKER_ITEMS[1]?.value, "stream-json");
});

test("picker: only the exact engine literals count; anything else falls to the acp default", () => {
	assert.equal(toEngine("acp"), "acp");
	assert.equal(toEngine("stream-json"), "stream-json");
	assert.equal(toEngine("acp "), "acp");
	assert.equal(toEngine("sqlite"), "acp");
});

test("picker: saved-engine toast requires only the authenticated agy CLI", () => {
	assert.match(savedEngineMessage("stream-json"), /Restart pi to apply/);
	const acp = savedEngineMessage("acp");
	assert.match(acp, /agy acp/);
	assert.match(acp, /Restart applies the engine/);
	assert.doesNotMatch(acp, /download|sign-in/i);
});

test("picker: showEnginePicker resolves the picked engine, undefined on esc", async () => {
	// Captured ui.custom fake: hand the view the keys SelectList answers to.
	// ExtensionUIContext is structural here; only custom() is exercised.
	const capture = (): { ui: unknown; view: () => { handleInput(data: string): void } } => {
		let captured: { handleInput(data: string): void } | undefined;
		const ui = {
			custom: (
				factory: (host: unknown, theme: unknown, keys: unknown, done: (v: unknown) => void) => unknown,
			) =>
				new Promise<unknown>((resolve) => {
					const done = (value: unknown) => resolve(value);
					const host = { requestRender() {}, terminal: { rows: 24 } };
					captured = factory(host, { fg: (_c: string, t: string) => t }, undefined, done) as {
						handleInput(data: string): void;
					};
				}),
		};
		return { ui, view: () => captured! };
	};

	const enter = capture();
	const enterPick = showEnginePicker(enter.ui as never);
	await Promise.resolve();
	enter.view().handleInput("\r");
	assert.equal(await enterPick, "acp"); // first item, the default engine

	const esc = capture();
	const escPick = showEnginePicker(esc.ui as never);
	await Promise.resolve();
	esc.view().handleInput("\x1b");
	assert.equal(await escPick, undefined);
});

test("picker: agy binary detection covers PATH and explicit paths", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bin-"));
	try {
		const fake = path.join(dir, "agy");
		fs.writeFileSync(fake, "#!/bin/sh\n");
		fs.chmodSync(fake, 0o755);
		assert.equal(isAgyInstalled("agy", { PATH: `${dir}:/usr/bin` }), true);
		assert.equal(isAgyInstalled("agy", { PATH: "/usr/bin" }), false);
		assert.equal(isAgyInstalled("agy", { PATH: "" }), false);
		assert.equal(isAgyInstalled(fake, { PATH: "" }), true);
		assert.equal(isAgyInstalled(path.join(dir, "nope"), {}), false);
		assert.equal(isAgyInstalled(dir, { PATH: "" }), false); // a dir is not a file
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("picker: missing-agy toast carries the official install URL", () => {
	assert.match(agyMissingMessage(), /https:\/\/antigravity\.google\/product\/antigravity-cli/);
	assert.match(agyMissingMessage(), /[Ll]og in/);
});

test("picker: win32 bare names probe spawnable suffixes (issue #11)", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bin-win-"));
	try {
		// Suffix case matches the host fs; the point is OUR probe logic, not
		// NTFS case-insensitivity.
		fs.writeFileSync(path.join(dir, "agy.EXE"), "");
		fs.writeFileSync(path.join(dir, "agy2.EXE"), "");
		fs.writeFileSync(path.join(dir, "agy3.COM"), "");
		fs.writeFileSync(path.join(dir, "agy4"), "");
		assert.equal(isAgyInstalled("agy", { PATH: dir }, "win32"), true);
		assert.equal(isAgyInstalled("agy2", { PATH: dir }, "win32"), true);
		// Google ships only agy.exe on Windows; nothing else is probed.
		assert.equal(isAgyInstalled("agy3", { PATH: dir }, "win32"), false);
		// A bare AGY_BIN=agy.exe already carries the extension.
		fs.writeFileSync(path.join(dir, "agy7.exe"), "");
		assert.equal(isAgyInstalled("agy7.exe", { PATH: dir }, "win32"), true);
		// .cmd shims count as NOT installed: spawns run shell:false and Node
		// throws EINVAL on .bat/.cmd since CVE-2024-27980.
		fs.writeFileSync(path.join(dir, "agy5.CMD"), "");
		assert.equal(isAgyInstalled("agy5", { PATH: dir }, "win32"), false);
		// Extensionless files cannot be spawned on win32 either.
		assert.equal(isAgyInstalled("agy4", { PATH: dir }, "win32"), false);
		// Real machines export PATHEXT; it must not widen the probe.
		assert.equal(isAgyInstalled("agy5", { PATH: dir, PATHEXT: ".CMD;.EXE" }, "win32"), false);
		fs.rmSync(path.join(dir, "agy.EXE"));
		fs.mkdirSync(path.join(dir, "agy.EXE"));
		assert.equal(isAgyInstalled("agy", { PATH: dir }, "win32"), false); // dir is not a file
		// No suffix probing off win32, even when a .exe exists.
		assert.equal(isAgyInstalled("agy2", { PATH: dir }, "linux"), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("picker: backslash binRef routes to the explicit-file branch on win32 (issue #11)", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bin-bs-"));
	try {
		// A file whose POSIX name contains backslashes: only the PATH scan
		// can find it; the explicit branch would stat a relative path. The
		// .EXE twin makes the win32 assertion falsifiable: broken routing
		// would find the twin through the suffix probe and return true.
		fs.writeFileSync(path.join(dir, "C:\\agy.exe"), "");
		fs.writeFileSync(path.join(dir, "C:\\agy.exe.EXE"), "");
		assert.equal(isAgyInstalled("C:\\agy.exe", { PATH: dir }, "linux"), true);
		assert.equal(isAgyInstalled("C:\\agy.exe", { PATH: dir }, "win32"), false);
		assert.equal(isAgyInstalled("C:\\nope\\agy.exe", { PATH: dir }, "win32"), false); // missing, no throw
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("picker: intro explains both engines' constraints", () => {
	assert.match(ENGINE_PICKER_INTRO, /agy` CLI/);
	assert.match(ENGINE_PICKER_INTRO, /authenticated/);
	assert.match(ENGINE_PICKER_INTRO, /agy acp/);
	assert.match(ENGINE_PICKER_INTRO, /same installation and Google sign-in/);
	assert.doesNotMatch(ENGINE_PICKER_INTRO, /second Google sign-in|1\.5 GB|unavoidable/);
	assert.match(ENGINE_PICKER_INTRO, /\/agy engine/);
	// Tool-result images ride BOTH engines since the gate widening
	// (probe-verified 2026-09-07); the old "adds image input" claim painted
	// an ACP advantage that no longer exists. Keep it out.
	assert.doesNotMatch(ENGINE_PICKER_INTRO, /[Aa]dds image/);
});

test("settings action row: value-less, so Enter resolves the menu instead of cycling", () => {
	// DialogMenu contract: a row with `values` cycles in place on Enter; a row
	// with neither values nor onEdit resolves the menu with its id. The engine
	// row must be the second kind: Enter closes settings and opens the picker.
	for (const engine of ["stream-json", "acp"] as const) {
		const row = engineSettingsRow(engine);
		assert.equal(row.id, ENGINE_SETTINGS_ROW_ID);
		assert.equal(row.values, undefined);
		assert.equal(row.currentValue, engine);
		assert.match(row.label, /[Ss]witch engine/);
		assert.match(row.description ?? "", /[Rr]estart/);
	}
});

// --- stream-json consent gate (google-antigravity/antigravity-cli#1890) ---

import { saveConfig } from "../src/config.js";
import {
	shouldWarnStreamJson,
	SHOW_STREAM_JSON_WARNING_ITEMS,
	STREAM_JSON_WARNING_INTRO,
	streamJsonKeptMessage,
	streamJsonSavePatch,
} from "../src/engine-picker.js";

test("warning gate: fires only for an unacknowledged stream-json engine", () => {
	assert.equal(shouldWarnStreamJson("stream-json", false), true);
	assert.equal(shouldWarnStreamJson("stream-json", true), false);
	assert.equal(shouldWarnStreamJson("acp", false), false);
	assert.equal(shouldWarnStreamJson("acp", true), false);
});

test("warning gate: switch to acp is the first (recommended) option, keep is explicit", () => {
	assert.equal(SHOW_STREAM_JSON_WARNING_ITEMS.length, 2);
	assert.equal(SHOW_STREAM_JSON_WARNING_ITEMS[0]?.value, "acp");
	assert.match(SHOW_STREAM_JSON_WARNING_ITEMS[0]?.label ?? "", /Switch to ACP/i);
	assert.match(SHOW_STREAM_JSON_WARNING_ITEMS[0]?.label ?? "", /recommended/i);
	assert.equal(SHOW_STREAM_JSON_WARNING_ITEMS[1]?.value, "keep");
	assert.match(SHOW_STREAM_JSON_WARNING_ITEMS[1]?.label ?? "", /Keep stream-json/i);
});

test("warning gate: intro carries the reverted 4x custom-agent rate, the upstream issue, and the ToS surface", () => {
	assert.match(STREAM_JSON_WARNING_INTRO, /4×/);
	assert.match(STREAM_JSON_WARNING_INTRO, /custom-agent requests/);
	assert.match(STREAM_JSON_WARNING_INTRO, /google-antigravity\/antigravity-cli#1890/);
	assert.match(STREAM_JSON_WARNING_INTRO, /1\.5\.17/);
	assert.match(STREAM_JSON_WARNING_INTRO, /reverted the change server-side on 2026-11-30/);
	assert.match(STREAM_JSON_WARNING_INTRO, /not a Google-documented integration path/);
});

test("warning gate: modal resolves keep/acp on enter, undefined on esc", async () => {
	const capture = (): { ui: unknown; view: () => { handleInput(data: string): void } } => {
		let captured: { handleInput(data: string): void } | undefined;
		const ui = {
			custom: (
				factory: (host: unknown, theme: unknown, keys: unknown, done: (v: unknown) => void) => unknown,
			) =>
				new Promise<unknown>((resolve) => {
					const done = (value: unknown) => resolve(value);
					const host = { requestRender() {}, terminal: { rows: 24 } };
					captured = factory(host, { fg: (_c: string, t: string) => t }, undefined, done) as {
						handleInput(data: string): void;
					};
				}),
		};
		return { ui, view: () => captured! };
	};

	const keep = capture();
	const keepPick = showStreamJsonWarning(keep.ui as never);
	await Promise.resolve();
	keep.view().handleInput("\r"); // first option: switch to acp
	assert.equal(await keepPick, "acp");

	const keepSecond = capture();
	const keepSecondPick = showStreamJsonWarning(keepSecond.ui as never);
	await Promise.resolve();
	keepSecond.view().handleInput("\x1b[B"); // down arrow
	keepSecond.view().handleInput("\r"); // keep stream-json
	assert.equal(await keepSecondPick, "keep");

	const esc = capture();
	const escPick = showStreamJsonWarning(esc.ui as never);
	await Promise.resolve();
	esc.view().handleInput("\x1b");
	assert.equal(await escPick, undefined);
});

test("warning gate: acknowledgment round-trips through saveConfig/loadConfig", () => {
	const p = tmpConfig();
	try {
		saveConfig({ engine: "stream-json", streamJsonAcknowledged: true }, p);
		const file = JSON.parse(fs.readFileSync(p, "utf8")) as { engine?: string; streamJsonAcknowledged?: boolean };
		assert.equal(file.engine, "stream-json");
		assert.equal(file.streamJsonAcknowledged, true);
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});

test("warning gate: kept-engine toast restates the cost and the issue", () => {
	assert.match(streamJsonKeptMessage(), /custom-agent requests/);
	assert.match(streamJsonKeptMessage(), /#1890/);
});


test("warning gate: the save patch carries the ack only when the modal ran", () => {
	// A bare /agy engine acp or a headless stream-json apply must never record
	// consent the user never gave.
	assert.deepEqual(streamJsonSavePatch("acp", false), { engine: "acp" });
	assert.deepEqual(streamJsonSavePatch("stream-json", false), { engine: "stream-json" });
	assert.deepEqual(streamJsonSavePatch("acp", true), { engine: "acp", streamJsonAcknowledged: true });
	assert.deepEqual(streamJsonSavePatch("stream-json", true), { engine: "stream-json", streamJsonAcknowledged: true });
});

test("warning gate: legacy no-engine-key file persists the resolved engine on keep", () => {
	const p = tmpConfig();
	try {
		// Existing install: config file exists WITHOUT an engine key - the
		// loadConfig legacy rule resolves it to stream-json silently.
		fs.writeFileSync(p, "{}\n");
		saveConfig({ streamJsonAcknowledged: true }, p);
		const file = JSON.parse(fs.readFileSync(p, "utf8")) as { engine?: string; streamJsonAcknowledged?: boolean };
		assert.equal(file.engine, "stream-json", "saveConfig pins the resolved legacy engine");
		assert.equal(file.streamJsonAcknowledged, true);
	} finally {
		fs.rmSync(path.dirname(p), { recursive: true, force: true });
	}
});
