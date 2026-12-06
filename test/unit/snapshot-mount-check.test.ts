import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { tempOwnerName } from "../../packages/coding-agent/src/core/snapshots/markers.ts";
import { checkSnapshotMounting } from "../../packages/coding-agent/src/core/snapshots/mount-check.ts";
import { SnapshotError, type SnapshotMountController } from "../../packages/coding-agent/src/core/snapshots/types.ts";

type Step = "createImage" | "mount" | "unmount";

/** A mount controller that records each step, makes the image as a plain file, and fails the step named in `failAt`. */
function recordingController(failAt?: Step): { controller: SnapshotMountController; steps: Step[] } {
	const steps: Step[] = [];
	const step = (name: Step) => {
		steps.push(name);
		if (name === failAt) {
			throw new SnapshotError({ code: "privileges", message: `${name} was refused.`, retryable: false });
		}
	};
	const controller: SnapshotMountController = {
		async createImage({ imagePath }) {
			step("createImage");
			writeFileSync(imagePath, "image");
		},
		async mount({ mountPoint }) {
			assert.ok(statSync(mountPoint).isDirectory(), "the mount folder exists before the mount");
			step("mount");
		},
		async unmount() {
			step("unmount");
		},
	};
	return { controller, steps };
}

describe.skipIf(process.platform === "win32")("checking that this machine can mount worktree images", () => {
	const dirs: string[] = [];
	afterEach(() => {
		while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
	});
	function imageDir(): string {
		const root = mkdtempSync(join(tmpdir(), "atomic-mount-check-"));
		dirs.push(root);
		return join(root, "images");
	}
	const leftovers = (dir: string) => readdirSync(dir).filter((name) => name.startsWith(".atomic-mount-check-"));

	it("reports ok only after it made, mounted and detached a test image, and leaves nothing behind", async () => {
		const dir = imageDir();
		const { controller, steps } = recordingController();
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.deepEqual(steps, ["createImage", "mount", "unmount"]);
		assert.equal(result.ok, true);
		assert.equal(result.message, `Made, mounted and detached a test disk image in "${dir}".`);
		assert.equal(result.code, undefined);
		assert.deepEqual(leftovers(dir), []);
		assert.equal((statSync(dir).mode & 0o777).toString(8), "700", "the image folder it made is private");
	});

	for (const failAt of ["createImage", "mount", "unmount"] as const) {
		it(`reports failed with the error and its code when ${failAt} fails, and cleans up`, async () => {
			const dir = imageDir();
			const { controller, steps } = recordingController(failAt);
			const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
			assert.equal(result.ok, false);
			assert.equal(result.code, "privileges");
			assert.equal(result.message, `Atomic can't mount worktree images here: ${failAt} was refused.`);
			assert.deepEqual(leftovers(dir), []);
			if (failAt === "mount") assert.deepEqual(steps, ["createImage", "mount"], "nothing to detach");
			if (failAt === "unmount")
				assert.deepEqual(steps, ["createImage", "mount", "unmount", "unmount"], "detach tried again");
		});
	}

	it("reports a command's error output that runs over several lines on one line", async () => {
		const dir = imageDir();
		const controller: SnapshotMountController = {
			async createImage({ imagePath }) {
				writeFileSync(imagePath, "image");
			},
			async mount() {
				throw new SnapshotError({
					code: "io",
					message: "Failed to mount: mount: busy.\n       dmesg(1) may have more information.",
					retryable: false,
				});
			},
			async unmount() {},
		};
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.equal(
			result.message,
			"Atomic can't mount worktree images here: Failed to mount: mount: busy. dmesg(1) may have more information.",
		);
	});

	it("removes what a killed check left, and keeps another running check's folder", async () => {
		const dir = imageDir();
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const owner = await tempOwnerName();
		const tag = owner.split("-")[1];
		const dead = join(dir, `.atomic-mount-check-999999999-${tag}-abc`);
		const live = join(dir, `.atomic-mount-check-${process.pid}-${tag}-def`);
		mkdirSync(dead);
		mkdirSync(live);
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: recordingController().controller });
		assert.equal(result.ok, true);
		assert.equal(existsSync(dead), false);
		assert.equal(existsSync(live), true);
	});

	it("doesn't try when a mount helper mounts the images on the host", async () => {
		const dir = imageDir();
		const result = await checkSnapshotMounting({ imageDir: dir, mountHelper: "/run/atomic-mount.sock" });
		assert.equal(result.ok, null);
		assert.equal(
			result.message,
			"Not run: the mount helper (snapshots.mountHelper /run/atomic-mount.sock) mounts worktree images on the host.",
		);
		assert.equal(existsSync(dir), false, "nothing is made");
	});
});
