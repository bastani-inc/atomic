import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import type { AgentSessionInternalSurface } from "../../packages/coding-agent/src/core/agent-session-methods.js";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import {
	runLegacySweepAfterFirstPrompt,
	setLegacyBackgroundSweepTimingForTesting,
} from "../../packages/coding-agent/src/core/snapshots/legacy-sweep-scheduler.js";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { JsonlSessionStore } from "../../packages/coding-agent/src/core/storage/session/jsonl-session-store.js";
import { LegacySessionStore } from "../../packages/coding-agent/src/core/storage/session/legacy-session-store.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import type { BuiltInSessionStore, SessionStore } from "../../packages/coding-agent/src/core/storage/session/types.js";
import { sleep } from "../helpers/runtime.js";

const at = "2026-11-01T00:00:00.000Z";
const DAY_MS = 24 * 60 * 60 * 1000;
const zero = { tombstonedEntries: 0, sessionsTouched: 0, deletedBlobs: 0 };
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	setLegacyBackgroundSweepTimingForTesting({});
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function folder(): string {
	const directory = mkdtempSync(join(tmpdir(), "atomic-legacy-sweep-surfaces-"));
	cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

const withOldEntry = [
	{ type: "message", id: "m1", parentId: null, timestamp: at, message: { role: "user", content: "hi", timestamp: 1 } },
	{ type: "worktree_snapshot", id: "w1", parentId: "m1", timestamp: at, root: "/repo", snapshotId: "s" },
] as unknown as SessionEntry[];

const next = {
	type: "message",
	id: "m2",
	parentId: "w1",
	timestamp: at,
	message: { role: "user", content: "after the clearing", timestamp: 2 },
} as unknown as SessionEntry;

const kinds = (entries: readonly SessionEntry[]) =>
	entries.map((entry) => (entry.type === "custom" ? entry.customType : entry.type));

interface OpenedSql {
	readonly path: string;
	readonly db: SqliteDatabase;
	readonly store: SqlSessionStore;
}

async function sqlStore(options: { readonly prefix?: string } = {}): Promise<OpenedSql> {
	const path = join(folder(), "sessions.sqlite");
	const db = await openNodeSqliteDatabase(path);
	const store = await SqlSessionStore.open(db, options);
	let closed = false;
	cleanups.push(async () => {
		if (!closed) await store.close().catch(() => {});
		closed = true;
		await db.close().catch(() => {});
	});
	return { path, db, store };
}

/** The default store over `inner`: the database's sessions plus a folder of JSONL sessions from before it. */
function defaultStore(inner: SessionStore, root: string): LegacySessionStore {
	const legacyDirectory = join(root, "sessions");
	mkdirSync(legacyDirectory, { recursive: true });
	return new LegacySessionStore(inner, { legacyDirectory, databasePath: join(root, "sessions.sqlite") });
}

describe("clearing a session's old snapshot entries in a SQL store", () => {
	test("the same store reads the tombstones and appends after them at once", async () => {
		const { store } = await sqlStore();
		const created = await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, withOldEntry);
		assert.deepEqual(kinds((await store.load("s")).entries), ["message", "worktree_snapshot"]);

		assert.equal((await store.sweepLegacySession("s")).tombstonedEntries, 1);
		const loaded = await store.load("s");
		await store.append("s", [next], { epoch: loaded.epoch, expectSeq: created.lastSeq });
		assert.deepEqual(kinds((await store.load("s")).entries), ["message", "atomic.snapshot.removed", "message"]);
	});

	test("a background pass in the same store leaves it reading and appending the cleared session", async () => {
		const { store } = await sqlStore();
		const created = await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, withOldEntry);
		await store.load("s");
		const t0 = Date.now();
		let cleared = 0;
		for (const nowMs of [t0, t0 + 2 * DAY_MS, t0 + 4 * DAY_MS]) {
			cleared += (await store.sweepLegacyBackground({ nowMs, lookIntervalMs: 0 })).tombstonedEntries;
		}
		assert.equal(cleared, 1);
		const loaded = await store.load("s");
		await store.append("s", [next], { epoch: loaded.epoch, expectSeq: created.lastSeq });
		assert.deepEqual(kinds((await store.load("s")).entries), ["message", "atomic.snapshot.removed", "message"]);
	});

	test("a store with a table prefix clears its own tables, for one session and in background passes", async () => {
		const { store } = await sqlStore({ prefix: "team_" });
		await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, withOldEntry);
		await store.create({ id: "t", version: 4, createdAt: at, cwd: "/repo" }, withOldEntry);
		assert.equal((await store.sweepLegacySession("s")).tombstonedEntries, 1);
		assert.deepEqual(kinds((await store.load("s")).entries), ["message", "atomic.snapshot.removed"]);

		const t0 = Date.now();
		let cleared = 0;
		for (const nowMs of [t0, t0 + 2 * DAY_MS, t0 + 4 * DAY_MS]) {
			cleared += (await store.sweepLegacyBackground({ nowMs, lookIntervalMs: 0 })).tombstonedEntries;
		}
		assert.equal(cleared, 1);
		assert.deepEqual(kinds((await store.load("t")).entries), ["message", "atomic.snapshot.removed"]);
	});

	test("a closed store clears nothing", async () => {
		const { store } = await sqlStore();
		await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, withOldEntry);
		await store.close();
		assert.deepEqual(await store.sweepLegacySession("s"), zero);
		assert.deepEqual(await store.sweepLegacyBackground({ lookIntervalMs: 0 }), zero);
	});

	test("a store reading a database opened read-only clears nothing", async () => {
		const { path, store } = await sqlStore();
		await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, withOldEntry);
		const readOnly = await openNodeSqliteDatabase(path, { readOnly: true });
		cleanups.push(() => readOnly.close());
		const reader = (await SqlSessionStore.openTranscriptReader(
			readOnly as SqliteDatabase & { readonly readOnly: true },
		)) as BuiltInSessionStore;
		assert.deepEqual(await reader.sweepLegacySession!("s"), zero);
		assert.deepEqual(await reader.sweepLegacyBackground!({ lookIntervalMs: 0 }), zero);
		assert.deepEqual(kinds((await store.load("s")).entries), ["message", "worktree_snapshot"]);
	});
});

describe("clearing old snapshot entries through the default store, which also lists pre-SQLite JSONL sessions", () => {
	test("clears a session in the database and passes background passes on", async () => {
		const { store: inner } = await sqlStore();
		const store = defaultStore(inner, folder());
		await inner.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, withOldEntry);
		assert.equal((await store.sweepLegacySession!("s")).tombstonedEntries, 1);
		const pass = await store.sweepLegacyBackground!({ lookIntervalMs: 0 });
		assert.equal(typeof pass.done, "boolean");
	});

	test("never rewrites a JSONL session from before the database that wasn't opened yet", async () => {
		const { store: inner } = await sqlStore();
		const root = folder();
		const store = defaultStore(inner, root);
		const file = join(root, "sessions", "2025-01-01T00-00-00-000Z_old.jsonl");
		writeFileSync(
			file,
			`${[{ type: "session", version: 3, id: "old", timestamp: at, cwd: "/repo" }, ...withOldEntry]
				.map((line) => JSON.stringify(line))
				.join("\n")}\n`,
		);
		const before = readFileSync(file, "utf8");
		assert.deepEqual(await store.sweepLegacySession!("old"), zero);
		assert.equal(readFileSync(file, "utf8"), before);
	});

	test("offers no clearing over a store that has none", async () => {
		const inner = await JsonlSessionStore.open(folder(), { exactDirectory: true });
		cleanups.push(() => inner.close().catch(() => {}));
		const bare = new Proxy(inner, {
			get(target, property) {
				if (property === "sweepLegacySession" || property === "sweepLegacyBackground") return undefined;
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const store = defaultStore(bare, folder());
		assert.equal(store.sweepLegacySession, undefined);
		assert.equal(store.sweepLegacyBackground, undefined);
	});
});

describe("closing a store cancels its pending background clearing", () => {
	function shellOf(store: BuiltInSessionStore): AgentSessionInternalSurface {
		return {
			_disposed: false,
			sessionManager: {
				isPersisted: () => true,
				sweepLegacySnapshots: async () => undefined,
				getSessionId: () => "s",
				getSessionStore: () => store,
			},
		} as unknown as AgentSessionInternalSurface;
	}

	async function passesAfterClose(store: BuiltInSessionStore, close: () => Promise<void>): Promise<number> {
		let passes = 0;
		const sweep = store.sweepLegacyBackground!.bind(store);
		(store as { sweepLegacyBackground: BuiltInSessionStore["sweepLegacyBackground"] }).sweepLegacyBackground = async (
			options,
		) => {
			passes += 1;
			return sweep(options);
		};
		setLegacyBackgroundSweepTimingForTesting({ delayMs: 150, minIntervalMs: 0 });
		runLegacySweepAfterFirstPrompt(shellOf(store));
		await sleep(20);
		await close();
		await sleep(400);
		return passes;
	}

	test("for a JSONL store", async () => {
		const store = await JsonlSessionStore.open(folder(), { exactDirectory: true });
		assert.equal(await passesAfterClose(store, () => store.close()), 0);
	});

	test("for the default store", async () => {
		const { store: inner } = await sqlStore();
		const store = defaultStore(inner, folder());
		assert.equal(await passesAfterClose(store, () => store.close()), 0);
	});
});
