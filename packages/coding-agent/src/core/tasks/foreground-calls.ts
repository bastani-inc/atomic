import { AsyncLocalStorage } from "node:async_hooks";
import type { YieldReason } from "./contracts.ts";

/** The tool call, by its session and call id, whose script a nested call runs for, while that nested call runs. */
const nestedCallParents = new AsyncLocalStorage<string>();
/** The tool calls of scripts that move to the background on a message, while they run: they, not their calls, move. */
const movableScripts = new Set<string>();
/** Per movable script, the tasks the calls it awaits have waited on: the notice of one is a result the script awaits. */
const scriptAwaitedTasks = new Map<string, Set<string>>();

/** One tool call's key: its session and call id, so that the same call id in two sessions never meets. */
function callKey(sessionId: string, toolCallId: string): string {
	return `${sessionId}\0${toolCallId}`;
}

/** Runs `call`, a nested call that the tool call `parentId` of the session `sessionId` makes. */
export function runNestedCall<T>(sessionId: string, parentId: string, call: () => T): T {
	return nestedCallParents.run(callKey(sessionId, parentId), call);
}

/**
 * Marks the tool call `scriptCallId` of the session `sessionId` as a script that moves to the background on a message;
 * returns what unmarks it.
 */
export function holdMovableScript(sessionId: string, scriptCallId: string): () => void {
	const key = callKey(sessionId, scriptCallId);
	movableScripts.add(key);
	return () => {
		movableScripts.delete(key);
		scriptAwaitedTasks.delete(key);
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

/** Whether a call the script `scriptCallId` of the session `sessionId` awaits has waited on the task `taskId`. */
export function scriptAwaitsTask(sessionId: string, scriptCallId: string, taskId: string): boolean {
	return scriptAwaitedTasks.get(callKey(sessionId, scriptCallId))?.has(taskId) === true;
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
