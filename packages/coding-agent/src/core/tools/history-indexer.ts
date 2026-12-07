import { randomUUID } from "node:crypto";
import { setLongInterval, setLongTimeout, sleepFor } from "@bastani/atomic-timers";
import { reportDebugAsync } from "../debug.ts";
import { SessionNotFoundError, StoreClosedError } from "../storage/session/errors.js";
import { type SqlSearchExtendOptions, SqlSessionSearchIndex } from "../storage/session/session-search-index.js";
import type {
	SessionEntryAt,
	SessionSearchBacklogItem,
	SessionSearchIndex,
	SessionSearchText,
	SessionStore,
} from "../storage/session/types.js";
import {
	CATCH_UP_COST_PER_BACKLOG_PAGE,
	CatchUpPacer,
	catchUpCost,
	machineLoadPerCpu,
} from "./history-catch-up-pacing.ts";
import {
	INDEXING_REQUEST_TTL_MS,
	registerSessionIndexingQueue,
	type SessionIndexingQueue,
} from "./history-indexing-queue.ts";
import { type RawEntryItem, searchTextsInWorker } from "./history-regex-worker.js";
import { HISTORY_TEXT_FORMAT, LARGE_ENTRY_BYTES, SKIPPED_TYPES } from "./history-session.js";

/** The most entries one page of the indexer covers. */
const INDEX_PAGE_SEQS = 1_024;
/** The most characters of stored entries one page of the indexer reads, past its first entry: one index write each. */
const INDEX_PAGE_CHARS = 256 * 1024;
/** Consecutive writes another writer or a change to the session refused before the indexer leaves the session. */
const MAX_REFUSED_WRITES = 3;
/** Consecutive sessions that failed before a store's indexing stops: a store that fails them all is unusable. */
const MAX_FAILED_SESSIONS = 5;

const entryEncoder = new TextEncoder();

/**
 * How indexing one session ended: `complete` (the index reaches its last entry), `skipped` (the store keeps no index),
 * `gone` (deleted), `contended` (other writers kept moving the index or the session kept changing), `stopped` (by the
 * signal), `failed` (an error, in `error`).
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
	/** Writes only while this holder has the index's backfill lease: see `SessionSearchIndex.claimBackfill`. */
	readonly lease?: string;
	/**
	 * Called after each write the index took, with the entries it added, how long reading, rendering and writing them
	 * took, and the characters of search text it added. The indexer waits for it before the next read, so it can keep
	 * the indexer to a share of the machine.
	 */
	readonly afterWrite?: (entries: number, elapsedMs: number, chars: number, writeMs: number) => Promise<void> | void;
	/** Indexes no further than this entry, as when the session held only this many: a list of sessions taken earlier. */
	readonly untilSeq?: number;
	/** Merges the index's older segments after each write too: see `SqlSearchExtendOptions.mergeBacklog`. */
	readonly mergeBacklog?: boolean;
}

/** The characters of search text `texts` holds, in all their parts. */
function searchTextChars(texts: readonly SessionSearchText[]): number {
	let chars = 0;
	for (const item of texts) {
		chars += item.text?.length ?? 0;
		for (const part of item.parts ?? []) chars += part.length;
	}
	return chars;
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
	const result = (outcome: SessionIndexOutcome, indexedSeq: number, lastSeq: number) => ({
		sessionId,
		outcome,
		indexedSeq,
		lastSeq,
		addedEntries,
	});
	if (index === undefined || store.readEntryRange === undefined) return result("skipped", 0, 0);
	let indexedSeq = 0;
	let lastSeq = 0;
	try {
		let coverage = await index.coverage(sessionId, HISTORY_TEXT_FORMAT);
		if (coverage === undefined) return result("gone", 0, 0);
		indexedSeq = coverage.indexedSeq;
		// The entries the session holds now. Entries saved during this pass wait for the next one, which their save
		// queues: a session saved to as fast as it is indexed would otherwise hold the pass, and every session written
		// after it, for as long as it keeps growing.
		lastSeq = Math.min(coverage.lastSeq, options.untilSeq ?? Number.POSITIVE_INFINITY);
		// A session's index starts empty, in a write of its own that, unlike the writes of text, doesn't compare the
		// session's revision, which every save changes: on a session saved to every few milliseconds that comparison
		// refuses every first write of text. That write starts the index under a generation of its own, which the writes
		// after it then name: a rewrite of the session forgets it, so text read before a rewrite is never written after
		// it. It names no generation itself, since the one the coverage gave may be one a rewrite already forgot, and
		// the coverage is read again after it, before any entry is read, for the generation it started.
		if (indexedSeq === 0 && lastSeq > 0) {
			await index.extend(sessionId, HISTORY_TEXT_FORMAT, 0, 0, [], {
				...(options.signal === undefined ? {} : { signal: options.signal }),
				...(options.lease === undefined ? {} : { lease: options.lease }),
			});
			coverage = await index.coverage(sessionId, HISTORY_TEXT_FORMAT);
			if (coverage === undefined) return result("gone", 0, 0);
			indexedSeq = coverage.indexedSeq;
			lastSeq = Math.min(lastSeq, coverage.lastSeq);
		}
		let refused = 0;
		while (indexedSeq < lastSeq) {
			if (options.signal?.aborted) return result("stopped", indexedSeq, lastSeq);
			const started = performance.now();
			const page = await store.readEntryRange(sessionId, {
				fromSeq: indexedSeq + 1,
				toSeq: Math.min(lastSeq, indexedSeq + INDEX_PAGE_SEQS),
				maxChars: INDEX_PAGE_CHARS,
				largeEntryBytes: LARGE_ENTRY_BYTES,
				skipTypes: SKIPPED_TYPES,
				raw: true,
				...(options.signal === undefined ? {} : { signal: options.signal }),
			});
			const texts = await searchTextsInWorker(page.entries.map(rawItem), SKIPPED_TYPES, options.signal);
			const throughSeq = page.throughSeq;
			// `mergeBacklog` is the built-in index's own option: another store's index gets the options every index takes.
			const extendOptions: SqlSearchExtendOptions = {
				generation: coverage.generation,
				revision: coverage.revision,
				...(options.signal === undefined ? {} : { signal: options.signal }),
				...(options.lease === undefined ? {} : { lease: options.lease }),
				...(options.mergeBacklog === undefined || !(index instanceof SqlSessionSearchIndex)
					? {}
					: { mergeBacklog: options.mergeBacklog }),
			};
			const writeStarted = performance.now();
			const extended = await index.extend(
				sessionId,
				HISTORY_TEXT_FORMAT,
				indexedSeq,
				throughSeq,
				texts,
				extendOptions,
			);
			const writeMs = performance.now() - writeStarted;
			if (extended) {
				const entries = throughSeq - indexedSeq;
				addedEntries += entries;
				indexedSeq = throughSeq;
				refused = 0;
				await options.afterWrite?.(entries, performance.now() - started, searchTextChars(texts), writeMs);
				continue;
			}
			// Another writer moved the index, or the session was rewritten or deleted: go on from what the index holds now.
			if (++refused > MAX_REFUSED_WRITES) return result("contended", indexedSeq, lastSeq);
			coverage = await index.coverage(sessionId, HISTORY_TEXT_FORMAT);
			if (coverage === undefined) return result("gone", indexedSeq, lastSeq);
			indexedSeq = coverage.indexedSeq;
			lastSeq = Math.min(lastSeq, coverage.lastSeq);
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
			// A session listed with its last entry goes no further than that entry: what it held when it was listed.
			ended = await indexSessionHistory(
				store,
				item.sessionId,
				item.lastSeq > 0 ? { ...options, untilSeq: item.lastSeq } : options,
			);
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
/**
 * After each index write of a session this process wrote, its indexing rests this many times as long as the write took
 * (a rest under a millisecond is skipped). On a store busy with other writes each index write waits longer to commit, so
 * the indexing rests longer too, which leaves more of the store's time to saves and searches. Measured with 30 subagents saving and searching at
 * once on a 2.8 GB indexed SQLite store, 16 minutes per run, search p95 / slowest: no rest 12-17 s / 41-52 s, three
 * times 5.9 s / 11.7 s, seven times 5.5-5.6 s / 5.9-6.2 s, and the same store without an index 5.3 s / 5.8 s.
 */
const WRITE_INDEX_REST_FACTOR = 7;
/**
 * While this many sessions or more wait for their turn of write-time indexing, it doesn't rest after a write: it is
 * falling behind, and a rest would only let it fall further. Measured with 200 subagents saving at once for 45 minutes,
 * resting after every write left 119 of 532 new sessions unindexed at the end, the oldest for 24.6 minutes, against
 * none older than 6 seconds without the rest. With 30 subagents no more than 31 sessions ever wait, so the
 * measurements above stand.
 */
const WRITE_INDEX_REST_QUEUE = 32;
/**
 * The most entries one turn indexes of a session this process wrote. A session far behind goes on in its next turn,
 * after the sessions written before it, so it catches up while they keep theirs current.
 */
const WRITE_TURN_ENTRIES = 4_096;
/**
 * The most sessions this process remembers having given a turn. A session it forgot that saves again has its next turn
 * ahead, as a new session does.
 */
const TURNED_SESSIONS = 1_024;
/** How long the catch-up waits after the last write this process saw before it goes on. */
const BACKFILL_QUIET_MS = 1_000;
/**
 * After this long without a write by this process, its session counts as idle: the catch-up of older sessions sleeps
 * less (`CATCH_UP_IDLE_COST_DELAY_MS`), and a session asked for next is indexed without rest.
 */
const BACKFILL_IDLE_MS = 30_000;
/**
 * The share of the time the catch-up works on a session asked for next: after each write it rests four times as long
 * as the write took.
 */
const BACKFILL_REST_FACTOR = 4;
/** How often the catch-up of older sessions looks for requests other processes made, between its writes. */
const INDEXING_REQUEST_POLL_MS = 5_000;
/** The most requests one look reads. */
const INDEXING_REQUESTS_PAGE = 64;
/**
 * How indexing a session asked for next ends when the request is served: indexed, gone, or in a store that keeps no
 * index. Any other ending leaves the request for a later try.
 */
const SERVED_OUTCOMES: ReadonlySet<SessionIndexOutcome> = new Set(["complete", "gone", "skipped"]);
/** How often a catch-up that finished, or that another process holds, looks again. */
const BACKFILL_RECHECK_MS = 10 * 60_000;
/** How long the catch-up waits after it starts, so the session that started it comes up first. */
const BACKFILL_START_DELAY_MS = 5_000;
/** A catch-up that has waited this long for its session to stop saving counts as paused in `atomic storage index status`. */
const BACKFILL_PAUSED_AFTER_MS = 5_000;
/** How long the catch-up's lease lasts without renewal; it is renewed every quarter of that while it holds it. */
const BACKFILL_LEASE_MS = 60_000;

export interface HistoryIndexingOptions {
	/**
	 * Whether to catch up, in the background, the sessions the index does not cover yet, most recently modified first:
	 * one process at a time does, across every process that shares the store, the one that holds the store's lease.
	 */
	readonly backfill?: boolean;
	/**
	 * Told of a failure in plain words, once for each thing that failed (taking the lease, renewing it, giving it up,
	 * listing the sessions, indexing a session, following the store's writes); indexing goes on where it can.
	 */
	readonly onError?: (error: Error) => void;
	/**
	 * Whether the catch-up of older sessions backs off while the engine or the machine is busy (`CatchUpPacer`), which
	 * it does by default. Without it the catch-up still sleeps by cost, so it goes at the same pace whatever the load.
	 */
	readonly backOffWhenBusy?: boolean;
}

/**
 * Keeps a store's history search index current while this process runs: each session this process writes is
 * indexed about a tenth of a second after the write commits, and, with `backfill`, the sessions the index does not
 * cover yet are indexed in the background, most recently modified first, by one process at a time, paced by cost and
 * backing off while the engine or the machine is busy (`CatchUpPacer`), and only while this process has not written
 * for a second. Entries are parsed and rendered on a
 * worker thread and written by the database's own thread. It stops when the store closes, and the store waits for its
 * writes in progress. A failure of the store or its index is reported through `onError` and never thrown or left
 * unhandled. Undefined for a store whose index is not told of writes, or that refused to tell this process.
 */
export function startHistoryIndexing(
	store: SessionStore,
	options: HistoryIndexingOptions = {},
): HistoryIndexing | undefined {
	const index = store.searchIndex;
	if (index?.watchWrites === undefined || store.readEntryRange === undefined) return undefined;
	try {
		return new HistoryIndexing(store, index, options);
	} catch (error) {
		reportOnce(options, new Set(), "follow the store's writes", error);
		return undefined;
	}
}

/** Tells `options.onError` that indexing could not do `action`, once per action of `reported`. */
function reportOnce(options: HistoryIndexingOptions, reported: Set<string>, action: string, error: unknown): void {
	if (reported.has(action)) return;
	reported.add(action);
	const cause = error instanceof Error ? error : new Error(String(error));
	try {
		options.onError?.(new Error(`History search indexing could not ${action}: ${cause.message}`, { cause }));
	} catch {
		// The reporter's own failure stops nothing.
	}
}

export class HistoryIndexing implements SessionIndexingQueue {
	private readonly store: SessionStore;
	private readonly index: SessionSearchIndex;
	private readonly options: HistoryIndexingOptions;
	private readonly controller = new AbortController();
	private readonly unwatch: () => void;
	/** Who this process is to the catch-up lease. */
	private readonly holder = randomUUID();
	/** What already failed and was reported. */
	private readonly reported = new Set<string>();
	/** Sessions written since their last turn of indexing what they saved, in the order written. */
	private readonly written = new Set<string>();
	/** Sessions written that haven't had a turn yet, in the order written. */
	private readonly fresh = new Set<string>();
	/** The last {@link TURNED_SESSIONS} sessions this process gave a turn, the most recent last. */
	private readonly turned = new Set<string>();
	/** Whether the last turn went to a session's first. */
	private firstTurnLast = false;
	/** The session the last turn went to. */
	private lastTurn: string | undefined;
	/**
	 * Sessions this process asked to index next, because a search read their entries the index doesn't cover or this
	 * process opened them: the catch-up takes them before older sessions.
	 */
	private readonly wanted = new Set<string>();
	/** Sessions this process opened and already looked at: opening one queues it once. */
	private readonly opened = new Set<string>();
	private lastWriteAt = Number.NEGATIVE_INFINITY;
	private writeTimer: ReturnType<typeof setTimeout> | undefined;
	private writeIndexing: Promise<void> | undefined;
	private readonly backfilling: Promise<void> | undefined;
	private wakeBackfill: (() => void) | undefined;
	private stopping: Promise<void> | undefined;

	constructor(store: SessionStore, index: SessionSearchIndex, options: HistoryIndexingOptions) {
		this.store = store;
		this.index = index;
		this.options = options;
		this.unwatch = index.watchWrites!({
			written: (sessionId) => this.noteWritten(sessionId),
			closing: () => this.stop(),
			opened: (sessionId) => this.noteOpened(sessionId),
		});
		// A search of this store asks this process to index a session next.
		registerSessionIndexingQueue(index, this);
		if (options.backfill === true) this.backfilling = this.backfill();
	}

	/**
	 * Stops indexing after the writes in progress, and gives up the catch-up lease. Never rejects. Every call, including
	 * one made while the first is still stopping, returns the first call's promise, so it stops once.
	 */
	stop(): Promise<void> {
		if (this.stopping !== undefined) return this.stopping;
		let stopped!: () => void;
		this.stopping = new Promise<void>((resolve) => {
			stopped = resolve;
		});
		try {
			this.unwatch();
		} catch (error) {
			this.report("stop following the store's writes", error);
		}
		this.controller.abort(new Error("History indexing stopped"));
		if (this.writeTimer !== undefined) clearTimeout(this.writeTimer);
		this.wakeBackfill?.();
		void Promise.allSettled([this.writeIndexing, this.backfilling]).then(() => stopped());
		return this.stopping;
	}

	private get stopped(): boolean {
		return this.controller.signal.aborted;
	}

	private report(action: string, error: unknown): void {
		// A closed store has nothing more to index, and a stop is no failure.
		if (error instanceof StoreClosedError) {
			void this.stop();
			return;
		}
		if (this.stopped) return;
		reportOnce(this.options, this.reported, action, error);
	}

	/**
	 * Asks for session `sessionId` to be indexed next, if the index doesn't cover it through its last entry: this
	 * process's catch-up takes it first, and a request in the store lets the process that holds the catch-up lease take
	 * it first too. True when this process catches up older sessions, so the session is being indexed now; false when
	 * only another process can. Never throws; never waits.
	 */
	prioritize(sessionId: string): boolean {
		if (this.stopped) return false;
		void this.queue(sessionId);
		return this.options.backfill === true;
	}

	private noteOpened(sessionId: string): void {
		if (this.stopped || this.opened.has(sessionId)) return;
		this.opened.add(sessionId);
		void this.queue(sessionId);
	}

	/** Queues session `sessionId` once while it is pending, if its index lags. Never rejects. */
	private async queue(sessionId: string): Promise<void> {
		if (this.wanted.has(sessionId)) return;
		try {
			const coverage = await this.index.coverage(sessionId, HISTORY_TEXT_FORMAT);
			if (coverage === undefined || coverage.indexedSeq >= coverage.lastSeq || this.wanted.has(sessionId)) return;
			this.wanted.add(sessionId);
			this.wakeBackfill?.();
			await this.index.requestIndexing?.(sessionId, INDEXING_REQUEST_TTL_MS);
		} catch (error) {
			this.report("ask to index a session next", error);
		}
	}

	private noteWritten(sessionId: string): void {
		if (this.stopped) return;
		(this.turned.has(sessionId) || this.written.has(sessionId) ? this.written : this.fresh).add(sessionId);
		this.lastWriteAt = performance.now();
		if (this.writeTimer !== undefined || this.writeIndexing !== undefined) return;
		this.writeTimer = setTimeout(() => {
			this.writeTimer = undefined;
			this.writeIndexing = this.indexWritten().finally(() => {
				this.writeIndexing = undefined;
				const next = this.fresh.values().next().value ?? this.written.values().next().value;
				if (next !== undefined && !this.stopped) this.noteWritten(next);
			});
		}, WRITE_INDEX_DELAY_MS);
		this.writeTimer.unref?.();
	}

	/** Waits `ms` before the next index write, unless the indexing stops first; a rest under a millisecond is none. */
	private async restAfterWrite(ms: number): Promise<void> {
		if (ms < 1) return;
		await sleepFor(ms, { ref: false, signal: this.controller.signal }).catch(() => undefined);
	}

	/** Indexes the sessions this process wrote. Never rejects. */
	private async indexWritten(): Promise<void> {
		while ((this.fresh.size > 0 || this.written.size > 0) && !this.stopped) {
			const sessionId = this.nextTurn();
			try {
				const coverage = await this.index.coverage(sessionId, HISTORY_TEXT_FORMAT);
				if (coverage === undefined) continue;
				// Only the merges the saved text owes: the catch-up, which paces itself, and `atomic storage index` merge the
				// index's older segments, which on a large index would add megabytes to every save.
				const ended = await indexSessionHistory(this.store, sessionId, {
					signal: this.controller.signal,
					untilSeq: coverage.indexedSeq + WRITE_TURN_ENTRIES,
					mergeBacklog: false,
					afterWrite: (_entries, _elapsedMs, _chars, writeMs) =>
						this.restAfterWrite(
							this.fresh.size + this.written.size >= WRITE_INDEX_REST_QUEUE
								? 0
								: WRITE_INDEX_REST_FACTOR * writeMs,
						),
				});
				if (ended.outcome === "complete" && ended.indexedSeq < coverage.lastSeq) this.written.add(sessionId);
			} catch (error) {
				this.report("index a session this process wrote", error);
			}
		}
	}

	/**
	 * The session whose turn is next: the earliest written that hasn't had a turn yet, but at most every other turn, so
	 * a session written earlier and still behind, such as a parent session that many new subagent sessions report to,
	 * goes on every second turn under a burst of new sessions. Otherwise the earliest written.
	 */
	private nextTurn(): string {
		// After a first turn the earliest written session goes, unless that is the session that just had its turn: one
		// far behind then waits for the next first turn, instead of taking two turns in a row ahead of it.
		const first =
			this.fresh.size > 0 &&
			(!this.firstTurnLast || this.written.size === 0 || this.written.values().next().value === this.lastTurn);
		const queue = first ? this.fresh : this.written;
		const sessionId = queue.values().next().value!;
		queue.delete(sessionId);
		this.firstTurnLast = first;
		this.lastTurn = sessionId;
		this.turned.delete(sessionId);
		this.turned.add(sessionId);
		if (this.turned.size > TURNED_SESSIONS) this.turned.delete(this.turned.values().next().value!);
		return sessionId;
	}

	/** Waits `ms`, or less when woken or stopped. */
	private async rest(ms: number): Promise<void> {
		if (this.stopped) return;
		await new Promise<void>((resolve) => {
			const timer = setLongTimeout(done, ms, { ref: false });
			function done() {
				timer.clear();
				resolve();
			}
			this.wakeBackfill = done;
		});
		this.wakeBackfill = undefined;
	}

	/**
	 * Waits until this process has not written for {@link BACKFILL_QUIET_MS}, or rejects when `signal` aborts. A wait
	 * longer than {@link BACKFILL_PAUSED_AFTER_MS} is recorded in the store as a paused catch-up while it lasts. Before
	 * each second of waiting it asks `giveWay` whether to stop waiting, and resolves true when it stopped so.
	 */
	private async quiet(signal: AbortSignal, giveWay: () => Promise<boolean>): Promise<boolean> {
		const started = performance.now();
		let marked: number | undefined;
		try {
			for (;;) {
				signal.throwIfAborted();
				const since = performance.now() - this.lastWriteAt;
				if (since >= BACKFILL_QUIET_MS) return false;
				// A session asked for next doesn't wait for this: the wait ends for it.
				if (await giveWay()) return true;
				const waited = performance.now() - started;
				if (
					waited >= BACKFILL_PAUSED_AFTER_MS &&
					(marked === undefined || waited - marked >= BACKFILL_LEASE_MS / 4)
				) {
					marked = waited;
					await this.markPaused(true);
				}
				await sleepFor(BACKFILL_QUIET_MS - since, { ref: false, signal });
			}
		} finally {
			if (marked !== undefined) await this.markPaused(false);
		}
	}

	/** Records in the store whether the catch-up is paused. Never rejects. */
	private async markPaused(paused: boolean): Promise<void> {
		try {
			await this.index.markBackfillPaused?.(this.holder, paused, BACKFILL_LEASE_MS);
		} catch (error) {
			this.report("record that the catch-up is paused", error);
		}
	}

	/** Whether this process has written nothing for {@link BACKFILL_IDLE_MS}. */
	private idle(): boolean {
		return performance.now() - this.lastWriteAt >= BACKFILL_IDLE_MS;
	}

	/** Takes the lease, or false when another holder has it or the store failed. Never rejects. */
	private async claim(): Promise<boolean> {
		try {
			return (await this.index.claimBackfill?.(this.holder, BACKFILL_LEASE_MS)) === true;
		} catch (error) {
			this.report("take the catch-up lease", error);
			return false;
		}
	}

	/** Gives the lease up; where the store fails, the lease runs out within a minute instead. Never rejects. */
	private async release(): Promise<void> {
		try {
			await this.index.releaseBackfill?.(this.holder);
		} catch (error) {
			// A closed store has nothing more to index. Any other failure is reported even while stopping, when the
			// release is last: the lease then runs out within a minute instead.
			if (error instanceof StoreClosedError) void this.stop();
			else reportOnce(this.options, this.reported, "give up the catch-up lease", error);
		}
	}

	/** The catch-up, pass after pass, until the indexing stops. Never rejects. */
	private async backfill(): Promise<void> {
		try {
			await this.rest(BACKFILL_START_DELAY_MS);
			while (!this.stopped) {
				if (!(await this.claim())) {
					// Another process catches the store up, or none may: look again later.
					await this.rest(BACKFILL_RECHECK_MS);
					continue;
				}
				try {
					await this.backfillOnce();
				} catch (error) {
					this.report("catch up older sessions", error);
				} finally {
					await this.release();
				}
				if (this.wanted.size === 0) await this.rest(BACKFILL_RECHECK_MS);
			}
		} catch (error) {
			this.report("catch up older sessions", error);
		}
	}

	private async backfillOnce(): Promise<void> {
		// The pass ends as soon as the lease is lost; every write it makes checks the lease in its own transaction too.
		const lost = new AbortController();
		const signal = AbortSignal.any([this.controller.signal, lost.signal]);
		// Renewals in flight: the pass waits for them before it gives the lease up. A renewal never rejects.
		const renewing = new Set<Promise<void>>();
		const renew = () => {
			if (signal.aborted) return;
			const renewal = (async () => {
				try {
					if (!(await this.index.renewBackfill?.(this.holder, BACKFILL_LEASE_MS)))
						lost.abort(new Error("The history index catch-up lease ran out or went to another process"));
				} catch (error) {
					this.report("renew the catch-up lease", error);
					lost.abort(error);
				}
			})();
			renewing.add(renewal);
			void renewal.finally(() => renewing.delete(renewal));
		};
		const renewal = setLongInterval(renew, BACKFILL_LEASE_MS / 4, { ref: false });
		// Older sessions are paced by cost, and back off while the engine or the machine is busy.
		const busy = this.options.backOffWhenBusy !== false;
		const pacer = new CatchUpPacer(
			async (ms) => {
				const started = performance.now();
				await sleepFor(ms, { ref: false, signal });
				return busy ? performance.now() - started : ms;
			},
			busy ? machineLoadPerCpu : () => 0,
			() => this.idle(),
		);
		const paced = async (entries: number, _elapsedMs: number, chars: number) => {
			await pacer.spend(catchUpCost(entries, chars));
			return this.quiet(signal, askedFor);
		};
		const sessions = {
			signal,
			lease: this.holder,
			onSession: (ended: SessionIndexResult) => {
				if (ended.error !== undefined) this.report("catch up a session", ended.error);
				// Writes refused again and again may mean the lease is gone: find out before the next session.
				if (ended.outcome === "contended") renew();
			},
		};
		// A session asked for next rests four times as long as each write took, and not at all while this process writes
		// nothing. It doesn't wait for a second without saves: in a process that saves all the time, such as one running
		// many subagents, it would wait forever.
		const restAsked = async (_entries: number, elapsedMs: number) => {
			await sleepFor(this.idle() ? 0 : elapsedMs * BACKFILL_REST_FACTOR, { ref: false, signal });
		};
		// Sessions asked for next whose last attempt in this pass ended without indexing them, because another writer
		// kept moving their index or they failed: their requests stay for a later pass or another process.
		const setAside = new Set<string>();
		// Sessions asked for next, by this process or another: indexed before older sessions, until none is left.
		const requested = async (): Promise<boolean> => {
			// Each session once a turn, so a request that can't be withdrawn doesn't keep the turn going.
			const tried = new Set<string>();
			for (;;) {
				// The version of each store request read, so serving it never withdraws a later one.
				const asked = new Map<string, number | undefined>();
				for (const sessionId of this.wanted) asked.set(sessionId, undefined);
				try {
					for (const request of (await this.index.indexingRequests?.(INDEXING_REQUESTS_PAGE)) ?? [])
						asked.set(request.sessionId, request.version);
				} catch (error) {
					this.report("read the requests to index a session next", error);
				}
				const next = [...asked.keys()].filter((sessionId) => !tried.has(sessionId) && !setAside.has(sessionId));
				if (next.length === 0) return false;
				for (const sessionId of next) tried.add(sessionId);
				const ended = await indexSessions(
					this.store,
					next.map((sessionId) => ({ sessionId, indexedSeq: 0, lastSeq: 0 })),
					{
						...sessions,
						afterWrite: restAsked,
						onSession: (result) => {
							sessions.onSession(result);
							if (result.outcome === "stopped") return;
							this.wanted.delete(result.sessionId);
							if (!SERVED_OUTCOMES.has(result.outcome)) {
								setAside.add(result.sessionId);
								return;
							}
							// Only a request this turn read: one this process made but hasn't seen in the store yet, or one
							// another process made since, stays for the turn that reads it, which finds the session indexed.
							const version = asked.get(result.sessionId);
							if (version === undefined) return;
							void this.index
								.dropIndexingRequest?.(result.sessionId, version)
								.catch((error: unknown) => this.report("withdraw a request to index a session next", error));
						},
					},
				);
				if (ended.stopped) return true;
			}
		};
		// Between its writes, the catch-up of older sessions gives way to a session asked for next.
		let polled = performance.now();
		const askedFor = async (): Promise<boolean> => {
			if ([...this.wanted].some((sessionId) => !setAside.has(sessionId))) return true;
			if (this.index.indexingRequests === undefined || performance.now() - polled < INDEXING_REQUEST_POLL_MS)
				return false;
			polled = performance.now();
			try {
				return (await this.index.indexingRequests(INDEXING_REQUESTS_PAGE)).some(
					(request) => !setAside.has(request.sessionId),
				);
			} catch (error) {
				this.report("read the requests to index a session next", error);
				return false;
			}
		};
		try {
			// Sessions asked for next don't wait for a second without saves; older sessions do, and stop waiting for a
			// session asked for meanwhile.
			if (await requested()) return;
			while (await this.quiet(signal, askedFor)) if (await requested()) return;
			const backlog = await historyIndexBacklog(this.index, signal, async () => {
				await pacer.spend(CATCH_UP_COST_PER_BACKLOG_PAGE);
				while (await this.quiet(signal, askedFor)) if (await requested()) signal.throwIfAborted();
			});
			let left = backlog.filter((item) => !setAside.has(item.sessionId));
			while (left.length > 0) {
				const giveWay = new AbortController();
				const done = new Set<string>();
				const ended = await indexSessions(this.store, left, {
					...sessions,
					signal: AbortSignal.any([signal, giveWay.signal]),
					afterWrite: async (entries, elapsedMs, chars) => {
						if ((await paced(entries, elapsedMs, chars)) || (await askedFor()))
							giveWay.abort(new Error("A session was asked for next"));
					},
					onSession: (result) => {
						sessions.onSession(result);
						if (result.outcome !== "stopped") done.add(result.sessionId);
					},
				});
				if (!ended.stopped || signal.aborted) return;
				// The session it gave way in goes on later from what its index covers.
				left = left.filter((item) => !done.has(item.sessionId) && !setAside.has(item.sessionId));
				if (await requested()) return;
			}
		} catch (error) {
			// A lost lease ends the pass; the next one starts with a new claim.
			if (!lost.signal.aborted) throw error;
		} finally {
			renewal.clear();
			await Promise.allSettled(renewing);
		}
	}
}

const kept = new WeakMap<SessionStore, HistoryIndexing>();

/**
 * Keeps `store`'s history search index current, and catches it up in the background, for as long as the store is open
 * in this process, once per store: see {@link startHistoryIndexing}.
 */
export function keepHistoryIndexed(store: SessionStore): HistoryIndexing | undefined {
	const running = kept.get(store);
	if (running !== undefined) return running;
	const indexing = startHistoryIndexing(store, {
		backfill: true,
		// Seen in debug mode (`/debug`); the session goes on, its searches reading what the index does not cover.
		onError: (error) => void reportDebugAsync("storage", "history-indexing-failed", { message: error.message }),
	});
	if (indexing !== undefined) kept.set(store, indexing);
	return indexing;
}

/**
 * Whether a process is catching up `store`'s index now: `running` while one holds the lease, `paused` while that one
 * waits for its session to stop saving entries, `idle` when none holds it, `unknown` where the index keeps no lease.
 */
export async function historyBackfillState(store: SessionStore): Promise<"running" | "paused" | "idle" | "unknown"> {
	const leased = await store.searchIndex?.backfillLeased?.();
	if (leased === undefined) return "unknown";
	if (!leased) return "idle";
	return (await store.searchIndex?.backfillPaused?.()) === true ? "paused" : "running";
}
