import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import { JsonlSessionStore } from "../../packages/coding-agent/src/core/storage/session/jsonl-session-store.js";

/** Calls made through `node:fs/promises` by the store and its cleanup, so a test can act at a chosen one. */
const io = vi.hoisted(() => ({
	beforeStat: undefined as ((path: string) => void) | undefined,
	afterStat: undefined as ((path: string) => Promise<void> | void) | undefined,
	afterReadFile: undefined as ((path: string) => Promise<void> | void) | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		stat: (async (path: string, options?: object) => {
			io.beforeStat?.(String(path));
			const stats = await fs.stat(path, options);
			await io.afterStat?.(String(path));
			return stats;
		}) as typeof fs.stat,
		readFile: (async (path: string, options?: object) => {
			const content = await fs.readFile(path, options);
			await io.afterReadFile?.(String(path));
			return content;
		}) as typeof fs.readFile,
	};
});

const DAY_MS = 24 * 60 * 60 * 1000;
const MARKER = ".legacy-snapshot-sweep.json";
const at = "2026-11-01T00:00:00.000Z";
const scratch: string[] = [];
const stores: JsonlSessionStore[] = [];

afterEach(async () => {
	io.beforeStat = undefined;
	io.afterStat = undefined;
	io.afterReadFile = undefined;
	for (const store of stores.splice(0)) await store.close().catch(() => {});
	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function open(directory: string): Promise<JsonlSessionStore> {
	const store = await JsonlSessionStore.open(directory, { exactDirectory: true });
	stores.push(store);
	return store;
}

function folder(): string {
	const directory = mkdtempSync(join(tmpdir(), "atomic-legacy-jsonl-concurrency-"));
	scratch.push(directory);
	return directory;
}

const withOldEntry = [
	{ type: "message", id: "m1", parentId: null, timestamp: at, message: { role: "user", content: "hi", timestamp: 1 } },
	{ type: "worktree_snapshot", id: "w1", parentId: "m1", timestamp: at, root: "/repo", snapshotId: "s" },
] as unknown as SessionEntry[];

const later = {
	type: "message",
	id: "m2",
	parentId: "w1",
	timestamp: at,
	message: { role: "user", content: "written by another process", timestamp: 2 },
} as unknown as SessionEntry;

function sessionFile(directory: string): string {
	const name = readdirSync(directory).find((entry) => entry.endsWith(".jsonl"));
	assert.ok(name);
	return join(directory, name);
}

describe("the background clearing of a JSONL store's old snapshot entries, against other work on the store", () => {
	test("a store closed during a pass reads no further file and records nothing", async () => {
		const directory = folder();
		const store = await open(directory);
		await store.create({ id: "a", version: 4, createdAt: at, cwd: "/repo" }, withOldEntry);
		await store.create({ id: "b", version: 4, createdAt: at, cwd: "/repo" }, withOldEntry);
		let closing: Promise<void> | undefined;
		io.beforeStat = (path) => {
			if (path.endsWith(".jsonl")) closing ??= store.close();
		};

		const result = await store.sweepLegacyBackground({ lookIntervalMs: 0 });
		await closing;

		assert.equal(result.scannedRows, 1);
		assert.equal(result.done, false);
		assert.equal(existsSync(join(directory, MARKER)), false);
	});

	test("an entry another process appends while a file is being rewritten is kept", async () => {
		const directory = folder();
		const store = await open(directory);
		const other = await open(directory);
		const created = await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, withOldEntry);
		const file = sessionFile(directory);
		const t0 = Date.now();
		await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });

		// The rewrite has read the file when the other process starts appending to it.
		let appending: Promise<unknown> | undefined;
		io.afterReadFile = async (path) => {
			if (path !== file || appending !== undefined) return;
			appending = other.append("s", [later], { expectSeq: created.lastSeq });
			await new Promise((resolve) => setTimeout(resolve, 200));
		};
		const pass = await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 });
		io.afterReadFile = undefined;
		await appending;

		assert.equal(pass.tombstonedEntries, 1);
		const loaded = await other.load("s");
		assert.deepEqual(
			loaded.entries.map((entry) => (entry.type === "custom" ? entry.customType : entry.id)),
			["m1", "atomic.snapshot.removed", "m2"],
		);
	});

	test("a file another process appends to just before its rewrite is left as it is and gets a new first look", async () => {
		const directory = folder();
		const store = await open(directory);
		const other = await open(directory);
		const created = await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, withOldEntry);
		const file = sessionFile(directory);
		const t0 = Date.now();
		await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });

		// The pass has found the file as it first looked at it when the other process appends to it.
		let stats = 0;
		io.afterStat = async (path) => {
			if (path === file && ++stats === 2) await other.append("s", [later], { expectSeq: created.lastSeq });
		};
		const pass = await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 });
		io.afterStat = undefined;

		assert.deepEqual([pass.tombstonedEntries, pass.done], [0, false]);
		assert.ok(readFileSync(file, "utf8").includes("worktree_snapshot"));
		assert.equal((await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 })).tombstonedEntries, 0);
		assert.equal(
			(await store.sweepLegacyBackground({ nowMs: t0 + 2 * DAY_MS, lookIntervalMs: 0 })).tombstonedEntries,
			1,
		);
	});
});
