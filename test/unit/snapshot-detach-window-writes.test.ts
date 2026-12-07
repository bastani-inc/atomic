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
import { afterEach, describe, test, vi } from "vitest";
import {
	createDefaultMountController,
	prepareMountFolder,
	withQuiescedImage,
	writtenWhileDetachedNotice,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	initSnapshotWorktree,
	isSnapshotError,
	saveSnapshotInternal,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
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

/**
 * While `folder` is set, `listed` runs each time Atomic lists that folder, before it is listed: it can write into it,
 * as a program that keeps writing does, or throw, as a listing that fails.
 */
const listing = vi.hoisted(() => ({
	folder: undefined as string | undefined,
	listed: undefined as ((count: number) => void) | undefined,
	reverse: false,
	count: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const readdir = (async (path: Parameters<typeof actual.readdir>[0], ...rest: unknown[]) => {
		if (listing.folder !== undefined && String(path) === listing.folder) listing.listed?.(++listing.count);
		const entries = await (actual.readdir as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
		if (
			listing.reverse &&
			listing.folder !== undefined &&
			String(path) === listing.folder &&
			Array.isArray(entries)
		) {
			return [...entries].sort().reverse();
		}
		return entries;
	}) as typeof actual.readdir;
	return { ...actual, readdir };
});

const tempDirs: string[] = [];

afterEach(() => {
	listing.folder = undefined;
	listing.listed = undefined;
	listing.reverse = false;
	listing.count = 0;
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

	test.runIf(posix)(
		"entries are taken out without changing the mode of the folder under the mount, kept in a folder only this user can open, and listed in the same order on every system",
		async () => {
			const w = worktree();
			await w.mount();
			chmodSync(join(w.root, "covered"), 0o550);

			const outcome = await saveDetaching(w, () => {
				// Sorted by bytes, as the system lists them, the last two would come the other way round.
				for (const name of ["m.txt", "a.txt", "\u{1F600}.txt", "\uFF21.txt"]) writeAsRoot(w.mountPoint, name, name);
			});

			const folder = sideFolderOf(w, outcome.writtenWhileDetached?.keptIn?.folder);
			assert.deepEqual(outcome.writtenWhileDetached?.keptIn?.entries, [
				"a.txt",
				"m.txt",
				"\u{1F600}.txt",
				"\uFF21.txt",
			]);
			assert.equal(statSync(folder).mode & 0o777, 0o700, "the look's own folder is only this user's too");
			assert.equal(
				statSync(join(w.root, "covered")).mode & 0o777,
				0o550,
				"the folder under the mount keeps its mode",
			);
		},
	);

	test.runIf(process.platform === "linux" && !asRoot)(
		"entries written while detached that can't be taken out are named in the same order whatever order the file system lists them",
		async () => {
			const w = worktree();
			await w.mount();
			listing.folder = w.mountPoint;
			listing.reverse = true;
			const outcome = await saveDetaching(w, () => {
				writeUnmovable(w.mountPoint, "\uFF21-locked", { readable: true });
				writeUnmovable(w.mountPoint, "\u{1F600}-locked", { readable: true });
			});
			assert.deepEqual(outcome.writtenWhileDetached?.leftUnderMount, {
				folder: w.mountPoint,
				entries: ["\u{1F600}-locked", "\uFF21-locked"],
			});
		},
	);

	test.runIf(process.platform === "linux" && !asRoot)(
		"entries written just before the mount that can't be taken out are named in the same order on every system",
		async () => {
			const w = worktree({
				beforeMount: (mount) => {
					if (mount !== 2) return;
					writeUnmovable(w.mountPoint, "\uFF21-locked", { readable: true });
					writeUnmovable(w.mountPoint, "\u{1F600}-locked", { readable: true });
				},
			});
			await w.mount();
			const outcome = await saveDetaching(w, () => {});
			assert.deepEqual(outcome.writtenWhileDetached?.leftUnderMount, {
				folder: w.mountPoint,
				entries: ["\u{1F600}-locked", "\uFF21-locked"],
			});
		},
	);

	test.runIf(posix)(
		"a release save whose image can't be flushed after the detach mounts the worktree again and keeps what was written meanwhile",
		async () => {
			const w = worktree();
			await w.mount();
			const controller: SnapshotMountController = {
				...w.controller,
				async unmount(context) {
					await w.controller.unmount(context);
					writeAsRoot(w.mountPoint, "stray.txt", "written while detached");
					rmSync(w.context.imagePath);
				},
			};

			const error = await withQuiescedImage(
				controller,
				w.context,
				{ releaseMount: true, keepMountedAfterSave: false },
				async () => 1,
			).then(
				() => assert.fail("the save went through"),
				(e: unknown) => e as Error,
			);

			assert.match(error.message, /^Could not flush "/u);
			assert.match(error.message, /not in the worktree, so saves don't include them: stray\.txt\./u);
			assert.deepEqual(w.hidden(), [], "nothing under the mount");
		},
	);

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
		"elsewhere, where a folder can't be listed through a handle once something is mounted over it, Atomic doesn't try",
		async () => {
			const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
			const w = worktree({
				beforeMount: (mount) => {
					if (mount === 2) writeAsRoot(w.mountPoint, "just-in-time.txt", "written as the mount began");
				},
			});
			await w.mount();
			Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
			try {
				const outcome = await saveDetaching(w, () => {});
				assert.equal(outcome.writtenWhileDetached, undefined);
			} finally {
				Object.defineProperty(process, "platform", platform);
			}
			assert.deepEqual(w.hidden(), ["just-in-time.txt"], "it stays under the mount, as macOS leaves it");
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

	describe("a folder Windows won't mount the worktree over", () => {
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		afterEach(() => {
			Object.defineProperty(process, "platform", platform);
		});

		/**
		 * The refusal of a save on Windows whose mount, once the save is done, finds `late` written into the folder and is
		 * refused; `whileDetached` writes into the folder during the save, what Atomic takes out before mounting.
		 */
		async function refusal(late: readonly string[], whileDetached: string[]) {
			const w = worktree({
				beforeMount: (mount) => {
					if (mount !== 2) return;
					for (const name of late) writeFileSync(join(w.mountPoint, name), "written as the mount began");
					throw new Error("Add-PartitionAccessPath : The requested access path is already in use.");
				},
			});
			await w.mount();
			Object.defineProperty(process, "platform", { ...platform, value: "win32" });
			const error = await saveDetaching(w, () => {
				for (const name of whileDetached) {
					if (posix) writeAsRoot(w.mountPoint, name, "written while detached");
					else writeFileSync(join(w.mountPoint, name), "written while detached");
				}
			}).then(
				() => assert.fail("the save went through"),
				(e: unknown) => e,
			);
			Object.defineProperty(process, "platform", platform);
			assert.ok(isSnapshotError(error), String(error));
			assert.equal(error.code, "not-mounted");
			assert.equal(error.retryable, false);
			// Its cause is the refusal itself, also not something to retry.
			const cause = error.cause;
			assert.ok(isSnapshotError(cause) && cause.code === "not-mounted" && !cause.retryable, String(cause));
			return { w, message: error.message };
		}

		const late = ["f1.txt", "f2.txt", "f3.txt", "f4.txt", "f5.txt", "f6.txt", "f7.txt"];

		test("names the first five entries in it and how many more, and where Atomic kept what it took out", async () => {
			const { w, message } = await refusal(late, ["new.txt"]);
			const kept = readdirSync(w.root).find((name) => name.startsWith(".wt.written-while-detached-"));
			assert.ok(kept, "what was written while detached is kept beside the worktree");
			assert.equal(
				message,
				`Nothing was saved. Something wrote into "${w.mountPoint}" while the save had the worktree detached, so Windows won't mount the worktree there. ` +
					`Atomic kept what it found in "${join(w.root, kept, "1")}"; these are still in "${w.mountPoint}": f1.txt, f2.txt, f3.txt, f4.txt, f5.txt, and 2 more. ` +
					`Stop the program writing into "${w.mountPoint}", move everything in it aside, then run \`atomic snapshots restore --chain c --into ${w.mountPoint}\`. ` +
					"The worktree image still holds every change.",
			);
		});

		test("names all of five entries, when the save took nothing out", async () => {
			const { w, message } = await refusal(late.slice(0, 5), []);
			assert.ok(
				message.includes(
					`so Windows won't mount the worktree there. These are in "${w.mountPoint}": f1.txt, f2.txt, f3.txt, f4.txt, f5.txt. Stop the program`,
				),
				message,
			);
		});

		test("names what is in the folder in the same order on every system", async () => {
			// Sorted by bytes, as the system lists them, the two would come the other way round.
			const { w, message } = await refusal(["\uFF21.txt", "\u{1F600}.txt"], []);
			assert.ok(
				message.includes(`These are in "${w.mountPoint}": \u{1F600}.txt, \uFF21.txt. Stop the program`),
				message,
			);
		});

		/** The error of a save on Windows whose mount fails, with `late` written into the folder as the mount began. */
		async function failedMount(late: readonly string[], options: { readonly unreadable?: boolean } = {}) {
			const w = worktree({
				beforeMount: (mount) => {
					if (mount !== 2) return;
					for (const name of late) writeFileSync(join(w.mountPoint, name), "written as the mount began");
					if (options.unreadable) chmodSync(w.mountPoint, 0o000);
					throw new Error("Add-PartitionAccessPath : The requested access path is already in use.");
				},
			});
			await w.mount();
			Object.defineProperty(process, "platform", { ...platform, value: "win32" });
			const error = await saveDetaching(w, () => {}).then(
				() => assert.fail("the save went through"),
				(e: unknown) => e as Error,
			);
			Object.defineProperty(process, "platform", platform);
			return error;
		}

		test("a mount that fails with nothing written into the folder reports Windows' own failure", async () => {
			const error = await failedMount([]);
			assert.match(error.message, /Add-PartitionAccessPath : The requested access path is already in use/u);
			assert.doesNotMatch(error.message, /won't mount the worktree there/u);
		});

		test.runIf(posix && !asRoot)("a folder it can't list counts as one nothing was written into", async () => {
			const error = await failedMount(["late.txt"], { unreadable: true });
			assert.match(error.message, /Add-PartitionAccessPath : The requested access path is already in use/u);
			assert.doesNotMatch(error.message, /won't mount the worktree there/u);
		});

		test("a release save whose diff fails says what keeps Windows from mounting the worktree again", async () => {
			const w = worktree({
				beforeMount: (mount) => {
					if (mount !== 2) return;
					writeFileSync(join(w.mountPoint, "late.txt"), "written as the mount began");
					throw new Error("Add-PartitionAccessPath : The requested access path is already in use.");
				},
			});
			await w.mount();
			Object.defineProperty(process, "platform", { ...platform, value: "win32" });
			const error = await withQuiescedImage(
				w.controller,
				w.context,
				{ releaseMount: true, keepMountedAfterSave: false },
				async () => {
					throw new Error("The diff failed.");
				},
			).then(
				() => assert.fail("the save went through"),
				(e: unknown) => e as Error,
			);
			Object.defineProperty(process, "platform", platform);

			assert.ok(
				error.message.startsWith(
					`The diff failed. Something wrote into "${w.mountPoint}" while the save had the worktree detached, so Windows won't mount the worktree there. These are in "${w.mountPoint}": late.txt.`,
				),
				error.message,
			);
		});
	});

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

describe("the notice about files written while a save had the worktree detached", () => {
	const first =
		"Files were written into the worktree's folder while the save had the worktree detached, where mounting it again would have hidden them.";

	test("names the files kept beside the worktree, the first five and how many more, and how to look at them", () => {
		assert.equal(
			writtenWhileDetachedNotice(
				{ keptIn: { folder: "/work/wt.aside", entries: ["a", "b", "c", "d", "e", "f", "g"] } },
				"linux",
			),
			`${first} They are kept in "/work/wt.aside", not in the worktree, so saves don't include them: a, b, c, d, e, and 2 more. Look at them with \`ls -la /work/wt.aside\`, and move what you want to keep into the worktree.`,
		);
		assert.ok(
			writtenWhileDetachedNotice(
				{ keptIn: { folder: "/work/wt.aside", entries: ["a", "b", "c", "d", "e"] } },
				"linux",
			).includes(": a, b, c, d, e. Look at them"),
		);
		assert.ok(
			writtenWhileDetachedNotice({ keptIn: { folder: "C:\\work\\wt.aside", entries: ["a"] } }, "win32").includes(
				"Look at them with `Get-ChildItem -Force -LiteralPath C:\\work\\wt.aside`,",
			),
		);
	});

	for (const [platform, unmount] of [
		["linux", " (`sudo umount /work/wt`)"],
		["darwin", " (`hdiutil detach /work/wt`)"],
	] as const) {
		test(`on ${platform}, says how to reach files left under the mount and a folder it couldn't check`, () => {
			assert.equal(
				writtenWhileDetachedNotice(
					{
						leftUnderMount: { folder: "/work/wt", entries: ["a", "b"] },
						unchecked: { folder: "/work/wt", reason: "EACCES" },
					},
					platform,
				),
				`${first} These couldn't be taken out and are hidden under the worktree at "/work/wt": a, b. To reach them, leave the worktree, unmount it${unmount}, move them out of "/work/wt", then mount it again with \`cd /work && atomic snapshots restore --into /work/wt\`. Atomic couldn't check the folder under the worktree at "/work/wt" for files written just before it was mounted again (EACCES). If a program wrote into "/work/wt" during the save, leave the worktree, unmount it${unmount}, look in "/work/wt" and move what you find out of it, then mount it again with \`cd /work && atomic snapshots restore --into /work/wt\`.`,
			);
		});
	}

	test("on Windows, says to unmount the worktree without a command for it", () => {
		const notice = writtenWhileDetachedNotice(
			{ leftUnderMount: { folder: "C:\\work\\wt", entries: ["a"] } },
			"win32",
		);
		assert.ok(notice.startsWith(`${first} These couldn't be taken out`), notice);
		assert.ok(notice.includes("leave the worktree, unmount it, move them out of"), notice);
	});
});

describe("a folder under the worktree that keeps changing while a save has it detached", () => {
	test.runIf(posix)(
		"isn't mounted over when new files keep appearing: Atomic looks five times, keeps what it took out, and names what is there",
		async () => {
			const w = worktree();
			await w.mount();
			listing.folder = w.mountPoint;
			// A program that writes two new files into the folder before every look at it.
			listing.listed = (count) => {
				writeAsRoot(w.mountPoint, `\uFF21-${count}.txt`, "still written");
				writeAsRoot(w.mountPoint, `\u{1F600}-${count}.txt`, "still written");
			};

			const error = await saveDetaching(w, () => {}).then(
				() => assert.fail("the worktree was mounted over a folder something keeps writing into"),
				(e: unknown) => e as Error,
			);

			const kept = readdirSync(w.root).find((name) => name.startsWith(".wt.written-while-detached-"));
			assert.ok(kept, "what was taken out is kept beside the worktree");
			assert.deepEqual(readdirSync(join(w.root, kept)).sort(), ["1", "2", "3", "4", "5"], "one folder per look");
			assert.ok(
				error.message.startsWith(
					`Nothing was saved. Something kept writing into "${w.mountPoint}" while the save had the worktree detached, so Atomic didn't mount the worktree over it. ` +
						`Atomic kept what it found in "${join(w.root, kept)}"; these are still in "${w.mountPoint}": \u{1F600}-6.txt, \uFF21-6.txt. `,
				),
				error.message,
			);
		},
	);

	test.runIf(posix)("a last look that can't list the folder still refuses to mount over it", async () => {
		const w = worktree();
		await w.mount();
		listing.folder = w.mountPoint;
		listing.listed = (count) => {
			if (count > 5) throw Object.assign(new Error("EACCES: permission denied, scandir"), { code: "EACCES" });
			writeAsRoot(w.mountPoint, `new-${count}.txt`, "still written");
		};

		const error = await saveDetaching(w, () => {}).then(
			() => assert.fail("the worktree was mounted over a folder something keeps writing into"),
			(e: unknown) => e as Error,
		);

		// The folder can't be listed any more, so the refusal names nothing in it.
		assert.ok(
			error.message.includes(
				`Something kept writing into "${w.mountPoint}" while the save had the worktree detached, so Atomic didn't mount the worktree over it.`,
			),
			error.message,
		);
		assert.ok(error.message.includes(`; these are still in "${w.mountPoint}": . Stop the program`), error.message);
	});

	test("a folder that is gone by the time Atomic looks counts as empty, and the worktree is mounted again", async () => {
		const w = worktree();
		await w.mount();
		listing.folder = w.mountPoint;
		listing.listed = (count) => {
			if (count === 1)
				throw Object.assign(new Error("ENOENT: no such file or directory, scandir"), { code: "ENOENT" });
		};

		const outcome = await saveDetaching(w, () => {});

		assert.equal(outcome.writtenWhileDetached, undefined);
	});

	test("a folder Atomic can't list for another reason stops the save before the worktree is mounted over it", async () => {
		const w = worktree();
		await w.mount();
		listing.folder = w.mountPoint;
		listing.listed = (count) => {
			if (count === 1) throw Object.assign(new Error("EIO: i/o error, scandir"), { code: "EIO" });
		};

		const error = await saveDetaching(w, () => {}).then(
			() => assert.fail("the save went through"),
			(e: unknown) => e as Error,
		);

		assert.match(error.message, /EIO: i\/o error, scandir/u);
	});
});
