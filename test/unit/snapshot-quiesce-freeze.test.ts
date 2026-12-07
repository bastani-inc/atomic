import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	constants as fsConstants,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	statfsSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	initSnapshotWorktree,
	prepareSnapshotBase,
	restoreSnapshot,
	type SnapshotMountContext,
	type SnapshotMountController,
	saveSnapshot,
	snapshotStatus,
} from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import { openSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	createDefaultMountController,
	detachStaleLogReplayCopy,
	linuxImageUnchangedSince,
	linuxMountBlocker,
	markImageClean,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	isSnapshotError,
	readBackingFileStamp,
	turnEndSnapshotSupport,
	withQuiescedImage,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { sweepStaleImageTempFiles, tempOwnerTag } from "../../packages/coding-agent/src/core/snapshots/markers.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string, baseDir = tmpdir()): string {
	const dir = mkdtempSync(join(baseDir, prefix));
	tempDirs.push(dir);
	return dir;
}

/** Independent check: can `dir` make a reflink copy (the copy a save takes of the disk image)? */
function canReflinkIn(dir: string): boolean {
	const source = join(dir, `.quiesce-test-probe-${process.pid}-${Math.random().toString(16).slice(2)}`);
	try {
		writeFileSync(source, Buffer.alloc(4096, 0x61));
		// Node's copy can't clone on macOS; `cp -c` makes the APFS clone (`clonefile`) a save makes there.
		if (process.platform === "darwin") return spawnSync("cp", ["-c", source, `${source}.copy`]).status === 0;
		copyFileSync(source, `${source}.copy`, fsConstants.COPYFILE_FICLONE_FORCE);
		return true;
	} catch {
		return false;
	} finally {
		rmSync(source, { force: true });
		rmSync(`${source}.copy`, { force: true });
	}
}

function findFolder(reflink: boolean): string | undefined {
	const candidates = [process.env.ATOMIC_BLOCKDIFF_XFS_DIR, tmpdir(), "/dev/shm", process.cwd()];
	for (const candidate of candidates) {
		if (candidate && existsSync(candidate) && canReflinkIn(candidate) === reflink) return candidate;
	}
	return undefined;
}

const reflinkFolder = findFolder(true);
const plainFolder = findFolder(false);

function writeBlock(path: string, offset: number, fill: number, length = 4096): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, Buffer.alloc(length, fill), 0, length, offset);
	} finally {
		closeSync(fd);
	}
}

function byteAt(path: string, offset: number): number {
	return readFileSync(path)[offset]!;
}

/** A host controller that pauses the worktree with freeze/thaw and has no checkpoint of its own. */
function freezeOnlyController(
	events: string[],
	options: { readonly failThaw?: boolean } = {},
): SnapshotMountController {
	return {
		async mount() {
			events.push("mount");
		},
		async unmount() {
			events.push("unmount");
		},
		async freeze() {
			events.push("freeze");
		},
		async thaw() {
			events.push("thaw");
			if (options.failThaw) throw new Error("thaw refused");
		},
		async isMounted() {
			return true;
		},
	};
}

function makeImage(dir: string): { readonly imagePath: string; readonly mountPoint: string } {
	const imagePath = join(dir, "worktree.img");
	writeFileSync(imagePath, Buffer.alloc(64 * 1024, 0x41));
	const mountPoint = join(dir, "mnt");
	mkdirSync(mountPoint, { recursive: true });
	return { imagePath, mountPoint };
}

function quiesceContext(imagePath: string, mountPoint: string) {
	return { imagePath, mountPoint, format: "xfs-raw" as const, chain: "c", generation: 1, baseId: "base-x" };
}

describe("a save pauses the worktree only for a point-in-time copy of its disk image", () => {
	test.skipIf(!reflinkFolder)(
		"pauses only while copying, diffs the copy after resuming, and removes the copy",
		async () => {
			const dir = makeTempDir("atomic-quiesce-copy-", reflinkFolder);
			const { imagePath, mountPoint } = makeImage(dir);
			const events: string[] = [];
			let stampBeforeWrite: Awaited<ReturnType<typeof readBackingFileStamp>> | undefined;

			const outcome = await withQuiescedImage(
				freezeOnlyController(events),
				quiesceContext(imagePath, mountPoint),
				{ releaseMount: false, keepMountedAfterSave: true },
				async (target) => {
					events.push("diff");
					assert.ok(target.path && target.path !== imagePath, "the diff must read a copy, not the live image");
					stampBeforeWrite = await readBackingFileStamp(imagePath);
					writeBlock(imagePath, 0, 0x42);
					return byteAt(target.path, 0);
				},
			);

			assert.deepEqual(events, ["freeze", "thaw", "diff"]);
			assert.equal(outcome.value, 0x41, "a write after the pause must not reach the copy being diffed");
			assert.equal(outcome.liveStillMounted, true);
			assert.deepEqual(outcome.cleanImageStamp, stampBeforeWrite);
			assert.notDeepEqual(outcome.cleanImageStamp, await readBackingFileStamp(imagePath));
			assert.deepEqual(
				readdirSync(dir).filter((name) => name.startsWith(".atomic-")),
				[],
				"the copy and probe files are removed",
			);
		},
	);

	test.skipIf(!plainFolder)(
		"refuses before pausing anything when the image folder can't make a quick copy",
		async () => {
			const dir = makeTempDir("atomic-quiesce-plain-", plainFolder);
			const { imagePath, mountPoint } = makeImage(dir);
			const events: string[] = [];
			let diffed = false;

			const error = await withQuiescedImage(
				freezeOnlyController(events),
				quiesceContext(imagePath, mountPoint),
				{ releaseMount: false, keepMountedAfterSave: true },
				async () => {
					diffed = true;
				},
			).then(
				() => undefined,
				(caught: unknown) => caught,
			);

			assert.ok(isSnapshotError(error), String(error));
			assert.equal(error.code, "no-quick-copy");
			assert.ok(error.message.includes(dir), error.message);
			// The fix names what makes a quick copy here: an APFS clone on macOS, a reflink elsewhere.
			assert.match(
				error.message,
				process.platform === "darwin"
					? /a folder on an APFS volume/u
					: /XFS \(formatted with reflink=1\) or btrfs/u,
			);
			assert.deepEqual(events, [], "nothing is paused or detached");
			assert.equal(diffed, false);
		},
	);

	test.skipIf(!reflinkFolder)(
		"reports a failed resume instead of diffing as if the worktree were writable",
		async () => {
			const dir = makeTempDir("atomic-quiesce-thaw-", reflinkFolder);
			const { imagePath, mountPoint } = makeImage(dir);
			const events: string[] = [];

			const error = await withQuiescedImage(
				freezeOnlyController(events, { failThaw: true }),
				quiesceContext(imagePath, mountPoint),
				{ releaseMount: false, keepMountedAfterSave: true },
				async () => {
					events.push("diff");
				},
			).then(
				() => undefined,
				(caught: unknown) => caught,
			);

			assert.ok(isSnapshotError(error), String(error));
			assert.match(error.message, /may still be paused/u);
			assert.deepEqual(events, ["freeze", "thaw"]);
		},
	);
});

describe("the clean stamp of a saved image", () => {
	test("changes with any write made right after the image was marked clean", async () => {
		const dir = makeTempDir("atomic-clean-stamp-");
		const { imagePath } = makeImage(dir);
		const clean = await markImageClean(imagePath);
		writeBlock(imagePath, 0, 0x42);
		assert.notDeepEqual(await readBackingFileStamp(imagePath), clean);
	});

	test.skipIf(process.platform !== "linux")(
		"lets an idle save skip the pause only when a save marked it clean and nothing was written since",
		async () => {
			const dir = makeTempDir("atomic-clean-stamp-idle-");
			const { imagePath } = makeImage(dir);
			// Any mounted folder works for the flush step; the comparison is on the image file's stamp.
			const context = quiesceContext(imagePath, "/");

			const readAfterWrite = await readBackingFileStamp(imagePath);
			assert.equal(await linuxImageUnchangedSince(context, readAfterWrite), false, "a stamp read after a write");

			const clean = await markImageClean(imagePath);
			assert.equal(await linuxImageUnchangedSince(context, clean), true, "marked clean, nothing written since");

			writeBlock(imagePath, 0, 0x43);
			assert.equal(await linuxImageUnchangedSince(context, clean), false, "written after it was marked clean");
		},
	);
});

describe("turn-end snapshots follow the image folder's quick copy", () => {
	async function turnEndFor(imageDir: string, controller?: SnapshotMountController) {
		const root = makeTempDir("atomic-turnend-");
		const agentDir = join(root, "agent");
		const cwd = join(root, "worktree");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		mkdirSync(imageDir, { recursive: true });
		const snapshots = {
			on: true,
			storage: pathToFileURL(join(root, "store")).toString(),
			imageDir,
			...(controller ? { mountController: controller } : {}),
		};
		const support = await turnEndSnapshotSupport({ cwd, agentDir, env: {}, snapshots });
		const status = await snapshotStatus({ cwd, agentDir, env: {}, snapshots });
		return { support, status };
	}

	test.skipIf(!plainFolder)(
		"are off, with the folder and the fix in status, when the folder can't make a quick copy",
		async () => {
			const imageDir = join(makeTempDir("atomic-turnend-plain-", plainFolder), "images");
			const { support, status } = await turnEndFor(imageDir, freezeOnlyController([]));

			assert.equal(support.supported, false);
			assert.ok(support.note?.includes(imageDir), support.note);
			assert.match(support.note ?? "", /saved when the session sleeps or closes/u);
			assert.equal(status.turnEndSupported, false);
			assert.equal(status.turnEndNote, support.note);
			assert.equal(status.quickCopy, false);
			assert.match(
				status.quickCopyNote ?? "",
				process.platform === "darwin"
					? /^Image folder: .+ can't clone files( \([A-Z]+\))?, so there are no turn-end saves: snapshots are saved when the session sleeps or closes\. Use a folder on an APFS volume, such as the startup disk, for snapshots\.imageDir: see https:\/\/docs\.bastani\.ai\/worktree-snapshots#macos-turn-end-saves$/u
					: /^Image folder: .+ can't make quick copies, so there are no turn-end saves and a restore copies the whole image: about 51\.5 s instead of 2\.5 s for a 1 GB worktree with its base cached\. Use XFS \(reflink=1\) or btrfs for snapshots\.imageDir: see https:\/\/docs\.bastani\.ai\/worktree-snapshots#reflink-folders$/u,
			);
		},
	);

	test.skipIf(!reflinkFolder)("are on when the folder can make a quick copy", async () => {
		const imageDir = join(makeTempDir("atomic-turnend-reflink-", reflinkFolder), "images");
		const { support, status } = await turnEndFor(imageDir, freezeOnlyController([]));

		assert.equal(support.supported, true);
		assert.equal(support.note, undefined);
		assert.equal(status.turnEndSupported, true);
		assert.equal(status.turnEndNote, undefined);
		assert.equal(status.quickCopy, true);
		assert.equal(status.quickCopyNote, undefined);
	});

	test.skipIf(process.platform !== "linux" || !plainFolder)(
		"are off for the built-in Linux mount when the folder can't make a quick copy",
		async () => {
			const imageDir = join(makeTempDir("atomic-turnend-linux-", plainFolder), "images");
			const { support, status } = await turnEndFor(imageDir);

			assert.equal(support.supported, false);
			assert.equal(status.turnEndSupported, false);
		},
	);
});

/** A file-backed mount controller: "mounted" is a flag, the worktree's bytes live in the image file. */
function fileBackedController(options: {
	readonly checkpoint?: boolean;
	readonly afterCheckpointCopy?: () => void;
	readonly onUnmount?: () => Promise<void>;
}): { readonly controller: SnapshotMountController; readonly mounted: Set<string>; readonly calls: string[] } {
	const mounted = new Set<string>();
	const calls: string[] = [];
	const controller: SnapshotMountController = {
		async createImage({ imagePath, sizeBytes }) {
			const fd = openSync(imagePath, "w");
			try {
				writeSync(fd, Buffer.alloc(4096, 0x11), 0, 4096, 0);
				writeSync(fd, Buffer.from("END!"), 0, 4, sizeBytes - 4);
			} finally {
				closeSync(fd);
			}
		},
		async mount({ mountPoint }: SnapshotMountContext) {
			calls.push("mount");
			mkdirSync(mountPoint, { recursive: true });
			mounted.add(mountPoint);
		},
		async unmount({ mountPoint }: SnapshotMountContext) {
			calls.push("unmount");
			await options.onUnmount?.();
			mounted.delete(mountPoint);
		},
		async isMounted(mountPoint) {
			return mounted.has(mountPoint);
		},
	};
	if (options.checkpoint) {
		let copies = 0;
		controller.checkpoint = async ({ imagePath }) => {
			calls.push("checkpoint");
			copies += 1;
			const clonePath = `${imagePath}.ckpt.${copies}`;
			copyFileSync(imagePath, clonePath);
			return { clonePath, handle: clonePath };
		};
		controller.release = async ({ handle }) => {
			rmSync(String(handle), { force: true });
			options.afterCheckpointCopy?.();
		};
	}
	return { controller, mounted, calls };
}

async function preparedWorktree(controller: SnapshotMountController) {
	const root = makeTempDir("atomic-release-");
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const storeDir = join(root, "store");
	mkdirSync(storeDir, { recursive: true });
	const snapshots = {
		on: true,
		storage: pathToFileURL(storeDir).toString(),
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		imageSizeBytes: 16 * 1024 * 1024,
		chunkSizeBytes: 1024 * 1024,
		compression: "none" as const,
		mountController: controller,
	};
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: snapshots.imageSizeBytes,
		envHash: "sha256:quiesce-test",
		snapshots,
		agentDir,
		env: {},
	});
	const mountA = join(root, "mnt-a");
	const init = await initSnapshotWorktree({
		cwd: mountA,
		baseId: prepared.base.baseId,
		chain: "doc",
		snapshots,
		agentDir,
		env: {},
	});
	return { root, agentDir, storeDir, snapshots, mountA, imagePath: init.imagePath };
}

describe("a release save detaches the worktree only once the snapshot is stored", () => {
	test("a detach-to-save host mounts the worktree again, with its edits, when the save fails after the diff, and a retry succeeds", async () => {
		const mock = fileBackedController({});
		const { agentDir, snapshots, mountA, imagePath } = await preparedWorktree(mock.controller);
		writeBlock(imagePath, 8192, 0xaa);

		const failed = await saveSnapshot({
			cwd: mountA,
			chain: "doc",
			reason: "release",
			snapshots: { ...snapshots, maxDiffBytes: 1 },
			agentDir,
			env: {},
		});
		assert.equal(failed.saved, false);
		if (failed.saved) throw new Error("unreachable");
		assert.equal(failed.error.code, "image-too-large");
		assert.ok(mock.mounted.has(mountA), "the worktree is mounted again after the failed save");
		assert.equal(byteAt(imagePath, 8192), 0xaa);

		const retried = await saveSnapshot({
			cwd: mountA,
			chain: "doc",
			reason: "release",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(retried.saved, true, retried.saved ? "" : retried.error.message);
		assert.equal(mock.mounted.has(mountA), false, "a successful release save leaves the worktree detached");
	});

	test("a save removes image copies left in the image folder by a save that crashed", async () => {
		const mock = fileBackedController({});
		const { agentDir, snapshots, mountA, imagePath } = await preparedWorktree(mock.controller);
		const tag = await tempOwnerTag();
		const deadPid = 4194399;
		const leftovers = [`.atomic-checkpoint-${deadPid}-${tag}-a.img`, `.atomic-copy-probe-${deadPid}-${tag}-b`].map(
			(name) => join(dirname(imagePath), name),
		);
		const ownCopy = join(dirname(imagePath), `.atomic-checkpoint-${process.pid}-${tag}-in-use.img`);
		for (const path of [...leftovers, ownCopy]) writeFileSync(path, "x");

		const saved = await saveSnapshot({ cwd: mountA, chain: "doc", reason: "release", snapshots, agentDir, env: {} });
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		assert.deepEqual(
			leftovers.filter((path) => existsSync(path)),
			[],
		);
		assert.ok(existsSync(ownCopy), "a copy that belongs to a running process is kept");
	});

	test("a host with its own checkpoint keeps the worktree mounted on a failed save and detaches only after the new head is stored", async () => {
		let headAtDetach: number | undefined;
		let storeUrl = "";
		const mock = fileBackedController({
			checkpoint: true,
			onUnmount: async () => {
				if (!storeUrl) return;
				const store = await openSnapshotObjectStore({ url: storeUrl });
				try {
					headAtDetach = (await store.getHead("doc"))?.head.generation;
				} finally {
					await store.close();
				}
			},
		});
		const { agentDir, snapshots, mountA } = await preparedWorktree(mock.controller);
		mock.calls.length = 0;

		const failed = await saveSnapshot({
			cwd: mountA,
			chain: "doc",
			reason: "release",
			snapshots: { ...snapshots, maxDiffBytes: 1 },
			agentDir,
			env: {},
		});
		assert.equal(failed.saved, false);
		assert.ok(mock.mounted.has(mountA));
		assert.equal(mock.calls.includes("unmount"), false, "a failed save never detaches the worktree");

		storeUrl = snapshots.storage;
		const saved = await saveSnapshot({ cwd: mountA, chain: "doc", reason: "release", snapshots, agentDir, env: {} });
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		assert.equal(headAtDetach, 1, "the new head was stored before the worktree was detached");
		assert.equal(mock.mounted.has(mountA), false);
	});
});

describe("a write made while a save uploads stays unsaved", () => {
	test("restoring a newer generation over the worktree refuses instead of discarding that write", async () => {
		let pendingWrite: (() => void) | undefined;
		const mock = fileBackedController({
			checkpoint: true,
			afterCheckpointCopy: () => {
				pendingWrite?.();
				pendingWrite = undefined;
			},
		});
		const { root, agentDir, snapshots, mountA, imagePath } = await preparedWorktree(mock.controller);
		writeBlock(imagePath, 8192, 0xaa);
		pendingWrite = () => {
			writeBlock(imagePath, 65536, 0xbb);
			writeFileSync(join(mountA, "written-after-the-copy.txt"), "late");
		};

		const savedA = await saveSnapshot({
			cwd: mountA,
			chain: "doc",
			reason: "turn-end",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(savedA.saved, true, savedA.saved ? "" : savedA.error.message);
		assert.equal(byteAt(imagePath, 65536), 0xbb, "the write landed after the snapshot's content was fixed");

		const mountB = join(root, "mnt-b");
		const restoredB = await restoreSnapshot({ cwd: mountB, chain: "doc", snapshots, agentDir, env: {} });
		assert.equal(restoredB.status, "restored");
		if (restoredB.status !== "restored") throw new Error("unreachable");
		writeBlock(restoredB.imagePath, 131072, 0xcc);
		const savedB = await saveSnapshot({ cwd: mountB, chain: "doc", reason: "manual", snapshots, agentDir, env: {} });
		assert.equal(savedB.saved, true, savedB.saved ? "" : savedB.error.message);

		const restoreA = await restoreSnapshot({ cwd: mountA, chain: "doc", snapshots, agentDir, env: {} }).catch(
			(error: unknown) => error,
		);
		assert.notEqual(
			(restoreA as { status?: string }).status,
			"restored",
			"the unsaved write must not be overwritten",
		);
		assert.equal(byteAt(imagePath, 65536), 0xbb);
		assert.ok(lstatSync(imagePath).isFile());
	});
});

const xfsRoot = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
const canMountXfs =
	process.platform === "linux" &&
	xfsRoot !== undefined &&
	((typeof process.getuid === "function" && process.getuid() === 0) ||
		spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0) &&
	spawnSync("which", ["mkfs.xfs"], { stdio: "ignore" }).status === 0 &&
	spawnSync("which", ["fsfreeze"], { stdio: "ignore" }).status === 0;

describe("pausing and trimming on a real XFS mount", () => {
	test.skipIf(!canMountXfs || spawnSync("which", ["fstrim"], { stdio: "ignore" }).status !== 0)(
		"act only on the worktree's own image, never on another one mounted at its folder",
		async () => {
			const root = makeTempDir("atomic-own-image-", xfsRoot);
			const controller = createDefaultMountController("linux");
			const mine = join(root, "mine.img");
			const other = join(root, "other.img");
			const mountPoint = join(root, "wt");
			for (const imagePath of [mine, other]) {
				await controller.createImage!({ imagePath, sizeBytes: 512 * 1024 * 1024, format: "xfs-raw" });
			}
			mkdirSync(mountPoint);
			await controller.mount({ imagePath: other, mountPoint, format: "xfs-raw" });
			try {
				// A deleted file leaves blocks in the mounted image that a trim would punch out.
				writeFileSync(join(mountPoint, "deleted.bin"), Buffer.alloc(64 * 1024 * 1024, 7));
				spawnSync("sync");
				rmSync(join(mountPoint, "deleted.bin"));
				spawnSync("sync");
				const allocated = statSync(other).blocks;
				const context = (imagePath: string) => ({
					imagePath,
					mountPoint,
					format: "xfs-raw" as const,
					chain: "own-image",
					generation: 1,
					baseId: "b",
				});
				const options = { releaseMount: false, keepMountedAfterSave: true, allowDetach: true };

				await assert.rejects(
					withQuiescedImage(controller, context(mine), options, async () => "never"),
					(error) =>
						isSnapshotError(error) &&
						error.code === "not-mounted" &&
						error.message ===
							`Refusing to pause "${mountPoint}": it shows "${other}", not this worktree's disk image "${mine}".`,
				);
				assert.equal(statSync(other).blocks, allocated, "the other image is not trimmed");

				const copied = await withQuiescedImage(controller, context(other), options, async (target) => target.path);
				assert.ok(copied.value && copied.value !== other, "its own image is paused for a copy");
				assert.ok(statSync(other).blocks < allocated, "and trimmed first");
			} finally {
				await controller.unmount({ imagePath: other, mountPoint, format: "xfs-raw" });
			}
		},
	);
});

describe("a save that keeps a Linux worktree mounted", () => {
	test.skipIf(!canMountXfs || spawnSync("which", ["fstrim"], { stdio: "ignore" }).status !== 0)(
		"trims its image first only when deleted files take a lot of room in it",
		async () => {
			const root = makeTempDir("atomic-wasteful-image-", xfsRoot);
			const controller = createDefaultMountController("linux");
			const imagePath = join(root, "worktree.img");
			const mountPoint = join(root, "wt");
			await controller.createImage!({ imagePath, sizeBytes: 1024 * 1024 * 1024, format: "xfs-raw" });
			mkdirSync(mountPoint);
			await controller.mount({ imagePath, mountPoint, format: "xfs-raw" });
			const context = {
				imagePath,
				mountPoint,
				format: "xfs-raw" as const,
				chain: "waste",
				generation: 1,
				baseId: "b",
			};
			const save = () =>
				withQuiescedImage(
					controller,
					context,
					{ releaseMount: false, keepMountedAfterSave: true },
					async (target) => target.path,
				);
			const used = () => {
				const fileSystem = statfsSync(mountPoint);
				return (fileSystem.blocks - fileSystem.bfree) * fileSystem.bsize;
			};
			const writeAndDelete = async (megabytes: number) => {
				const before = used();
				writeFileSync(join(mountPoint, "deleted.bin"), Buffer.alloc(megabytes * 1024 * 1024, 7));
				spawnSync("sync");
				rmSync(join(mountPoint, "deleted.bin"));
				spawnSync("sync");
				// XFS frees a deleted file's blocks in the background; the save sees them free once it has.
				for (let waited = 0; used() > before + 8 * 1024 * 1024 && waited < 10_000; waited += 50) {
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
			};
			try {
				await writeAndDelete(32);
				const littleWaste = statSync(imagePath).blocks;
				await save();
				assert.ok(statSync(imagePath).blocks >= littleWaste, "a little waste is left alone");

				await writeAndDelete(400);
				const muchWaste = statSync(imagePath).blocks;
				await save();
				assert.ok(
					statSync(imagePath).blocks * 512 < muchWaste * 512 - 300 * 1024 * 1024,
					"blocks of a large deleted file are trimmed out before the copy",
				);
			} finally {
				await controller.unmount({ imagePath, mountPoint, format: "xfs-raw" });
			}
		},
	);
});

describe("the built-in Linux checkpoint on a real XFS mount", () => {
	test.skipIf(!canMountXfs)(
		"hands back a read-only copy of the worktree's image and removes it on release",
		async () => {
			const root = makeTempDir("atomic-checkpoint-", xfsRoot);
			const controller = createDefaultMountController("linux");
			const imagePath = join(root, "worktree.img");
			const mountPoint = join(root, "wt");
			await controller.createImage!({ imagePath, sizeBytes: 512 * 1024 * 1024, format: "xfs-raw" });
			mkdirSync(mountPoint);
			await controller.mount({ imagePath, mountPoint, format: "xfs-raw" });
			try {
				const checkpoint = await controller.checkpoint!({
					imagePath,
					mountPoint,
					format: "xfs-raw",
					chain: "c",
					generation: 1,
					baseId: "b",
				});
				assert.equal(typeof checkpoint.fd, "number");
				assert.throws(() => writeSync(checkpoint.fd!, Buffer.from("x"), 0, 1, 0), "the copy is read-only");
				assert.equal(readdirSync(root).filter((name) => name.startsWith(".atomic-checkpoint-")).length, 1);
				await controller.release!({ fd: checkpoint.fd, handle: checkpoint.handle });
				assert.deepEqual(
					readdirSync(root).filter((name) => name.startsWith(".atomic-checkpoint-")),
					[],
				);
				writeFileSync(join(mountPoint, "after.txt"), "the worktree runs again\n");
			} finally {
				await controller.unmount({ imagePath, mountPoint, format: "xfs-raw" });
			}
		},
	);
});

describe("cleaning up after a save that was killed while a copy was mounted", () => {
	test.skipIf(!canMountXfs)(
		"leaves a leftover folder that still holds a mount, and removes it once unmounted",
		async () => {
			const root = makeTempDir("atomic-sweep-mounted-", xfsRoot);
			const tag = await tempOwnerTag();
			const leftover = join(root, `.atomic-logclean-4194399-${tag}-x`);
			const mountPoint = join(leftover, "mnt");
			mkdirSync(mountPoint, { recursive: true });
			// Private, as `mkdtemp` makes it.
			chmodSync(leftover, 0o700);
			assert.equal(
				spawnSync("sudo", ["-n", "mount", "-t", "tmpfs", "-o", "size=1m", "tmpfs", mountPoint]).status,
				0,
			);
			try {
				writeFileSync(join(mountPoint, "inside-the-copy"), "x");
				await sweepStaleImageTempFiles([root]);
				assert.ok(existsSync(join(mountPoint, "inside-the-copy")), "nothing inside the mounted copy is removed");
			} finally {
				spawnSync("sudo", ["-n", "umount", mountPoint]);
			}
			await sweepStaleImageTempFiles([root]);
			assert.equal(existsSync(leftover), false);
		},
	);

	test.skipIf(!canMountXfs)(
		"detaches the copy its folder names, then removes the copy and its folder; a mount of another file stays",
		async () => {
			// A folder whose name /proc/self/mountinfo has to escape: a space, a tab and a backslash.
			const root = join(makeTempDir("atomic-sweep-logclean-", xfsRoot), "images a\tb\\c");
			mkdirSync(root);
			const tag = await tempOwnerTag();
			const controller = createDefaultMountController("linux");
			const leftovers: string[] = [];
			/** A log-replay folder a killed save left, with `copy` mounted at its `mnt` and `named` in its record. */
			const leftBehind = async (suffix: string, named?: string) => {
				const staging = join(root, `.atomic-logclean-4194399-${tag}-${suffix}`);
				mkdirSync(join(staging, "mnt"), { recursive: true, mode: 0o700 });
				chmodSync(staging, 0o700);
				const copy = join(root, `.atomic-checkpoint-4194399-${tag}-${suffix}.img`);
				await controller.createImage!({ imagePath: copy, sizeBytes: 512 * 1024 * 1024, format: "xfs-raw" });
				const options = "loop,nouuid,nosuid,nodev,noexec,noatime";
				assert.equal(spawnSync("sudo", ["-n", "mount", "-o", options, copy, join(staging, "mnt")]).status, 0);
				leftovers.push(join(staging, "mnt"));
				writeFileSync(join(staging, "image"), named ?? copy);
				return { staging, copy };
			};
			const own = await leftBehind("own");
			// A folder whose record names another file: what is mounted there isn't what it says, so it stays.
			const other = await leftBehind("other", join(root, "some-other.img"));
			const earlyBin = makeTempDir("atomic-sweep-early-bin-");
			const impostorMarker = join(earlyBin, "impostor-ran");
			for (const tool of ["sudo", "umount"]) {
				const script = join(earlyBin, tool);
				writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' '${tool}' >> '${impostorMarker}'\nexit 0\n`);
				chmodSync(script, 0o755);
			}
			const savedPath = process.env.PATH;
			process.env.PATH = `${earlyBin}:${savedPath ?? ""}`;
			try {
				await sweepStaleImageTempFiles([root], { reclaimStaleMount: detachStaleLogReplayCopy });
				assert.equal(existsSync(impostorMarker), false, "a planted sudo or umount on PATH was executed");
				assert.equal(existsSync(own.staging), false, "the copy was detached and its folder removed");
				assert.equal(existsSync(own.copy), false, "the copy was removed");
				assert.ok(existsSync(join(other.staging, "mnt")), "a mount of another file stays, with its folder");
			} finally {
				process.env.PATH = savedPath;
				for (const mountPoint of leftovers) spawnSync("sudo", ["-n", "umount", mountPoint], { stdio: "ignore" });
			}
		},
	);
});

describe("resuming a paused worktree on a real XFS mount", () => {
	test.skipIf(!canMountXfs)(
		"resumes the file system it paused even after its folder was unmounted or shows another image",
		async () => {
			const root = makeTempDir("atomic-thaw-original-", xfsRoot);
			const controller = createDefaultMountController("linux");
			const mine = join(root, "mine.img");
			const other = join(root, "other.img");
			const mountPoint = join(root, "wt");
			for (const imagePath of [mine, other]) {
				await controller.createImage!({ imagePath, sizeBytes: 512 * 1024 * 1024, format: "xfs-raw" });
			}
			mkdirSync(mountPoint);
			const asRoot = (command: string, args: readonly string[], timeout?: number) =>
				typeof process.getuid === "function" && process.getuid() === 0
					? spawnSync(command, args, { stdio: "ignore", ...(timeout ? { timeout } : {}) })
					: spawnSync("sudo", ["-n", command, ...args], { stdio: "ignore", ...(timeout ? { timeout } : {}) });
			const context = { imagePath: mine, mountPoint, format: "xfs-raw" as const };
			for (const afterPause of ["unmounted", "replaced"] as const) {
				await controller.mount({ imagePath: mine, mountPoint, format: "xfs-raw" });
				// The test keeps its own handle to the paused file system, to write through it once it is resumed.
				const original = openSync(mountPoint, "r");
				try {
					await controller.freeze!(context);
					asRoot("umount", ["-l", mountPoint]);
					if (afterPause === "replaced") asRoot("mount", ["-o", "loop,nouuid", other, mountPoint]);

					await controller.thaw!(context);

					// Pausing again only works on a file system that isn't paused, and never waits for one that is.
					const paused = `/proc/${process.pid}/fd/${original}`;
					const probe = asRoot("fsfreeze", ["--freeze", paused], 5_000);
					if (probe.status === 0) asRoot("fsfreeze", ["--unfreeze", paused]);
					assert.equal(probe.status, 0, `the paused file system is resumed when its folder is ${afterPause}`);
				} finally {
					asRoot("fsfreeze", ["--unfreeze", `/proc/${process.pid}/fd/${original}`]);
					closeSync(original);
					if (afterPause === "replaced") asRoot("umount", [mountPoint]);
				}
			}
		},
	);
});

describe("a folder that changes while a save gets ready to pause it", () => {
	test.skipIf(!canMountXfs)("is not paused when it shows another image by the time the pause starts", async () => {
		const root = makeTempDir("atomic-swapped-mount-", xfsRoot);
		const controller = createDefaultMountController("linux");
		const mine = join(root, "mine.img");
		const other = join(root, "other.img");
		const mountPoint = join(root, "wt");
		for (const imagePath of [mine, other]) {
			await controller.createImage!({ imagePath, sizeBytes: 512 * 1024 * 1024, format: "xfs-raw" });
		}
		mkdirSync(mountPoint);
		const asRoot = (command: string, args: readonly string[], timeout?: number) =>
			typeof process.getuid === "function" && process.getuid() === 0
				? spawnSync(command, args, { stdio: "ignore", ...(timeout ? { timeout } : {}) })
				: spawnSync("sudo", ["-n", command, ...args], { stdio: "ignore", ...(timeout ? { timeout } : {}) });
		const refusal = `Refusing to pause "${mountPoint}": it shows "${other}", not this worktree's disk image "${mine}".`;
		const context = {
			imagePath: mine,
			mountPoint,
			format: "xfs-raw" as const,
			chain: "swapped",
			generation: 1,
			baseId: "b",
		};
		// Both ways a save pauses the built-in Linux mount: the freeze around its own copy, and the controller's checkpoint.
		const pauses: ReadonlyArray<(signal: AbortSignal) => Promise<unknown>> = [
			(signal) =>
				withQuiescedImage(
					controller,
					{ ...context, signal },
					{ releaseMount: false, keepMountedAfterSave: true, allowDetach: true },
					async () => "never",
				),
			(signal) => controller.checkpoint!({ ...context, signal }),
		];
		for (const pause of pauses) {
			await controller.mount({ imagePath: mine, mountPoint, format: "xfs-raw" });
			// The save checks its abort signal while it gets ready to pause; this one swaps the mounted image right then.
			let swapped = false;
			const swapWhileGettingReady = {
				aborted: false,
				reason: undefined,
				addEventListener() {},
				removeEventListener() {},
				throwIfAborted() {
					if (swapped) return;
					swapped = true;
					asRoot("umount", [mountPoint]);
					asRoot("mount", ["-o", "loop,nouuid", other, mountPoint]);
				},
			} as unknown as AbortSignal;
			try {
				await assert.rejects(
					pause(swapWhileGettingReady),
					(error) => isSnapshotError(error) && error.code === "not-mounted" && error.message === refusal,
				);
				assert.equal(swapped, true, "the image was swapped while the save got ready");
				const write = asRoot("touch", [join(mountPoint, "after")], 5_000);
				assert.equal(write.status, 0, "the image now at the folder was never paused");
			} finally {
				asRoot("umount", [mountPoint]);
			}
		}
	});
});

describe("a save of a real XFS worktree mounts no copy of it", () => {
	test.skipIf(!canMountXfs)(
		"a turn-end save and a release save run no xfs_repair and mount nothing but the worktree itself",
		async () => {
			const root = makeTempDir("atomic-no-copy-mount-", xfsRoot);
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			const mountA = join(root, "mnt-a");
			const snapshots = {
				on: true,
				storage: pathToFileURL(join(root, "store")).toString(),
				baseCacheDir: join(root, "bases"),
				imageDir: join(root, "images"),
				imageSizeBytes: 512 * 1024 * 1024,
			};
			// Every privileged command and every xfs_repair run is logged before it runs for real.
			const bin = join(root, "bin");
			mkdirSync(bin);
			const log = join(root, "commands.log");
			const wrap = (tool: string) => {
				const real = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
				writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> '${log}'\nexec ${real || "false"} "$@"\n`);
				chmodSync(join(bin, tool), 0o755);
			};
			for (const tool of ["sudo", "mount", "xfs_repair"]) wrap(tool);
			const savedPath = process.env.PATH;
			process.env.PATH = `${bin}:${savedPath ?? ""}`;
			try {
				const prepared = await prepareSnapshotBase({
					imageSizeBytes: snapshots.imageSizeBytes,
					setup: (mp) => writeFileSync(join(mp, "README.md"), "base\n"),
					snapshots,
					agentDir,
					env: {},
				});
				await initSnapshotWorktree({
					cwd: mountA,
					baseId: prepared.base.baseId,
					chain: "nocheck",
					snapshots,
					agentDir,
					env: {},
				});
				writeFileSync(log, "");
				writeFileSync(join(mountA, "work.txt"), "first\n");
				const turn = await saveSnapshot({
					cwd: mountA,
					chain: "nocheck",
					reason: "turn-end",
					snapshots,
					agentDir,
					env: {},
				});
				assert.equal(turn.saved, true, turn.saved ? "" : turn.error.message);
				writeFileSync(join(mountA, "work.txt"), "second\n");
				const released = await saveSnapshot({
					cwd: mountA,
					chain: "nocheck",
					reason: "release",
					snapshots,
					agentDir,
					env: {},
				});
				assert.equal(released.saved, true, released.saved ? "" : released.error.message);
			} finally {
				process.env.PATH = savedPath;
				spawnSync("sudo", ["-n", "umount", mountA], { stdio: "ignore" });
			}
			const commands = readFileSync(log, "utf8").split("\n").filter(Boolean);
			assert.deepEqual(
				commands.filter((line) => line.startsWith("xfs_repair")),
				[],
			);
			const mounts = commands
				.map((line) => line.split(" "))
				.filter((words) => words.includes("mount"))
				.map((words) => words.at(-1));
			assert.ok(
				mounts.every((target) => target === mountA),
				`a save mounted something other than the worktree: ${JSON.stringify(commands)}`,
			);
		},
	);
});

describe("an idle worktree on a real XFS mount", () => {
	test.skipIf(!canMountXfs)("a save with no changes right after a wake is unchanged", async () => {
		const root = makeTempDir("atomic-wake-idle-xfs-", xfsRoot);
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		const mountA = join(root, "mnt-a");
		const mountB = join(root, "mnt-b");
		const snapshots = {
			on: true,
			storage: pathToFileURL(join(root, "store")).toString(),
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			imageSizeBytes: 512 * 1024 * 1024,
		};
		try {
			const prepared = await prepareSnapshotBase({
				imageSizeBytes: snapshots.imageSizeBytes,
				setup: (mp) => writeFileSync(join(mp, "README.md"), "base\n"),
				snapshots,
				agentDir,
				env: {},
			});
			await initSnapshotWorktree({
				cwd: mountA,
				baseId: prepared.base.baseId,
				chain: "wake",
				snapshots,
				agentDir,
				env: {},
			});
			writeFileSync(join(mountA, "work.txt"), "first\n");
			const released = await saveSnapshot({
				cwd: mountA,
				chain: "wake",
				reason: "release",
				snapshots,
				agentDir,
				env: {},
			});
			assert.equal(released.saved, true, released.saved ? "" : released.error.message);
			if (!released.saved) throw new Error("unreachable");

			// Wake on a fresh worktree, then on the released one (the image is already there).
			for (const mount of [mountB, mountA]) {
				const woke = await restoreSnapshot({ cwd: mount, chain: "wake", snapshots, agentDir, env: {} });
				if (woke.status !== "restored" && woke.status !== "current") throw new Error(JSON.stringify(woke));
				const idle = await saveSnapshot({
					cwd: mount,
					chain: "wake",
					reason: "turn-end",
					snapshots,
					agentDir,
					env: {},
				});
				assert.equal(idle.saved, true, idle.saved ? "" : idle.error.message);
				if (!idle.saved) throw new Error("unreachable");
				assert.equal(idle.unchanged, true, `first save after waking ${mount} must be unchanged`);
				assert.equal(idle.generation, woke.generation);
				const done = await saveSnapshot({
					cwd: mount,
					chain: "wake",
					reason: "release",
					snapshots,
					agentDir,
					env: {},
				});
				assert.equal(done.saved, true, done.saved ? "" : done.error.message);
			}
		} finally {
			for (const mount of [mountA, mountB]) spawnSync("sudo", ["-n", "umount", mount], { stdio: "ignore" });
		}
	});

	test.skipIf(!canMountXfs)("saves as unchanged without a new generation until something is written", async () => {
		const root = makeTempDir("atomic-idle-xfs-", xfsRoot);
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		const mountA = join(root, "mnt-a");
		const snapshots = {
			on: true,
			storage: pathToFileURL(join(root, "store")).toString(),
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			imageSizeBytes: 512 * 1024 * 1024,
		};
		const unmount = (): void => {
			spawnSync("sudo", ["-n", "umount", mountA], { stdio: "ignore" });
		};
		try {
			const prepared = await prepareSnapshotBase({
				imageSizeBytes: snapshots.imageSizeBytes,
				setup: (mp) => writeFileSync(join(mp, "README.md"), "base\n"),
				snapshots,
				agentDir,
				env: {},
			});
			await initSnapshotWorktree({
				cwd: mountA,
				baseId: prepared.base.baseId,
				chain: "idle",
				snapshots,
				agentDir,
				env: {},
			});
			writeFileSync(join(mountA, "work.txt"), "first\n");

			const save = () =>
				saveSnapshot({ cwd: mountA, chain: "idle", reason: "turn-end", snapshots, agentDir, env: {} });
			const first = await save();
			assert.equal(first.saved, true, first.saved ? "" : first.error.message);
			if (!first.saved) throw new Error("unreachable");

			for (let i = 0; i < 3; i += 1) {
				const idle = await save();
				assert.equal(idle.saved, true, idle.saved ? "" : idle.error.message);
				if (!idle.saved) throw new Error("unreachable");
				assert.equal(idle.unchanged, true, `idle save ${i + 1} must be unchanged`);
				assert.equal(idle.generation, first.generation);
				assert.equal(idle.uploadedBytes, 0);
			}

			writeFileSync(join(mountA, "work.txt"), "second\n");
			const changed = await save();
			assert.equal(changed.saved, true, changed.saved ? "" : changed.error.message);
			if (!changed.saved) throw new Error("unreachable");
			assert.equal(changed.unchanged, false);
			assert.equal(changed.generation, first.generation + 1);
		} finally {
			unmount();
		}
	});
});

describe("mounting worktree images on Linux", () => {
	const allCaps = (1n << 41n) - 1n;
	const noSysAdmin = allCaps & ~(1n << 21n);

	test("a root process in a default container is told to run privileged or use a mount helper", () => {
		const blocker = linuxMountBlocker({
			isRoot: true,
			sudoAvailable: false,
			hasLoopControl: false,
			capEff: noSysAdmin,
		});
		assert.equal(blocker?.code, "privileges");
		assert.match(blocker?.message ?? "", /loop device \(\/dev\/loop-control\) and the CAP_SYS_ADMIN capability/u);
		assert.match(blocker?.message ?? "", /--privileged/u);
		assert.match(blocker?.message ?? "", /snapshots\.mountHelper/u);
	});

	test("names only what is missing", () => {
		const noLoop = linuxMountBlocker({ isRoot: true, sudoAvailable: false, hasLoopControl: false, capEff: allCaps });
		assert.match(noLoop?.message ?? "", /needs a loop device \(\/dev\/loop-control\);/u);
		const noCap = linuxMountBlocker({ isRoot: false, sudoAvailable: true, hasLoopControl: true, capBnd: noSysAdmin });
		assert.match(noCap?.message ?? "", /needs the CAP_SYS_ADMIN capability;/u);
	});

	test("lets a host that can mount go ahead", () => {
		assert.equal(
			linuxMountBlocker({ isRoot: true, sudoAvailable: false, hasLoopControl: true, capEff: allCaps }),
			undefined,
		);
		assert.equal(
			linuxMountBlocker({ isRoot: false, sudoAvailable: true, hasLoopControl: true, capBnd: allCaps }),
			undefined,
		);
		assert.equal(linuxMountBlocker({ isRoot: true, sudoAvailable: false, hasLoopControl: true }), undefined);
	});

	test("a user without root or sudo keeps the existing privileges message", () => {
		const blocker = linuxMountBlocker({ isRoot: false, sudoAvailable: false, hasLoopControl: true, capBnd: allCaps });
		assert.equal(blocker?.code, "privileges");
		assert.match(
			blocker?.message ?? "",
			/requires root privileges \(or CAP_SYS_ADMIN\)\. Run with sudo, configure snapshots\.mountHelper/u,
		);
	});
});

describe("what counts as a change on a real XFS mount", () => {
	async function xfsWorktree(prefix: string) {
		const root = makeTempDir(prefix, xfsRoot);
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		const mountA = join(root, "mnt-a");
		const snapshots = {
			on: true,
			storage: pathToFileURL(join(root, "store")).toString(),
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			imageSizeBytes: 512 * 1024 * 1024,
		};
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: snapshots.imageSizeBytes,
			setup: (mp) => writeFileSync(join(mp, "README.md"), "base\n"),
			snapshots,
			agentDir,
			env: {},
		});
		await initSnapshotWorktree({
			cwd: mountA,
			baseId: prepared.base.baseId,
			chain: "xfs",
			snapshots,
			agentDir,
			env: {},
		});
		const save = (cwd = mountA) =>
			saveSnapshot({ cwd, chain: "xfs", reason: "turn-end", snapshots, agentDir, env: {} });
		const mounts = [mountA];
		const unmountAll = (): void => {
			for (const mount of mounts) spawnSync("sudo", ["-n", "umount", mount], { stdio: "ignore" });
		};
		return { root, agentDir, mountA, snapshots, save, mounts, unmountAll };
	}

	test.skipIf(!canMountXfs)("a save right after a wake on another folder is unchanged", async () => {
		const wt = await xfsWorktree("atomic-wake-xfs-");
		try {
			writeFileSync(join(wt.mountA, "work.txt"), "first\n");
			const first = await wt.save();
			if (!first.saved) throw new Error(first.error.message);
			const mountB = join(wt.root, "mnt-b");
			wt.mounts.push(mountB);
			const woke = await restoreSnapshot({
				cwd: mountB,
				chain: "xfs",
				snapshots: wt.snapshots,
				agentDir: wt.agentDir,
				env: {},
			});
			assert.equal(woke.status, "restored");
			const afterWake = await wt.save(mountB);
			assert.equal(afterWake.saved, true, afterWake.saved ? "" : afterWake.error.message);
			if (!afterWake.saved) throw new Error("unreachable");
			assert.equal(afterWake.unchanged, true);
			assert.equal(afterWake.generation, first.generation);
			assert.equal(afterWake.uploadedBytes, 0);
		} finally {
			wt.unmountAll();
		}
	});

	test.skipIf(!canMountXfs)(
		"rolls back in place right after a save, and refuses while a file in the worktree is open for writing",
		async () => {
			const wt = await xfsWorktree("atomic-rollback-xfs-");
			try {
				writeFileSync(join(wt.mountA, "work.txt"), "first\n");
				const first = await wt.save();
				if (!first.saved) throw new Error(first.error.message);
				writeFileSync(join(wt.mountA, "work.txt"), "second\n");
				const second = await wt.save();
				if (!second.saved) throw new Error(second.error.message);

				const writer = openSync(join(wt.mountA, "work.txt"), "r+");
				try {
					const refused = await restoreSnapshot({
						cwd: wt.mountA,
						chain: "xfs",
						generation: first.generation,
						snapshots: wt.snapshots,
						agentDir: wt.agentDir,
						env: {},
					}).catch((error: unknown) => error);
					assert.notEqual((refused as { status?: string }).status, "restored");
				} finally {
					closeSync(writer);
				}
				assert.equal(readFileSync(join(wt.mountA, "work.txt"), "utf8"), "second\n");

				const reader = openSync(join(wt.mountA, "work.txt"), "r");
				try {
					const busy = await restoreSnapshot({
						cwd: wt.mountA,
						chain: "xfs",
						generation: first.generation,
						snapshots: wt.snapshots,
						agentDir: wt.agentDir,
						env: {},
					}).catch((error: unknown) => error);
					assert.notEqual((busy as { status?: string }).status, "restored");
				} finally {
					closeSync(reader);
				}
				const mountOptions = readFileSync("/proc/mounts", "utf8")
					.split("\n")
					.find((line) => line.split(" ")[1] === wt.mountA)
					?.split(" ")[3]
					?.split(",");
				assert.equal(mountOptions?.[0], "rw", "a restore that couldn't detach leaves the worktree writable");

				const rolledBack = await restoreSnapshot({
					cwd: wt.mountA,
					chain: "xfs",
					generation: first.generation,
					snapshots: wt.snapshots,
					agentDir: wt.agentDir,
					env: {},
				});
				assert.equal(rolledBack.status, "restored");
				assert.equal(readFileSync(join(wt.mountA, "work.txt"), "utf8"), "first\n");
			} finally {
				wt.unmountAll();
			}
		},
	);
});
