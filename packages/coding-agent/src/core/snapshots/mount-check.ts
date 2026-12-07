import { mkdtemp, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sleepFor } from "@bastani/atomic-timers";
import { LINUX_IMAGE_TOOLS, missingTools, missingToolsError } from "./host-tools.js";
import {
	CONTAINER_MOUNT_FIX,
	holdsKeptNewImage,
	imageExtensionForFormat,
	NewImageLeftAttached,
	platformImageFormat,
	prepareMountFolder,
	quoteShellWord,
	readWindowsAttachment,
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

/** Refusals that already say what stops mounting here and how to fix it: the check gives them as they are. */
const REFUSAL_CODES: ReadonlySet<string> = new Set(["state-folder-not-private", "privileges", "missing-tool"]);

/** The size of the test image: sparse, so it takes almost no disk space, and large enough for every format's minimum. */
const CHECK_IMAGE_BYTES = 512 * 1024 * 1024;

const UNREADABLE_FOLDER = { folderMounted: true, guess: "Atomic couldn't read the folder" } as const;

/**
 * Whether a volume may be mounted at `mountPoint`: the folder is on another device than the one that holds it, or the
 * controller says so. A folder that can't be read, or a controller that can't answer, counts as mounted, so nothing is
 * removed from under a mounted volume, and `guess` says why it is only a guess.
 */
async function mayBeMounted(
	controller: SnapshotMountController,
	mountPoint: string,
): Promise<Pick<Attachment, "folderMounted" | "guess">> {
	const shown = await folderDevice(mountPoint);
	if (shown === "unreadable") return UNREADABLE_FOLDER;
	if (shown !== "same") return { folderMounted: shown === "other" };
	if (typeof controller.isMounted !== "function") return { folderMounted: false };
	try {
		return { folderMounted: await controller.isMounted(mountPoint) };
	} catch {
		return { folderMounted: true, guess: "Atomic couldn't ask the mount controller whether it is" };
	}
}

/**
 * What the folder itself says: it's on another device than the folder that holds it (`other`), it can't be read
 * (`unreadable`), it's gone (`missing`), or it's on the same device (`same`, which settles nothing).
 */
async function folderDevice(mountPoint: string): Promise<"other" | "unreadable" | "missing" | "same"> {
	try {
		const [folder, holder] = await Promise.all([
			stat(mountPoint, { bigint: true }),
			stat(dirname(mountPoint), { bigint: true }),
		]);
		return folder.dev !== holder.dev ? "other" : "same";
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
	}
}

/** Where a test image may still be in use: mounted at its folder, and the devices it is attached as. */
interface Attachment {
	readonly folderMounted: boolean;
	/** Why `folderMounted` is only a guess: what Atomic couldn't read or ask, in words for a person. */
	readonly guess?: string;
	/** The devices the image is attached as; `undefined` when that can't be told. */
	readonly devices: readonly string[] | undefined;
}

/**
 * Where the test image at `imagePath` may still be in use. Without a controller that lists the devices an image is
 * attached as, only a successful detach (`detached`) counts as proof that it isn't attached.
 */
async function attachmentOf(
	controller: SnapshotMountController,
	imagePath: string,
	mountPoint: string,
	detached: boolean,
): Promise<Attachment> {
	const folder = await mayBeMounted(controller, mountPoint);
	let devices: readonly string[] | undefined;
	if (typeof controller.attachedDevices === "function") {
		try {
			devices = await controller.attachedDevices(imagePath);
		} catch {
			devices = undefined;
		}
	} else {
		devices = detached ? [] : undefined;
	}
	return { ...folder, devices };
}

type AttachmentReader = (imagePath: string, mountPoint: string, detached: boolean) => Promise<Attachment>;

/**
 * `attachmentOf` for the built-in Windows controller, with its two PowerShell questions (`isMounted` and
 * `attachedDevices`) asked in one run, since each run takes seconds. A question PowerShell couldn't answer counts as
 * it does there: a folder that may show a volume (Windows couldn't be asked), and devices that can't be told.
 */
async function windowsAttachmentOf(imagePath: string, mountPoint: string): Promise<Attachment> {
	const [shown, state] = await Promise.all([folderDevice(mountPoint), readWindowsAttachment(imagePath, mountPoint)]);
	if (shown === "unreadable") return { ...UNREADABLE_FOLDER, devices: state.devices };
	if (shown !== "same") return { folderMounted: shown === "other", devices: state.devices };
	return state.folderMounted === undefined
		? { folderMounted: true, guess: "Atomic couldn't ask Windows whether it is", devices: state.devices }
		: { folderMounted: state.folderMounted, devices: state.devices };
}

const inUse = (attachment: Attachment): boolean =>
	attachment.folderMounted || attachment.devices === undefined || attachment.devices.length > 0;

/** How long a loop device that an unmount released is given to go away: Linux clears such devices shortly after. */
const RELEASE_WAIT_MS = 2000;
const RELEASE_POLL_MS = 100;

/**
 * `attachmentOf`, read again for a short while when no folder shows the image but a device still holds it, as just
 * after an unmount while Linux is still clearing the loop device.
 */
async function settledAttachmentOf(
	read: AttachmentReader,
	imagePath: string,
	mountPoint: string,
	detached: boolean,
): Promise<Attachment> {
	let attachment = await read(imagePath, mountPoint, detached);
	for (
		let waited = 0;
		waited < RELEASE_WAIT_MS && !attachment.folderMounted && (attachment.devices?.length ?? 0) > 0;
		waited += RELEASE_POLL_MS
	) {
		await sleepFor(RELEASE_POLL_MS);
		attachment = await read(imagePath, mountPoint, detached);
	}
	return attachment;
}

/** Where the test image still is, and the command that detaches it on this system, for a person to run. */
function leftAttachedText(staging: Staging, attachment: Attachment, which = "The test image"): string {
	const sudo = process.getuid?.() === 0 ? "" : "sudo ";
	const { folder, imagePath, mountPoint } = staging;
	let where: string;
	let fix: string;
	if (attachment.folderMounted) {
		if (attachment.guess !== undefined && (attachment.devices?.length ?? 0) > 0) {
			const devices = attachment.devices!;
			const quotedDevices = devices.map((device) => quoteShellWord(device));
			const singular = devices.length === 1;
			where = `is still attached as ${devices.join(", ")} and may still be mounted at "${mountPoint}" (${attachment.guess})`;
			fix =
				process.platform === "win32"
					? `Detach it with \`Dismount-DiskImage -ImagePath ${quoteShellWord(imagePath, "win32")}\``
					: process.platform === "darwin"
						? `Confirm in \`hdiutil info\` that ${devices.join(", ")} still ${singular ? "belongs" : "belong"} to ${quoteShellWord(imagePath)}, then detach ${singular ? "it" : "them"} with \`${quotedDevices.map((device) => `hdiutil detach ${device}`).join(" && ")}\``
						: `Confirm in \`losetup -j ${quoteShellWord(imagePath)}\` that ${devices.join(", ")} still ${singular ? "backs" : "back"} this image, check whether ${singular ? "it is" : "any of them is"} mounted with ${quotedDevices.map((device) => `\`findmnt --mountpoint ${quoteShellWord(mountPoint)} --source ${device}\``).join(" or ")} and unmount it with \`${sudo}umount ${quoteShellWord(mountPoint)}\` if it is, then detach the ${singular ? "device" : "devices"} with \`${sudo}losetup -d ${quotedDevices.join(" ")}\``;
		} else {
			where =
				attachment.guess === undefined
					? `is still mounted at "${mountPoint}"`
					: `may still be mounted at "${mountPoint}" (${attachment.guess})`;
			fix =
				process.platform === "win32"
					? `Detach it with \`Dismount-DiskImage -ImagePath ${quoteShellWord(imagePath, "win32")}\``
					: process.platform === "darwin"
						? `Detach it with \`hdiutil detach ${quoteShellWord(mountPoint)}\``
						: `Detach it with \`${sudo}umount ${quoteShellWord(mountPoint)}\``;
		}
	} else if (attachment.devices !== undefined) {
		const quotedDevices = attachment.devices.map((device) => quoteShellWord(device));
		where = `is still attached as ${attachment.devices.join(", ")}`;
		fix =
			process.platform === "win32"
				? `Detach it with \`Dismount-DiskImage -ImagePath ${quoteShellWord(imagePath, "win32")}\``
				: process.platform === "darwin"
					? `Detach it with \`${quotedDevices.map((device) => `hdiutil detach ${device}`).join(" && ")}\``
					: `Detach it with \`${sudo}losetup -d ${quotedDevices.join(" ")}\``;
	} else {
		where = "may still be attached (Atomic couldn't tell)";
		fix =
			process.platform === "win32"
				? `Check with \`Get-DiskImage -ImagePath ${quoteShellWord(imagePath, "win32")}\` and detach it with \`Dismount-DiskImage -ImagePath ${quoteShellWord(imagePath, "win32")}\``
				: process.platform === "darwin"
					? `Find it in \`hdiutil info\` and detach it with \`hdiutil detach /dev/diskN\``
					: `Find it with \`losetup -j ${quoteShellWord(imagePath)}\` and detach it with \`${sudo}losetup -d /dev/loopN\``;
	}
	return `${which} ${where}, so Atomic left "${folder}" as it is. ${fix}; the next check removes the folder.`;
}

interface Staging {
	readonly folder: string;
	readonly imagePath: string;
	readonly mountPoint: string;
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
	const readAttachment: AttachmentReader =
		options.mountController === undefined && process.platform === "win32"
			? (imagePath, mountPoint) => windowsAttachmentOf(imagePath, mountPoint)
			: (imagePath, mountPoint, detached) => attachmentOf(controller, imagePath, mountPoint, detached);
	const format = platformImageFormat();
	let staging: Staging | undefined;
	const earlierLeft: string[] = [];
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
		const imageName = `test${imageExtensionForFormat(format)}`;
		// A folder a killed check left may still hold a mounted or attached image, or Atomic may not be able to tell:
		// never walk it then, and say so.
		await sweepStalePidTempEntries(options.imageDir, CHECK_PREFIX, {
			keep: async (folder) => {
				if (await holdsKeptNewImage(folder)) return true;
				const earlier = { folder, imagePath: join(folder, imageName), mountPoint: join(folder, "mnt") };
				const attachment = await readAttachment(earlier.imagePath, earlier.mountPoint, false);
				if (!inUse(attachment)) return false;
				earlierLeft.push(leftAttachedText(earlier, attachment, "A test image an earlier check left"));
				return true;
			},
		});
		const folder = await mkdtemp(join(options.imageDir, `${CHECK_PREFIX}${await tempOwnerName()}-`));
		staging = {
			folder,
			imagePath: join(folder, imageName),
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

	// Before removing anything, make sure the image is neither mounted nor attached: a mount can attach it and fail
	// before it shows at the folder.
	let left: Attachment | undefined;
	if (staging !== undefined && attachTried) {
		const { imagePath, mountPoint } = staging;
		let attachment = await settledAttachmentOf(readAttachment, imagePath, mountPoint, failure === undefined);
		if (inUse(attachment)) {
			const detached = await controller.unmount({ imagePath, mountPoint, format }).then(
				() => true,
				() => false,
			);
			attachment = await settledAttachmentOf(readAttachment, imagePath, mountPoint, detached);
		}
		if (inUse(attachment)) left = attachment;
	}
	// A creation that couldn't detach what it attached (or tell) names the image it kept: its folder stays, too.
	const creationLeft =
		failure?.cause instanceof NewImageLeftAttached ||
		(staging !== undefined && (await holdsKeptNewImage(staging.folder)));
	if (staging !== undefined && left === undefined && !creationLeft)
		await rm(staging.folder, { recursive: true, force: true }).catch(() => {});

	const earlierText = earlierLeft.map((text) => ` ${text}`).join("");
	const leftText = (left !== undefined && staging !== undefined ? leftAttachedText(staging, left) : "") + earlierText;
	if (failure === undefined) {
		if (left === undefined) {
			return {
				ok: true,
				ms: ms(),
				message: `Made, mounted and detached a test disk image in "${options.imageDir}".${earlierText}`,
			};
		}
		const seenInUse = (left.folderMounted && left.guess === undefined) || (left.devices?.length ?? 0) > 0;
		return {
			ok: false,
			ms: ms(),
			code: "io",
			message: `${seenInUse ? "Atomic can't detach worktree images here: the test image stayed in use after it was detached." : "Atomic can't tell whether worktree images detach here."} ${leftText.trim()}`,
		};
	}
	// A refusal already gives its own fix; a container's flags only help a mount command's own error.
	const fix =
		!REFUSAL_CODES.has(failure.code) &&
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
		message: `${REFUSAL_CODES.has(failure.code) ? "" : "Atomic can't mount worktree images here: "}${failure.message.replace(/\s*\n\s*/gu, " ")}${fix}${leftText ? ` ${leftText.trim()}` : ""}`,
	};
}
