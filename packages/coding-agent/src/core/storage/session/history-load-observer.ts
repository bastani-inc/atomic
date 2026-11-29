/** Told how many entries a store is about to load, before it reads their bodies. */
export type HistoryLoadObserver = (entries: number) => void;

let currentObserver: (() => HistoryLoadObserver | undefined) | undefined;

/** The host supplies a scoped lookup; portable stores need not know how it carries that scope. */
export function setHistoryLoadObserverLookup(lookup: () => HistoryLoadObserver | undefined): void {
	currentObserver = lookup;
}

/** Tells the observer, if any. An observer that throws never fails the load it is about. */
export function announceHistoryLoad(entries: number): void {
	try {
		currentObserver?.()?.(entries);
	} catch {
		// A progress line is a courtesy: nothing it does may fail a load.
	}
}

export function hasHistoryLoadObserver(): boolean {
	return currentObserver?.() !== undefined;
}
