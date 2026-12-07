import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import {
	readChainMarker,
	type WorktreeChainMarker,
	worktreeStateDir,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";

/**
 * A marker is written to a temporary file, flushed, and only then renamed into place, so a marker that couldn't be
 * written completely is never read. Flushing to the disk fails here on demand, as on a disk that reports an I/O error.
 */

const flushFails = vi.hoisted(() => ({ on: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		open: (async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			if (!flushFails.on || !String(args[0]).includes(".atomic-marker-")) return handle;
			handle.sync = async () => {
				throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
			};
			return handle;
		}) as typeof actual.open,
	};
});

const roots: string[] = [];
afterEach(() => {
	flushFails.on = false;
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const WORKTREE_ID = "wt-0123456789abcdef01234567";

function marker(imageDir: string, chain: string): WorktreeChainMarker {
	return {
		version: 2,
		worktreeId: WORKTREE_ID,
		chain,
		generation: 0,
		snapshotId: "",
		manifestSha256: "",
		baseId: "base-0123456789abcdef0123456789abcdef",
		baseRawSha256: "a".repeat(64),
		imagePath: join(imageDir, WORKTREE_ID, "worktree.img"),
		mountPoint: join(imageDir, "mnt"),
		imageFormat: "xfs-raw",
		imageBytes: 32 * 1024 * 1024,
		updatedAt: "2026-12-05T12:00:00.000Z",
	};
}

test("a marker that couldn't be flushed to the disk isn't put in place, and its temporary file is removed", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-marker-flush-")));
	roots.push(root);
	const imageDir = join(root, "images");
	const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
	await writeChainMarker(stateDir, marker(imageDir, "before"));
	flushFails.on = true;
	await assert.rejects(writeChainMarker(stateDir, marker(imageDir, "after")), { code: "EIO" });
	flushFails.on = false;
	assert.equal((await readChainMarker(stateDir))?.chain, "before");
	assert.deepEqual(
		readdirSync(stateDir).filter((name) => name.startsWith(".atomic-marker-")),
		[],
	);
});
