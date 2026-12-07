import assert from "node:assert/strict";
import {
	closeSync,
	copyFileSync,
	ftruncateSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeSync,
} from "node:fs";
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
import {
	canonicalWorktreePath,
	mountHelperSlotIn,
	resolveWorktreeStateDir,
	worktreeIdForMountPoint,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeBlock(path: string, offset: number, fill: number): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, Buffer.alloc(4096, fill), 0, 4096, offset);
	} finally {
		closeSync(fd);
	}
}

/** A folder reached through a symlinked parent (`link/work`) and through its real path (`real/work`). */
function aliasedFolder(): { readonly root: string; readonly viaLink: string; readonly viaReal: string } {
	const root = makeTempDir("atomic-identity-");
	mkdirSync(join(root, "real", "work"), { recursive: true });
	symlinkSync(join(root, "real"), join(root, "link"), "dir");
	return { root, viaLink: join(root, "link", "work"), viaReal: join(root, "real", "work") };
}

describe("one worktree per folder, whatever path reaches it", () => {
	test.skipIf(process.platform === "win32")(
		"a symlinked path and the real path of a folder share one worktree identity",
		async () => {
			const { root, viaLink, viaReal } = aliasedFolder();
			const imageDir = join(root, "images");

			const throughLink = await resolveWorktreeStateDir(imageDir, viaLink);
			const throughReal = await resolveWorktreeStateDir(imageDir, viaReal);

			assert.equal(throughLink.stateDir, throughReal.stateDir);
			assert.equal(
				await canonicalWorktreePath(join(viaLink, "not-created-yet")),
				join(realpathSync(viaReal), "not-created-yet"),
			);
		},
	);

	test.skipIf(process.platform === "win32")(
		"a worktree initialized through a symlinked path saves, and protects its unsaved changes, through its real path",
		async () => {
			const { root, viaLink, viaReal } = aliasedFolder();
			let mounted = false;
			const controller: SnapshotMountController = {
				async mount() {
					mounted = true;
				},
				async unmount() {
					mounted = false;
				},
				async checkpoint({ imagePath }) {
					const clonePath = `${imagePath}.checkpoint`;
					copyFileSync(imagePath, clonePath);
					return { clonePath, handle: clonePath };
				},
				async release({ handle }) {
					rmSync(handle as string, { force: true });
				},
				async isMounted() {
					return mounted;
				},
			};
			const storeDir = join(root, "store");
			mkdirSync(storeDir);
			const snapshots = {
				on: true,
				storage: pathToFileURL(storeDir).href,
				baseCacheDir: join(root, "bases"),
				imageDir: join(root, "images"),
				imageSizeBytes: 16 * 1024 * 1024,
				mountController: controller,
			};
			const sourceImagePath = join(root, "base.img");
			const fd = openSync(sourceImagePath, "w");
			writeSync(fd, Buffer.alloc(4096, 1), 0, 4096, 0);
			ftruncateSync(fd, 16 * 1024 * 1024);
			closeSync(fd);
			const prepared = await prepareSnapshotBase({ sourceImagePath, snapshots, env: {} });
			const init = await initSnapshotWorktree({
				cwd: viaLink,
				baseId: prepared.base.baseId,
				chain: "doc",
				snapshots,
				env: {},
			});
			writeBlock(init.imagePath, 4096 * 3, 0xaa);

			const saved = await saveSnapshot({ cwd: viaReal, chain: "doc", reason: "manual", snapshots, env: {} });

			assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
			writeBlock(init.imagePath, 4096 * 5, 0xbb);
			const restored = await restoreSnapshot({ cwd: viaReal, chain: "doc", snapshots, env: {} }).catch(
				(error: unknown) => error,
			);
			assert.ok(
				!(
					typeof restored === "object" &&
					restored !== null &&
					"status" in restored &&
					restored.status === "restored"
				),
				"a restore through the real path must not mount a second image over the folder",
			);
		},
	);

	test.skipIf(process.platform !== "win32")(
		"on Windows, drive-letter case, path case and the \\\\?\\ prefix name the same worktree",
		() => {
			const ids = ["c:\\Work\\Repo", "C:\\work\\repo", "\\\\?\\C:\\WORK\\REPO", "C:\\work\\repo\\"].map(
				worktreeIdForMountPoint,
			);

			assert.equal(new Set(ids).size, 1, ids.join(", "));
		},
	);

	test.skipIf(process.platform !== "darwin")("on macOS, /tmp and /private/tmp name the same worktree", async () => {
		const folder = mkdtempSync("/tmp/atomic-identity-");
		tempDirs.push(folder);
		const imageDir = join(folder, "images");

		const viaTmp = await resolveWorktreeStateDir(imageDir, join(folder, "work"));
		const viaPrivate = await resolveWorktreeStateDir(imageDir, join("/private", folder, "work"));

		assert.equal(viaTmp.worktreeId, viaPrivate.worktreeId);
	});
});

describe("how a worktree folder's spelling names it", () => {
	test("a mount helper's slot is named only by a folder directly in its slots folder whose name ends in .root", () => {
		const slots = join(tmpdir(), "atomic-slots");
		assert.equal(mountHelperSlotIn(slots, join(slots, "slot-1.root")), "slot-1");
		assert.equal(mountHelperSlotIn(slots, join(tmpdir(), "elsewhere", "slot-1.root")), undefined);
		assert.equal(mountHelperSlotIn(slots, join(slots, "inner", "slot-1.root")), undefined);
		assert.equal(mountHelperSlotIn(slots, join(slots, "slot-1-without-the-ending")), undefined);
		assert.equal(mountHelperSlotIn(slots, join(slots, "Slot_1.root")), undefined);
		assert.equal(mountHelperSlotIn(undefined, join(slots, "slot-1.root")), undefined);
	});

	test("Windows' \\\\?\\ prefix, before a drive or a network share, doesn't change which worktree a folder is, on any system", () => {
		assert.equal(worktreeIdForMountPoint("\\\\?\\C:\\Work\\Tree"), worktreeIdForMountPoint("C:\\Work\\Tree"));
		assert.equal(
			worktreeIdForMountPoint("\\\\?\\UNC\\server\\share\\tree"),
			worktreeIdForMountPoint("\\\\server\\share\\tree"),
		);
		assert.notEqual(
			worktreeIdForMountPoint("\\\\?\\UNC\\server\\share\\tree"),
			worktreeIdForMountPoint("\\\\?\\UNC\\server\\share\\other"),
		);
	});

	describe.skipIf(process.platform === "win32")(
		"as Windows and macOS spell a folder, seen from another system",
		() => {
			const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
			afterEach(() => {
				Object.defineProperty(process, "platform", platform);
			});
			const on = (os: NodeJS.Platform) => Object.defineProperty(process, "platform", { ...platform, value: os });

			test("a folder keeps the worktree ID earlier versions gave it: its path in upper case on Windows, decomposed and in upper case on macOS", () => {
				on("linux");
				assert.equal(worktreeIdForMountPoint("/Work/Tree"), "wt-9283b3cc83639a0f339c8be9");
				on("win32");
				assert.equal(worktreeIdForMountPoint("/Work/Tree"), "wt-3b0cc157d425f08015470c53");
				on("darwin");
				assert.equal(worktreeIdForMountPoint("/Work/Caf\u00e9"), "wt-6426becc757ca98217d622b2");
			});

			test("on Windows a folder's own name is kept as written, and only the folder above it is resolved", async () => {
				const real = realpathSync(makeTempDir("atomic-identity-"));
				mkdirSync(join(real, "target"));
				// A link where Windows would have a volume mounted: its own name names the worktree, not what it shows.
				symlinkSync(join(real, "target"), join(real, "link"));
				on("linux");
				assert.equal(await canonicalWorktreePath(join(real, "link")), join(real, "target"));
				on("win32");
				assert.equal(await canonicalWorktreePath(join(real, "link")), join(real, "link"));
			});
		},
	);

	test.skipIf(process.platform !== "win32")(
		"on Windows, letter case and the \\\\?\\ prefix don't change which worktree a folder is",
		async () => {
			const id = worktreeIdForMountPoint("C:\\Work\\Tree");
			assert.equal(worktreeIdForMountPoint("c:\\work\\tree"), id);
			assert.equal(worktreeIdForMountPoint("\\\\?\\C:\\Work\\Tree"), id);
			assert.equal(
				worktreeIdForMountPoint("\\\\?\\UNC\\server\\share\\tree"),
				worktreeIdForMountPoint("\\\\server\\share\\tree"),
			);
			assert.notEqual(worktreeIdForMountPoint("C:\\Work\\Other"), id);
			const parent = realpathSync.native(makeTempDir("atomic-identity-"));
			const missing = join(parent, "Not-Created-Yet");
			assert.equal(await canonicalWorktreePath(missing), missing);
			assert.equal(await canonicalWorktreePath(`\\\\?\\${missing}`), missing);
		},
	);

	test.skipIf(process.platform !== "darwin")(
		"on macOS, letter case and how an accented letter is composed don't change which worktree a folder is",
		() => {
			const id = worktreeIdForMountPoint("/Work/Caf\u00e9");
			assert.equal(worktreeIdForMountPoint("/work/cafe\u0301"), id);
			assert.equal(worktreeIdForMountPoint("/WORK/CAF\u00c9"), id);
			assert.notEqual(worktreeIdForMountPoint("/work/cafe"), id);
		},
	);
});
