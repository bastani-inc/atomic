import { AsyncLocalStorage } from "node:async_hooks";

/** Told how many entries a store is about to load, before it reads any of them. */
export type HistoryLoadObserver = (entries: number) => void;

const observer = new AsyncLocalStorage<HistoryLoadObserver>();

/** Keeps a foreground session load from displaying counts from concurrent background reads. */
export function withHistoryLoadObserver<T>(next: HistoryLoadObserver, run: () => T): T {
	return observer.run(next, run);
}

/** Tells the observer, if any. An observer that throws never fails the load it is about. */
export function announceHistoryLoad(entries: number): void {
	try {
		observer.getStore()?.(entries);
	} catch {
		// A progress line is a courtesy: nothing it does may fail a load.
	}
}

export function hasHistoryLoadObserver(): boolean {
	return observer.getStore() !== undefined;
}
