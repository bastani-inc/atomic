import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { type SessionEntry, SessionManager, type SessionTreeNode } from "../../src/core/session-manager.ts";
import { openNodeSqliteDatabase } from "../../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../../src/core/storage/session/sql-session-store.js";
import { importStorage } from "../../src/core/storage-transfer.ts";
import { StoredTreeView } from "../../src/modes/interactive/components/stored-tree-view.ts";
import { createHarness } from "../suite/harness.js";
import { userMsg } from "../utilities.js";

const timestamp = "2026-01-01T00:00:00.000Z";
type Link = readonly [id: string, parent: string | null];

function fixtureEntries(links: readonly Link[]): SessionEntry[] {
	return links.map(([id, parentId]) => ({
		type: "message",
		id,
		parentId,
		timestamp,
		message: { ...userMsg(id), timestamp: Date.parse(timestamp) },
	}));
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
		path: ["independent", "a"],
	},
	{
		name: "a forward link on a branch",
		links: [
			["other", null],
			["branch-root", null],
			["a", "later"],
			["later", "other"],
			["leaf", "a"],
		],
		path: ["branch-root", "a", "leaf"],
	},
	{
		name: "an unknown link",
		links: [
			["root", null],
			["middle", "missing"],
			["leaf", "middle"],
		],
		path: ["root", "middle", "leaf"],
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

it("normalizes SDK-supplied IDs and reports what was saved (#6868)", async () => {
	const manager = await SessionManager.inMemory(
		process.cwd(),
		undefined,
		fixtureEntries([
			["dup", null],
			["before", "dup"],
			["dup", "before"],
			["broken", "missing"],
			["after", "dup"],
		]),
	);
	try {
		const [rename, reattached, parent] = manager.getImportRepairs();
		assert.ok(rename?.kind === "entry_id" && rename.entryId === "dup" && rename.newEntryId !== "dup");
		assert.ok(
			reattached?.kind === "parent" &&
				reattached.entryId === "broken" &&
				reattached.newParentId === rename.newEntryId,
		);
		assert.ok(parent?.kind === "parent" && parent.entryId === "after" && parent.newParentId === rename.newEntryId);
		assert.deepEqual(
			manager.getBranch().map(({ id }) => id),
			["dup", "before", rename.newEntryId, "after"],
		);
	} finally {
		await manager.getSessionStore().close();
	}
});

it("import assigns unique IDs and preserves the recorded-order branch (#6868)", async () => {
	const directory = await mkdtemp(join(tmpdir(), "atomic-damaged-import-"));
	const sessions = join(directory, "sessions");
	const database = await openNodeSqliteDatabase(join(directory, "test.sqlite"));
	const store = await SqlSessionStore.open(database);
	try {
		const links: readonly Link[] = [
			["dup", null],
			// Siblings keep the active branch partial and put the later duplicate on another scan page.
			...Array.from({ length: 520 }, (_, index): Link => [`sibling-${index}`, "dup"]),
			["before", "dup"],
			["dup", "before"],
			["after", "dup"],
		];
		const source = await fixture(directory, links);
		for (const history of ["full", "tail"] as const) {
			const opened = await SessionManager.open(source.file, directory, undefined, { history });
			assert.equal(opened.getHistoryWarning()?.code, "damaged_parent_links");
			assert.deepEqual(
				opened.getBranch().map(({ id }) => id),
				["dup", "before", "dup", "after"],
			);
			await opened.getSessionStore().close();
		}
		const imported = await SessionManager.importFromJsonl(source.file, directory, store);
		const rename = imported.getImportRepairs()[0];
		assert.ok(rename?.kind === "entry_id" && rename.entryId === "dup");
		assert.deepEqual(
			imported.getBranch().map(({ id }) => id),
			["dup", "before", rename.newEntryId, "after"],
		);

		await mkdir(sessions);
		const batch = await fixture(sessions, links, directory);
		const result = await importStorage(directory, { sessions: store });
		assert.equal(result.sessions.repaired?.length, 2);
		assert.deepEqual((await importStorage(directory, { sessions: store })).sessions.unchanged, [batch.id]);
	} finally {
		await store.close();
		await database.close();
		await rm(directory, { recursive: true, force: true });
	}
});

it("reattaches only broken links and reports the old and new parents (#6868)", async () => {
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
			["self", "later"],
			["missing", "self"],
		];
		const report = [
			["first", "later", null],
			["self", "self", "later"],
			["missing", "elsewhere", "self"],
		];
		const single = await fixture(directory, links);
		const manager = await SessionManager.importFromJsonl(single.file, directory, store);
		assert.deepEqual(
			manager
				.getImportRepairs()
				.flatMap((repair) =>
					repair.kind === "parent" ? [[repair.entryId, repair.parentId, repair.newParentId]] : [],
				),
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
			result.sessions.repaired?.flatMap((repair) =>
				repair.kind === "parent" ? [[repair.entryId, repair.parentId, repair.newParentId]] : [],
			),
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

it("repairs a damaged matching destination and reports both copies (#6868)", async () => {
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
		const single = await SessionManager.importFromJsonl(file, directory, store);
		assert.equal(single.getImportRepairs().length, 2);
		assert.deepEqual(
			(await store.load(id)).entries,
			fixtureEntries([
				["a", null],
				["b", "a"],
			]),
		);
		await database.run(
			"UPDATE session_entries SET entry_json = ? WHERE session_id = ? AND seq = 1",
			JSON.stringify(legacy[0]),
			id,
		);
		const batch = await importStorage(directory, { sessions: store });
		assert.equal(batch.sessions.repaired?.length, 2);
		assert.deepEqual(
			(await store.load(id)).entries,
			fixtureEntries([
				["a", null],
				["b", "a"],
			]),
		);
	} finally {
		await store.close();
		await database.close();
		await rm(directory, { recursive: true, force: true });
	}
});

it("reattaches an older row with a missing parent and warns once (#6868)", async () => {
	const directory = await mkdtemp(join(tmpdir(), "atomic-detached-history-"));
	const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
	try {
		const { file } = await fixture(directory, [
			["root", null],
			["detached", "omitted"],
			["leaf", "detached"],
		]);
		const manager = await SessionManager.open(file, directory);
		assert.deepEqual(
			manager.getBranch().map(({ id }) => id),
			["root", "detached", "leaf"],
		);
		expect(warning).toHaveBeenCalledTimes(1);
	} finally {
		warning.mockRestore();
		await rm(directory, { recursive: true, force: true });
	}
});

it("keeps an intentionally detached receipt at the root of the stored tree (#6868)", async () => {
	const directory = await mkdtemp(join(tmpdir(), "atomic-detached-receipt-"));
	try {
		const file = join(directory, "receipt.jsonl");
		const header = { type: "session", version: 4, id: crypto.randomUUID(), cwd: directory, createdAt: timestamp };
		const [other, leaf] = fixtureEntries([
			["other", null],
			["leaf", "receipt"],
		]);
		const receipt = {
			type: "custom",
			customType: "atomic.tool-output",
			id: "receipt",
			parentId: "omitted",
			timestamp,
			data: { hash: "a".repeat(64) },
		};
		await writeFile(file, `${[header, other, receipt, leaf].map((row) => JSON.stringify(row)).join("\n")}\n`);
		const manager = await SessionManager.open(file, directory);
		try {
			assert.equal(manager.getHistoryWarning(), undefined);
			const { view, tree } = await StoredTreeView.open(manager);
			try {
				assert.deepEqual(treeShape(tree), [["other"], ["receipt", ["leaf"]]]);
			} finally {
				view.dispose();
			}
		} finally {
			await manager.getSessionStore().close();
		}
	} finally {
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
				for (const [i, id] of branch.entries()) {
					const seq = Number(id);
					const raw = links[seq]![1];
					const expected = raw === null ? null : Number(raw) < seq ? raw : seq > 0 ? String(seq - 1) : null;
					assert.equal(branch[i - 1] ?? null, expected);
				}
			}
			await manager.getSessionStore().close();
		}
	} finally {
		warning.mockRestore();
		await rm(directory, { recursive: true, force: true });
	}
});
