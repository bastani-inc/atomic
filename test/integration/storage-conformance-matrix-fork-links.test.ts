import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { buildSessionTree } from "../../packages/coding-agent/src/core/session-manager-history.ts";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { completeSessionForkStream } from "../../packages/coding-agent/src/core/storage/session/branch-fork-source.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { messageEntry, segmentCount, sessionHeader } from "../helpers/lazy-fork-worlds.js";
import { seedLegacyHistory } from "../helpers/legacy-session-parent-fixture.js";
import { type StorageBackend, storageBackends } from "../helpers/storage-backends.js";

const SEEDS: Record<string, number> = { "SQLite file": 1, Postgres: 1 };

async function withScope(backend: StorageBackend, body: (database: SqliteDatabase, prefix: string) => Promise<void>) {
	const scope = await backend.openScope();
	try {
		await body(await scope.connect(), scope.prefix);
	} finally {
		await scope.close();
	}
}

for (const backend of storageBackends.filter((backend) => backend.name in SEEDS)) {
	const name = backend.skipReason === undefined ? backend.name : `${backend.name} (skipped: ${backend.skipReason})`;
	describe.skipIf(backend.skipReason !== undefined)(`entry links and fork parent repair on ${name} (#6560)`, () => {
		test("keeps legacy rows with no parent field as independent roots (#6868)", () =>
			withScope(backend, async (database, prefix) => {
				const store = await SqlSessionStore.open(database, { prefix });
				try {
					const roots = Array.from({ length: 600 }, (_, index) => {
						const { parentId: _parent, ...record } = messageEntry(`root-${index}`, null);
						return { ...record, id: `root-${index}` } as SessionEntry;
					});
					await seedLegacyHistory(database, prefix, store, "unindexed", roots);
					const { entries } = await store.load("unindexed");
					const tree = buildSessionTree([...entries], new Map(), new Map());
					assert.equal(tree.length, 600);
					assert.deepEqual(
						tree.map(({ entry }) => entry.id),
						roots.map(({ id }) => id),
					);
				} finally {
					await store.close();
				}
			}));

		test("forks an unindexed historical branch through broken links (#6868)", () =>
			withScope(backend, async (database, prefix) => {
				const store = await SqlSessionStore.open(database, { prefix });
				try {
					const rows = [
						{ ...messageEntry("root", null), id: "root" },
						{ ...messageEntry("other", null), id: "other" },
						{ ...messageEntry("child", "missing"), id: "child" },
						{ ...messageEntry("leaf", "child"), id: "leaf" },
					];
					await seedLegacyHistory(database, prefix, store, "unindexed", rows);
					const window = await store.readForkWindow("unindexed", "leaf");
					assert.deepEqual(
						window?.entries.map(({ id }) => id),
						["other", "child", "leaf"],
					);
				} finally {
					await store.close();
				}
			}));

		test("an omitted tool-output parent stays detached after rebuilding the resume index (#6868)", () =>
			withScope(backend, async (database, prefix) => {
				const store = await SqlSessionStore.open(database, { prefix });
				try {
					const root = { ...messageEntry("root", null), id: "root" };
					const receipt: SessionEntry = {
						type: "custom",
						customType: "atomic.tool-output",
						id: "receipt",
						parentId: "omitted",
						timestamp: root.timestamp,
						data: { hash: "a".repeat(64) },
					};
					const leaf = { ...messageEntry("leaf", "receipt"), id: "leaf" };
					await seedLegacyHistory(database, prefix, store, "unindexed", [root, receipt, leaf]);
					const resumed = await store.readResume("unindexed");
					assert.notEqual(resumed.damagedHistoryLinks, true);
					assert.deepEqual(
						resumed.branch.map(({ entry }) => entry.id),
						["receipt", "leaf"],
					);
				} finally {
					await store.close();
				}
			}));

		test("a complete fork reattaches a receipt whose parent actually occurs later (#6868)", () =>
			withScope(backend, async (database, prefix) => {
				const store = await SqlSessionStore.open(database, { prefix });
				try {
					const root = { ...messageEntry("root", null), id: "root" };
					const receipt: SessionEntry = {
						type: "custom",
						customType: "atomic.tool-output",
						id: "receipt",
						parentId: "later",
						timestamp: root.timestamp,
						data: { hash: "a".repeat(64) },
					};
					const later = { ...messageEntry("later", "receipt"), id: "later" };
					await seedLegacyHistory(database, prefix, store, "donor", [root, receipt, later]);
					const { epoch } = await store.readEntrySizes("donor", 1, 0);
					const source = { store, sessionId: "donor", epoch, hashes: [], receipts: new Map() };
					const fork = await store.createFork(
						sessionHeader("child"),
						completeSessionForkStream("donor", epoch, 3),
						source,
					);
					assert.deepEqual(fork?.repaired, [
						{ kind: "parent", sessionId: "child", entryId: "receipt", parentId: "later", newParentId: "root" },
					]);
					assert.deepEqual((await store.load("child")).entries, [root, { ...receipt, parentId: "root" }, later]);
				} finally {
					await store.close();
				}
			}));

		test("repairs forks against their logical rows, not other sessions' rows (#6868)", () =>
			withScope(backend, async (database, prefix) => {
				const store = await SqlSessionStore.open(database, { prefix });
				try {
					const root = { ...messageEntry("root", null), id: "root" };
					const created = await store.create(sessionHeader("donor"), [root]);
					const source = { store, sessionId: "donor", epoch: created.epoch, hashes: [], receipts: new Map() };
					for (const [index, parentId] of ["bad", "later", "absent", "root"].entries()) {
						const entries = [
							{ ...root, id: "bad", parentId },
							{ ...root, id: "later" },
						];
						const id = `repaired-${index}`;
						const fork = await store.createFork(sessionHeader(id), entries, source);
						assert.equal(fork?.repaired?.[0]?.kind, "parent");
						assert.equal((await store.load(id)).entries[0]?.parentId, null);
					}
					const duplicate = await store.createFork(sessionHeader("duplicate"), [root, root], source);
					assert.equal(duplicate?.repaired?.[0]?.kind, "entry_id");
					await store.createFork(
						sessionHeader("child"),
						completeSessionForkStream("donor", created.epoch, 1),
						source,
					);
					assert.ok(await segmentCount(database, prefix, "child"));
					const child = { ...messageEntry("child", "root"), id: "child" };
					await store.append("child", [child], { expectSeq: 1 });
					const rename = (await store.append("child", [root], { expectSeq: 2 })).repaired?.[0];
					assert.ok(rename?.kind === "entry_id");
					assert.deepEqual((await store.load("child")).entries, [root, child, { ...root, id: rename.newEntryId }]);
				} finally {
					await store.close();
				}
			}));
	});
}
