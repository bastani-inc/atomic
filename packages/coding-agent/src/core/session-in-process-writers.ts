/**
 * The managers this process opened on saved sessions, so that a write to a session that no session of this process
 * runs goes through the manager last opened on it, if any, and is never written past it (#7111). A manager opened while
 * such a write is in progress reads the session after it. A session is named by its store and id
 * ({@link storeSessionKey}) and, kept in a file of its own, also by that file ({@link sessionFileKey}): a write names it
 * by every name it is opened by, so an open by either one waits for the write.
 */

import { resolve } from "node:path";
import type { SessionStore } from "./storage/session/types.js";

interface Opened {
	readonly manager: WeakRef<object>;
	/** The order managers were opened in, across every name of a session. */
	readonly order: number;
}

const opened = new Map<string, Opened[]>();
const opening = new Map<string, Set<Promise<unknown>>>();
const writing = new Map<string, Promise<unknown>>();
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
	const registration: Opened = { manager: new WeakRef(manager), order: nextOrder++ };
	for (const key of keys) {
		opened.set(key, [...held(key), registration]);
		collected.register(manager, { key, registration });
	}
}

/** @internal How many session names this process holds a manager registration for; counted by tests. */
export function inProcessSessionCount(): number {
	return opened.size;
}

/** The managers still held on `key`, oldest first. */
function held(key: string): Opened[] {
	const managers = (opened.get(key) ?? []).filter((held) => held.manager.deref() !== undefined);
	if (managers.length === 0) opened.delete(key);
	else opened.set(key, managers);
	return managers;
}

/**
 * Writes to the session `keys` name once no manager of this process is being opened on it by any of them and no other
 * such write runs: through the manager last opened on it while one is held (`through`), or else on its own (`alone`).
 * A manager opened meanwhile, by any of its names, reads the session after the write.
 */
export async function writeInProcess<M extends object, T>(
	keys: readonly string[],
	through: (manager: M) => Promise<T>,
	alone: () => Promise<T>,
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
			.flatMap((key) => held(key))
			.reduce<Opened | undefined>(
				(last, held) => (last === undefined || held.order > last.order ? held : last),
				undefined,
			);
		const manager = newest?.manager.deref() as M | undefined;
		const run = manager === undefined ? alone() : through(manager);
		for (const key of keys) writing.set(key, run);
		try {
			return await run;
		} finally {
			for (const key of keys) if (writing.get(key) === run) writing.delete(key);
		}
	}
}
