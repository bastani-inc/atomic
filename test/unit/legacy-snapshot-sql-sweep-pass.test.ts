import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";
import {
	isLegacySnapshotEntry,
	type LegacyCyclePage,
	type LegacySweepSqlAdapter,
	type LegacySweepState,
	sweepLegacySessionInSql,
	sweepLegacySnapshotsBackgroundInSql,
} from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup.js";

afterEach(() => {
	vi.useRealTimers();
});

const quietPage: LegacyCyclePage = {
	scannedRows: 10,
	tombstonedEntries: 0,
	skippedEntries: 0,
	tombstonedSessionIds: [],
	touchedSessionIds: [],
	cycleEnded: true,
	clean: true,
};

interface Recorded {
	readonly adapter: LegacySweepSqlAdapter;
	readonly pages: { readonly maxEntries?: number }[];
	readonly calls: string[];
	readonly deleteLimits: number[];
}

/**
 * A store's side of the background pass that records what the pass asks of it: `pages` are the pages its walk returns
 * in turn, `blobs` the unreferenced blobs a delete can find, and `state` what it says of its progress.
 */
function recordingAdapter(
	options: {
		readonly dialect?: "sqlite" | "postgres";
		readonly pages?: readonly LegacyCyclePage[];
		readonly blobs?: number;
		readonly state?: LegacySweepState;
		readonly lease?: "both" | "acquire-only" | "none";
		readonly pageTakesMs?: number;
	} = {},
): Recorded {
	const pages: { readonly maxEntries?: number }[] = [];
	const calls: string[] = [];
	const deleteLimits: number[] = [];
	const queued = [...(options.pages ?? [quietPage])];
	let blobs = options.blobs ?? 0;
	const lease = options.lease ?? "both";
	const adapter: LegacySweepSqlAdapter = {
		dialect: options.dialect ?? "sqlite",
		transaction: async () => {
			throw new Error("not used by a background pass");
		},
		readState: async () => options.state ?? { persisted: true, leftovers: false },
		scanCyclePage: async (page) => {
			pages.push({ maxEntries: page.maxEntries });
			if (options.pageTakesMs !== undefined)
				await new Promise((resolve) => setTimeout(resolve, options.pageTakesMs));
			return queued.shift() ?? quietPage;
		},
		deleteUnreferencedBlobs: async ({ limit }) => {
			deleteLimits.push(limit);
			const deleted = Math.min(limit, blobs);
			blobs -= deleted;
			return deleted;
		},
		clearLeftoversWhenNoOldEntries: async () => {
			calls.push("clear leftovers");
			return true;
		},
		...(lease === "none"
			? {}
			: {
					tryAcquireCollectionLease: async () => {
						calls.push("acquire lease");
						return true;
					},
				}),
		...(lease === "both"
			? {
					releaseCollectionLease: async () => {
						calls.push("release lease");
					},
				}
			: {}),
	};
	return { adapter, pages, calls, deleteLimits };
}

const leftoversAfterCleanWalk: LegacySweepState = {
	persisted: true,
	clean: { startedAt: 1_765_000_000, completedAt: 1_765_000_100 },
	leftovers: true,
};

describe("a background pass over a SQL store", () => {
	test("replaces at most 8 old entries per transaction on SQLite and 32 on PostgreSQL, unless told otherwise", async () => {
		const sqlite = recordingAdapter({ dialect: "sqlite" });
		await sweepLegacySnapshotsBackgroundInSql(sqlite.adapter, { pauseFactor: 0 });
		const postgres = recordingAdapter({ dialect: "postgres" });
		await sweepLegacySnapshotsBackgroundInSql(postgres.adapter, { pauseFactor: 0 });
		const told = recordingAdapter({ dialect: "postgres" });
		await sweepLegacySnapshotsBackgroundInSql(told.adapter, { pauseFactor: 0, maxEntriesPerTransaction: 3 });
		assert.deepEqual(
			[sqlite.pages, postgres.pages, told.pages],
			[[{ maxEntries: 8 }], [{ maxEntries: 32 }], [{ maxEntries: 3 }]],
		);
	});

	test("walks page after page until its walk of the entries table ends", async () => {
		const walking = { ...quietPage, cycleEnded: false, clean: false };
		const recorded = recordingAdapter({ pages: [walking, walking, quietPage] });
		const result = await sweepLegacySnapshotsBackgroundInSql(recorded.adapter, { pauseFactor: 0 });
		assert.equal(recorded.pages.length, 3);
		assert.equal(result.scannedRows, 30);
	});

	describe("after each transaction, waits as long as the transaction took times the pause factor", () => {
		async function settlesAfter(pauseFactor: number | undefined): Promise<number> {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
			const recorded = recordingAdapter({ pageTakesMs: 100 });
			let settled = false;
			const pass = sweepLegacySnapshotsBackgroundInSql(
				recorded.adapter,
				pauseFactor === undefined ? {} : { pauseFactor },
			).then(() => {
				settled = true;
			});
			await vi.advanceTimersByTimeAsync(100);
			let waited = 0;
			while (!settled && waited < 1_000) {
				await vi.advanceTimersByTimeAsync(1);
				waited += 1;
			}
			await pass;
			return waited;
		}

		test("as long again by default", async () => {
			assert.equal(await settlesAfter(undefined), 100);
		});

		test("twice as long with a factor of 2", async () => {
			assert.equal(await settlesAfter(2), 200);
		});

		test("not at all with a factor of 0", async () => {
			assert.equal(await settlesAfter(0), 0);
		});
	});

	test("deletes unreferenced old blobs in batches of at most 128, up to the pass's budget, under the collection lease", async () => {
		const recorded = recordingAdapter({ state: leftoversAfterCleanWalk, blobs: 1_000 });
		const result = await sweepLegacySnapshotsBackgroundInSql(recorded.adapter, {
			pauseFactor: 0,
			maxBlobsPerPass: 130,
		});
		assert.equal(result.deletedBlobs, 130);
		assert.deepEqual(recorded.deleteLimits, [128, 2]);
		assert.deepEqual(recorded.calls, ["acquire lease", "clear leftovers", "release lease"]);
	});

	test("deletes no blob and takes no lease when its budget is 0", async () => {
		const recorded = recordingAdapter({ state: leftoversAfterCleanWalk, blobs: 10 });
		const result = await sweepLegacySnapshotsBackgroundInSql(recorded.adapter, {
			pauseFactor: 0,
			maxBlobsPerPass: 0,
		});
		assert.equal(result.deletedBlobs, 0);
		assert.deepEqual(recorded.deleteLimits, []);
		assert.deepEqual(recorded.calls, []);
	});

	test("deletes blobs with a store that has no collection lease, and releases none it can't", async () => {
		const withoutLease = recordingAdapter({ state: leftoversAfterCleanWalk, blobs: 3, lease: "none" });
		assert.equal(
			(await sweepLegacySnapshotsBackgroundInSql(withoutLease.adapter, { pauseFactor: 0 })).deletedBlobs,
			3,
		);
		const acquireOnly = recordingAdapter({ state: leftoversAfterCleanWalk, blobs: 3, lease: "acquire-only" });
		assert.equal(
			(await sweepLegacySnapshotsBackgroundInSql(acquireOnly.adapter, { pauseFactor: 0 })).deletedBlobs,
			3,
		);
		assert.deepEqual(acquireOnly.calls, ["acquire lease", "clear leftovers"]);
	});
});

describe("clearing one session in a SQL store", () => {
	test("reads its old entries in pages of 512 unless told otherwise, and of at least one", async () => {
		const limits: number[] = [];
		const adapter = recordingAdapter().adapter;
		const reading: LegacySweepSqlAdapter = {
			...adapter,
			transaction: (fn) =>
				fn({
					selectLegacyEntriesAfter: async (_sessionId, _afterSeq, scanLimit) => {
						limits.push(scanLimit);
						return { entries: [], nextAfterSeq: null };
					},
					tombstoneEntries: async () => ({ replaced: 0, touchedIds: [] }),
				}),
		};
		await sweepLegacySessionInSql(reading, "s");
		await sweepLegacySessionInSql(reading, "s", { scanLimit: 5 });
		await sweepLegacySessionInSql(reading, "s", { scanLimit: 0 });
		assert.deepEqual(limits, [512, 5, 1]);
	});
});

describe("which entries are old snapshot entries", () => {
	test("only objects whose type is worktree_snapshot", () => {
		assert.equal(isLegacySnapshotEntry({ type: "worktree_snapshot", id: "w" }), true);
		for (const value of [null, undefined, "worktree_snapshot", 7, { type: "custom" }, {}]) {
			assert.equal(isLegacySnapshotEntry(value), false, String(value));
		}
	});
});
