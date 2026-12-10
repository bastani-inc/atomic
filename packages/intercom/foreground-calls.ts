import type { ExtensionContext } from "@bastani/atomic";

type AgentTaskHost = ReturnType<NonNullable<ExtensionContext["getAgentTaskHost"]>>;
type WatchForegroundCall = (host: AgentTaskHost | undefined, release: () => void) => () => void;

const FOREGROUND_CALLS = Symbol.for("atomic.intercom/foreground-calls@1");
const STATE = Symbol.for("@bastani/intercom/foreground-calls@1");
const processState = globalThis as { [STATE]?: { watch?: WatchForegroundCall } };
const state = processState[STATE] ?? {};
processState[STATE] = state;

/** Take, from the API Atomic gave the shipped extension, how to move a model's foreground call to the background. */
export function bindForegroundCalls(api: object): void {
  const watch = (api as { readonly [FOREGROUND_CALLS]?: WatchForegroundCall })[FOREGROUND_CALLS];
  if (typeof watch === "function") state.watch = watch;
}

/**
 * Runs `release` once a message for the session `ctx` belongs to arrives, or at once while one waits for its next
 * turn. Returns what stops watching. Loaded any other way than as the shipped extension, it never runs `release`.
 */
export function watchForegroundCall(ctx: Pick<ExtensionContext, "getAgentTaskHost">, release: () => void): () => void {
  let host: AgentTaskHost | undefined;
  try {
    host = ctx.getAgentTaskHost?.();
  } catch {
    // A context without a task owner has no foreground calls to move.
    return () => {};
  }
  return state.watch?.(host, release) ?? (() => {});
}
