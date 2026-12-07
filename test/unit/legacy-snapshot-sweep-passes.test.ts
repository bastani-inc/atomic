import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "vitest";
import { LEGACY_SNAPSHOT_TOMBSTONE_TYPE } from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	cancelPendingLegacySweep,
	runLegacySweepAfterFirstPrompt,
	setLegacyBackgroundSweepTimingForTesting,
} from "../../packages/coding-agent/src/core/snapshots/legacy-sweep-scheduler.js";
import { sleep } from "../helpers/runtime.js";
import {
	cleanups,
	DELAY_MS,
	gate,
	type ObservedStore,
	observedStore,
	openSession,
	seedSession,
	surface,
	sweptOnce,
	waitFor,
} from "./legacy-snapshot-sweep-fixtures.js";

const HOUR_MS = 60 * 60 * 1000;

const SETTLE_MS = 200;

async function entryTypeAt(observed: ObservedStore, id: string): Promise<string | undefined> {
	const row = await observed.db.get<{ entry_json: string }>(
		"SELECT entry_json FROM session_entries WHERE session_id = ? AND seq = 2",
		id,
	);
	if (!row) return undefined;
	const entry = JSON.parse(row.entry_json) as { type: string; customType?: string };
	return entry.type === "custom" ? entry.customType : entry.type;
}

function settledFlag(promise: Promise<unknown>): { readonly settled: boolean } {
	const flag = { settled: false };
	void promise.finally(() => {
		flag.settled = true;
	});
	return flag;
}

beforeEach(() => {
	setLegacyBackgroundSweepTimingForTesting({ delayMs: DELAY_MS, minIntervalMs: 0 });
});

afterEach(async () => {
	setLegacyBackgroundSweepTimingForTesting({});
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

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
});
