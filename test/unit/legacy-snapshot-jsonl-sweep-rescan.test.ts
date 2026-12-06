import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import { JsonlSessionStore } from "../../packages/coding-agent/src/core/storage/session/jsonl-session-store.js";
import { sleep } from "../helpers/runtime.js";

/** Runs after each read of a whole file through `node:fs/promises`, so a test can change the file right after. */
const io = vi.hoisted(() => ({
	afterReadFile: undefined as ((path: string) => void) | undefined,
	waitAfterRead: undefined as (() => Promise<void> | undefined) | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		readFile: (async (path: string, options?: object) => {
			const content = await fs.readFile(path, options);
			io.afterReadFile?.(String(path));
			await io.waitAfterRead?.();
			return content;
		}) as typeof fs.readFile,
	};
});

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Longer than the two seconds a file system that keeps coarse times needs, so a file just written can be recorded. */
const COARSE_TIMESTAMP_MS = 2_100;
const at = "2026-11-01T00:00:00.000Z";
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	io.afterReadFile = undefined;
	io.waitAfterRead = undefined;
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

/** Sets this machine's clock `offsetMs` ahead until the test ends. */
function clockAhead(offsetMs: number): void {
	const wall = Date.now.bind(Date);
	vi.spyOn(Date, "now").mockImplementation(() => wall() + offsetMs);
}

describe("the background clearing of a JSONL store reads again every file changed since it was found clean", () => {
	test("an old snapshot entry a 0.10.31 client appends after a clean pass is cleared, even after the clock was set back", async () => {
		const { directory, store } = await openStore();
		await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, [message("hello")]);
		await sleep(COARSE_TIMESTAMP_MS);

		// The passes that find the folder clean run while this machine's clock is an hour ahead.
		clockAhead(HOUR_MS);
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

	test("a file written just now isn't recorded as clean, even with this machine's clock an hour ahead", async () => {
		const { store } = await openStore();
		await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, [message("hello")]);
		clockAhead(HOUR_MS);
		assert.equal((await store.sweepLegacyBackground({ lookIntervalMs: 0 })).scannedRows, 1);
		assert.equal(
			(await store.sweepLegacyBackground({ lookIntervalMs: 0 })).scannedRows,
			1,
			"the file is read again, as a later write in the same tick of a coarse clock could keep its stamp",
		);
	});

	test("a file that changes while it is read isn't recorded as clean, and the pass isn't done", async () => {
		const { directory, store } = await openStore();
		await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, [message("hello")]);
		await sleep(COARSE_TIMESTAMP_MS);
		const file = sessionFile(directory);
		io.afterReadFile = (path) => {
			if (path !== file) return;
			io.afterReadFile = undefined;
			appendFileSync(file, oldSnapshotLine);
		};
		assert.equal((await store.sweepLegacyBackground({ lookIntervalMs: 0 })).done, false);
		const next = await store.sweepLegacyBackground({ lookIntervalMs: 0 });
		assert.deepEqual([next.scannedRows, next.done], [1, false], "the file is read again and its old entry found");
	});

	test("a file whose read stalls isn't recorded as clean when it was written just before the read", async () => {
		const { directory, store } = await openStore();
		await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, [message("hello")]);
		const file = sessionFile(directory);
		let stalled: Promise<void> | undefined;
		io.afterReadFile = (path) => {
			if (path !== file) return;
			io.afterReadFile = undefined;
			stalled = sleep(COARSE_TIMESTAMP_MS);
		};
		io.waitAfterRead = () => stalled;
		await store.sweepLegacyBackground({ lookIntervalMs: 0 });
		io.waitAfterRead = undefined;
		assert.equal(
			(await store.sweepLegacyBackground({ lookIntervalMs: 0 })).scannedRows,
			1,
			"the file is read again: it changed less than two seconds before it was read",
		);
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"a file that can't be read when its old entry is due to be cleared leaves the pass not done, and is cleared later",
		async () => {
			const { directory, store } = await openStore();
			await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, [message("hello")]);
			const file = sessionFile(directory);
			appendFileSync(file, oldSnapshotLine);
			const t0 = Date.now();
			await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });
			chmodSync(file, 0o000);
			try {
				const blocked = await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 });
				assert.deepEqual([blocked.tombstonedEntries, blocked.done], [0, false]);
			} finally {
				chmodSync(file, 0o600);
			}
			// The rewrite that failed gave up its first look, so it gets a new one, a day before it is cleared.
			await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 });
			assert.equal(
				(await store.sweepLegacyBackground({ nowMs: t0 + 2 * DAY_MS, lookIntervalMs: 0 })).tombstonedEntries,
				1,
			);
		},
	);

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"a file that can't be read isn't recorded as clean, and its old entry is cleared once it can be",
		async () => {
			const { directory, store } = await openStore();
			await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, [message("hello")]);
			const file = sessionFile(directory);
			appendFileSync(file, oldSnapshotLine);
			await sleep(COARSE_TIMESTAMP_MS);
			chmodSync(file, 0o000);
			try {
				assert.equal((await store.sweepLegacyBackground({ lookIntervalMs: 0 })).done, false);
				assert.equal(
					(await store.sweepLegacyBackground({ lookIntervalMs: 0 })).scannedRows,
					1,
					"it is tried again",
				);
			} finally {
				chmodSync(file, 0o600);
			}
			const t0 = Date.now();
			await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });
			assert.equal(
				(await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 })).tombstonedEntries,
				1,
			);
		},
	);

	test("a folder found clean is read no more until a file changes, and a file that only names the old type in its text is let go", async () => {
		const { store } = await openStore();
		await store.create({ id: "talk", version: 4, createdAt: at, cwd: "/repo" }, [message("worktree_snapshot")]);
		const t0 = Date.now();
		const first = await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });
		assert.deepEqual([first.scannedRows, first.done], [1, false]);
		// A day later its rewrite finds no old entry, so it is found clean.
		await sleep(COARSE_TIMESTAMP_MS);
		const later = await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 });
		assert.equal(later.tombstonedEntries, 0);
		const settled = await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 });
		assert.deepEqual([settled.scannedRows, settled.done], [0, true]);
	});
});
