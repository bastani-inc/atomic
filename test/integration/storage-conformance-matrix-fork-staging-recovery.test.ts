import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { renderStorageIdentifiers } from "../../packages/coding-agent/src/core/storage/prefix.js";
import { MemorySessionStore } from "../../packages/coding-agent/src/core/storage/session/memory-session-store.js";
import {
	SESSION_ENTRY_CHUNK_BYTES,
	SESSION_TABLES,
	SqlSessionStore,
} from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { storageBackends } from "../helpers/storage-backends.js";
import {
	header,
	mainClone,
	SERVER_TIMEOUT_MS,
	seedSource,
	stagedClone,
	stored,
	withBackendScope,
} from "./storage-conformance-matrix-fork-staging-helpers.js";

/**
 * Compatibility layouts, crash recovery, lease cleanup and failure fallbacks for staged full-session clones (#5594).
 * Runs on every backend of the storage matrix; a server backend runs when its URL is set (see
 * test/helpers/storage-backends.ts).
 */

for (const backend of storageBackends) {
	const name = backend.skipReason === undefined ? backend.name : `${backend.name} (skipped: ${backend.skipReason})`;
	describe.skipIf(backend.skipReason !== undefined)(`fork staging on ${name} (#5594)`, () => {
		const withScope = (body: Parameters<typeof withBackendScope>[1]) => withBackendScope(backend, body);

		test(
			"a clone from a store that only reads whole blobs, such as the memory store, also matches main",
			() =>
				withScope(async (scope) => {
					const source = new MemorySessionStore();
					const { missing } = await seedSource(source, "src", "memory");
					const mainDb = await scope.connect();
					const stagingDb = await scope.connect();
					const mainDest = await SqlSessionStore.open(mainDb, { prefix: `${scope.prefix}m_` });
					const stagingDest = await SqlSessionStore.open(stagingDb, { prefix: `${scope.prefix}t_` });
					const child = header("child", "src");
					await mainClone(source, "src", mainDest, child);
					const staged = await stagedClone(source, "src", stagingDest, child);
					assert.deepEqual(staged.created.remainingBlobs, [missing]);
					assert.deepEqual(
						await stored(stagingDb, `${scope.prefix}t_`, "child"),
						await stored(mainDb, `${scope.prefix}m_`, "child"),
					);
				}),
			SERVER_TIMEOUT_MS,
		);

		test(
			"an oversized legacy snapshot entry stored in chunks stays in chunks, and one stored whole is chunked cleanly on fork",
			() =>
				withScope(async (scope) => {
					const sourcePrefix = `${scope.prefix}s_`;
					const sourceDb = await scope.connect();
					const source = await SqlSessionStore.open(sourceDb, { prefix: sourcePrefix });
					await seedSource(source, "src", "older");
					await seedSource(source, "kept", "whole");
					// e11, the oversized legacy snapshot entry, in both layouts an older writer could leave:
					// `src` stored in chunks, and `kept` stored whole (`chunks = 0`).
					const t = renderStorageIdentifiers("sessions", SESSION_TABLES, sourcePrefix);
					const fullSrcJson = JSON.stringify((await source.load("src")).entries[10]);
					const bytes = Buffer.from(fullSrcJson, "utf8");
					const parts = Math.ceil(bytes.byteLength / SESSION_ENTRY_CHUNK_BYTES);
					const fullKeptJson = JSON.stringify((await source.load("kept")).entries[10]);
					const keptParts = Math.ceil(Buffer.byteLength(fullKeptJson, "utf8") / SESSION_ENTRY_CHUNK_BYTES);
					await sourceDb.transaction(async (tx) => {
						await tx.run(`DELETE FROM ${t.entryChunks} WHERE session_id = 'src' AND seq = 11`);
						await tx.run(
							`UPDATE ${t.entries} SET entry_json = ?, chunks = ? WHERE session_id = 'src' AND seq = 11`,
							JSON.stringify({ type: "worktree_snapshot", id: "e11", parentId: "e10" }),
							parts,
						);
						for (let idx = 0; idx < parts; idx++)
							await tx.run(
								`INSERT INTO ${t.entryChunks} (session_id, seq, idx, data) VALUES ('src', 11, ?, ?)`,
								idx,
								bytes.subarray(idx * SESSION_ENTRY_CHUNK_BYTES, (idx + 1) * SESSION_ENTRY_CHUNK_BYTES),
							);
						await tx.run(`DELETE FROM ${t.entryChunks} WHERE session_id = 'kept' AND seq = 11`);
						await tx.run(
							`UPDATE ${t.entries} SET entry_json = ?, chunks = 0 WHERE session_id = 'kept' AND seq = 11`,
							fullKeptJson,
						);
					});
					const destPrefix = `${scope.prefix}d_`;
					const destDb = await scope.connect();
					const dest = await SqlSessionStore.open(destDb, { prefix: destPrefix });
					await stagedClone(source, "src", dest, header("child", "src"));
					await stagedClone(source, "kept", dest, header("whole", "kept"));
					const [streamed, whole, original] = await Promise.all([
						stored(destDb, destPrefix, "child"),
						stored(destDb, destPrefix, "whole"),
						stored(sourceDb, sourcePrefix, "src"),
					]);
					assert.deepEqual(streamed.entries[10], original.entries[10], "the chunked snapshot keeps its stub row");
					assert.equal(streamed.entries[10]!.chunks, parts);
					assert.deepEqual(
						streamed.entryChunks.filter((row) => row.seq === 11),
						original.entryChunks.filter((row) => row.seq === 11),
					);
					assert.equal(
						whole.entries[10]!.chunks,
						keptParts,
						"oversized legacy snapshot entries chunk like other entries",
					);
					assert.deepEqual((await dest.load("child")).entries[10], (await source.load("src")).entries[10]);
					assert.deepEqual((await dest.load("whole")).entries[10], (await source.load("kept")).entries[10]);
				}),
			SERVER_TIMEOUT_MS,
		);
	});
}
