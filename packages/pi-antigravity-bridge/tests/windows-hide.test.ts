import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, test } from "vitest";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_DIRS = ["src", "extensions"];
const CHILD_PROCESS_FNS = new Set([
	"spawn",
	"spawnSync",
	"exec",
	"execSync",
	"execFile",
	"execFileSync",
	"fork",
]);

function collectTsFiles(dir: string): string[] {
	const out: string[] = [];
	if (!fs.existsSync(dir)) return out;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...collectTsFiles(full));
		else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
	}
	return out;
}

function findOptionsArg(args: ts.NodeArray<ts.Expression>): ts.ObjectLiteralExpression | undefined {
	for (let i = args.length - 1; i >= 1; i--) {
		const arg = args[i];
		if (arg && ts.isObjectLiteralExpression(arg)) return arg;
	}
	return undefined;
}

function hasWindowsHideTrue(optionsArg: ts.ObjectLiteralExpression | undefined): boolean {
	if (!optionsArg) return false;
	let hidden = false;
	for (const prop of optionsArg.properties) {
		if (
			ts.isPropertyAssignment(prop) &&
			(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
			prop.name.text === "windowsHide"
		) {
			hidden = prop.initializer.kind === ts.SyntaxKind.TrueKeyword;
		}
	}
	return hidden;
}

function resolveChildProcessCall(
	expr: ts.LeftHandSideExpression,
	importedNames: Set<string>,
	namespaceOrDefaultNames: Set<string>,
): string | undefined {
	if (ts.isIdentifier(expr) && importedNames.has(expr.text)) return expr.text;
	if (
		ts.isPropertyAccessExpression(expr) &&
		ts.isIdentifier(expr.expression) &&
		namespaceOrDefaultNames.has(expr.expression.text) &&
		CHILD_PROCESS_FNS.has(expr.name.text)
	) {
		return expr.name.text;
	}
	return undefined;
}

/** Contract test for issue #42 (reported by @JsonSong89): every shipped
 *  child_process call must pass `windowsHide: true` so console-less Windows
 *  hosts (such as pi-web) do not flash a conhost window. */
describe("windowsHide contract (issue #42)", () => {
	test("all shipped child_process spawns set windowsHide: true", () => {
		const files = RUNTIME_DIRS.flatMap((d) => collectTsFiles(path.join(PACKAGE_ROOT, d)));
		const violations: string[] = [];

		for (const file of files) {
			const content = fs.readFileSync(file, "utf8");
			const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
			const importedNames = new Set<string>();
			const namespaceOrDefaultNames = new Set<string>();

			const visit = (node: ts.Node) => {
				if (
					ts.isImportDeclaration(node) &&
					!node.importClause?.isTypeOnly &&
					ts.isStringLiteral(node.moduleSpecifier) &&
					(node.moduleSpecifier.text === "node:child_process" || node.moduleSpecifier.text === "child_process")
				) {
					if (node.importClause?.name) {
						namespaceOrDefaultNames.add(node.importClause.name.text);
					}
					const bindings = node.importClause?.namedBindings;
					if (bindings && ts.isNamespaceImport(bindings)) {
						namespaceOrDefaultNames.add(bindings.name.text);
					} else if (bindings && ts.isNamedImports(bindings)) {
						for (const el of bindings.elements) {
							if (el.isTypeOnly) continue;
							const orig = el.propertyName?.text ?? el.name.text;
							if (CHILD_PROCESS_FNS.has(orig)) importedNames.add(el.name.text);
						}
					}
				}

				if (ts.isCallExpression(node)) {
					const fnName = resolveChildProcessCall(node.expression, importedNames, namespaceOrDefaultNames);
					if (fnName && !hasWindowsHideTrue(findOptionsArg(node.arguments))) {
						const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
						const rel = path.relative(PACKAGE_ROOT, file);
						violations.push(`${rel}:${line + 1} (${fnName})`);
					}
				}

				ts.forEachChild(node, visit);
			};

			visit(sf);
		}

		expect(violations).toEqual([]);
	});
});

/** Contract test for issue #74: detached spawns on Windows open a new console
 *  window that windowsHide cannot suppress. src spawns must keep detached off
 *  win32 (agySpawnDetached) instead of hardcoding true. */
describe("win32 detached contract (issue #74)", () => {
	test("no src spawn hardcodes detached: true", () => {
		const files = collectTsFiles(path.join(PACKAGE_ROOT, "src"));
		const violations: string[] = [];

		for (const file of files) {
			const content = fs.readFileSync(file, "utf8");
			const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
			const importedNames = new Set<string>();
			const namespaceOrDefaultNames = new Set<string>();

			const visit = (node: ts.Node) => {
				if (
					ts.isImportDeclaration(node) &&
					!node.importClause?.isTypeOnly &&
					ts.isStringLiteral(node.moduleSpecifier) &&
					(node.moduleSpecifier.text === "node:child_process" || node.moduleSpecifier.text === "child_process")
				) {
					if (node.importClause?.name) namespaceOrDefaultNames.add(node.importClause.name.text);
					const bindings = node.importClause?.namedBindings;
					if (bindings && ts.isNamespaceImport(bindings)) namespaceOrDefaultNames.add(bindings.name.text);
					else if (bindings && ts.isNamedImports(bindings)) {
						for (const el of bindings.elements) {
							if (el.isTypeOnly) continue;
							const orig = el.propertyName?.text ?? el.name.text;
							if (CHILD_PROCESS_FNS.has(orig)) importedNames.add(el.name.text);
						}
					}
				}

				if (ts.isCallExpression(node)) {
					const fnName = resolveChildProcessCall(node.expression, importedNames, namespaceOrDefaultNames);
					const options = findOptionsArg(node.arguments);
					if (fnName && options) {
						for (const prop of options.properties) {
							if (
								ts.isPropertyAssignment(prop) &&
								(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
								prop.name.text === "detached" &&
								prop.initializer.kind === ts.SyntaxKind.TrueKeyword
							) {
								const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
								violations.push(`${path.relative(PACKAGE_ROOT, file)}:${line + 1} (${fnName})`);
							}
						}
					}
				}

				ts.forEachChild(node, visit);
			};

			visit(sf);
		}

		expect(violations).toEqual([]);
	});
});
