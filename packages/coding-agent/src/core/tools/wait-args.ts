// Builtin bundles also run against older hosts that only expose Type through the AI entry point.
import { Type } from "@bastani/atomic-ai";
import type { WaitPolicy } from "../tasks/contracts.js";

const WAIT_ACTION_KEYS: ReadonlySet<string> = new Set(["action", "id", "budgetMs"]);
const DECIMAL_BUDGET = /^\d+(?:\.\d+)?$/;
const BUDGET_FORMS = 'a finite non-negative number or a plain decimal string such as "50"';

export const waitBudgetSchema = {
	...Type.Number({ minimum: 0 }),
	description: "How long to wait, in milliseconds, such as 5000. Leave it out to wait the default time.",
};

/**
 * A tool's `wait` field. Built with `Type.Unsafe`, so `Type.Optional(observationWaitSchema)` keeps TypeBox's optional
 * marker out of the JSON sent to providers. A copy with another description needs `Type.Unsafe` again.
 */
export const observationWaitSchema = Object.assign(
	Type.Unsafe<WaitPolicy>({
		type: "object",
		properties: {
			kind: { type: "string", enum: ["background", "foreground"] },
			budgetMs: {
				...waitBudgetSchema,
				description: `${waitBudgetSchema.description} Only for foreground; with background, leave it out or use 0.`,
			},
		},
		additionalProperties: false,
	}),
	{
		description:
			'How long to wait for a result. Waiting never stops the work, and a message for this session ends the wait at once. Leave this out or use { kind: "foreground" } to wait the default time (usually 10 seconds). Use { kind: "background" } to return without waiting, or { budgetMs: 50 } to wait up to 50 milliseconds. A budget without kind means foreground.',
	},
);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeBudgetMs(value: unknown, invalid: () => Error): number | undefined {
	if (value == null) return undefined;
	const budgetMs = typeof value === "string" && DECIMAL_BUDGET.test(value) ? Number(value) : value;
	if (typeof budgetMs !== "number" || !Number.isFinite(budgetMs) || budgetMs < 0) throw invalid();
	return budgetMs;
}

/**
 * The placeholder errors and tool text show for a task ID, so a model never copies a real-looking one. Each error that
 * shows it says it stands for the task ID the earlier call returned.
 */
export const TASK_ID_PLACEHOLDER = "TASK_ID";

const HISTORY_TASK_ID = /^history-\d+$/;

/** Whether an ID has the form of a background `history://` read or search task: `history-` and a number. */
export function isHistoryTaskId(id: string): boolean {
	return HISTORY_TASK_ID.test(id);
}

/** Normalize the optional budget of an `action: "wait"` call. */
export function normalizeWaitActionBudget(
	value: unknown,
	errorLabel: string,
	exampleTaskId = TASK_ID_PLACEHOLDER,
): number | undefined {
	return normalizeBudgetMs(
		value,
		() =>
			new Error(
				`Invalid ${errorLabel}: use ${formatCall(undefined, { action: "wait", id: exampleTaskId, budgetMs: 50 })}${exampleTaskId === TASK_ID_PLACEHOLDER ? `, where ${TASK_ID_PLACEHOLDER} is the task ID it returned,` : ""} and pass ${BUDGET_FORMS} for budgetMs, or omit it.`,
			),
	);
}

/** Normalize an existing-task wait before model argument validation. */
export function prepareWaitActionBudget<T extends object>(args: T, errorLabel: string, exampleTaskId?: string): T {
	if (!("budgetMs" in args)) return args;
	const { budgetMs: rawBudgetMs, ...rest } = args;
	// The error shows the call's own task ID when it has one, so the corrected call is the one to send.
	const { id } = args as { id?: unknown };
	const budgetMs = normalizeWaitActionBudget(rawBudgetMs, errorLabel, typeof id === "string" ? id : exampleTaskId);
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
			`Invalid ${errorLabel}: omit it or use { kind: "background" }, { kind: "foreground" }, or { budgetMs: 50 }; budgetMs must be ${BUDGET_FORMS} and is only valid for foreground (or 0 with background).`,
		);
	if (!isPlainObject(wait)) throw invalid();
	const kind = wait.kind ?? (Object.hasOwn(wait, "budgetMs") ? "foreground" : undefined);
	if (kind !== "background" && kind !== "foreground") throw invalid();
	for (const key of Object.keys(wait)) {
		if (key !== "kind" && key !== "budgetMs") throw invalid();
	}
	const budgetMs = normalizeBudgetMs(wait.budgetMs, invalid);
	// A background wait with a zero budget returns at once either way, so it says nothing that conflicts.
	if (budgetMs === undefined || (kind === "background" && budgetMs === 0)) return { kind };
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
	/** What errors show for a task ID: {@link TASK_ID_PLACEHOLDER}, which each error says stands for the returned ID. */
	readonly exampleTaskId: string;
	/** What a wait observes, completing "to wait for ..." in errors. */
	readonly waitTarget: string;
	/** Where to wait for anything this tool's waits cannot observe. */
	readonly otherWaits: string;
	/** The tool's name, used in the corrected calls an error shows, such as `subagent({ ... })`. Defaults to none. */
	readonly toolName?: string;
	/**
	 * Fields that start this tool's own work instead of a wait (for `subagent`: `agent`, `task` and `tasks`). A call
	 * with `action: "wait"` that names one of them and no task ID is that work sent with a stray `action`, and runs as it.
	 */
	readonly callKeys?: readonly string[];
	/** Every field the tool takes; a wait leaves out the ones it doesn't use instead of refusing them. */
	readonly knownKeys?: readonly string[];
}

export interface WaitableInputSpec extends WaitActionSpec {
	readonly toolName: string;
	/** Required property for primary calls (for example `"command"`, `"path"`, `"pattern"`). */
	readonly requiredKey: string;
	/** Known optional properties for primary calls (including `"wait"`). */
	readonly optionalCallKeys: readonly string[];
	/** Label used in the call-mode error (`Invalid <callLabel>: ...`). */
	readonly callLabel: string;
	/** Label used when validating `wait` (`Invalid <waitPolicyLabel>: ...`). */
	readonly waitPolicyLabel: string;
	/**
	 * Whether an ID can name a task this tool's waits observe (`history-` IDs for `read` and `search`). Any other ID never
	 * makes a call that names `requiredKey` a wait. Defaults to any ID.
	 */
	readonly isTaskId?: (id: string) => boolean;
}

/**
 * What a call of a tool with a wait mode asks for: its own work (`call`), a wait for a background task (`wait`), both
 * (`ambiguous`), or neither (`incomplete`).
 */
export type WaitableCallIntent = "call" | "wait" | "ambiguous" | "incomplete";

/** The longest value a corrected call in an error repeats; a longer one is shown as `<as before>`. */
const ECHOED_VALUE_CHARS = 80;

function isBlank(value: unknown): boolean {
	return typeof value === "string" && value.trim() === "";
}

/** A field that is present, not `null`, and not a blank string. */
function hasValue(args: Record<string, unknown>, key: string): boolean {
	const value = args[key];
	if (value === undefined || value === null || isBlank(value)) return false;
	return !Array.isArray(value) || value.length > 0;
}

/** The task ID a call names, as sent: a string with non-blank content. */
function taskIdOf(args: Record<string, unknown>): string | undefined {
	return typeof args.id === "string" && args.id.trim() !== "" ? args.id : undefined;
}

/**
 * Classifies a call of a tool with a wait mode by what it names, not by `action` alone: models that fill every field
 * (some backends require it) send `action: "wait"` with an empty `id` on ordinary calls, and their own fields on
 * waits. A call names its work when one of `callKeys` has a value, and a task when `id` has a non-blank value.
 *
 * - Work and no task of this tool (`isTaskId`): `call`.
 * - A task and no work: `wait`.
 * - Work, a task of this tool and `action: "wait"`: `wait`, since two fields ask for it.
 * - Work and a task of this tool without `action: "wait"`: `ambiguous`.
 * - Neither: `incomplete`.
 */
export function waitableCallIntent(
	args: Record<string, unknown>,
	callKeys: readonly string[],
	isTaskId: (id: string) => boolean = () => true,
): WaitableCallIntent {
	const namesCall = callKeys.some((key) => hasValue(args, key));
	const id = taskIdOf(args);
	if (!namesCall) return id === undefined ? "incomplete" : "wait";
	if (id === undefined || !isTaskId(id.trim())) return "call";
	return args.action === "wait" ? "wait" : "ambiguous";
}

/**
 * Whether a call shows as a wait while it streams and after it runs: it asks to wait or names a task, and doesn't name
 * the tool's own work (`requiredKey`). Matches how {@link prepareWaitableToolInput} reads a complete call.
 */
export function showsAsWait(args: unknown, requiredKey: string, isTaskId?: (id: string) => boolean): boolean {
	if (!isPlainObject(args)) return false;
	const intent = waitableCallIntent(args, [requiredKey], isTaskId);
	return intent === "wait" || (intent === "incomplete" && args.action === "wait");
}

function formatKey(key: string): string {
	return /^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key);
}

function formatValue(value: unknown): string {
	const text = JSON.stringify(value);
	return text === undefined || text.length > ECHOED_VALUE_CHARS ? "<as before>" : text;
}

/** A task ID a call named, quoted so that one with a quote or a line break keeps the error on one line. */
export function formatTaskId(id: string): string {
	return formatValue(id);
}

/** A call written as the model would send it, such as `search({ pattern: "TODO", paths: "src" })`. */
function formatCall(toolName: string | undefined, fields: Record<string, unknown>): string {
	const entries = Object.entries(fields).map(([key, value]) => `${formatKey(key)}: ${formatValue(value)}`);
	const object = entries.length === 0 ? "{}" : `{ ${entries.join(", ")} }`;
	return toolName === undefined ? object : `${toolName}(${object})`;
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
	const usage = `Use { action: "wait", id: "${spec.exampleTaskId}" } with an optional budgetMs in milliseconds to wait for ${spec.waitTarget}, where ${spec.exampleTaskId} is the task ID it returned.`;
	return spec.otherWaits.trim() === "" ? usage : `${usage} ${spec.otherWaits}`;
}

function present(args: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined && value !== null));
}

/** The wait a call asks for: action, id and a valid budget, without any field a wait does not use. */
function waitFields(args: Record<string, unknown>, id: string): Record<string, unknown> {
	return {
		action: "wait",
		id,
		...(args.budgetMs != null && isValidWaitActionBudget(args.budgetMs) ? { budgetMs: args.budgetMs } : {}),
	};
}

/** The call fields of a call, without the wait-only fields and any field whose value is blank. */
function callFields(args: Record<string, unknown>, callKeys: ReadonlySet<string>): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(args).filter(
			([key]) => callKeys.has(key) && hasValue(args, key) && (key !== "wait" || isValidWaitPolicy(args.wait)),
		),
	);
}

const WAIT_POLICY_FIX = 'wait must be { kind: "background" }, { kind: "foreground" }, or { budgetMs: 50 }';

/** Whether a call's `wait` is malformed, so a suggested call leaves it out and the error names it. */
function hasMalformedWait(args: Record<string, unknown>, callKeys: ReadonlySet<string>): boolean {
	return callKeys.has("wait") && args.wait != null && !isValidWaitPolicy(args.wait);
}

/**
 * Refuses a call whose stray wait fields aren't placeholders: an `action` other than "wait", an `id` that isn't a
 * string, or an invalid `budgetMs`. Omitted, `null`, blank and "wait" values are what models that must fill every
 * field send, and are left out without a word.
 */
function strayWaitFieldsError(
	args: Record<string, unknown>,
	spec: WaitActionSpec,
	label: string,
	callKeys: ReadonlySet<string>,
): Error | undefined {
	const problems: string[] = [];
	if (args.action != null && args.action !== "wait" && !isBlank(args.action)) {
		problems.push('action must be "wait" or left out');
	}
	if (args.id != null && typeof args.id !== "string") problems.push("id must be a task ID string or left out");
	if (!isValidWaitActionBudget(args.budgetMs)) problems.push(`budgetMs must be ${BUDGET_FORMS} or left out`);
	if (problems.length === 0) return undefined;
	if (hasMalformedWait(args, callKeys)) problems.push(`${WAIT_POLICY_FIX} or left out`);
	const call = formatCall(spec.toolName, callFields(args, callKeys));
	return new Error(`Invalid ${label}: ${problems.join("; ")}. To run it, leave out action, id and budgetMs: ${call}.`);
}

function ambiguousError(
	args: Record<string, unknown>,
	spec: WaitActionSpec,
	label: string,
	callKeys: ReadonlySet<string>,
	work: string,
): Error {
	const id = taskIdOf(args) as string;
	const call = formatCall(spec.toolName, callFields(args, callKeys));
	const malformedWait = hasMalformedWait(args, callKeys) ? ` (its wait is left out: ${WAIT_POLICY_FIX})` : "";
	const wait = formatCall(spec.toolName, waitFields(args, id));
	return new Error(
		`Invalid ${label}: it names both ${work} and a task to wait for (id ${formatTaskId(id)}), so it is unclear which you mean. To ${spec.toolName === undefined ? "start it" : `run ${spec.toolName}`}, leave out action, id and budgetMs: ${call}${malformedWait}. To wait for ${formatTaskId(id)}, send only: ${wait}.`,
	);
}

/**
 * The error for a wait without a usable task ID, or with an `action` other than "wait". It names every problem at
 * once and shows the call that starts the tool's own work.
 */
function waitModeError(
	args: Record<string, unknown>,
	spec: WaitActionSpec,
	startCall: string | undefined,
): Error | undefined {
	const problems: string[] = [];
	if (Object.hasOwn(args, "action") && args.action !== "wait") problems.push('action must be "wait"');
	if (!Object.hasOwn(args, "id") || isBlank(args.id)) problems.push("id is required");
	else if (typeof args.id !== "string") problems.push("id must be a task ID string");
	// A budget alone is checked where the wait is prepared, which names its own fix.
	if (problems.length === 0) return undefined;
	if (!isValidWaitActionBudget(args.budgetMs)) problems.push(`budgetMs must be ${BUDGET_FORMS}`);
	const usage = startCall === undefined ? waitUsage(spec) : `${waitUsage(spec)} ${startCall}`;
	return new Error(`Invalid ${spec.waitLabel}: ${problems.join("; ")}. ${usage}`);
}

/**
 * Prepares an `{ action: "wait", id, budgetMs? }` call of a tool whose other actions take other fields. `null`,
 * `undefined` and blank fields count as omitted. A call that names one of `spec.callKeys` and no task ID is that call
 * with a stray `action`: it is returned without `action`, `id` and `budgetMs`. A wait leaves out every other field of
 * `spec.knownKeys` and keeps unknown ones for the schema to refuse. A call that names both is refused with both
 * corrected calls; a missing id, an `action` other than "wait" or an invalid budget is refused with every problem named.
 */
export function prepareWaitAction<T extends object>(args: T, spec: WaitActionSpec): T {
	const given = present(args as Record<string, unknown>);
	const callKeys = new Set(spec.callKeys ?? []);
	const intent = waitableCallIntent(given, [...callKeys]);
	if (intent === "call") {
		const launchKeys = new Set(Object.keys(given).filter((key) => !WAIT_ACTION_KEYS.has(key)));
		const error = strayWaitFieldsError(given, spec, spec.waitLabel, launchKeys);
		if (error) throw error;
		return Object.fromEntries(Object.entries(given).filter(([key]) => !WAIT_ACTION_KEYS.has(key))) as T;
	}
	if (intent === "ambiguous") {
		const launchKeys = new Set(Object.keys(given).filter((key) => !WAIT_ACTION_KEYS.has(key)));
		throw ambiguousError(given, spec, spec.waitLabel, launchKeys, "new work");
	}
	const startCall =
		callKeys.size > 0
			? `To start new work instead, leave out action, id and budgetMs and pass ${[...callKeys].join(" or ")}.`
			: undefined;
	const error = waitModeError(given, spec, startCall);
	if (error) throw error;
	const known = new Set(spec.knownKeys ?? []);
	const kept = Object.fromEntries(
		Object.entries(given).filter(([key]) => WAIT_ACTION_KEYS.has(key) || !known.has(key)),
	);
	return prepareWaitActionBudget(
		{ action: "wait", ...kept, id: taskIdOf(given) },
		spec.waitLabel,
		spec.exampleTaskId,
	) as T;
}

/**
 * Prepares raw arguments for a tool that supports either a primary call (`requiredKey` + `optionalCallKeys`) or
 * observing an existing background task (`{ action: "wait", id, budgetMs? }`).
 *
 * The call's meaning decides, not `action` alone (see {@link waitableCallIntent}): `requiredKey` with no task ID is a
 * call, and stray `action`, `id` and `budgetMs` are left out; a task ID without `requiredKey` is a wait, and the
 * call's own fields are left out. A call naming both, or neither, is refused with an error that shows each corrected
 * call. `null` and `undefined` on known fields count as omitted, so strict-schema providers that send `null` for an
 * omitted field work like callers that leave it out. Unknown fields are kept for the schema to refuse.
 */
export function prepareWaitableToolInput<T>(args: unknown, spec: WaitableInputSpec): T {
	if (!isPlainObject(args)) return args as T;
	const callKeys = new Set<string>([spec.requiredKey, ...spec.optionalCallKeys]);
	const knownKeys = new Set<string>([...callKeys, ...WAIT_ACTION_KEYS]);
	const cleaned: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(args)) {
		if ((value === undefined || value === null) && knownKeys.has(key)) continue;
		cleaned[key] = value;
	}
	const intent = waitableCallIntent(cleaned, [spec.requiredKey], spec.isTaskId);
	if (intent === "ambiguous") {
		throw ambiguousError(cleaned, spec, spec.callLabel, callKeys, `a new call (${spec.requiredKey})`);
	}
	if (intent === "wait") {
		const startCall = `To start a new call instead, leave out action, id and budgetMs and pass ${spec.requiredKey}.`;
		const error = waitModeError(cleaned, spec, startCall);
		if (error) throw error;
		const kept = Object.fromEntries(Object.entries(cleaned).filter(([key]) => !callKeys.has(key)));
		return prepareWaitActionBudget(
			{ action: "wait", ...kept, id: taskIdOf(cleaned) },
			spec.waitLabel,
			spec.exampleTaskId,
		) as T;
	}
	// Neither a call nor a task: a call that asks to wait is told what a wait needs, and how to start a call instead.
	if (intent === "incomplete" && [...WAIT_ACTION_KEYS].some((key) => Object.hasOwn(cleaned, key))) {
		const startCall = `To start a new call instead, leave out action, id and budgetMs and pass ${spec.requiredKey}.`;
		throw waitModeError(cleaned, spec, startCall) as Error;
	}
	if (intent === "call") {
		const error = strayWaitFieldsError(cleaned, spec, spec.callLabel, callKeys);
		if (error) throw error;
	}
	const call = Object.fromEntries(Object.entries(cleaned).filter(([key]) => !WAIT_ACTION_KEYS.has(key)));
	if (!Object.hasOwn(call, spec.requiredKey)) {
		const problems = [`${spec.requiredKey} is required`];
		if (Object.hasOwn(call, "wait") && !isValidWaitPolicy(call.wait)) {
			problems.push('wait must be { kind: "background" }, { kind: "foreground" }, or { budgetMs: 50 }');
		}
		throw new Error(
			`Invalid ${spec.callLabel}: ${problems.join("; ")}. Pass ${spec.requiredKey} to start a new call. ${waitUsage(spec)}`,
		);
	}
	return prepareObservationWait(call, spec.waitPolicyLabel);
}
