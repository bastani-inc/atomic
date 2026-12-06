/**
 * The managers this process opened on saved sessions, so that a write to a session that no session of this process
 * runs goes through the manager last opened on it, if any, and is never written past it (#7111). A manager opened while
 * such a write is in progress reads the session after it. A session is named by its store and id
 * ({@link storeSessionKey}) or, kept in a file of its own, by that file ({@link sessionFileKey}).
 */

import { resolve } from "node:path";
import type { SessionStore } from "./storage/session/types.js";

const opened = new Map<string, WeakRef<object>[]>();
const opening = new Map<string, Set<Promise<unknown>>>();
const writing = new Map<string, Promise<unknown>>();

/** The session `sessionId` of `store`. */
export function storeSessionKey(store: SessionStore, sessionId: string): string {
	const { adapter, location, prefix } = store.descriptor;
	return `store\0${adapter}\0${location}\0${prefix ?? ""}\0${sessionId}`;
}

/** The session kept in the file `path`. */
export function sessionFileKey(path: string): string {
	return `file\0${resolve(path)}`;
}

/** Opens the session `key` names with `open`, after a write {@link writeInProcess} has in progress on it. */
export async function openInProcess<T extends object>(key: string, open: () => Promise<T>): Promise<T> {
	const done = (async () => {
		await writing.get(key)?.catch(() => {});
		return open();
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

/** `manager`, which this process created or opened on the session each of `keys` names, is the newest open on it. */
export function noteOpenedInProcess(keys: readonly string[], manager: object): void {
	for (const key of keys) opened.set(key, [...held(key), new WeakRef(manager)]);
}

/** The managers still held on `key`, oldest first. */
function held(key: string): WeakRef<object>[] {
	const managers = (opened.get(key) ?? []).filter((manager) => manager.deref() !== undefined);
	if (managers.length === 0) opened.delete(key);
	else opened.set(key, managers);
	return managers;
}

/**
 * Writes to the session `key` names once no manager of this process is being opened on it and no other such write
 * runs: through the manager last opened on it while one is held (`through`), or else on its own (`alone`). A manager
 * opened meanwhile reads the session after the write.
 */
export async function writeInProcess<M extends object, T>(
	key: string,
	through: (manager: M) => Promise<T>,
	alone: () => Promise<T>,
): Promise<T> {
	for (;;) {
		const pending = opening.get(key);
		if (pending !== undefined) {
			await Promise.allSettled([...pending]);
			continue;
		}
		const previous = writing.get(key);
		if (previous !== undefined) {
			await previous.catch(() => {});
			continue;
		}
		const manager = held(key).at(-1)?.deref() as M | undefined;
		const run = manager === undefined ? alone() : through(manager);
		writing.set(key, run);
		try {
			return await run;
		} finally {
			if (writing.get(key) === run) writing.delete(key);
		}
	}
}
