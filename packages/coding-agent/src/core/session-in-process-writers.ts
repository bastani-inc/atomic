/**
 * The managers this process opened on stored sessions, so that a write to a session that no session of this process
 * runs goes through the manager last opened on it, if any, and is never written past it (#7111). A manager opened while
 * such a write is in progress reads the session after it.
 */

import { asyncScope } from "./async-scope.ts";
import type { SessionStore } from "./storage/session/types.js";

/** A manager of a stored session, which may move to another session after it was opened. */
export interface InProcessSession {
	getSessionStore(): SessionStore;
	getSessionId(): string;
}

/** A write through a manager that no longer holds the session it was for: the manager moved to another session. */
export class SessionMovedError extends Error {
	constructor() {
		super("The session manager moved to another session");
		this.name = "SessionMovedError";
	}
}

const opened = new Map<string, WeakRef<InProcessSession>[]>();
const opening = new Map<string, Set<Promise<unknown>>>();
const writing = new Map<string, Promise<unknown>>();
/**
 * The sessions whose own write is opening them in the current async context: only the open {@link writeInProcess}'s
 * `alone` runs through `openForWrite`, never what the write starts after it.
 */
const writingAlone = asyncScope<ReadonlySet<string>>();
/** Forgets a manager once it is collected, so a session opened once and never again leaves nothing behind. */
const collected = new FinalizationRegistry<{ readonly id: string; readonly manager: WeakRef<InProcessSession> }>(
	({ id, manager }) => {
		const managers = opened.get(id)?.filter((held) => held !== manager);
		if (managers === undefined) return;
		if (managers.length === 0) opened.delete(id);
		else opened.set(id, managers);
	},
);
/** Stores whose descriptor does not tell their storage apart: each holds storage of its own, in memory. */
const isolatedStores = new WeakMap<SessionStore, number>();
let nextIsolatedStore = 0;

/**
 * The session `sessionId` of the storage `store` keeps. Its descriptor names that storage, also for another store of the
 * same storage, except for a store in memory, which alone holds its storage: it is told apart by the store itself.
 */
function key(store: SessionStore, sessionId: string): string {
	const { adapter, location, prefix } = store.descriptor;
	if (location === ":memory:") {
		let isolated = isolatedStores.get(store);
		if (isolated === undefined) {
			isolated = nextIsolatedStore++;
			isolatedStores.set(store, isolated);
		}
		return `${adapter}\0${location}\0${isolated}\0${sessionId}`;
	}
	return `${adapter}\0${location}\0${prefix ?? ""}\0${sessionId}`;
}

/** The session `manager` holds now. */
function keyOf(manager: InProcessSession): string {
	return key(manager.getSessionStore(), manager.getSessionId());
}

/** Whether `manager` holds now the session `sessionId` of the storage `store` keeps, rather than one it moved to. */
export function holdsSession(manager: InProcessSession, store: SessionStore, sessionId: string): boolean {
	return keyOf(manager) === key(store, sessionId);
}

/**
 * Opens `sessionId` of `store` with `open`, after a write {@link writeInProcess} has in progress on it. The write that
 * has the session on its own opens it for itself: that open neither waits for the write nor counts as a manager of the
 * session, as the write closes it again.
 */
export async function openInProcess<T extends InProcessSession>(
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
		noteOpenedInProcess(manager);
		return manager;
	} finally {
		pending.delete(done);
		if (pending.size === 0) opening.delete(id);
	}
}

/** `manager`, which this process created or opened on the session it holds, is the newest open on it. */
export function noteOpenedInProcess(manager: InProcessSession): void {
	const id = keyOf(manager);
	const reference = new WeakRef(manager);
	opened.set(id, [...(opened.get(id) ?? []).filter((held) => held.deref() !== undefined), reference]);
	collected.register(manager, { id, manager: reference });
}

/** @internal How many sessions this process holds a manager registration for; counted by tests. */
export function inProcessSessionCount(): number {
	return opened.size;
}

/** The managers opened on `id` that still hold it, oldest first: one moved to another session since is not one. */
function held(id: string): InProcessSession[] {
	const references = (opened.get(id) ?? []).filter((manager) => manager.deref() !== undefined);
	if (references.length === 0) opened.delete(id);
	else opened.set(id, references);
	return references.flatMap((reference) => {
		const manager = reference.deref();
		return manager !== undefined && keyOf(manager) === id ? [manager] : [];
	});
}

/**
 * Writes to `sessionId` of `store` once no manager of this process is being opened on it and no other such write runs:
 * through the manager last opened on it that still holds it (`through`), or else on its own (`alone`), which opens the
 * session itself with `SessionManager.open` inside `openForWrite`: that open, and only it, does not wait for the write.
 * Any other manager opened meanwhile, also one the write starts, reads the session after the write.
 *
 * A manager can move to another session after it was opened, also while the write waits on what it does first:
 * `through` writes only while `holds()`, asked again when its write runs, and rejects with {@link SessionMovedError}
 * otherwise, and the write then goes to the session through another manager that holds it, or on its own.
 */
export async function writeInProcess<M extends InProcessSession, T>(
	store: SessionStore,
	sessionId: string,
	through: (manager: M, holds: () => boolean) => Promise<T>,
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
		const manager = held(id).at(-1) as M | undefined;
		const run =
			manager === undefined
				? alone((open) => writingAlone.run(new Set([...(writingAlone.getStore() ?? []), id]), open))
				: through(manager, () => keyOf(manager) === id);
		writing.set(id, run);
		try {
			return await run;
		} catch (error) {
			if (manager === undefined || !(error instanceof SessionMovedError)) throw error;
		} finally {
			if (writing.get(id) === run) writing.delete(id);
		}
	}
}
