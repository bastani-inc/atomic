import { lstat, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { LINUX_IMAGE_TOOLS, missingTools, missingToolsError } from "./host-tools.js";
import {
	CONTAINER_MOUNT_FIX,
	imageExtensionForFormat,
	platformImageFormat,
	prepareMountFolder,
	resolveMountController,
} from "./image-platform.js";
import { sweepStalePidTempEntries, tempOwnerName } from "./markers.js";
import { ensurePrivateStateFolder } from "./private-state.js";
import { type SnapshotErrorCode, type SnapshotMountController, toSnapshotError } from "./types.js";

/** What {@link checkSnapshotMounting} found. */
export interface SnapshotMountCheck {
	/**
	 * `true` when Atomic made, mounted and detached a test disk image; `false` when a step failed; `null` when it
	 * didn't try, because `snapshots.mountHelper` mounts the images on the host.
	 */
	readonly ok: boolean | null;
	/** How long the check took, in milliseconds. */
	readonly ms: number;
	/** What the check did, or what failed and how to fix it. */
	readonly message: string;
	/** The error code of the step that failed. */
	readonly code?: SnapshotErrorCode;
}

const CHECK_PREFIX = ".atomic-mount-check-";

/** The size of the test image: sparse, so it takes almost no disk space, and large enough for every format's minimum. */
const CHECK_IMAGE_BYTES = 512 * 1024 * 1024;

/** Whether this process runs in a container (Docker, Podman, or a runtime that sets `container`). */
async function inContainer(): Promise<boolean> {
	if (process.env.container !== undefined && process.env.container !== "") return true;
	for (const marker of ["/.dockerenv", "/run/.containerenv"]) {
		if (
			await lstat(marker).then(
				() => true,
				() => false,
			)
		)
			return true;
	}
	return false;
}

/**
 * Checks that this machine can mount worktree images: makes a small test image in `imageDir`, mounts it, detaches it
 * and deletes it, as `init` and `restore` would. It reports ok only when every step succeeded, and removes what it
 * made (and what a killed check left) either way. With `mountHelper` set it doesn't try, since the host mounts the
 * images.
 */
export async function checkSnapshotMounting(options: {
	readonly imageDir: string;
	readonly mountHelper?: string;
	readonly mountController?: SnapshotMountController;
	readonly signal?: AbortSignal;
}): Promise<SnapshotMountCheck> {
	const started = performance.now();
	const ms = () => Math.round(performance.now() - started);
	if (options.mountController === undefined && options.mountHelper !== undefined) {
		return {
			ok: null,
			ms: 0,
			message: `Not run: the mount helper (snapshots.mountHelper ${options.mountHelper}) mounts worktree images on the host.`,
		};
	}
	const controller = resolveMountController({ mountController: options.mountController });
	const format = platformImageFormat();
	let folder: string | undefined;
	let mountPoint: string | undefined;
	let imagePath: string | undefined;
	let mounted = false;
	try {
		if (options.mountController === undefined && process.platform === "linux") {
			const missing = await missingTools(LINUX_IMAGE_TOOLS);
			if (missing.length > 0) throw await missingToolsError(missing);
		}
		if (typeof controller.createImage !== "function") {
			throw toSnapshotError(
				new Error("The mount controller can't make disk images, so Atomic can't test mounting."),
			);
		}
		await ensurePrivateStateFolder(options.imageDir);
		await sweepStalePidTempEntries(options.imageDir, CHECK_PREFIX);
		folder = await mkdtemp(join(options.imageDir, `${CHECK_PREFIX}${await tempOwnerName()}-`));
		imagePath = join(folder, `test${imageExtensionForFormat(format)}`);
		mountPoint = join(folder, "mnt");
		await controller.createImage({ imagePath, sizeBytes: CHECK_IMAGE_BYTES, format, signal: options.signal });
		await prepareMountFolder(controller, mountPoint);
		await controller.mount({ imagePath, mountPoint, format, signal: options.signal });
		mounted = true;
		await controller.unmount({ imagePath, mountPoint, format, signal: options.signal });
		mounted = false;
		return {
			ok: true,
			ms: ms(),
			message: `Made, mounted and detached a test disk image in "${options.imageDir}".`,
		};
	} catch (error) {
		const failure = toSnapshotError(error);
		const fix =
			failure.code !== "missing-tool" &&
			process.platform === "linux" &&
			!failure.message.includes(CONTAINER_MOUNT_FIX) &&
			(await inContainer())
				? ` ${CONTAINER_MOUNT_FIX}`
				: "";
		return {
			ok: false,
			ms: ms(),
			code: failure.code,
			// A command's error output can run over several lines; the check reports one.
			message: `Atomic can't mount worktree images here: ${failure.message.replace(/\s*\n\s*/gu, " ")}${fix}`,
		};
	} finally {
		if (mounted && imagePath !== undefined && mountPoint !== undefined) {
			await controller.unmount({ imagePath, mountPoint, format }).catch(() => {});
		}
		if (folder !== undefined) await rm(folder, { recursive: true, force: true }).catch(() => {});
	}
}
