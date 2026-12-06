import { mkdtemp, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { LINUX_IMAGE_TOOLS, missingTools, missingToolsError } from "./host-tools.js";
import {
	CONTAINER_MOUNT_FIX,
	imageExtensionForFormat,
	platformImageFormat,
	prepareMountFolder,
	quoteShellWord,
	resolveMountController,
	runsInContainer,
} from "./image-platform.js";
import { sweepStalePidTempEntries, tempOwnerName } from "./markers.js";
import { ensurePrivateStateFolder } from "./private-state.js";
import { type SnapshotError, type SnapshotErrorCode, type SnapshotMountController, toSnapshotError } from "./types.js";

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

/**
 * Whether a volume may be mounted at `mountPoint`: the folder is on another device than the one that holds it, or the
 * controller says so. When neither can be read, it answers yes, so nothing is removed from under a mounted volume.
 */
async function mayBeMounted(controller: SnapshotMountController, mountPoint: string): Promise<boolean> {
	try {
		const [folder, holder] = await Promise.all([stat(mountPoint), stat(dirname(mountPoint))]);
		if (folder.dev !== holder.dev) return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
	if (typeof controller.isMounted !== "function") return false;
	return await controller.isMounted(mountPoint).catch(() => true);
}

/** The command that detaches the test image on this system, for a person to run when Atomic couldn't. */
function detachCommand(mountPoint: string, imagePath: string): string {
	if (process.platform === "win32") return `Dismount-DiskImage -ImagePath ${quoteShellWord(imagePath, "win32")}`;
	if (process.platform === "darwin") return `hdiutil detach ${quoteShellWord(mountPoint)}`;
	return `${process.getuid?.() === 0 ? "" : "sudo "}umount ${quoteShellWord(mountPoint)}`;
}

/**
 * Checks that this machine can mount worktree images: makes a small test image in `imageDir`, mounts it, detaches it
 * and deletes it, as `init` and `restore` would. It reports ok only when every step succeeded and the image is no
 * longer mounted. It removes what it made only once nothing is mounted in it; otherwise it leaves it, reports the
 * check as failed and gives the command that detaches the image. With `mountHelper` set it doesn't try, since the
 * host mounts the images.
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
	let staging: { readonly folder: string; readonly imagePath: string; readonly mountPoint: string } | undefined;
	// From the mount on, the image may be attached even when a step throws.
	let attachTried = false;
	let failure: SnapshotError | undefined;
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
		await sweepStalePidTempEntries(options.imageDir, CHECK_PREFIX, {
			keep: (folder) => mayBeMounted(controller, join(folder, "mnt")),
		});
		const folder = await mkdtemp(join(options.imageDir, `${CHECK_PREFIX}${await tempOwnerName()}-`));
		staging = {
			folder,
			imagePath: join(folder, `test${imageExtensionForFormat(format)}`),
			mountPoint: join(folder, "mnt"),
		};
		const { imagePath, mountPoint } = staging;
		await controller.createImage({ imagePath, sizeBytes: CHECK_IMAGE_BYTES, format, signal: options.signal });
		await prepareMountFolder(controller, mountPoint);
		attachTried = true;
		await controller.mount({ imagePath, mountPoint, format, signal: options.signal });
		await controller.unmount({ imagePath, mountPoint, format, signal: options.signal });
	} catch (error) {
		failure = toSnapshotError(error);
	}

	let stillMounted = false;
	if (staging !== undefined && attachTried) {
		const { imagePath, mountPoint } = staging;
		if (await mayBeMounted(controller, mountPoint)) {
			await controller.unmount({ imagePath, mountPoint, format }).catch(() => {});
			stillMounted = await mayBeMounted(controller, mountPoint);
		}
	}
	// Never walk a folder that a volume may still be mounted in.
	if (staging !== undefined && !stillMounted)
		await rm(staging.folder, { recursive: true, force: true }).catch(() => {});

	if (failure === undefined && !stillMounted) {
		return { ok: true, ms: ms(), message: `Made, mounted and detached a test disk image in "${options.imageDir}".` };
	}
	const left =
		stillMounted && staging !== undefined
			? `The test image is still mounted at "${staging.mountPoint}", so Atomic left "${staging.folder}" as it is. Detach it with \`${detachCommand(staging.mountPoint, staging.imagePath)}\`; the next check removes the folder.`
			: "";
	if (failure === undefined) {
		return {
			ok: false,
			ms: ms(),
			code: "io",
			message: `Atomic can't detach worktree images here: the test image stayed mounted after it was detached. ${left}`,
		};
	}
	const fix =
		failure.code !== "missing-tool" &&
		process.platform === "linux" &&
		!failure.message.includes(CONTAINER_MOUNT_FIX) &&
		(await runsInContainer())
			? ` ${CONTAINER_MOUNT_FIX}`
			: "";
	return {
		ok: false,
		ms: ms(),
		code: failure.code,
		// A command's error output can run over several lines; the check reports one.
		message: `Atomic can't mount worktree images here: ${failure.message.replace(/\s*\n\s*/gu, " ")}${fix}${left ? ` ${left}` : ""}`,
	};
}
