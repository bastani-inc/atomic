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
import type {
	SnapshotCheckpointContext,
	SnapshotMountController,
} from "../../packages/coding-agent/src/core/snapshots/types.js";

const tempDirs: string[] = [];

afterEach(() => {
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

function moveAll(from: string, to: string): void {
	for (const name of readdirSync(from)) renameSync(join(from, name), join(to, name));
}

/**
 * A worktree folder and a stand-in for the disk image mounted at it: mounting puts what the folder holds out of view
 * (as a real mount covers it) and shows the image's files there; detaching shows the folder's own files again. The
 * folder's own mode and the image's top folder's mode are kept apart, as with a real mount.
 */
function worktree() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-detach-window-")));
	tempDirs.push(root);
	const mountPoint = join(root, "wt");
	const image = join(root, "image");
	const covered = join(root, "covered");
	for (const dir of [mountPoint, image, covered]) mkdirSync(dir);
	let mounted = false;
	let bareMode = 0o755;
	const controller: SnapshotMountController = {
		async mount() {
			bareMode = statSync(mountPoint).mode & 0o777;
			chmodSync(mountPoint, 0o755);
			moveAll(mountPoint, covered);
			moveAll(image, mountPoint);
			mounted = true;
		},
		async unmount() {
			moveAll(mountPoint, image);
			moveAll(covered, mountPoint);
			chmodSync(mountPoint, bareMode);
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
	return { root, mountPoint, image, covered, controller, context, mount: () => controller.mount(context) };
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
			assert.deepEqual(readdirSync(w.covered), [], "nothing under the mount");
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
			assert.deepEqual(readdirSync(w.covered), [], "nothing under the mount");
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
			assert.deepEqual(readdirSync(w.covered), []);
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
			assert.deepEqual(readdirSync(w.covered), []);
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
			assert.deepEqual(readdirSync(w.covered), []);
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
