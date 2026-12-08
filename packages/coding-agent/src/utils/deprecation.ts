import chalk from "chalk";

/**
 * Process-global state shared with the bundled packages that warn the same way (settings, subagents): the warnings
 * already shown, so each message shows once between them, and where they are shown.
 */
const EMITTED_KEY = "__atomicDeprecationWarnings";
const SINK_KEY = "__atomicDeprecationSink";
const UI_PENDING_KEY = "__atomicDeprecationWarningsForUi";
/** Set in a process whose warnings go only to a sink installed later, such as the interactive engine's host. */
const DEFERRED_KEY = "__atomicDeprecationWarningsDeferred";
/** {@link warnDeprecation} itself, for the bundled packages, so their warnings take the same path as the host's. */
const WARN_KEY = "__atomicWarnDeprecation";

/** How a UI shows a message that is not about a deprecation: as an error, a warning, or a plain notice. */
export type NoticeLevel = "info" | "warning" | "error";

export interface DeprecationOptions {
	showInUi?: boolean;
	/** Set for a message that is not about a deprecation, such as a startup diagnostic: how it is labelled and shown. */
	level?: NoticeLevel;
	/**
	 * Hold the message for the next sink installed instead of writing it to stderr now, such as one the interactive
	 * engine relayed before its host's UI started. It is written to stderr as the process exits if no sink showed it.
	 */
	forUi?: boolean;
}

/** Where warnings are shown while a UI owns the terminal. `level` is set for a message that is not about a deprecation. */
export type DeprecationWarningSink = (message: string, notice: { level?: NoticeLevel }) => void;

type DeprecationRegistry = typeof globalThis & {
	[EMITTED_KEY]?: Set<string>;
	[SINK_KEY]?: DeprecationWarningSink;
	/** Warnings written to stderr (or deferred) that the next sink shows again. */
	[UI_PENDING_KEY]?: { message: string; level?: NoticeLevel; printed: boolean }[];
	[DEFERRED_KEY]?: boolean;
	[WARN_KEY]?: (message: string, options?: DeprecationOptions) => void;
};

function registry(): DeprecationRegistry {
	return globalThis as DeprecationRegistry;
}

/**
 * Show a deprecation warning once per process: through the installed sink (the interactive UI renders it as a warning
 * in the chat), or on stderr when no UI owns the terminal. With `showInUi`, a warning written to stderr is shown again
 * by the next sink installed, because the interactive UI clears what was printed before it started; use it for a
 * warning only this process can give, such as a change it made to a file. With `level`, it shows any other message the
 * person using Atomic should see the same way, such as a startup diagnostic or a configuration error.
 */
export function warnDeprecation(message: string, options: DeprecationOptions = {}): void {
	const state = registry();
	state[EMITTED_KEY] ??= new Set<string>();
	if (state[EMITTED_KEY].has(message)) return;
	state[EMITTED_KEY].add(message);
	const level = options.level;
	const sink = state[SINK_KEY];
	if (sink !== undefined) {
		sink(message, notice(level));
		return;
	}
	const deferred = state[DEFERRED_KEY] === true || options.forUi === true;
	if (!deferred) printWarning(message, level);
	if (deferred || options.showInUi) {
		state[UI_PENDING_KEY] ??= [];
		state[UI_PENDING_KEY].push({ message, level, printed: !deferred });
	}
	if (options.forUi) registerExitHandler();
}

function notice(level: NoticeLevel | undefined): { level?: NoticeLevel } {
	return level === undefined ? {} : { level };
}

/** Write a warning no UI showed to stderr, labelled as what it is. */
function printWarning(message: string, level: NoticeLevel | undefined): void {
	if (level === "error") console.error(chalk.red(`Error: ${message}`));
	else if (level === "info") console.warn(chalk.dim(message));
	else console.warn(chalk.yellow(`${level === "warning" ? "Warning" : "Deprecation warning"}: ${message}`));
}

registry()[WARN_KEY] = warnDeprecation;

/**
 * Route deprecation warnings to a UI while it owns the terminal, instead of writing over it. Warnings kept for a UI
 * (`showInUi`, or every warning of a deferred process) are shown through it first. Returns the function that restores
 * the previous destination.
 */
export function setDeprecationWarningSink(sink: DeprecationWarningSink): () => void {
	const state = registry();
	const previous = state[SINK_KEY];
	state[SINK_KEY] = sink;
	for (const { message, level } of state[UI_PENDING_KEY]?.splice(0) ?? []) sink(message, notice(level));
	return () => {
		if (state[SINK_KEY] === sink) state[SINK_KEY] = previous;
	};
}

/**
 * Keep this process's deprecation warnings off stderr until a sink is installed, which then shows them: the
 * interactive engine, whose stderr its host keeps off the screen, sends them to the host instead. Warnings no sink
 * took are written to stderr as the process exits.
 */
export function deferDeprecationWarnings(): void {
	registry()[DEFERRED_KEY] = true;
	registerExitHandler();
}

/** Clear deprecation warning state. Exported for tests. */
export function clearDeprecationWarningsForTests(): void {
	const state = registry();
	state[EMITTED_KEY]?.clear();
	state[UI_PENDING_KEY]?.splice(0);
	delete state[DEFERRED_KEY];
}

let exitHandlerRegistered = false;

/** One exit handler: print what no sink took. */
function registerExitHandler(): void {
	if (exitHandlerRegistered) return;
	exitHandlerRegistered = true;
	process.once("exit", finishDeprecationWarningsAtExit);
}

/** What the exit handler does. Exported for tests, which cannot let their process exit. */
export function finishDeprecationWarningsAtExit(): void {
	const state = registry();
	if (state[SINK_KEY] !== undefined) return;
	for (const pending of state[UI_PENDING_KEY] ?? []) {
		if (pending.printed) continue;
		printWarning(pending.message, pending.level);
		pending.printed = true;
	}
}
