import type { AgentTaskHost } from "@bastani/atomic";

type RegisteredWait = NonNullable<Parameters<AgentTaskHost["waitForTask"]>[2]>;
type ModelWaitYield = (host: AgentTaskHost, wait: Parameters<RegisteredWait>[0]) => void;

type WatchForegroundCall = (host: AgentTaskHost | undefined, release: () => void) => () => void;

const MODEL_WAIT_YIELD = Symbol.for("atomic.subagents/model-wait-yield@1");
const FOREGROUND_CALLS = Symbol.for("atomic.subagents/foreground-calls@1");
const STATE = Symbol.for("@bastani/subagents/model-wait-yield@1");
const processState = globalThis as { [STATE]?: { yieldWait?: ModelWaitYield; watch?: WatchForegroundCall } };
const state = processState[STATE] ?? {};
processState[STATE] = state;

/** Take, from the API Atomic gave the shipped extension, how to move a model's wait to the background as it starts. */
export function bindModelWaitYield(api: object): void {
	const shipped = api as {
		readonly [MODEL_WAIT_YIELD]?: ModelWaitYield;
		readonly [FOREGROUND_CALLS]?: WatchForegroundCall;
	};
	if (typeof shipped[MODEL_WAIT_YIELD] === "function") state.yieldWait = shipped[MODEL_WAIT_YIELD];
	if (typeof shipped[FOREGROUND_CALLS] === "function") state.watch = shipped[FOREGROUND_CALLS];
}

/**
 * Resolves once a message for the session of `host` arrives, or at once while one waits for the next turn: the model's
 * call then goes on in the background. Loaded any other way than as the shipped extension, it never resolves.
 */
export function messageForSession(host: AgentTaskHost | undefined): {
	readonly arrived: Promise<void>;
	readonly stop: () => void;
} {
	const { promise, resolve } = Promise.withResolvers<void>();
	const stop = state.watch?.(host, () => resolve()) ?? (() => {});
	return { arrived: promise, stop };
}

/**
 * What a model's `wait` through `host` runs once registered: it goes to the background at once while a message for the
 * session waits for the next turn boundary. Loaded any other way than as the shipped extension, it does nothing.
 */
export function modelWaitRegistered(host: AgentTaskHost): RegisteredWait {
	return (wait) => state.yieldWait?.(host, wait);
}
