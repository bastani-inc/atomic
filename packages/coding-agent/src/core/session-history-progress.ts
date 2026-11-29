import { AsyncLocalStorage } from "node:async_hooks";
import { type HistoryLoadObserver, setHistoryLoadObserverLookup } from "./storage/session/history-load-observer.ts";

const observer = new AsyncLocalStorage<HistoryLoadObserver>();
setHistoryLoadObserverLookup(() => observer.getStore());

/** Keeps a foreground session load from displaying counts from concurrent background reads. */
export function withHistoryLoadObserver<T>(next: HistoryLoadObserver, run: () => T): T {
	return observer.run(next, run);
}
