import assert from "node:assert/strict";
import { join } from "node:path";
import { SessionManager, SqlSessionStore } from "@bastani/atomic";
import { afterEach, beforeEach, describe, test } from "vitest";
import type { AgentSessionInternalSurface } from "../../packages/coding-agent/src/core/agent-session-methods.js";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import { LEGACY_SNAPSHOT_TOMBSTONE_TYPE } from "../../packages/coding-agent/src/core/snapshots/index.js";
import type { LegacySqlSweepResult } from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup.js";
import {
	cancelPendingLegacySweep,
	runLegacySweepAfterFirstPrompt,
	setLegacyBackgroundSweepTimingForTesting,
} from "../../packages/coding-agent/src/core/snapshots/legacy-sweep-scheduler.js";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import type { SessionStore } from "../../packages/coding-agent/src/core/storage/session/types.js";
import { areaRecords, withDebugLog } from "../helpers/debug-mode.js";
import { makeTempDirectory, removeTempDirectory, sleep } from "../helpers/runtime.js";

const HOUR_MS = 60 * 60 * 1000;
const DELAY_MS = 20;
const SETTLE_MS = 200;
/**
 * How early a timer may fire against `Date.now()`: it fires on the system's timer tick (15.6 ms on Windows) and counts
 * from the event loop's cached time, so two ticks.
 */
const TIMER_SLACK_MS = 40;
const cleanups: (() => Promise<void>)[] = [];

beforeEach(() => {
	setLegacyBackgroundSweepTimingForTesting({ delayMs: DELAY_MS, minIntervalMs: 0 });
});

afterEach(async () => {
	setLegacyBackgroundSweepTimingForTesting({});
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Gate {
	readonly opened: Promise<void>;
	open(): void;
}

function gate(): Gate {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
}

interface ObservedStore {
	readonly db: SqliteDatabase;
	readonly store: SqlSessionStore;
	readonly sessionSweeps: string[];
	readonly sessionSweepsFinished: string[];
	/** `startedAt` is when each pass started, by `Date.now()`, as the scheduler times them. */
	readonly backgroundPasses: { started: number; finished: number; readonly startedAt: number[] };
	storeClosed: boolean;
	holdSessionSweeps?: Gate;
	holdBackgroundPasses?: Gate;
	sessionSweepFailure?: Error;
	backgroundFailure?: Error;
	backgroundResults: LegacySqlSweepResult[];
}

async function observedStore(): Promise<ObservedStore> {
	const directory = makeTempDirectory("atomic-legacy-schedule-");
	const db = await openNodeSqliteDatabase(join(directory, "sessions.sqlite"));
	const store = await SqlSessionStore.open(db);
	const sweepSession = store.sweepLegacySession.bind(store);
	const sweepBackground = store.sweepLegacyBackground.bind(store);
	const observed: ObservedStore = {
		db,
		store,
		sessionSweeps: [],
		sessionSweepsFinished: [],
		backgroundPasses: { started: 0, finished: 0, startedAt: [] },
		storeClosed: false,
		backgroundResults: [],
	};
	cleanups.push(async () => {
		if (!observed.storeClosed) await store.close();
		await db.close();
		removeTempDirectory(directory);
	});
	store.sweepLegacySession = async (sessionId) => {
		observed.sessionSweeps.push(sessionId);
		try {
			await observed.holdSessionSweeps?.opened;
			if (observed.sessionSweepFailure) throw observed.sessionSweepFailure;
			return await sweepSession(sessionId);
		} finally {
			observed.sessionSweepsFinished.push(sessionId);
		}
	};
	store.sweepLegacyBackground = async (options) => {
		observed.backgroundPasses.started += 1;
		observed.backgroundPasses.startedAt.push(Date.now());
		try {
			await observed.holdBackgroundPasses?.opened;
			if (observed.backgroundFailure) throw observed.backgroundFailure;
			const result = await sweepBackground(options);
			return observed.backgroundResults.shift() ?? result;
		} finally {
			observed.backgroundPasses.finished += 1;
		}
	};
	return observed;
}

async function seedSession(
	observed: ObservedStore,
	id: string,
	modifiedAt: string,
	options: { readonly legacy?: boolean } = {},
): Promise<void> {
	const entries = [
		{
			type: "message",
			id: `${id}-m1`,
			parentId: null,
			timestamp: modifiedAt,
			message: { role: "user", content: "written by 0.10.31", timestamp: Date.parse(modifiedAt) },
		},
		...(options.legacy === false
			? []
			: [
					{
						type: "worktree_snapshot",
						id: `${id}-w1`,
						parentId: `${id}-m1`,
						timestamp: modifiedAt,
						root: "/repo",
						snapshotId: `snap-${id}`,
					},
				]),
	] as unknown as SessionEntry[];
	await observed.store.create({ id, version: 4, createdAt: modifiedAt, cwd: "/repo" }, entries);
	await observed.db.run("UPDATE session_sessions SET modified_at = ? WHERE id = ?", modifiedAt, id);
}

async function entryTypeAt(observed: ObservedStore, id: string): Promise<string | undefined> {
	const row = await observed.db.get<{ entry_json: string }>(
		"SELECT entry_json FROM session_entries WHERE session_id = ? AND seq = 2",
		id,
	);
	if (!row) return undefined;
	const entry = JSON.parse(row.entry_json) as { type: string; customType?: string };
	return entry.type === "custom" ? entry.customType : entry.type;
}

interface SessionShell {
	_disposed: boolean;
	readonly sessionManager: SessionManager;
}

async function openSession(observed: ObservedStore, id: string): Promise<SessionShell> {
	return { _disposed: false, sessionManager: await SessionManager.open(observed.store, id) };
}

const surface = (session: SessionShell | object) => session as unknown as AgentSessionInternalSurface;

async function waitFor(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!(await condition())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(10);
	}
}

function settledFlag(promise: Promise<unknown>): { readonly settled: boolean } {
	const flag = { settled: false };
	void promise.finally(() => {
		flag.settled = true;
	});
	return flag;
}

function sweptOnce(observed: ObservedStore, id: string): Promise<void> {
	return waitFor(() => observed.sessionSweepsFinished.includes(id), `the sweep of ${id}`);
}

describe("when pre-0.11 snapshot entries are cleared", () => {
	test("opening a session writes nothing; its first prompt sweeps it once; one background pass follows later", async () => {
		// The pass leaves the unopened session for a later look, so passes keep coming; one per minute here.
		setLegacyBackgroundSweepTimingForTesting({ delayMs: DELAY_MS, minIntervalMs: 60_000 });
		const observed = await observedStore();
		await observed.db.exec(
			"CREATE TABLE snapshot_collection (id INTEGER PRIMARY KEY, claimed_at INTEGER, holder TEXT, finished_at INTEGER)",
		);
		const now = Date.now();
		await seedSession(observed, "active", new Date(now - 60_000).toISOString());
		await seedSession(observed, "unopened", new Date(now - 48 * HOUR_MS).toISOString());

		const active = await openSession(observed, "active");
		assert.deepEqual(observed.sessionSweeps, []);
		assert.equal(await entryTypeAt(observed, "active"), "worktree_snapshot");

		runLegacySweepAfterFirstPrompt(surface(active));
		await sweptOnce(observed, "active");
		assert.equal(await entryTypeAt(observed, "active"), LEGACY_SNAPSHOT_TOMBSTONE_TYPE);

		runLegacySweepAfterFirstPrompt(surface(active));
		await waitFor(() => observed.backgroundPasses.finished === 1, "the background pass");
		await sleep(SETTLE_MS);
		assert.equal(
			await entryTypeAt(observed, "unopened"),
			"worktree_snapshot",
			"a background pass's first look at a session replaces none of its entries",
		);
		assert.deepEqual(observed.sessionSweeps, ["active"]);
		assert.equal(observed.backgroundPasses.started, 1);
	});

	test("the first prompt returns before the session's sweep has finished", async () => {
		const observed = await observedStore();
		await seedSession(observed, "slow", new Date().toISOString());
		const slow = await openSession(observed, "slow");
		const hold = gate();
		observed.holdSessionSweeps = hold;

		const returned = runLegacySweepAfterFirstPrompt(surface(slow));
		assert.equal(returned, undefined);
		await waitFor(() => observed.sessionSweeps.length === 1, "the sweep to start");
		await sleep(50);
		assert.deepEqual(observed.sessionSweepsFinished, []);

		hold.open();
		await sweptOnce(observed, "slow");
		assert.equal(await entryTypeAt(observed, "slow"), LEGACY_SNAPSHOT_TOMBSTONE_TYPE);
	});

	test("never sweeps for a session that was already disposed", async () => {
		const observed = await observedStore();
		await seedSession(observed, "gone", new Date().toISOString());
		const session = await openSession(observed, "gone");
		session._disposed = true;

		runLegacySweepAfterFirstPrompt(surface(session));
		await sleep(SETTLE_MS);

		assert.deepEqual(observed.sessionSweeps, []);
		assert.equal(observed.backgroundPasses.started, 0);
		assert.equal(await entryTypeAt(observed, "gone"), "worktree_snapshot");
	});

	test("two sessions of one store that finish their first prompt together share one background pass", async () => {
		const observed = await observedStore();
		await seedSession(observed, "a", new Date().toISOString(), { legacy: false });
		await seedSession(observed, "b", new Date().toISOString(), { legacy: false });
		const [a, b] = [await openSession(observed, "a"), await openSession(observed, "b")];

		runLegacySweepAfterFirstPrompt(surface(a));
		runLegacySweepAfterFirstPrompt(surface(b));
		await waitFor(() => observed.backgroundPasses.finished === 1, "the background pass");
		await sleep(SETTLE_MS);

		assert.deepEqual([...observed.sessionSweeps].sort(), ["a", "b"]);
		assert.equal(observed.backgroundPasses.started, 1);
	});

	test("starts no second background pass while one runs, and starts the next one after it ended", async () => {
		const observed = await observedStore();
		for (const id of ["a", "b", "c"]) await seedSession(observed, id, new Date().toISOString(), { legacy: false });
		const [a, b, c] = [
			await openSession(observed, "a"),
			await openSession(observed, "b"),
			await openSession(observed, "c"),
		];
		const hold = gate();
		observed.holdBackgroundPasses = hold;

		runLegacySweepAfterFirstPrompt(surface(a));
		await waitFor(() => observed.backgroundPasses.started === 1, "the first pass");
		runLegacySweepAfterFirstPrompt(surface(b));
		await sweptOnce(observed, "b");
		await sleep(SETTLE_MS);
		assert.equal(observed.backgroundPasses.started, 1);

		hold.open();
		await waitFor(() => observed.backgroundPasses.finished === 1, "the first pass to end");
		runLegacySweepAfterFirstPrompt(surface(c));
		await waitFor(() => observed.backgroundPasses.started === 2, "the next pass");
	});

	test("a pass asked for within the minimum interval runs once the interval has passed", async () => {
		const observed = await observedStore();
		for (const id of ["a", "b"]) await seedSession(observed, id, new Date().toISOString(), { legacy: false });
		const [a, b] = [await openSession(observed, "a"), await openSession(observed, "b")];
		const intervalMs = 2_000;
		setLegacyBackgroundSweepTimingForTesting({ delayMs: DELAY_MS, minIntervalMs: intervalMs });

		// The first pass takes a while, as on a loaded machine: the interval counts from when a pass starts.
		const firstPass = gate();
		observed.holdBackgroundPasses = firstPass;
		runLegacySweepAfterFirstPrompt(surface(a));
		await waitFor(() => observed.backgroundPasses.started === 1, "the first pass");
		await sleep(300);
		observed.holdBackgroundPasses = undefined;
		firstPass.open();
		await waitFor(() => observed.backgroundPasses.finished === 1, "the first pass to end");
		const askedAt = Date.now();
		runLegacySweepAfterFirstPrompt(surface(b));
		await sweptOnce(observed, "b");

		await waitFor(() => observed.backgroundPasses.started === 2, "the deferred pass");
		const [firstAt, deferredAt] = observed.backgroundPasses.startedAt as [number, number];
		assert.ok(askedAt - firstAt < intervalMs, `asked ${askedAt - firstAt} ms after the first pass started`);
		assert.ok(
			deferredAt - firstAt >= intervalMs - TIMER_SLACK_MS,
			`the deferred pass started ${deferredAt - firstAt} ms after the first`,
		);
	});

	test("repeats the background pass while it reports more to do, and stops once it reports done", async () => {
		const observed = await observedStore();
		await seedSession(observed, "a", new Date().toISOString());
		const a = await openSession(observed, "a");
		const more = { tombstonedEntries: 0, sessionsTouched: 0, deletedBlobs: 0, done: false };
		observed.backgroundResults.push(more, more, { ...more, done: true });
		setLegacyBackgroundSweepTimingForTesting({ delayMs: DELAY_MS, minIntervalMs: 30 });

		runLegacySweepAfterFirstPrompt(surface(a));
		await waitFor(() => observed.backgroundPasses.finished === 3, "three passes");
		await sleep(SETTLE_MS);

		assert.equal(observed.backgroundPasses.started, 3);
	});

	test("closing the store cancels its pending background pass, and no session of it schedules another", async () => {
		const observed = await observedStore();
		await seedSession(observed, "a", new Date().toISOString(), { legacy: false });
		await seedSession(observed, "b", new Date().toISOString(), { legacy: false });
		const [a, b] = [await openSession(observed, "a"), await openSession(observed, "b")];
		setLegacyBackgroundSweepTimingForTesting({ delayMs: 150, minIntervalMs: 0 });

		runLegacySweepAfterFirstPrompt(surface(a));
		await sweptOnce(observed, "a");
		await sleep(10);
		await observed.store.close();
		observed.storeClosed = true;
		runLegacySweepAfterFirstPrompt(surface(b));
		await sleep(450);

		assert.equal(observed.backgroundPasses.started, 0);
	});

	test("disposing a session waits for its running sweep and schedules no background pass", async () => {
		const observed = await observedStore();
		await seedSession(observed, "a", new Date().toISOString());
		const a = await openSession(observed, "a");
		const hold = gate();
		observed.holdSessionSweeps = hold;

		runLegacySweepAfterFirstPrompt(surface(a));
		await waitFor(() => observed.sessionSweeps.length === 1, "the session sweep");
		a._disposed = true;
		const disposing = cancelPendingLegacySweep(surface(a));
		const disposed = settledFlag(disposing);
		await sleep(50);
		assert.equal(disposed.settled, false);

		hold.open();
		await disposing;
		assert.deepEqual(observed.sessionSweepsFinished, ["a"]);
		await sleep(SETTLE_MS);
		assert.equal(observed.backgroundPasses.started, 0);
		assert.equal(await entryTypeAt(observed, "a"), LEGACY_SNAPSHOT_TOMBSTONE_TYPE);
	});

	test("disposing a session cancels the background pass it scheduled", async () => {
		const observed = await observedStore();
		await seedSession(observed, "a", new Date().toISOString(), { legacy: false });
		const a = await openSession(observed, "a");
		setLegacyBackgroundSweepTimingForTesting({ delayMs: 150, minIntervalMs: 0 });

		runLegacySweepAfterFirstPrompt(surface(a));
		await sweptOnce(observed, "a");
		await sleep(10);
		a._disposed = true;
		await cancelPendingLegacySweep(surface(a));
		await sleep(450);

		assert.equal(observed.backgroundPasses.started, 0);
	});

	test("disposing a session waits for a background pass that is running", async () => {
		const observed = await observedStore();
		await seedSession(observed, "a", new Date().toISOString());
		const a = await openSession(observed, "a");
		const hold = gate();
		observed.holdBackgroundPasses = hold;

		runLegacySweepAfterFirstPrompt(surface(a));
		await waitFor(() => observed.backgroundPasses.started === 1, "the background pass");
		const disposing = cancelPendingLegacySweep(surface(a));
		const disposed = settledFlag(disposing);
		await sleep(50);
		assert.equal(disposed.settled, false);

		hold.open();
		await disposing;
		assert.equal(observed.backgroundPasses.finished, 1);
	});

	test("a pending background pass does not keep the process alive", async () => {
		setLegacyBackgroundSweepTimingForTesting({ delayMs: 60_000, minIntervalMs: 0 });
		const store = {
			sweepLegacyBackground: async () => ({ tombstonedEntries: 0, sessionsTouched: 0, deletedBlobs: 0 }),
		} as unknown as SessionStore;
		const session = {
			_disposed: false,
			sessionManager: {
				isPersisted: () => true,
				sweepLegacySnapshots: async () => undefined,
				getSessionId: () => "s",
				getSessionStore: () => store,
			},
		};
		const timers = () => process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
		const before = timers();

		runLegacySweepAfterFirstPrompt(surface(session));
		await cancelPendingLegacySweep(surface(session));
		const after = timers();
		await cancelPendingLegacySweep(surface(session));

		assert.equal(after, before);
	});
});

describe("debug records of the clearing", () => {
	const recorded = async (log: Parameters<Parameters<typeof withDebugLog>[1]>[0]) =>
		(await areaRecords(log, "storage")).filter((record) => record.event.startsWith("legacy-snapshot-"));

	test("in debug mode a sweep and a background pass that removed something record what they removed", async () => {
		await withDebugLog("ATOMIC_DEBUG", async (log) => {
			const observed = await observedStore();
			await seedSession(observed, "active", new Date().toISOString());
			observed.backgroundResults.push({ tombstonedEntries: 2, sessionsTouched: 1, deletedBlobs: 0, done: true });
			const active = await openSession(observed, "active");

			runLegacySweepAfterFirstPrompt(surface(active));
			await waitFor(() => observed.backgroundPasses.finished === 1, "the background pass");
			await sleep(50);

			assert.deepEqual(await recorded(log), [
				{ event: "legacy-snapshot-session-sweep", data: { sessionId: "active", tombstonedEntries: 1 } },
				{
					event: "legacy-snapshot-background-sweep",
					data: { tombstonedEntries: 2, sessionsTouched: 1, deletedBlobs: 0 },
				},
			]);
		});
	});

	test("in debug mode a background pass that only deleted blobs records it", async () => {
		await withDebugLog("ATOMIC_DEBUG", async (log) => {
			const observed = await observedStore();
			await seedSession(observed, "clean", new Date().toISOString(), { legacy: false });
			observed.backgroundResults.push({ tombstonedEntries: 0, sessionsTouched: 0, deletedBlobs: 3, done: true });
			const clean = await openSession(observed, "clean");

			runLegacySweepAfterFirstPrompt(surface(clean));
			await waitFor(() => observed.backgroundPasses.finished === 1, "the background pass");
			await sleep(50);

			assert.deepEqual(await recorded(log), [
				{
					event: "legacy-snapshot-background-sweep",
					data: { tombstonedEntries: 0, sessionsTouched: 0, deletedBlobs: 3 },
				},
			]);
		});
	});

	test("in debug mode a sweep and a background pass that removed nothing record nothing", async () => {
		await withDebugLog("ATOMIC_DEBUG", async (log) => {
			const observed = await observedStore();
			await seedSession(observed, "clean", new Date().toISOString(), { legacy: false });
			const clean = await openSession(observed, "clean");

			runLegacySweepAfterFirstPrompt(surface(clean));
			await waitFor(() => observed.backgroundPasses.finished === 1, "the background pass");
			await sleep(50);

			assert.deepEqual(observed.sessionSweeps, ["clean"]);
			assert.deepEqual(await recorded(log), []);
		});
	});

	test("in debug mode failed sweeps are recorded with their message, and a failed session sweep still schedules the background pass", async () => {
		await withDebugLog("ATOMIC_DEBUG", async (log) => {
			const observed = await observedStore();
			await seedSession(observed, "active", new Date().toISOString());
			observed.sessionSweepFailure = new Error("session table is locked");
			observed.backgroundFailure = new Error("store went offline");
			const active = await openSession(observed, "active");

			runLegacySweepAfterFirstPrompt(surface(active));
			await waitFor(() => observed.backgroundPasses.finished === 1, "the background pass");
			await sleep(50);

			assert.deepEqual(await recorded(log), [
				{
					event: "legacy-snapshot-session-sweep-failed",
					data: { sessionId: "active", message: "session table is locked" },
				},
				{ event: "legacy-snapshot-background-sweep-failed", data: { message: "store went offline" } },
			]);
		});
	});

	test("in debug mode each failure of a session manager while the clearing starts is recorded, and starting it never throws", async () => {
		await withDebugLog("ATOMIC_DEBUG", async (log) => {
			const fail = (what: string) => () => {
				throw new Error(what);
			};
			const shells = [
				{ _disposed: false, sessionManager: { isPersisted: fail("persisted check failed") } },
				{
					_disposed: false,
					sessionManager: {
						isPersisted: () => true,
						sweepLegacySnapshots: async () => ({ tombstonedEntries: 0, sessionsTouched: 0, deletedBlobs: 0 }),
						getSessionId: () => "lookup",
						getSessionStore: fail("store lookup failed"),
					},
				},
				{
					_disposed: false,
					sessionManager: {
						isPersisted: () => true,
						sweepLegacySnapshots: () => Promise.reject(new Error("sweep failed")),
						getSessionId: fail("id lookup failed"),
						getSessionStore: fail("store lookup failed too"),
					},
				},
				{ _disposed: false },
			];
			for (const shell of shells) assert.doesNotThrow(() => runLegacySweepAfterFirstPrompt(surface(shell)));
			await waitFor(async () => (await recorded(log)).length === 5, "five failure records");

			assert.deepEqual((await recorded(log)).map((record) => `${record.event}: ${record.data.message}`).sort(), [
				"legacy-snapshot-background-sweep-failed: store lookup failed",
				"legacy-snapshot-background-sweep-failed: store lookup failed too",
				"legacy-snapshot-session-sweep-failed: Cannot read properties of undefined (reading 'isPersisted')",
				"legacy-snapshot-session-sweep-failed: persisted check failed",
				"legacy-snapshot-session-sweep-failed: sweep failed",
			]);
		});
	});
});
