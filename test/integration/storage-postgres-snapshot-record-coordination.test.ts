import assert from "node:assert/strict";
import { describe, test } from "vitest";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { completeSessionForkStream } from "../../packages/coding-agent/src/core/storage/session/branch-fork-source.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import {
	BackgroundCollectionPace,
	SNAPSHOT_BLOB_CHUNK_BYTES,
} from "../../packages/coding-agent/src/core/worktree-snapshot/blob-store.js";
import { LegacySnapshotRows } from "../helpers/legacy-snapshot-rows.js";
import { postgresSkipReason, withPostgresDatabase } from "../helpers/postgres-database.js";
import { sleep } from "../helpers/runtime.js";
import {
	checkpointEvent,
	messageEntry,
	snapshotEntry,
	syntheticSnapshot,
	textBlob,
} from "../helpers/snapshot-reference-index.js";
import { within } from "./storage-conformance-matrix-fork-staging-helpers.js";

const poolerUrl = process.env.ATOMIC_TEST_PGBOUNCER_URL || undefined;
const overlapMs = 4_000;
const header = (id: string) => ({ id, cwd: "/repo", version: 4 as const, createdAt: "2026-01-01T00:00:00.000Z" });
const legacyKey = `hashtextextended(CASE WHEN current_schema() = 'public' THEN 'atomic' ELSE current_schema() || ':atomic' END, 0)`;

async function waitOnGate(db: SqliteDatabase, gate: number): Promise<void> {
	const deadline = performance.now() + overlapMs;
	while (performance.now() < deadline) {
		if (
			await db.get(
				`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND classid = 0 AND objid = ?
			AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
				gate,
			)
		)
			return;
		await sleep(1);
	}
	throw new Error("the PostgreSQL transaction did not reach its test gate");
}

function refusedWith(reason: RegExp) {
	return (error: Error) => {
		for (let cause: unknown = error; cause instanceof Error; cause = cause.cause)
			if (reason.test(cause.message)) return true;
		throw error;
	};
}

for (const throughPooler of [false, true]) {
	const route = throughPooler ? "PgBouncer in transaction mode" : "direct PostgreSQL";
	describe.skipIf(postgresSkipReason !== undefined || (throughPooler && poolerUrl === undefined))(route, () => {
		test("an ordinary session writer and cleanup both commit while an old collector holds the legacy key (#6832)", async () => {
			await withPostgresDatabase(async (scope) => {
				const url = new URL(throughPooler ? poolerUrl! : scope.url);
				url.pathname = `/${scope.name}`;
				const open = () => scope.open({ url: url.href });
				const legacy = await open();
				const owner = await SqlSessionStore.open(await open());
				await owner.prepareAppendFunction();
				const writer = await SqlSessionStore.open(await open());
				const collector = await SqlSessionStore.open(await open());
				const orphan = textBlob("orphan before switch");
				await owner.snapshotBlobs.putBlobs([orphan]);
				await owner.snapshotBlobs.completeIndex();
				const held = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const holding = legacy.transaction(
					async (tx) => {
						await tx.get(`SELECT pg_advisory_xact_lock(${legacyKey})`);
						held.resolve();
						await release.promise;
						await tx.run(`DELETE FROM ${owner.snapshotBlobs.table} WHERE hash = ?`, orphan.hash);
					},
					{ readOnly: false },
				);
				void holding.catch(() => {});
				const abort = new AbortController();
				const pace = new BackgroundCollectionPace(abort.signal);
				pace.keepProcessAlive();
				let collecting: Promise<readonly string[]> | undefined;
				try {
					await within(held.promise, "hold the old collector key", overlapMs);
					assert.equal(await owner.snapshotBlobs.setRecordCoordination(true, "123.0.0"), true);
					const kept = textBlob("blob written without the legacy key");
					await within(
						(async () => {
							await writer.snapshotBlobs.putBlobs([kept]);
							await writer.create(header("active"), []);
							await writer.append(
								"active",
								[snapshotEntry("/repo", "keep", syntheticSnapshot("keep", [kept.hash]))],
								{ expectSeq: 0 },
							);
						})(),
						"publish a snapshot while the old key is held",
						overlapMs,
					);
					collecting = (async () => {
						const holder = "upgraded-collector";
						assert.equal(await collector.snapshotBlobs.claimCollection(3600, holder, pace), true);
						const deleted = await collector.snapshotBlobs.collectGarbage({
							graceSeconds: 0,
							holder,
							pace,
							signal: abort.signal,
						});
						await collector.snapshotBlobs.recordCollection(
							holder,
							{ deleted: deleted.length, errorCode: null },
							pace,
						);
						return deleted;
					})();
					assert.deepEqual(await within(collecting, "collect despite the old key", overlapMs), [orphan.hash]);
					assert.deepEqual(await collector.snapshotBlobs.getBlob(kept.hash), kept.data);
				} finally {
					abort.abort();
					release.resolve();
					await Promise.allSettled([holding, collecting]);
				}
				await assert.rejects(holding, refusedWith(/requires Atomic 123\.0\.0/));
				const lateEntry = messageEntry("an older process resumed after the switch");
				await assert.rejects(
					legacy.run(
						"INSERT INTO session_entries (session_id, seq, entry_id, entry_json, chunks) VALUES (?, ?, ?, ?, 0)",
						"active",
						2,
						lateEntry.id,
						JSON.stringify(lateEntry),
					),
					refusedWith(/requires Atomic 123\.0\.0/),
				);
				assert.equal((await writer.load("active")).entries.length, 1);
			});
		});

		test("putting back a chunked blob while cleanup deletes its old copy restores all its bytes (#6832)", async () => {
			await withPostgresDatabase(async (scope) => {
				const url = new URL(throughPooler ? poolerUrl! : scope.url);
				url.pathname = `/${scope.name}`;
				const open = () => scope.open({ url: url.href });
				const owner = await SqlSessionStore.open(await open());
				const writer = await SqlSessionStore.open(await open());
				const control = await scope.open();
				const blocker = await open();
				const blobs = owner.snapshotBlobs;
				const value = textBlob("a".repeat(SNAPSHOT_BLOB_CHUNK_BYTES + 1));
				await blobs.putBlobs([value]);
				await blobs.setRecordCoordination(true, "123.0.0");
				const gate = 683204;
				await control.exec(`CREATE FUNCTION pause_old_copy_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
					PERFORM pg_advisory_xact_lock(${gate}); RETURN OLD;
				END $$; CREATE TRIGGER pause_old_copy_delete BEFORE DELETE ON ${blobs.table}
				FOR EACH ROW EXECUTE FUNCTION pause_old_copy_delete()`);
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
				let collecting: Promise<readonly string[]> | undefined;
				let putting: Promise<void> | undefined;
				try {
					await within(held.promise, "hold the chunked delete gate", overlapMs);
					collecting = blobs.collectGarbage({ graceSeconds: 0 });
					void collecting.catch(() => {});
					await waitOnGate(control, gate);
					putting = writer.snapshotBlobs.putBlobs([value]);
					void putting.catch(() => {});
					const deadline = performance.now() + overlapMs;
					for (;;) {
						if (
							await control.get(
								`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
							AND wait_event_type = 'Lock' AND wait_event <> 'advisory' AND query LIKE ?`,
								`%${blobs.table}%`,
							)
						)
							break;
						assert.ok(performance.now() < deadline, "re-put never reached the existing blob's row lock");
						await sleep(1);
					}
					release.resolve();
					assert.deepEqual(await collecting, [value.hash]);
					await putting;
					const restored = await blobs.getBlob(value.hash);
					assert.ok(restored, "the replacement header must have every chunk");
					assert.deepEqual(restored, value.data);
				} finally {
					release.resolve();
					await Promise.allSettled([holding, collecting, putting]);
				}
			});
		});

		test("cleanup no longer makes concurrent session writers queue for the database key (#6832)", async () => {
			await withPostgresDatabase(async (scope) => {
				const url = new URL(throughPooler ? poolerUrl! : scope.url);
				url.pathname = `/${scope.name}`;
				const open = () => scope.open({ url: url.href });
				const owner = await SqlSessionStore.open(await open());
				await owner.prepareAppendFunction();
				const control = await scope.open();
				const blocker = await open();
				const gate = 683203;
				await control.exec(`CREATE FUNCTION pause_snapshot_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
					PERFORM pg_advisory_xact_lock(${gate}); RETURN OLD;
				END $$; CREATE TRIGGER pause_snapshot_delete BEFORE DELETE ON ${owner.snapshotBlobs.table}
				FOR EACH ROW EXECUTE FUNCTION pause_snapshot_delete()`);
				const writers = 4;
				const writesPerWriter = 16;
				const keyWaiters = async () =>
					Number(
						(
							await control.get<{ n: number }>(
								`WITH key AS (SELECT ${legacyKey} AS value)
					SELECT count(*) AS n FROM pg_locks CROSS JOIN key WHERE locktype = 'advisory' AND NOT granted
					AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
					AND classid::bigint = ((value >> 32) & 4294967295) AND objid::bigint = (value & 4294967295)`,
							)
						)?.n,
					);
				for (const enabled of [false, true]) {
					if (enabled) await owner.snapshotBlobs.setRecordCoordination(true, "123.0.0");
					const orphan = textBlob(`orphan during phase ${enabled}`);
					await owner.snapshotBlobs.putBlobs([orphan]);
					const stores = await Promise.all(
						Array.from({ length: writers }, async (_, index) => {
							const store = await SqlSessionStore.open(await open());
							const id = `${enabled}-${index}`;
							const blob = textBlob(`retained by writer ${id}`);
							await store.snapshotBlobs.putBlobs([blob]);
							const head = snapshotEntry("/repo", id, syntheticSnapshot(id, [blob.hash]));
							await store.create(header(id), [head]);
							return { store, id, head };
						}),
					);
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
					let collecting: Promise<readonly string[]> | undefined;
					let writing: Promise<unknown> | undefined;
					try {
						await within(held.promise, "set the delete gate", overlapMs);
						collecting = owner.snapshotBlobs.collectGarbage({ graceSeconds: 0 });
						void collecting.catch(() => {});
						await waitOnGate(control, gate);
						let completed = 0;
						writing = Promise.all(
							stores.map(async ({ store, id, head }) => {
								let parent = head.id;
								for (let seq = 1; seq <= writesPerWriter; seq++) {
									const entry = messageEntry(`message ${seq}`, parent);
									await store.append(id, [entry], { expectSeq: seq });
									parent = entry.id;
									completed++;
								}
							}),
						);
						void writing.catch(() => {});
						if (enabled) {
							await within(writing, "finish ordinary writes with cleanup still paused", overlapMs);
							assert.equal(completed, writers * writesPerWriter);
							assert.equal(await keyWaiters(), 0);
						} else {
							const until = performance.now() + overlapMs;
							let waiting = await keyWaiters();
							while (waiting < writers && performance.now() < until) {
								await sleep(1);
								waiting = await keyWaiters();
							}
							assert.equal(waiting, writers);
							assert.equal(completed, 0);
						}
						console.log(
							`${route}: ${enabled ? "faster" : "compatibility"} cleanup paused, ${completed} writes committed and ${await keyWaiters()} waiting on its database key`,
						);
						release.resolve();
						assert.deepEqual(await collecting, [orphan.hash]);
						await writing;
					} finally {
						release.resolve();
						await Promise.allSettled([holding, collecting, writing]);
					}
				}
			});
		});

		test.each([
			["fork", "cleanup"],
			["branch", "cleanup"],
			["fork", "writer"],
			["branch", "writer"],
		] as const)(
			"a competing %s and cleanup preserve a valid outcome when the %s wins (#6832)",
			async (kind, winner) => {
				await withPostgresDatabase(async (scope) => {
					const url = new URL(throughPooler ? poolerUrl! : scope.url);
					url.pathname = `/${scope.name}`;
					const open = () => scope.open({ url: url.href });
					const owner = await SqlSessionStore.open(await open());
					const control = await scope.open();
					const blocker = await open();
					const writer = await SqlSessionStore.open(await open());
					const superseded = textBlob("a past head whose branch is about to be opened");
					const recent = textBlob("the current head of the source session");
					await owner.snapshotBlobs.putBlobs([superseded, recent]);
					const first = snapshotEntry("/repo", "past", syntheticSnapshot("past", [superseded.hash]));
					const second = snapshotEntry("/repo", "current", syntheticSnapshot("current", [recent.hash]), first.id);
					const parent = await writer.create(header("parent"), [first, second]);
					await owner.snapshotBlobs.setRecordCoordination(true, "123.0.0");
					const gate = 683202;
					const publication = kind === "fork" ? "session_fork_segments" : "session_entries";
					// Pause either before the publisher runs its final reference lock, or afterwards at COMMIT.
					// Deferred trigger events on the same row fire in trigger-name order.
					await control.exec(`CREATE FUNCTION pause_snapshot_publication() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
					PERFORM pg_advisory_xact_lock(${gate}); RETURN NEW;
				END $$; CREATE ${winner === "writer" ? "CONSTRAINT " : ""}TRIGGER zz_pause_snapshot_publication AFTER INSERT ON ${publication}
				${winner === "writer" ? "DEFERRABLE INITIALLY DEFERRED" : ""} FOR EACH ROW EXECUTE FUNCTION pause_snapshot_publication()`);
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
					let writing: Promise<unknown> | undefined;
					try {
						await within(held.promise, "pause publication before commit", overlapMs);
						writing =
							kind === "fork"
								? writer.createFork(header("child"), completeSessionForkStream("parent", parent.epoch, 1), {
										store: writer,
										sessionId: "parent",
										epoch: parent.epoch,
										hashes: [],
										receipts: new Map(),
									})
								: writer.append("parent", [messageEntry("branch from the previous head", first.id)], {
										expectSeq: 2,
									});
						void writing.catch(() => {});
						await waitOnGate(control, gate);
						assert.deepEqual(
							await owner.snapshotBlobs.collectGarbage({ graceSeconds: 0 }),
							winner === "writer" ? [] : [superseded.hash],
						);
						release.resolve();
						if (winner === "cleanup") {
							await assert.rejects(writing, refusedWith(/collected while its reference was being recorded/));
							assert.deepEqual(
								(await writer.load("parent")).entries.map(({ id }) => id),
								[first.id, second.id],
							);
							if (kind === "fork") await assert.rejects(writer.load("child"), /not found/i);
						} else {
							await writing;
							const saved = await writer.load(kind === "fork" ? "child" : "parent");
							assert.equal(saved.entries.length, kind === "fork" ? 1 : 3);
							assert.deepEqual(await owner.snapshotBlobs.collectGarbage({ graceSeconds: 0 }), []);
							assert.deepEqual(await owner.snapshotBlobs.getBlob(superseded.hash), superseded.data);
						}
						assert.deepEqual(await owner.snapshotBlobs.getBlob(recent.hash), recent.data);
					} finally {
						release.resolve();
						await Promise.allSettled([holding, writing]);
					}
				});
			},
		);

		test("cleanup keeps the snapshot a re-pointed fork still needs and reclaims it after the fork is deleted (#6832)", async () => {
			await withPostgresDatabase(async (scope) => {
				const url = new URL(throughPooler ? poolerUrl! : scope.url);
				url.pathname = `/${scope.name}`;
				const sessions = await SqlSessionStore.open(await scope.open({ url: url.href }));
				const blobs = sessions.snapshotBlobs;
				await blobs.setRecordCoordination(true, "123.0.0");
				const first = textBlob("only the shorter fork still needs this former head");
				const latest = textBlob("the current head of the longer fork");
				await blobs.putBlobs([first, latest]);
				const early = snapshotEntry("/repo", "early", syntheticSnapshot("early", [first.hash]));
				const late = snapshotEntry("/repo", "late", syntheticSnapshot("late", [latest.hash]), early.id);
				const parent = await sessions.create(header("parent"), [early, late]);
				for (const [id, through] of [
					["long", 2],
					["short", 1],
				] as const) {
					assert.ok(
						await sessions.createFork(header(id), completeSessionForkStream("parent", parent.epoch, through), {
							store: sessions,
							sessionId: "parent",
							epoch: parent.epoch,
							hashes: [],
							receipts: new Map(),
						}),
					);
				}
				assert.deepEqual(await sessions.detachForks("parent", { pageRows: 1 }), {
					detached: ["long"],
					reparented: ["short"],
				});
				await sessions.delete("parent");
				assert.deepEqual(
					(await sessions.load("short")).entries.map(({ id }) => id),
					[early.id],
				);
				assert.deepEqual(await blobs.collectGarbage({ graceSeconds: 0 }), []);
				assert.deepEqual(await blobs.getBlob(first.hash), first.data);
				await sessions.delete("short");
				assert.deepEqual(await blobs.collectGarbage({ graceSeconds: 0 }), [first.hash]);
				assert.deepEqual(await blobs.getBlob(latest.hash), latest.data);
			});
		});

		test("the switch drains an active older writer and is reversible without losing old run references (#6832)", async () => {
			await withPostgresDatabase(async (scope) => {
				const url = new URL(throughPooler ? poolerUrl! : scope.url);
				url.pathname = `/${scope.name}`;
				const open = () => scope.open({ url: url.href });
				const owner = await SqlSessionStore.open(await open());
				const legacy = await LegacySnapshotRows.open(await open());
				const heldDb = await open();
				const run = await legacy.start("earlier-run");
				const retained = textBlob("checkpoint from an earlier Atomic release");
				const checkpoint = checkpointEvent([syntheticSnapshot("checkpoint", [retained.hash])]);
				await legacy.snapshotBlobs.putBlobs([retained]);
				await legacy.append(run, checkpoint);
				await owner.snapshotBlobs.completeIndex();
				const held = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const holding = heldDb.transaction(async (tx) => {
					await tx.run("UPDATE wf_runs SET status = status WHERE run_id = ?", run.runId);
					held.resolve();
					await release.promise;
				});
				try {
					await within(held.promise, "start an older writer", overlapMs);
					await assert.rejects(
						owner.snapshotBlobs.setRecordCoordination(true, "123.0.0"),
						refusedWith(/lock|in use/i),
					);
				} finally {
					release.resolve();
					await holding;
				}
				await legacy.append(run, checkpoint); // a failed switch leaves compatibility mode intact
				assert.equal(await owner.snapshotBlobs.setRecordCoordination(true, "123.0.0"), true);
				await assert.rejects(legacy.append(run, checkpoint), refusedWith(/requires Atomic 123\.0\.0/));
				// An older build could previously create this optional source and publish without a fence.
				const createOldSource = () =>
					legacy.database.exec(
						"CREATE TABLE wf_runs_work (id text PRIMARY KEY, descriptor text NOT NULL, row_order bigint GENERATED ALWAYS AS IDENTITY)",
					);
				await assert.rejects(createOldSource(), refusedWith(/already exists/));
				assert.deepEqual(await owner.snapshotBlobs.collectGarbage({ graceSeconds: 0 }), []);
				assert.deepEqual(await owner.snapshotBlobs.getBlob(retained.hash), retained.data);
				assert.equal(await owner.snapshotBlobs.setRecordCoordination(false, "123.0.0"), true);
				await createOldSource();
				await legacy.append(run, checkpoint);
				await legacy.deleteRun(run.runId);
				assert.deepEqual(await owner.snapshotBlobs.collectGarbage({ graceSeconds: 0 }), [retained.hash]);
			});
		});
	});
}
