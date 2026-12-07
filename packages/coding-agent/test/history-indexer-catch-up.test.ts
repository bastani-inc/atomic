/**
 * The background catch-up of the history search index and the indexing of what this process saves, on a fake clock:
 * when it takes, renews and gives up its lease, how it paces its writes, how it waits for a second without saves and
 * records that it is paused, what it reports, and that it neither keeps the process alive nor leaves a timer behind.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { ENV_AGENT_DIR, getDebugLogPath } from "../src/config.js";
import { StoreClosedError } from "../src/core/storage/session/errors.js";
import type {
	SessionEntriesPage,
	SessionEntriesQuery,
	SessionSearchBacklogQuery,
	SessionSearchCoverage,
	SessionSearchExtendOptions,
	SessionSearchIndex,
	SessionSearchWriteWatcher,
	SessionStore,
	StorageDescriptor,
} from "../src/core/storage/session/types.js";
import {
	type HistoryIndexing,
	type HistoryIndexingOptions,
	historyBackfillState,
	keepHistoryIndexed,
	startHistoryIndexing,
} from "../src/core/tools/history-indexer.js";

/** The load average and CPU count the catch-up's pacing reads from `node:os`. */
const machine = vi.hoisted(() => ({ loadavg: [0, 0, 0] as number[], cpus: 8 }));

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return { ...actual, loadavg: () => machine.loadavg, availableParallelism: () => machine.cpus };
});

// Entries are rendered on a worker thread, which answers through the event loop that the fake clock does not run.
// Rendering is not what these tests check: every page renders to no search text, and each write costs one unit per entry.
vi.mock("../src/core/tools/history-regex-worker.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/core/tools/history-regex-worker.js")>()),
	searchTextsInWorker: async () => [],
}));

/** A promise and the functions that settle it. */
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((onResolve, onReject) => {
		resolve = onResolve;
		reject = onReject;
	});
	return { promise, resolve, reject };
}

interface FakeSession {
	indexedSeq: number;
	lastSeq: number;
	modifiedAt: string;
}

/**
 * A store with a search index in memory that records, at the fake clock's time since the test started, each call the
 * indexing makes. The catch-up lease is free unless `claim` says otherwise.
 */
class FakeStore {
	readonly sessions = new Map<string, FakeSession>();
	/** Each write of the index: the session, the entries it covers through, the lease it named and when. */
	readonly writes: { sessionId: string; throughSeq: number; lease?: string; at: number }[] = [];
	readonly reads: { sessionId: string; query: SessionEntriesQuery; at: number }[] = [];
	readonly claims: number[] = [];
	readonly renewals: number[] = [];
	readonly releases: number[] = [];
	readonly pauses: { paused: boolean; at: number }[] = [];
	readonly backlogReads: number[] = [];
	watcher: SessionSearchWriteWatcher | undefined;
	unwatched = false;
	/** What ending the watch of writes throws, if anything. */
	unwatchFailure: Error | undefined;
	/** Sessions whose index writes are always refused, as when other writers keep moving their index. */
	readonly refused = new Set<string>();
	/** What `claimBackfill` answers. */
	claim: () => Promise<boolean> = async () => true;
	renew: () => Promise<boolean> = async () => true;
	release: () => Promise<void> = async () => {};
	markPaused: () => Promise<void> = async () => {};
	/** What `readEntryRange` answers. */
	read: (sessionId: string, query: SessionEntriesQuery) => Promise<SessionEntriesPage> = async (sessionId, query) =>
		this.page(sessionId, query);
	/** Called as each write of the index completes. */
	onWrite: (() => void) | undefined;
	/** How many sessions each page of the backlog lists. */
	backlogPageSize = Number.POSITIVE_INFINITY;
	backlogFailure: Error | undefined;
	/** Index members this store's index does not have. */
	readonly missing = new Set<keyof SessionSearchIndex>();
	private readonly started = performance.now();

	get now(): number {
		return performance.now() - this.started;
	}

	add(sessionId: string, lastSeq: number, modifiedAt = "2026-11-01T00:00:00.000Z"): void {
		this.sessions.set(sessionId, { indexedSeq: 0, lastSeq, modifiedAt });
	}

	page(sessionId: string, query: SessionEntriesQuery): SessionEntriesPage {
		const lastSeq = this.sessions.get(sessionId)!.lastSeq;
		return { entries: [], throughSeq: Math.min(query.toSeq, lastSeq), lastSeq };
	}

	get index(): SessionSearchIndex {
		const index: SessionSearchIndex = {
			coverage: async (sessionId): Promise<SessionSearchCoverage | undefined> => {
				const session = this.sessions.get(sessionId);
				return session && { indexedSeq: session.indexedSeq, lastSeq: session.lastSeq };
			},
			extend: async (sessionId, _format, afterSeq, throughSeq, _texts, options?: SessionSearchExtendOptions) => {
				const session = this.sessions.get(sessionId);
				if (session === undefined || session.indexedSeq !== afterSeq || this.refused.has(sessionId)) return false;
				session.indexedSeq = throughSeq;
				if (throughSeq > afterSeq) this.onWrite?.();
				if (throughSeq > afterSeq)
					this.writes.push({
						sessionId,
						throughSeq,
						...(options?.lease === undefined ? {} : { lease: options.lease }),
						at: this.now,
					});
				return true;
			},
			candidates: async () => undefined,
			backlog: async (_format, query: SessionSearchBacklogQuery = {}) => {
				this.backlogReads.push(this.now);
				if (this.backlogFailure) throw this.backlogFailure;
				const behind = [...this.sessions]
					.filter(([, session]) => session.indexedSeq < session.lastSeq)
					.map(([sessionId, session]) => ({ sessionId, ...session }))
					.sort((a, b) => (a.sessionId < b.sessionId ? -1 : 1));
				const from = query.after === undefined ? 0 : Number(query.after);
				const to = from + this.backlogPageSize;
				return { items: behind.slice(from, to), ...(to < behind.length ? { next: String(to) } : {}) };
			},
			watchWrites: (watcher) => {
				this.watcher = watcher;
				return () => {
					if (this.unwatchFailure) throw this.unwatchFailure;
					this.unwatched = true;
				};
			},
			claimBackfill: () => {
				this.claims.push(this.now);
				return this.claim();
			},
			renewBackfill: () => {
				this.renewals.push(this.now);
				return this.renew();
			},
			releaseBackfill: () => {
				this.releases.push(this.now);
				return this.release();
			},
			markBackfillPaused: (_holder, paused) => {
				this.pauses.push({ paused, at: this.now });
				return this.markPaused();
			},
		};
		for (const key of this.missing) delete index[key];
		return index;
	}

	/** The store, as the indexing sees it. */
	store(members: { readonly withoutReads?: boolean; readonly withoutIndex?: boolean } = {}): SessionStore {
		const index = this.index;
		return {
			...(members.withoutIndex ? {} : { searchIndex: index }),
			...(members.withoutReads
				? {}
				: {
						readEntryRange: (sessionId: string, query: SessionEntriesQuery) => {
							this.reads.push({ sessionId, query, at: this.now });
							return this.read(sessionId, query);
						},
					}),
		} as unknown as SessionStore;
	}

	/** This process saves to `sessionId`, which now ends at `lastSeq`. */
	save(sessionId: string, lastSeq: number): void {
		const session = this.sessions.get(sessionId);
		if (session) session.lastSeq = lastSeq;
		this.watcher!.written(sessionId, lastSeq);
	}
}

/** Timers the indexing created that have neither run nor been cleared, and still keep the process alive. */
let referencedTimers: () => number;
let indexing: HistoryIndexing | undefined;

function start(fake: FakeStore, options: HistoryIndexingOptions = {}): HistoryIndexing {
	indexing = startHistoryIndexing(fake.store(), options)!;
	assert.ok(indexing);
	return indexing;
}

beforeEach(() => {
	machine.loadavg = [0, 0, 0];
	machine.cpus = 8;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
	const fakeSetTimeout = globalThis.setTimeout;
	const fakeClearTimeout = globalThis.clearTimeout;
	const pending = new Set<ReturnType<typeof setTimeout>>();
	globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		const timer = fakeSetTimeout(
			(...callArgs: unknown[]) => {
				pending.delete(timer);
				callback(...callArgs);
			},
			delay,
			...args,
		);
		pending.add(timer);
		return timer;
	}) as typeof setTimeout;
	globalThis.clearTimeout = ((timer: ReturnType<typeof setTimeout> | undefined) => {
		if (timer !== undefined) pending.delete(timer);
		fakeClearTimeout(timer);
	}) as typeof clearTimeout;
	referencedTimers = () => [...pending].filter((timer) => timer.hasRef()).length;
});

afterEach(async () => {
	const running = indexing;
	indexing = undefined;
	if (running) {
		const stopped = running.stop();
		await vi.advanceTimersByTimeAsync(0);
		await stopped;
	}
	vi.useRealTimers();
});

/** Moves the fake clock on by `ms`, `step` at a time, calling `each` after each step. */
async function advance(ms: number, step = ms, each?: () => void): Promise<void> {
	for (let moved = 0; moved < ms; moved += step) {
		await vi.advanceTimersByTimeAsync(Math.min(step, ms - moved));
		each?.();
	}
}

/**
 * This process saves to the session "saving" at 3.9 s: when the catch-up starts at 5 s a second without saves has
 * passed, so it goes on, but 30 s have not, so it sleeps 200 ms per 200 of cost, not the 50 ms it sleeps while this
 * process saves nothing.
 */
function savedBefore(fake: FakeStore): void {
	fake.save("saving", 2);
}

/** Lets every settled promise run on, without moving the clock. */
async function settle(): Promise<void> {
	await vi.advanceTimersByTimeAsync(0);
}

describe("starting to keep a store's history index current", () => {
	it("does not start for a store whose index cannot tell it of writes, or that cannot read a range of entries", () => {
		const errors: Error[] = [];
		const onError = (error: Error) => errors.push(error);
		const fake = new FakeStore();
		assert.equal(startHistoryIndexing(fake.store({ withoutIndex: true }), { onError }), undefined);
		assert.equal(startHistoryIndexing(fake.store({ withoutReads: true }), { onError }), undefined);
		assert.equal(fake.watcher, undefined, "it did not start following the writes");
		fake.missing.add("watchWrites");
		assert.equal(startHistoryIndexing(fake.store(), { onError }), undefined);
		assert.deepEqual(errors, []);
	});

	it("reports once, with its cause, that it cannot follow the store's writes", () => {
		const errors: Error[] = [];
		const refusal = new Error("the store refused to watch");
		const fake = new FakeStore();
		const store = fake.store();
		store.searchIndex!.watchWrites = () => {
			throw refusal;
		};
		assert.equal(startHistoryIndexing(store, { onError: (error) => errors.push(error) }), undefined);
		assert.deepEqual(
			errors.map((error) => error.message),
			["History search indexing could not follow the store's writes: the store refused to watch"],
		);
		assert.equal(errors[0]!.cause, refusal);
	});
});

describe("the catch-up of older sessions", () => {
	it("starts only when asked to, 5 s after the indexing starts, and looks again every 10 minutes", async () => {
		const fake = new FakeStore();
		start(fake);
		await advance(11 * 60_000);
		assert.deepEqual(fake.claims, [], "no catch-up without backfill");
		await indexing!.stop();
		indexing = undefined;

		const other = new FakeStore();
		other.claim = async () => false;
		start(other, { backfill: true });
		await advance(4_999);
		assert.deepEqual(other.claims, []);
		await advance(21 * 60_000);
		assert.deepEqual(other.claims, [5_000, 605_000, 1_205_000]);
	});

	it("waits for a second without saves before each write, and records a pause after 5 s and every 15 s of it", async () => {
		const fake = new FakeStore();
		fake.add("older", 200);
		start(fake, { backfill: true });
		// This process saves to another session every 500 ms, from 4.5 s to 44.5 s.
		fake.add("saving", 0);
		await advance(4_500);
		for (let at = 4_500, seq = 1; at <= 44_500; at += 500, seq++) {
			fake.save("saving", seq);
			await advance(500);
		}
		await advance(1_000);
		// The catch-up takes the lease at 5 s and wakes 1 s after each save it saw; at 45.5 s a second has passed.
		assert.deepEqual(fake.pauses, [
			{ paused: true, at: 10_000 },
			{ paused: true, at: 25_000 },
			{ paused: true, at: 40_000 },
			{ paused: false, at: 45_500 },
		]);
		assert.deepEqual(
			fake.writes.filter((write) => write.lease !== undefined).map((write) => [write.sessionId, write.at]),
			[["older", 45_500]],
		);
	});

	it("records no pause while it waits less than 5 s", async () => {
		const fake = new FakeStore();
		fake.add("older", 200);
		fake.add("saving", 0);
		start(fake, { backfill: true });
		await advance(4_500);
		for (let at = 4_500, seq = 1; at <= 8_000; at += 500, seq++) {
			fake.save("saving", seq);
			await advance(500);
		}
		await advance(2_000);
		assert.deepEqual(fake.pauses, []);
		assert.deepEqual(
			fake.writes.filter((write) => write.lease !== undefined).map((write) => [write.sessionId, write.at]),
			[["older", 9_000]],
		);
	});

	it("writes 200 entries each 200 ms within 30 s of a save, each 50 ms otherwise, and backs off while the machine is busy unless told not to", async () => {
		const writesAt = async (loadavg: number[], options: HistoryIndexingOptions, saved = true) => {
			machine.loadavg = loadavg;
			const fake = new FakeStore();
			for (const sessionId of ["a", "b", "c", "d"]) fake.add(sessionId, 200);
			fake.add("saving", 0);
			start(fake, { backfill: true, ...options });
			await advance(3_900);
			if (saved) savedBefore(fake);
			await advance(6_100);
			await indexing!.stop();
			indexing = undefined;
			return fake.writes.filter((write) => write.lease !== undefined).map((write) => write.at);
		};
		assert.deepEqual(await writesAt([0, 0, 0], {}), [5_000, 5_200, 5_400, 5_600]);
		// A one-minute load average of 8 on 8 CPUs is busy: each sleep doubles.
		assert.deepEqual(await writesAt([8, 8, 8], {}), [5_000, 5_200, 5_600, 6_400]);
		assert.deepEqual(await writesAt([8, 8, 8], { backOffWhenBusy: false }), [5_000, 5_200, 5_400, 5_600]);
		assert.deepEqual(await writesAt([0, 0, 0], {}, false), [5_000, 5_050, 5_100, 5_150]);
	});

	it("reads the list of sessions behind a page at a time, 200 ms apart within 30 s of a save", async () => {
		const fake = new FakeStore();
		for (const sessionId of ["a", "b", "c"]) fake.add(sessionId, 2);
		fake.add("saving", 0);
		fake.backlogPageSize = 1;
		start(fake, { backfill: true });
		await advance(3_900);
		savedBefore(fake);
		await advance(2_100);
		assert.deepEqual(fake.backlogReads, [5_000, 5_200, 5_400]);
	});

	it("renews its lease every 15 s while its pass goes on, and gives it up when the pass ends", async () => {
		const fake = new FakeStore();
		for (let index = 0; index < 100; index++) fake.add(`s${String(index).padStart(3, "0")}`, 200);
		fake.add("saving", 0);
		start(fake, { backfill: true });
		await advance(3_900);
		savedBefore(fake);
		await advance(26_100, 100);
		assert.equal(fake.writes.filter((write) => write.lease !== undefined).length, 100);
		assert.equal(fake.writes.at(-1)!.at, 24_800);
		assert.deepEqual(fake.renewals, [20_000]);
		assert.deepEqual(fake.releases, [25_000], "after the sleep that follows the last write");
		await advance(10 * 60_000, 1_000);
		assert.deepEqual(fake.renewals, [20_000], "no renewal between passes");
	});

	it("ends its pass when a renewal is refused, fails or cannot be made, and only reports the failure", async () => {
		const pass = async (configure: (fake: FakeStore) => void) => {
			const fake = new FakeStore();
			for (let index = 0; index < 100; index++) fake.add(`s${String(index).padStart(3, "0")}`, 200);
			fake.add("saving", 0);
			configure(fake);
			const errors: string[] = [];
			start(fake, { backfill: true, onError: (error) => errors.push(error.message) });
			// A save at 4.9 s holds the first write until 5.9 s, so the writes, 200 ms apart, fall at 19.9 s and
			// 20.1 s on either side of the renewal at 20 s, 15 s after the lease was taken at 5 s.
			await advance(4_900);
			fake.save("saving", 1);
			await advance(25_100, 100);
			await indexing!.stop();
			indexing = undefined;
			const writes = fake.writes.filter((write) => write.lease !== undefined);
			return { lastWrite: writes.at(-1)!.at, writes: writes.length, errors };
		};
		assert.deepEqual(
			await pass((fake) => {
				fake.renew = async () => false;
			}),
			{ lastWrite: 19_900, writes: 71, errors: [] },
		);
		assert.deepEqual(
			await pass((fake) => {
				fake.renew = async () => {
					throw new Error("the lease table is locked");
				};
			}),
			{
				lastWrite: 19_900,
				writes: 71,
				errors: ["History search indexing could not renew the catch-up lease: the lease table is locked"],
			},
		);
		assert.deepEqual(
			await pass((fake) => {
				fake.missing.add("renewBackfill");
			}),
			{ lastWrite: 19_900, writes: 71, errors: [] },
		);
	});

	it("ends its pass quietly when it loses the lease while it waits for the saves to stop", async () => {
		const fake = new FakeStore();
		fake.add("older", 2);
		fake.add("saving", 0);
		fake.renew = async () => false;
		const errors: string[] = [];
		start(fake, { backfill: true, onError: (error) => errors.push(error.message) });
		await advance(4_500);
		for (let seq = 1; seq <= 42; seq++) {
			fake.save("saving", seq);
			await advance(500);
		}
		assert.deepEqual(fake.renewals, [20_000]);
		assert.deepEqual(fake.releases, [20_000]);
		assert.deepEqual(
			fake.writes.filter((write) => write.lease !== undefined),
			[],
		);
		assert.deepEqual(errors, []);
	});

	it("reports each failed step once, in plain words, and goes on", async () => {
		const fake = new FakeStore();
		for (const sessionId of ["a", "b", "c"]) fake.add(sessionId, 2);
		fake.read = async (sessionId, query) => {
			if (sessionId !== "b") throw new Error(`${sessionId} could not be read`);
			return fake.page(sessionId, query);
		};
		const errors: string[] = [];
		start(fake, { backfill: true, onError: (error) => errors.push(error.message) });
		await advance(6_000);
		assert.deepEqual(errors, ["History search indexing could not catch up a session: a could not be read"]);
		assert.deepEqual(
			fake.writes.map((write) => write.sessionId),
			["b"],
		);
		fake.backlogFailure = new Error("the backlog could not be listed");
		await advance(10 * 60_000);
		await advance(10 * 60_000);
		assert.deepEqual(fake.backlogReads.length, 3);
		assert.deepEqual(errors, [
			"History search indexing could not catch up a session: a could not be read",
			"History search indexing could not catch up older sessions: the backlog could not be listed",
		]);
	});

	it("goes on at once, not 10 minutes later, when a session is asked for while its pass ends", async () => {
		const fake = new FakeStore();
		fake.add("older", 2);
		// The pass gives up its lease only when the test says so.
		const released = deferred<void>();
		fake.release = () => released.promise;
		const running = start(fake, { backfill: true });
		try {
			await advance(5_000);
			for (let waited = 0; fake.releases.length === 0; waited += 100) {
				assert.ok(waited < 60_000, "the first pass ended");
				await advance(100);
			}
			assert.equal(fake.sessions.get("older")!.indexedSeq, 2);
			// A session is asked for after the pass last looked for one, and before it gives up its lease.
			fake.add("asked", 2);
			assert.equal(running.prioritize("asked"), true);
			await settle();
		} finally {
			// A failed check above still lets the pass give up its lease, so the indexing can stop.
			released.resolve();
		}
		await advance(1_000);
		assert.equal(fake.claims.length, 2, "a second pass started");
		assert.ok(fake.claims[1]! < 60_000, `the second pass started at ${fake.claims[1]} ms`);
		assert.equal(fake.sessions.get("asked")!.indexedSeq, 2, "the session asked for is indexed");
	});

	it("reports a lease it cannot take, and looks again in 10 minutes without catching up", async () => {
		const fake = new FakeStore();
		fake.add("a", 2);
		fake.claim = async () => {
			throw new Error("the lease table is locked");
		};
		const errors: string[] = [];
		start(fake, { backfill: true, onError: (error) => errors.push(error.message) });
		await advance(606_000);
		assert.deepEqual(fake.claims, [5_000, 605_000]);
		assert.deepEqual(fake.backlogReads, []);
		assert.deepEqual(errors, [
			"History search indexing could not take the catch-up lease: the lease table is locked",
		]);
	});

	it("reports a pause it cannot record", async () => {
		const fake = new FakeStore();
		fake.add("older", 2);
		fake.add("saving", 0);
		fake.markPaused = async () => {
			throw new Error("the lease table is locked");
		};
		const errors: string[] = [];
		start(fake, { backfill: true, onError: (error) => errors.push(error.message) });
		await advance(4_500);
		for (let seq = 1; seq <= 14; seq++) {
			fake.save("saving", seq);
			await advance(500);
		}
		await advance(2_000);
		assert.deepEqual(errors, [
			"History search indexing could not record that the catch-up is paused: the lease table is locked",
		]);
	});

	it("reports a lease it cannot give up once, and goes on catching up", async () => {
		const fake = new FakeStore();
		fake.add("a", 2);
		fake.release = async () => {
			throw new Error("the lease row is locked");
		};
		const errors: string[] = [];
		start(fake, { backfill: true, onError: (error) => errors.push(error.message) });
		await advance(30_000);
		assert.equal(fake.releases.length, 1);
		assert.deepEqual(
			fake.writes.map((write) => write.sessionId),
			["a"],
		);
		fake.add("b", 2);
		await advance(10 * 60_000);
		assert.equal(fake.releases.length, 2);
		assert.deepEqual(
			fake.writes.map((write) => write.sessionId),
			["a", "b"],
			"the next pass still catches up",
		);
		assert.deepEqual(errors, [
			"History search indexing could not give up the catch-up lease: the lease row is locked",
		]);
	});

	it("asks to renew its lease at once when the writes of a session are refused again and again", async () => {
		const fake = new FakeStore();
		fake.add("a", 2);
		fake.add("b", 2);
		fake.refused.add("a");
		start(fake, { backfill: true });
		await advance(10_000);
		const firstReadOfB = fake.reads.find((read) => read.sessionId === "b")!.at;
		assert.ok(fake.renewals.length > 0, "a renewal was asked for");
		assert.ok(
			fake.renewals[0]! <= firstReadOfB,
			`the renewal (${fake.renewals[0]} ms) came before the next session (${firstReadOfB} ms), not 15 s into the pass`,
		);
		assert.deepEqual(
			fake.writes.map((write) => write.sessionId),
			["b"],
		);
	});

	it("catches up quietly with an index that keeps no lease and records no pause", async () => {
		const fake = new FakeStore();
		fake.add("older", 2);
		fake.add("saving", 0);
		for (const key of ["releaseBackfill", "markBackfillPaused"] as const) fake.missing.add(key);
		const errors: string[] = [];
		start(fake, { backfill: true, onError: (error) => errors.push(error.message) });
		await advance(4_500);
		for (let seq = 1; seq <= 14; seq++) {
			fake.save("saving", seq);
			await advance(500);
		}
		await advance(2_000);
		assert.deepEqual(
			fake.writes.filter((write) => write.lease !== undefined).map((write) => write.sessionId),
			["older"],
		);
		assert.deepEqual(errors, []);
		await indexing!.stop();
		indexing = undefined;

		const unleased = new FakeStore();
		unleased.add("older", 2);
		unleased.missing.add("claimBackfill");
		start(unleased, { backfill: true, onError: (error) => errors.push(error.message) });
		await advance(11 * 60_000);
		assert.deepEqual(unleased.backlogReads, [], "an index that gives no lease is not caught up");
		assert.deepEqual(errors, []);
	});

	it("stops quietly when the store closes under it, and reports nothing that fails once it stops", async () => {
		const closed = new FakeStore();
		closed.claim = async () => {
			throw new StoreClosedError({ adapter: "sqlite", location: "sessions.sqlite" } as StorageDescriptor);
		};
		const errors: string[] = [];
		start(closed, { backfill: true, onError: (error) => errors.push(error.message) });
		await advance(5_000);
		assert.equal(closed.unwatched, true, "the indexing stopped");
		assert.deepEqual(errors, []);
		indexing = undefined;

		const late = new FakeStore();
		const claim = deferred<boolean>();
		late.claim = () => claim.promise;
		start(late, { backfill: true, onError: (error) => errors.push(error.message) });
		await advance(5_000);
		const stopped = indexing!.stop();
		claim.reject(new Error("the lease table is locked"));
		await settle();
		await stopped;
		indexing = undefined;
		assert.deepEqual(errors, []);
	});

	it("renews no lease once it is stopping, even while a write is still in progress", async () => {
		const fake = new FakeStore();
		fake.add("a", 2);
		const read = deferred<SessionEntriesPage>();
		fake.read = () => read.promise;
		start(fake, { backfill: true });
		await advance(5_000);
		assert.equal(fake.reads.length, 1);
		const stopped = indexing!.stop();
		await advance(30_000);
		assert.deepEqual(fake.renewals, []);
		read.resolve({ entries: [], throughSeq: 2, lastSeq: 2 });
		await settle();
		await stopped;
		indexing = undefined;
	});

	it("stops at once while it sleeps between writes, or waits for a second without saves", async () => {
		const sleeping = new FakeStore();
		for (const sessionId of ["a", "b"]) sleeping.add(sessionId, 200);
		start(sleeping, { backfill: true });
		await advance(5_100);
		let stopped = false;
		void indexing!.stop().then(() => {
			stopped = true;
		});
		await settle();
		assert.equal(stopped, true, "it stopped in the sleep after the first write");
		indexing = undefined;

		const waiting = new FakeStore();
		waiting.add("older", 2);
		waiting.add("saving", 0);
		start(waiting, { backfill: true });
		await advance(4_900);
		waiting.save("saving", 1);
		await advance(400);
		stopped = false;
		void indexing!.stop().then(() => {
			stopped = true;
		});
		await settle();
		assert.equal(stopped, true, "it stopped while it waited for the saves to stop");
		indexing = undefined;
	});
});

describe("the indexing of what this process saves", () => {
	it("indexes a session 100 ms after a burst of saves, and a save during that indexing once it ends", async () => {
		const fake = new FakeStore();
		fake.add("live", 2);
		const firstRead = deferred<SessionEntriesPage>();
		fake.read = async (sessionId, query) =>
			fake.reads.length === 1 ? firstRead.promise : fake.page(sessionId, query);
		start(fake);
		fake.save("live", 2);
		await advance(50);
		fake.save("live", 2);
		await advance(49);
		assert.equal(fake.reads.length, 0);
		await advance(1);
		assert.deepEqual(
			fake.reads.map((read) => [read.query.fromSeq, read.at]),
			[[1, 100]],
		);
		await advance(60);
		fake.save("live", 3);
		await advance(340);
		assert.equal(fake.reads.length, 1, "no second indexing while the first goes on");
		firstRead.resolve({ entries: [], throughSeq: 2, lastSeq: 2 });
		await settle();
		// The save at 160 ms is indexed as soon as the indexing in progress ends, and a save after that 100 ms later.
		fake.save("live", 4);
		await advance(100);
		assert.deepEqual(
			fake.reads.map((read) => [read.query.fromSeq, read.at]),
			[
				[1, 100],
				[3, 500],
				[4, 600],
			],
		);
	});

	it("indexes a save it hears of as its indexing in progress ends, however late in that ending", async () => {
		// The save arrives a number of microtasks after the indexing's last write: at some number, after the indexing
		// looked for more saves and before it ended.
		for (let hops = 0; hops <= 40; hops++) {
			const fake = new FakeStore();
			fake.add("live", 2);
			start(fake);
			fake.onWrite = () => {
				fake.onWrite = undefined;
				let left = hops;
				const hop = () => {
					if (left-- > 0) queueMicrotask(hop);
					else fake.save("live", 3);
				};
				hop();
			};
			fake.save("live", 2);
			await advance(1_000);
			assert.equal(fake.sessions.get("live")!.indexedSeq, 3, `the save ${hops} microtasks after the write`);
			await indexing!.stop();
			indexing = undefined;
		}
	});

	it("skips a session deleted before its turn, reporting nothing", async () => {
		const fake = new FakeStore();
		fake.add("deleted", 2);
		const errors: string[] = [];
		start(fake, { onError: (error) => errors.push(error.message) });
		fake.save("deleted", 2);
		fake.sessions.delete("deleted");
		await advance(1_000);
		assert.deepEqual(fake.reads, []);
		assert.deepEqual(errors, []);
	});

	it("says it stopped only once the indexing in progress has ended", async () => {
		const fake = new FakeStore();
		fake.add("live", 2);
		const read = deferred<SessionEntriesPage>();
		fake.read = () => read.promise;
		const running = start(fake);
		indexing = undefined;
		fake.save("live", 2);
		await advance(100);
		assert.equal(fake.reads.length, 1);
		let stopped = false;
		void running.stop().then(() => {
			stopped = true;
		});
		await advance(1_000);
		assert.equal(stopped, false, "the read in progress has not ended");
		read.resolve({ entries: [], throughSeq: 2, lastSeq: 2 });
		await settle();
		assert.equal(stopped, true);
	});

	it("reports a watch of the store's writes it cannot end, and still stops", async () => {
		const fake = new FakeStore();
		const errors: string[] = [];
		const running = start(fake, { onError: (error) => errors.push(error.message) });
		indexing = undefined;
		fake.unwatchFailure = new Error("the list of watchers is locked");
		const stopped = running.stop();
		await settle();
		await stopped;
		assert.deepEqual(errors, [
			"History search indexing could not stop following the store's writes: the list of watchers is locked",
		]);
	});
});

describe("the timers of the indexing", () => {
	it("never keep the process alive", async () => {
		const fake = new FakeStore();
		for (let index = 0; index < 100; index++) fake.add(`s${String(index).padStart(3, "0")}`, 200);
		fake.add("saving", 0);
		start(fake, { backfill: true });
		const referenced: number[] = [];
		const check = () => referenced.push(referencedTimers());
		// The start delay, the pass with its sleeps and renewals, and the wait for the next pass.
		await advance(4_000, 50, check);
		// A second of saves waits the catch-up.
		for (let seq = 1; seq <= 4; seq++) {
			fake.save("saving", seq);
			await advance(250, 50, check);
		}
		await advance(40_000, 50, check);
		assert.equal(fake.renewals.length > 0, true, "a renewal was waited for");
		assert.deepEqual(new Set(referenced), new Set([0]));
	});

	it("are all gone once the indexing stops", async () => {
		const starting = new FakeStore();
		start(starting, { backfill: true });
		starting.add("live", 2);
		starting.save("live", 2);
		await advance(50);
		await indexing!.stop();
		indexing = undefined;
		assert.equal(vi.getTimerCount(), 0, "stopped in the start delay, with a save waiting to be indexed");

		const idle = new FakeStore();
		idle.add("live", 2);
		start(idle);
		await indexing!.stop();
		indexing = undefined;
		idle.watcher!.written("live", 3);
		assert.equal(vi.getTimerCount(), 0, "a save it hears of after it stopped");

		const between = new FakeStore();
		between.add("a", 2);
		start(between, { backfill: true });
		await advance(60_000);
		assert.deepEqual(between.releases.length, 1, "the pass ended");
		await indexing!.stop();
		indexing = undefined;
		assert.equal(vi.getTimerCount(), 0, "stopped while it waited for the next pass");
	});
});

describe("keeping a store's history index current for as long as it is open", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-kept-"));
		vi.stubEnv(ENV_AGENT_DIR, join(dir, "agent"));
		vi.stubEnv("ATOMIC_DEBUG", "1");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	});

	it("starts once per store, catching up older sessions", async () => {
		const fake = new FakeStore();
		fake.add("a", 2);
		const store = fake.store();
		const kept = keepHistoryIndexed(store);
		assert.ok(kept);
		indexing = kept;
		assert.equal(keepHistoryIndexed(store), kept);
		await advance(6_000);
		assert.deepEqual(fake.claims, [5_000]);
		assert.deepEqual(
			fake.writes.map((write) => write.sessionId),
			["a"],
		);
	});

	it("records its failures in the debug log", async () => {
		const fake = new FakeStore();
		const store = fake.store();
		store.searchIndex!.watchWrites = () => {
			throw new Error("the store refused to watch");
		};
		assert.equal(keepHistoryIndexed(store), undefined);
		vi.useRealTimers();
		const logged = () =>
			readFileSync(getDebugLogPath(), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { area: string; event: string; data: { message: string } });
		for (let tries = 0; ; tries++) {
			try {
				if (logged().length > 0) break;
			} catch {}
			assert.ok(tries < 100, "the debug log was written");
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.deepEqual(
			logged().map(({ area, event, data }) => ({ area, event, message: data.message })),
			[
				{
					area: "storage",
					event: "history-indexing-failed",
					message: "History search indexing could not follow the store's writes: the store refused to watch",
				},
			],
		);
	});
});

describe("whether a process is catching up a store's index", () => {
	it("is unknown without a lease to ask about, idle without a holder, and running or paused with one", async () => {
		const state = (index: Partial<SessionSearchIndex> | undefined) =>
			historyBackfillState({ ...(index === undefined ? {} : { searchIndex: index }) } as unknown as SessionStore);
		assert.equal(await state(undefined), "unknown");
		assert.equal(await state({}), "unknown");
		assert.equal(await state({ backfillLeased: async () => false }), "idle");
		assert.equal(await state({ backfillLeased: async () => true }), "running");
		assert.equal(await state({ backfillLeased: async () => true, backfillPaused: async () => false }), "running");
		assert.equal(await state({ backfillLeased: async () => true, backfillPaused: async () => true }), "paused");
	});
});
