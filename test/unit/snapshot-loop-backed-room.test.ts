import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";

const stub = vi.hoisted(() => ({
	mountInfo: undefined as string | undefined,
	backing: new Map<string, string>(),
	freeBytes: new Map<string, number>(),
	/** Folders whose file system can't be measured. */
	unmeasurable: new Set<string>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		readFile: (async (path: unknown, ...rest: unknown[]) => {
			if (path === "/proc/self/mountinfo") {
				if (stub.mountInfo === undefined) throw Object.assign(new Error("no mount table"), { code: "ENOENT" });
				return stub.mountInfo;
			}
			if (typeof path === "string" && path.startsWith("/sys/")) {
				const backing = stub.backing.get(path);
				if (backing === undefined) throw Object.assign(new Error("no such device"), { code: "ENOENT" });
				return `${backing}\n`;
			}
			return (actual.readFile as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof actual.readFile,
		statfs: (async (path: unknown, ...rest: unknown[]) => {
			if (typeof path === "string" && stub.unmeasurable.has(path))
				throw Object.assign(new Error("can't measure"), { code: "EIO" });
			const free = typeof path === "string" ? stub.freeBytes.get(path) : undefined;
			if (free !== undefined)
				return {
					type: 0,
					bsize: 4096,
					blocks: 1 << 30,
					bfree: free / 4096,
					bavail: free / 4096,
					files: 0,
					ffree: 0,
				};
			return (actual.statfs as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof actual.statfs,
	};
});

const { assertImageHostRoom, assertSaveRoom, lowDiskSpaceNotice, measureImageHostSpace, mergedDiffRoom } = await import(
	"../../packages/coding-agent/src/core/snapshots/image-platform.js"
);
const { SnapshotError } = await import("../../packages/coding-agent/src/core/snapshots/index.js");

const GiB = 1024 * 1024 * 1024;
const tempDirs: string[] = [];

afterEach(() => {
	stub.mountInfo = undefined;
	stub.backing.clear();
	stub.freeBytes.clear();
	stub.unmeasurable.clear();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** An image folder that is an XFS file system stored in a loop file on another disk, as `mountinfo` and sysfs show it. */
function loopBackedFolder(options: {
	readonly folderFree: number;
	readonly diskFree: number;
	readonly source?: string;
}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-loop-room-")));
	tempDirs.push(root);
	const folder = join(root, "images");
	const disk = join(root, "outer");
	mkdirSync(folder);
	mkdirSync(disk);
	const loopFile = join(disk, "images.xfs");
	stub.mountInfo = [
		"22 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw",
		`98 22 7:7 / ${folder.replace(/ /gu, "\\040")} rw,noatime - xfs ${options.source ?? "/dev/loop7"} rw,attr2`,
	].join("\n");
	stub.backing.set("/sys/block/loop7/loop/backing_file", loopFile);
	// The root file system's disk, as sysfs lists every block device.
	stub.backing.set("/sys/dev/block/8:1/dev", "8:1");
	stub.freeBytes.set(folder, options.folderFree);
	stub.freeBytes.set(disk, options.diskFree);
	return { folder, disk, loopFile };
}

describe.runIf(process.platform === "linux")("room checks for an image folder stored in a loop file", () => {
	test("a new image needs room on the folder's own file system and on the disk holding its loop file", async () => {
		const image = 4 * GiB;
		const needed = image + GiB;
		for (const folderFree of [needed - 1, needed]) {
			for (const diskFree of [needed - 1, needed]) {
				const { folder, disk, loopFile } = loopBackedFolder({ folderFree, diskFree });
				const refused = await assertImageHostRoom(folder, image).then(
					() => undefined,
					(error: unknown) => error,
				);
				const label = `folder ${folderFree === needed ? "has" : "lacks"} room, disk ${diskFree === needed ? "has" : "lacks"} room`;
				if (folderFree >= needed && diskFree >= needed) {
					assert.equal(refused, undefined, label);
					continue;
				}
				assert.ok(refused instanceof SnapshotError && refused.code === "image-too-large", label);
				// The disk with less free space is named; the folder's own when they are even.
				if (diskFree < folderFree) {
					assert.match(refused.message, new RegExp(`stored in the file "${loopFile}"`), label);
					assert.match(refused.message, new RegExp(`the disk holding it \\("${disk}"\\)`), label);
					assert.match(refused.message, /lost without an error/u, label);
				} else {
					assert.doesNotMatch(refused.message, /stored in the file/u, label);
				}
			}
		}
	});

	test("the space a save reports names the disk holding the loop file when that disk is the shorter of room", async () => {
		const { disk, loopFile } = loopBackedFolder({ folderFree: 40 * GiB, diskFree: 2 * GiB });
		const space = await measureImageHostSpace(join(disk, "..", "images"), 8 * GiB, GiB);
		assert.deepEqual(space, { dir: disk, freeBytes: 2 * GiB, neededBytes: 8 * GiB, loopFile });
		assert.equal(
			lowDiskSpaceNotice(space),
			`The disk holding the file "${loopFile}", which the worktree image's folder is stored in (${disk}), has 2 GiB free, ` +
				"less than the 8 GiB the image may still take. If that disk fills up, the worktree's writes are lost " +
				"without an error. Free up space on that disk.",
		);
	});

	test("a folder on a disk of its own, or one whose mount table can't be read, is measured as before", async () => {
		for (const source of ["/dev/nvme0n1p1", undefined]) {
			const { folder } = loopBackedFolder({ folderFree: 40 * GiB, diskFree: GiB, source });
			if (source === undefined) stub.mountInfo = undefined;
			const space = await measureImageHostSpace(folder, 8 * GiB);
			assert.deepEqual(
				space,
				{ dir: folder, freeBytes: 40 * GiB, neededBytes: 9 * GiB },
				source ?? "no mount table",
			);
			await assertImageHostRoom(folder, 8 * GiB);
		}
	});

	test("a disk holding the loop file that can't be measured leaves the folder's own room", async () => {
		const { folder, disk } = loopBackedFolder({ folderFree: 40 * GiB, diskFree: GiB });
		stub.unmeasurable.add(disk);
		assert.deepEqual(await measureImageHostSpace(folder, 8 * GiB), {
			dir: folder,
			freeBytes: 40 * GiB,
			neededBytes: 9 * GiB,
		});
	});

	test("the loop device whose sysfs entry can't be read counts as not loop-backed", async () => {
		const { folder } = loopBackedFolder({ folderFree: 40 * GiB, diskFree: GiB });
		stub.backing.clear();
		assert.equal((await measureImageHostSpace(folder, 8 * GiB)).loopFile, undefined);
	});

	test("the mount holding the folder is the deepest one by whole folder names, and the last one listed at a folder", async () => {
		const { folder, disk, loopFile } = loopBackedFolder({ folderFree: 40 * GiB, diskFree: GiB });
		const sibling = `${folder}-other`;
		mkdirSync(sibling);
		stub.freeBytes.set(sibling, 40 * GiB);
		// `images-other` is not inside `images`.
		assert.equal((await measureImageHostSpace(sibling, 8 * GiB)).loopFile, undefined);
		// A file system mounted later over the loop one is the one the folder shows.
		stub.mountInfo = `${stub.mountInfo}\n99 98 0:50 / ${folder} rw - tmpfs tmpfs rw`;
		assert.equal((await measureImageHostSpace(folder, 8 * GiB)).loopFile, undefined);
		stub.mountInfo = stub.mountInfo.split("\n").slice(0, 2).join("\n");
		assert.deepEqual(await measureImageHostSpace(folder, 8 * GiB), {
			dir: disk,
			freeBytes: GiB,
			neededBytes: 9 * GiB,
			loopFile,
		});
	});

	test("on Linux a save refuses when the disk holding the loop file can't take what it may write", async () => {
		const { folder, disk, loopFile } = loopBackedFolder({ folderFree: 40 * GiB, diskFree: GiB });
		const imagePath = join(folder, "wt.img");
		const { writeFileSync } = await import("node:fs");
		writeFileSync(imagePath, Buffer.alloc(64 * 1024, 1));
		await assert.rejects(assertSaveRoom(imagePath, 64 * GiB, "linux"), (error: unknown) => {
			assert.ok(error instanceof SnapshotError && error.code === "no-space");
			assert.match(error.message, new RegExp(`stored in the file "${loopFile}"`));
			assert.match(error.message, new RegExp(`the disk holding it \\("${disk}"\\)`));
			assert.match(error.message, /Nothing was saved/u);
			return true;
		});

		// The same folder on a disk of its own: Linux sees a full disk as write errors, so the save isn't refused here.
		stub.mountInfo = "22 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw";
		stub.freeBytes.set(folder, 0);
		await assertSaveRoom(imagePath, 64 * GiB, "linux");
	});

	test("a merged diff leaves the spare free on the disk holding the loop file, and isn't merged when that disk is unknown", async () => {
		const measured = 8 * GiB;
		const { folder, disk } = loopBackedFolder({ folderFree: 40 * GiB, diskFree: GiB + 3 * 1024 * 1024 });
		assert.equal(await mergedDiffRoom(folder, measured), 3 * 1024 * 1024, "the disk holding the loop file");
		// The disk holding the loop file can't be measured.
		stub.unmeasurable.add(disk);
		assert.equal(await mergedDiffRoom(folder, measured), undefined, "that disk unmeasured");
		stub.unmeasurable.clear();
		// The loop device's backing file can't be read.
		stub.backing.clear();
		assert.equal(await mergedDiffRoom(folder, measured), undefined, "no backing file");
		// The loop file's folder is gone (another mount namespace, or the file moved): its parent may be another disk.
		stub.backing.set("/sys/block/loop7/loop/backing_file", join(disk, "gone", "images.xfs"));
		assert.equal(await mergedDiffRoom(folder, measured), undefined, "the loop file's folder is gone");
		// The mount table can't be read, or no mount in it holds the folder.
		stub.mountInfo = undefined;
		assert.equal(await mergedDiffRoom(folder, measured), undefined, "no mount table");
		stub.mountInfo = "not a mount table";
		assert.equal(await mergedDiffRoom(folder, measured), undefined, "no mount holds the folder");
		// A folder on a disk of its own is measured there alone.
		stub.mountInfo = "22 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw";
		stub.backing.set("/sys/dev/block/8:1/dev", "8:1");
		assert.equal(await mergedDiffRoom(folder, measured), measured, "a disk of its own");
		// A disk whose entry can't be seen may be a loop device under another name.
		stub.backing.delete("/sys/dev/block/8:1/dev");
		assert.equal(await mergedDiffRoom(folder, measured), undefined, "a disk whose entry can't be seen");
		// btrfs can span devices its mount doesn't name: a folder on btrfs isn't merged into, though its room checks
		// still count the loop file the mount names.
		stub.backing.set("/sys/dev/block/8:1/dev", "8:1");
		stub.mountInfo = `22 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n98 22 0:51 / ${folder} rw - btrfs /dev/loop7 rw`;
		stub.backing.set("/sys/block/loop7/loop/backing_file", join(disk, "images.btrfs"));
		assert.equal(await mergedDiffRoom(folder, measured), undefined, "btrfs");
		assert.equal((await measureImageHostSpace(folder, 8 * GiB)).loopFile, join(disk, "images.btrfs"));
	});

	test("a merged diff leaves the spare free on every disk behind loop files kept in loop files", async () => {
		const measured = 8 * GiB;
		const { folder, disk } = loopBackedFolder({ folderFree: 40 * GiB, diskFree: 40 * GiB });
		// The disk holding the folder's loop file is itself a file system kept in a file on a fuller disk.
		const outer = join(disk, "..", "outermost");
		mkdirSync(outer);
		stub.mountInfo = `${stub.mountInfo}\n99 22 7:5 / ${disk} rw - xfs /dev/loop5 rw`;
		stub.backing.set("/sys/block/loop5/loop/backing_file", join(outer, "disk.xfs"));
		stub.freeBytes.set(outer, GiB + 5 * 1024 * 1024);
		assert.equal(await mergedDiffRoom(folder, measured), 5 * 1024 * 1024, "the outermost disk");
		// A btrfs file system anywhere along the way can span disks its mount doesn't name.
		const nested = stub.mountInfo;
		stub.mountInfo = nested.replace("rw - xfs /dev/loop5", "rw - btrfs /dev/loop5");
		assert.notEqual(stub.mountInfo, nested);
		assert.equal(await mergedDiffRoom(folder, measured), undefined, "btrfs behind the loop file");
		stub.mountInfo = nested;
		// A loop device known by its device number, whatever its source is called.
		stub.mountInfo = stub.mountInfo.replace("7:5 / ", "7:9 / ").replace("/dev/loop5", "/dev/mapper/disk");
		stub.backing.delete("/sys/block/loop5/loop/backing_file");
		stub.backing.set("/sys/dev/block/7:9/dev", "7:9");
		stub.backing.set("/sys/dev/block/7:9/loop/backing_file", join(outer, "disk.xfs"));
		assert.equal(await mergedDiffRoom(folder, measured), 5 * 1024 * 1024, "by device number");
		// A loop device's number with no backing file to read is unknown, not a device of another kind.
		stub.backing.delete("/sys/dev/block/7:9/loop/backing_file");
		assert.equal(await mergedDiffRoom(folder, measured), undefined, "a loop device with no backing file");
		// A partition of a loop device under another name, found through its disk's entry, unless its own can't be seen.
		stub.mountInfo = stub.mountInfo.replace("7:9 / ", "259:3 / ");
		stub.backing.set("/sys/dev/block/259:3/dev", "259:3");
		stub.backing.set("/sys/dev/block/259:3/../loop/backing_file", join(outer, "disk.xfs"));
		assert.equal(await mergedDiffRoom(folder, measured), 5 * 1024 * 1024, "a loop partition by its disk's entry");
		// A partition of a loop device, though neither its own entry nor its disk's names the file.
		stub.backing.delete("/sys/dev/block/259:3/../loop/backing_file");
		stub.backing.set("/sys/dev/block/259:3/../dev", "7:9");
		assert.equal(await mergedDiffRoom(folder, measured), undefined, "a loop partition with no backing file");
		stub.backing.set("/sys/dev/block/259:3/../loop/backing_file", join(outer, "disk.xfs"));
		stub.backing.delete("/sys/dev/block/259:3/dev");
		assert.equal(await mergedDiffRoom(folder, measured), undefined, "a partition whose entry can't be seen");
		// A partition of a loop device, named by its source.
		stub.mountInfo = stub.mountInfo.replace("/dev/mapper/disk", "/dev/loop5p1");
		stub.backing.set("/sys/block/loop5/loop/backing_file", join(outer, "disk.xfs"));
		assert.equal(await mergedDiffRoom(folder, measured), 5 * 1024 * 1024, "a loop device's partition");
		// A loop file kept inside the file system it holds makes no progress.
		stub.backing.set("/sys/block/loop5/loop/backing_file", join(disk, "disk.xfs"));
		assert.equal(await mergedDiffRoom(folder, measured), undefined, "a loop that goes nowhere");
	});
});

describe("the notice about a disk running out of room for a worktree image", () => {
	const MiB = 1024 * 1024;

	test("names the disk holding the image, and gives sizes that would read alike in MiB", () => {
		assert.equal(
			lowDiskSpaceNotice({ dir: "/images", freeBytes: 2 * GiB, neededBytes: 8 * GiB }),
			"The disk holding the worktree image (/images) has 2 GiB free, less than the 8 GiB the image may still take. " +
				"If that disk fills up, the worktree's writes fail and Atomic stops saving it. Free up space on that disk.",
		);
		// 1 GiB free of 1064 MiB needed would read "1 GiB" free of "1.0 GiB".
		assert.equal(
			lowDiskSpaceNotice({ dir: "/images", freeBytes: GiB, neededBytes: GiB + 40 * MiB }),
			"The disk holding the worktree image (/images) has 1024 MiB free, less than the 1064 MiB the image may still take. " +
				"If that disk fills up, the worktree's writes fail and Atomic stops saving it. Free up space on that disk.",
		);
		// 4 KiB short of 2 GiB free rounds to "2.0 GiB", which would read as the "2 GiB" needed.
		assert.equal(
			lowDiskSpaceNotice({ dir: "/images", freeBytes: 2 * GiB - 4096, neededBytes: 2 * GiB }),
			"The disk holding the worktree image (/images) has 2047 MiB free, less than the 2048 MiB the image may still take. " +
				"If that disk fills up, the worktree's writes fail and Atomic stops saving it. Free up space on that disk.",
		);
	});
});
