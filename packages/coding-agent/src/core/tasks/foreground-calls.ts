import { AsyncLocalStorage } from "node:async_hooks";
import type { YieldReason } from "./contracts.js";

/**
 * The script call whose nested call runs now, by the script call's own signal: one per invocation, so that two calls
 * with the same call id, in one session or two, never meet.
 */
const nestedCallParents = new AsyncLocalStorage<AbortSignal>();
/** The script calls that move to the background on a message, while they run: they, not their calls, move. */
const movableScripts = new WeakSet<AbortSignal>();
/** Per movable script call, the tasks the calls it awaits have waited on: the notice of one is a result it awaits. */
const scriptAwaitedTasks = new WeakMap<AbortSignal, Set<string>>();

/** Runs `call`, a nested call that the tool call whose own signal is `parentCall` makes. */
export function runNestedCall<T>(parentCall: AbortSignal | undefined, call: () => T): T {
	return parentCall === undefined ? nestedCallParents.exit(call) : nestedCallParents.run(parentCall, call);
}

/** The own signal of the tool call whose nested call runs now. */
export function nestedCallParent(): AbortSignal | undefined {
	return nestedCallParents.getStore();
}

/**
 * Marks the tool call whose own signal is `scriptCall` as a script that moves to the background on a message; returns
 * what unmarks it.
 */
export function holdMovableScript(scriptCall: AbortSignal): () => void {
	movableScripts.add(scriptCall);
	return () => {
		movableScripts.delete(scriptCall);
		scriptAwaitedTasks.delete(scriptCall);
	};
}

/** Whether the caller runs inside a call that a movable script awaits: a message moves that script, never this call. */
export function insideScriptAwaitedCall(): boolean {
	const parent = nestedCallParents.getStore();
	return parent !== undefined && movableScripts.has(parent);
}

/** Notes that a call a movable script awaits waits on the task `taskId`, whose notice is then a result it awaits. */
export function noteScriptAwaitedTask(taskId: string): void {
	const parent = nestedCallParents.getStore();
	if (parent === undefined || !movableScripts.has(parent)) return;
	const tasks = scriptAwaitedTasks.get(parent) ?? new Set<string>();
	scriptAwaitedTasks.set(parent, tasks);
	tasks.add(taskId);
}

/** Whether a call the script call whose own signal is `scriptCall` awaits has waited on the task `taskId`. */
export function scriptAwaitsTask(scriptCall: AbortSignal, taskId: string): boolean {
	return scriptAwaitedTasks.get(scriptCall)?.has(taskId) === true;
}

interface Watcher {
	readonly release: (reason: YieldReason) => void;
	/** Whether the call awaits the task `taskId`, whose own notice then does not move it. */
	readonly awaits: (taskId: string) => boolean;
}

/**
 * The model's foreground calls of one session that wait, such as a codemode script or a `history://` read. A message
 * for the session moves each to the background once: the call returns at once, and its work goes on.
 */
export class ForegroundCalls {
	private readonly watchers = new Set<Watcher>();
	/** Why a call that starts now moves to the background at once: a message waits for the session's next turn. */
	readonly waiting: () => YieldReason | undefined;

	constructor(waiting: () => YieldReason | undefined) {
		this.waiting = waiting;
	}

	/**
	 * Runs `release` once, when a message for the session arrives, or at once while one waits for the next turn. The
	 * notice of a task the call `awaits` does not move it. A call that a script awaits is never moved: its script is.
	 * Returns what stops watching, for a call that ended first.
	 */
	watch(release: (reason: YieldReason) => void, awaits: (taskId: string) => boolean = () => false): () => void {
		if (insideScriptAwaitedCall()) return () => {};
		const waiting = this.waiting();
		if (waiting !== undefined) {
			release(waiting);
			return () => {};
		}
		const watcher: Watcher = {
			release: (reason) => {
				this.watchers.delete(watcher);
				release(reason);
			},
			awaits,
		};
		this.watchers.add(watcher);
		return () => {
			this.watchers.delete(watcher);
		};
	}

	/** A message arrived: every watched call moves to the background, but not by the notice of a task it awaits. */
	release(reason: YieldReason, noticeTaskId?: string): void {
		for (const watcher of [...this.watchers])
			if (noticeTaskId === undefined || !watcher.awaits(noticeTaskId)) watcher.release(reason);
	}
}

/** Resolves with the reason once `calls` moves the call to the background; `stop` ends the watch. */
export function foregroundRelease(
	calls: ForegroundCalls | undefined,
	awaits?: (taskId: string) => boolean,
): {
	readonly released: Promise<YieldReason>;
	readonly stop: () => void;
} {
	if (calls === undefined) return { released: new Promise<YieldReason>(() => {}), stop: () => {} };
	const { promise, resolve } = Promise.withResolvers<YieldReason>();
	const stop = calls.watch(resolve, awaits);
	return { released: promise, stop };
}
