import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	probeQuickImageCopy,
	runCommandAsync,
	withQuiescedImage,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	type SnapshotCheckpointContext,
	SnapshotError,
	type SnapshotMountController,
	type WorktreeImageFormat,
} from "../../packages/coding-agent/src/core/snapshots/types.js";

/**
 * Every `mount` and `umount` Atomic runs (directly or through `sudo`) is recorded and fails as on a file that holds no
 * XFS file system, instead of reaching the system; other commands run as they are unless `missingStreamsError` is set
 * to simulate a spawn failure such as `EMFILE` where Node returns before assigning `stdout` and `stderr`.
 */
const mounts = vi.hoisted(() => ({
	runs: [] as string[][],
	missingStreamsError: undefined as NodeJS.ErrnoException | undefined,
}));

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	const spawn = ((command: string, args: readonly string[], options: Parameters<typeof actual.spawn>[2]) => {
		if (mounts.missingStreamsError !== undefined) {
			const err = mounts.missingStreamsError;
			mounts.missingStreamsError = undefined;
			const child = new EventEmitter();
			queueMicrotask(() => child.emit("error", err));
			return child as unknown as ReturnType<typeof actual.spawn>;
		}
		if (![command, ...args].some((word) => /(?:^|\/)u?mount$/u.test(word))) {
			return actual.spawn(command, args, options);
		}
		mounts.runs.push([command, ...args]);
		return actual.spawn(
			"/bin/sh",
			["-c", "echo 'mount: wrong fs type, bad option, bad superblock' >&2; exit 32"],
			options,
		);
	}) as typeof actual.spawn;
	return { ...actual, spawn };
});

const tempDirs: string[] = [];
afterEach(() => {
	mounts.runs.length = 0;
	mounts.missingStreamsError = undefined;
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/**
 * A mounted worktree whose image folder can't make quick copies and whose controller can pause it but not detach it
 * (programs keep it busy), so a save copies the whole image while it is paused. `checks` gives the controller a
 * check of the copies a save diffs.
 */
async function busyWorktree(format: WorktreeImageFormat, checks: boolean) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-full-copy-replay-")));
	tempDirs.push(root);
	const mountPoint = join(root, "wt");
	mkdirSync(mountPoint);
	const context: SnapshotCheckpointContext = {
		imagePath: join(root, "worktree.img"),
		mountPoint,
		format,
		chain: "c",
		generation: 2,
		baseId: "b",
	};
	writeFileSync(context.imagePath, "image");
	truncateSync(context.imagePath, 1024 * 1024);
	const checked: (string | undefined)[] = [];
	const controller: SnapshotMountController = {
		async mount() {},
		async unmount() {
			throw new SnapshotError({ code: "busy", message: "The worktree is busy.", retryable: true });
		},
		async isMounted() {
			return true;
		},
		async freeze() {},
		async thaw() {},
		...(checks
			? {
					async checkImage({ path }) {
						checked.push(path);
					},
				}
			: {}),
	};
	return {
		context,
		controller,
		checked,
		quickCopy: (await probeQuickImageCopy(root)).supported,
		save: () =>
			withQuiescedImage(
				controller,
				context,
				{ releaseMount: false, keepMountedAfterSave: true, allowDetach: true },
				async () => "diffed",
			),
	};
}

describe.skipIf(process.platform !== "linux")("a full copy of a busy worktree's image", () => {
	test("of an XFS image, with a controller that checks copies, has its log replayed on a private mount before the diff", async (context) => {
		const w = await busyWorktree("xfs-raw", true);
		if (w.quickCopy) context.skip();

		const error = await w.save().then(
			() => assert.fail("the copy was diffed without its log replayed"),
			(e: unknown) => e as Error,
		);

		// Replaying the log mounts the copy, which here holds no XFS file system, or needs root where nothing gives it.
		assert.match(error.message, /replay XFS log on checkpoint ".*\.atomic-checkpoint-[^"]*"/u);
	});

	test("isn't made by a controller that can resume a worktree but not pause it: the busy detach is reported", async (context) => {
		const w = await busyWorktree("xfs-raw", true);
		if (w.quickCopy) context.skip();
		delete w.controller.freeze;

		const error = await w.save().then(
			() => assert.fail("the save went through"),
			(e: unknown) => e as Error,
		);

		assert.ok(error instanceof SnapshotError && error.code === "busy", String(error));
		assert.equal(error.message, "The worktree is busy.");
	});

	test("is diffed as it is when the image isn't XFS, or the controller doesn't check copies", async (context) => {
		for (const [format, checks] of [
			["vhdx-ntfs", true],
			["xfs-raw", false],
		] as const) {
			const w = await busyWorktree(format, checks);
			if (w.quickCopy) context.skip();

			const outcome = await w.save();

			assert.equal(outcome.value, "diffed", `${format}, checks copies: ${checks}`);
			assert.deepEqual(mounts.runs, [], `${format}, checks copies: ${checks}`);
			if (checks) {
				assert.equal(w.checked.length, 1);
				assert.match(w.checked[0] ?? "", /\.atomic-checkpoint-/u);
			}
		}
	});

	test("reports a non-retryable io error when resuming the worktree fails after the copy", async (context) => {
		const w = await busyWorktree("vhdx-ntfs", false);
		if (w.quickCopy) context.skip();
		w.controller.thaw = async () => {
			throw new Error("stuck");
		};

		await assert.rejects(
			w.save(),
			(error) =>
				error instanceof SnapshotError &&
				error.code === "io" &&
				error.retryable === false &&
				error.message ===
					`The worktree at "${w.context.mountPoint}" may still be paused: the mount controller's thaw failed (stuck).`,
		);
	});
});

describe("running a command when spawn fails before creating pipe streams", () => {
	test("turns an EMFILE spawn error without stdout or stderr streams into a non-retryable io refusal instead of TypeError", async () => {
		const emfile = Object.assign(new Error("spawn EMFILE"), { code: "EMFILE" });
		mounts.missingStreamsError = emfile;

		await assert.rejects(
			runCommandAsync(process.execPath, ["--version"]),
			(error) =>
				error instanceof SnapshotError &&
				error.code === "io" &&
				error.retryable === false &&
				error.cause === emfile,
		);
	});
});
