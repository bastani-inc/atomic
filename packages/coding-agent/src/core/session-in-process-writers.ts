/**
 * The managers this process opened on stored sessions, so that a write to a session that no session of this process
 * runs goes through the manager last opened on it, if any, and is never written past it (#7111). A manager opened while
 * such a write is in progress reads the session after it.
 */

import { asyncScope } from "./async-scope.ts";
import type { SessionStore } from "./storage/session/types.js";

const opened = new Map<string, WeakRef<object>[]>();
const opening = new Map<string, Set<Promise<unknown>>>();
const writing = new Map<string, Promise<unknown>>();
/**
 * The sessions whose own write is opening them in the current async context: only the open {@link writeInProcess}'s
 * `alone` runs through `openForWrite`, never what the write starts after it.
 */
const writingAlone = asyncScope<ReadonlySet<string>>();
/** Forgets a manager once it is collected, so a session opened once and never again leaves nothing behind. */
const collected = new FinalizationRegistry<{ readonly id: string; readonly manager: WeakRef<object> }>(
	({ id, manager }) => {
		const managers = opened.get(id)?.filter((held) => held !== manager);
		if (managers === undefined) return;
		if (managers.length === 0) opened.delete(id);
		else opened.set(id, managers);
	},
);

function key(store: SessionStore, sessionId: string): string {
	const { adapter, location, prefix } = store.descriptor;
	return `${adapter}\0${location}\0${prefix ?? ""}\0${sessionId}`;
}

/**
 * Opens `sessionId` of `store` with `open`, after a write {@link writeInProcess} has in progress on it. The write that
 * has the session on its own opens it for itself: that open neither waits for the write nor counts as a manager of the
 * session, as the write closes it again.
 */
export async function openInProcess<T extends object>(
	store: SessionStore,
	sessionId: string,
	open: () => Promise<T>,
): Promise<T> {
	const id = key(store, sessionId);
	if (writingAlone.getStore()?.has(id)) return open();
	const done = (async () => {
		await writing.get(id)?.catch(() => {});
		return open();
	})();
	let pending = opening.get(id);
	if (pending === undefined) {
		pending = new Set();
		opening.set(id, pending);
	}
	pending.add(done);
	try {
		const manager = await done;
		noteOpenedInProcess(store, sessionId, manager);
		return manager;
	} finally {
		pending.delete(done);
		if (pending.size === 0) opening.delete(id);
	}
}

/** `manager`, which this process created or opened on `sessionId` of `store`, is the newest open on it. */
export function noteOpenedInProcess(store: SessionStore, sessionId: string, manager: object): void {
	const id = key(store, sessionId);
	const reference = new WeakRef(manager);
	opened.set(id, [...held(id), reference]);
	collected.register(manager, { id, manager: reference });
}

/** @internal How many sessions this process holds a manager registration for; counted by tests. */
export function inProcessSessionCount(): number {
	return opened.size;
}

/** The managers still held on `id`, oldest first. */
function held(id: string): WeakRef<object>[] {
	const managers = (opened.get(id) ?? []).filter((manager) => manager.deref() !== undefined);
	if (managers.length === 0) opened.delete(id);
	else opened.set(id, managers);
	return managers;
}

/**
 * Writes to `sessionId` of `store` once no manager of this process is being opened on it and no other such write runs:
 * through the manager last opened on it while one is held (`through`), or else on its own (`alone`), which opens the
 * session itself with `SessionManager.open` inside `openForWrite`: that open, and only it, does not wait for the write.
 * Any other manager opened meanwhile, also one the write starts, reads the session after the write.
 */
export async function writeInProcess<M extends object, T>(
	store: SessionStore,
	sessionId: string,
	through: (manager: M) => Promise<T>,
	alone: (openForWrite: <R>(open: () => Promise<R>) => Promise<R>) => Promise<T>,
): Promise<T> {
	const id = key(store, sessionId);
	for (;;) {
		const pending = opening.get(id);
		if (pending !== undefined) {
			await Promise.allSettled([...pending]);
			continue;
		}
		const previous = writing.get(id);
		if (previous !== undefined) {
			await previous.catch(() => {});
			continue;
		}
		const manager = held(id).at(-1)?.deref() as M | undefined;
		const run =
			manager === undefined
				? alone((open) => writingAlone.run(new Set([...(writingAlone.getStore() ?? []), id]), open))
				: through(manager);
		writing.set(id, run);
		try {
			return await run;
		} finally {
			if (writing.get(id) === run) writing.delete(id);
		}
	}
}
