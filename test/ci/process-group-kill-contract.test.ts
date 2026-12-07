import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { type Node, traverse } from "@babel/types";
import { test } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const SCAN_DIRS = ["packages", "scripts", "test"] as const;
const SKIP_DIRS = new Set(["node_modules", "dist", "binaries", ".git"]);
const CODE_EXT = /\.(?:[cm]?[jt]sx?)$/u;

/** The sole modules allowed to invoke raw `process.kill` with a negative or zero PID. */
const GUARD_MODULES = new Set([
	"packages/coding-agent/src/utils/process-group-signal.ts",
	"packages/intercom/broker/process-group-signal.ts",
]);
const SHELL_MODULE = "packages/coding-agent/src/utils/shell.ts";

function toPosix(path: string): string {
	return path.replaceAll("\\", "/");
}

function walkCodeFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (SKIP_DIRS.has(entry.name)) continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			walkCodeFiles(full, out);
		} else if (entry.isFile() && CODE_EXT.test(entry.name) && !entry.name.endsWith(".d.ts")) {
			out.push(full);
		}
	}
	return out;
}

function unwrapExpression(node: Node): Node {
	let current = node;
	for (;;) {
		if (
			current.type === "TSAsExpression" ||
			current.type === "TSTypeAssertion" ||
			current.type === "TSNonNullExpression" ||
			current.type === "TSSatisfiesExpression" ||
			current.type === "ParenthesizedExpression"
		) {
			current = current.expression;
			continue;
		}
		return current;
	}
}

function memberPropertyName(node: Node, computed: boolean): string | undefined {
	if (!computed && node.type === "Identifier") return node.name;
	if (computed && node.type === "StringLiteral") return node.value;
	return undefined;
}

function isMemberLike(node: Node): node is Extract<Node, { type: "MemberExpression" | "OptionalMemberExpression" }> {
	return node.type === "MemberExpression" || node.type === "OptionalMemberExpression";
}

function isCallLike(node: Node): node is Extract<Node, { type: "CallExpression" | "OptionalCallExpression" }> {
	return node.type === "CallExpression" || node.type === "OptionalCallExpression";
}

function isProcessReference(node: Node, processAliases: ReadonlySet<string>): boolean {
	const unwrapped = unwrapExpression(node);
	if (unwrapped.type === "Identifier") {
		return unwrapped.name === "process" || processAliases.has(unwrapped.name);
	}
	if (isMemberLike(unwrapped)) {
		const obj = unwrapExpression(unwrapped.object);
		const prop = memberPropertyName(unwrapped.property, unwrapped.computed);
		return prop === "process" && obj.type === "Identifier" && (obj.name === "globalThis" || obj.name === "global");
	}
	return false;
}

function isProcessKillExpression(
	node: Node,
	processAliases: ReadonlySet<string>,
	killAliases: ReadonlySet<string>,
): boolean {
	const unwrapped = unwrapExpression(node);
	if (unwrapped.type === "Identifier") return killAliases.has(unwrapped.name);
	if (isMemberLike(unwrapped)) {
		const prop = memberPropertyName(unwrapped.property, unwrapped.computed);
		return prop === "kill" && isProcessReference(unwrapped.object, processAliases);
	}
	if (isCallLike(unwrapped)) {
		const callee = unwrapExpression(unwrapped.callee);
		if (
			isMemberLike(callee) &&
			memberPropertyName(callee.property, callee.computed) === "bind" &&
			isProcessKillExpression(callee.object, processAliases, killAliases)
		) {
			return true;
		}
	}
	return false;
}

function isNegativeOneLiteral(node: Node): boolean {
	const unwrapped = unwrapExpression(node);
	return (
		unwrapped.type === "UnaryExpression" &&
		unwrapped.operator === "-" &&
		unwrapExpression(unwrapped.argument).type === "NumericLiteral" &&
		(unwrapExpression(unwrapped.argument) as { value: number }).value === 1
	);
}

function unsafePidReason(node: Node, negatedVars: ReadonlySet<string>): string | undefined {
	const unwrapped = unwrapExpression(node);
	if (unwrapped.type === "UnaryExpression" && unwrapped.operator === "-") {
		return "negative PID expression";
	}
	if (unwrapped.type === "NumericLiteral" && unwrapped.value <= 1) {
		return `non-positive or PID-1 literal (${unwrapped.value})`;
	}
	if (unwrapped.type === "Identifier") {
		if (unwrapped.name === "NaN") return "NaN PID";
		if (negatedVars.has(unwrapped.name)) return `negated PID binding (${unwrapped.name})`;
	}
	if (
		isMemberLike(unwrapped) &&
		unwrapExpression(unwrapped.object).type === "Identifier" &&
		(unwrapExpression(unwrapped.object) as { name: string }).name === "Number" &&
		memberPropertyName(unwrapped.property, unwrapped.computed) === "NaN"
	) {
		return "Number.NaN PID";
	}
	if (unwrapped.type === "ConditionalExpression") {
		return unsafePidReason(unwrapped.consequent, negatedVars) ?? unsafePidReason(unwrapped.alternate, negatedVars);
	}
	if (unwrapped.type === "LogicalExpression") {
		return unsafePidReason(unwrapped.left, negatedVars) ?? unsafePidReason(unwrapped.right, negatedVars);
	}
	if (
		unwrapped.type === "BinaryExpression" &&
		unwrapped.operator === "*" &&
		(isNegativeOneLiteral(unwrapped.left) || isNegativeOneLiteral(unwrapped.right))
	) {
		return "arithmetic-negated PID expression";
	}
	return undefined;
}

function extractPidArgFromKillCall(
	call: Extract<Node, { type: "CallExpression" | "OptionalCallExpression" }>,
	processAliases: ReadonlySet<string>,
	killAliases: ReadonlySet<string>,
): Node | undefined {
	const callee = unwrapExpression(call.callee);
	if (isProcessKillExpression(callee, processAliases, killAliases)) {
		return call.arguments[0];
	}
	if (isMemberLike(callee)) {
		const prop = memberPropertyName(callee.property, callee.computed);
		if (prop === "call" && isProcessKillExpression(callee.object, processAliases, killAliases)) {
			return call.arguments[1];
		}
		if (prop === "apply" && isProcessKillExpression(callee.object, processAliases, killAliases)) {
			const argsList = call.arguments[1] ? unwrapExpression(call.arguments[1]) : undefined;
			if (
				argsList?.type === "ArrayExpression" &&
				argsList.elements[0] &&
				argsList.elements[0].type !== "SpreadElement"
			) {
				return argsList.elements[0];
			}
		}
		if (
			prop === "apply" &&
			unwrapExpression(callee.object).type === "Identifier" &&
			(unwrapExpression(callee.object) as { name: string }).name === "Reflect" &&
			call.arguments[0] &&
			isProcessKillExpression(call.arguments[0], processAliases, killAliases)
		) {
			const argsList = call.arguments[2] ? unwrapExpression(call.arguments[2]) : undefined;
			if (
				argsList?.type === "ArrayExpression" &&
				argsList.elements[0] &&
				argsList.elements[0].type !== "SpreadElement"
			) {
				return argsList.elements[0];
			}
		}
	}
	return undefined;
}

function findUnguardedProcessKillCalls(file: string, source: string): string[] {
	const ast = parse(source, {
		sourceType: "unambiguous",
		plugins: /\.[jt]sx$/u.test(file) ? ["typescript", "jsx"] : ["typescript"],
	});
	const processAliases = new Set<string>();
	const killAliases = new Set<string>();
	const negatedVars = new Set<string>();

	traverse(ast, {
		enter(node) {
			if (
				node.type === "ImportDeclaration" &&
				node.importKind !== "type" &&
				(node.source.value === "process" || node.source.value === "node:process")
			) {
				for (const spec of node.specifiers) {
					if (spec.type === "ImportDefaultSpecifier" || spec.type === "ImportNamespaceSpecifier") {
						processAliases.add(spec.local.name);
					} else if (
						spec.type === "ImportSpecifier" &&
						spec.importKind !== "type" &&
						((spec.imported.type === "Identifier" && spec.imported.name === "kill") ||
							(spec.imported.type === "StringLiteral" && spec.imported.value === "kill"))
					) {
						killAliases.add(spec.local.name);
					}
				}
				return;
			}
			if (node.type !== "VariableDeclarator" || !node.init) return;
			if (node.id.type === "Identifier") {
				if (isProcessReference(node.init, processAliases)) {
					processAliases.add(node.id.name);
				} else if (isProcessKillExpression(node.init, processAliases, killAliases)) {
					killAliases.add(node.id.name);
				} else if (unsafePidReason(node.init, negatedVars) === "negative PID expression") {
					negatedVars.add(node.id.name);
				}
			} else if (node.id.type === "ObjectPattern" && isProcessReference(node.init, processAliases)) {
				for (const prop of node.id.properties) {
					if (prop.type !== "ObjectProperty") continue;
					const key = memberPropertyName(prop.key, prop.computed);
					if (key === "kill" && prop.value.type === "Identifier") {
						killAliases.add(prop.value.name);
					}
				}
			}
		},
	});

	const violations: string[] = [];
	traverse(ast, {
		enter(node) {
			if (!isCallLike(node)) return;
			const pidArg = extractPidArgFromKillCall(node, processAliases, killAliases);
			if (!pidArg) return;
			const reason = unsafePidReason(pidArg, negatedVars);
			if (reason !== undefined) {
				violations.push(`${file}:${node.loc?.start.line ?? 1}: raw process.kill with ${reason}`);
			}
		},
	});
	return violations;
}

/**
 * Verify that `PARENT_GUARDIAN_SOURCE` inside `packages/coding-agent/src/utils/shell.ts` (an eval Worker script
 * that cannot import modules) guards every negative-PID `process.kill` call inside `killTracked` and `killSelf`.
 */
function verifyParentGuardianSource(shellSource: string): string[] {
	const ast = parse(shellSource, { sourceType: "module", plugins: ["typescript"] });
	let guardianText: string | undefined;
	traverse(ast, {
		enter(node) {
			if (
				node.type === "VariableDeclarator" &&
				node.id.type === "Identifier" &&
				node.id.name === "PARENT_GUARDIAN_SOURCE" &&
				node.init?.type === "TemplateLiteral"
			) {
				const allowedOnlyEvalBuiltin = node.init.expressions.every(
					(expr) => expr.type === "Identifier" && expr.name === "EVAL_WORKER_BUILTIN",
				);
				if (allowedOnlyEvalBuiltin) {
					guardianText = node.init.quasis.map((q) => q.value.cooked ?? "").join("\n");
				}
			}
		},
	});
	if (guardianText === undefined) {
		return [`${SHELL_MODULE}: could not extract PARENT_GUARDIAN_SOURCE template literal`];
	}

	const guardianAst = parse(guardianText, { sourceType: "script" });
	const violations: string[] = [];
	const allowedFunctions = new Set(["killTracked", "killSelf"]);
	let killTrackedFn: Extract<Node, { type: "FunctionDeclaration" }> | undefined;
	let killSelfFn: Extract<Node, { type: "FunctionDeclaration" }> | undefined;

	traverse(guardianAst, {
		enter(node, ancestors) {
			if (node.type === "FunctionDeclaration" && node.id?.type === "Identifier") {
				if (node.id.name === "killTracked") killTrackedFn = node;
				if (node.id.name === "killSelf") killSelfFn = node;
			}
			if (!isCallLike(node)) return;
			const pidArg = extractPidArgFromKillCall(node, new Set(), new Set());
			if (!pidArg) return;
			const reason = unsafePidReason(pidArg, new Set());
			if (reason === undefined) return;

			const enclosingFn = [...ancestors]
				.reverse()
				.map((a) => a.node)
				.find((n) => n.type === "FunctionDeclaration" && n.id?.type === "Identifier");
			const fnName =
				enclosingFn && enclosingFn.type === "FunctionDeclaration" && enclosingFn.id
					? enclosingFn.id.name
					: undefined;
			if (fnName === undefined || !allowedFunctions.has(fnName)) {
				violations.push(
					`${SHELL_MODULE} (PARENT_GUARDIAN_SOURCE:${node.loc?.start.line ?? 1}): raw process.kill with ${reason} outside killTracked/killSelf`,
				);
			}
		},
	});

	// Verify structurally (from parsed AST, immune to comments) that killTracked starts with an early-return guard
	// and killSelf wraps its negative-pid kill inside a positive >1 int32 guard.
	const firstKillTrackedStmt = killTrackedFn?.body.body[0];
	const killTrackedGuardSource =
		firstKillTrackedStmt?.type === "IfStatement" &&
		firstKillTrackedStmt.consequent.type === "ReturnStatement" &&
		firstKillTrackedStmt.test.start != null &&
		firstKillTrackedStmt.test.end != null
			? guardianText.slice(firstKillTrackedStmt.test.start, firstKillTrackedStmt.test.end)
			: "";
	if (
		!killTrackedGuardSource.includes("Number.isInteger(pid)") ||
		!killTrackedGuardSource.includes("pid <= 1") ||
		!killTrackedGuardSource.includes("0x7fffffff") ||
		!killTrackedGuardSource.includes("pid === process.pid")
	) {
		violations.push(
			`${SHELL_MODULE}: PARENT_GUARDIAN_SOURCE killTracked must begin with an early-return pgid/int32/self guard`,
		);
	}

	const lastKillSelfStmt = killSelfFn?.body.body.at(-1);
	const killSelfGuardSource =
		lastKillSelfStmt?.type === "IfStatement" &&
		lastKillSelfStmt.test.start != null &&
		lastKillSelfStmt.test.end != null
			? guardianText.slice(lastKillSelfStmt.test.start, lastKillSelfStmt.test.end)
			: "";
	if (
		!killSelfGuardSource.includes("Number.isInteger(process.pid)") ||
		!killSelfGuardSource.includes("process.pid > 1") ||
		!killSelfGuardSource.includes("0x7fffffff")
	) {
		violations.push(
			`${SHELL_MODULE}: PARENT_GUARDIAN_SOURCE killSelf must guard its negative-pid kill with process.pid > 1 and 0x7fffffff`,
		);
	}
	return violations;
}

test("no code outside the guarded process-group helpers calls process.kill with a negative or <=1 PID", () => {
	const files = SCAN_DIRS.flatMap((dir) => walkCodeFiles(join(root, dir)));
	assert.ok(files.length > 500, `expected to scan repository files, found only ${files.length}`);

	const violations: string[] = [];
	for (const full of files) {
		const rel = toPosix(relative(root, full));
		if (GUARD_MODULES.has(rel)) continue;
		const source = readFileSync(full, "utf8");
		// Skip files that cannot possibly reference `kill` (fast path).
		if (!source.includes("kill")) continue;
		violations.push(...findUnguardedProcessKillCalls(rel, source));
		if (rel === SHELL_MODULE) {
			violations.push(...verifyParentGuardianSource(source));
		}
	}

	assert.deepEqual(violations, [], violations.join("\n"));
});

test("process-group kill contract catches all bypass patterns and allows positive single-PID calls", () => {
	const mustReject: Array<{ readonly label: string; readonly code: string }> = [
		{ label: "unary minus identifier", code: 'process.kill(-pid, "SIGKILL");' },
		{ label: "unary minus TS cast", code: 'process.kill(-(child.pid as number), "SIGINT");' },
		{ label: "negative one literal", code: 'process.kill(-1, "SIGTERM");' },
		{ label: "zero literal", code: 'process.kill(0, "SIGTERM");' },
		{ label: "one literal", code: 'process.kill(1, "SIGTERM");' },
		{ label: "NaN identifier", code: 'process.kill(NaN, "SIGTERM");' },
		{ label: "conditional negative branch", code: 'process.kill(group ? -pid : pid, "SIGKILL");' },
		{ label: "computed bracket kill", code: 'process["kill"](-pid, "SIGKILL");' },
		{ label: "optional chaining member", code: 'process?.kill(-pid, "SIGKILL");' },
		{ label: "optional chaining call", code: 'process.kill?.(-pid, "SIGKILL");' },
		{ label: "globalThis.process.kill", code: 'globalThis.process.kill(-pid, "SIGKILL");' },
		{ label: "node:process default import", code: 'import proc from "node:process"; proc.kill(-pid, "SIGKILL");' },
		{ label: "node:process named kill import", code: 'import { kill } from "node:process"; kill(-pid, "SIGKILL");' },
		{ label: "aliased process.kill", code: 'const k = process.kill; k(-pid, "SIGKILL");' },
		{ label: "bound process.kill", code: 'const k = process.kill.bind(process); k(-pid, "SIGKILL");' },
		{ label: "destructured kill from process", code: 'const { kill } = process; kill(-pid, "SIGKILL");' },
		{ label: "pre-negated variable", code: 'const pgid = -pid; process.kill(pgid, "SIGKILL");' },
		{ label: "process.kill.call", code: 'process.kill.call(process, -pid, "SIGKILL");' },
		{ label: "process.kill.apply", code: 'process.kill.apply(process, [-pid, "SIGKILL"]);' },
		{ label: "Reflect.apply", code: 'Reflect.apply(process.kill, process, [-pid, "SIGKILL"]);' },
		{ label: "arithmetic negation", code: 'process.kill(pid * -1, "SIGKILL");' },
	];

	for (const testCase of mustReject) {
		const hits = findUnguardedProcessKillCalls("fixture.ts", testCase.code);
		assert.ok(hits.length > 0, `expected contract to reject "${testCase.label}": ${testCase.code}`);
	}

	const mustAllow = [
		"process.kill(pid, 0);",
		'process.kill(process.pid, "SIGKILL");',
		'child.kill("SIGKILL");',
		'signalProcessGroup(child.pid, "SIGKILL");',
	];
	for (const code of mustAllow) {
		assert.deepEqual(findUnguardedProcessKillCalls("fixture.ts", code), [], `unexpected violation for: ${code}`);
	}
});
