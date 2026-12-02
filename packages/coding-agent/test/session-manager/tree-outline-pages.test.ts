import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import type { SessionEntry } from "../../src/core/session-manager-types.ts";
import { openNodeSqliteDatabase } from "../../src/core/storage/node-sqlite.ts";
import { SqlSessionStore } from "../../src/core/storage/session/sql-session-store.ts";
import type { SessionStore } from "../../src/core/storage/session/types.ts";

const stamp = "2026-12-02T00:00:00.000Z";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A session of `count` user messages, one after another; the ones in `large` carry more than a megabyte. */
async function longSession(count: number, large: ReadonlySet<number> = new Set()) {
	const dir = await mkdtemp(join(tmpdir(), "tree-outline-pages-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10 }));
	const db = await openNodeSqliteDatabase(join(dir, "s.sqlite"));
	cleanups.push(() => db.close());
	const store = await SqlSessionStore.open(db);
	cleanups.push(() => store.close());
	const entries: SessionEntry[] = [];
	for (let index = 0; index < count; index++) {
		const content = large.has(index + 1) ? "x".repeat(1_200_000) : `m${index}`;
		entries.push({
			type: "message",
			id: `m${index}`,
			parentId: index === 0 ? null : `m${index - 1}`,
			timestamp: stamp,
			message: { role: "user", content, timestamp: 1 },
		});
	}
	await store.create({ id: "session", version: 4, createdAt: stamp, cwd: dir }, entries);
	return store;
}

async function outlineOf(store: SessionStore): Promise<string[]> {
	const view = await SessionManager.open(store, "session", undefined, { history: "tail" });
	const ids: string[] = [];
	for await (const page of view.readTreeOutline()) for (const row of page) ids.push(`${row.id}<${row.parentId}`);
	return ids;
}

function chain(count: number): string[] {
	return Array.from({ length: count }, (_, index) => `m${index}<${index === 0 ? null : `m${index - 1}`}`);
}

test("the tree of a long session reads its outline 1,024 entries at a time (#5554)", async () => {
	const store = await longSession(2_100);
	const reads = vi.spyOn(store, "readTreeOutline");

	assert.deepEqual(await outlineOf(store), chain(2_100));
	assert.equal(reads.mock.calls.length, 3);
});

test("a store that returns fewer outline entries than asked for still gives the whole tree (#5554)", async () => {
	const store = await longSession(250);
	const read = store.readTreeOutline.bind(store);
	const reads = vi
		.spyOn(store, "readTreeOutline")
		.mockImplementation(async (id, from, to, epoch) => (await read(id, from, to, epoch)).slice(0, 100));

	assert.deepEqual(await outlineOf(store), chain(250));
	assert.equal(reads.mock.calls.length, 3);
});

test("entries too large to read whole are outlined where they stand in a long page (#5554)", async () => {
	const store = await longSession(1_000, new Set([10, 900]));

	assert.deepEqual(await outlineOf(store), chain(1_000));
});
