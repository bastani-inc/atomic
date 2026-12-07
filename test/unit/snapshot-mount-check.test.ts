import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmdirSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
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
import { quoteShellWord } from "../../packages/coding-agent/src/utils/shell-word.ts";
import { windowsPowerShellEnvironment } from "../../packages/coding-agent/src/utils/windows-powershell.ts";

/** Images Windows gives no answer about, as when PowerShell can't run: neither their folder nor their attachment. */
const windowsSilentAbout = vi.hoisted(() => new Set<string>());

vi.mock("../../packages/coding-agent/src/core/snapshots/image-platform.ts", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/image-platform.ts")>();
	return {
		...actual,
		readWindowsAttachment: async (imagePath: string, mountPoint: string) =>
			windowsSilentAbout.has(imagePath)
				? { folderMounted: undefined, devices: undefined }
				: actual.readWindowsAttachment(imagePath, mountPoint),
	};
});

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
		let deviceReads = 0;
		const counted: SnapshotMountController = {
			...controller,
			async attachedDevices(imagePath) {
				deviceReads += 1;
				return controller.attachedDevices!(imagePath);
			},
		};
		const started = performance.now();
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: counted });
		const elapsed = performance.now() - started;
		assert.deepEqual(steps, ["createImage", "mount", "unmount"]);
		assert.equal(result.ok, true);
		assert.equal(result.message, `Made, mounted and detached a test disk image in "${dir}".`);
		assert.equal(result.code, undefined);
		assert.ok(result.ms >= 0 && result.ms <= Math.ceil(elapsed), `took ${result.ms} ms of the ${elapsed} ms it ran`);
		assert.equal(deviceReads, 1, "no device lingered, so it didn't wait for one");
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

	it("leaves an image that is attached with an empty folder, and gives the command that detaches its devices", async () => {
		const dir = imageDir();
		const { controller, attached } = recordingController({ attachWithoutFolder: true, detachByFolderOnly: true });
		const twoDevices: SnapshotMountController = {
			...controller,
			async attachedDevices(imagePath) {
				return attached.has(imagePath) ? ["/dev/loop9", "/dev/loop10"] : [];
			},
		};
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: twoDevices });
		assert.equal(result.ok, false);
		assert.equal(attached.size, 1);
		assert.equal(leftovers(dir).length, 1);
		const folder = join(dir, leftovers(dir)[0]!);
		assert.ok(
			readdirSync(folder).some((name) => name.startsWith("test.")),
			"the attached image file is still there",
		);
		const detach =
			process.platform === "darwin"
				? "hdiutil detach /dev/loop9 && hdiutil detach /dev/loop10"
				: "(sudo )?losetup -d /dev/loop9 /dev/loop10";
		assert.match(
			result.message,
			new RegExp(
				`^Atomic can't mount worktree images here: mount was refused\\. The test image is still attached as /dev/loop9, /dev/loop10, so Atomic left "${escapeRegExp(folder)}" as it is\\. Detach it with \`${detach}\`; the next check removes the folder\\.$`,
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
		const kept =
			"A test image an earlier check left is still (?:mounted at|attached as) [^`]+`[^`]+`; the next check removes the folder\\.";
		assert.match(
			result.message,
			new RegExp(`^Made, mounted and detached a test disk image in "${escapeRegExp(dir)}"\\. ${kept} ${kept}$`, "u"),
			"each folder it kept, said once, one space apart",
		);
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

	it("checks a mount controller it is given even when a mount helper is set: the controller mounts", async () => {
		const dir = imageDir();
		const { controller, steps } = recordingController();
		const result = await checkSnapshotMounting({
			imageDir: dir,
			mountHelper: "/run/atomic-mount.sock",
			mountController: controller,
		});
		assert.equal(result.ok, true, result.message);
		assert.deepEqual(steps, ["createImage", "mount", "unmount"]);
	});

	it("reports a mount controller that can't make disk images, and makes nothing", async () => {
		const dir = imageDir();
		const result = await checkSnapshotMounting({
			imageDir: dir,
			mountController: { async mount() {}, async unmount() {} },
		});
		assert.equal(result.ok, false);
		assert.equal(result.code, "io");
		assert.equal(
			result.message,
			"Atomic can't mount worktree images here: The mount controller can't make disk images, so Atomic can't test mounting.",
		);
		assert.equal(existsSync(dir), false, "nothing is made");
	});

	it("counts a mount folder that shows another device, or one it can't read, as mounted, whatever the controller says", async () => {
		for (const shows of ["another device", "a folder it can't read"] as const) {
			const dir = imageDir();
			const steps: string[] = [];
			const controller: SnapshotMountController = {
				async createImage({ imagePath }) {
					writeFileSync(imagePath, "image");
				},
				async mount({ mountPoint }) {
					steps.push("mount");
					// What stat sees at a folder a volume is mounted at, or at a folder it can't read (a link to itself).
					rmdirSync(mountPoint);
					symlinkSync(shows === "another device" ? "/dev" : mountPoint, mountPoint);
				},
				async unmount() {
					steps.push("unmount");
				},
				async isMounted() {
					return false;
				},
				async attachedDevices() {
					return [];
				},
			};
			const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
			assert.equal(result.ok, false, shows);
			assert.equal(result.code, "io", shows);
			assert.deepEqual(steps, ["mount", "unmount", "unmount"], `${shows}: detached once more before it gave up`);
			assert.equal(leftovers(dir).length, 1, shows);
			const folder = join(dir, leftovers(dir)[0]!);
			const mnt = join(folder, "mnt");
			const said =
				shows === "another device"
					? `Atomic can't detach worktree images here: the test image stayed in use after it was detached. The test image is still mounted at "${mnt}"`
					: `Atomic can't tell whether worktree images detach here. The test image may still be mounted at "${mnt}" (Atomic couldn't read the folder)`;
			assert.ok(result.message.startsWith(`${said}, so Atomic left "${folder}" as it is. `), result.message);
		}
	});

	it("when the controller can't say whether the folder shows a volume, counts a folder still there as mounted, and one the detach took away as not", async () => {
		const stillThere = recordingController();
		const unsure: SnapshotMountController = {
			...stillThere.controller,
			async isMounted() {
				throw new Error("can't read the mount table");
			},
		};
		const dir = imageDir();
		const kept = await checkSnapshotMounting({ imageDir: dir, mountController: unsure });
		assert.equal(kept.ok, false);
		assert.deepEqual(stillThere.steps, ["createImage", "mount", "unmount", "unmount"]);
		assert.equal(leftovers(dir).length, 1);
		const keptFolder = join(dir, leftovers(dir)[0]!);
		assert.ok(
			kept.message.startsWith(
				`Atomic can't tell whether worktree images detach here. The test image may still be mounted at "${join(keptFolder, "mnt")}" (Atomic couldn't ask the mount controller whether it is), so Atomic left "${keptFolder}" as it is. `,
			),
			kept.message,
		);

		const takenAway = recordingController();
		const removesFolder: SnapshotMountController = {
			...takenAway.controller,
			isMounted: unsure.isMounted,
			async unmount(options) {
				await takenAway.controller.unmount(options);
				rmdirSync(options.mountPoint);
			},
		};
		const otherDir = imageDir();
		const removed = await checkSnapshotMounting({ imageDir: otherDir, mountController: removesFolder });
		assert.equal(removed.ok, true, removed.message);
		assert.deepEqual(leftovers(otherDir), []);
	});

	it("a failure before the mount reads nothing back and leaves nothing, even with a controller that can't list devices", async () => {
		const dir = imageDir();
		const { controller, steps } = recordingController({ failAt: "createImage", devicesUnknown: true });
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.equal(result.ok, false);
		assert.equal(result.message, "Atomic can't mount worktree images here: createImage was refused.");
		assert.deepEqual(steps, ["createImage"], "nothing to detach");
		assert.deepEqual(leftovers(dir), []);
	});

	it("without a list of the devices an image is attached as, takes only a detach that succeeded as proof it isn't", async () => {
		const withoutList = (options: Parameters<typeof recordingController>[0]) => {
			const recorded = recordingController(options);
			const { attachedDevices: _unused, ...controller } = recorded.controller;
			return { ...recorded, controller };
		};

		const checked = withoutList({});
		const okDir = imageDir();
		const ok = await checkSnapshotMounting({ imageDir: okDir, mountController: checked.controller });
		assert.equal(ok.ok, true, ok.message);
		assert.deepEqual(checked.steps, ["createImage", "mount", "unmount"], "its own detach succeeded");
		assert.deepEqual(leftovers(okDir), []);

		const refusedMount = withoutList({ failAt: "mount" });
		const refusedDir = imageDir();
		const refused = await checkSnapshotMounting({ imageDir: refusedDir, mountController: refusedMount.controller });
		assert.equal(refused.message, "Atomic can't mount worktree images here: mount was refused.");
		assert.deepEqual(
			refusedMount.steps,
			["createImage", "mount", "unmount"],
			"detached to be sure after the refusal",
		);
		assert.deepEqual(leftovers(refusedDir), []);

		const stuck = withoutList({ attachWithoutFolder: true, failAt: "unmount" });
		const stuckDir = imageDir();
		const kept = await checkSnapshotMounting({ imageDir: stuckDir, mountController: stuck.controller });
		assert.equal(stuck.attached.size, 1);
		assert.equal(leftovers(stuckDir).length, 1, "a refused detach proves nothing");
		assert.match(
			kept.message,
			/^Atomic can't mount worktree images here: mount was refused\. The test image may still be attached \(Atomic couldn't tell\), so Atomic left /u,
		);
	});

	it("puts what an earlier check left after the failure, one space apart", async () => {
		const dir = imageDir();
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const tag = (await tempOwnerName()).split("-")[1];
		const earlier = join(dir, `.atomic-mount-check-999999995-${tag}-pqr`);
		mkdirSync(join(earlier, "mnt"), { recursive: true });
		const { controller, mounted } = recordingController({ failAt: "mount" });
		mounted.add(join(earlier, "mnt"));
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.match(
			result.message,
			new RegExp(
				`^Atomic can't mount worktree images here: mount was refused\\. A test image an earlier check left is still mounted at "${escapeRegExp(join(earlier, "mnt"))}", so Atomic left "${escapeRegExp(earlier)}" as it is\\. Detach it with \`${detachPattern(join(earlier, "mnt"))}\`; the next check removes the folder\\.$`,
				"u",
			),
		);
	});

	it.skipIf(process.platform !== "linux")(
		"words the detach command with sudo only when it doesn't run as root",
		async () => {
			for (const [uid, sudo] of [
				[1000, "sudo "],
				[0, ""],
			] as const) {
				const dir = imageDir();
				const { controller } = recordingController({ failAt: "unmount", refusedDetaches: 2 });
				let asUid: { mockRestore(): void } | undefined;
				const result = await checkSnapshotMounting({
					imageDir: dir,
					mountController: {
						...controller,
						async unmount(options) {
							// The folders are checked as this process's own account; only the words of the command change.
							asUid ??= vi.spyOn(process, "getuid").mockReturnValue(uid);
							await controller.unmount(options);
						},
					},
				}).finally(() => asUid?.mockRestore());
				const mountPoint = join(dir, leftovers(dir)[0]!, "mnt");
				assert.ok(
					result.message.includes(`Detach it with \`${sudo}umount ${quoteShellWord(mountPoint)}\`;`),
					`uid ${uid}: ${result.message}`,
				);
			}
		},
	);

	it.skipIf(process.platform !== "linux")(
		"without a mount controller, names the Linux image tools it lacks before it makes anything",
		async () => {
			const dir = imageDir();
			const noTools = mkdtempSync(join(tmpdir(), "atomic-no-tools-"));
			dirs.push(noTools);
			const path = process.env.PATH;
			process.env.PATH = noTools;
			try {
				const result = await checkSnapshotMounting({ imageDir: dir });
				assert.equal(result.ok, false);
				assert.equal(result.code, "missing-tool");
				assert.match(result.message, /^Atomic needs `mkfs\.xfs` \(from the xfsprogs package\)/u);
				assert.equal(existsSync(dir), false, "nothing is made");
			} finally {
				process.env.PATH = path;
			}
		},
	);

	it.skipIf(process.platform !== "linux")(
		"uses a mount controller it is given as it is, without asking for the Linux image tools",
		async () => {
			const noTools = mkdtempSync(join(tmpdir(), "atomic-no-tools-"));
			dirs.push(noTools);
			const { controller, steps } = recordingController();
			const path = process.env.PATH;
			process.env.PATH = noTools;
			try {
				const result = await checkSnapshotMounting({ imageDir: imageDir(), mountController: controller });
				assert.equal(result.ok, true, result.message);
				assert.deepEqual(steps, ["createImage", "mount", "unmount"]);
			} finally {
				process.env.PATH = path;
			}
		},
	);

	it.skipIf(process.platform === "linux")(
		"outside Linux, adds no container's mount flags to a mount command's error",
		async () => {
			const saved = process.env.container;
			process.env.container = "docker";
			try {
				const result = await checkSnapshotMounting({
					imageDir: imageDir(),
					mountController: {
						async createImage() {
							throw new SnapshotError({
								code: "io",
								message: "Failed to mount: no such device.",
								retryable: false,
							});
						},
						async mount() {},
						async unmount() {},
					},
				});
				assert.equal(result.message, "Atomic can't mount worktree images here: Failed to mount: no such device.");
			} finally {
				if (saved === undefined) delete process.env.container;
				else process.env.container = saved;
			}
		},
	);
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

const hasMkfsXfs = (process.env.PATH ?? "")
	.split(delimiter)
	.some((folder) => folder !== "" && existsSync(join(folder, "mkfs.xfs")));

describe.skipIf(!canAttachLoop || !hasMkfsXfs)("checking mounting with Atomic's own Linux controller", () => {
	it("makes, mounts and detaches an XFS test image, and leaves nothing behind", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-mount-check-linux-"));
		try {
			const dir = join(root, "images");
			const result = await checkSnapshotMounting({ imageDir: dir });
			assert.equal(result.ok, true, result.message);
			assert.equal(result.message, `Made, mounted and detached a test disk image in "${dir}".`);
			assert.deepEqual(readdirSync(dir), []);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 120_000);
});

/** The folder a killed check left in `dir`, named as `tempOwnerName` names this machine's folders. */
async function earlierCheckFolder(dir: string, name: string, options: { readonly mountFolder: boolean }) {
	const tag = (await tempOwnerName()).split("-")[1];
	const folder = join(dir, `.atomic-mount-check-999999990-${tag}-${name}`);
	mkdirSync(options.mountFolder ? join(folder, "mnt") : folder, { recursive: true });
	return { folder, imagePath: join(folder, "test.vhdx"), mountPoint: join(folder, "mnt") };
}

/** What the check says about a folder an earlier check left, on Windows. */
function leftOnWindows(folder: string, where: string, fix: string): string {
	return `A test image an earlier check left ${where}, so Atomic left "${folder}" as it is. ${fix}; the next check removes the folder.`;
}

const dismountCommand = (imagePath: string) =>
	`Detach it with \`Dismount-DiskImage -ImagePath ${quoteShellWord(imagePath, "win32")}\``;

const findAndDismountCommand = (imagePath: string) =>
	`Check with \`Get-DiskImage -ImagePath ${quoteShellWord(imagePath, "win32")}\` and detach it with \`Dismount-DiskImage -ImagePath ${quoteShellWord(imagePath, "win32")}\``;

describe.skipIf(process.platform !== "win32")("checking mounting on Windows", () => {
	const roots: string[] = [];
	afterEach(() => {
		while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
	});
	function imageDir(): string {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "atomic-mount-check-win-")));
		roots.push(root);
		const dir = join(root, "images");
		mkdirSync(dir);
		return dir;
	}

	it("asks a mount controller it is given, not Windows's own disk tools, whether the test image is still attached", async () => {
		const dir = imageDir();
		const { controller, steps } = recordingController();
		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.equal(result.ok, true, result.message);
		assert.deepEqual(steps, ["createImage", "mount", "unmount"]);
		assert.deepEqual(readdirSync(dir), []);
	});

	it("keeps an earlier check's folder when PowerShell can't say whether its image is in use", {
		timeout: 300_000,
	}, async () => {
		const dir = imageDir();
		const withFolder = await earlierCheckFolder(dir, "a", { mountFolder: true });
		const withoutFolder = await earlierCheckFolder(dir, "b", { mountFolder: false });
		windowsSilentAbout.add(withFolder.imagePath).add(withoutFolder.imagePath);
		let message: string;
		try {
			message = (await checkSnapshotMounting({ imageDir: dir })).message;
		} finally {
			windowsSilentAbout.clear();
		}
		assert.ok(
			message.includes(
				leftOnWindows(
					withFolder.folder,
					`may still be mounted at "${withFolder.mountPoint}" (Atomic couldn't ask Windows whether it is)`,
					dismountCommand(withFolder.imagePath),
				),
			),
			`a folder that may show a volume: ${message}`,
		);
		assert.ok(
			message.includes(
				leftOnWindows(
					withoutFolder.folder,
					"may still be attached (Atomic couldn't tell)",
					findAndDismountCommand(withoutFolder.imagePath),
				),
			),
			`no folder to show one, and an image that may be attached: ${message}`,
		);
		assert.ok(existsSync(withFolder.folder) && existsSync(withoutFolder.folder));
	});
});

const isElevatedWindows = (): boolean =>
	process.platform === "win32" && spawnSync("net", ["session"], { stdio: "ignore" }).status === 0;

/** Runs PowerShell with `$env:ATOMIC_TEST_IMAGE` set to `imagePath`. */
function powershellOnImage(command: string, imagePath: string) {
	return spawnSync("powershell.exe", ["-NoProfile", "-Command", command], {
		encoding: "utf8",
		env: windowsPowerShellEnvironment({ ...process.env, ATOMIC_TEST_IMAGE: imagePath }),
	});
}

describe.skipIf(!isElevatedWindows())("checking mounting on Windows with Atomic's own controller", () => {
	const roots: string[] = [];
	const attachedImages: string[] = [];
	afterEach(() => {
		for (const imagePath of attachedImages.splice(0))
			powershellOnImage("Dismount-DiskImage -ImagePath $env:ATOMIC_TEST_IMAGE | Out-Null", imagePath);
		while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
	});

	it("checks with a VHDX, and keeps an earlier check's folder while its image is mounted, attached or unreadable", async () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "atomic-mount-check-win-")));
		roots.push(root);
		const dir = join(root, "images");
		mkdirSync(dir);
		const controller = createDefaultMountController("win32");
		const format = "vhdx-ntfs" as const;
		const sizeBytes = 512 * 1024 * 1024;
		// Mounted at its folder.
		const mounted = await earlierCheckFolder(dir, "a", { mountFolder: true });
		await controller.createImage!({ imagePath: mounted.imagePath, sizeBytes, format });
		attachedImages.push(mounted.imagePath);
		await controller.mount({ imagePath: mounted.imagePath, mountPoint: mounted.mountPoint, format });
		// Attached, with no folder showing it.
		const attached = await earlierCheckFolder(dir, "b", { mountFolder: true });
		await controller.createImage!({ imagePath: attached.imagePath, sizeBytes, format });
		attachedImages.push(attached.imagePath);
		const attach = powershellOnImage(
			"Mount-DiskImage -ImagePath $env:ATOMIC_TEST_IMAGE -NoDriveLetter | Out-Null",
			attached.imagePath,
		);
		assert.equal(attach.status, 0, attach.stderr);
		// A file Windows can't read as a disk image.
		const unreadable = await earlierCheckFolder(dir, "c", { mountFolder: true });
		writeFileSync(unreadable.imagePath, "not a disk image");
		// Nothing left in it, not even its mount folder.
		const empty = await earlierCheckFolder(dir, "d", { mountFolder: false });

		const result = await checkSnapshotMounting({ imageDir: dir });

		assert.equal(
			result.message,
			[
				`Made, mounted and detached a test disk image in "${dir}".`,
				leftOnWindows(
					mounted.folder,
					`is still mounted at "${mounted.mountPoint}"`,
					dismountCommand(mounted.imagePath),
				),
				leftOnWindows(
					attached.folder,
					`is still attached as ${attached.imagePath}`,
					dismountCommand(attached.imagePath),
				),
				leftOnWindows(
					unreadable.folder,
					"may still be attached (Atomic couldn't tell)",
					findAndDismountCommand(unreadable.imagePath),
				),
			].join(" "),
		);
		assert.equal(result.ok, true);
		assert.deepEqual(
			readdirSync(dir).sort(),
			[mounted.folder, attached.folder, unreadable.folder].map((folder) => basename(folder)),
			"the empty folder and the check's own are removed",
		);
		assert.equal(existsSync(empty.folder), false);
	}, 600_000);
});
