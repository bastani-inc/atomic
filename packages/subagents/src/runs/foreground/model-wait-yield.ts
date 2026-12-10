import type { AgentTaskHost } from "@bastani/atomic";

type RegisteredWait = NonNullable<Parameters<AgentTaskHost["waitForTask"]>[2]>;
type ModelWaitYield = (host: AgentTaskHost, wait: Parameters<RegisteredWait>[0]) => void;

const MODEL_WAIT_YIELD = Symbol.for("atomic.subagents/model-wait-yield@1");
const STATE = Symbol.for("@bastani/subagents/model-wait-yield@1");
const processState = globalThis as { [STATE]?: { yieldWait?: ModelWaitYield } };
const state = processState[STATE] ?? {};
processState[STATE] = state;

/** Take, from the API Atomic gave the shipped extension, how to move a model's wait to the background as it starts. */
export function bindModelWaitYield(api: object): void {
	const yieldWait = (api as { readonly [MODEL_WAIT_YIELD]?: ModelWaitYield })[MODEL_WAIT_YIELD];
	if (typeof yieldWait === "function") state.yieldWait = yieldWait;
}

/**
 * What a model's `wait` through `host` runs once registered: it goes to the background at once while a message for the
 * session waits for the next turn boundary. Loaded any other way than as the shipped extension, it does nothing.
 */
export function modelWaitRegistered(host: AgentTaskHost): RegisteredWait {
	return (wait) => state.yieldWait?.(host, wait);
}
