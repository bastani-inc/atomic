import assert from "node:assert/strict";
import {
	copyFileSync,
	constants as fsConstants,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { withQuiescedImage } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import { sweepStaleImageTempFiles } from "../../packages/coding-agent/src/core/snapshots/markers.js";
import {
	type SnapshotCheckpointContext,
	SnapshotError,
	type SnapshotMountController,
} from "../../packages/coding-agent/src/core/snapshots/types.js";

/**
 * The volume that holds the image, at the native boundary: where it can block-clone (ReFS, Dev Drive) a clone is a new
 * file with the source's bytes; NTFS can't; another program can have the image open for writing; a clone can fail; and
 * a file can already be at the clone's name, which the call must not create over.
 */
const volume = vi.hoisted(() => ({
	can: "clone" as "clone" | "not" | "in-use" | "fail" | "name-taken",
	clones: [] as { readonly source: string; readonly destination: string }[],
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/native-blockdiff.js", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/native-blockdiff.js")>();
	const nativeError = (code: string, message: string) => Object.assign(new Error(message), { code });
	return {
		...real,
		loadNativeBlockdiff: () => ({
			blockdiffCloneFile: async (source: string, destination: string) => {
				volume.clones.push({ source, destination });
				switch (volume.can) {
					case "not":
						return false;
					case "in-use":
						throw nativeError("IN_USE", "In use: another program has the image open for writing");
					case "fail":
						throw nativeError("IO", "block-clone failed: The request could not be performed (os error 1117)");
					case "name-taken":
						writeFileSync(destination, "a file that was already there");
						throw nativeError("IO", "create failed: The file exists. (os error 80)");
					case "clone":
						copyFileSync(source, destination, fsConstants.COPYFILE_EXCL);
						return true;
				}
			},
		}),
	};
});

/**
 * A folder whose file IDs read as Windows' do: 64-bit IDs past 2^53, so a JavaScript number keeps only their high
 * bits and two folders made one after another can read the same, while `stat(…, { bigint: true })` keeps every bit.
 */
const windowsFileIds = vi.hoisted(() => ({ folder: undefined as string | undefined }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	const stat = (async (path: Parameters<typeof real.stat>[0], options?: Parameters<typeof real.stat>[1]) => {
		const st = await real.stat(path, options);
		if (windowsFileIds.folder === undefined || path !== windowsFileIds.folder) return st;
		const ino = typeof st.ino === "bigint" ? (1n << 57n) + st.ino : 2 ** 57;
		return Object.assign(Object.create(Object.getPrototypeOf(st) as object) as typeof st, st, { ino });
	}) as typeof real.stat;
	return { ...real, stat, default: { ...real, stat } };
});

const tempDirs: string[] = [];

afterEach(() => {
	windowsFileIds.folder = undefined;
	volume.can = "clone";
	volume.clones.length = 0;
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const DETACHED_BYTES = "worktree as the save detached it";

/**
 * A Windows worktree: its VHDX image beside the folder it is mounted at, and a controller that can only detach it
 * (no pause, no checkpoint), as Windows' own. Mounting covers the folder, as a real mount does. Each step is recorded.
 */
function windowsWorktree(
	options: {
		readonly format?: SnapshotCheckpointContext["format"];
		/** Runs when the worktree is mounted again, as a program that writes to it at once. */
		readonly onMount?: (imagePath: string) => void;
		/** Runs right after the detach, as a program that writes into the folder while it isn't the worktree. */
		readonly onDetach?: (mountPoint: string) => void;
		readonly mountFails?: boolean;
	} = {},
) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-block-clone-save-")));
	tempDirs.push(root);
	const images = join(root, "images");
	const mountPoint = join(root, "wt");
	const covered = join(root, "covered");
	const top = join(root, "top");
	for (const dir of [images, mountPoint, top]) mkdirSync(dir);
	renameSync(mountPoint, covered);
	renameSync(top, mountPoint);
	const context: SnapshotCheckpointContext = {
		imagePath: join(images, "worktree.vhdx"),
		mountPoint,
		format: options.format ?? "vhdx-ntfs",
		chain: "c",
		generation: 2,
		baseId: "b",
	};
	writeFileSync(context.imagePath, DETACHED_BYTES);
	const steps: string[] = [];
	let mounted = true;
	const controller: SnapshotMountController = {
		async mount() {
			steps.push("mount");
			if (options.mountFails) throw new Error("the disk image could not be attached");
			renameSync(mountPoint, covered);
			renameSync(top, mountPoint);
			mounted = true;
			options.onMount?.(context.imagePath);
		},
		async unmount() {
			steps.push("detach");
			renameSync(mountPoint, top);
			renameSync(covered, mountPoint);
			mounted = false;
			options.onDetach?.(mountPoint);
		},
		isMounted: async () => mounted,
	};
	/** A diff that records which file it read and returns its bytes. */
	const diff = async (target: { readonly path?: string }) => {
		steps.push(target.path === context.imagePath ? "diff the image" : "diff a clone");
		return readFileSync(target.path!, "utf8");
	};
	const leftovers = () => readdirSync(images).filter((name) => name !== "worktree.vhdx");
	return { context, controller, steps, diff, leftovers, isMounted: () => mounted };
}

const keepMounted = { releaseMount: false, keepMountedAfterSave: true, allowDetach: true } as const;

describe("a Windows save that detaches the worktree", () => {
	test("on a volume that block-clones, mounts the worktree again before the diff, which reads a clone of the image as detached", async () => {
		const w = windowsWorktree({
			onMount: (imagePath) => writeFileSync(imagePath, "written once the worktree was back"),
		});

		const outcome = await withQuiescedImage(w.controller, w.context, keepMounted, w.diff);

		assert.deepEqual(w.steps, ["detach", "mount", "diff a clone"]);
		assert.equal(outcome.value, DETACHED_BYTES);
		assert.equal(outcome.liveStillMounted, true);
		assert.equal(w.isMounted(), true);
		assert.equal(volume.clones.length, 1);
		assert.equal(volume.clones[0]!.source, w.context.imagePath);
		assert.equal(
			dirname(volume.clones[0]!.destination),
			dirname(w.context.imagePath),
			"the clone is on the image's volume",
		);
		assert.deepEqual(w.leftovers(), [], "the clone is deleted once it is diffed");
	});

	test("where the volume can't block-clone (NTFS), diffs the detached image and mounts the worktree after", async () => {
		volume.can = "not";
		const w = windowsWorktree();

		const outcome = await withQuiescedImage(w.controller, w.context, keepMounted, w.diff);

		assert.deepEqual(w.steps, ["detach", "diff the image", "mount"]);
		assert.equal(outcome.value, DETACHED_BYTES);
		assert.deepEqual(w.leftovers(), []);
	});

	for (const [can, code] of [
		["in-use", "busy"],
		["fail", "io"],
	] as const) {
		test(`when the clone fails (${can}), saves nothing, mounts the worktree again, and never reads the image`, async () => {
			volume.can = can;
			const w = windowsWorktree();

			await assert.rejects(withQuiescedImage(w.controller, w.context, keepMounted, w.diff), (error: unknown) => {
				assert.ok(error instanceof SnapshotError);
				assert.equal(error.code, code);
				assert.match(error.message, /^Nothing was saved: /u);
				return true;
			});
			assert.deepEqual(w.steps, ["detach", "mount"]);
			assert.equal(w.isMounted(), true);
		});
	}

	test("leaves a file that was already at the clone's name alone when the clone fails", async () => {
		volume.can = "name-taken";
		const w = windowsWorktree();

		await assert.rejects(withQuiescedImage(w.controller, w.context, keepMounted, w.diff));

		assert.equal(readFileSync(volume.clones[0]!.destination, "utf8"), "a file that was already there");
	});

	test("never clones an image that isn't a VHDX", async () => {
		const w = windowsWorktree({ format: "apfs-sparseimage" });

		await withQuiescedImage(w.controller, w.context, keepMounted, w.diff);

		assert.deepEqual(volume.clones, []);
		assert.deepEqual(w.steps, ["detach", "diff the image", "mount"]);
	});

	test("when the worktree can't be mounted again, saves nothing, deletes the clone, and says how to mount it", async () => {
		const w = windowsWorktree({ mountFails: true });

		await assert.rejects(withQuiescedImage(w.controller, w.context, keepMounted, w.diff), (error: unknown) => {
			assert.ok(error instanceof SnapshotError);
			assert.equal(error.code, "not-mounted");
			assert.match(
				error.message,
				/^Nothing was saved: Atomic copied the worktree's image, but its image ".+" didn't come back at ".+" \(mounting it failed: the disk image could not be attached\)\. Every change is still in the image\./u,
			);
			assert.match(error.message, /atomic snapshots restore --chain c --into/u);
			return true;
		});
		assert.deepEqual(w.steps, ["detach", "mount"], "nothing is diffed");
		assert.deepEqual(w.leftovers(), []);
	});

	test("when the diff of the clone fails, keeps the worktree mounted, reports the diff's error, and deletes the clone", async () => {
		const w = windowsWorktree();
		const failure = new SnapshotError({ code: "io", message: "reading the clone failed", retryable: true });

		await assert.rejects(
			withQuiescedImage(w.controller, w.context, keepMounted, async (target) => {
				await w.diff(target);
				throw failure;
			}),
			(error: unknown) => error === failure,
		);
		assert.deepEqual(w.steps, ["detach", "mount", "diff a clone"], "the worktree is mounted once, before the diff");
		assert.equal(w.isMounted(), true);
		assert.deepEqual(w.leftovers(), []);
	});

	test("sets aside what was written into the folder while detached before mounting it again, and reports it", async () => {
		const w = windowsWorktree({
			onDetach: (folder) => writeFileSync(join(folder, "notes.txt"), "landed under the mount"),
		});

		const outcome = await withQuiescedImage(w.controller, w.context, keepMounted, w.diff);

		assert.deepEqual(w.steps, ["detach", "mount", "diff a clone"]);
		assert.deepEqual(outcome.writtenWhileDetached?.keptIn?.entries, ["notes.txt"]);
		assert.equal(
			readFileSync(join(outcome.writtenWhileDetached!.keptIn!.folder, "notes.txt"), "utf8"),
			"landed under the mount",
		);
	});

	test("tells the folder under the mount from the worktree by file IDs past what a JavaScript number holds, as Windows' are", async () => {
		const w = windowsWorktree({
			onDetach: (folder) => writeFileSync(join(folder, "notes.txt"), "landed under the mount"),
		});
		windowsFileIds.folder = w.context.mountPoint;

		const outcome = await withQuiescedImage(w.controller, w.context, keepMounted, w.diff);

		assert.deepEqual(outcome.writtenWhileDetached?.keptIn?.entries, ["notes.txt"]);
	});

	test("a clone a killed save left is removed by the next save's sweep of the image folder", async () => {
		const w = windowsWorktree();
		await withQuiescedImage(w.controller, w.context, keepMounted, w.diff);
		// The same name, made by a process that no longer runs.
		const left = join(
			dirname(w.context.imagePath),
			basename(volume.clones[0]!.destination).replace(/^\.atomic-checkpoint-\d+-/u, ".atomic-checkpoint-999999999-"),
		);
		writeFileSync(left, DETACHED_BYTES);

		await sweepStaleImageTempFiles([dirname(w.context.imagePath)]);

		assert.deepEqual(w.leftovers(), []);
	});
});
