import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { StorageTransientError } from "../../packages/coding-agent/src/core/storage/errors.js";
import { sessionWriteTransaction } from "../../packages/coding-agent/src/core/storage/session/session-transactions.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import {
	BackgroundCollectionPace,
	SqlSnapshotBlobStore,
} from "../../packages/coding-agent/src/core/worktree-snapshot/blob-store.js";
import { snapshotBlob } from "../../packages/coding-agent/src/core/worktree-snapshot/env-hash.js";
import { postgresSkipReason, withPostgresDatabase } from "../helpers/postgres-database.js";
import { sleep } from "../helpers/runtime.js";
import { snapshotEntry, syntheticSnapshot, textBlob } from "../helpers/snapshot-reference-index.js";
import { within } from "./storage-conformance-matrix-fork-staging-helpers.js";

const poolerUrl = process.env.ATOMIC_TEST_PGBOUNCER_URL || undefined;
const WRITERS = 4;
const WRITES_PER_WRITER = 40;
const OVERLAP_TIMEOUT_MS = 5_000;
// Local SQL normally takes milliseconds; allow headroom for shared runners and multi-chunk deletes.
const DELETE_P99_BUDGET_MS = 100;
const MIB = 1024 * 1024;
// The shorter production writer budget; ordinary session writers use the adapter default of 30 seconds.
const MIN_WRITER_LOCK_BUDGET_MS = 2_000;

test.skipIf(postgresSkipReason !== undefined).each([false, true])(
	"a session write succeeds behind a granted snapshot batch (force timeout: %s) (#6831)",
	async (forceTimeout) => {
		await withPostgresDatabase(async ({ open }) => {
			const control = await open();
			const blocker = await open();
			const sessions = await SqlSessionStore.open(await open());
			const store = await SqlSnapshotBlobStore.open(await open());
			const orphan = textBlob("orphan in a granted delete batch");
			await store.putBlobs([orphan]);
			const gate = 6831;
			await control.exec(`
				CREATE FUNCTION hold_test_snapshot_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
					PERFORM set_config('lock_timeout', '0', true);
					PERFORM pg_advisory_xact_lock(${gate});
					RETURN OLD;
				END $$;
				CREATE TRIGGER hold_test_snapshot_delete BEFORE DELETE ON ${store.table}
				FOR EACH ROW EXECUTE FUNCTION hold_test_snapshot_delete();
			`);
			const held = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const holding = blocker.transaction(
				async (tx) => {
					await tx.get(`SELECT pg_advisory_xact_lock(${gate})`);
					held.resolve();
					await release.promise;
				},
				{ readOnly: true },
			);
			const abort = new AbortController();
			const pace = new BackgroundCollectionPace(abort.signal);
			pace.keepProcessAlive();
			const waitForLock = async (filter: string) => {
				while (!abort.signal.aborted) {
					if (
						await control.get(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
						AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND ${filter}`)
					)
						return;
					await sleep(1);
				}
			};
			let gc: Promise<readonly string[]> | undefined;
			let writer: ReturnType<SqlSessionStore["create"]> | undefined;
			try {
				await within(held.promise, "hold the test's DELETE gate", OVERLAP_TIMEOUT_MS);
				gc = store.collectGarbage({ graceSeconds: 0, pace, signal: abort.signal });
				void gc.catch(() => {});
				await within(
					waitForLock(`classid = 0 AND objid = ${gate}`),
					"observe GC inside its DELETE",
					OVERLAP_TIMEOUT_MS,
				);
				writer = sessions.create(
					{ id: "alongside", version: 4, cwd: "/repo", createdAt: "2026-01-01T00:00:00.000Z" },
					[],
				);
				const writerWithinBudget = within(writer, "commit the waiting session write", MIN_WRITER_LOCK_BUDGET_MS);
				void writerWithinBudget.catch(() => {});
				await within(
					waitForLock("mode = 'ShareLock'"),
					"observe a writer waiting behind granted GC",
					OVERLAP_TIMEOUT_MS,
				);
				if (forceTimeout) {
					await assert.rejects(
						within(gc, "slow GC must abort within a writer's lock budget", MIN_WRITER_LOCK_BUDGET_MS),
						(error) => error instanceof StorageTransientError && error.code === "transaction-timeout",
					);
					assert.deepEqual(await store.getBlob(orphan.hash), orphan.data, "a timed-out delete rolled back");
				} else {
					release.resolve();
					assert.deepEqual(await within(gc, "commit the granted collection batch", MIN_WRITER_LOCK_BUDGET_MS), [
						orphan.hash,
					]);
				}
				await writerWithinBudget;
				assert.equal((await sessions.load("alongside")).header.id, "alongside");
			} finally {
				abort.abort();
				release.resolve();
				await Promise.allSettled([holding, gc, writer]);
			}
		});
	},
);

test.skipIf(postgresSkipReason !== undefined)(
	"background snapshot repair backs off outside the exclusive transaction (#6831)",
	async () => {
		await withPostgresDatabase(async ({ open }) => {
			const control = await open();
			const reader = await open();
			const sessions = await SqlSessionStore.open(await open());
			const store = await SqlSnapshotBlobStore.open(await open());
			const orphan = snapshotBlob(new Uint8Array(MIB + 1));
			await store.putBlobs([orphan]);
			await control.exec(`
			CREATE TRIGGER ${store.table}_chunks_delete AFTER DELETE ON ${store.table}
			FOR EACH ROW EXECUTE FUNCTION ${store.table}_chunks_delete_all_fn();
			DROP TRIGGER ${store.table}_chunks_delete_all ON ${store.table};
		`);
			const held = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const holding = reader.transaction(
				async (tx) => {
					await tx.get(`SELECT hash FROM ${store.table} LIMIT 1`);
					held.resolve();
					await release.promise;
				},
				{ readOnly: true },
			);
			const abort = new AbortController();
			let backedOff = false;
			const pace = new (class extends BackgroundCollectionPace {
				override wait(ms: number) {
					if (ms > 0) backedOff = true;
					return super.wait(ms);
				}
			})(abort.signal);
			pace.keepProcessAlive();
			let collecting: Promise<readonly string[]> | undefined;
			try {
				await within(held.promise, "read transaction holding the blob table", OVERLAP_TIMEOUT_MS);
				collecting = store.collectGarbage({ graceSeconds: 0, pace, signal: abort.signal });
				void collecting.catch(() => {});
				const repair = async () => {
					while (!abort.signal.aborted && !backedOff) {
						if (
							await control.get(
								`SELECT 1 FROM pg_locks WHERE relation = '${store.table}'::regclass AND NOT granted`,
							)
						)
							return "queued";
						await sleep(1);
					}
					return "backed off";
				};
				assert.equal(await within(repair(), "observe attempted trigger repair", OVERLAP_TIMEOUT_MS), "backed off");
				await within(
					sessions.create(
						{ id: "unrelated", version: 4, cwd: "/repo", createdAt: "2026-01-01T00:00:00.000Z" },
						[],
					),
					"unrelated writer while the trigger repair is blocked",
					OVERLAP_TIMEOUT_MS,
				);
				release.resolve();
				assert.deepEqual(await within(collecting, "finish trigger repair and deletion", OVERLAP_TIMEOUT_MS), [
					orphan.hash,
				]);
				assert.equal((await control.get<{ count: number }>("SELECT count(*) FROM snapshot_blob_chunks"))?.count, 0);
			} finally {
				abort.abort();
				release.resolve();
				await Promise.allSettled([holding, collecting]);
			}
		});
	},
);

for (const throughPooler of [false, true]) {
	const route = throughPooler ? "PgBouncer in transaction mode" : "direct PostgreSQL";
	describe.skipIf(postgresSkipReason !== undefined || (throughPooler && poolerUrl === undefined))(route, () => {
		test("busy snapshot collection does not queue ahead of session writers, then deletes the orphaned blobs (#6831)", async () => {
			await withPostgresDatabase(async (scope) => {
				const url = new URL(throughPooler ? poolerUrl! : scope.url);
				url.pathname = `/${scope.name}`;
				const open = () => scope.open({ url: url.href });
				const control = await scope.open();
				const blocker = await open();
				const sessions = await SqlSessionStore.open(await open());
				const session = await sessions.create(
					{ id: "live", version: 4, cwd: "/repo", createdAt: "2026-01-01T00:00:00.000Z" },
					[],
				);
				const gcDatabase = await open();
				const store = await SqlSnapshotBlobStore.open(gcDatabase);
				await store.completeIndex();
				const transact = gcDatabase.transaction.bind(gcDatabase);
				let lastTransactionMs = 0;
				gcDatabase.transaction = async (body, options) => {
					const startedAt = performance.now();
					const result = await transact(body, options);
					lastTransactionMs = performance.now() - startedAt;
					return result;
				};
				const deleteTimes: number[] = [];
				const writers = await Promise.all(Array.from({ length: WRITERS }, open));
				await control.exec(`
					CREATE TABLE collected_test_writes (writer int, sequence int, PRIMARY KEY (writer, sequence));
					CREATE TABLE collected_test_batches (blobs int, bytes bigint);
					CREATE FUNCTION measure_test_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
						INSERT INTO collected_test_batches
						SELECT count(*), sum(bytes)
						FROM collected_test_deleted HAVING count(*) > 0;
						RETURN NULL;
					END $$;
					CREATE TRIGGER measure_test_delete AFTER DELETE ON ${store.table}
					REFERENCING OLD TABLE AS collected_test_deleted FOR EACH STATEMENT EXECUTE FUNCTION measure_test_delete();
				`);
				const orphans = [
					...Array.from({ length: 64 }, (_, index) => textBlob(`orphan under load ${index}`)),
					snapshotBlob(new Uint8Array(9 * MIB).fill(1)),
					snapshotBlob(new Uint8Array(9 * MIB).fill(2)),
				];
				const retained = textBlob("a writer records this blob after the collector has found it");
				await store.putBlobs([...orphans, retained]);
				const held = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const holding = blocker.transaction(
					async () => {
						held.resolve();
						await release.promise;
					},
					sessionWriteTransaction("session_sessions", "busy"),
				);
				const abort = new AbortController();
				const retry = Promise.withResolvers<void>();
				const pace = new (class extends BackgroundCollectionPace {
					override wait(ms: number) {
						if (ms > 0) retry.resolve();
						return super.wait(ms);
					}
				})(abort.signal);
				pace.keepProcessAlive();
				const holder = "snapshot-test-collector";
				let exclusiveWaits = 0;
				let sharedWaits = 0;
				let released = false;
				const sampling = async () => {
					while (!abort.signal.aborted && !released) {
						// The isolated database has one continuous shared holder, one collector (exclusive), and N
						// writes with distinct domains. A pending shared lock here is behind an exclusive request.
						const pending = await control.all<{ mode: string }>(
							`SELECT mode FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
							AND locktype = 'advisory' AND NOT granted`,
						);
						exclusiveWaits += pending.filter(({ mode }) => mode === "ExclusiveLock").length;
						sharedWaits += pending.filter(({ mode }) => mode === "ShareLock").length;
						await sleep(1);
					}
				};
				const writes = async (first: number, pauseMs: number) => {
					await Promise.all(
						writers.map(async (writer, index) => {
							for (let sequence = first; sequence < first + WRITES_PER_WRITER; sequence++) {
								await writer.transaction(
									async (tx) => {
										await tx.run("INSERT INTO collected_test_writes VALUES (?, ?)", index, sequence);
									},
									sessionWriteTransaction("session_sessions", `writer-${index}`),
								);
								if (pauseMs > 0) await sleep(pauseMs);
							}
						}),
					);
				};
				let collecting: Promise<readonly string[]> | undefined;
				let writing: Promise<void> | undefined;
				let sampled: Promise<void> | undefined;
				try {
					await within(held.promise, "start the active session writer", OVERLAP_TIMEOUT_MS);
					sampled = sampling();
					collecting = (async () => {
						assert.equal(await store.claimCollection(3600, holder, pace), true);
						return store.collectGarbage({
							graceSeconds: 0,
							holder,
							pace,
							signal: abort.signal,
							// Includes setup, lock acquisition, deletion and commit acknowledgement: an upper bound on the hold.
							onBatch: (deleted) => {
								if (deleted.length > 0) deleteTimes.push(lastTransactionMs);
							},
						});
					})();
					void collecting.catch(() => {});
					await within(retry.promise, "observe a busy collector retry", OVERLAP_TIMEOUT_MS);
					writing = writes(0, 0);
					await sessions.append(
						"live",
						[snapshotEntry("/repo", "saved", syntheticSnapshot("saved", [retained.hash]))],
						{ expectSeq: session.lastSeq, epoch: session.epoch },
					);
					await within(writing, "finish concurrent writes while the collector retries", OVERLAP_TIMEOUT_MS);
					released = true;
					await sampled;
					console.info(
						`${route}: ${WRITERS * WRITES_PER_WRITER} writes while the collector was busy; ${exclusiveWaits}/${sharedWaits} exclusive/shared wait samples`,
					);
					assert.equal(
						(await control.get<{ holder: string }>("SELECT holder FROM snapshot_collection"))?.holder,
						holder,
						"claim itself does not need database-wide exclusion",
					);
					assert.equal(exclusiveWaits, 0, "collector queued for an advisory lock instead of trying it");
					assert.equal(sharedWaits, 0, "writers queued behind a waiting collector");
					release.resolve();
					await holding;
					// Continue writing with short gaps: after a gap the collector can hold the key for one batch.
					writing = writes(WRITES_PER_WRITER, 5);
					const deleted = await within(
						collecting,
						"finish collection after the writer commits",
						OVERLAP_TIMEOUT_MS,
					);
					await writing;
					assert.deepEqual(new Set(deleted), new Set(orphans.map((blob) => blob.hash)));
					assert.deepEqual(await store.listBlobHashes(), [retained.hash]);
					assert.deepEqual(await store.getBlob(retained.hash), retained.data);
					const batches = await control.all<{ blobs: number; bytes: number }>(
						"SELECT blobs, bytes FROM collected_test_batches",
					);
					assert.equal(deleteTimes.length, batches.length);
					assert.ok(
						batches.length > 1 && batches.every(({ blobs, bytes }) => blobs <= 8 && bytes <= 16 * MIB),
						`unbounded delete batch: ${JSON.stringify(batches)}`,
					);
					const p99 = deleteTimes.sort((a, b) => a - b)[Math.ceil(0.99 * deleteTimes.length) - 1]!;
					assert.ok(p99 < DELETE_P99_BUDGET_MS, `${route}: delete batch transaction p99: ${p99}ms`);
					console.info(
						`${route}: ${deleteTimes.length} completed delete batches; transaction p99 ${p99.toFixed(1)}ms`,
					);
				} finally {
					abort.abort();
					release.resolve();
					await Promise.allSettled([holding, writing, collecting, sampled]);
				}
			});
		});
	});
}
