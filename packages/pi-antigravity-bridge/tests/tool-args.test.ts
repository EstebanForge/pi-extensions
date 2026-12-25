import assert from "node:assert/strict";
import { test } from "vitest";
import {
	inspectToolArguments,
	missingArgumentsError,
	normalizeToolArguments,
	renderToolSignature,
} from "../src/tool-args.ts";

const EDIT_SCHEMA = {
	type: "object",
	properties: {
		file_path: { type: "string" },
		old: { type: "string" },
		new: { type: "string" },
	},
	required: ["file_path", "old", "new"],
};

test("normalizeToolArguments: unambiguous string alias is renamed", () => {
	const out = normalizeToolArguments(EDIT_SCHEMA, { path: "/a", old: "x", new: "y" });
	assert.deepEqual(out.arguments, { file_path: "/a", old: "x", new: "y" });
	assert.deepEqual(out.renamed, [{ from: "path", to: "file_path" }]);
});

test("normalizeToolArguments: ambiguous schema or supplied keys stay untouched", () => {
	const bothProps = {
		type: "object",
		properties: { file_path: { type: "string" }, path: { type: "string" } },
	};
	const ambiguousSchema = normalizeToolArguments(bothProps, { path: "/a" });
	assert.deepEqual(ambiguousSchema.arguments, { path: "/a" });
	assert.equal(ambiguousSchema.renamed.length, 0);

	const twoAliases = normalizeToolArguments(EDIT_SCHEMA, {
		path: "/a",
		target_file: "/b",
		old: "x",
		new: "y",
	});
	assert.equal(twoAliases.renamed.length, 0);
	assert.equal(twoAliases.arguments.file_path, undefined);
});

test("normalizeToolArguments: canonical key present wins and non-string is skipped", () => {
	const canonical = normalizeToolArguments(EDIT_SCHEMA, {
		file_path: "/a",
		path: "/b",
		old: "x",
		new: "y",
	});
	assert.equal(canonical.arguments.file_path, "/a");
	assert.equal(canonical.arguments.path, "/b");
	assert.equal(canonical.renamed.length, 0);

	const nonString = normalizeToolArguments(EDIT_SCHEMA, { path: 7, old: "x", new: "y" });
	assert.equal(nonString.renamed.length, 0);
	assert.equal(nonString.arguments.path, 7);
});

test("inspectToolArguments: reports missing required keys after normalization", () => {
	const normalized = normalizeToolArguments(EDIT_SCHEMA, { path: "/a", old: "x" });
	const { missing } = inspectToolArguments(EDIT_SCHEMA, normalized.arguments);
	assert.deepEqual(missing, ["new"]);
});

test("normalizeToolArguments and inspectToolArguments tolerate missing schema or non-object args", () => {
	assert.deepEqual(normalizeToolArguments(undefined, { path: "/a" }), {
		arguments: { path: "/a" },
		renamed: [],
	});
	assert.deepEqual(normalizeToolArguments(EDIT_SCHEMA, undefined).arguments, {});
	assert.deepEqual(inspectToolArguments(undefined, undefined).missing, []);
});

test("renderToolSignature caps long parameter lists and renders object enums", () => {
	const properties: Record<string, unknown> = { kind: { type: "string", enum: [{ a: 1 }, "b"] } };
	for (let index = 0; index < 14; index += 1) properties[`p${index}`] = { type: "string" };
	const signature = renderToolSignature("huge", { type: "object", properties });
	assert.ok(signature.startsWith("huge(kind?: {\"a\":1}|b, p0?: string"));
	assert.ok(signature.endsWith(", ...)"));
	assert.equal(signature.split(", ").length, 13);
});

test("renderToolSignature and missing error name required and optional parameters", () => {
	const schema = {
		type: "object",
		properties: {
			mode: { type: "string", enum: ["a", "b"] },
			tags: { type: "array", items: { type: "string" } },
			count: { type: "number" },
		},
		required: ["mode"],
	};
	assert.equal(renderToolSignature("run", schema), "run(mode: a|b, tags?: string[], count?: number)");
	assert.equal(
		missingArgumentsError("edit", EDIT_SCHEMA, ["file_path", "new"]),
		"missing required arguments file_path, new for edit(file_path: string, old: string, new: string)",
	);
	assert.equal(
		missingArgumentsError("edit", EDIT_SCHEMA, ["new"]),
		"missing required argument new for edit(file_path: string, old: string, new: string)",
	);
});
