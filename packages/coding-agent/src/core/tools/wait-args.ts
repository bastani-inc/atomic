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
export function normalizeWaitActionBudget(value: unknown, errorLabel: string): number | undefined {
	return normalizeBudgetMs(
		value,
		() =>
			new Error(
				`Invalid ${errorLabel}: use { action: "wait", id: "task-1", budgetMs: 50 } and pass ${BUDGET_FORMS} for budgetMs, or omit it.`,
			),
	);
}

/** Normalize an existing-task wait before model argument validation. */
export function prepareWaitActionBudget<T extends object>(args: T, errorLabel: string): T {
	if (!("budgetMs" in args)) return args;
	const { budgetMs: rawBudgetMs, ...rest } = args;
	const budgetMs = normalizeWaitActionBudget(rawBudgetMs, errorLabel);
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

export interface WaitableInputSpec {
	/** Required property for primary calls (for example `"command"`, `"path"`, `"pattern"`). */
	readonly requiredKey: string;
	/** Known optional properties for primary calls (including `"wait"`). */
	readonly optionalCallKeys: readonly string[];
	/** Label used in the wait-mode error (`Invalid <waitLabel>: ...`). */
	readonly waitLabel: string;
	/** Label used in the call-mode error (`Invalid <callLabel>: ...`). */
	readonly callLabel: string;
	/** Label used when validating `wait` (`Invalid <waitPolicyLabel>: ...`). */
	readonly waitPolicyLabel: string;
}

/**
 * Prepares raw arguments for a tool that supports either a primary call (`requiredKey` + `optionalCallKeys`) or
 * observing an existing background task (`{ action: "wait", id, budgetMs? }`).
 *
 * Strips `null` and `undefined` values on known schema properties (and on `wait.budgetMs`) so strict-schema providers
 * that emit `null` for omitted optional properties work identically to callers that omit them, while still rejecting
 * unknown keys, mixed call/wait parameters, non-`"wait"` actions, missing/null required keys, and invalid budgets.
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

	const has = (key: string) => Object.hasOwn(cleaned, key);
	if (has("action")) {
		if (
			cleaned.action !== "wait" ||
			typeof cleaned.id !== "string" ||
			Object.keys(cleaned).some((key) => !WAIT_ACTION_KEYS.has(key))
		) {
			throw new Error(`Invalid ${spec.waitLabel}: use { action: "wait", id: "task-1" } with an optional budgetMs.`);
		}
		return prepareWaitActionBudget(cleaned, spec.waitLabel) as T;
	}
	if (!has(spec.requiredKey) || has("id") || has("budgetMs")) {
		throw new Error(
			`Invalid ${spec.callLabel}: ${spec.requiredKey} is required; id and budgetMs require action wait`,
		);
	}
	return prepareObservationWait(changed ? cleaned : args, spec.waitPolicyLabel);
}
