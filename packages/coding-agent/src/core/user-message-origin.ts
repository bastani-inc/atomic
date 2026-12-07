import { asyncScope } from "./async-scope.ts";

/**
 * Ephemeral origin send identity for a live user message, linking a host prompt submission to the
 * `message_start` event the session emits for it (whether directly or after queueing). A message an input hook sends
 * while it handles such a prompt carries the prompt's origin too.
 *
 * Kept off public message/event objects and never persisted to session storage. The shared weak map
 * works across two first-party module instances in the same process.
 */
const ORIGIN_KEY = Symbol.for("atomic.user-message-origin.v1");
const globalScope = globalThis as typeof globalThis & {
	[ORIGIN_KEY]?: WeakMap<object, string>;
};
globalScope[ORIGIN_KEY] ??= new WeakMap<object, string>();
const origins = globalScope[ORIGIN_KEY];

/** Record that `message` originated from host prompt send `originSendId`. */
export function noteUserMessageOrigin(message: object, originSendId: string): void {
	origins.set(message, originSendId);
}

/**
 * The prompt whose input hooks run in this context, and the hook callback running in it, if any: what a callback sends
 * while it runs is that prompt's.
 */
const inputHookScope = asyncScope<
	{ readonly originSendId: string; readonly callback?: { running: boolean } } | undefined
>();

/**
 * Runs the input hooks of the prompt sent as `originSendId`. A prompt without an origin hides the origin of a prompt
 * whose hook sent it: what its own hooks send is not that one's.
 */
export function runInputHooksOf<T>(originSendId: string | undefined, hooks: () => Promise<T>): Promise<T> {
	return inputHookScope.run(originSendId === undefined ? undefined : { originSendId }, hooks);
}

/**
 * Runs one input hook callback, so the messages it starts sending before its settlement is observed carry its prompt's
 * origin. A callback that returns or throws at once is observed at once. One that returns a promise is observed when a
 * reaction to that promise runs: a send it started without waiting for it, also from a microtask it queued before it
 * returned, starts before that and counts as its own, like any send it starts while it runs. A timer or task it leaves
 * running keeps the context, but what it sends after the settlement was observed, also while another hook runs, does
 * not.
 */
export function runInputHookCallback<T>(callback: () => T | PromiseLike<T>): T | Promise<T> {
	const scope = inputHookScope.getStore();
	if (scope === undefined) return callback() as T | Promise<T>;
	const running = { running: true };
	// Until the callback is known to return a promise, it has settled: a return, a throw, or a `then` that throws.
	let returnedPromise = false;
	try {
		const result = inputHookScope.run({ originSendId: scope.originSendId, callback: running }, callback);
		if (!isPromiseLike(result)) return result;
		returnedPromise = true;
		return closeWhenSettled(result, running);
	} finally {
		if (!returnedPromise) running.running = false;
	}
}

/** Waits for `result` with its own await, so nothing the result defines can keep `running` from closing. */
async function closeWhenSettled<T>(result: PromiseLike<T>, running: { running: boolean }): Promise<T> {
	try {
		return await result;
	} finally {
		running.running = false;
	}
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
	return typeof (value as { then?: unknown } | null | undefined)?.then === "function";
}

/** The origin of the prompt whose input hook callback is running in this context; read when a send starts. */
export function runningInputHookOrigin(): string | undefined {
	const scope = inputHookScope.getStore();
	return scope?.callback?.running === true ? scope.originSendId : undefined;
}

/** The host prompt send id `message` originated from; undefined when untagged or from an older engine. */
export function userMessageOrigin(message: object): string | undefined {
	return origins.get(message);
}
