import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "vitest";
import {
	cancelPendingLegacySweep,
	runLegacySweepAfterFirstPrompt,
	setLegacyBackgroundSweepTimingForTesting,
} from "../../packages/coding-agent/src/core/snapshots/legacy-sweep-scheduler.js";
import type { SessionStore } from "../../packages/coding-agent/src/core/storage/session/types.js";
import { areaRecords, withDebugLog } from "../helpers/debug-mode.js";
import { sleep } from "../helpers/runtime.js";
import {
	cleanups,
	DELAY_MS,
	gate,
	observedStore,
	openSession,
	seedSession,
	surface,
	sweptOnce,
	waitFor,
} from "./legacy-snapshot-sweep-fixtures.js";

/**
 * How early a timer may fire against `Date.now()`: it fires on the system's timer tick (15.6 ms on Windows) and counts
 * from the event loop's cached time, so two ticks.
 */
const TIMER_SLACK_MS = 40;
beforeEach(() => {
	setLegacyBackgroundSweepTimingForTesting({ delayMs: DELAY_MS, minIntervalMs: 0 });
});

afterEach(async () => {
	setLegacyBackgroundSweepTimingForTesting({});
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("when pre-0.11 snapshot entries are cleared", () => {
	test("a pass asked for within the minimum interval runs once the interval has passed", async () => {
		const observed = await observedStore();
		for (const id of ["a", "b"]) await seedSession(observed, id, new Date().toISOString(), { legacy: false });
		const [a, b] = [await openSession(observed, "a"), await openSession(observed, "b")];
		const intervalMs = 2_000;
		setLegacyBackgroundSweepTimingForTesting({ delayMs: DELAY_MS, minIntervalMs: intervalMs });

		// The first pass takes a while, as on a loaded machine: the interval counts from when a pass starts.
		// Skip the real SQLite pass (tested elsewhere) so slow disk I/O + cooperative pauses do not stretch the 2 s window.
		observed.skipBackgroundSql = true;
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
		await waitFor(() => observed.backgroundPasses.finished === 2, "the deferred pass to end");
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
