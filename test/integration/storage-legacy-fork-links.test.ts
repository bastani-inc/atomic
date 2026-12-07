import assert from "node:assert/strict";
import { describe, test } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { completeSessionForkStream } from "../../packages/coding-agent/src/core/storage/session/branch-fork-source.js";
import { sessionLinkTables } from "../../packages/coding-agent/src/core/storage/session/entry-links.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import {
	type LinkRow,
	linksOf,
	messageEntry,
	openWorlds,
	randomEntries,
	randomForkKind,
	seeded,
	sessionHeader,
	storedSeqs,
	type Worlds,
} from "../helpers/lazy-fork-worlds.js";
import { seedLegacyBoth, seedLegacyForkBoth, seedLegacyHistory } from "../helpers/legacy-session-parent-fixture.js";
import { type StorageBackend, storageBackends } from "../helpers/storage-backends.js";

/**
 * An older writer stored a fork's rows itself only where they differ from its parent's, and named the rest in fork
 * segments. The rows it stores are inserted one by one, and the insert trigger looks a parent up among the fork's own
 * rows only, so a row whose parent is a shared row comes out broken. Writing the fork's segments checks its links from
 * the first row the segments cover and links again what differs (#6560): afterwards every row the fork stores is linked
 * as the same history stored row by row links it.
 */

const SEEDS = 12;

async function withScope(backend: StorageBackend, body: (database: SqliteDatabase, prefix: string) => Promise<void>) {
	const scope = await backend.openScope();
	try {
		await body(await scope.connect(), scope.prefix);
	} finally {
		await scope.close();
	}
}

/** Each link's count of children: the later links of the same session that name its entry as their parent. */
function childrenByRule(links: ReadonlyMap<number, LinkRow>): Map<number, number> {
	const rows = [...links.values()];
	return new Map(
		rows.map((row) => [row.seq, rows.filter((later) => later.seq > row.seq && later.parent === row.entry).length]),
	);
}

/** A legacy root with a chain of three legacy forks, each with entries appended, and the parents going on after. */
async function legacyHistory(worlds: Worlds, seed: number): Promise<string[]> {
	const random = seeded(seed);
	const append = (id: string, count: number) =>
		seedLegacyBoth(worlds, id, randomEntries(random, worlds.views.get(id) ?? [], count, id));
	const root = `root-${seed}`;
	await append(root, 10 + Math.floor(random() * 12));
	const ids = [root];
	let parent = root;
	for (let depth = 1; depth <= 3; depth++) {
		const id = `fork-${seed}-${depth}`;
		await seedLegacyForkBoth(worlds, parent, id, randomForkKind(random, worlds.views.get(parent)!));
		await append(id, 1 + Math.floor(random() * 5));
		await append(parent, Math.floor(random() * 3));
		ids.push(id);
		parent = id;
	}
	return ids;
}

async function assertLinkedAsCopied(worlds: Worlds, ids: readonly string[], label: string): Promise<number> {
	let compared = 0;
	for (const id of ids) {
		const copied = await linksOf(worlds.database, worlds.copyPrefix, id);
		const shared = await linksOf(worlds.database, worlds.sharedPrefix, id);
		const stored = await storedSeqs(worlds.database, worlds.sharedPrefix, id);
		assert.deepEqual(
			[...shared.keys()].sort((a, b) => a - b),
			[...stored].sort((a, b) => a - b),
			`${label} ${id}: one link per stored row`,
		);
		for (const seq of stored) {
			const { children: _shared, ...sharedLink } = shared.get(seq)!;
			const { children: _copied, ...copiedLink } = copied.get(seq)!;
			assert.deepEqual(sharedLink, copiedLink, `${label} ${id} seq ${seq}`);
			compared++;
		}
		for (const [name, links] of [
			["shared", shared],
			["copied", copied],
		] as const)
			assert.deepEqual(
				new Map([...links].map(([seq, link]) => [seq, link.children])),
				childrenByRule(links),
				`${label} ${id}: ${name} children`,
			);
	}
	return compared;
}

let plainSessions = 0;

/**
 * The links a save of `entries` row by row writes, as a plain session of its own holds them, against `id`'s links at
 * the seqs it stores, through `linkedThrough` when given (rows after it keep no link): entry, parent, anchor and break
 * equal, and each count of children follows the rule.
 */
async function assertLinkedAsSaved(
	database: SqliteDatabase,
	prefix: string,
	store: SqlSessionStore,
	id: string,
	linkedThrough = Number.POSITIVE_INFINITY,
): Promise<void> {
	const { entries } = await store.load(id);
	const plain = `plain-${id}-${++plainSessions}`;
	await store.create(sessionHeader(plain), entries);
	const expected = await linksOf(database, prefix, plain);
	const actual = await linksOf(database, prefix, id);
	const stored = [...(await storedSeqs(database, prefix, id))]
		.filter((seq) => seq <= linkedThrough)
		.sort((a, b) => a - b);
	assert.deepEqual(
		[...actual.keys()].sort((a, b) => a - b),
		stored,
		`${id}: one link per stored row${linkedThrough === Number.POSITIVE_INFINITY ? "" : ` through seq ${linkedThrough}`}`,
	);
	for (const seq of stored) {
		const { children: _actual, ...link } = actual.get(seq)!;
		const { children: _expected, ...saved } = expected.get(seq)!;
		assert.deepEqual(link, saved, `${id} seq ${seq}`);
	}
	assert.deepEqual(
		new Map([...actual].map(([seq, link]) => [seq, link.children])),
		childrenByRule(actual),
		`${id}: children`,
	);
}

function chain(tag: string, count: number, after: SessionEntry | null): SessionEntry[] {
	const entries: SessionEntry[] = [];
	for (let index = 0; index < count; index++) entries.push(messageEntry(tag, (entries.at(-1) ?? after)?.id ?? null));
	return entries;
}

/**
 * A session of six rows, whose rows an older build stored without links from `unlinkedFrom` through `unlinkedTo`; a
 * fork that reads its first five rows through a segment and stores a row under the first unlinked one; and an older
 * writer's fork that reads only its last row, storing two rows of its own around it that name neither. Another fork,
 * which an older writer leaves with segments for the first `legacyShares` rows and two rows it stores itself, is
 * written last: checking its links finds a stored row broken, links it again, and links the rows its segments read
 * first. Linking those rows links again each fork reading them, and only those.
 */
async function forksOfUnlinkedRows(
	database: SqliteDatabase,
	prefix: string,
	options: { unlinkedFrom: number; unlinkedTo: number; legacyShares: number; rootLinkedThrough?: number },
): Promise<void> {
	const { unlinkedFrom, unlinkedTo, legacyShares, rootLinkedThrough } = options;
	const store = await SqlSessionStore.open(database, { prefix });
	try {
		const rootEntries = chain("root", 6, null);
		const root = await store.create(sessionHeader("root"), rootEntries);
		const links = sessionLinkTables(prefix).sessionLinks;
		// As though those rows had never been linked: their links absent, and not counted as their parents' children.
		const before = await linksOf(database, prefix, "root");
		for (let seq = unlinkedFrom; seq <= unlinkedTo; seq++) {
			const { parent } = before.get(seq)!;
			const parentSeq = [...before.values()].find((link) => link.entry === parent)?.seq;
			if (parentSeq !== undefined && parentSeq < unlinkedFrom)
				await database.run(
					`UPDATE ${links} SET children = children - 1 WHERE session_id = ? AND seq = ?`,
					"root",
					parentSeq,
				);
		}
		await database.run(
			`DELETE FROM ${links} WHERE session_id = ? AND seq BETWEEN ? AND ?`,
			"root",
			unlinkedFrom,
			unlinkedTo,
		);
		// The rows after them, each the child of the one before, were linked with their parent missing: broken.
		await database.run(`UPDATE ${links} SET broken = 1 WHERE session_id = ? AND seq > ?`, "root", unlinkedTo);
		const source = { store, sessionId: "root", epoch: root.epoch, hashes: [], receipts: new Map() };
		const reader = await store.createFork(
			sessionHeader("reader"),
			completeSessionForkStream("root", root.epoch, 5),
			source,
		);
		assert.ok(reader);
		await store.append("reader", [messageEntry("reader", rootEntries[unlinkedFrom - 1]!.id)], {
			expectSeq: reader.lastSeq,
		});
		// A fork that reads every row and stores none: none of its links depend on them.
		assert.ok(
			await store.createFork(sessionHeader("whole"), completeSessionForkStream("root", root.epoch, 6), source),
		);
		const before6 = messageEntry("tail", null);
		await seedLegacyHistory(
			database,
			prefix,
			store,
			"tail",
			[before6, rootEntries[5]!, messageEntry("tail", before6.id)],
			{
				donor: "root",
			},
		);
		const shared = rootEntries.slice(0, legacyShares);
		const linked = messageEntry("legacy", rootEntries[1]!.id);
		const unlinked = messageEntry("legacy", shared.at(-1)!.id);
		await seedLegacyHistory(database, prefix, store, "legacy", [...shared, linked, unlinked], { donor: "root" });
		await assertLinkedAsSaved(database, prefix, store, "root", rootLinkedThrough);
		for (const id of ["reader", "tail", "legacy"]) await assertLinkedAsSaved(database, prefix, store, id);
	} finally {
		await store.close();
	}
}

for (const backend of storageBackends.filter((candidate) => ["SQLite file", "Postgres"].includes(candidate.name))) {
	const name = backend.skipReason === undefined ? backend.name : `${backend.name} (skipped: ${backend.skipReason})`;
	describe.skipIf(backend.skipReason !== undefined)(`links of legacy forks on ${name} (#6560)`, () => {
		test(
			"a legacy fork that shares part of its parent's rows links each row it stores as a copy of the same history does",
			() =>
				withScope(backend, async (database, prefix) => {
					let compared = 0;
					for (let seed = 1; seed <= SEEDS; seed++) {
						const worlds = await openWorlds(database, `${prefix}s${seed}`);
						try {
							const ids = await legacyHistory(worlds, seed);
							compared += await assertLinkedAsCopied(worlds, ids, `seed ${seed}`);
							// Moving every fork off the rows it reads copies them, and links the copies, into the fork.
							for (const id of ids) await worlds.shared.detachForks(id);
							compared += await assertLinkedAsCopied(worlds, ids, `seed ${seed} detached`);
						} finally {
							await worlds.copy.close();
							await worlds.shared.close();
						}
					}
					assert.ok(compared > 100, `compared ${compared} links`);
				}),
			240_000,
		);

		test("rows an older build left without links are linked before a fork reading them links its own rows, and each fork reading them is linked again (#6560)", () =>
			withScope(backend, (database, prefix) =>
				forksOfUnlinkedRows(database, prefix, { unlinkedFrom: 3, unlinkedTo: 6, legacyShares: 6 }),
			));

		test("rows left without links are linked only through the last row a fork reads, and each fork reading them is linked again (#6560)", () =>
			withScope(backend, (database, prefix) =>
				forksOfUnlinkedRows(database, prefix, {
					unlinkedFrom: 3,
					unlinkedTo: 6,
					legacyShares: 4,
					// The reader reads through seq 5; nothing reads seq 6, which keeps no link.
					rootLinkedThrough: 5,
				}),
			));

		test("a session's unlinked row with linked rows after it is linked again from that row, and so is each fork reading it (#6560)", () =>
			withScope(backend, (database, prefix) =>
				forksOfUnlinkedRows(database, prefix, { unlinkedFrom: 3, unlinkedTo: 3, legacyShares: 6 }),
			));

		test("a fork written while the entries index is still being filled in leaves its links to that fill (#6560)", () =>
			withScope(backend, async (database, prefix) => {
				const store = await SqlSessionStore.open(database, { prefix });
				try {
					const rootEntries = chain("root", 3, null);
					await store.create(sessionHeader("root"), rootEntries);
					// As an upgrade leaves the index until it has linked every row stored before it.
					const sources = sessionLinkTables(prefix).sources;
					await database.run(
						`UPDATE ${sources} SET watermark = watermark + 1000000 WHERE source = 'session-entries'`,
					);
					await seedLegacyHistory(
						database,
						prefix,
						store,
						"legacy",
						[...rootEntries, messageEntry("legacy", rootEntries[2]!.id)],
						{ donor: "root" },
					);
					assert.deepEqual([...(await linksOf(database, prefix, "legacy")).values()], []);
					assert.equal((await store.load("legacy")).entries.length, 4);
				} finally {
					await store.close();
				}
			}));

		test("a fork's unlinked rows are linked after the unlinked rows its own segments read (#6560)", () =>
			withScope(backend, async (database, prefix) => {
				const store = await SqlSessionStore.open(database, { prefix });
				try {
					const grandEntries = chain("grand", 4, null);
					const grand = await store.create(sessionHeader("grand"), grandEntries);
					const source = { store, sessionId: "grand", epoch: grand.epoch, hashes: [], receipts: new Map() };
					const root = await store.createFork(
						sessionHeader("root"),
						completeSessionForkStream("grand", grand.epoch, 4),
						source,
					);
					assert.ok(root);
					const own = chain("root", 2, grandEntries[3]!);
					await store.append("root", own, { expectSeq: root.lastSeq });
					// As though an older build had stored the grand session's last two rows, and the root's own rows, unlinked.
					const links = sessionLinkTables(prefix).sessionLinks;
					await database.run(
						`UPDATE ${links} SET children = children - 1 WHERE session_id = ? AND seq = 2`,
						"grand",
					);
					await database.run(`DELETE FROM ${links} WHERE session_id = ? AND seq >= 3`, "grand");
					await database.run(`DELETE FROM ${links} WHERE session_id = ?`, "root");
					// A fork reading the grand session's first row and the root's last row, under each of which it stores a row.
					await seedLegacyHistory(
						database,
						prefix,
						store,
						"legacy",
						[
							grandEntries[0]!,
							messageEntry("legacy", grandEntries[0]!.id),
							own[1]!,
							messageEntry("legacy", own[1]!.id),
						],
						{ donor: "root" },
					);
					await assertLinkedAsSaved(database, prefix, store, "grand");
					await assertLinkedAsSaved(database, prefix, store, "root");
				} finally {
					await store.close();
				}
			}));

		for (const ranges of [false, true])
			test(`a fork whose copied rows hold a child stored before its parent, or a row naming itself, counts only the children after each row, ${ranges ? "one segment naming the run" : "a segment per row"} (#6560)`, () =>
				withScope(backend, async (database, prefix) => {
					const store = await SqlSessionStore.open(database, { prefix });
					try {
						const root = messageEntry("root", null);
						const early = { ...messageEntry("root", null), id: "early", parentId: "late" } as SessionEntry;
						const late = { ...messageEntry("root", root.id), id: "late" } as SessionEntry;
						const itself = { ...messageEntry("root", null), id: "itself", parentId: "itself" } as SessionEntry;
						const after = messageEntry("root", late.id);
						const rows = [root, early, late, itself, after];
						await seedLegacyHistory(database, prefix, store, "root", rows);
						const own = messageEntry("fork", after.id);
						await seedLegacyHistory(database, prefix, store, "fork", [...rows, own], { donor: "root", ranges });
						// The root's rows, each stored and linked in seq order, are what the fork's copies must read.
						const saved = await linksOf(database, prefix, "root");
						assert.deepEqual(saved.get(2), {
							seq: 2,
							entry: "early",
							parent: "late",
							anchor: null,
							children: 0,
							broken: 1,
						});
						assert.deepEqual(saved.get(3), {
							seq: 3,
							entry: "late",
							parent: root.id,
							anchor: null,
							children: 1,
							broken: 0,
						});
						assert.deepEqual(saved.get(4), {
							seq: 4,
							entry: "itself",
							parent: "itself",
							anchor: null,
							children: 0,
							broken: 1,
						});
						const ownLink = { seq: 6, entry: own.id, parent: after.id, anchor: null, children: 0, broken: 0 };
						assert.deepEqual([...(await linksOf(database, prefix, "fork")).values()], [ownLink]);
						const report = await store.detachForks("root");
						assert.deepEqual([...report.detached, ...report.reparented], ["fork"]);
						const detached = await linksOf(database, prefix, "fork");
						const withoutChildren = (links: Iterable<LinkRow>) =>
							[...links].map(({ children: _children, ...link }) => link);
						assert.deepEqual(withoutChildren(detached.values()), withoutChildren([...saved.values(), ownLink]));
						// `late` counts the row after it that names it, never `early` before it; `itself` counts nothing.
						assert.equal(detached.get(3)?.children, 1);
						assert.equal(detached.get(4)?.children, 0);
						assert.deepEqual(
							new Map([...detached].map(([seq, link]) => [seq, link.children])),
							childrenByRule(detached),
						);
					} finally {
						await store.close();
					}
				}));
	});
}
