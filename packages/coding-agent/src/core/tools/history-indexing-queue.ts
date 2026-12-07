import type { SessionSearchIndex, SessionStore } from "../storage/session/types.js";

/** How long a request to index a session next stands in the store, for whichever process catches up to see it. */
export const INDEXING_REQUEST_TTL_MS = 60 * 60_000;

/** What keeps a store's search index current in this process, as far as asking it to index a session next goes. */
export interface SessionIndexingQueue {
	/** Queues session `sessionId` to be indexed next; true when this process catches up the store's index. */
	prioritize(sessionId: string): boolean;
}

const queues = new WeakMap<SessionSearchIndex, SessionIndexingQueue>();

/** Records that `queue` keeps `index` current in this process, so searches of its store can ask it for a session. */
export function registerSessionIndexingQueue(index: SessionSearchIndex, queue: SessionIndexingQueue): void {
	queues.set(index, queue);
}

/**
 * Asks for session `sessionId` of `store` to be indexed next, as a search does that read many of its entries the index
 * doesn't cover yet. True when this process catches up `store`'s index, so the session is being indexed now; false
 * when only another process can, which the request in the store asks to. Never throws; never waits.
 */
export function queueSessionIndexing(store: SessionStore, sessionId: string): boolean {
	const index = store.searchIndex;
	if (index === undefined) return false;
	const queue = queues.get(index);
	if (queue !== undefined) return queue.prioritize(sessionId);
	void index.requestIndexing?.(sessionId, INDEXING_REQUEST_TTL_MS).catch(() => undefined);
	return false;
}
