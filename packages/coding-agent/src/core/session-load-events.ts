import type { AgentSessionEventListener } from "./agent-session-types.js";
import { asyncScope } from "./async-scope.ts";
import { withHistoryLoadObserver } from "./session-history-progress.js";

export type SessionLoadEvent = { readonly loadId: string; readonly target: string } & (
	| { readonly type: "session_load_started" }
	| { readonly type: "session_load_progress"; readonly message: string; readonly historyEntries?: number }
	| { readonly type: "session_load_finished"; readonly cancelled: boolean }
	| { readonly type: "session_load_failed"; readonly message: string }
);

type SessionLoadListener = (event: SessionLoadEvent) => void;
export type SessionLoadPhase = (message: string, historyEntries?: number) => void;

const loadPhase = asyncScope<{ phase: SessionLoadPhase; active: boolean }>();
const startupListeners = new Set<SessionLoadListener>();
const startupEvents = new WeakMap<object, readonly SessionLoadEvent[]>();

/** Observe SDK opens before the session or runtime exists, including opens that fail. */
export function subscribeToSessionLoads(listener: SessionLoadListener): () => void {
	startupListeners.add(listener);
	return () => {
		startupListeners.delete(listener);
	};
}

export function isSessionLoadEvent<T extends { type?: string }>(event: T): event is T & SessionLoadEvent {
	return (
		event.type === "session_load_started" ||
		event.type === "session_load_progress" ||
		event.type === "session_load_finished" ||
		event.type === "session_load_failed"
	);
}

function notify(listener: SessionLoadListener, event: SessionLoadEvent): void {
	try {
		listener(event);
	} catch {
		// An observer cannot interrupt a load or prevent another observer from seeing it.
	}
}

export function replaySessionOpen(owner: object, listener: SessionLoadListener): void {
	for (const event of startupEvents.get(owner) ?? []) notify(listener, event);
}

/** A wire already sent its startup events; relay only loads that take place after it attaches. */
export function subscribeToLiveSessionLoads(
	runtime: { subscribe?: (listener: AgentSessionEventListener) => () => void },
	listener: SessionLoadListener,
): (() => void) | undefined {
	let live = false;
	const unsubscribe = runtime.subscribe?.((event) => {
		if (live && isSessionLoadEvent(event)) listener(event);
	});
	live = true;
	return unsubscribe;
}

export function historyLoadingMessage(entries: number): string {
	return `Reading ${entries.toLocaleString()} history ${entries === 1 ? "entry" : "entries"}`;
}

export function observeSessionLoadHistory<T>(phase: SessionLoadPhase, run: () => T): T {
	return withHistoryLoadObserver((entries) => phase(historyLoadingMessage(entries), entries), run);
}

/** Let a transport or an initial open own the lifecycle around its inner session work. */
export async function withSessionLoadPhase<T>(phase: SessionLoadPhase, run: () => Promise<T>): Promise<T> {
	const load = { phase, active: true };
	try {
		return await loadPhase.run(load, run);
	} finally {
		load.active = false;
	}
}

function inheritedPhase(): SessionLoadPhase | undefined {
	const load = loadPhase.getStore();
	return load?.active ? load.phase : undefined;
}

export function startSessionLoad(target: string, emit: SessionLoadListener) {
	const identity = { loadId: crypto.randomUUID(), target };
	let active = true;
	type LoadState<T> = T extends SessionLoadEvent ? Omit<T, keyof typeof identity> : never;
	const send = (state: LoadState<SessionLoadEvent>) => notify(emit, { ...state, ...identity });
	const end = (state: LoadState<SessionLoadEvent>) => {
		if (!active) return;
		active = false;
		send(state);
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

export async function withSessionLoadEvents<T>(
	target: string,
	emit: SessionLoadListener,
	run: (phase: SessionLoadPhase) => Promise<T>,
	isCancelled?: (value: T) => boolean,
): Promise<T> {
	const phase = inheritedPhase();
	if (phase) return run(phase);
	const load = startSessionLoad(target, emit);
	try {
		const value = await run(load.phase);
		load.finish(isCancelled?.(value));
		return value;
	} catch (error) {
		load.fail(error);
		throw error;
	}
}

export async function withInitialSessionLoad<T>(
	target: string,
	run: (phase: SessionLoadPhase) => Promise<T>,
	owner: (value: T) => object,
): Promise<T> {
	const phase = inheritedPhase();
	if (phase) return run(phase);
	const events: SessionLoadEvent[] = [];
	const result = await withSessionLoadEvents(
		target,
		(event) => {
			events.push(event);
			for (const listener of [...startupListeners]) notify(listener, event);
		},
		(phase) => withSessionLoadPhase(phase, () => run(phase)),
	);
	startupEvents.set(owner(result), events);
	return result;
}
