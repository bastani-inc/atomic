import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { tempOwnerName } from "../../packages/coding-agent/src/core/snapshots/markers.ts";
import { checkSnapshotMounting } from "../../packages/coding-agent/src/core/snapshots/mount-check.ts";
import { SnapshotError, type SnapshotMountController } from "../../packages/coding-agent/src/core/snapshots/types.ts";

type Step = "createImage" | "mount" | "unmount";

/**
 * A mount controller that records each step, makes the image as a plain file, and keeps track of what it has mounted.
 * A mounted volume shows a file in its mount folder, which goes away when the volume is detached.
 */
function recordingController(
	options: {
		/** The step that is refused. */
		readonly failAt?: Step;
		/** How many detaches are refused when `failAt` is "unmount" (default: one). */
		readonly refusedDetaches?: number;
		/** The mount attaches the volume and then fails. */
		readonly attachThenFail?: boolean;
		/** A detach reports success but leaves the volume mounted. */
		readonly detachLeavesMounted?: boolean;
	} = {},
): { controller: SnapshotMountController; steps: Step[]; mounted: Set<string> } {
	const steps: Step[] = [];
	const mounted = new Set<string>();
	let refusals = options.failAt === "unmount" ? (options.refusedDetaches ?? 1) : 0;
	const refuse = (name: Step): never => {
		throw new SnapshotError({ code: "privileges", message: `${name} was refused.`, retryable: false });
	};
	const controller: SnapshotMountController = {
		async createImage({ imagePath }) {
			steps.push("createImage");
			if (options.failAt === "createImage") refuse("createImage");
			writeFileSync(imagePath, "image");
		},
		async mount({ mountPoint }) {
			assert.ok(statSync(mountPoint).isDirectory(), "the mount folder exists before the mount");
			steps.push("mount");
			if (options.failAt === "mount" && !options.attachThenFail) refuse("mount");
			mounted.add(mountPoint);
			writeFileSync(join(mountPoint, "on-the-volume"), "volume");
			if (options.attachThenFail) refuse("mount");
		},
		async unmount({ mountPoint }) {
			steps.push("unmount");
			if (refusals > 0) {
				refusals -= 1;
				refuse("unmount");
			}
			if (options.detachLeavesMounted) return;
			if (mounted.delete(mountPoint)) rmSync(join(mountPoint, "on-the-volume"), { force: true });
		},
		async isMounted(mountPoint) {
			return mounted.has(mountPoint);
		},
	};
	return { controller, steps, mounted };
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** The command the check gives for detaching the test image at `mountPoint` by hand, as a pattern. */
function detachPattern(mountPoint: string): string {
	const folder = `"?${escapeRegExp(mountPoint)}"?`;
	return process.platform === "darwin" ? `hdiutil detach ${folder}` : `(sudo )?umount ${folder}`;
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
		const { controller, steps, mounted } = recordingController();
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.deepEqual(steps, ["createImage", "mount", "unmount"]);
		assert.equal(result.ok, true);
		assert.equal(result.message, `Made, mounted and detached a test disk image in "${dir}".`);
		assert.equal(result.code, undefined);
		assert.equal(mounted.size, 0);
		assert.deepEqual(leftovers(dir), []);
		assert.equal((statSync(dir).mode & 0o777).toString(8), "700", "the image folder it made is private");
	});

	for (const failAt of ["createImage", "mount", "unmount"] as const) {
		it(`reports failed with the error and its code when ${failAt} fails, and cleans up`, async () => {
			const dir = imageDir();
			const { controller, steps, mounted } = recordingController({ failAt });
			const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
			assert.equal(result.ok, false);
			assert.equal(result.code, "privileges");
			assert.equal(result.message, `Atomic can't mount worktree images here: ${failAt} was refused.`);
			assert.deepEqual(leftovers(dir), []);
			assert.equal(mounted.size, 0);
			if (failAt === "mount") assert.deepEqual(steps, ["createImage", "mount"], "nothing to detach");
			if (failAt === "unmount")
				assert.deepEqual(steps, ["createImage", "mount", "unmount", "unmount"], "detach tried again");
		});
	}

	it("leaves the test image and its folder alone while the image stays mounted, and says how to detach it", async () => {
		const dir = imageDir();
		const { controller, steps, mounted } = recordingController({ failAt: "unmount", refusedDetaches: 2 });
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.equal(result.ok, false);
		assert.equal(result.code, "privileges");
		assert.deepEqual(steps, ["createImage", "mount", "unmount", "unmount"]);
		assert.equal(leftovers(dir).length, 1);
		const folder = join(dir, leftovers(dir)[0]!);
		const mountPoint = join(folder, "mnt");
		assert.deepEqual([...mounted], [mountPoint]);
		assert.ok(
			readdirSync(folder).some((name) => name.startsWith("test.")),
			"the image file is still there",
		);
		assert.ok(existsSync(join(mountPoint, "on-the-volume")), "nothing on the mounted volume was removed");
		assert.match(
			result.message,
			new RegExp(
				`^Atomic can't mount worktree images here: unmount was refused\\. The test image is still mounted at "${escapeRegExp(mountPoint)}", so Atomic left "${escapeRegExp(folder)}" as it is\\. Detach it with \`${detachPattern(mountPoint)}\`; the next check removes the folder\\.$`,
				"u",
			),
		);
	});

	it("doesn't trust a detach that leaves the image mounted", async () => {
		const dir = imageDir();
		const { controller, mounted } = recordingController({ detachLeavesMounted: true });
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.equal(result.ok, false);
		assert.equal(result.code, "io");
		assert.match(
			result.message,
			/^Atomic can't detach worktree images here: the test image stayed mounted after it was detached\. The test image is still mounted at /u,
		);
		assert.equal(mounted.size, 1);
		assert.equal(leftovers(dir).length, 1);
		assert.ok(existsSync(join([...mounted][0]!, "on-the-volume")), "nothing on the mounted volume was removed");
	});

	it("detaches an image that a failed mount attached anyway before it removes anything", async () => {
		const dir = imageDir();
		const { controller, steps, mounted } = recordingController({ failAt: "mount", attachThenFail: true });
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.equal(result.ok, false);
		assert.equal(result.message, "Atomic can't mount worktree images here: mount was refused.");
		assert.deepEqual(steps, ["createImage", "mount", "unmount"]);
		assert.equal(mounted.size, 0);
		assert.deepEqual(leftovers(dir), []);

		const stuck = recordingController({ failAt: "mount", attachThenFail: true, detachLeavesMounted: true });
		const kept = await checkSnapshotMounting({ imageDir: dir, mountController: stuck.controller });
		assert.equal(kept.ok, false);
		assert.match(
			kept.message,
			/^Atomic can't mount worktree images here: mount was refused\. The test image is still mounted at /u,
		);
		assert.equal(leftovers(dir).length, 1);
		assert.ok(existsSync(join([...stuck.mounted][0]!, "on-the-volume")), "nothing on the mounted volume was removed");
	});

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

	it("removes what a killed check left, but not another running check's folder or one with a volume still mounted", async () => {
		const dir = imageDir();
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const owner = await tempOwnerName();
		const tag = owner.split("-")[1];
		const dead = join(dir, `.atomic-mount-check-999999999-${tag}-abc`);
		const live = join(dir, `.atomic-mount-check-${process.pid}-${tag}-def`);
		const deadStillMounted = join(dir, `.atomic-mount-check-999999998-${tag}-ghi`);
		mkdirSync(join(dead, "mnt"), { recursive: true });
		mkdirSync(live);
		mkdirSync(join(deadStillMounted, "mnt"), { recursive: true });
		writeFileSync(join(deadStillMounted, "mnt", "on-the-volume"), "volume");
		const { controller, mounted } = recordingController();
		mounted.add(join(deadStillMounted, "mnt"));
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.equal(result.ok, true);
		assert.equal(existsSync(dead), false);
		assert.equal(existsSync(live), true);
		assert.ok(
			existsSync(join(deadStillMounted, "mnt", "on-the-volume")),
			"a folder with a volume mounted in it is never walked",
		);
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
