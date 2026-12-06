import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { withQuiescedImage } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	type SnapshotCheckpointContext,
	SnapshotError,
	type SnapshotMountController,
} from "../../packages/coding-agent/src/core/snapshots/types.js";

const tempDirs: string[] = [];

afterEach(() => {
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
 * the image (Windows detached it, then something opened the image), or `before` (still mounted). `isMounted` answers,
 * or throws when it can't tell; `mount` can fail. Each step is recorded.
 */
function worktree(options: {
	readonly unmountFails: "after" | "before";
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
			if (options.unmountFails === "after") {
				renameSync(mountPoint, top);
				renameSync(covered, mountPoint);
				mounted = false;
			}
			throw imageInUse();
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

		await assert.rejects(withQuiescedImage(w.controller, w.context, keepMounted, w.diff), (error: unknown) => {
			assert.ok(error instanceof SnapshotError);
			assert.equal(error.code, "busy");
			return true;
		});
		assert.deepEqual(w.steps, ["detach"]);
		assert.equal(w.isMounted(), true);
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
