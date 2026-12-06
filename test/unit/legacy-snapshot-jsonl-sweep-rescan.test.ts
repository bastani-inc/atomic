import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import { JsonlSessionStore } from "../../packages/coding-agent/src/core/storage/session/jsonl-session-store.js";
import { sleep } from "../helpers/runtime.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const COARSE_TIMESTAMP_MS = 2_100;
const at = "2026-11-01T00:00:00.000Z";
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openStore(): Promise<{ readonly directory: string; readonly store: JsonlSessionStore }> {
	const directory = mkdtempSync(join(tmpdir(), "atomic-legacy-jsonl-rescan-"));
	const store = await JsonlSessionStore.open(directory, { exactDirectory: true });
	cleanups.push(async () => {
		await store.close().catch(() => {});
		rmSync(directory, { recursive: true, force: true });
	});
	return { directory, store };
}

function sessionFile(directory: string): string {
	const name = readdirSync(directory).find((entry) => entry.endsWith(".jsonl"));
	assert.ok(name);
	return join(directory, name);
}

const message = (text: string) =>
	({
		type: "message",
		id: "m1",
		parentId: null,
		timestamp: at,
		message: { role: "user", content: text, timestamp: 1 },
	}) as unknown as SessionEntry;

/** The line a 0.10.31 client appends when it records a worktree snapshot. */
const oldSnapshotLine = `${JSON.stringify({ type: "worktree_snapshot", id: "w1", parentId: "m1", timestamp: at, root: "/repo", snapshotId: "s" })}\n`;

describe("the background clearing of a JSONL store reads again every file changed since it was found clean", () => {
	test("an old snapshot entry a 0.10.31 client appends after a clean pass is cleared, even after the clock was set back", async () => {
		const { directory, store } = await openStore();
		await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, [message("hello")]);

		// The passes that find the folder clean run while this machine's clock is an hour ahead.
		const wall = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => wall() + HOUR_MS);
		await store.sweepLegacyBackground({ lookIntervalMs: 0 });
		assert.equal((await store.sweepLegacyBackground({ lookIntervalMs: 0 })).done, true);
		vi.restoreAllMocks();

		// The clock is set right again, and a 0.10.31 client still running records a snapshot in the session.
		appendFileSync(sessionFile(directory), oldSnapshotLine);
		const t0 = Date.now();
		const look = await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });
		assert.equal(look.scannedRows, 1, "the changed file is read again");
		assert.equal(look.done, false);
		const cleared = await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 });
		assert.equal(cleared.tombstonedEntries, 1);
		assert.doesNotMatch(readFileSync(sessionFile(directory), "utf8"), /"worktree_snapshot"/u);
	});

	test("a folder found clean is read no more until a file changes, and a file that only names the old type in its text is let go", async () => {
		const { store } = await openStore();
		await store.create({ id: "talk", version: 4, createdAt: at, cwd: "/repo" }, [message("worktree_snapshot")]);
		const t0 = Date.now();
		const first = await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });
		assert.deepEqual([first.scannedRows, first.done], [1, false]);
		// A day later its rewrite finds no old entry, so it is found clean; a file changed in the last two seconds is read
		// again by the next pass instead, as a file system that keeps coarse times may not show a later change.
		await sleep(COARSE_TIMESTAMP_MS);
		const later = await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 });
		assert.equal(later.tombstonedEntries, 0);
		const settled = await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 });
		assert.deepEqual([settled.scannedRows, settled.done], [0, true]);
	});
});
