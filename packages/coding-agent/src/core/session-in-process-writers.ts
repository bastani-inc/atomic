/**
 * The managers this process opened on saved sessions, so that a write to a session that no session of this process
 * runs goes through the manager last opened on it, if any, and is never written past it (#7111). A manager opened while
 * such a write is in progress reads the session after it. A session is named by its store and id
 * ({@link storeSessionKey}) and, kept in a file of its own, also by that file ({@link sessionFileKey}): a write names it
 * by every name it is opened by, so an open by either one waits for the write.
 */

import { resolve } from "node:path";
import { asyncScope } from "./async-scope.ts";
import type { SessionStore } from "./storage/session/types.js";

/** A manager of a saved session, which may move to another session after it was opened. */
export interface InProcessSession {
	getSessionStore(): SessionStore;
	getSessionId(): string;
	getSessionFile(): string | undefined;
}

/** A write through a manager that no longer holds the session it was for: the manager moved to another session. */
export class SessionMovedError extends Error {
	constructor() {
		super("The session manager moved to another session");
		this.name = "SessionMovedError";
	}
}

interface Opened {
	readonly manager: WeakRef<InProcessSession>;
	/** The order managers were opened in, across every name of a session. */
	readonly order: number;
}

const opened = new Map<string, Opened[]>();
const opening = new Map<string, Set<Promise<unknown>>>();
const writing = new Map<string, Promise<unknown>>();
/**
 * The session names whose own write is opening them in the current async context: only the open {@link writeInProcess}'s
 * `alone` runs through {@link OpenForWrite}, never what the write starts after it.
 */
const writingAlone = asyncScope<ReadonlySet<string>>();
let nextOrder = 0;
/** Forgets a manager once it is collected, so a session opened once and never again leaves nothing behind. */
const collected = new FinalizationRegistry<{ readonly key: string; readonly registration: Opened }>(
	({ key, registration }) => {
		const managers = opened.get(key)?.filter((held) => held !== registration);
		if (managers === undefined) return;
		if (managers.length === 0) opened.delete(key);
		else opened.set(key, managers);
	},
);
/** Stores whose descriptor does not tell their storage apart: each holds storage of its own, in memory. */
const isolatedStores = new WeakMap<SessionStore, number>();
let nextIsolatedStore = 0;

/**
 * The session `sessionId` of the storage `store` keeps. Its descriptor names that storage, also for another store of the
 * same storage, except for a store in memory, which alone holds its storage: it is told apart by the store itself.
 */
export function storeSessionKey(store: SessionStore, sessionId: string): string {
	const { adapter, location, prefix } = store.descriptor;
	if (location === ":memory:") {
		let isolated = isolatedStores.get(store);
		if (isolated === undefined) {
			isolated = nextIsolatedStore++;
			isolatedStores.set(store, isolated);
		}
		return `store\0${adapter}\0${location}\0${isolated}\0${sessionId}`;
	}
	return `store\0${adapter}\0${location}\0${prefix ?? ""}\0${sessionId}`;
}

/** The session kept in the file `path`. */
export function sessionFileKey(path: string): string {
	return `file\0${resolve(path)}`;
}

/** Every name of the session `manager` holds now: by its store and, kept in a file of its own, by that file. */
function namesOf(manager: InProcessSession): string[] {
	const file = manager.getSessionFile();
	return [
		storeSessionKey(manager.getSessionStore(), manager.getSessionId()),
		...(file === undefined ? [] : [sessionFileKey(file)]),
	];
}

/**
 * Whether `manager` holds now the session `sessionId`, by one of the names `keys` give it, rather than one it moved to:
 * a file of its own that now holds another session is not that session.
 */
export function holdsSession(manager: InProcessSession, sessionId: string, keys: readonly string[]): boolean {
	return manager.getSessionId() === sessionId && namesOf(manager).some((name) => keys.includes(name));
}

/**
 * Opens the session `key` names with `open`, after a write {@link writeInProcess} has in progress on it. The write that
 * has the session on its own opens it for itself: `open` runs at once with `forWrite` true, and the manager it returns
 * is the write's only, which it closes again, so it is no open of the session's to note or to write through.
 */
export async function openInProcess<T extends object>(
	key: string,
	open: (forWrite: boolean) => Promise<T>,
): Promise<T> {
	if (writingAlone.getStore()?.has(key)) return open(true);
	const done = (async () => {
		await writing.get(key)?.catch(() => {});
		return open(false);
	})();
	let pending = opening.get(key);
	if (pending === undefined) {
		pending = new Set();
		opening.set(key, pending);
	}
	pending.add(done);
	try {
		return await done;
	} finally {
		pending.delete(done);
		if (pending.size === 0) opening.delete(key);
	}
}

/** `manager`, which this process created or opened on the session it holds, is the newest open on it, by every name. */
export function noteOpenedInProcess(manager: InProcessSession): void {
	const registration: Opened = { manager: new WeakRef(manager), order: nextOrder++ };
	for (const key of namesOf(manager)) {
		opened.set(key, [...registered(key), registration]);
		collected.register(manager, { key, registration });
	}
}

/** @internal How many session names this process holds a manager registration for; counted by tests. */
export function inProcessSessionCount(): number {
	return opened.size;
}

/** The registrations on `key` whose manager is not collected, oldest first. */
function registered(key: string): Opened[] {
	const managers = (opened.get(key) ?? []).filter((held) => held.manager.deref() !== undefined);
	if (managers.length === 0) opened.delete(key);
	else opened.set(key, managers);
	return managers;
}

/**
 * Runs `open`, the `SessionManager.open` of the session a write has on its own, as that write's own open. `also` names
 * the session by any other name `open` opens it by, such as a store the write opened for it.
 */
export type OpenForWrite = <R>(open: () => Promise<R>, also?: readonly string[]) => Promise<R>;

/**
 * Writes to the session `sessionId`, which `keys` name, once no manager of this process is being opened on it by any of them and no other
 * such write runs: through the manager last opened on it that still holds it (`through`), or else on its own (`alone`),
 * which opens the session itself with `SessionManager.open` inside `openForWrite`: that open, and only it, does not wait
 * for the write. Any other manager opened meanwhile, by any of its names and also one the write starts, reads the session
 * after the write.
 *
 * A manager can move to another session after it was opened, also while the write waits on what it does first:
 * `through` writes only while `holds()`, asked again when its write runs, and rejects with {@link SessionMovedError}
 * otherwise, and the write then goes to the session through another manager that holds it, or on its own.
 */
export async function writeInProcess<M extends InProcessSession, T>(
	sessionId: string,
	keys: readonly string[],
	through: (manager: M, holds: () => boolean) => Promise<T>,
	alone: (openForWrite: OpenForWrite) => Promise<T>,
): Promise<T> {
	for (;;) {
		const pending = keys.flatMap((key) => [...(opening.get(key) ?? [])]);
		if (pending.length > 0) {
			await Promise.allSettled(pending);
			continue;
		}
		const previous = keys.flatMap((key) => {
			const write = writing.get(key);
			return write === undefined ? [] : [write];
		});
		if (previous.length > 0) {
			await Promise.allSettled(previous);
			continue;
		}
		const newest = keys
			.flatMap((key) => registered(key))
			.filter((held) => {
				const manager = held.manager.deref();
				return manager !== undefined && holdsSession(manager, sessionId, keys);
			})
			.reduce<Opened | undefined>(
				(last, held) => (last === undefined || held.order > last.order ? held : last),
				undefined,
			);
		const manager = newest?.manager.deref() as M | undefined;
		const run =
			manager === undefined
				? alone((open, also = []) =>
						writingAlone.run(new Set([...(writingAlone.getStore() ?? []), ...keys, ...also]), open),
					)
				: through(manager, () => holdsSession(manager, sessionId, keys));
		for (const key of keys) writing.set(key, run);
		try {
			return await run;
		} catch (error) {
			if (manager === undefined || !(error instanceof SessionMovedError)) throw error;
		} finally {
			for (const key of keys) if (writing.get(key) === run) writing.delete(key);
		}
	}
}
