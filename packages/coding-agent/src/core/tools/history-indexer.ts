import { createHash } from "node:crypto";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { tryNativeAdvisoryLock } from "../lock-takeover.ts";
import { SessionNotFoundError, StoreClosedError } from "../storage/session/errors.js";
import type {
	SessionEntryAt,
	SessionSearchBacklogItem,
	SessionSearchIndex,
	SessionSearchText,
	SessionStore,
} from "../storage/session/types.js";
import { type RawEntryItem, searchTextsInWorker } from "./history-regex-worker.js";
import { HISTORY_TEXT_FORMAT, LARGE_ENTRY_BYTES, PAGE_CHARS, SKIPPED_TYPES } from "./history-session.ts";

/** The most entries one index write covers: a page as a search reads it. */
const INDEX_PAGE_SEQS = 256;
/** Consecutive writes another writer or a change to the session refused before the indexer leaves the session. */
const MAX_REFUSED_WRITES = 3;
/** Consecutive sessions that failed before a store's indexing stops: a store that fails them all is unusable. */
const MAX_FAILED_SESSIONS = 5;

const entryEncoder = new TextEncoder();

/**
 * How indexing one session ended: `complete` (the index reaches its last entry), `skipped` (a session of one small
 * entry, which a search reads as fast), `gone` (deleted), `contended` (other writers kept moving the index or the
 * session kept changing), `stopped` (by the signal), `failed` (an error, in `error`).
 */
export type SessionIndexOutcome = "complete" | "skipped" | "gone" | "contended" | "stopped" | "failed";

export interface SessionIndexResult {
	readonly sessionId: string;
	readonly outcome: SessionIndexOutcome;
	/** The last entry the index covers when indexing ended. */
	readonly indexedSeq: number;
	readonly lastSeq: number;
	/** The entries this call added to the index. */
	readonly addedEntries: number;
	readonly error?: Error;
}

export interface HistoryIndexOptions {
	/** Stops indexing after the write in progress; what was written stays. */
	readonly signal?: AbortSignal;
	/**
	 * Called after each write the index took, with the entries it added and how long reading, rendering and writing
	 * them took. The indexer waits for it before the next read, so it can keep the indexer to a share of the machine.
	 */
	readonly afterWrite?: (entries: number, elapsedMs: number) => Promise<void> | void;
}

/** False for a session of one entry that fits in one part: a search reads it as fast as the index would answer. */
function worthIndexing(lastSeq: number, texts: readonly SessionSearchText[]): boolean {
	return lastSeq > 1 || texts.some((item) => item.oversized === true || (item.parts?.length ?? 0) > 1);
}

/** An entry as the worker thread takes it: its stored JSON, or this thread's copy where the store parsed it. */
function rawItem(item: SessionEntryAt): RawEntryItem {
	return {
		seq: item.seq,
		chunks: item.rawChunks ?? [entryEncoder.encode(JSON.stringify(item.entry))],
		...(item.rawFormatVersion === undefined ? {} : { formatVersion: item.rawFormatVersion }),
	};
}

/**
 * Indexes session `sessionId` of `store` for history searches, from the last entry its index covers to its last
 * entry, a page at a time. Each page is read as stored JSON and parsed and rendered on a worker thread, as a search
 * renders it, and added only while the index still ends where this call last read it, for the same version of the
 * session: a search or another indexer that got there first, and a rewrite of the session, make the call read the
 * index again and go on from there. The index never moves back.
 */
export async function indexSessionHistory(
	store: SessionStore,
	sessionId: string,
	options: HistoryIndexOptions = {},
): Promise<SessionIndexResult> {
	const index = store.searchIndex;
	let addedEntries = 0;
	const result = (outcome: SessionIndexOutcome, indexedSeq: number, lastSeq: number, error?: Error) => ({
		sessionId,
		outcome,
		indexedSeq,
		lastSeq,
		addedEntries,
		...(error === undefined ? {} : { error }),
	});
	if (index === undefined || store.readEntryRange === undefined) return result("skipped", 0, 0);
	let indexedSeq = 0;
	let lastSeq = 0;
	try {
		let coverage = await index.coverage(sessionId, HISTORY_TEXT_FORMAT);
		if (coverage === undefined) return result("gone", 0, 0);
		indexedSeq = coverage.indexedSeq;
		lastSeq = coverage.lastSeq;
		let refused = 0;
		while (indexedSeq < lastSeq) {
			if (options.signal?.aborted) return result("stopped", indexedSeq, lastSeq);
			const started = performance.now();
			const page = await store.readEntryRange(sessionId, {
				fromSeq: indexedSeq + 1,
				toSeq: Math.min(lastSeq, indexedSeq + INDEX_PAGE_SEQS),
				maxChars: PAGE_CHARS,
				largeEntryBytes: LARGE_ENTRY_BYTES,
				skipTypes: SKIPPED_TYPES,
				raw: true,
				...(options.signal === undefined ? {} : { signal: options.signal }),
			});
			const texts = await searchTextsInWorker(page.entries.map(rawItem), SKIPPED_TYPES, options.signal);
			if (!worthIndexing(page.lastSeq, texts)) return result("skipped", indexedSeq, page.lastSeq);
			const throughSeq = page.throughSeq;
			const extended = await index.extend(sessionId, HISTORY_TEXT_FORMAT, indexedSeq, throughSeq, texts, {
				generation: coverage.generation,
				revision: coverage.revision,
				...(options.signal === undefined ? {} : { signal: options.signal }),
			});
			lastSeq = Math.max(lastSeq, page.lastSeq);
			if (extended) {
				const entries = throughSeq - indexedSeq;
				addedEntries += entries;
				indexedSeq = throughSeq;
				refused = 0;
				await options.afterWrite?.(entries, performance.now() - started);
				continue;
			}
			// Another writer moved the index, or the session was rewritten or deleted: go on from what the index holds now.
			if (++refused > MAX_REFUSED_WRITES) return result("contended", indexedSeq, lastSeq);
			coverage = await index.coverage(sessionId, HISTORY_TEXT_FORMAT);
			if (coverage === undefined) return result("gone", indexedSeq, lastSeq);
			indexedSeq = coverage.indexedSeq;
			lastSeq = coverage.lastSeq;
		}
	} catch (error) {
		if (options.signal?.aborted) return result("stopped", indexedSeq, lastSeq);
		if (error instanceof SessionNotFoundError) return result("gone", indexedSeq, lastSeq);
		throw error;
	}
	return result("complete", indexedSeq, lastSeq);
}

/**
 * The sessions of `index` it does not cover through their last entry, most recently modified first, read a bounded
 * page at a time.
 */
export async function historyIndexBacklog(
	index: SessionSearchIndex,
	signal?: AbortSignal,
	betweenPages?: () => Promise<void>,
): Promise<SessionSearchBacklogItem[]> {
	if (index.backlog === undefined) return [];
	const items: SessionSearchBacklogItem[] = [];
	for (let after: string | undefined; ; ) {
		signal?.throwIfAborted();
		const page = await index.backlog(HISTORY_TEXT_FORMAT, after === undefined ? {} : { after });
		items.push(...page.items);
		if (page.next === undefined) break;
		after = page.next;
		await betweenPages?.();
	}
	return items.sort((a, b) =>
		a.modifiedAt === b.modifiedAt ? (a.sessionId < b.sessionId ? -1 : 1) : a.modifiedAt < b.modifiedAt ? 1 : -1,
	);
}

export interface StoreIndexOptions extends HistoryIndexOptions {
	/** Called as each session's indexing ends. */
	readonly onSession?: (result: SessionIndexResult) => void;
}

export interface StoreIndexResult {
	/** Sessions whose indexing ended, whatever the outcome. */
	readonly sessions: number;
	/** Entries added to the index. */
	readonly addedEntries: number;
	/** Whether the signal stopped indexing before the last session. */
	readonly stopped: boolean;
}

/**
 * Indexes every session of `store` that its search index does not cover through its last entry, most recently
 * modified first, so the sessions a search most likely reads are indexed first. A failure in one session is reported
 * through `onSession` and indexing goes on with the next; five failures in a row stop it with the last error.
 */
export async function indexStoreHistory(
	store: SessionStore,
	options: StoreIndexOptions = {},
): Promise<StoreIndexResult> {
	const index = store.searchIndex;
	if (index === undefined) return { sessions: 0, addedEntries: 0, stopped: false };
	let backlog: SessionSearchBacklogItem[];
	try {
		backlog = await historyIndexBacklog(index, options.signal);
	} catch (error) {
		if (options.signal?.aborted) return { sessions: 0, addedEntries: 0, stopped: true };
		throw error;
	}
	return indexSessions(store, backlog, options);
}

async function indexSessions(
	store: SessionStore,
	backlog: readonly Pick<SessionSearchBacklogItem, "sessionId" | "indexedSeq" | "lastSeq">[],
	options: StoreIndexOptions,
): Promise<StoreIndexResult> {
	let sessions = 0;
	let addedEntries = 0;
	let failures = 0;
	for (const item of backlog) {
		if (options.signal?.aborted) return { sessions, addedEntries, stopped: true };
		let ended: SessionIndexResult;
		try {
			ended = await indexSessionHistory(store, item.sessionId, options);
		} catch (error) {
			if (options.signal?.aborted) return { sessions, addedEntries, stopped: true };
			const failed = error instanceof Error ? error : new Error(String(error));
			if (++failures >= MAX_FAILED_SESSIONS) throw failed;
			ended = {
				sessionId: item.sessionId,
				outcome: "failed",
				indexedSeq: item.indexedSeq,
				lastSeq: item.lastSeq,
				addedEntries: 0,
				error: failed,
			};
		}
		if (ended.outcome !== "failed") failures = 0;
		sessions++;
		addedEntries += ended.addedEntries;
		options.onSession?.(ended);
		if (ended.outcome === "stopped") return { sessions, addedEntries, stopped: true };
	}
	return { sessions, addedEntries, stopped: false };
}

/** How long after a write its session is indexed, so a burst of writes is indexed together. */
const WRITE_INDEX_DELAY_MS = 100;
/** A session written now whose index lags by more entries is left to the background backfill. */
const WRITE_INDEX_MAX_LAG = 4_096;
/** How long the backfill waits after the last write this process saw before it goes on. */
const BACKFILL_QUIET_MS = 1_000;
/** The share of the time the backfill works: after each write it rests four times as long as the write took. */
const BACKFILL_REST_FACTOR = 4;
/** How often a backfill that finished, or that another process holds, looks again. */
const BACKFILL_RECHECK_MS = 10 * 60_000;
/** How long the backfill waits after its first start, so the session it starts with comes up first. */
const BACKFILL_START_DELAY_MS = 5_000;

export interface HistoryIndexingOptions {
	/**
	 * The file whose operating-system advisory lock lets one process at a time backfill the store: the sessions the
	 * index does not cover yet, most recently modified first. No backfill without it.
	 */
	readonly backfillLock?: string;
	/** Told of each failure; indexing goes on. */
	readonly onError?: (error: Error) => void;
}

/**
 * Keeps a store's history search index current while this process runs: each session this process writes is
 * indexed about a tenth of a second after the write commits, and, in the process that holds `backfillLock`, the
 * sessions the index does not cover yet are indexed in the background, most recently modified first, at a fifth of
 * the time at most, and only while this process has not written for a second. Entries are parsed and rendered on a
 * worker thread and written by the database's own thread. Undefined for a store whose index is not told of writes.
 */
export function startHistoryIndexing(
	store: SessionStore,
	options: HistoryIndexingOptions = {},
): HistoryIndexing | undefined {
	const index = store.searchIndex;
	if (index?.onWritten === undefined || store.readEntryRange === undefined) return undefined;
	return new HistoryIndexing(store, index, options);
}

export class HistoryIndexing {
	private readonly store: SessionStore;
	private readonly index: SessionSearchIndex;
	private readonly options: HistoryIndexingOptions;
	private readonly controller = new AbortController();
	private readonly unsubscribe: () => void;
	/** Sessions written since they were last indexed. */
	private readonly written = new Set<string>();
	/** Sessions written while their index lagged too far: the backfill takes them first. */
	private readonly lagging = new Set<string>();
	private lastWriteAt = Number.NEGATIVE_INFINITY;
	private writeTimer: ReturnType<typeof setTimeout> | undefined;
	private writeIndexing: Promise<void> | undefined;
	private readonly backfilling: Promise<void> | undefined;
	private wakeBackfill: (() => void) | undefined;

	constructor(store: SessionStore, index: SessionSearchIndex, options: HistoryIndexingOptions) {
		this.store = store;
		this.index = index;
		this.options = options;
		this.unsubscribe = index.onWritten!((sessionId) => this.noteWritten(sessionId));
		if (options.backfillLock !== undefined) this.backfilling = this.backfill(options.backfillLock);
	}

	/** Stops indexing after the writes in progress, and releases the backfill lock. */
	async stop(): Promise<void> {
		this.unsubscribe();
		this.controller.abort(new Error("History indexing stopped"));
		if (this.writeTimer !== undefined) clearTimeout(this.writeTimer);
		this.wakeBackfill?.();
		await Promise.allSettled([this.writeIndexing, this.backfilling]);
	}

	private get stopped(): boolean {
		return this.controller.signal.aborted;
	}

	private noteWritten(sessionId: string): void {
		if (this.stopped) return;
		this.written.add(sessionId);
		this.lastWriteAt = performance.now();
		if (this.writeTimer !== undefined || this.writeIndexing !== undefined) return;
		this.writeTimer = setTimeout(() => {
			this.writeTimer = undefined;
			this.writeIndexing = this.indexWritten().finally(() => {
				this.writeIndexing = undefined;
				if (this.written.size > 0 && !this.stopped) this.noteWritten(this.written.values().next().value!);
			});
		}, WRITE_INDEX_DELAY_MS);
		this.writeTimer.unref?.();
	}

	private async indexWritten(): Promise<void> {
		while (this.written.size > 0 && !this.stopped) {
			const sessionId = this.written.values().next().value!;
			this.written.delete(sessionId);
			try {
				const coverage = await this.index.coverage(sessionId, HISTORY_TEXT_FORMAT);
				if (coverage === undefined) continue;
				if (coverage.lastSeq - coverage.indexedSeq > WRITE_INDEX_MAX_LAG) {
					this.lagging.add(sessionId);
					this.wakeBackfill?.();
					continue;
				}
				await indexSessionHistory(this.store, sessionId, { signal: this.controller.signal });
			} catch (error) {
				if (!this.stopped) this.fail(error);
			}
		}
	}

	private fail(error: unknown): void {
		// A closed store has nothing more to index.
		if (error instanceof StoreClosedError) void this.stop();
		else this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
	}

	/** Waits `ms`, or less when woken or stopped. */
	private async rest(ms: number): Promise<void> {
		if (this.stopped) return;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(done, ms);
			timer.unref?.();
			function done() {
				clearTimeout(timer);
				resolve();
			}
			this.wakeBackfill = done;
		});
		this.wakeBackfill = undefined;
	}

	/** Waits until this process has not written for {@link BACKFILL_QUIET_MS}. */
	private async quiet(): Promise<void> {
		for (;;) {
			const since = performance.now() - this.lastWriteAt;
			if (since >= BACKFILL_QUIET_MS || this.stopped) return;
			await sleep(BACKFILL_QUIET_MS - since, undefined, { ref: false, signal: this.controller.signal });
		}
	}

	private async backfill(lockPath: string): Promise<void> {
		let lock: { release(): void } | null = null;
		try {
			await this.rest(BACKFILL_START_DELAY_MS);
			while (!this.stopped) {
				lock ??= tryNativeAdvisoryLock(lockPath) ?? null;
				if (lock === null) {
					// Another process backfills this store; take over if it ends.
					await this.rest(BACKFILL_RECHECK_MS);
					continue;
				}
				await this.backfillOnce();
				if (this.lagging.size === 0) await this.rest(BACKFILL_RECHECK_MS);
			}
		} catch (error) {
			if (!this.stopped) this.fail(error);
		} finally {
			lock?.release();
		}
	}

	private async backfillOnce(): Promise<void> {
		const signal = this.controller.signal;
		const pace = async (_entries: number, elapsedMs: number) => {
			await sleep(elapsedMs * BACKFILL_REST_FACTOR, undefined, { ref: false, signal });
			await this.quiet();
		};
		const lagging = [...this.lagging];
		this.lagging.clear();
		await this.quiet();
		const backlog = await historyIndexBacklog(this.index, signal, () => pace(0, 10));
		const order = [
			...lagging.map((sessionId) => ({ sessionId, indexedSeq: 0, lastSeq: 0 })),
			...backlog.filter((item) => !lagging.includes(item.sessionId)),
		];
		await indexSessions(this.store, order, {
			signal,
			afterWrite: pace,
			onSession: (ended) => {
				if (ended.error !== undefined) this.fail(ended.error);
			},
		});
	}
}

const kept = new WeakMap<SessionStore, HistoryIndexing>();

/**
 * Where the lock that lets one process at a time backfill `store`'s index lives: beside a SQLite file, so every
 * process that opens the file finds it, or in `agentDir` for a database elsewhere, named after its location.
 * Undefined for a store with no lasting location.
 */
export function historyIndexLockPath(store: SessionStore, agentDir: string): string | undefined {
	const { adapter, location } = store.descriptor;
	const prefix = (store.descriptor as { readonly prefix?: string }).prefix;
	if (location === "" || location === ":memory:" || location.includes("mode=memory")) return undefined;
	if (adapter === "node-sqlite" && !location.startsWith("file:"))
		return `${location}${prefix === undefined ? "" : `-${prefix}`}-search-index.lock`;
	const key = createHash("sha256")
		.update(`${adapter}\0${location}\0${prefix ?? ""}`)
		.digest("hex")
		.slice(0, 32);
	return join(agentDir, `search-index-${key}.lock`);
}

/**
 * Keeps `store`'s history search index current for as long as this process runs, once per store: see
 * {@link startHistoryIndexing}. It stops when the store closes.
 */
export function keepHistoryIndexed(store: SessionStore, agentDir: string): HistoryIndexing | undefined {
	const running = kept.get(store);
	if (running !== undefined) return running;
	const lock = historyIndexLockPath(store, agentDir);
	const indexing = startHistoryIndexing(store, lock === undefined ? {} : { backfillLock: lock });
	if (indexing !== undefined) kept.set(store, indexing);
	return indexing;
}

/**
 * Whether a process is backfilling `store`'s index now: `running` when another holder has the lock at `lockPath`,
 * `idle` when none has, `unknown` where this system has no advisory locks to tell.
 */
export function historyBackfillState(lockPath: string | undefined): "running" | "idle" | "unknown" {
	if (lockPath === undefined) return "unknown";
	const lock = tryNativeAdvisoryLock(lockPath);
	if (lock === undefined) return "unknown";
	if (lock === null) return "running";
	lock.release();
	return "idle";
}
