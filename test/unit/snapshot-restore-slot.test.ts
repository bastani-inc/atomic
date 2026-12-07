import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import type { BackingFileStatStamp } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	lockRestoreSlot,
	lockWorktree,
	moveNoReplace,
	restoreSlotLockPath,
	sameFileContentStamp,
} from "../../packages/coding-agent/src/core/snapshots/restore-slot.js";
import { isSnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

const scratch: string[] = [];

afterEach(() => {
	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function folder(): string {
	const directory = mkdtempSync(join(tmpdir(), "atomic-restore-slot-"));
	scratch.push(directory);
	return directory;
}

// Called without a caller's force option, as here, the move offers only the fix that needs none.
const MOVE_FIX = "Keep snapshots.imageDir on a local file system (ext4, XFS, APFS or NTFS).";

describe("the restore slot", () => {
	test("a move that the file system can't make without replacing is refused as an I/O error that names both paths and the fix", async () => {
		const root = folder();
		const from = join(root, "missing.img");
		const to = join(root, "target.img");
		await assert.rejects(moveNoReplace(from, to), (error: unknown) => {
			assert.ok(isSnapshotError(error));
			assert.equal(error.code, "io");
			assert.equal(error.retryable, false);
			assert.ok(
				error.message.startsWith(`Can't move "${from}" to "${to}" without risking replacing a file there: `),
				error.message,
			);
			assert.ok(error.message.endsWith(`. ${MOVE_FIX}`), error.message);
			return true;
		});
	});

	test("a restore whose image lock can't be taken is refused as an I/O error naming the lock, and leaves the worktree free", async () => {
		const root = folder();
		const mountPoint = join(root, "worktree");
		const stateDir = join(root, "images", "state");
		const target = join(root, "images", "worktree.img");
		mkdirSync(mountPoint, { recursive: true });
		// A folder where the lock file belongs: the lock can't be opened.
		mkdirSync(restoreSlotLockPath(target), { recursive: true });

		await assert.rejects(lockRestoreSlot(mountPoint, stateDir, target), (error: unknown) => {
			assert.ok(isSnapshotError(error));
			assert.equal(error.code, "io");
			assert.equal(error.retryable, false);
			assert.ok(
				error.message.startsWith(`Can't lock "${restoreSlotLockPath(target)}" to change "${target}": `),
				error.message,
			);
			return true;
		});
		const worktree = await lockWorktree(mountPoint, stateDir, "save");
		await worktree.release();
	});

	test("a native module without a file lock or a no-replace rename refuses restores and says to reinstall", async () => {
		const natives = createRequire(import.meta.url)("@bastani/atomic-natives") as Record<string, unknown>;
		const rename = Object.getOwnPropertyDescriptor(natives, "renameNoReplaceAsync");
		assert.ok(rename);
		delete natives.renameNoReplaceAsync;
		vi.resetModules();
		try {
			const fresh = await import("../../packages/coding-agent/src/core/snapshots/restore-slot.js");
			const freshTypes = await import("../../packages/coding-agent/src/core/snapshots/types.js");
			const root = folder();
			await assert.rejects(fresh.moveNoReplace(join(root, "a"), join(root, "b")), (error: unknown) => {
				assert.ok(freshTypes.isSnapshotError(error));
				assert.equal(error.code, "io");
				assert.ok(
					error.message.includes(
						"Atomic's native module has no file lock or no-replace rename, which restore needs. Rebuild or reinstall Atomic.",
					),
					error.message,
				);
				return true;
			});
		} finally {
			Object.defineProperty(natives, "renameNoReplaceAsync", rename);
			vi.resetModules();
		}
	});
});

describe("whether two stamps name the same unwritten file", () => {
	const stamp: BackingFileStatStamp = {
		dev: "2049",
		ino: "131",
		size: "1048576",
		mtimeNs: "1765000000000000000",
		ctimeNs: "1765000000000000000",
		mode: 0o100600,
	};

	test("they do when device, inode, size, mode and modification time all match, whatever the change time", () => {
		assert.equal(sameFileContentStamp(stamp, { ...stamp }), true);
		assert.equal(sameFileContentStamp(stamp, { ...stamp, ctimeNs: "1765000000999999999" }), true);
	});

	test("they don't when any one of those differs", () => {
		for (const changed of [
			{ dev: "2050" },
			{ ino: "132" },
			{ size: "1048577" },
			{ mtimeNs: "1765000000000000001" },
			{ mode: 0o100644 },
		]) {
			assert.equal(sameFileContentStamp(stamp, { ...stamp, ...changed }), false, JSON.stringify(changed));
		}
	});
});
