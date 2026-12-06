import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, openSync, readSync, rmSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	initSnapshotWorktree,
	PINNED_XFS_MKFS_ARGS,
	prepareSnapshotBase,
	restoreSnapshot,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	removeSnapshotSandboxes();
});

/** The smallest XFS file system recent xfsprogs makes is 300 MiB; a sparse file this size holds about 65 MiB. */
const XFS_IMAGE_BYTES = 320 * 1024 * 1024;

const hasMkfsXfs = process.platform === "linux" && spawnSync("mkfs.xfs", ["-V"], { stdio: "ignore" }).status === 0;

/** The XFS superblock's sector size (`sb_sectsize`, a big-endian 16-bit field at byte 102 of the first sector). */
function xfsSectorSize(imagePath: string): number {
	const fd = openSync(imagePath, "r");
	try {
		const superblock = Buffer.alloc(512);
		readSync(fd, superblock, 0, superblock.length, 0);
		assert.equal(superblock.toString("latin1", 0, 4), "XFSB", `${imagePath} has no XFS superblock`);
		return superblock.readUInt16BE(102);
	} finally {
		closeSync(fd);
	}
}

function mkfsXfs(imagePath: string, args: readonly string[]): void {
	rmSync(imagePath, { force: true });
	closeSync(openSync(imagePath, "w", 0o600));
	truncateSync(imagePath, XFS_IMAGE_BYTES);
	const result = spawnSync("mkfs.xfs", [...args, imagePath], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
}

function sameBytes(a: string, b: string): boolean {
	const chunk = 1024 * 1024;
	const fa = openSync(a, "r");
	const fb = openSync(b, "r");
	try {
		const ba = Buffer.alloc(chunk);
		const bb = Buffer.alloc(chunk);
		for (let offset = 0; offset < XFS_IMAGE_BYTES; offset += chunk) {
			const ra = readSync(fa, ba, 0, chunk, offset);
			const rb = readSync(fb, bb, 0, chunk, offset);
			if (ra !== rb || !ba.subarray(0, ra).equals(bb.subarray(0, rb))) return false;
		}
		return true;
	} finally {
		closeSync(fa);
		closeSync(fb);
	}
}

describe.skipIf(!hasMkfsXfs)("XFS sector size of worktree images", () => {
	test("a new image is formatted with 4 KiB sectors, so a mount helper's loop device can use direct I/O", () => {
		const sandbox = createSnapshotSandbox("atomic-xfs-sectors-");
		const imagePath = join(sandbox.root, "new.img");
		mkfsXfs(imagePath, PINNED_XFS_MKFS_ARGS);
		assert.equal(xfsSectorSize(imagePath), 4096);
	});

	test("a worktree on an image made with 512-byte sectors still saves and restores byte for byte", async () => {
		const sandbox = createSnapshotSandbox("atomic-xfs-sectors-");
		const mock = createMockMount();
		// Images made before 4 KiB sectors were formatted without -s, which gives a file 512-byte sectors.
		const formerArgs = PINNED_XFS_MKFS_ARGS.filter((_, i, all) => all[i] !== "-s" && all[i - 1] !== "-s");
		const controller = {
			...mock.controller,
			createImage: async ({ imagePath }: { readonly imagePath: string }) => mkfsXfs(imagePath, formerArgs),
		};
		const snapshots = snapshotSettings(sandbox, controller, { imageSizeBytes: XFS_IMAGE_BYTES });
		const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareSnapshotBase({ imageSizeBytes: XFS_IMAGE_BYTES, ...common });

		const init = await initSnapshotWorktree({
			cwd: sandbox.mount("a"),
			baseId: prepared.base.baseId,
			chain: "sectors-512",
			...common,
		});
		assert.equal(xfsSectorSize(init.imagePath), 512);
		writeImageBlock(init.imagePath, 64 * BLOCK, 0x5a);
		writeImageBlock(init.imagePath, 20_000 * BLOCK, 0xa5, 3 * BLOCK);
		const saved = await saveSnapshot({ cwd: sandbox.mount("a"), chain: "sectors-512", ...common });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);

		const restored = await restoreSnapshot({ cwd: sandbox.mount("b"), chain: "sectors-512", ...common });
		assert.equal(restored.status, "restored", restored.status === "conversation-only" ? restored.message : "");
		const restoredImage = mock.mounted.get(sandbox.mount("b"));
		assert.ok(restoredImage, "the restore mounts the image");
		assert.equal(xfsSectorSize(restoredImage), 512);
		assert.ok(sameBytes(init.imagePath, restoredImage), "the restored image holds the saved bytes");
	});
});
