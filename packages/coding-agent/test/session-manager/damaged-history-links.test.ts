import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { type SessionEntry, SessionManager, type SessionTreeNode } from "../../src/core/session-manager.ts";
import { openNodeSqliteDatabase } from "../../src/core/storage/node-sqlite.js";
import { MemorySessionStore } from "../../src/core/storage/session/memory-session-store.js";
import { SqlSessionStore } from "../../src/core/storage/session/sql-session-store.js";
import { importStorage } from "../../src/core/storage-transfer.ts";
import { StoredTreeView } from "../../src/modes/interactive/components/stored-tree-view.ts";
import { createHarness } from "../suite/harness.js";
import { userMsg } from "../utilities.js";

const timestamp = "2026-01-01T00:00:00.000Z";
type Link = readonly [id: string, parent: string | null];

function fixtureEntries(links: readonly Link[]): SessionEntry[] {
	return links.map(([id, parentId]) => ({ type: "message", id, parentId, timestamp, message: userMsg(id) }));
}

async function fixture(directory: string, links: readonly Link[], cwd = directory) {
	const id = crypto.randomUUID();
	const file = join(directory, `${id}.jsonl`);
	const header = { type: "session", version: 4, id, createdAt: timestamp, cwd };
	await writeFile(file, `${[header, ...fixtureEntries(links)].map((row) => JSON.stringify(row)).join("\n")}\n`);
	return { file, id };
}

type TreeShape = [string, ...TreeShape[]];
function treeShape(nodes: SessionTreeNode[]): TreeShape[] {
	return nodes.map(({ entry, children }) => [entry.id, ...treeShape(children)]);
}

it("opens a two-entry cycle as a rooted tree and warns once without altering recorded history", async () => {
	const directory = await mkdtemp(join(tmpdir(), "atomic-damaged-history-"));
	const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
	try {
		const { file } = await fixture(directory, [
			["a", "b"],
			["b", "a"],
		]);
		const manager = await SessionManager.open(file, directory, undefined, { history: "full" });
		assert.deepEqual(treeShape(manager.getTree()), [["a", ["b"]]]);
		assert.deepEqual(
			manager.getBranch().map(({ id }) => id),
			["a", "b"],
		);
		assert.deepEqual(
			manager.getBranch("a").map(({ id }) => id),
			["a"],
		);
		const history: Link[] = [];
		for await (const { items } of manager.readHistory())
			for (const item of items) if ("entry" in item) history.push([item.entry.id, item.entry.parentId]);
		assert.deepEqual(history, [
			["a", "b"],
			["b", "a"],
		]);
		expect(warning).toHaveBeenCalledTimes(1);
		expect(warning.mock.calls[0]?.[0]).toMatch(/damaged history links/i);
	} finally {
		warning.mockRestore();
		await rm(directory, { recursive: true, force: true });
	}
});

const shapes: readonly { name: string; links: readonly Link[]; path: readonly string[] }[] = [
	{
		name: "self-parent",
		links: [
			["independent", null],
			["a", "a"],
		],
		path: ["a"],
	},
	{
		name: "two-entry cycle",
		links: [
			["a", "b"],
			["b", "a"],
		],
		path: ["a", "b"],
	},
	{
		name: "longer cycle",
		links: [
			["a", "c"],
			["b", "a"],
			["c", "b"],
		],
		path: ["a", "b", "c"],
	},
	{
		name: "cycle below the leaf",
		links: [
			["a", "c"],
			["b", "a"],
			["c", "b"],
			["leaf", "b"],
		],
		path: ["a", "b", "leaf"],
	},
];

it.each(shapes)("resumes and forks the same branch past a $name", async ({ links, path }) => {
	const directory = await mkdtemp(join(tmpdir(), "atomic-damaged-history-"));
	const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
	try {
		const { file } = await fixture(directory, links);
		const manager = await SessionManager.open(file, directory);
		assert.deepEqual(
			manager.getBranch().map(({ id }) => id),
			path,
		);
		assert.deepEqual(
			manager.buildSessionContext().messages.map((message) => message.content),
			path,
		);
		const leaf = manager.getLeafId()!;
		const walked: string[] = [];
		for await (const { items } of manager.readHistory({ branchLeafSeq: manager.getEntrySeq(leaf)! }))
			for (const item of items) if ("entry" in item) walked.push(item.entry.id);
		assert.deepEqual(walked, path);
		const { view, tree } = await StoredTreeView.open(manager);
		const allEntries: string[] = [];
		const stack = [...tree];
		while (stack.length) {
			const node = stack.pop()!;
			allEntries.push(node.entry.id);
			assert.ok(allEntries.length <= links.length);
			stack.push(...node.children);
		}
		assert.deepEqual(allEntries.sort(), links.map(([id]) => id).sort());
		view.dispose();
		await manager.createBranchedSession(leaf);
		assert.deepEqual(
			manager.getBranch().map(({ id }) => id),
			path,
		);
		assert.equal(manager.getBranch()[0]?.parentId, null);
		expect(warning).toHaveBeenCalledTimes(1);
	} finally {
		warning.mockRestore();
		await rm(directory, { recursive: true, force: true });
	}
});

it("restores the first message to the editor without navigating to its damaged parent", async () => {
	const directory = await mkdtemp(join(tmpdir(), "atomic-damaged-tree-"));
	const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
	try {
		const { file } = await fixture(directory, [
			["a", "b"],
			["b", "a"],
		]);
		const manager = await SessionManager.open(file, directory);
		const harness = await createHarness({ sessionManager: manager });
		try {
			const events: string[] = [];
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "session_history_warning") events.push(event.code);
			});
			assert.deepEqual(events, ["damaged_parent_links"]);
			unsubscribe();
			const result = await harness.session.navigateTree("a", { summarize: false });
			assert.equal(result.editorText, "a");
			assert.equal(manager.getLeafId(), null);
			expect(warning).toHaveBeenCalledTimes(1);
		} finally {
			await harness.cleanup();
		}
	} finally {
		warning.mockRestore();
		await rm(directory, { recursive: true, force: true });
	}
});

it("rejects damaged or duplicate appends without publishing any of the batch (#6868)", async () => {
	const store = new MemorySessionStore();
	try {
		const header = { version: 4 as const, id: "session", cwd: process.cwd(), createdAt: timestamp };
		await store.create(header, fixtureEntries([["root", null]]));
		await store.create({ ...header, id: "other" }, fixtureEntries([["foreign", null]]));
		const invalid: readonly (readonly [readonly Link[], RegExp])[] = [
			[[["bad", "bad"]], /entry "bad".*own parent/],
			[
				[
					["bad", "after"],
					["after", null],
				],
				/entry "bad".*recorded later/,
			],
			[[["bad", "absent"]], /entry "bad".*no entry/],
			[[["bad", "foreign"]], /entry "bad".*no entry/],
			[[["root", null]], /duplicate.*"root"/i],
			[
				[
					["repeat", null],
					["repeat", null],
				],
				/duplicate.*"repeat"/i,
			],
		];
		for (const [links, error] of invalid) {
			await assert.rejects(
				store.append(header.id, fixtureEntries([["prefix", "root"], ...links]), { expectSeq: 1 }),
				error,
			);
			assert.deepEqual(
				(await store.load(header.id)).entries.map(({ id }) => id),
				["root"],
			);
		}
		await store.append(
			header.id,
			fixtureEntries([
				["ok", "root"],
				["last", "ok"],
			]),
			{ expectSeq: 1 },
		);
		assert.deepEqual(
			(await store.load(header.id)).entries.map(({ id }) => id),
			["root", "ok", "last"],
		);
	} finally {
		await store.close();
	}
});

it("refuses repeated entry IDs before saving any part of an import (#6868)", async () => {
	const directory = await mkdtemp(join(tmpdir(), "atomic-damaged-import-"));
	const sessions = join(directory, "sessions");
	const database = await openNodeSqliteDatabase(join(directory, "test.sqlite"));
	const store = await SqlSessionStore.open(database);
	try {
		const links = [
			["root", null],
			["repeated", "root"],
			["repeated", "root"],
		] as const;
		const single = await fixture(directory, links);
		await assert.rejects(SessionManager.importFromJsonl(single.file, directory, store), /duplicate.*"repeated"/i);
		assert.equal(await store.readHeader(single.id), undefined);

		await mkdir(sessions);
		const good = await fixture(sessions, [["good", null]], directory);
		const bad = await fixture(sessions, links, directory);
		await assert.rejects(importStorage(directory, { sessions: store }), /duplicate.*"repeated"/i);
		assert.equal(await store.readHeader(good.id), undefined);
		assert.equal(await store.readHeader(bad.id), undefined);
	} finally {
		await store.close();
		await database.close();
		await rm(directory, { recursive: true, force: true });
	}
});

it("automatically drops only bad links and reports what changed (#6868)", async () => {
	const directory = await mkdtemp(join(tmpdir(), "atomic-repair-history-"));
	const database = await openNodeSqliteDatabase(join(directory, "test.sqlite"));
	const store = await SqlSessionStore.open(database);
	try {
		const links = [
			["first", "later"],
			["later", "first"],
			["self", "self"],
			["missing", "elsewhere"],
		] as const;
		const expected = [
			["first", null],
			["later", "first"],
			["self", null],
			["missing", null],
		];
		const report = [
			["first", "later"],
			["self", "self"],
			["missing", "elsewhere"],
		];
		const single = await fixture(directory, links);
		const manager = await SessionManager.importFromJsonl(single.file, directory, store);
		assert.deepEqual(
			manager.getImportRepairs().map(({ entryId, parentId }) => [entryId, parentId]),
			report,
		);
		assert.deepEqual(
			(await store.load(single.id)).entries.map(({ id, parentId }) => [id, parentId]),
			expected,
		);

		const sessions = join(directory, "sessions");
		await mkdir(sessions);
		const batch = await fixture(sessions, links, directory);
		const result = await importStorage(directory, { sessions: store });
		assert.deepEqual(
			result.sessions.repaired?.map(({ entryId, parentId }) => [entryId, parentId]),
			report,
		);
		assert.deepEqual(
			(await store.load(batch.id)).entries.map(({ id, parentId }) => [id, parentId]),
			expected,
		);
	} finally {
		await store.close();
		await database.close();
		await rm(directory, { recursive: true, force: true });
	}
});

it("does not silently replace a damaged copy already held by the destination (#6868)", async () => {
	const directory = await mkdtemp(join(tmpdir(), "atomic-held-damaged-import-"));
	const sessions = join(directory, "sessions");
	const database = await openNodeSqliteDatabase(join(directory, "test.sqlite"));
	const store = await SqlSessionStore.open(database);
	try {
		await mkdir(sessions);
		const links = [
			["a", "b"],
			["b", "a"],
		] as const;
		const { id, file } = await fixture(sessions, links, directory);
		const existing = fixtureEntries([["a", null]]);
		await store.create({ version: 4, id, cwd: directory, createdAt: timestamp }, existing);
		const legacy = fixtureEntries([links[0]]);
		await database.run(
			"UPDATE session_entries SET entry_json = ? WHERE session_id = ? AND seq = 1",
			JSON.stringify(legacy[0]),
			id,
		);
		await assert.rejects(SessionManager.importFromJsonl(file, directory, store), /already has the damaged link/);
		await assert.rejects(importStorage(directory, { sessions: store }), /already has the damaged link/);
		assert.deepEqual((await store.load(id)).entries, legacy);
	} finally {
		await store.close();
		await database.close();
		await rm(directory, { recursive: true, force: true });
	}
});

it("opens a detached row without a warning when its parent is not in the saved copy", async () => {
	const directory = await mkdtemp(join(tmpdir(), "atomic-detached-history-"));
	const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
	try {
		const { file } = await fixture(directory, [
			["detached", "omitted"],
			["leaf", "detached"],
		]);
		const manager = await SessionManager.open(file, directory);
		assert.deepEqual(
			manager.getBranch().map(({ id }) => id),
			["detached", "leaf"],
		);
		expect(warning).not.toHaveBeenCalled();
	} finally {
		warning.mockRestore();
		await rm(directory, { recursive: true, force: true });
	}
});

it("warns when a parent is recorded much later, even off the active branch", async () => {
	const directory = await mkdtemp(join(tmpdir(), "atomic-late-parent-"));
	const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
	try {
		const fillers = Array.from({ length: 900 }, (_, i) => [`filler-${i}`, null] as const);
		const { file } = await fixture(directory, [["early", "late"], ...fillers, ["late", "early"], ["leaf", null]]);
		const manager = await SessionManager.open(file, directory);
		assert.deepEqual(
			manager.getBranch().map(({ id }) => id),
			["leaf"],
		);
		expect(warning).toHaveBeenCalledTimes(1);
	} finally {
		warning.mockRestore();
		await rm(directory, { recursive: true, force: true });
	}
});

it("visits each entry at most once in randomly generated parent graphs", async () => {
	const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
	const directory = await mkdtemp(join(tmpdir(), "atomic-random-history-"));
	let seed = 0x248a05e4;
	const random = (n: number) => {
		seed ^= seed << 13;
		seed ^= seed >>> 17;
		seed ^= seed << 5;
		return (seed >>> 0) % n;
	};
	try {
		for (let trial = 0; trial < 64; trial++) {
			const size = 4 + random(24);
			const links: Link[] = Array.from({ length: size }, (_, i) => {
				const parent = random(size + 2);
				return [String(i), parent === size ? null : String(parent)];
			});
			const { file } = await fixture(directory, links);
			const manager = await SessionManager.open(file, directory, undefined, { history: "full" });
			for (const [leaf] of links) {
				const branch = manager.getBranch(leaf).map(({ id }) => id);
				assert.equal(branch.at(-1), leaf);
				assert.equal(new Set(branch).size, branch.length);
				assert.ok(branch.length <= size);
				for (let i = 1; i < branch.length; i++) {
					assert.ok(Number(branch[i - 1]) < Number(branch[i]));
					assert.equal(links[Number(branch[i])]![1], branch[i - 1]);
				}
				const firstParent = links[Number(branch[0])]![1];
				assert.ok(firstParent === null || Number(firstParent) >= Number(branch[0]));
			}
			await manager.getSessionStore().close();
		}
	} finally {
		warning.mockRestore();
		await rm(directory, { recursive: true, force: true });
	}
});
