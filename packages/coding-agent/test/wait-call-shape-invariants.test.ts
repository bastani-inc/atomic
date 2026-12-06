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
	/** The IDs this tool's waits take: any ID for the shells, `history-N` for read and search. */
	readonly taskIdFormat: RegExp;
	/** An ID of another tool's task: it never turns a call of this tool into a wait. */
	readonly foreignId?: string;
}

const ABSENT = Symbol("absent");
const BOGUS_WAIT = { kind: "bogus" };
const UNKNOWN_KEY = "zzz";
const WAIT_KEYS: ReadonlySet<string> = new Set(["action", "id", "budgetMs"]);
const PREPARE_ERROR = /^Invalid (?:shell|read|search) (wait|call|command): /;
/** The task ID of the example wait an error shows, a JSON string that may hold escaped quotes. */
const EXAMPLE_WAIT = /\{ action: "wait", id: ("(?:[^"\\]|\\.)*")/;
const BUDGET_ONLY_ERROR = /^Invalid [^:\n]*wait: [^\n]*budgetMs: 50[^\n]*$/;
const EXHAUSTIVE_CHECK_TIMEOUT_MS = 120_000;
const cwd = process.cwd();
const bash = createBashToolDefinition(cwd);
const read = createReadToolDefinition(cwd);
const shellTask = { taskId: "task-1-0-2", taskIdFormat: /^[\s\S]+$/ };
const historyTask = { taskId: "history-3", taskIdFormat: /^history-\d+$/, foreignId: "task-1-0-2" };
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

/** The calls an error suggests, written as `tool({ key: value, ... })`, read back as arguments. */
function suggestedCalls(message: string, toolName: string): Args[] {
	return [...message.matchAll(new RegExp(`\\b${toolName}\\((\\{.*?\\})\\)`, "g"))].map(
		(match) => JSON.parse(match[1]!.replace(/([{,]\s*)([A-Za-z_$][\w$]*):/g, '$1"$2":')) as Args,
	);
}

function isValidBudget(value: unknown): boolean {
	return value === undefined || value === null || value === 50 || value === "50";
}

test(
	"bash, powershell, read and search run the call or the wait a call names, and refuse only unclear calls with every fix (#6971, #7188)",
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
				// An ID with a quote and a line break checks that errors echo it without breaking their one line.
				["id", [ABSENT, null, spec.taskId, "", "  ", 7, 'a"\nb', ...(spec.foreignId ? [spec.foreignId] : [])]],
				["budgetMs", [ABSENT, null, 50, "50", -1]],
				[requiredKey, [ABSENT, null, requiredValue, ""]],
				["wait", [ABSENT, null, { kind: "background" }, BOGUS_WAIT]],
				...(spec.callOnly ? [[spec.callOnly[0], [ABSENT, null, spec.callOnly[1]]] as const] : []),
				[UNKNOWN_KEY, [ABSENT, 1]],
			];
			for (const args of points(dimensions)) {
				const result = outcome(args);
				const present = (key: string) => Object.hasOwn(args, key) && args[key] !== null;
				const namesCall = args[requiredKey] === requiredValue;
				const idText = typeof args.id === "string" && args.id.trim() !== "" ? args.id : undefined;
				const namesTask = idText !== undefined && spec.taskIdFormat.test(idText.trim());
				const waitAction = !present("action") || args.action === "wait";
				// Stray wait fields a model that must fill every field sends: these are left out of a call, any other
				// value refuses it.
				const placeholderStrays =
					waitAction && (!present("id") || typeof args.id === "string") && isValidBudget(args.budgetMs);
				for (const key of Object.keys(args).filter((name) => args[name] === null)) {
					const omitted = Object.fromEntries(Object.entries(args).filter(([name]) => name !== key));
					if (!isDeepStrictEqual(outcome(omitted), result)) fail("NullEquivalence", args, key);
				}
				const reversed = outcome(Object.fromEntries(Object.entries(args).reverse()));
				if (reversed.ok !== result.ok || (result.ok && !isDeepStrictEqual(reversed, result))) {
					fail("OrderIndependence", args, reversed);
				}
				// A call that names its work and no task of this tool runs as that call, keeping its own fields.
				if (namesCall && !namesTask && placeholderStrays && args.wait !== BOGUS_WAIT && !present(UNKNOWN_KEY)) {
					const expected: Args = { [requiredKey]: requiredValue };
					if (present("wait")) expected.wait = args.wait;
					if (spec.callOnly && present(spec.callOnly[0])) expected[spec.callOnly[0]] = spec.callOnly[1];
					if (!result.ok || !isDeepStrictEqual(result.value, expected)) fail("CallRuns", args, result);
				}
				// A task ID with no call field waits, and so does action "wait" with a task of this tool, leaving out the
				// call's own fields.
				const asksWait = namesCall ? namesTask && args.action === "wait" : idText !== undefined && waitAction;
				if (asksWait && isValidBudget(args.budgetMs) && !present(UNKNOWN_KEY)) {
					const expected: Args = { action: "wait", id: idText };
					if (present("budgetMs")) expected.budgetMs = 50;
					if (!result.ok || !isDeepStrictEqual(result.value, expected)) fail("WaitRuns", args, result);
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
					if (!waitShape && !callShape) fail("ModeSoundness", args, value);
					if (namesCall && namesTask && args.action !== "wait") fail("AmbiguousRefused", args, value);
					if (namesCall && !namesTask && !placeholderStrays) fail("MalformedStrayRefused", args, value);
					if (!isDeepStrictEqual(outcome(value), result)) fail("Idempotence", args, outcome(value));
					continue;
				}
				const { message } = result;
				if (message.includes(`remove ${requiredKey}`)) fail("NeverRemovesTheWork", args, message);
				const exampleJson = EXAMPLE_WAIT.exec(message)?.[1];
				const example = exampleJson === undefined ? undefined : (JSON.parse(exampleJson) as string);
				if (
					(example !== undefined &&
						// The example wait is the call's own task ID, or the explained placeholder, never a made-up ID.
						(example === "TASK_ID" ? !message.includes("where TASK_ID is the task ID") : example !== idText)) ||
					(example !== undefined && !outcome({ action: "wait", id: example }).ok)
				) {
					fail("ExampleValidity", args, message);
				}
				const mode = PREPARE_ERROR.exec(message)?.[1];
				if (mode === undefined) continue;
				if (message.includes("\n")) fail("SingleLine", args, message);
				// Every call an error suggests is accepted as sent, so one corrected call succeeds.
				for (const suggestion of suggestedCalls(message, tool.name)) {
					if (!outcome(suggestion).ok) fail("SuggestionAccepted", args, { message, suggestion });
				}
				if (namesCall && namesTask && args.action !== "wait") {
					// Both corrected calls are shown, and each, sent as shown, is accepted as what it says.
					const call = Object.fromEntries(
						Object.entries(args).filter(
							([key, value]) => !WAIT_KEYS.has(key) && value !== null && value !== "" && key !== UNKNOWN_KEY,
						),
					);
					const wait = {
						action: "wait",
						id: idText,
						...(isValidBudget(args.budgetMs) && present("budgetMs") ? { budgetMs: args.budgetMs } : {}),
					};
					if (!message.includes(`leave out action, id and budgetMs: ${tool.name}({ ${requiredKey}: `)) {
						fail("AmbiguityShowsCall", args, message);
					}
					if (!message.includes(`send only: ${tool.name}({ action: "wait", id: ${JSON.stringify(idText)}`)) {
						fail("AmbiguityShowsWait", args, message);
					}
					if (args.wait !== BOGUS_WAIT && !outcome(call).ok) fail("AmbiguityCallRepairs", args, call);
					if (!outcome(wait).ok) fail("AmbiguityWaitRepairs", args, wait);
					continue;
				}
				const expected: string[] = [];
				let repair: Args;
				if (namesCall && !namesTask && !placeholderStrays) {
					// A malformed stray field refuses the call, naming the field and the call to send instead.
					if (present("action") && args.action !== "wait") expected.push('action must be "wait" or left out');
					if (present("id") && typeof args.id !== "string") expected.push("id must be a task ID string");
					if (!isValidBudget(args.budgetMs)) expected.push("budgetMs must be");
					expected.push(`leave out action, id and budgetMs: ${tool.name}({ ${requiredKey}: `);
					repair = Object.fromEntries(
						Object.entries(args).filter(
							([key, value]) =>
								!WAIT_KEYS.has(key) && key !== UNKNOWN_KEY && value !== null && value !== BOGUS_WAIT,
						),
					);
				} else if (mode === "wait") {
					if (example === undefined) fail("ExampleValidity", args, message);
					if (namesCall && !(namesTask && args.action === "wait")) fail("WaitErrorOnCall", args, message);
					if (present("action") && args.action !== "wait") expected.push('action must be "wait"');
					if (idText === undefined && typeof args.id !== "number") expected.push("id is required");
					if (typeof args.id === "number") expected.push("id must be");
					// A bad budget is named beside the other problems; alone, the budget error names its own fix.
					if (!isValidBudget(args.budgetMs) && (idText === undefined || !waitAction))
						expected.push("budgetMs must be");
					const onlyBadBudget = waitAction && idText !== undefined && !isValidBudget(args.budgetMs);
					if (onlyBadBudget && !BUDGET_ONLY_ERROR.test(message)) fail("BudgetOnlyCompat", args, message);
					repair = {
						action: "wait",
						id: idText ?? example,
						...(present("budgetMs") && isValidBudget(args.budgetMs) ? { budgetMs: args.budgetMs } : {}),
					};
				} else {
					if (example === undefined) fail("ExampleValidity", args, message);
					if (present(requiredKey) && args[requiredKey] !== "") fail("CallErrorOnCall", args, message);
					expected.push(`${requiredKey} is required`);
					if (args.wait === BOGUS_WAIT) expected.push("wait must be");
					repair = Object.fromEntries(
						Object.entries({ ...args, [requiredKey]: requiredValue }).filter(
							([key, value]) => !WAIT_KEYS.has(key) && key !== UNKNOWN_KEY && value !== BOGUS_WAIT,
						),
					);
				}
				const missing = expected.filter((phrase) => !message.includes(phrase));
				if (missing.length > 0) fail("DiagnosisCompleteness", args, { missing, message });
				if (!outcome(repair).ok) fail("OneShotRepair", args, { message, repair, after: outcome(repair) });
			}
		}
		assert.deepEqual(Object.fromEntries(failures), {});
	},
	EXHAUSTIVE_CHECK_TIMEOUT_MS,
);

test("read names the missing id of a wait and where else to wait (#6971)", () => {
	const result = outcomeOf(read, { action: "wait" });
	assert.ok(!result.ok);
	assert.match(result.message, /^Invalid read wait: id is required\. /);
	// A placeholder, explained in the error, never a real-looking task ID a model could copy (#7188).
	assert.match(result.message, /\{ action: "wait", id: "TASK_ID" \}[^\n]*where TASK_ID is the task ID it returned/);
	assert.match(result.message, /\bbash\b/);
	assert.match(result.message, /\bsubagent\b/);
	assert.equal(outcomeOf(read, { action: "wait", id: "history-3" }).ok, true);
});

test("bash waits for the task a call names and leaves out the call fields mixed into it (#6971, #7188)", () => {
	const cases: ReadonlyArray<readonly [Args, Args]> = [
		[
			{ action: "wait", id: "task-1-99-13", timeout: 120 },
			{ action: "wait", id: "task-1-99-13" },
		],
		[
			{ action: "wait", id: "task-1-197-15", timeout: 900, wait: { kind: "foreground", budgetMs: 1000 } },
			{ action: "wait", id: "task-1-197-15" },
		],
		[
			{ action: "wait", id: "task-1-238-2", budgetMs: 1000, cwd: "/tmp" },
			{ action: "wait", id: "task-1-238-2", budgetMs: 1000 },
		],
	];
	for (const [args, prepared] of cases) {
		assert.deepEqual(outcomeOf(bash, args), { ok: true, value: prepared }, JSON.stringify(args));
	}
});
