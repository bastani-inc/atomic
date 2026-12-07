import assert from "node:assert/strict";
import { appendFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import type { LegacySqlSweepResult } from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup.js";
import { JsonlSessionStore } from "../../packages/coding-agent/src/core/storage/session/jsonl-session-store.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Opened {
	readonly manager: SessionManager;
	readonly store: JsonlSessionStore;
	readonly legacyId: string;
	readonly sweeps: string[];
}

/**
 * A JSONL session whose file holds a 0.10.31 worktree snapshot entry between two messages, opened again, with a store
 * whose sweep of that session reports `result`.
 */
async function openWithLegacyEntry(
	result: LegacySqlSweepResult,
	options: { readonly withoutLegacyEntry?: boolean; readonly thenMessageWithItsId?: boolean } = {},
): Promise<Opened> {
	const root = makeTempDirectory("atomic-legacy-sweep-session-");
	cleanups.push(() => removeTempDirectory(root));
	const store = await JsonlSessionStore.open(join(root, "sessions"), { exactDirectory: true });
	cleanups.push(() => store.close());
	const created = await SessionManager.create(store, root);
	const first = await created.appendMessage({ role: "user", content: "before", timestamp: 1 });
	const file = created.getSessionFile();
	assert.ok(file, "the session has a file");
	const legacyId = "legacy-1";
	if (!options.withoutLegacyEntry)
		appendFileSync(
			file,
			`${JSON.stringify({
				type: "worktree_snapshot",
				id: legacyId,
				parentId: first,
				timestamp: new Date(2).toISOString(),
				root: "/repo",
				snapshotId: "snap-legacy-1",
			})}\n`,
		);
	if (options.thenMessageWithItsId)
		appendFileSync(
			file,
			`${JSON.stringify({
				type: "message",
				id: legacyId,
				parentId: first,
				timestamp: new Date(2).toISOString(),
				message: { role: "user", content: "again", timestamp: 2 },
			})}\n`,
		);
	const sessionId = created.getSessionId();
	// Opened whole, so the session holds both lines with that id.
	const manager = await SessionManager.open(
		store,
		sessionId,
		undefined,
		options.thenMessageWithItsId ? { history: "full" } : undefined,
	);
	await manager.appendMessage({ role: "user", content: "after", timestamp: 3 });
	const sweeps: string[] = [];
	store.sweepLegacySession = async (swept: string): Promise<LegacySqlSweepResult> => {
		sweeps.push(swept);
		return result;
	};
	return { manager, store, legacyId, sweeps };
}

/** The count built-in extensions read to tell that the session's tree changed. */
function changeVersion(manager: SessionManager): number {
	const key = Symbol.for("@bastani/atomic/session-manager/change-version@1");
	return (manager as unknown as Record<symbol, () => number>)[key]!();
}

function entryTypes(manager: SessionManager): string[] {
	return manager.getEntries().map((entry) => (entry.type === "custom" ? `custom:${entry.customType}` : entry.type));
}

describe("sweeping a session's snapshot entries from 0.10.31", () => {
	test("puts a tombstone in the session's own view, in its entries and its branch, where the store swept one", async () => {
		const { manager, legacyId, sweeps } = await openWithLegacyEntry({
			tombstonedEntries: 1,
			sessionsTouched: 1,
			deletedBlobs: 0,
			epoch: "after-the-sweep",
		});
		assert.deepEqual(entryTypes(manager), ["message", "worktree_snapshot", "message"]);
		assert.deepEqual(
			manager.getBranch().map((entry) => entry.type),
			["message", "worktree_snapshot", "message"],
		);
		const versionBefore = changeVersion(manager);

		const result = await manager.sweepLegacySnapshots();

		assert.deepEqual(sweeps, [manager.getSessionId()]);
		assert.equal(result?.tombstonedEntries, 1);
		assert.deepEqual(entryTypes(manager), ["message", "custom:atomic.snapshot.removed", "message"]);
		const swept = manager.getEntry(legacyId);
		assert.equal(swept?.type, "custom");
		assert.equal(swept?.type === "custom" ? swept.customType : undefined, "atomic.snapshot.removed");
		assert.deepEqual(
			manager.getBranch().map((entry) => entry.type),
			["message", "custom", "message"],
			"the branch the session reads holds the tombstone too",
		);
		assert.equal(manager.getHistoryEpoch(), "after-the-sweep");
		assert.ok(changeVersion(manager) > versionBefore, "what read the tree before sees that it changed");
	});

	test("leaves the session's view as it is when the store swept nothing", async () => {
		const { manager, legacyId } = await openWithLegacyEntry({
			tombstonedEntries: 0,
			sessionsTouched: 0,
			deletedBlobs: 0,
		});
		const epochBefore = manager.getHistoryEpoch();
		const versionBefore = changeVersion(manager);

		await manager.sweepLegacySnapshots();

		assert.deepEqual(entryTypes(manager), ["message", "worktree_snapshot", "message"]);
		assert.equal(manager.getEntry(legacyId)?.type, "worktree_snapshot");
		assert.equal(manager.getHistoryEpoch(), epochBefore);
		assert.equal(changeVersion(manager), versionBefore);
	});

	test("does not sweep a session that was deleted from its store", async () => {
		const { manager, sweeps } = await openWithLegacyEntry({
			tombstonedEntries: 1,
			sessionsTouched: 1,
			deletedBlobs: 0,
		});
		const file = manager.getSessionFile();
		assert.ok(file);
		rmSync(file);
		await assert.rejects(manager.appendMessage({ role: "user", content: "gone", timestamp: 4 }));

		assert.equal(await manager.sweepLegacySnapshots(), undefined);
		assert.deepEqual(sweeps, []);
	});

	test("a sweep queued behind a move to a store that has no sweep does nothing", async () => {
		const { manager, sweeps } = await openWithLegacyEntry({
			tombstonedEntries: 1,
			sessionsTouched: 1,
			deletedBlobs: 0,
		});
		const root = makeTempDirectory("atomic-legacy-sweep-plain-store-");
		cleanups.push(() => removeTempDirectory(root));
		const plain = await JsonlSessionStore.open(join(root, "sessions"), { exactDirectory: true });
		cleanups.push(() => plain.close());
		// A store of the person's own, which keeps no 0.10.31 snapshot entries, has no sweep.
		Object.defineProperty(plain, "sweepLegacySession", { value: undefined });

		const moved = manager.rebindStore(plain, false);
		const swept = manager.sweepLegacySnapshots();
		await moved;

		assert.equal(await swept, undefined);
		assert.deepEqual(sweeps, []);
	});

	test("a sweep asked of a store that has no sweep does nothing, also while the session moves to one that has", async () => {
		const { manager, store } = await openWithLegacyEntry({
			tombstonedEntries: 1,
			sessionsTouched: 1,
			deletedBlobs: 0,
		});
		Object.defineProperty(store, "sweepLegacySession", { value: undefined });
		const root = makeTempDirectory("atomic-legacy-sweep-sweeping-store-");
		cleanups.push(() => removeTempDirectory(root));
		const sweeping = await JsonlSessionStore.open(join(root, "sessions"), { exactDirectory: true });
		cleanups.push(() => sweeping.close());
		const sweptThere: string[] = [];
		sweeping.sweepLegacySession = async (swept: string): Promise<LegacySqlSweepResult> => {
			sweptThere.push(swept);
			return { tombstonedEntries: 1, sessionsTouched: 1, deletedBlobs: 0 };
		};

		const moved = manager.rebindStore(sweeping, false);
		const swept = manager.sweepLegacySnapshots();
		await moved;

		assert.equal(await swept, undefined);
		assert.deepEqual(sweptThere, [], "the sweep was asked of the store the session had then");
	});

	test("leaves the session's view as it is when the store swept entries the view doesn't hold", async () => {
		const { manager } = await openWithLegacyEntry(
			{ tombstonedEntries: 2, sessionsTouched: 1, deletedBlobs: 0, epoch: "after-the-sweep" },
			{ withoutLegacyEntry: true },
		);
		const versionBefore = changeVersion(manager);

		await manager.sweepLegacySnapshots();

		assert.deepEqual(entryTypes(manager), ["message", "message"]);
		assert.equal(changeVersion(manager), versionBefore);
		assert.equal(manager.getHistoryEpoch(), "after-the-sweep");
	});

	test("in a session whose file gives a later entry the snapshot entry's id, the id still names the later entry", async () => {
		const { manager, legacyId } = await openWithLegacyEntry(
			{ tombstonedEntries: 1, sessionsTouched: 1, deletedBlobs: 0 },
			{ thenMessageWithItsId: true },
		);
		assert.deepEqual(entryTypes(manager), ["message", "worktree_snapshot", "message", "message"]);
		assert.equal(manager.getEntry(legacyId)?.type, "message");

		await manager.sweepLegacySnapshots();

		assert.deepEqual(entryTypes(manager), ["message", "custom:atomic.snapshot.removed", "message", "message"]);
		assert.equal(manager.getEntry(legacyId)?.type, "message", "the tombstone replaces only the snapshot entry");
	});
});
