import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	ImageAttachedElsewhere,
	ReadOnlyCheckLeftAttached,
	withQuiescedImage,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	type SnapshotCheckpointContext,
	SnapshotError,
	type SnapshotMountController,
} from "../../packages/coding-agent/src/core/snapshots/types.js";

const tempDirs: string[] = [];

afterEach(() => {
	// A test may leave folders it made unwritable; they must be writable to be removed.
	for (const dir of tempDirs) {
		for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
			if (entry.isDirectory()) chmodSync(join(entry.parentPath, entry.name), 0o700);
		}
	}
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** What Windows' unmount reported when another program opened the image file while it was being detached. */
const imageInUse = () =>
	new SnapshotError({
		code: "busy",
		message:
			"Nothing was saved: Windows couldn't finish detaching the worktree, because another program opened its image meanwhile.",
		retryable: true,
	});

/**
 * A worktree whose controller can only detach it, like Windows'. Its unmount fails: `after` the folder stopped showing
 * the image (Windows detached it, then something opened the image), or `before` (still mounted); or `never`.
 * `isMounted` answers, or throws when it can't tell; `mount` can fail. Each step is recorded.
 */
function worktree(options: {
	readonly unmountFails: "after" | "before" | "never";
	readonly canTell?: boolean;
	readonly mountFails?: boolean;
}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-failed-detach-")));
	tempDirs.push(root);
	const mountPoint = join(root, "wt");
	const covered = join(root, "covered");
	const top = join(root, "top");
	for (const dir of [mountPoint, top]) mkdirSync(dir);
	renameSync(mountPoint, covered);
	renameSync(top, mountPoint);
	const context: SnapshotCheckpointContext = {
		imagePath: join(root, "worktree.vhdx"),
		mountPoint,
		format: "vhdx-ntfs",
		chain: "c",
		generation: 2,
		baseId: "b",
	};
	writeFileSync(context.imagePath, "image");
	const steps: string[] = [];
	let mounted = true;
	const controller: SnapshotMountController = {
		async mount() {
			steps.push("mount");
			if (options.mountFails) throw new Error("Mount-DiskImage: The process cannot access the file.");
			renameSync(mountPoint, covered);
			renameSync(top, mountPoint);
			mounted = true;
		},
		async unmount() {
			steps.push("detach");
			if (options.unmountFails !== "before") {
				renameSync(mountPoint, top);
				renameSync(covered, mountPoint);
				mounted = false;
			}
			if (options.unmountFails !== "never") throw imageInUse();
		},
		async isMounted() {
			if (options.canTell === false && !mounted) throw new Error("Windows couldn't tell");
			return mounted;
		},
	};
	const diff = async () => {
		steps.push("diff");
		return 1;
	};
	return { context, controller, steps, diff, isMounted: () => mounted };
}

const keepMounted = { releaseMount: false, keepMountedAfterSave: true, allowDetach: true } as const;
const release = { releaseMount: true, keepMountedAfterSave: false } as const;

describe("a save whose detach fails", () => {
	for (const [name, options] of [
		["a save that keeps the worktree mounted", keepMounted],
		["a release save", release],
	] as const) {
		test(`${name}: after the folder stopped showing the image, mounts the worktree again and saves nothing`, async () => {
			const w = worktree({ unmountFails: "after" });

			await assert.rejects(withQuiescedImage(w.controller, w.context, options, w.diff), (error: unknown) => {
				assert.ok(error instanceof SnapshotError);
				assert.equal(error.code, "busy");
				assert.match(error.message, /^Nothing was saved: Windows couldn't finish detaching the worktree/u);
				return true;
			});
			assert.deepEqual(w.steps, ["detach", "mount"]);
			assert.equal(w.isMounted(), true);
		});
	}

	test("while the folder still shows the image, leaves it mounted and reports the failure as it is", async () => {
		const w = worktree({ unmountFails: "before" });
		let detached = 0;
		const options = { ...keepMounted, onDetached: () => detached++ };

		await assert.rejects(withQuiescedImage(w.controller, w.context, options, w.diff), (error: unknown) => {
			assert.ok(error instanceof SnapshotError);
			assert.equal(error.code, "busy");
			return true;
		});
		assert.deepEqual(w.steps, ["detach"]);
		assert.equal(w.isMounted(), true);
		assert.equal(detached, 0, "the worktree never counted as detached");
	});

	test("after the folder stopped showing the image, takes what was written into the folder under it out beside the worktree, and says so", async () => {
		const w = worktree({ unmountFails: "after" });
		const root = dirname(w.context.mountPoint);
		// Written into the folder the mount covers, which the failed detach left showing.
		writeFileSync(join(root, "covered", "stray.txt"), "written while detached");
		let detached = 0;

		await assert.rejects(
			withQuiescedImage(w.controller, w.context, { ...keepMounted, onDetached: () => detached++ }, w.diff),
			(error: unknown) => {
				assert.ok(error instanceof SnapshotError);
				assert.match(
					error.message,
					/Files were written into the worktree's folder while the save had the worktree detached, where mounting it again would have hidden them\./u,
				);
				return true;
			},
		);
		assert.equal(detached, 1);
		assert.ok(!existsSync(join(root, "covered", "stray.txt")), "the file isn't left under the mount");
		const aside = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
			(name) => name.endsWith("stray.txt") && !name.startsWith("covered"),
		);
		assert.equal(aside.length, 1, aside.join(", "));
		assert.match(aside[0]!, /^\.wt\.written-while-detached-/u);
		assert.equal(readFileSync(join(root, aside[0]!), "utf8"), "written while detached");
	});

	for (const [what, after] of [
		["the folder still shows the worktree", "same"],
		["the folder is gone", "gone"],
	] as const) {
		test(`when the controller says the image is detached but ${what}, takes nothing out of it`, async () => {
			const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-failed-detach-")));
			tempDirs.push(root);
			const mountPoint = join(root, "wt");
			mkdirSync(mountPoint);
			writeFileSync(join(mountPoint, "work.txt"), "mine");
			const context: SnapshotCheckpointContext = {
				imagePath: join(root, "worktree.vhdx"),
				mountPoint,
				format: "vhdx-ntfs",
				chain: "c",
				generation: 2,
				baseId: "b",
			};
			writeFileSync(context.imagePath, "image");
			const steps: string[] = [];
			let mounted = true;
			const controller: SnapshotMountController = {
				async mount() {
					steps.push("mount");
					if (after === "gone") renameSync(join(root, "elsewhere"), mountPoint);
					mounted = true;
				},
				async unmount() {
					steps.push("detach");
					if (after === "gone") renameSync(mountPoint, join(root, "elsewhere"));
					mounted = false;
					throw imageInUse();
				},
				async isMounted() {
					return mounted;
				},
			};

			await assert.rejects(
				withQuiescedImage(controller, context, keepMounted, async () => 1),
				(error: unknown) => error instanceof SnapshotError && error.code === "busy",
			);
			assert.deepEqual(steps, ["detach", "mount"]);
			assert.deepEqual(readdirSync(root).sort(), ["worktree.vhdx", "wt"]);
			assert.equal(readFileSync(join(mountPoint, "work.txt"), "utf8"), "mine");
		});
	}

	test("when the worktree's folder wasn't there before the detach, mounts the worktree again without taking anything out", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-failed-detach-")));
		tempDirs.push(root);
		const mountPoint = join(root, "wt");
		const context: SnapshotCheckpointContext = {
			imagePath: join(root, "worktree.vhdx"),
			mountPoint,
			format: "vhdx-ntfs",
			chain: "c",
			generation: 2,
			baseId: "b",
		};
		writeFileSync(context.imagePath, "image");
		let mounted = true;
		const controller: SnapshotMountController = {
			async mount() {
				mounted = true;
			},
			async unmount() {
				// The folder shows up only once the detach has started.
				mkdirSync(mountPoint);
				writeFileSync(join(mountPoint, "work.txt"), "mine");
				mounted = false;
				throw imageInUse();
			},
			async isMounted() {
				return mounted;
			},
		};

		await assert.rejects(
			withQuiescedImage(controller, context, keepMounted, async () => 1),
			(error: unknown) => error instanceof SnapshotError && error.code === "busy",
		);
		assert.deepEqual(readdirSync(mountPoint), ["work.txt"]);
	});

	test("when mounting it again fails too, the message names the command that mounts it", async () => {
		const w = worktree({ unmountFails: "after", mountFails: true });

		await assert.rejects(withQuiescedImage(w.controller, w.context, keepMounted, w.diff), (error: unknown) => {
			assert.ok(error instanceof SnapshotError);
			assert.equal(error.code, "busy");
			assert.match(
				error.message,
				/mounting it again at ".+" failed: Mount-DiskImage: The process cannot access the file\. /u,
			);
			assert.doesNotMatch(error.message, /\.\./u, "a reason that ends with a period gets no second one");
			assert.match(error.message, /atomic snapshots restore --chain c --into /u);
			return true;
		});
		assert.deepEqual(w.steps, ["detach", "mount"]);
		assert.equal(w.isMounted(), false);
	});

	test("when it can't tell whether the folder is still mounted, the message says so and names the command that mounts it", async () => {
		const w = worktree({ unmountFails: "after", canTell: false });

		await assert.rejects(withQuiescedImage(w.controller, w.context, keepMounted, w.diff), (error: unknown) => {
			assert.ok(error instanceof SnapshotError);
			assert.match(error.message, /Windows couldn't tell/u);
			assert.match(error.message, /atomic snapshots restore --chain c --into /u);
			return true;
		});
		assert.ok(!w.steps.includes("diff"), "nothing is read");
	});
});

describe("a release save whose diff fails after the detach", () => {
	/** A worktree whose detach shows the folder under the mount (with `stray.txt` in it) and whose mount covers it. */
	function detachable(mountFails: boolean) {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-failed-diff-")));
		tempDirs.push(root);
		const mountPoint = join(root, "wt");
		const covered = join(root, "covered");
		const top = join(root, "top");
		mkdirSync(covered);
		mkdirSync(mountPoint);
		writeFileSync(join(covered, "stray.txt"), "written while detached");
		const context: SnapshotCheckpointContext = {
			imagePath: join(root, "worktree.vhdx"),
			mountPoint,
			format: "vhdx-ntfs",
			chain: "c",
			generation: 2,
			baseId: "b",
		};
		writeFileSync(context.imagePath, "image");
		let mounted = true;
		const controller: SnapshotMountController = {
			async mount() {
				if (mountFails) throw new Error("Mount-DiskImage: The device is not ready.");
				renameSync(mountPoint, covered);
				renameSync(top, mountPoint);
				mounted = true;
			},
			async unmount() {
				renameSync(mountPoint, top);
				renameSync(covered, mountPoint);
				mounted = false;
			},
			async isMounted() {
				return mounted;
			},
		};
		return { context, controller };
	}

	/** A folder in the bare folder that can't be moved out (renaming a folder needs write access to it), with a note and a link. */
	function stuckFolder(context: SnapshotCheckpointContext): void {
		const keep = join(dirname(context.mountPoint), "covered", "keep");
		mkdirSync(keep);
		writeFileSync(join(keep, "note.txt"), "kept");
		utimesSync(join(keep, "note.txt"), new Date("2020-01-02T03:04:05Z"), new Date("2020-01-02T03:04:05Z"));
		symlinkSync("../elsewhere", join(keep, "link"));
		chmodSync(keep, 0o500);
	}

	test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
		"copies a folder it can't move out beside the worktree, as it is, says it stays hidden under the mount, and keeps no handle on the folder",
		async () => {
			const { context, controller } = detachable(false);
			stuckFolder(context);
			const root = dirname(context.mountPoint);

			const outcome = await withQuiescedImage(controller, context, keepMounted, async () => 1);

			assert.deepEqual(outcome.writtenWhileDetached?.leftUnderMount?.entries, ["keep"]);
			assert.deepEqual(outcome.writtenWhileDetached?.keptIn?.entries, ["keep", "stray.txt"]);
			const copy = join(outcome.writtenWhileDetached!.keptIn!.folder, "keep");
			assert.equal(readFileSync(join(copy, "note.txt"), "utf8"), "kept");
			assert.equal(statSync(join(copy, "note.txt")).mtime.toISOString(), "2020-01-02T03:04:05.000Z");
			assert.equal(readlinkSync(join(copy, "link")), "../elsewhere");
			const open = readdirSync("/proc/self/fd").flatMap((fd) => {
				try {
					const target = readlinkSync(join("/proc/self/fd", fd));
					return target === root || target.startsWith(`${root}/`) ? [target] : [];
				} catch {
					return [];
				}
			});
			assert.deepEqual(open, []);
		},
	);

	// The folder that can't be moved out is a POSIX folder without write access; Windows doesn't stop a rename that way.
	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"off Windows, a failed mount over a folder something stays in reports the mount's failure",
		async () => {
			const { context, controller } = detachable(true);
			stuckFolder(context);

			const error = await withQuiescedImage(controller, context, keepMounted, async () => 1).then(
				() => undefined,
				(e: unknown) => e,
			);

			assert.ok(error instanceof SnapshotError, String(error));
			assert.match(error.message, /Mount-DiskImage: The device is not ready/u);
			assert.match(error.message, /These couldn't be taken out and are hidden under the worktree at /u);
			assert.doesNotMatch(error.message, /Windows won't mount/u);
		},
	);

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"a release save whose diff and then mount fail says what stays hidden under the mount",
		async () => {
			const { context, controller } = detachable(true);
			stuckFolder(context);

			const error = await withQuiescedImage(controller, context, release, async () => {
				throw new SnapshotError({ code: "io", message: "The diff failed.", retryable: false });
			}).then(
				() => undefined,
				(e: unknown) => e,
			);

			assert.ok(error instanceof SnapshotError, String(error));
			assert.match(
				error.message,
				/failed: Mount-DiskImage: The device is not ready\. Files were written into the worktree's folder/u,
			);
			assert.match(error.message, /These couldn't be taken out and are hidden under the worktree at /u);
		},
	);

	const conflictCause = new Error("the store's head moved");
	const conflict = () =>
		new SnapshotError({
			code: "chain-conflict",
			conflict: "head-advanced",
			headGeneration: 3,
			expectedGeneration: 2,
			headUpdatedAt: "2026-12-07T08:00:00.000Z",
			message: "The chain head moved.",
			retryable: false,
			cause: conflictCause,
		});

	for (const [what, mountFails] of [
		["the worktree is mounted again", false],
		["mounting it again fails", true],
	] as const) {
		test(`keeps the failure's code and chain details, and its cause, when ${what}`, async () => {
			const { context, controller } = detachable(mountFails);

			const error = await withQuiescedImage(controller, context, release, async () => {
				throw conflict();
			}).then(
				() => undefined,
				(e: unknown) => e,
			);

			assert.ok(error instanceof SnapshotError, String(error));
			assert.deepEqual(
				{
					code: error.code,
					conflict: error.conflict,
					headGeneration: error.headGeneration,
					expectedGeneration: error.expectedGeneration,
					headUpdatedAt: error.headUpdatedAt,
					retryable: error.retryable,
				},
				{
					code: "chain-conflict",
					conflict: "head-advanced",
					headGeneration: 3,
					expectedGeneration: 2,
					headUpdatedAt: "2026-12-07T08:00:00.000Z",
					retryable: false,
				},
			);
			assert.ok(error.message.startsWith("The chain head moved. "), error.message);
			if (mountFails) {
				assert.match(
					error.message,
					/mounting it again at ".+" failed: Mount-DiskImage: The device is not ready\. /u,
				);
				assert.equal((error.cause as Error | undefined)?.message, "Mount-DiskImage: The device is not ready.");
			} else {
				assert.match(
					error.message,
					/Files were written into the worktree's folder while the save had the worktree detached/u,
				);
				assert.equal(error.cause, conflictCause);
			}
		});
	}
});

describe("a save whose read of the detached image may have left it attached", () => {
	for (const [name, makeError] of [
		[
			"ReadOnlyCheckLeftAttached",
			(imagePath: string, folder: string) =>
				new ReadOnlyCheckLeftAttached(imagePath, "vhdx-ntfs", folder, new Error("Dismount-DiskImage failed")),
		],
		["ImageAttachedElsewhere", (imagePath: string) => new ImageAttachedElsewhere(imagePath, "vhdx-ntfs")],
	] as const) {
		test(`${name}: leaves the worktree detached and says how to mount it again`, async () => {
			const w = worktree({ unmountFails: "never" });
			const attached = makeError(
				w.context.imagePath,
				join(w.context.mountPoint, "..", ".atomic-image-check-1", "mnt"),
			);
			const listingOf = {
				async detached() {
					w.steps.push("listing");
					throw attached;
				},
			};

			await assert.rejects(
				withQuiescedImage(w.controller, w.context, { ...keepMounted, listingOf }, w.diff),
				(error: unknown) => {
					assert.ok(error instanceof SnapshotError, String(error));
					assert.equal(error.code, "busy");
					assert.equal(error.retryable, false);
					assert.equal(error.cause, attached);
					assert.match(
						error.message,
						/The worktree stays detached; once the image is detached, mount it again with `atomic snapshots restore --chain c --into /u,
					);
					return true;
				},
			);
			assert.deepEqual(w.steps, ["detach", "diff", "listing"]);
			assert.equal(w.isMounted(), false);
		});
	}
});
