import { asyncScope } from "./async-scope.ts";
import { type HistoryLoadObserver, setHistoryLoadObserverLookup } from "./storage/session/history-load-observer.ts";

const observer = asyncScope<{ current: HistoryLoadObserver | undefined }>();
setHistoryLoadObserverLookup(() => observer.getStore()?.current);

/** Keeps a foreground session load from displaying counts from concurrent background reads. */
export async function withHistoryLoadObserver<T>(next: HistoryLoadObserver, run: () => Promise<T>): Promise<T> {
	const scope: { current: HistoryLoadObserver | undefined } = { current: next };
	try {
		return await observer.run(scope, run);
	} finally {
		// A background task can inherit the scope, but should not retain the display after the load ends.
		scope.current = undefined;
	}
}
