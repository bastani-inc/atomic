import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { validateToolArguments } from "@bastani/atomic-ai";
import { test } from "vitest";
import type { ToolDefinition } from "../src/core/extensions/types.js";
import { createBashToolDefinition } from "../src/core/tools/bash.js";
import { createPowerShellToolDefinition } from "../src/core/tools/powershell.js";
import { createReadToolDefinition } from "../src/core/tools/read.js";
import { createSearchToolDefinition } from "../src/core/tools/search.js";

type Args = Record<string, unknown>;
type Outcome = { readonly ok: true; readonly value: Args } | { readonly ok: false; readonly message: string };
type Dimension = readonly [key: string, values: readonly unknown[]];

interface WaitableTool {
	readonly tool: ToolDefinition;
	readonly required: readonly [key: string, value: unknown];
	readonly callOnly?: readonly [key: string, value: unknown];
	readonly taskId: string;
	readonly taskIdFormat: RegExp;
}

const ABSENT = Symbol("absent");
const BOGUS_WAIT = { kind: "bogus" };
const UNKNOWN_KEY = "zzz";
const WAIT_KEYS: ReadonlySet<string> = new Set(["action", "id", "budgetMs"]);
const PREPARE_ERROR = /^Invalid (?:shell|read|search) (wait|call|command): /;
const EXAMPLE_WAIT = /\{ action: "wait", id: "([^"]*)"/;
const BUDGET_ONLY_ERROR = /^Invalid [^:\n]*wait: [^\n]*budgetMs: 50[^\n]*$/;
const EXHAUSTIVE_CHECK_TIMEOUT_MS = 120_000;
const cwd = process.cwd();
const bash = createBashToolDefinition(cwd);
const read = createReadToolDefinition(cwd);
const shellTask = { taskId: "task-1-0-2", taskIdFormat: /^task-\d/ };
const historyTask = { taskId: "history-3", taskIdFormat: /^history-\d+$/ };
const waitableTools: readonly WaitableTool[] = [
	{ tool: bash, required: ["command", "true"], callOnly: ["timeout", 5], ...shellTask },
	{
		tool: createPowerShellToolDefinition(cwd),
		required: ["command", "Write-Output ok"],
		callOnly: ["timeout", 5],
		...shellTask,
	},
	{ tool: read, required: ["path", "history://sessions"], ...historyTask },
	{ tool: createSearchToolDefinition(cwd), required: ["pattern", "x"], callOnly: ["i", true], ...historyTask },
];

function outcomeOf(tool: ToolDefinition, args: Args): Outcome {
	assert.ok(tool.prepareArguments);
	try {
		const prepared = tool.prepareArguments(structuredClone(args)) as Args;
		return {
			ok: true,
			value: validateToolArguments(tool, {
				type: "toolCall",
				id: "invariants",
				name: tool.name,
				arguments: prepared,
			}),
		};
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}

function rejection(tool: ToolDefinition, args: Args): string {
	const result = outcomeOf(tool, args);
	assert.ok(!result.ok, JSON.stringify(args));
	return result.message;
}

function* points(dimensions: readonly Dimension[]): Generator<Args> {
	const [first, ...rest] = dimensions;
	if (first === undefined) {
		yield {};
		return;
	}
	for (const tail of points(rest)) {
		for (const value of first[1]) yield value === ABSENT ? tail : { [first[0]]: value, ...tail };
	}
}

function removedKeys(message: string): string[] {
	return /\bremove ([^;.]+)[;.]/.exec(message)?.[1].split(/, | and /) ?? [];
}

function isValidBudget(value: unknown): boolean {
	return value === undefined || value === null || value === 50 || value === "50";
}

test(
	"bash, powershell, read and search keep every call-shape invariant over the finite argument quotient (#6971)",
	() => {
		const failures = new Map<string, { count: number; first: string }>();
		for (const spec of waitableTools) {
			const { tool } = spec;
			const [requiredKey, requiredValue] = spec.required;
			const cache = new Map<string, Outcome>();
			const outcome = (args: Args): Outcome => {
				const key = JSON.stringify(args);
				const cached = cache.get(key) ?? outcomeOf(tool, args);
				cache.set(key, cached);
				return cached;
			};
			const fail = (invariant: string, args: Args, detail: unknown) => {
				const name = `${tool.name} ${invariant}`;
				const first = failures.get(name)?.first ?? `${JSON.stringify(args)} -> ${JSON.stringify(detail)}`;
				failures.set(name, { count: (failures.get(name)?.count ?? 0) + 1, first });
			};
			const dimensions: Dimension[] = [
				["action", [ABSENT, null, "wait", "other"]],
				["id", [ABSENT, null, spec.taskId, "", 7]],
				["budgetMs", [ABSENT, null, 50, "50", -1]],
				[requiredKey, [ABSENT, null, requiredValue]],
				["wait", [ABSENT, null, { kind: "background" }, BOGUS_WAIT]],
				...(spec.callOnly ? [[spec.callOnly[0], [ABSENT, null, spec.callOnly[1]]] as const] : []),
				[UNKNOWN_KEY, [ABSENT, 1]],
			];
			for (const args of points(dimensions)) {
				const result = outcome(args);
				const present = (key: string) => Object.hasOwn(args, key) && args[key] !== null;
				for (const key of Object.keys(args).filter((name) => args[name] === null)) {
					const omitted = Object.fromEntries(Object.entries(args).filter(([name]) => name !== key));
					if (!isDeepStrictEqual(outcome(omitted), result)) fail("I1 NullEquivalence", args, key);
				}
				const reversed = outcome(Object.fromEntries(Object.entries(args).reverse()));
				if (reversed.ok !== result.ok || (result.ok && !isDeepStrictEqual(reversed, result))) {
					fail("I8 OrderIndependence", args, reversed);
				}
				if (result.ok) {
					const { value } = result;
					const waitShape =
						value.action === "wait" &&
						typeof value.id === "string" &&
						Object.keys(value).every((key) => WAIT_KEYS.has(key)) &&
						(value.budgetMs === undefined ||
							(typeof value.budgetMs === "number" && Number.isFinite(value.budgetMs) && value.budgetMs >= 0));
					const callShape =
						value.action === undefined &&
						Object.hasOwn(value, requiredKey) &&
						!("id" in value) &&
						!("budgetMs" in value);
					if (!waitShape && !callShape) fail("I2 ModeSoundness", args, value);
					if (!isDeepStrictEqual(outcome(value), result)) fail("I3 Idempotence", args, outcome(value));
					continue;
				}
				const { message } = result;
				const example = EXAMPLE_WAIT.exec(message)?.[1];
				if (
					example !== undefined &&
					(!spec.taskIdFormat.test(example) || !outcome({ action: "wait", id: example }).ok)
				) {
					fail("I6 ExampleValidity", args, message);
				}
				const mode = PREPARE_ERROR.exec(message)?.[1];
				if (mode === undefined) continue;
				if (message.includes("\n")) fail("I7 SingleLine", args, message);
				if (example === undefined) fail("I6 ExampleValidity", args, message);
				const expected: string[] = [];
				let repair: Args;
				if (present("action")) {
					if (mode !== "wait") fail("I4 DiagnosisCompleteness (mode label)", args, message);
					const extraKeys = Object.keys(args).filter((key) => present(key) && !WAIT_KEYS.has(key));
					if (!isDeepStrictEqual(new Set(removedKeys(message)), new Set(extraKeys))) {
						fail("I5 RemoveClauseExactness", args, message);
					}
					if (args.action !== "wait") expected.push('action must be "wait"');
					if (!present("id")) expected.push("id is required");
					else if (typeof args.id !== "string") expected.push("id must be");
					if (!isValidBudget(args.budgetMs)) expected.push("budgetMs");
					const onlyBadBudget = args.action === "wait" && typeof args.id === "string" && extraKeys.length === 0;
					if (onlyBadBudget && !BUDGET_ONLY_ERROR.test(message)) fail("I9 BudgetOnlyCompat", args, message);
					repair = {
						action: "wait",
						id: typeof args.id === "string" ? args.id : example,
						...(present("budgetMs") && isValidBudget(args.budgetMs) ? { budgetMs: args.budgetMs } : {}),
					};
				} else {
					if (mode === "wait") fail("I4 DiagnosisCompleteness (mode label)", args, message);
					if (!isDeepStrictEqual(removedKeys(message), present(UNKNOWN_KEY) ? [UNKNOWN_KEY] : [])) {
						fail("I5 RemoveClauseExactness", args, message);
					}
					const waitOnlyKeys = ["id", "budgetMs"].filter(present);
					if (waitOnlyKeys.length > 0) {
						expected.push(`${waitOnlyKeys.join(" and ")} ${waitOnlyKeys.length === 1 ? "goes" : "go"} only with`);
					}
					if (!present(requiredKey)) expected.push(`${requiredKey} is required`);
					if (args.wait === BOGUS_WAIT) expected.push("wait must be");
					repair = Object.fromEntries(
						Object.entries({ ...args, [requiredKey]: requiredValue }).filter(
							([key, value]) =>
								!WAIT_KEYS.has(key) && !removedKeys(message).includes(key) && value !== BOGUS_WAIT,
						),
					);
				}
				const missing = expected.filter((phrase) => !message.includes(phrase));
				if (missing.length > 0) fail("I4 DiagnosisCompleteness", args, { missing, message });
				if (!outcome(repair).ok) fail("I10 OneShotRepair", args, { message, repair, after: outcome(repair) });
			}
		}
		assert.deepEqual(Object.fromEntries(failures), {});
	},
	EXHAUSTIVE_CHECK_TIMEOUT_MS,
);

test("read names the missing id of a wait and where else to wait (#6971)", () => {
	const message = rejection(read, { action: "wait" });
	assert.match(message, /^Invalid read wait: id is required\. /);
	assert.match(message, /\{ action: "wait", id: "history-3" \}/);
	assert.match(message, /\bbash\b/);
	assert.match(message, /\bsubagent\b/);
	assert.equal(outcomeOf(read, { action: "wait", id: "history-3" }).ok, true);
});

test("bash names exactly the call fields mixed into a wait, and the corrected wait passes (#6971)", () => {
	const cases: ReadonlyArray<readonly [Args, string, Args]> = [
		[{ action: "wait", id: "task-1-99-13", timeout: 120 }, "remove timeout.", { action: "wait", id: "task-1-99-13" }],
		[
			{ action: "wait", id: "task-1-197-15", timeout: 900, wait: { kind: "foreground", budgetMs: 1000 } },
			"remove timeout and wait.",
			{ action: "wait", id: "task-1-197-15", budgetMs: 1000 },
		],
		[
			{ action: "wait", id: "task-1-238-2", budgetMs: 1000, cwd: "/tmp" },
			"remove cwd.",
			{ action: "wait", id: "task-1-238-2", budgetMs: 1000 },
		],
	];
	for (const [args, clause, corrected] of cases) {
		assert.ok(rejection(bash, args).startsWith(`Invalid shell wait: ${clause} `), JSON.stringify(args));
		assert.deepEqual(outcomeOf(bash, corrected), { ok: true, value: corrected });
	}
});
