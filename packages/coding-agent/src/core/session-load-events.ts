import { withHistoryLoadObserver } from "./session-history-progress.js";

export type SessionLoadEvent =
	| { readonly type: "session_load_started" }
	| { readonly type: "session_load_progress"; readonly message: string; readonly historyEntries?: number }
	| { readonly type: "session_load_finished"; readonly cancelled: boolean }
	| { readonly type: "session_load_failed"; readonly message: string };

export interface SessionLoadOptions {
	/** Observe this load only. The callback is synchronous and does not control the operation. */
	readonly onLoadEvent?: (event: SessionLoadEvent) => void;
}

export type SessionLoadPhase = (message: string, historyEntries?: number) => void;

export function historyLoadingMessage(entries: number): string {
	return `Reading ${entries.toLocaleString()} history ${entries === 1 ? "entry" : "entries"}`;
}

export function observeSessionLoadHistory<T>(phase: SessionLoadPhase, run: () => T): T {
	return withHistoryLoadObserver((entries) => phase(historyLoadingMessage(entries), entries), run);
}

export function startSessionLoad(emit: NonNullable<SessionLoadOptions["onLoadEvent"]>) {
	let active = true;
	const send = (event: SessionLoadEvent) => {
		try {
			emit(event);
		} catch {
			// Observers cannot prevent, cancel, or fail the load.
		}
	};
	const end = (event: SessionLoadEvent) => {
		if (!active) return;
		active = false;
		send(event);
	};
	send({ type: "session_load_started" });
	return {
		phase: (message: string, historyEntries?: number) => {
			if (active)
				send({
					type: "session_load_progress",
					message,
					...(historyEntries === undefined ? {} : { historyEntries }),
				});
		},
		finish: (cancelled = false) => end({ type: "session_load_finished", cancelled }),
		fail: (error: unknown) =>
			end({ type: "session_load_failed", message: error instanceof Error ? error.message : String(error) }),
	};
}

export function withSessionLoadEvents<T>(
	emit: SessionLoadOptions["onLoadEvent"],
	run: (phase?: SessionLoadPhase) => Promise<T>,
	isCancelled?: (value: T) => boolean,
): Promise<T> {
	if (emit === undefined) return run();
	const load = startSessionLoad(emit);
	return (async () => {
		try {
			const value = await run(load.phase);
			load.finish(isCancelled?.(value));
			return value;
		} catch (error) {
			load.fail(error);
			throw error;
		}
	})();
}
