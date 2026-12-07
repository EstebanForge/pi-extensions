import { afterEach, describe, expect, it } from "vitest";
import { ensureHerdrImageProtocol } from "../lib/terminal";

const savedProtocol = process.env.PI_IMAGE_PROTOCOL;
const savedTermProgram = process.env.TERM_PROGRAM;

afterEach(() => {
	if (savedProtocol === undefined) delete process.env.PI_IMAGE_PROTOCOL;
	else process.env.PI_IMAGE_PROTOCOL = savedProtocol;
	if (savedTermProgram === undefined) delete process.env.TERM_PROGRAM;
	else process.env.TERM_PROGRAM = savedTermProgram;
});

describe("ensureHerdrImageProtocol", () => {
	it("opts herdr panes into kitty when detection has no override", () => {
		process.env.TERM_PROGRAM = "herdr";
		delete process.env.PI_IMAGE_PROTOCOL;
		ensureHerdrImageProtocol();
		expect(process.env.PI_IMAGE_PROTOCOL).toBe("kitty");
	});

	it("opts herdr-mobile panes into kitty", () => {
		process.env.TERM_PROGRAM = "herdr-mobile";
		delete process.env.PI_IMAGE_PROTOCOL;
		ensureHerdrImageProtocol();
		expect(process.env.PI_IMAGE_PROTOCOL).toBe("kitty");
	});

	it("keeps an existing PI_IMAGE_PROTOCOL value", () => {
		process.env.TERM_PROGRAM = "herdr-mobile";
		process.env.PI_IMAGE_PROTOCOL = "none";
		ensureHerdrImageProtocol();
		expect(process.env.PI_IMAGE_PROTOCOL).toBe("none");
	});

	it("leaves terminals pi-tui detects on its own", () => {
		for (const termProgram of ["ghostty", "kitty", "iterm.app", undefined]) {
			if (termProgram === undefined) delete process.env.TERM_PROGRAM;
			else process.env.TERM_PROGRAM = termProgram;
			delete process.env.PI_IMAGE_PROTOCOL;
			ensureHerdrImageProtocol();
			expect(process.env.PI_IMAGE_PROTOCOL).toBeUndefined();
		}
	});

	it("ignores names that merely start with herdr", () => {
		process.env.TERM_PROGRAM = "herdrix";
		delete process.env.PI_IMAGE_PROTOCOL;
		ensureHerdrImageProtocol();
		expect(process.env.PI_IMAGE_PROTOCOL).toBeUndefined();
	});
});
