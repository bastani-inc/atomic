import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { PINNED_XFS_MKFS_ARGS } from "../../packages/coding-agent/src/core/snapshots/index.js";

const hasMkfsXfs = process.platform === "linux" && spawnSync("mkfs.xfs", ["-V"], { stdio: "ignore" }).status === 0;

const VERSION_ATTR_BIT = 0x0010;
const VERSION_SECTOR_BIT = 0x0800;

interface Superblock {
	readonly versionnum: number;
	readonly sectsize: number;
	readonly blocksize: number;
	readonly inodesize: number;
	readonly features: Buffer;
}

function readSuperblock(path: string): Superblock {
	const sector = Buffer.alloc(512);
	const fd = openSync(path, "r");
	try {
		assert.equal(readSync(fd, sector, 0, 512, 0), 512);
	} finally {
		closeSync(fd);
	}
	assert.equal(sector.toString("latin1", 0, 4), "XFSB");
	return {
		versionnum: sector.readUInt16BE(100) & ~VERSION_ATTR_BIT,
		sectsize: sector.readUInt16BE(102),
		blocksize: sector.readUInt32BE(4),
		inodesize: sector.readUInt16BE(104),
		features: sector.subarray(200, 224),
	};
}

describe.runIf(hasMkfsXfs)("Linux worktree image sectors", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function format(name: string, args: readonly string[]): string {
		const dir = mkdtempSync(join(tmpdir(), "atomic-xfs-sectors-"));
		dirs.push(dir);
		const path = join(dir, name);
		truncateSync(path, 512 * 1024 * 1024);
		const made = spawnSync("mkfs.xfs", [...args, path], { encoding: "utf8" });
		assert.equal(made.status, 0, made.stderr);
		return path;
	}

	test("a new image has 4 KiB sectors and otherwise the same superblock features as a 512-byte image", () => {
		const sectorOption = PINNED_XFS_MKFS_ARGS.indexOf("-s");
		assert.equal(PINNED_XFS_MKFS_ARGS[sectorOption + 1], "size=4096");
		const legacyArgs = PINNED_XFS_MKFS_ARGS.filter((_arg, i) => i !== sectorOption && i !== sectorOption + 1);
		const current = readSuperblock(format("current.img", PINNED_XFS_MKFS_ARGS));
		const legacy = readSuperblock(format("legacy.img", legacyArgs));

		assert.equal(current.sectsize, 4096);
		assert.equal(current.versionnum, 0xbca5);
		assert.equal(legacy.sectsize, 512);
		assert.equal(legacy.versionnum, 0xb4a5);
		assert.equal(current.versionnum, legacy.versionnum | VERSION_SECTOR_BIT);
		assert.equal(current.blocksize, 4096);
		assert.equal(current.inodesize, legacy.inodesize);
		assert.deepEqual(current.features, legacy.features);
	});
});
