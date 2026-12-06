import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	createDefaultMountController,
	prepareMountFolder,
	withQuiescedImage,
	writtenWhileDetachedNotice,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import { initSnapshotWorktree, saveSnapshotInternal } from "../../packages/coding-agent/src/core/snapshots/index.js";
import type {
	SnapshotCheckpointContext,
	SnapshotMountController,
} from "../../packages/coding-agent/src/core/snapshots/types.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

const tempDirs: string[] = [];

afterEach(() => {
	removeSnapshotSandboxes();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		chmodAll(dir);
		rmSync(dir, { recursive: true, force: true });
	}
});

/** Makes every folder under `dir` writable again so the test can remove it. */
function chmodAll(dir: string): void {
	if (!existsSync(dir)) return;
	chmodSync(dir, 0o700);
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) chmodAll(path);
	}
}

/**
 * A worktree folder and a stand-in for the disk image mounted at it. Mounting puts the folder's own directory out of
 * view (as a real mount covers it) and shows the image's top folder at its path instead; detaching shows the folder's
 * own directory again. Like a real mount, the path shows a different directory (another inode, with its own mode)
 * while mounted.
 */
function worktree(options: { readonly beforeMount?: (mount: number) => void } = {}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-detach-window-")));
	tempDirs.push(root);
	const mountPoint = join(root, "wt");
	const image = join(root, "image");
	const covered = join(root, "covered");
	for (const dir of [mountPoint, image]) mkdirSync(dir);
	let mounted = false;
	let mounts = 0;
	const controller: SnapshotMountController = {
		async mount() {
			options.beforeMount?.(++mounts);
			renameSync(mountPoint, covered);
			renameSync(image, mountPoint);
			mounted = true;
		},
		async unmount() {
			renameSync(mountPoint, image);
			renameSync(covered, mountPoint);
			mounted = false;
		},
		isMounted: async () => mounted,
	};
	const context: SnapshotCheckpointContext = {
		imagePath: join(root, "worktree.img"),
		mountPoint,
		format: "xfs-raw",
		chain: "c",
		generation: 2,
		baseId: "b",
	};
	writeFileSync(context.imagePath, "image");
	/** What the folder holds under the mount, where nobody sees it while the image is mounted. */
	const hidden = () => (mounted ? readdirSync(covered) : []);
	return { root, mountPoint, image, hidden, controller, context, mount: () => controller.mount(context) };
}

/**
 * `inner`, with mounts that cover the folder as a real mount does: mounting moves the folder's own directory aside
 * and shows the image's top folder (kept beside it while detached) at its path.
 */
function coveringMounts(inner: SnapshotMountController): SnapshotMountController {
	const under = (mountPoint: string) => `${mountPoint}.under`;
	const top = (mountPoint: string) => `${mountPoint}.top`;
	return {
		...inner,
		async mount(context) {
			await inner.mount(context);
			mkdirSync(top(context.mountPoint), { recursive: true });
			renameSync(context.mountPoint, under(context.mountPoint));
			renameSync(top(context.mountPoint), context.mountPoint);
		},
		async unmount(context) {
			const result = await inner.unmount(context);
			renameSync(context.mountPoint, top(context.mountPoint));
			renameSync(under(context.mountPoint), context.mountPoint);
			return result;
		},
	};
}

/** A save that detaches the worktree, diffs it (running `whileDetached` meanwhile) and mounts it again. */
function saveDetaching(w: ReturnType<typeof worktree>, whileDetached: () => void) {
	return withQuiescedImage(w.controller, w.context, { releaseMount: false, keepMountedAfterSave: true }, async () => {
		whileDetached();
		return 1;
	});
}

/** A write that ignores the folder's mode, as a program running as root does. */
function writeAsRoot(folder: string, name: string, text: string): void {
	const mode = statSync(folder).mode & 0o777;
	chmodSync(folder, 0o700);
	writeFileSync(join(folder, name), text);
	chmodSync(folder, mode);
}

const posix = process.platform !== "win32";
const asRoot = typeof process.getuid === "function" && process.getuid() === 0;

/** The new folder next to the worktree that keeps what a save took out, checked to be only this user's. */
function sideFolderOf(w: { readonly root: string }, folder: string | undefined): string {
	assert.ok(folder, "the save names the folder it kept the entries in");
	assert.ok(folder.startsWith(join(w.root, ".wt.written-while-detached-")), folder);
	const top = join(w.root, folder.slice(w.root.length + 1).split("/")[0]!);
	assert.equal(statSync(top).mode & 0o777, 0o700, "only this user can open the folder");
	return folder;
}

/** A folder the owner can't move to another folder (it can't be written), holding a file nobody can read, or one they can. */
function writeUnmovable(folder: string, name: string, options: { readonly readable?: boolean } = {}): void {
	const mode = statSync(folder).mode & 0o777;
	chmodSync(folder, 0o700);
	mkdirSync(join(folder, name));
	writeFileSync(join(folder, name, "key"), "secret");
	if (!options.readable) chmodSync(join(folder, name, "key"), 0o000);
	chmodSync(join(folder, name), 0o500);
	chmodSync(folder, mode);
}

describe("files written into a worktree's folder while a save has its image detached", () => {
	test.runIf(posix && !asRoot)(
		"a worktree folder Atomic's own controller mounts at refuses new files while nothing is mounted there",
		async () => {
			const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-detach-window-")));
			tempDirs.push(root);
			const own = join(root, "own");
			await prepareMountFolder(createDefaultMountController("linux"), own);
			assert.equal(statSync(own).mode & 0o777, 0o500);
			assert.throws(() => writeFileSync(join(own, "during.txt"), "lost?"), { code: "EACCES" });

			// Another controller's mount may not cover the folder: its folder keeps its mode.
			const other = join(root, "other");
			await prepareMountFolder(worktree().controller, other);
			assert.equal(statSync(other).mode & 0o777, 0o777 & ~process.umask());
		},
	);

	test.runIf(posix)(
		"what was written anyway is kept in a new folder next to the worktree, and the worktree stays as it was",
		async () => {
			const w = worktree();
			mkdirSync(join(w.image, "src"));
			writeFileSync(join(w.image, "src", "kept.ts"), "old");
			await w.mount();

			const outcome = await saveDetaching(w, () => {
				writeAsRoot(w.mountPoint, "new.txt", "written while detached");
			});

			const folder = sideFolderOf(w, outcome.writtenWhileDetached?.keptIn?.folder);
			assert.deepEqual(outcome.writtenWhileDetached, { keptIn: { folder, entries: ["new.txt"] } });
			assert.equal(readFileSync(join(folder, "new.txt"), "utf8"), "written while detached");
			assert.deepEqual(readdirSync(w.mountPoint), ["src"], "nothing is put into the worktree");
			assert.equal(readFileSync(join(w.mountPoint, "src", "kept.ts"), "utf8"), "old");
			assert.deepEqual(w.hidden(), [], "nothing under the mount");
			assert.equal(
				writtenWhileDetachedNotice(outcome.writtenWhileDetached!, "linux"),
				"Files were written into the worktree's folder while the save had the worktree detached, where mounting it again would have hidden them. " +
					`They are kept in "${folder}", not in the worktree, so saves don't include them: new.txt. ` +
					`Look at them with \`ls -la ${folder}\`, and move what you want to keep into the worktree.`,
			);
		},
	);

	test.runIf(posix)(
		"entries named like the worktree's own, and files the save can't read, are kept beside it too",
		async () => {
			const w = worktree();
			mkdirSync(join(w.image, "build"));
			writeFileSync(join(w.image, "notes.md"), "the worktree's own");
			await w.mount();

			const outcome = await saveDetaching(w, () => {
				writeAsRoot(w.mountPoint, "build", "a file where the worktree has a folder");
				writeAsRoot(w.mountPoint, "notes.md", "newer, written while detached");
				writeAsRoot(w.mountPoint, "secret.key", "unreadable");
				chmodSync(join(w.mountPoint, "secret.key"), 0o000);
			});

			const folder = sideFolderOf(w, outcome.writtenWhileDetached?.keptIn?.folder);
			assert.deepEqual([...(outcome.writtenWhileDetached?.keptIn?.entries ?? [])].sort(), [
				"build",
				"notes.md",
				"secret.key",
			]);
			assert.equal(readFileSync(join(folder, "notes.md"), "utf8"), "newer, written while detached");
			assert.ok(statSync(join(w.mountPoint, "build")).isDirectory(), "the worktree's folder stays a folder");
			assert.equal(readFileSync(join(w.mountPoint, "notes.md"), "utf8"), "the worktree's own");
			assert.equal(outcome.writtenWhileDetached?.leftUnderMount, undefined);
			assert.deepEqual(w.hidden(), []);
		},
	);

	test.runIf(posix && !asRoot)(
		"an entry the save can't take out is named as hidden under the worktree, with how to reach it",
		async () => {
			const w = worktree();
			await w.mount();
			const outcome = await saveDetaching(w, () => {
				writeUnmovable(w.mountPoint, "locked");
				writeUnmovable(w.mountPoint, "copied", { readable: true });
				writeAsRoot(w.mountPoint, "plain.txt", "movable");
			});

			assert.deepEqual(outcome.writtenWhileDetached?.leftUnderMount, {
				folder: w.mountPoint,
				entries: ["copied", "locked"],
			});
			assert.deepEqual(w.hidden().sort(), ["copied", "locked"], "they are under the mount, as the report says");
			const folder = sideFolderOf(w, outcome.writtenWhileDetached?.keptIn?.folder);
			assert.equal(readFileSync(join(folder, "plain.txt"), "utf8"), "movable");
			assert.equal(readFileSync(join(folder, "copied", "key"), "utf8"), "secret", "a copy of what it could read");
			const notice = writtenWhileDetachedNotice(outcome.writtenWhileDetached!, "linux");
			assert.ok(
				notice.endsWith(
					`These couldn't be taken out and are hidden under the worktree at "${w.mountPoint}": copied, locked. ` +
						`To reach them, leave the worktree, unmount it (\`sudo umount ${w.mountPoint}\`), move them out of "${w.mountPoint}", ` +
						`then mount it again with \`cd ${w.root} && atomic snapshots restore --into ${w.mountPoint}\`.`,
				),
				notice,
			);
		},
	);

	test("a controller whose mount doesn't cover the folder keeps the worktree's files where they are", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-detach-window-")));
		tempDirs.push(root);
		const mountPoint = join(root, "wt");
		mkdirSync(mountPoint);
		writeFileSync(join(mountPoint, "notes.txt"), "the worktree's own file");
		const inode = statSync(join(mountPoint, "notes.txt")).ino;
		let mounted = true;
		const inPlace: SnapshotMountController = {
			async mount() {
				mounted = true;
			},
			async unmount() {
				mounted = false;
			},
			isMounted: async () => mounted,
		};
		const context: SnapshotCheckpointContext = {
			imagePath: join(root, "worktree.img"),
			mountPoint,
			format: "xfs-raw",
			chain: "c",
			generation: 2,
			baseId: "b",
		};
		writeFileSync(context.imagePath, "image");

		const outcome = await withQuiescedImage(
			inPlace,
			context,
			{ releaseMount: false, keepMountedAfterSave: true },
			async () => 1,
		);

		assert.equal(outcome.writtenWhileDetached, undefined);
		assert.equal(statSync(join(mountPoint, "notes.txt")).ino, inode, "the file was not moved");
		assert.deepEqual(readdirSync(root).sort(), ["worktree.img", "wt"]);
	});

	test.runIf(posix)(
		"a save that fails after the detach still keeps what was written meanwhile, and says so",
		async () => {
			const w = worktree();
			await w.mount();
			await assert.rejects(
				withQuiescedImage(
					w.controller,
					w.context,
					{ releaseMount: false, keepMountedAfterSave: true },
					async () => {
						writeAsRoot(w.mountPoint, "late.txt", "written while detached");
						throw new Error("upload failed");
					},
				),
				(error: Error) =>
					error.message.startsWith("upload failed") &&
					/They are kept in ".*\.wt\.written-while-detached-[^"]*", not in the worktree, so saves don't include them: late\.txt\./u.test(
						error.message,
					),
			);
			assert.deepEqual(readdirSync(w.mountPoint), [], "nothing is put into the worktree");
			assert.deepEqual(w.hidden(), []);
		},
	);

	test.runIf(posix)(
		"when mounting the worktree again fails, the failure says where what was written meanwhile is",
		async () => {
			const w = worktree({
				beforeMount: (mount) => {
					if (mount === 2) throw new Error("the volume is busy");
				},
			});
			await w.mount();
			await assert.rejects(
				saveDetaching(w, () => writeAsRoot(w.mountPoint, "late.txt", "written while detached")),
				(error: Error) =>
					/Atomic compared the worktree with its last save, but its image .* didn't come back at .* \(mounting it failed: the volume is busy\)\. Every change is still in the image\. Files were written into the worktree's folder while the save had the worktree detached, .* They are kept in ".*\.wt\.written-while-detached-[^"]*", not in the worktree, so saves don't include them: late\.txt\./su.test(
						error.message,
					),
			);
		},
	);

	test("a release save that fails to publish after the detach keeps what was written meanwhile, and says so", async () => {
		const sandbox = createSnapshotSandbox("atomic-detach-window-");
		const controller = coveringMounts(createMockMount({ withoutCheckpoint: true }).controller);
		const common = { snapshots: snapshotSettings(sandbox, controller), agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareTestBase(sandbox, controller);
		const mountPoint = sandbox.mount("a");
		const init = await initSnapshotWorktree({ cwd: mountPoint, baseId: prepared.base.baseId, chain: "c", ...common });
		writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);

		const failed = await saveSnapshotInternal({
			cwd: mountPoint,
			chain: "c",
			reason: "release",
			onBeforeManifestPut: () => {
				writeFileSync(join(mountPoint, "late.txt"), "written while detached");
				throw new Error("storage went away");
			},
			...common,
		});

		assert.equal(failed.saved, false);
		if (failed.saved) throw new Error("unreachable");
		assert.match(failed.error.message, /^storage went away/u);
		const kept = /They are kept in "([^"]*)", not in the worktree, so saves don't include them: late\.txt\./u.exec(
			failed.error.message,
		);
		assert.ok(kept, failed.error.message);
		assert.equal(readFileSync(join(kept[1]!, "late.txt"), "utf8"), "written while detached");
		assert.equal(existsSync(join(mountPoint, "late.txt")), false, "nothing is put into the worktree");
		assert.deepEqual(readdirSync(`${mountPoint}.under`), [], "nothing under the mount");
	});

	test.runIf(process.platform === "linux")(
		"on Linux, a write that lands just before the image is mounted again is kept too",
		async () => {
			const w = worktree({
				beforeMount: (mount) => {
					if (mount === 2) writeAsRoot(w.mountPoint, "just-in-time.txt", "written as the mount began");
				},
			});
			await w.mount();
			const outcome = await saveDetaching(w, () => {});
			const folder = sideFolderOf(w, outcome.writtenWhileDetached?.keptIn?.folder);
			assert.deepEqual(outcome.writtenWhileDetached?.keptIn?.entries, ["just-in-time.txt"]);
			assert.equal(readFileSync(join(folder, "just-in-time.txt"), "utf8"), "written as the mount began");
			assert.deepEqual(w.hidden(), [], "nothing under the mount");
		},
	);

	test.runIf(process.platform === "linux")(
		"the same name written again on a later look is kept in its own subfolder, never over the first one",
		async () => {
			const w = worktree({
				beforeMount: (mount) => {
					if (mount === 2) writeAsRoot(w.mountPoint, "notes.md", "second");
				},
			});
			await w.mount();
			const outcome = await saveDetaching(w, () => writeAsRoot(w.mountPoint, "notes.md", "first"));

			const folder = sideFolderOf(w, outcome.writtenWhileDetached?.keptIn?.folder);
			assert.deepEqual(outcome.writtenWhileDetached?.keptIn?.entries, ["1/notes.md", "2/notes.md"]);
			assert.equal(readFileSync(join(folder, "1", "notes.md"), "utf8"), "first");
			assert.equal(readFileSync(join(folder, "2", "notes.md"), "utf8"), "second");
			assert.equal(existsSync(join(w.mountPoint, "notes.md")), false);
			assert.deepEqual(w.hidden(), []);
		},
	);

	test.runIf(process.platform === "linux" && !asRoot)(
		"on Linux, an entry that lands just before the mount and can't be taken out is named, with how to reach it",
		async () => {
			const w = worktree({
				beforeMount: (mount) => {
					if (mount === 2) writeUnmovable(w.mountPoint, "locked");
				},
			});
			await w.mount();
			const outcome = await saveDetaching(w, () => {});
			assert.deepEqual(outcome.writtenWhileDetached?.leftUnderMount, { folder: w.mountPoint, entries: ["locked"] });
			assert.deepEqual(w.hidden(), ["locked"]);
			assert.match(
				writtenWhileDetachedNotice(outcome.writtenWhileDetached!, "linux"),
				/hidden under the worktree at ".*": locked\. To reach them, leave the worktree, unmount it/u,
			);
		},
	);

	test.runIf(process.platform === "win32")(
		"on Windows, a folder that isn't empty when the worktree is mounted again gets a plain error, not Windows' own output",
		async () => {
			const w = worktree({
				beforeMount: (mount) => {
					if (mount !== 2) return;
					writeFileSync(join(w.mountPoint, "late.txt"), "written as the mount began");
					throw new Error(
						"Add-PartitionAccessPath : The requested access path is already in use.\r\nActivity ID: {82795455-3d3b-4a75-8592-a50fb6642b42}\r\nAt line:1 char:1\r\n    + CategoryInfo          : NotSpecified",
					);
				},
			});
			await w.mount();
			await assert.rejects(
				saveDetaching(w, () => {}),
				(error: Error) => {
					assert.equal(
						error.message,
						`Nothing was saved. Something wrote into "${w.mountPoint}" while the save had the worktree detached, so Windows won't mount the worktree there. ` +
							`These are in "${w.mountPoint}": late.txt. Stop the program writing into "${w.mountPoint}", move everything in it aside, ` +
							`then run \`atomic snapshots restore --chain c --into ${w.mountPoint}\`. The worktree image still holds every change.`,
					);
					return true;
				},
			);
		},
	);

	test.runIf(process.platform === "linux" && !asRoot)(
		"on Linux, a save that can't list the folder under the mount says it couldn't check it",
		async () => {
			const w = worktree({
				beforeMount: (mount) => {
					if (mount === 2) chmodSync(w.mountPoint, 0o000);
				},
			});
			await w.mount();
			const outcome = await saveDetaching(w, () => {});
			assert.equal(outcome.writtenWhileDetached?.unchecked?.folder, w.mountPoint);
			assert.match(outcome.writtenWhileDetached?.unchecked?.reason ?? "", /^EACCES: permission denied/u);
			assert.equal(outcome.writtenWhileDetached?.keptIn, undefined);
		},
	);

	test("a controller that can't say whether the image is mounted touches nothing in the folder", async () => {
		const w = worktree();
		await w.mount();
		const { isMounted: _, ...blind } = w.controller;
		const outcome = await withQuiescedImage(
			blind,
			w.context,
			{ releaseMount: false, keepMountedAfterSave: true },
			async () => 1,
		);
		assert.equal(outcome.writtenWhileDetached, undefined);
	});
});
