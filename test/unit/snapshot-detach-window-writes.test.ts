import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	createDefaultMountController,
	prepareMountFolder,
	withQuiescedImage,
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
		"what was written anyway ends up in the worktree once it is mounted again, not under the mount",
		async () => {
			const w = worktree();
			mkdirSync(join(w.image, "src"));
			writeFileSync(join(w.image, "src", "kept.ts"), "old");
			await w.mount();

			const outcome = await saveDetaching(w, () => {
				writeAsRoot(w.mountPoint, "new.txt", "written while detached");
			});

			assert.equal(readFileSync(join(w.mountPoint, "new.txt"), "utf8"), "written while detached");
			assert.equal(readFileSync(join(w.mountPoint, "src", "kept.ts"), "utf8"), "old");
			assert.deepEqual(w.hidden(), [], "nothing under the mount");
			assert.deepEqual(outcome.writtenWhileDetached, { moved: 1 });
			assert.deepEqual(
				readdirSync(w.root).filter((name) => name.includes("written-while-detached")),
				[],
				"nothing left next to the worktree",
			);
		},
	);

	test.runIf(posix)(
		"a file where the worktree has a folder, or one older than the worktree's, stays next to it and is reported",
		async () => {
			const w = worktree();
			mkdirSync(join(w.image, "build"));
			writeFileSync(join(w.image, "notes.md"), "newer in the worktree");
			await w.mount();

			const outcome = await saveDetaching(w, () => {
				writeAsRoot(w.mountPoint, "build", "a file where the worktree has a folder");
				writeAsRoot(w.mountPoint, "notes.md", "older");
				utimesSync(join(w.mountPoint, "notes.md"), new Date(0), new Date(0));
				writeAsRoot(w.mountPoint, "fresh.txt", "new");
			});

			assert.equal(outcome.writtenWhileDetached?.moved, 1);
			const keptIn = outcome.writtenWhileDetached?.keptIn;
			assert.ok(keptIn, "reported");
			assert.deepEqual([...keptIn.entries].sort(), ["build", "notes.md"]);
			assert.equal(readFileSync(join(keptIn.folder, "build"), "utf8"), "a file where the worktree has a folder");
			assert.equal(readFileSync(join(keptIn.folder, "notes.md"), "utf8"), "older");
			assert.ok(statSync(join(w.mountPoint, "build")).isDirectory(), "the worktree's folder stays a folder");
			assert.equal(readFileSync(join(w.mountPoint, "notes.md"), "utf8"), "newer in the worktree");
			assert.equal(readFileSync(join(w.mountPoint, "fresh.txt"), "utf8"), "new");
			assert.deepEqual(w.hidden(), [], "nothing under the mount");
		},
	);

	test.runIf(posix)(
		"files written into a folder the worktree has, or into a new folder, are merged into it",
		async () => {
			const w = worktree();
			mkdirSync(join(w.image, "src"));
			writeFileSync(join(w.image, "src", "old.ts"), "unchanged");
			await w.mount();
			const outcome = await saveDetaching(w, () => {
				const mode = statSync(w.mountPoint).mode & 0o777;
				chmodSync(w.mountPoint, 0o700);
				mkdirSync(join(w.mountPoint, "src"));
				writeFileSync(join(w.mountPoint, "src", "new.ts"), "export {}");
				mkdirSync(join(w.mountPoint, "docs", "guide"), { recursive: true });
				writeFileSync(join(w.mountPoint, "docs", "guide", "a.md"), "# A");
				chmodSync(w.mountPoint, mode);
			});
			assert.equal(readFileSync(join(w.mountPoint, "src", "new.ts"), "utf8"), "export {}");
			assert.equal(readFileSync(join(w.mountPoint, "src", "old.ts"), "utf8"), "unchanged");
			assert.equal(readFileSync(join(w.mountPoint, "docs", "guide", "a.md"), "utf8"), "# A");
			assert.equal(outcome.writtenWhileDetached?.keptIn, undefined);
			assert.deepEqual(w.hidden(), []);
		},
	);

	test.runIf(posix)(
		"a newer file replaces a link in the worktree instead of writing where the link points",
		async () => {
			const w = worktree();
			const outside = join(w.root, "outside.txt");
			writeFileSync(outside, "not the worktree's");
			symlinkSync(outside, join(w.image, "config.json"));
			await w.mount();
			await saveDetaching(w, () => writeAsRoot(w.mountPoint, "config.json", "{}"));
			assert.ok(lstatSync(join(w.mountPoint, "config.json")).isFile());
			assert.equal(readFileSync(join(w.mountPoint, "config.json"), "utf8"), "{}");
			assert.equal(readFileSync(outside, "utf8"), "not the worktree's");
		},
	);

	test.runIf(posix && !asRoot)(
		"a file the save can't read stays next to the worktree and is reported; the save goes on",
		async () => {
			const w = worktree();
			await w.mount();
			const outcome = await saveDetaching(w, () => {
				writeAsRoot(w.mountPoint, "secret.key", "root's");
				chmodSync(join(w.mountPoint, "secret.key"), 0o000);
				writeAsRoot(w.mountPoint, "readable.txt", "yes");
			});
			assert.equal(outcome.liveStillMounted, true);
			assert.equal(readFileSync(join(w.mountPoint, "readable.txt"), "utf8"), "yes");
			assert.deepEqual(outcome.writtenWhileDetached?.keptIn?.entries, ["secret.key"]);
			assert.ok(existsSync(join(outcome.writtenWhileDetached.keptIn.folder, "secret.key")));
			assert.deepEqual(w.hidden(), []);
		},
	);

	test.runIf(posix)(
		"a save that fails after the detach still moves what was written meanwhile in, and says so",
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
					error.message.includes("1 entry was moved into the worktree once it was mounted again"),
			);
			assert.equal(readFileSync(join(w.mountPoint, "late.txt"), "utf8"), "written while detached");
			assert.deepEqual(w.hidden(), []);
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

	test.runIf(posix && !asRoot)(
		"a newer file the save can't read leaves the worktree's own file in place and stays in the side folder",
		async () => {
			const w = worktree();
			writeFileSync(join(w.image, "notes.md"), "the worktree's own");
			utimesSync(join(w.image, "notes.md"), new Date(0), new Date(0));
			await w.mount();
			const outcome = await saveDetaching(w, () => {
				writeAsRoot(w.mountPoint, "notes.md", "newer, but unreadable");
				chmodSync(join(w.mountPoint, "notes.md"), 0o000);
			});
			assert.equal(readFileSync(join(w.mountPoint, "notes.md"), "utf8"), "the worktree's own");
			assert.deepEqual(readdirSync(w.mountPoint), ["notes.md"], "no half-copied file left in the worktree");
			assert.deepEqual(outcome.writtenWhileDetached?.keptIn?.entries, ["notes.md"]);
			assert.deepEqual(w.hidden(), []);
		},
	);

	test("a release save that fails to publish after the detach moves what was written meanwhile in, and says so", async () => {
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
		assert.match(failed.error.message, /1 entry was moved into the worktree once it was mounted again/u);
		assert.equal(readFileSync(join(mountPoint, "late.txt"), "utf8"), "written while detached");
		assert.deepEqual(readdirSync(`${mountPoint}.under`), [], "nothing under the mount");
	});

	test.runIf(process.platform === "linux")(
		"on Linux, a write that lands just before the image is mounted again is moved in too",
		async () => {
			const w = worktree({
				beforeMount: (mount) => {
					if (mount === 2) writeAsRoot(w.mountPoint, "just-in-time.txt", "written as the mount began");
				},
			});
			await w.mount();
			const outcome = await saveDetaching(w, () => {});
			assert.equal(readFileSync(join(w.mountPoint, "just-in-time.txt"), "utf8"), "written as the mount began");
			assert.deepEqual(w.hidden(), [], "nothing under the mount");
			assert.deepEqual(outcome.writtenWhileDetached, { moved: 1 });
		},
	);

	test.runIf(process.platform === "linux")(
		"the same name written again on a later look is kept under its own folder, never over the first one",
		async () => {
			const w = worktree({
				beforeMount: (mount) => {
					if (mount !== 2) return;
					writeAsRoot(w.mountPoint, "notes.md", "second, with an older time");
					utimesSync(join(w.mountPoint, "notes.md"), new Date(0), new Date(0));
				},
			});
			await w.mount();
			const outcome = await saveDetaching(w, () => writeAsRoot(w.mountPoint, "notes.md", "first"));

			assert.equal(readFileSync(join(w.mountPoint, "notes.md"), "utf8"), "first");
			const keptIn = outcome.writtenWhileDetached?.keptIn;
			assert.ok(keptIn, "the second copy is reported");
			assert.deepEqual(keptIn.entries, ["2/notes.md"]);
			assert.equal(readFileSync(join(keptIn.folder, "2", "notes.md"), "utf8"), "second, with an older time");
			assert.equal(statSync(keptIn.folder).mode & 0o777, 0o700, "only this user can use the side folder");
			assert.deepEqual(w.hidden(), []);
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
