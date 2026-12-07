import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "vitest";
import {
	CONTAINER_MOUNT_FIX,
	createDefaultMountController,
	imageExtensionForFormat,
	NEW_IMAGE_PREFIX,
	platformImageFormat,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";
import { tempOwnerName } from "../../packages/coding-agent/src/core/snapshots/markers.ts";
import { checkSnapshotMounting } from "../../packages/coding-agent/src/core/snapshots/mount-check.ts";
import { SnapshotError, type SnapshotMountController } from "../../packages/coding-agent/src/core/snapshots/types.ts";

type Step = "createImage" | "mount" | "unmount";

/**
 * A mount controller that records each step, makes the image as a plain file, and keeps track of which images are
 * attached (as `/dev/loop9`) and which folders show a volume. A mounted volume shows a file in its mount folder, which
 * goes away when the volume is detached.
 */
function recordingController(
	options: {
		/** The step that is refused. */
		readonly failAt?: Step;
		/** How many detaches are refused when `failAt` is "unmount" (default: one). */
		readonly refusedDetaches?: number;
		/** The mount attaches the volume and then fails. */
		readonly attachThenFail?: boolean;
		/** The mount attaches the image and fails before its folder shows the volume. */
		readonly attachWithoutFolder?: boolean;
		/** A detach reports success but leaves the volume mounted. */
		readonly detachLeavesMounted?: boolean;
		/** A detach only acts on a folder that shows a volume, so an image attached without one stays attached. */
		readonly detachByFolderOnly?: boolean;
		/** Listing the devices an image is attached as fails. */
		readonly devicesUnknown?: boolean;
		/** After a detach, how many more times the device still shows attached, as while Linux clears a loop device. */
		readonly lingeringReads?: number;
	} = {},
): { controller: SnapshotMountController; steps: Step[]; mounted: Set<string>; attached: Set<string> } {
	const steps: Step[] = [];
	const mounted = new Set<string>();
	const attached = new Set<string>();
	let refusals = options.failAt === "unmount" ? (options.refusedDetaches ?? 1) : 0;
	let lingering = 0;
	const refuse = (name: Step): never => {
		throw new SnapshotError({ code: "io", message: `${name} was refused.`, retryable: false });
	};
	const controller: SnapshotMountController = {
		async createImage({ imagePath }) {
			steps.push("createImage");
			if (options.failAt === "createImage") refuse("createImage");
			writeFileSync(imagePath, "image");
		},
		async mount({ imagePath, mountPoint }) {
			assert.ok(statSync(mountPoint).isDirectory(), "the mount folder exists before the mount");
			steps.push("mount");
			if (options.failAt === "mount" && !options.attachThenFail && !options.attachWithoutFolder) refuse("mount");
			attached.add(imagePath);
			if (options.attachWithoutFolder) refuse("mount");
			mounted.add(mountPoint);
			writeFileSync(join(mountPoint, "on-the-volume"), "volume");
			if (options.attachThenFail) refuse("mount");
		},
		async unmount({ imagePath, mountPoint }) {
			steps.push("unmount");
			if (refusals > 0) {
				refusals -= 1;
				refuse("unmount");
			}
			if (options.detachLeavesMounted) return;
			if (options.detachByFolderOnly && !mounted.has(mountPoint)) return;
			if (mounted.delete(mountPoint)) rmSync(join(mountPoint, "on-the-volume"), { force: true });
			if (attached.delete(imagePath)) lingering = options.lingeringReads ?? 0;
		},
		async isMounted(mountPoint) {
			return mounted.has(mountPoint);
		},
		async attachedDevices(imagePath) {
			if (options.devicesUnknown) throw new Error("can't list attached images");
			if (lingering > 0) {
				lingering -= 1;
				return ["/dev/loop9"];
			}
			return attached.has(imagePath) ? ["/dev/loop9"] : [];
		},
	};
	return { controller, steps, mounted, attached };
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
			assert.equal(result.code, "io");
			assert.equal(result.message, `Atomic can't mount worktree images here: ${failAt} was refused.`);
			assert.deepEqual(leftovers(dir), []);
			assert.equal(mounted.size, 0);
			if (failAt === "mount") assert.deepEqual(steps, ["createImage", "mount"], "nothing to detach");
			if (failAt === "unmount")
				assert.deepEqual(steps, ["createImage", "mount", "unmount", "unmount"], "detach tried again");
		});
	}

	it("keeps its folder when a failed image creation left a new image there it couldn't settle", async () => {
		const dir = imageDir();
		const { controller } = recordingController();
		const result = await checkSnapshotMounting({
			imageDir: dir,
			mountController: {
				...controller,
				async createImage({ imagePath }) {
					mkdirSync(join(dirname(imagePath), `${NEW_IMAGE_PREFIX}1-kept`));
					throw new SnapshotError({ code: "io", message: "the creation was refused", retryable: false });
				},
			},
		});
		assert.equal(result.ok, false);
		assert.equal(leftovers(dir).length, 1, "the folder holding the kept image stays");
		assert.deepEqual(readdirSync(join(dir, leftovers(dir)[0]!)), [`${NEW_IMAGE_PREFIX}1-kept`]);
	});

	it("leaves the test image and its folder alone while the image stays mounted, and says how to detach it", async () => {
		const dir = imageDir();
		const { controller, steps, mounted } = recordingController({ failAt: "unmount", refusedDetaches: 2 });
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.equal(result.ok, false);
		assert.equal(result.code, "io");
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
			/^Atomic can't detach worktree images here: the test image stayed in use after it was detached\. The test image is still mounted at /u,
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

	it("detaches an image that a failed mount attached without showing it at the folder, before it removes anything", async () => {
		const dir = imageDir();
		const { controller, steps, attached } = recordingController({ attachWithoutFolder: true });
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.equal(result.ok, false);
		assert.equal(result.message, "Atomic can't mount worktree images here: mount was refused.");
		assert.deepEqual(
			steps,
			["createImage", "mount", "unmount"],
			"the image is detached though the folder looks empty",
		);
		assert.equal(attached.size, 0);
		assert.deepEqual(leftovers(dir), []);
	});

	it("leaves an image that is attached with an empty folder, and gives the command that detaches the device", async () => {
		const dir = imageDir();
		const { controller, attached } = recordingController({ attachWithoutFolder: true, detachByFolderOnly: true });
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.equal(result.ok, false);
		assert.equal(attached.size, 1);
		assert.equal(leftovers(dir).length, 1);
		const folder = join(dir, leftovers(dir)[0]!);
		assert.ok(
			readdirSync(folder).some((name) => name.startsWith("test.")),
			"the attached image file is still there",
		);
		const detach = process.platform === "darwin" ? "hdiutil detach /dev/loop9" : "(sudo )?losetup -d /dev/loop9";
		assert.match(
			result.message,
			new RegExp(
				`^Atomic can't mount worktree images here: mount was refused\\. The test image is still attached as /dev/loop9, so Atomic left "${escapeRegExp(folder)}" as it is\\. Detach it with \`${detach}\`; the next check removes the folder\\.$`,
				"u",
			),
		);
	});

	it("waits briefly for a loop device that the detach released to go away", async () => {
		const dir = imageDir();
		const { controller, steps } = recordingController({ lingeringReads: 3 });
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.equal(result.ok, true, result.message);
		assert.deepEqual(steps, ["createImage", "mount", "unmount"]);
		assert.deepEqual(leftovers(dir), []);
	});

	it("leaves the test image when it can't tell whether a failed mount left it attached", async () => {
		const dir = imageDir();
		const { controller } = recordingController({ attachWithoutFolder: true, devicesUnknown: true });
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.equal(result.ok, false);
		assert.match(
			result.message,
			/^Atomic can't mount worktree images here: mount was refused\. The test image may still be attached \(Atomic couldn't tell\), so Atomic left ".+" as it is\. Find it /u,
		);
		assert.equal(leftovers(dir).length, 1);
	});

	it("gives a refusal that already says what stops mounting, and the fix, as it is", async () => {
		const refusals = [
			{
				code: "state-folder-not-private",
				message:
					'Atomic won\'t use the snapshot state folder "C:\\dev\\snapshots" because another account or group can rename or delete the folder "C:\\dev" above it.',
			},
			{
				code: "privileges",
				message:
					"Mounting worktree images on Windows needs an Administrator shell or a mount helper: run Atomic as Administrator, or set snapshots.mountHelper.",
			},
			{
				code: "missing-tool",
				message: "Atomic needs `mkfs.xfs` (from the xfsprogs package) to make worktree disk images.",
			},
		] as const;
		for (const refusal of refusals) {
			const controller: SnapshotMountController = {
				async createImage() {
					throw new SnapshotError({ ...refusal, retryable: false });
				},
				async mount() {},
				async unmount() {},
			};
			const result = await checkSnapshotMounting({ imageDir: imageDir(), mountController: controller });
			assert.equal(result.ok, false);
			assert.equal(result.code, refusal.code);
			assert.equal(result.message, refusal.message, 'no "Atomic can\'t mount worktree images here" in front');
		}
	});

	it.skipIf(process.platform !== "linux")(
		"in a container, adds the flags that let it mount only to a mount command's own error, not to a refusal",
		async () => {
			const fails = (code: "privileges" | "io", message: string): SnapshotMountController => ({
				async createImage() {
					throw new SnapshotError({ code, message, retryable: false });
				},
				async mount() {},
				async unmount() {},
			});
			const busy =
				"Every loop device this container has (/dev/loop0 to /dev/loop7) is in use, so mount couldn't set one up for the worktree image (mount: failed to setup loop device). Give the container the host's next free loop device as well.";
			const missing = `This container has /dev/loop-control but not the loop devices themselves (/dev/loop0 and so on), so mount couldn't set one up for the worktree image (mount: failed to setup loop device). ${CONTAINER_MOUNT_FIX}`;
			const saved = process.env.container;
			process.env.container = "docker";
			try {
				const busyCheck = await checkSnapshotMounting({
					imageDir: imageDir(),
					mountController: fails("privileges", busy),
				});
				assert.equal(busyCheck.message, busy, "the container already has those flags");
				const missingCheck = await checkSnapshotMounting({
					imageDir: imageDir(),
					mountController: fails("privileges", missing),
				});
				assert.equal(missingCheck.message, missing, "the flags it lacks, once");
				const mountError = await checkSnapshotMounting({
					imageDir: imageDir(),
					mountController: fails("io", "Failed to mount: mount: special device does not exist."),
				});
				assert.equal(
					mountError.message,
					`Atomic can't mount worktree images here: Failed to mount: mount: special device does not exist. ${CONTAINER_MOUNT_FIX}`,
				);
			} finally {
				if (saved === undefined) delete process.env.container;
				else process.env.container = saved;
			}
		},
	);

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

	it("removes what a killed check left, but not another running check's folder or one whose image is still in use", async () => {
		const dir = imageDir();
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const owner = await tempOwnerName();
		const tag = owner.split("-")[1];
		const dead = join(dir, `.atomic-mount-check-999999999-${tag}-abc`);
		const live = join(dir, `.atomic-mount-check-${process.pid}-${tag}-def`);
		const deadStillMounted = join(dir, `.atomic-mount-check-999999998-${tag}-ghi`);
		const deadStillAttached = join(dir, `.atomic-mount-check-999999997-${tag}-jkl`);
		const attachedImage = join(deadStillAttached, `test${imageExtensionForFormat(platformImageFormat())}`);
		mkdirSync(join(dead, "mnt"), { recursive: true });
		mkdirSync(live);
		mkdirSync(join(deadStillMounted, "mnt"), { recursive: true });
		writeFileSync(join(deadStillMounted, "mnt", "on-the-volume"), "volume");
		mkdirSync(join(deadStillAttached, "mnt"), { recursive: true });
		writeFileSync(attachedImage, "image");
		const { controller, mounted, attached } = recordingController();
		mounted.add(join(deadStillMounted, "mnt"));
		attached.add(attachedImage);
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.equal(result.ok, true);
		assert.equal(existsSync(dead), false);
		assert.equal(existsSync(live), true);
		assert.ok(
			existsSync(join(deadStillMounted, "mnt", "on-the-volume")),
			"a folder with a volume mounted in it is never walked",
		);
		assert.ok(existsSync(attachedImage), "an image still attached, with an empty folder, isn't removed");
	});

	it("keeps a killed check's folder when it can't tell whether its image is attached, and says how to find out", async () => {
		const dir = imageDir();
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const tag = (await tempOwnerName()).split("-")[1];
		const dead = join(dir, `.atomic-mount-check-999999996-${tag}-mno`);
		const deadImage = join(dead, `test${imageExtensionForFormat(platformImageFormat())}`);
		mkdirSync(join(dead, "mnt"), { recursive: true });
		writeFileSync(deadImage, "image");
		// A controller that can't list the devices an image is attached as.
		const { attachedDevices: _unused, ...noDeviceInfo } = recordingController().controller;
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: noDeviceInfo });
		assert.equal(result.ok, true);
		assert.ok(existsSync(deadImage), "its image isn't removed");
		const find =
			process.platform === "darwin"
				? "Find it in `hdiutil info`"
				: `Find it with \`losetup -j "?${escapeRegExp(deadImage)}"?\``;
		assert.match(
			result.message,
			new RegExp(
				`^Made, mounted and detached a test disk image in ".+"\\. A test image an earlier check left may still be attached \\(Atomic couldn't tell\\), so Atomic left "${escapeRegExp(dead)}" as it is\\. ${find}`,
				"u",
			),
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

/** Runs a command as root: directly when this process is root, else through `sudo -n`. */
function asRoot(command: string, args: readonly string[]) {
	return process.getuid?.() === 0
		? spawnSync(command, args, { encoding: "utf8" })
		: spawnSync("sudo", ["-n", command, ...args], { encoding: "utf8" });
}

const canAttachLoop =
	process.platform === "linux" &&
	existsSync("/dev/loop-control") &&
	(process.getuid?.() === 0 || spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0);

describe.skipIf(!canAttachLoop)("the Linux controller lists the loop devices an image is attached as", () => {
	it("names the device while the image is attached without a mount, and nothing once it's detached", async (context) => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-loop-devices-"));
		const imagePath = join(dir, "test.img");
		writeFileSync(imagePath, "");
		truncateSync(imagePath, 1024 * 1024);
		const attach = asRoot("losetup", ["-f", "--show", imagePath]);
		if (attach.status !== 0) {
			rmSync(dir, { recursive: true, force: true });
			context.skip();
		}
		const device = attach.stdout.trim();
		try {
			const controller = createDefaultMountController("linux");
			assert.deepEqual(await controller.attachedDevices!(imagePath), [device]);
			assert.equal(asRoot("losetup", ["-d", device]).status, 0);
			// The kernel lets go of a detached loop device's file shortly after `losetup -d` returns.
			let devices = await controller.attachedDevices!(imagePath);
			for (let waited = 0; devices.length > 0 && waited < 5000; waited += 100) {
				await new Promise((done) => setTimeout(done, 100));
				devices = await controller.attachedDevices!(imagePath);
			}
			assert.deepEqual(devices, []);
		} finally {
			asRoot("losetup", ["-d", device]);
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
