import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { postgresSkipReason, withPostgresDatabase } from "../helpers/postgres-database.js";
import { snapshotEntry, syntheticSnapshot, textBlob } from "../helpers/snapshot-reference-index.js";
import { within } from "./storage-conformance-matrix-fork-staging-helpers.js";

const poolerUrl = process.env.ATOMIC_TEST_PGBOUNCER_URL || undefined;
const overlapMs = 4_000;
const header = (id: string) => ({ id, cwd: "/repo", version: 4 as const, createdAt: "2026-01-01T00:00:00.000Z" });
const legacyKey = `hashtextextended(CASE WHEN current_schema() = 'public' THEN 'atomic' ELSE current_schema() || ':atomic' END, 0)`;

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
				assert.equal(await owner.snapshotBlobs.setRecordCoordination(true, "123.0.0"), true);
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
				try {
					await within(held.promise, "hold the old collector key", overlapMs);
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
					assert.deepEqual(
						await within(
							collector.snapshotBlobs.collectGarbage({ graceSeconds: 0 }),
							"collect despite the old key",
							overlapMs,
						),
						[orphan.hash],
					);
					assert.deepEqual(await collector.snapshotBlobs.getBlob(kept.hash), kept.data);
				} finally {
					release.resolve();
					await holding.catch(() => {});
				}
				await assert.rejects(holding, (error: Error) => {
					assert.match((error.cause as Error).message, /requires Atomic 123\.0\.0/);
					return true;
				});
			});
		});
	});
}
