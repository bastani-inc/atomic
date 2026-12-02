// Builtin bundles also run against older hosts that only expose Type through the AI entry point.
import { Type } from "@bastani/atomic-ai";
import type { WaitPolicy } from "../tasks/contracts.js";

const WAIT_ACTION_KEYS: ReadonlySet<string> = new Set(["action", "id", "budgetMs"]);
const DECIMAL_BUDGET = /^\d+(?:\.\d+)?$/;
const BUDGET_FORMS = 'a finite non-negative number or a plain decimal string such as "50"';

export const waitBudgetSchema = {
	...Type.Number({ minimum: 0 }),
	description: `How long to wait, in milliseconds. Use ${BUDGET_FORMS}. Leave it out to wait the default time.`,
};

export const observationWaitSchema = {
	...Type.Unsafe<WaitPolicy>({
		type: "object",
		properties: {
			kind: { type: "string", enum: ["background", "foreground"] },
			budgetMs: { ...waitBudgetSchema, description: `${waitBudgetSchema.description} Only valid for foreground.` },
		},
		additionalProperties: false,
	}),
	description:
		'How long to wait for a result. Waiting never stops the work. Leave this out or use { kind: "foreground" } to wait the default time (usually 10 seconds). Use { kind: "background" } to return without waiting, or { budgetMs: 50 } to wait up to 50 milliseconds. A budget without kind means foreground.',
};

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeBudgetMs(value: unknown, invalid: () => Error): number | undefined {
	if (value == null) return undefined;
	const budgetMs = typeof value === "string" && DECIMAL_BUDGET.test(value) ? Number(value) : value;
	if (typeof budgetMs !== "number" || !Number.isFinite(budgetMs) || budgetMs < 0) throw invalid();
	return budgetMs;
}

/** Normalize the optional budget of an `action: "wait"` call. */
export function normalizeWaitActionBudget(
	value: unknown,
	errorLabel: string,
	exampleTaskId = "task-1",
): number | undefined {
	return normalizeBudgetMs(
		value,
		() =>
			new Error(
				`Invalid ${errorLabel}: use { action: "wait", id: "${exampleTaskId}", budgetMs: 50 } and pass ${BUDGET_FORMS} for budgetMs, or omit it.`,
			),
	);
}

/** Normalize an existing-task wait before model argument validation. */
export function prepareWaitActionBudget<T extends object>(args: T, errorLabel: string, exampleTaskId?: string): T {
	if (!("budgetMs" in args)) return args;
	const { budgetMs: rawBudgetMs, ...rest } = args;
	const budgetMs = normalizeWaitActionBudget(rawBudgetMs, errorLabel, exampleTaskId);
	return (budgetMs === undefined ? rest : { ...rest, budgetMs }) as T;
}

/**
 * Normalize an observation policy. Strict-schema providers may send `null` for omitted optional properties.
 * An explicit budget without a kind is a foreground observation; background never takes a budget.
 */
export function normalizeWaitPolicy(wait: unknown, errorLabel = "wait"): WaitPolicy | undefined {
	if (wait === undefined || wait === null) return undefined;
	const invalid = () =>
		new Error(
			`Invalid ${errorLabel}: omit it or use { kind: "background" }, { kind: "foreground" }, or { budgetMs: 50 }; budgetMs must be ${BUDGET_FORMS} and is only valid for foreground.`,
		);
	if (!isPlainObject(wait)) throw invalid();
	const kind = wait.kind ?? (Object.hasOwn(wait, "budgetMs") ? "foreground" : undefined);
	if (kind !== "background" && kind !== "foreground") throw invalid();
	for (const key of Object.keys(wait)) {
		if (key !== "kind" && key !== "budgetMs") throw invalid();
	}
	const budgetMs = normalizeBudgetMs(wait.budgetMs, invalid);
	if (budgetMs === undefined) return { kind };
	if (kind !== "foreground") throw invalid();
	return { kind, budgetMs };
}

/** Normalize an optional `wait` field before the tool's schema validator sees it. */
export function prepareObservationWait<T>(args: unknown, errorLabel: string): T {
	if (!isPlainObject(args) || !Object.hasOwn(args, "wait")) return args as T;
	const { wait: rawWait, ...rest } = args;
	const wait = normalizeWaitPolicy(rawWait, errorLabel);
	return (wait === undefined ? rest : { ...rest, wait }) as T;
}

export interface WaitActionSpec {
	/** Label used in the wait-mode error (`Invalid <waitLabel>: ...`). */
	readonly waitLabel: string;
	/** A task ID in the form this tool's waits take, shown in errors (`"task-1-0-2"`, `"history-3"`). */
	readonly exampleTaskId: string;
	/** What a wait observes, completing "to wait for ..." in errors. */
	readonly waitTarget: string;
	/** Where to wait for anything this tool's waits cannot observe. */
	readonly otherWaits: string;
}

export interface WaitableInputSpec extends WaitActionSpec {
	/** Required property for primary calls (for example `"command"`, `"path"`, `"pattern"`). */
	readonly requiredKey: string;
	/** Known optional properties for primary calls (including `"wait"`). */
	readonly optionalCallKeys: readonly string[];
	/** Label used in the call-mode error (`Invalid <callLabel>: ...`). */
	readonly callLabel: string;
	/** Label used when validating `wait` (`Invalid <waitPolicyLabel>: ...`). */
	readonly waitPolicyLabel: string;
}

const EXTRA_WAIT_KEYS_NOTE =
	"A wait takes only action, id and budgetMs, and budgetMs sets how long it waits; a new call leaves out action, id and budgetMs.";

function formatKey(key: string): string {
	return /^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key);
}

function listKeys(keys: readonly string[]): string {
	const names = keys.map(formatKey);
	return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function isValidWaitActionBudget(value: unknown): boolean {
	try {
		normalizeBudgetMs(value, () => new Error("invalid budgetMs"));
		return true;
	} catch {
		return false;
	}
}

function isValidWaitPolicy(wait: unknown): boolean {
	try {
		normalizeWaitPolicy(wait);
		return true;
	} catch {
		return false;
	}
}

function waitUsage(spec: WaitActionSpec): string {
	return `Use { action: "wait", id: "${spec.exampleTaskId}" } with an optional budgetMs in milliseconds to wait for ${spec.waitTarget}, passing the task ID it returned. ${spec.otherWaits}`;
}

function waitModeError(args: Record<string, unknown>, spec: WaitActionSpec): Error | undefined {
	const problems: string[] = [];
	if (args.action !== "wait") problems.push('action must be "wait"');
	if (!Object.hasOwn(args, "id")) problems.push("id is required");
	else if (typeof args.id !== "string") problems.push("id must be a task ID string");
	const extraKeys = Object.keys(args).filter((key) => !WAIT_ACTION_KEYS.has(key));
	if (extraKeys.length > 0) problems.push(`remove ${listKeys(extraKeys)}`);
	if (problems.length === 0) return undefined;
	if (!isValidWaitActionBudget(args.budgetMs)) problems.push(`budgetMs must be ${BUDGET_FORMS}`);
	const note = extraKeys.length > 0 ? ` ${EXTRA_WAIT_KEYS_NOTE}` : "";
	return new Error(`Invalid ${spec.waitLabel}: ${problems.join("; ")}.${note} ${waitUsage(spec)}`);
}

function callModeError(
	args: Record<string, unknown>,
	spec: WaitableInputSpec,
	knownKeys: ReadonlySet<string>,
): Error | undefined {
	const problems: string[] = [];
	const waitOnlyKeys = ["id", "budgetMs"].filter((key) => Object.hasOwn(args, key));
	if (waitOnlyKeys.length > 0) {
		problems.push(`${listKeys(waitOnlyKeys)} ${waitOnlyKeys.length === 1 ? "goes" : "go"} only with action: "wait"`);
	}
	if (!Object.hasOwn(args, spec.requiredKey)) problems.push(`${spec.requiredKey} is required`);
	if (problems.length === 0) return undefined;
	const unknownKeys = Object.keys(args).filter((key) => !knownKeys.has(key));
	if (unknownKeys.length > 0) problems.push(`remove ${listKeys(unknownKeys)}`);
	if (Object.hasOwn(args, "wait") && !isValidWaitPolicy(args.wait)) {
		problems.push('wait must be { kind: "background" }, { kind: "foreground" }, or { budgetMs: 50 }');
	}
	return new Error(
		`Invalid ${spec.callLabel}: ${problems.join("; ")}. Pass ${spec.requiredKey} to start a new call. ${waitUsage(spec)}`,
	);
}

/**
 * Prepares an `{ action: "wait", id, budgetMs? }` call of a tool whose other actions take other fields. `null` and
 * `undefined` fields count as omitted; any other field, a missing or non-string id, or an invalid budget is rejected
 * with an error that names every problem at once.
 */
export function prepareWaitAction<T extends object>(args: T, spec: WaitActionSpec): T {
	const present = Object.fromEntries(
		Object.entries(args).filter(([, value]) => value !== undefined && value !== null),
	);
	const error = waitModeError(present, spec);
	if (error) throw error;
	return prepareWaitActionBudget(present, spec.waitLabel, spec.exampleTaskId) as T;
}

/**
 * Prepares raw arguments for a tool that supports either a primary call (`requiredKey` + `optionalCallKeys`) or
 * observing an existing background task (`{ action: "wait", id, budgetMs? }`).
 *
 * Strips `null` and `undefined` values on known schema properties (and on `wait.budgetMs`) so strict-schema providers
 * that emit `null` for omitted optional properties work identically to callers that omit them, while still rejecting
 * unknown keys, mixed call/wait parameters, non-`"wait"` actions, missing/null required keys, and invalid budgets.
 * A rejection names every problem of the call at once, so one corrected call succeeds.
 */
export function prepareWaitableToolInput<T>(args: unknown, spec: WaitableInputSpec): T {
	if (!isPlainObject(args)) return args as T;
	const knownKeys = new Set<string>([spec.requiredKey, ...spec.optionalCallKeys, ...WAIT_ACTION_KEYS]);
	const cleaned: Record<string, unknown> = {};
	let changed = false;

	for (const [key, value] of Object.entries(args)) {
		if ((value === undefined || value === null) && knownKeys.has(key)) {
			changed = true;
			continue;
		}
		cleaned[key] = value;
	}

	if (Object.hasOwn(cleaned, "action")) {
		const error = waitModeError(cleaned, spec);
		if (error) throw error;
		return prepareWaitActionBudget(cleaned, spec.waitLabel, spec.exampleTaskId) as T;
	}
	const error = callModeError(cleaned, spec, knownKeys);
	if (error) throw error;
	return prepareObservationWait(changed ? cleaned : args, spec.waitPolicyLabel);
}
