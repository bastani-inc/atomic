import assert from "node:assert/strict";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	initSnapshotWorktree,
	prepareSnapshotBase,
	restoreSnapshot,
	type SnapshotMountController,
	saveSnapshot,
} from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

function snapshotSettings(root: string, mountController?: SnapshotMountController) {
	const storeDir = join(root, "store");
	mkdirSync(storeDir, { recursive: true });
	return {
		enabled: true,
		storage: pathToFileURL(storeDir).href,
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		imageSizeBytes: 256 * 1024 * 1024,
		...(mountController ? { mountController } : {}),
	};
}

/** A sparse image file with a few non-zero blocks, standing in for a formatted disk image. */
function writeSparseImage(path: string, sizeBytes: number): void {
	const fd = openSync(path, "w");
	try {
		writeSync(fd, Buffer.alloc(4096, 0x11), 0, 4096, 0);
		writeSync(fd, Buffer.from("END!"), 0, 4, sizeBytes - 4);
	} finally {
		closeSync(fd);
	}
}

function writeBlock(path: string, offset: number, fill: number): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, Buffer.alloc(4096, fill), 0, 4096, offset);
	} finally {
		closeSync(fd);
	}
}

describe("images that are detached to save (macOS and Windows)", () => {
	test("a base packaged from an existing image file is uploaded and cached", async () => {
		const root = makeTempDir("atomic-source-image-");
		const sourceImagePath = join(root, "source.img");
		writeSparseImage(sourceImagePath, 8 * 1024 * 1024);

		const prepared = await prepareSnapshotBase({ sourceImagePath, snapshots: snapshotSettings(root), env: {} });

		assert.equal(prepared.base.imageBytes, 8 * 1024 * 1024);
		assert.deepEqual(readFileSync(prepared.localBasePath), readFileSync(sourceImagePath));
	});

	test("a manual save detaches the image, saves, re-attaches it, and restores elsewhere byte for byte", async () => {
		const root = makeTempDir("atomic-detach-save-");
		const calls: string[] = [];
		const controller: SnapshotMountController = {
			async mount({ mountPoint }) {
				calls.push("mount");
				mkdirSync(mountPoint, { recursive: true });
			},
			async unmount() {
				calls.push("unmount");
			},
		};
		const snapshots = snapshotSettings(root, controller);
		const sourceImagePath = join(root, "source.img");
		writeSparseImage(sourceImagePath, 8 * 1024 * 1024);
		const prepared = await prepareSnapshotBase({ sourceImagePath, snapshots, env: {} });
		const init = await initSnapshotWorktree({
			cwd: join(root, "a"),
			baseId: prepared.base.baseId,
			snapshots,
			env: {},
		});
		writeBlock(init.imagePath, 4096 * 7, 0xaa);
		calls.length = 0;

		const saved = await saveSnapshot({
			cwd: join(root, "a"),
			chain: init.chain,
			reason: "manual",
			snapshots,
			env: {},
		});

		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		assert.deepEqual(calls, ["unmount", "mount"]);
		const restored = await restoreSnapshot({ cwd: join(root, "b"), chain: init.chain, snapshots, env: {} });
		assert.equal(restored.status, "restored");
		if (restored.status !== "restored") return;
		assert.deepEqual(readFileSync(restored.imagePath), readFileSync(init.imagePath));
	});
});
