import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, test } from "vitest";

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/run.ts");

function spawnOptions(): ts.ObjectLiteralExpression {
	const sf = ts.createSourceFile(SOURCE, fs.readFileSync(SOURCE, "utf8"), ts.ScriptTarget.Latest, true);
	let found: ts.ObjectLiteralExpression | undefined;
	const visit = (node: ts.Node) => {
		if (
			ts.isCallExpression(node) &&
			ts.isIdentifier(node.expression) &&
			node.expression.text === "spawn" &&
			node.arguments.length > 2
		) {
			const opts = node.arguments[2];
			if (opts && ts.isObjectLiteralExpression(opts)) found = opts;
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	if (!found) throw new Error("spawn options not found in src/run.ts");
	return found;
}

function prop(name: string): ts.Expression | undefined {
	const options = spawnOptions();
	for (const p of options.properties) {
		if (
			ts.isPropertyAssignment(p) &&
			(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
			p.name.text === name
		) {
			return p.initializer;
		}
	}
	return undefined;
}

describe("win32 spawn contract (issue #74)", () => {
	test("runProcess hides the Windows console", () => {
		expect(prop("windowsHide")?.kind).toBe(ts.SyntaxKind.TrueKeyword);
	});

	test("runProcess does not detach on win32", () => {
		const detached = prop("detached");
		expect(detached, "spawn must set detached explicitly").toBeDefined();
		expect(detached?.kind, "detached: true opens a console window on win32").not.toBe(ts.SyntaxKind.TrueKeyword);
	});
});
