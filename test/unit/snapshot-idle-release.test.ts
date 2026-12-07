import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	initSnapshotWorktree,
	listSnapshots,
	prepareSnapshotBase,
	restoreSnapshot,
	SnapshotError,
	type SnapshotMountContext,
	type SnapshotMountController,
	saveSnapshot,
} from "@bastani/atomic";
import { afterEach, describe, test, vi } from "vitest";
import { readBackingFileStamp } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import { readCheckpointBinding, writeRestoreMarker } from "../../packages/coding-agent/src/core/snapshots/markers.js";

/**
 * What a read-only attach of the detached image shows, at the operating system's boundary: the files as they were when
 * the image was detached. The image shows its saved files when no write reached it since its last save (`saved` is
 * the worktree's write count at that save, `atDetach` its count when the detach began); then the check answers with
 * the image's stamp, otherwise with nothing, as the real check does when it sees other files. A save that keeps the
 * worktree mounted reads the listing of the content it saved on the same attach: here the worktree's folder, whose
 * files change together with the image (see `edit`).
 */
const image = vi.hoisted(() => ({
	writes: 0,
	saved: -1,
	atDetach: -2,
	/** Runs as the check answers; what it throws, the check rejects with. */
	onCheck: undefined as ((imagePath: string) => void) | undefined,
	/** Why Windows wouldn't make the worktree's folder refuse new files while the release had it detached. */
	unprotected: undefined as string | undefined,
	/** How many times a release checked the detached image. */
	checks: 0,
	/** The worktree's folder, whose files the detached image holds. */
	folder: undefined as string | undefined,
	/** How many times a save read the listing of the detached image. */
	listingReads: 0,
	/** Runs as a save reads the detached image's listing; what it throws, the read rejects with. */
	onListingRead: undefined as ((imagePath: string) => void) | undefined,
	/**
	 * Atomic's own mount controller in these tests (see `detachingMounts`): what a save or restore uses when the caller
	 * names no controller, so it takes the path of a worktree Atomic mounts itself.
	 */
	builtIn: undefined as SnapshotMountController | undefined,
	/** The image format a Linux host gets here: a macOS image, unless a test asks for another one. */
	linuxFormat: "apfs-sparseimage" as "apfs-sparseimage" | "vhdx-ntfs" | "xfs-raw",
	/** Whether macOS or Windows reports the image attached anywhere (`undefined`: it can't tell). */
	attachedAnywhere: false as boolean | undefined,
	/** Runs as macOS or Windows is asked whether the image is attached. */
	onAttachedProbe: undefined as ((imagePath: string) => void) | undefined,
	/**
	 * Whether Windows' read-only check sessions are stand-ins that only note, in `events`, when they start and end; the
	 * listing reads note whether they were handed one.
	 */
	stubSessions: false,
	events: [] as string[],
	/** Whether the image's volume block-clones (Windows ReFS, Dev Drive); each clone made is counted. */
	blockClones: false,
	clonesMade: 0,
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/native-blockdiff.js", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/native-blockdiff.js")>();
	const { copyFile } = await import("node:fs/promises");
	return {
		...real,
		loadNativeBlockdiff: () => ({
			...real.loadNativeBlockdiff(),
			// A volume that can't block-clone answers `false`, as NTFS does.
			blockdiffCloneFile: async (source: string, destination: string) => {
				if (!image.blockClones) return false;
				await copyFile(source, destination);
				image.clonesMade += 1;
				return true;
			},
		}),
	};
});

vi.mock("../../packages/coding-agent/src/core/snapshots/detached-image.js", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/detached-image.js")>();
	const { readBackingFileStamp } = await import("../../packages/coding-agent/src/core/snapshots/image-platform.js");
	const { readWorktreeListing } = await import("../../packages/coding-agent/src/core/snapshots/worktree-changes.js");
	return {
		...real,
		detachedImageShowsListing: async (imagePath: string) => {
			image.checks += 1;
			image.onCheck?.(imagePath);
			return image.atDetach === image.saved ? await readBackingFileStamp(imagePath) : undefined;
		},
		readDetachedImageListing: async (
			imagePath: string,
			_format: unknown,
			_signal: unknown,
			_expected: unknown,
			windowsSession: unknown,
		) => {
			image.events.push(windowsSession === undefined ? "listing read" : "listing read through the session");
			image.listingReads += 1;
			image.onListingRead?.(imagePath);
			return image.folder === undefined ? undefined : await readWorktreeListing(image.folder, { os: "darwin" });
		},
	};
});

// These tests follow macOS and Windows, whose images attach read-only whatever mounts them. On a Linux host, whose
// own images Atomic checks that way only with its built-in mount, the worktrees here are macOS images.
vi.mock("../../packages/coding-agent/src/core/snapshots/image-platform.js", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/image-platform.js")>();
	return {
		...real,
		platformImageFormat: (os: NodeJS.Platform = process.platform) =>
			os === "linux" ? image.linuxFormat : real.platformImageFormat(os),
		unprotectedWorktreeFolder: (mountPoint: string) =>
			image.unprotected ?? real.unprotectedWorktreeFolder(mountPoint),
		createDefaultMountController: (os?: NodeJS.Platform) => image.builtIn ?? real.createDefaultMountController(os),
		WindowsReadOnlyCheckSession: Object.assign(Object.create(real.WindowsReadOnlyCheckSession), {
			start: async (imagePath: string) => {
				if (!image.stubSessions) return await real.WindowsReadOnlyCheckSession.start(imagePath);
				image.events.push("session started");
				let ended = false;
				return {
					errorText: "",
					close: () => {
						if (!ended) image.events.push("session ended");
						ended = true;
					},
				};
			},
		}),
		macImageAttached: async (imagePath: string) => {
			image.onAttachedProbe?.(imagePath);
			return image.attachedAnywhere;
		},
		// What Windows answers before a restore recovers an interrupted one that placed a Windows image.
		checkWindowsImageAttachmentState: async (imagePath: string) => {
			image.onAttachedProbe?.(imagePath);
			return image.attachedAnywhere === true
				? "attached"
				: image.attachedAnywhere === false
					? "detached"
					: "unknown";
		},
		resolveMountController: (options: Parameters<typeof real.resolveMountController>[0]) =>
			options.mountController === undefined && options.mountHelper === undefined && image.builtIn !== undefined
				? image.builtIn
				: real.resolveMountController(options),
		// Every image here is the stand-in's plain file, not a VHDX: on Windows, Atomic's own controller would give it its
		// chain's disk identity, which only a VHDX has.
		assignWorktreeImageIdentity: async (...args: Parameters<typeof real.assignWorktreeImageIdentity>) =>
			args[0].format === "vhdx-ntfs" ? undefined : await real.assignWorktreeImageIdentity(...args),
	};
});

const tempDirs: string[] = [];

afterEach(() => {
	Object.assign(image, {
		writes: 0,
		saved: -1,
		atDetach: -2,
		onCheck: undefined,
		unprotected: undefined,
		checks: 0,
		folder: undefined,
		listingReads: 0,
		onListingRead: undefined,
		builtIn: undefined,
		linuxFormat: "apfs-sparseimage",
		attachedAnywhere: false,
		onAttachedProbe: undefined,
		blockClones: false,
		clonesMade: 0,
		stubSessions: false,
		events: [],
	});
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/**
 * A mount controller that can only detach the worktree, as on macOS and Windows. The image is a plain file and the
 * worktree a plain folder; each detach rewrites a block of file-system bookkeeping in the image. `beforeDetach` runs
 * as the detach starts, as a program that writes just before it.
 */
function detachingMounts() {
	const mounted = new Set<string>();
	const hooks = {
		beforeDetach: undefined as (() => void) | undefined,
		afterMount: undefined as (() => void) | undefined,
	};
	let detaches = 0;
	const controller: SnapshotMountController = {
		async createImage({ imagePath, sizeBytes }) {
			const fd = openSync(imagePath, "w");
			try {
				writeSync(fd, Buffer.alloc(4096, 0x11), 0, 4096, 0);
				writeSync(fd, Buffer.from("END!"), 0, 4, sizeBytes - 4);
			} finally {
				closeSync(fd);
			}
		},
		async mount({ mountPoint }: SnapshotMountContext) {
			mkdirSync(mountPoint, { recursive: true });
			mounted.add(mountPoint);
			hooks.afterMount?.();
		},
		async unmount({ imagePath, mountPoint }: SnapshotMountContext) {
			// Nothing to detach at a folder that shows no image, such as a new folder a restore fills.
			if (!mounted.has(mountPoint)) return;
			hooks.beforeDetach?.();
			image.atDetach = image.writes;
			// Detaching rewrites the file system's own bookkeeping in the image, as NTFS and APFS do.
			const fd = openSync(imagePath, "r+");
			try {
				writeSync(fd, Buffer.alloc(4096, ++detaches), 0, 4096, 4096);
			} finally {
				closeSync(fd);
			}
			mounted.delete(mountPoint);
		},
		async isMounted(mountPoint) {
			return mounted.has(mountPoint);
		},
	};
	return { controller, hooks, mounted };
}

/** A worktree mounted by `controller`, as Atomic's own controller, or as a host's when `host` is set. */
async function worktree(
	controller: SnapshotMountController,
	{ host = false, under = tmpdir() }: { readonly host?: boolean; readonly under?: string } = {},
) {
	if (!host) image.builtIn = controller;
	const root = mkdtempSync(join(under, "atomic-idle-release-"));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const storeDir = join(root, "store");
	mkdirSync(storeDir, { recursive: true });
	const snapshots = {
		on: true,
		storage: pathToFileURL(storeDir).toString(),
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		imageSizeBytes: 16 * 1024 * 1024,
		chunkSizeBytes: 1024 * 1024,
		compression: "none" as const,
		...(host ? { mountController: controller } : {}),
	};
	// The stand-in makes the base image, as Atomic's own controller here: named to the build, it needs no mkfs.xfs.
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: snapshots.imageSizeBytes,
		envHash: "sha256:idle-release-test",
		snapshots,
		agentDir,
		env: {},
		mountController: controller,
	});
	const cwd = join(root, "work");
	image.folder = cwd;
	const init = await initSnapshotWorktree({
		cwd,
		baseId: prepared.base.baseId,
		chain: "doc",
		snapshots,
		agentDir,
		env: {},
	});
	/** A write in the worktree: its bytes land in the image, and the file shows in the folder. */
	const edit = (offset: number, byte: number) => {
		const fd = openSync(init.imagePath, "r+");
		try {
			writeSync(fd, Buffer.alloc(4096, byte), 0, 4096, offset);
		} finally {
			closeSync(fd);
		}
		writeFileSync(join(cwd, `edit-${offset}`), String(byte));
		image.writes += 1;
	};
	const save = (extra: { readonly reason: "release"; readonly keepMounted?: boolean }) =>
		saveSnapshot({ cwd, chain: "doc", snapshots, agentDir, env: {}, ...extra });
	const release = () => save({ reason: "release" });
	const generations = async () =>
		(await listSnapshots({ chain: "doc", snapshots, agentDir, env: {} })).generations.map(
			(generation) => generation.generation,
		);
	const stateDir = () => {
		const folder = readdirSync(snapshots.imageDir).find((name) => name.startsWith("wt-"));
		assert.ok(folder, "the worktree's state folder");
		return join(snapshots.imageDir, folder);
	};
	/** Restores the chain (the head, or `generation`) into the worktree with its settings. */
	const restore = (generation?: number, force?: true) =>
		restoreSnapshot({
			cwd,
			chain: "doc",
			snapshots,
			agentDir,
			env: {},
			...(generation !== undefined ? { generation } : {}),
			...(force ? { force } : {}),
		});
	/** The image of `generation` as a restore into another folder of the chain builds it. */
	const restoredImage = async (generation: number) => {
		const restored = await restoreSnapshot({
			cwd: join(root, `restored-${generation}`),
			chain: "doc",
			generation,
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(restored.status, "restored", "message" in restored ? restored.message : "");
		return restored.status === "restored" ? restored.imagePath : "";
	};
	return {
		root,
		cwd,
		imagePath: init.imagePath,
		edit,
		save,
		release,
		restore,
		generations,
		stateDir,
		restoredImage,
		snapshots,
		agentDir,
	};
}

/** A worktree saved once, at generation 1, with its files recorded, and mounted. */
async function savedWorktree(options: { readonly host?: boolean; readonly under?: string } = {}) {
	const mounts = detachingMounts();
	const w = await worktree(mounts.controller, options);
	w.edit(8192, 0xaa);
	// The save at the end of a session: detaches to save, mounts again, and records the files it saved.
	const first = await w.save({ reason: "release", keepMounted: true });
	assert.equal(first.saved, true, first.saved ? "" : first.error.message);
	assert.deepEqual(await w.generations(), [1]);
	image.saved = image.writes;
	return {
		...w,
		...mounts,
		savedBytes: first.saved ? first.diffDataBytes : 0,
		firstSnapshotId: first.saved ? first.snapshotId : "",
	};
}

describe("a release save", () => {
	test("of a worktree a host's mount controller mounts saves in full and never reads the host's image", async () => {
		const w = await savedWorktree({ host: true });

		const released = await w.save({ reason: "release" });

		assert.equal(released.saved && released.unchanged, false, released.saved ? "" : released.error.message);
		assert.deepEqual(await w.generations(), [1, 2]);
		assert.equal(image.checks, 0, "no read-only check of the host's image");
		assert.equal(image.listingReads, 0, "and no read of its files");
		assert.equal(w.mounted.has(w.cwd), false, "the release still detaches the worktree");
	});

	test.skipIf(process.platform !== "linux")(
		"of a Linux worktree saves as before and never checks the detached image",
		async () => {
			image.linuxFormat = "xfs-raw";
			const w = await savedWorktree();

			const released = await w.save({ reason: "release" });

			assert.equal(released.saved && released.unchanged, false, released.saved ? "" : released.error.message);
			assert.deepEqual(await w.generations(), [1, 2]);
			assert.equal(image.checks, 0, "no read-only check of a Linux image");
		},
	);

	// On a folder that clones files (XFS `reflink=1`, as the Linux snapshot job sets up), a save keeps a copy of the
	// image it saved. A release that finds nothing changed returns before any copy is made.
	test.runIf(process.platform === "linux" && process.env.ATOMIC_BLOCKDIFF_XFS_DIR !== undefined)(
		"of a worktree nobody changed keeps the copy of the last save as it was, and makes no other",
		async () => {
			const w = await savedWorktree({ under: process.env.ATOMIC_BLOCKDIFF_XFS_DIR! });
			const copies = () => readdirSync(w.stateDir()).filter((name) => /^checkpoint-.*\.img$/u.test(name));
			const binding = () => readCheckpointBinding(w.stateDir());
			const copiesBefore = copies();
			const bindingBefore = await binding();
			assert.ok(bindingBefore !== undefined && copiesBefore.length === 1, "the save kept a copy of its image");

			const released = await w.save({ reason: "release" });

			assert.equal(released.saved && released.unchanged, true);
			assert.deepEqual(copies(), copiesBefore);
			assert.deepEqual(await binding(), bindingBefore);
		},
	);

	test("of a worktree nobody changed detaches it and makes no new generation", async () => {
		const w = await savedWorktree();

		const released = await w.save({ reason: "release" });

		assert.equal(released.saved, true, released.saved ? "" : released.error.message);
		assert.equal(released.saved && released.unchanged, true);
		assert.equal(released.saved && released.generation, 1);
		assert.equal(released.saved && released.uploadedBytes, 0);
		assert.deepEqual(await w.generations(), [1]);
		assert.equal(w.mounted.has(w.cwd), false, "the release still detaches the worktree");
	});

	test("of a worktree nobody changed still reports a folder Windows wouldn't protect while it was detached", async () => {
		const w = await savedWorktree();
		image.unprotected = "icacls exited 5: Access is denied.";

		const released = await w.save({ reason: "release" });

		assert.equal(released.saved && released.unchanged, true, released.saved ? "" : released.error.message);
		assert.deepEqual(released.saved && released.unprotectedFolder, {
			folder: w.cwd,
			reason: "icacls exited 5: Access is denied.",
		});
	});

	test("four times in a row, mounting the worktree again between them, leaves the chain where it was", async () => {
		const w = await savedWorktree();

		for (let release = 1; release <= 4; release++) {
			const released = await w.save({ reason: "release" });
			assert.equal(released.saved && released.unchanged, true, `release ${release}`);
			await w.controller.mount({ imagePath: "", mountPoint: w.cwd, format: "apfs-sparseimage" });
		}

		assert.deepEqual(await w.generations(), [1]);
	});

	test("after a release that saved a change and the worktree is mounted again, makes no new generation", async () => {
		const w = await savedWorktree();
		w.edit(12288, 0xab);
		const changed = await w.release();
		assert.equal(changed.saved && changed.generation, 2, changed.saved ? "" : changed.error.message);
		// The detached image now holds the files that release saved.
		image.saved = image.writes;
		await w.controller.mount({ imagePath: "", mountPoint: w.cwd, format: "apfs-sparseimage" });

		const released = await w.save({ reason: "release" });

		assert.equal(released.saved && released.unchanged, true, released.saved ? "" : released.error.message);
		assert.deepEqual(await w.generations(), [1, 2]);
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"that can't record its result mounts the worktree again and reports the failure",
		async () => {
			const w = await savedWorktree();
			const stateDir = w.stateDir();
			// The disk refuses the worktree's state from the moment the check answers.
			image.onCheck = () => chmodSync(stateDir, 0o500);
			try {
				const released = await w.release();

				assert.equal(released.saved, false);
				assert.ok(w.mounted.has(w.cwd), "the worktree is mounted again");
			} finally {
				chmodSync(stateDir, 0o700);
			}
			assert.deepEqual(await w.generations(), [1]);
		},
	);

	test("whose image may still be attached stops, and leaves the worktree detached with how to mount it again", async () => {
		const { ImageAttachedElsewhere, ReadOnlyCheckLeftAttached } = await import(
			"../../packages/coding-agent/src/core/snapshots/image-platform.js"
		);
		for (const refusal of [
			(imagePath: string) =>
				new ReadOnlyCheckLeftAttached(imagePath, "apfs-sparseimage", "FOLDER", new Error("busy")),
			(imagePath: string) =>
				new ReadOnlyCheckLeftAttached(imagePath, "apfs-sparseimage", "FOLDER", new Error("?"), "unknown"),
			(imagePath: string) => new ImageAttachedElsewhere(imagePath, "apfs-sparseimage"),
		]) {
			const w = await savedWorktree();
			image.onCheck = (imagePath) => {
				throw refusal(imagePath);
			};

			const released = await w.release();

			assert.equal(released.saved, false);
			const message = !released.saved ? released.error.message : "";
			assert.equal(!released.saved && released.error.code, "busy");
			assert.match(
				message,
				/The worktree stays detached; once the image is detached, mount it again with `atomic snapshots restore --chain doc --into /u,
			);
			assert.equal(
				w.mounted.has(w.cwd),
				false,
				"the worktree isn't mounted again over an image that may be attached",
			);
			assert.deepEqual(await w.generations(), [1]);
		}
	});

	test("of a worktree with a changed file makes a new generation", async () => {
		const w = await savedWorktree();
		w.edit(12288, 0xab);

		const released = await w.save({ reason: "release" });

		assert.equal(released.saved, true, released.saved ? "" : released.error.message);
		assert.equal(released.saved && released.unchanged, false);
		assert.deepEqual(await w.generations(), [1, 2]);
	});

	test("keeps a write that lands after its files were looked at but before the detach", async () => {
		const w = await savedWorktree();
		// The files look unchanged when the release starts; this write lands as the detach begins.
		w.hooks.beforeDetach = () => {
			w.hooks.beforeDetach = undefined;
			w.edit(16384, 0xac);
		};

		const released = await w.save({ reason: "release" });

		assert.equal(released.saved, true, released.saved ? "" : released.error.message);
		assert.equal(released.saved && released.unchanged, false);
		assert.deepEqual(await w.generations(), [1, 2]);
		// The new generation, restored elsewhere, holds the write's bytes.
		const restored = openSync(await w.restoredImage(2), "r");
		const written = Buffer.alloc(4096);
		try {
			readSync(restored, written, 0, 4096, 16384);
		} finally {
			closeSync(restored);
		}
		assert.ok(written.equals(Buffer.alloc(4096, 0xac)), "the write is in the new generation");

		// Generation 2 recorded the files looked at before the write, so the next release sees them differ and saves
		// again rather than skipping; the one after that has nothing left to save.
		image.saved = image.writes;
		await w.controller.mount({ imagePath: "", mountPoint: w.cwd, format: "apfs-sparseimage" });
		const again = await w.release();
		assert.equal(again.saved && again.unchanged, false, again.saved ? "" : again.error.message);
		assert.deepEqual(await w.generations(), [1, 2, 3]);
		await w.controller.mount({ imagePath: "", mountPoint: w.cwd, format: "apfs-sparseimage" });
		const settled = await w.release();
		assert.equal(settled.saved && settled.unchanged, true, settled.saved ? "" : settled.error.message);
		assert.deepEqual(await w.generations(), [1, 2, 3]);
	});

	test("never says unchanged after a forced restore of an older generation was killed right after it replaced the image", async () => {
		const w = await savedWorktree();
		// Generation 1's image, as a restore of it places it: the image as generation 1 saved it.
		const olderImage = join(w.root, "generation-1.sparseimage");
		copyFileSync(w.imagePath, olderImage);
		// Generation 2 records the files a release looked at before a write that landed before its detach: the same files
		// generation 1 holds.
		w.hooks.beforeDetach = () => {
			w.hooks.beforeDetach = undefined;
			w.edit(16384, 0xad);
		};
		const second = await w.release();
		assert.equal(second.saved && second.generation, 2, second.saved ? "" : second.error.message);
		const secondImage = readFileSync(w.imagePath);
		// A forced restore of generation 1 moved the detached worktree's image aside, put generation 1's in its place and
		// was killed there, before it mounted or recorded it: the chain marker still names generation 2 and the files it
		// recorded.
		const stateDir = w.stateDir();
		const backup = join(dirname(w.imagePath), `.atomic-restore-prev-1-${randomUUID()}${extname(w.imagePath)}`);
		renameSync(w.imagePath, backup);
		copyFileSync(olderImage, w.imagePath);
		await writeRestoreMarker(stateDir, {
			version: 2,
			chain: "doc",
			snapshotId: w.firstSnapshotId,
			generation: 1,
			targetImagePath: w.imagePath,
			backupImagePath: backup,
			phase: "installed",
			originalStamp: await readBackingFileStamp(backup),
			originalClean: true,
			installedStamp: await readBackingFileStamp(w.imagePath),
			startedAt: new Date().toISOString(),
		});

		// A release refuses until the restore is finished or undone: it never takes generation 1's files for generation 2.
		const released = await w.release();
		assert.equal(released.saved, false);
		assert.equal(!released.saved && released.error.code, "restore-incomplete");
		assert.deepEqual(await w.generations(), [1, 2]);

		// While the worktree is detached its folder shows none of the image's files; mounting the image shows them again.
		const shelf = join(w.root, "shelf");
		mkdirSync(shelf);
		for (const name of readdirSync(w.cwd)) renameSync(join(w.cwd, name), join(shelf, name));
		w.hooks.afterMount = () => {
			w.hooks.afterMount = undefined;
			for (const name of readdirSync(shelf)) renameSync(join(shelf, name), join(w.cwd, name));
		};
		// Without --force, an interrupted built-in restore never deletes the placed image on its timestamps alone:
		// both images and restore.json stay until the user removes the unwanted one (or passes --force).
		await assert.rejects(
			w.restore(),
			(error: unknown) =>
				(error as { code?: string }).code === "chain-conflict" &&
				String((error as { message?: string }).message).includes(backup),
		);
		assert.deepEqual(readFileSync(backup), secondImage);
		assert.ok(readdirSync(stateDir).includes("restore.json"));

		// Once the user deletes the unwanted placed image and retries, generation 2's image (with the late write)
		// goes back, and its files differ from the ones generation 2 recorded so the next release saves rather than
		// skipping.
		rmSync(w.imagePath);
		const reopened = await w.restore();
		assert.notEqual(reopened.status, "conversation-only", JSON.stringify(reopened));
		assert.deepEqual(readFileSync(w.imagePath), secondImage);
		const after = await w.release();
		assert.equal(after.saved && after.unchanged, false, after.saved ? "" : after.error.message);
		assert.deepEqual(await w.generations(), [1, 2, 3]);
	});
});

/**
 * The refusal of a restore that would delete or replace the image an interrupted restore placed while the system says
 * it may still be attached: on macOS this change's attach check (`busy`), on Windows the check that asks Windows first
 * (`chain-conflict`); either way nothing is undone.
 */
function assertKeptWhileAttached(
	format: "apfs-sparseimage" | "vhdx-ntfs",
	error: { readonly code?: string; readonly message?: string },
): void {
	if (format === "apfs-sparseimage") {
		assert.equal(error.code, "busy", String(error.message));
		assert.match(String(error.message), /nothing was undone/u);
	} else {
		assert.equal(error.code, "chain-conflict", String(error.message));
		assert.match(String(error.message), /without detaching, replacing, or deleting anything/u);
	}
}

/** The image formats a worktree here gets: on Linux whichever a test asks for, on macOS and Windows the host's own. */
const formatsHere: readonly string[] =
	process.platform === "linux"
		? ["apfs-sparseimage", "vhdx-ntfs"]
		: [process.platform === "win32" ? "vhdx-ntfs" : "apfs-sparseimage"];

describe("a restore whose read-only check of the placed image may leave it attached", () => {
	for (const format of ["apfs-sparseimage", "vhdx-ntfs"] as const) {
		test.skipIf(!formatsHere.includes(format))(
			`undoes nothing, keeps both images and the restore record, and the next restore finishes it (${format})`,
			async () => {
				const { ReadOnlyCheckLeftAttached } = await import(
					"../../packages/coding-agent/src/core/snapshots/image-platform.js"
				);
				image.linuxFormat = format;
				const w = await savedWorktree();
				w.edit(12288, 0xb0);
				const second = await w.release();
				assert.equal(second.saved && second.generation, 2, second.saved ? "" : second.error.message);
				image.saved = image.writes;
				await w.controller.mount({ imagePath: "", mountPoint: w.cwd, format });
				image.onListingRead = (imagePath) => {
					throw new ReadOnlyCheckLeftAttached(imagePath, format, "FOLDER", new Error("busy"));
				};

				// Going back to generation 1 places its image, then checks it read-only before the mount.
				const failed = await w.restore(1).then(
					() => assert.fail("the restore went ahead"),
					(error: unknown) => error as { readonly code?: string; readonly message?: string },
				);

				assert.equal(failed.code, "busy");
				assert.match(String(failed.message), /Nothing was undone: the restored image stays at "/u);
				assert.equal(w.mounted.has(w.cwd), false, "nothing is mounted over an image the check may hold");
				const folder = dirname(w.imagePath);
				const aside = () => readdirSync(folder).filter((name) => name.startsWith(".atomic-restore-prev-"));
				assert.equal(aside().length, 1, "the previous image is kept aside");
				// Generation 2's write is in the image kept aside, not in generation 1's image placed at the worktree's path.
				assert.equal(
					readFileSync(join(folder, aside()[0]!))[12288],
					0xb0,
					"the previous image keeps generation 2's write",
				);
				assert.notEqual(readFileSync(w.imagePath)[12288], 0xb0, "the placed generation 1 image stays at the path");
				assert.ok(readdirSync(join(w.stateDir())).includes("restore.json"), "the restore record stays");

				// While the worktree is detached its folder shows none of the image's files.
				const shelf = join(w.root, "shelf");
				mkdirSync(shelf);
				for (const name of readdirSync(w.cwd)) renameSync(join(w.cwd, name), join(shelf, name));

				// A restore right away, while the check still holds the placed image privately (or the system can't tell),
				// deletes nothing and mounts nothing.
				image.onListingRead = undefined;
				for (const attached of [true, undefined]) {
					image.attachedAnywhere = attached;
					const retry = await w.restore(1).then(
						() => assert.fail("the restore went ahead while the image may still be attached"),
						(error: unknown) => error as { readonly code?: string; readonly message?: string },
					);
					assertKeptWhileAttached(format, retry);
					assert.equal(w.mounted.has(w.cwd), false);
					assert.ok(readFileSync(w.imagePath).length > 0, "the placed image is still there");
					assert.equal(aside().length, 1, "and so is the previous one");
					assert.equal(readFileSync(join(folder, aside()[0]!))[12288], 0xb0);
					assert.ok(readdirSync(join(w.stateDir())).includes("restore.json"), "the restore record stays");
				}

				// Once the system confirms the image is detached, an unforced retry still preserves both images and
				// restore.json (detachment alone is not content proof), and --force finishes the restore cleanly.
				image.attachedAnywhere = false;
				await assert.rejects(
					w.restore(1),
					(error: unknown) => (error as { code?: string }).code === "chain-conflict",
				);
				assert.equal(aside().length, 1, "previous image stays without --force");
				assert.ok(readdirSync(join(w.stateDir())).includes("restore.json"), "restore.json stays without --force");

				const again = await w.restore(1, true);
				assert.equal(again.status, "restored", JSON.stringify(again));
				assert.ok(w.mounted.has(w.cwd));
				assert.equal(readdirSync(join(w.stateDir())).includes("restore.json"), false);
			},
		);

		test.skipIf(!formatsHere.includes(format))(
			`whose placed image is written to while the system is asked about it deletes nothing, forced or not (${format})`,
			async () => {
				const { ReadOnlyCheckLeftAttached } = await import(
					"../../packages/coding-agent/src/core/snapshots/image-platform.js"
				);
				image.linuxFormat = format;
				const w = await savedWorktree();
				w.edit(12288, 0xb0);
				const second = await w.release();
				assert.equal(second.saved && second.generation, 2, second.saved ? "" : second.error.message);
				image.saved = image.writes;
				await w.controller.mount({ imagePath: "", mountPoint: w.cwd, format });
				image.onListingRead = (imagePath) => {
					throw new ReadOnlyCheckLeftAttached(imagePath, format, "FOLDER", new Error("busy"));
				};
				await assert.rejects(w.restore(1), (error: unknown) => (error as { code?: string }).code === "busy");
				image.onListingRead = undefined;
				const folder = dirname(w.imagePath);
				const aside = () => readdirSync(folder).filter((name) => name.startsWith(".atomic-restore-prev-"));
				const shelf = join(w.root, "shelf");
				mkdirSync(shelf);
				for (const name of readdirSync(w.cwd)) renameSync(join(w.cwd, name), join(shelf, name));

				// The system says the image is attached nowhere, but a write reaches it while it is asked.
				image.attachedAnywhere = false;
				image.onAttachedProbe = (imagePath) => {
					image.onAttachedProbe = undefined;
					const fd = openSync(imagePath, "r+");
					try {
						writeSync(fd, Buffer.alloc(4096, 0xc1), 0, 4096, 20480);
					} finally {
						closeSync(fd);
					}
				};
				const changed = await w.restore(1).then(
					() => assert.fail("the restore went ahead over an image written while it was asked about"),
					(error: unknown) => error as { readonly code?: string; readonly message?: string },
				);

				assert.equal(changed.code, "chain-conflict", String(changed.message));
				assert.equal(readFileSync(w.imagePath)[20480], 0xc1, "the placed image, written to, stays");
				assert.equal(aside().length, 1, "and so does the previous one");
				assert.equal(readFileSync(join(folder, aside()[0]!))[12288], 0xb0);
				assert.ok(readdirSync(join(w.stateDir())).includes("restore.json"), "the restore record stays");
				assert.equal(w.mounted.has(w.cwd), false);

				// A forced restore replaces that changed image only once the system confirms it is attached nowhere.
				image.attachedAnywhere = true;
				const forced = await w.restore(1, true).then(
					() => assert.fail("the forced restore replaced an image that may still be attached"),
					(error: unknown) => error as { readonly code?: string; readonly message?: string },
				);
				assertKeptWhileAttached(format, forced);
				assert.equal(readFileSync(w.imagePath)[20480], 0xc1, "the placed image stays");
				assert.equal(aside().length, 1, "and so does the previous one");
				assert.ok(readdirSync(join(w.stateDir())).includes("restore.json"), "the restore record stays");
				assert.equal(w.mounted.has(w.cwd), false);
			},
		);
	}

	// macOS detaches whatever volume the worktree's folder shows: the detach names the folder, not the image.
	test.skipIf(!formatsHere.includes("apfs-sparseimage"))(
		"whose worktree folder shows a volume macOS can't identify detaches nothing there, forced or not",
		async () => {
			const { ReadOnlyCheckLeftAttached } = await import(
				"../../packages/coding-agent/src/core/snapshots/image-platform.js"
			);
			const w = await savedWorktree();
			w.edit(12288, 0xb0);
			const second = await w.release();
			assert.equal(second.saved && second.generation, 2, second.saved ? "" : second.error.message);
			image.saved = image.writes;
			await w.controller.mount({ imagePath: "", mountPoint: w.cwd, format: "apfs-sparseimage" });
			image.onListingRead = (imagePath) => {
				throw new ReadOnlyCheckLeftAttached(imagePath, "apfs-sparseimage", "FOLDER", new Error("busy"));
			};
			await assert.rejects(w.restore(1), (error: unknown) => (error as { code?: string }).code === "busy");
			image.onListingRead = undefined;
			const folder = dirname(w.imagePath);
			const aside = () => readdirSync(folder).filter((name) => name.startsWith(".atomic-restore-prev-"));
			const placed = readFileSync(w.imagePath);

			// The folder shows a volume again, and macOS can't tell which one.
			await w.controller.mount({ imagePath: "", mountPoint: w.cwd, format: "apfs-sparseimage" });
			const events: string[] = [];
			w.hooks.beforeDetach = () => events.push("detach");
			w.controller.verifyMountIdentity = async ({ mountPoint }) => {
				events.push("folder checked");
				throw new SnapshotError({
					code: "io",
					message: `Atomic couldn't tell what "${mountPoint}" shows (hdiutil info failed), so it didn't detach or save anything there. Run the command again.`,
					retryable: true,
				});
			};
			for (const force of [undefined, true] as const) {
				// Atomic's refusal when it can't tell what the folder shows may pass on a retry: the restore reports it and the
				// conversation goes on.
				const refused = await w.restore(1, force);
				if (refused.status !== "conversation-only" || refused.why !== "error") {
					assert.fail(
						`the restore went ahead over a folder showing a volume macOS can't identify: ${JSON.stringify(refused)}`,
					);
				}
				assert.equal(refused.error?.code, "io", refused.message);
				assert.match(refused.message, /couldn't tell what ".*" shows/u);
				assert.match(refused.message, /nothing was undone/u);
			}
			assert.deepEqual(events, ["folder checked", "folder checked"], "no detach ran");
			assert.ok(w.mounted.has(w.cwd), "the folder still shows its volume");
			assert.deepEqual(readFileSync(w.imagePath), placed, "the placed image is untouched");
			assert.equal(aside().length, 1, "and so is the previous one");
			assert.ok(readdirSync(join(w.stateDir())).includes("restore.json"), "the restore record stays");

			// Once the folder shows the placed image's volume, it detaches after that check, and a forced restore replaces the
			// image the detach wrote to.
			w.controller.verifyMountIdentity = async () => {
				events.push("folder checked");
			};
			const shelf = join(w.root, "shelf");
			mkdirSync(shelf);
			for (const name of readdirSync(w.cwd)) renameSync(join(w.cwd, name), join(shelf, name));
			const again = await w.restore(1, true);
			assert.equal(again.status, "restored", JSON.stringify(again));
			assert.deepEqual(events.slice(2, 4), ["folder checked", "detach"]);
		},
	);
});

// On a macOS host the worktrees here are the host's own images, not Windows ones: these run on Linux and Windows.
describe.skipIf(process.platform === "darwin")(
	"a Windows save that block-clones the detached image and mounts the worktree again before its diff",
	() => {
		/** A Windows worktree on a volume that block-clones (ReFS, Dev Drive), whose controller makes no checkpoint. */
		async function cloningWorktree() {
			image.linuxFormat = "vhdx-ntfs";
			image.blockClones = true;
			const mounts = detachingMounts();
			const w = await worktree(mounts.controller);
			// Only the clones saves make count (on Windows, init block-clones the base image too).
			image.clonesMade = 0;
			w.edit(8192, 0xaa);
			return { ...w, ...mounts };
		}

		test("records the worktree's listing, so the next release of the same files finds nothing changed", async () => {
			const w = await cloningWorktree();

			const saved = await w.save({ reason: "release", keepMounted: true });

			assert.equal(saved.saved && saved.generation, 1, saved.saved ? "" : saved.error.message);
			assert.equal(image.clonesMade, 1, "the save diffed a block clone of the detached image");
			const marker = JSON.parse(readFileSync(join(w.stateDir(), "chain.json"), "utf8")) as Record<string, unknown>;
			assert.match(String(marker.worktreeListingDigest), /^[0-9a-f]{64}$/u);
			image.saved = image.writes;
			const released = await w.release();
			assert.equal(released.saved && released.unchanged, true, released.saved ? "" : released.error.message);
			assert.deepEqual(await w.generations(), [1]);
		});

		test("records no listing when a file is written once the worktree is mounted again, so the next release saves", async () => {
			const w = await cloningWorktree();
			// Written once the worktree is back, while the clone is diffed: not in the saved content.
			w.hooks.afterMount = () => {
				w.hooks.afterMount = undefined;
				w.edit(16384, 0xab);
			};

			const saved = await w.save({ reason: "release", keepMounted: true });

			assert.equal(saved.saved && saved.generation, 1, saved.saved ? "" : saved.error.message);
			const marker = JSON.parse(readFileSync(join(w.stateDir(), "chain.json"), "utf8")) as Record<string, unknown>;
			assert.equal(marker.worktreeListingDigest, undefined, "the listing walked after the write isn't recorded");
			image.saved = image.writes;
			const released = await w.release();
			assert.equal(released.saved && released.unchanged, false, released.saved ? "" : released.error.message);
			assert.deepEqual(await w.generations(), [1, 2]);
		});

		test("records no listing when a top-level file is deleted once the worktree is mounted again, so the next release saves", async () => {
			const w = await cloningWorktree();
			// Deleted once the worktree is back, while the clone is diffed: the saved content still holds it.
			w.hooks.afterMount = () => {
				w.hooks.afterMount = undefined;
				unlinkSync(join(w.cwd, "edit-8192"));
				image.writes += 1;
			};

			const saved = await w.save({ reason: "release", keepMounted: true });

			assert.equal(saved.saved && saved.generation, 1, saved.saved ? "" : saved.error.message);
			const marker = JSON.parse(readFileSync(join(w.stateDir(), "chain.json"), "utf8")) as Record<string, unknown>;
			assert.equal(marker.worktreeListingDigest, undefined, "the listing walked after the deletion isn't recorded");
			image.saved = image.writes;
			const released = await w.release();
			assert.equal(released.saved && released.unchanged, false, released.saved ? "" : released.error.message);
			assert.deepEqual(await w.generations(), [1, 2]);
		});

		test("records no listing when a file is written after the save began and before the detach, so the next release saves", async () => {
			const w = await cloningWorktree();
			// Written after the moment the save fixes its content is read, just before the detach.
			w.hooks.beforeDetach = () => {
				w.hooks.beforeDetach = undefined;
				w.edit(16384, 0xac);
			};

			const saved = await w.save({ reason: "release", keepMounted: true });

			assert.equal(saved.saved && saved.generation, 1, saved.saved ? "" : saved.error.message);
			const marker = JSON.parse(readFileSync(join(w.stateDir(), "chain.json"), "utf8")) as Record<string, unknown>;
			assert.equal(
				marker.worktreeListingDigest,
				undefined,
				"a listing holding a file changed after the save began isn't recorded",
			);
			image.saved = image.writes;
			const released = await w.release();
			assert.equal(released.saved && released.unchanged, false, released.saved ? "" : released.error.message);
			assert.deepEqual(await w.generations(), [1, 2]);
		});
	},
);

// On a macOS host the worktrees here are the host's own images, not Windows ones: these run on Linux and Windows.
describe.skipIf(process.platform === "darwin")("a Windows restore into a new folder", () => {
	test("starts the read-only check's session before it downloads anything, and reads the image through it before the mount", async () => {
		image.linuxFormat = "vhdx-ntfs";
		const w = await savedWorktree();
		image.stubSessions = true;
		image.events.length = 0;

		const restored = await restoreSnapshot({
			cwd: join(w.root, "elsewhere"),
			chain: "doc",
			snapshots: w.snapshots,
			agentDir: w.agentDir,
			env: {},
			onProgress: (progress) => {
				if (image.events.at(-1) !== `progress ${progress.phase}`) image.events.push(`progress ${progress.phase}`);
			},
		});

		assert.equal(restored.status, "restored", "message" in restored ? restored.message : "");
		assert.equal(image.events[0], "session started", image.events.join(", "));
		const read = image.events.indexOf("listing read through the session");
		assert.ok(read > image.events.indexOf("progress diff-download"), image.events.join(", "));
		assert.equal(image.events.at(read + 1), "session ended");
		assert.equal(image.events.filter((event) => event === "session started").length, 1);
	});
});

describe("a save that keeps the worktree mounted", () => {
	test("records the listing of the detached image it saved, read before it mounts the worktree again", async () => {
		const w = await savedWorktree();
		w.edit(12288, 0xae);
		const reads = image.listingReads;

		const saved = await w.save({ reason: "release", keepMounted: true });

		assert.equal(saved.saved && saved.generation, 2, saved.saved ? "" : saved.error.message);
		assert.equal(image.listingReads, reads + 1);
		const marker = JSON.parse(readFileSync(join(w.stateDir(), "chain.json"), "utf8")) as Record<string, unknown>;
		assert.equal(marker.generation, 2);
		assert.match(String(marker.worktreeListingDigest), /^[0-9a-f]{64}$/u);
		assert.equal(typeof marker.worktreeListingFixedAt, "object");
		assert.ok(w.mounted.has(w.cwd), "the worktree is mounted again");
	});

	test("whose read of the detached image may leave it attached stops, and leaves the worktree detached with how to mount it again", async () => {
		const { ReadOnlyCheckLeftAttached } = await import(
			"../../packages/coding-agent/src/core/snapshots/image-platform.js"
		);
		const w = await savedWorktree();
		w.edit(12288, 0xaf);
		image.onListingRead = (imagePath) => {
			throw new ReadOnlyCheckLeftAttached(imagePath, "apfs-sparseimage", "FOLDER", new Error("busy"));
		};

		const saved = await w.save({ reason: "release", keepMounted: true });

		assert.equal(saved.saved, false);
		assert.equal(!saved.saved && saved.error.code, "busy");
		assert.match(
			!saved.saved ? saved.error.message : "",
			/The worktree stays detached; once the image is detached, mount it again with `atomic snapshots restore --chain doc --into /u,
		);
		assert.equal(w.mounted.has(w.cwd), false, "the worktree isn't mounted again over an image that may be attached");
		assert.deepEqual(await w.generations(), [1]);
	});

	test("through a copy Atomic's own controller makes without detaching records the worktree's listing, so the next release finds nothing changed", async () => {
		// Windows' own controller copies the image through a shadow copy of the volume holding it, and never detaches it.
		const mounts = detachingMounts();
		const copies: string[] = [];
		mounts.controller.checkpoint = async ({ imagePath }) => {
			const clonePath = `${imagePath}.copy-${copies.length}`;
			copyFileSync(imagePath, clonePath);
			copies.push(clonePath);
			return { clonePath };
		};
		mounts.controller.release = async () => {
			for (const copy of copies.splice(0)) rmSync(copy, { force: true });
		};
		const w = await worktree(mounts.controller);
		let detaches = 0;
		mounts.hooks.beforeDetach = () => {
			detaches += 1;
		};
		w.edit(8192, 0xaa);

		const saved = await w.save({ reason: "release", keepMounted: true });

		assert.equal(saved.saved && saved.generation, 1, saved.saved ? "" : saved.error.message);
		assert.equal(detaches, 0, "the save copied the image without detaching the worktree");
		const marker = JSON.parse(readFileSync(join(w.stateDir(), "chain.json"), "utf8")) as Record<string, unknown>;
		assert.match(String(marker.worktreeListingDigest), /^[0-9a-f]{64}$/u);
		image.saved = image.writes;
		const released = await w.release();
		assert.equal(released.saved && released.unchanged, true, released.saved ? "" : released.error.message);
		assert.deepEqual(await w.generations(), [1]);
	});
});

describe("a host fork into a folder Atomic mounts itself", () => {
	for (const format of ["apfs-sparseimage", "vhdx-ntfs"] as const) {
		test.skipIf(!formatsHere.includes(format))(
			`records the listing read from its image before the mount, so a write once it is mounted isn't taken for saved (${format})`,
			async () => {
				const { hostForkSnapshot } = await import("../../packages/coding-agent/src/core/snapshots/index.js");
				const { readWorktreeListing } = await import(
					"../../packages/coding-agent/src/core/snapshots/worktree-changes.js"
				);
				image.linuxFormat = format;
				const w = await savedWorktree();
				const into = join(w.root, "forked");
				// Mounted, the forked image shows the saved files; then a program writes one more before anything else.
				w.hooks.afterMount = () => {
					if (!w.mounted.has(into)) return;
					image.events.push("mounted");
					for (const name of readdirSync(w.cwd)) copyFileSync(join(w.cwd, name), join(into, name));
					writeFileSync(join(into, "written-once-mounted"), "not saved");
				};
				// Older than the margin a listing's change times are checked against.
				await new Promise((resolve) => setTimeout(resolve, 200));
				image.events.length = 0;

				const forked = await hostForkSnapshot({
					into,
					fromChain: "doc",
					from: { storage: w.snapshots.storage },
					snapshots: w.snapshots,
					agentDir: w.agentDir,
					env: {},
				});

				assert.deepEqual(image.events, ["listing read", "mounted"], "the image is read before it is mounted");
				const marker = JSON.parse(readFileSync(join(dirname(forked.imagePath), "chain.json"), "utf8")) as {
					readonly worktreeListingDigest?: string;
				};
				assert.equal(
					marker.worktreeListingDigest,
					(await readWorktreeListing(w.cwd, { os: "darwin" })).digest,
					"the listing recorded is the saved files'",
				);
				assert.notEqual(marker.worktreeListingDigest, (await readWorktreeListing(into, { os: "darwin" })).digest);
			},
		);

		/**
		 * Forks chain "doc" into a new folder while `duringRead` runs as the fork reads its image before the mount, and
		 * returns what the fork refused with, where it left the image, and whether anything mounted the folder.
		 */
		const forkStoppedWhileReading = async (
			duringRead: (into: string, imagePath: string, mounted: Set<string>) => void,
		) => {
			const { hostForkSnapshot } = await import("../../packages/coding-agent/src/core/snapshots/index.js");
			image.linuxFormat = format;
			const w = await savedWorktree();
			const into = join(w.root, "forked");
			let mountedThere = false;
			w.hooks.afterMount = () => {
				if (w.mounted.has(into)) mountedThere = true;
			};
			image.onListingRead = (imagePath) => duringRead(into, imagePath, w.mounted);
			const refused = await hostForkSnapshot({
				into,
				fromChain: "doc",
				from: { storage: w.snapshots.storage },
				snapshots: w.snapshots,
				agentDir: w.agentDir,
				env: {},
			}).then(
				() => assert.fail("the fork went ahead"),
				(error: unknown) => error as { readonly code?: string; readonly message?: string },
			);
			const left = /at "([^"]+)"/u.exec(String(refused.message).split("Atomic left it")[1] ?? "")?.[1];
			return { refused, left, mountedThere };
		};

		test.skipIf(!formatsHere.includes(format))(
			`whose read-only check of its image may leave it attached stops before the mount, leaves the image and writes no record (${format})`,
			async () => {
				const { ReadOnlyCheckLeftAttached } = await import(
					"../../packages/coding-agent/src/core/snapshots/image-platform.js"
				);
				const { refused, left, mountedThere } = await forkStoppedWhileReading((_into, imagePath) => {
					throw new ReadOnlyCheckLeftAttached(imagePath, format, "FOLDER", new Error("busy"));
				});

				assert.equal(refused.code, "busy", String(refused.message));
				assert.match(
					String(refused.message),
					/may be attached all the same, so Atomic left it at ".+" and wrote no record/u,
				);
				assert.ok(left !== undefined && readFileSync(left).length > 0, "the image stays where the fork placed it");
				assert.equal(readdirSync(dirname(left)).includes("chain.json"), false, "and no record of the worktree");
				assert.equal(mountedThere, false, "nothing is mounted");
			},
		);

		for (const [what, duringRead, code] of [
			[
				"files are written into its folder",
				(into: string, _mounted: Set<string>) => writeFileSync(join(into, "written"), "x"),
				"target-not-empty",
			],
			[
				"something is mounted at its folder",
				(into: string, mounted: Set<string>) => mounted.add(into),
				"chain-conflict",
			],
		] as const) {
			test.skipIf(!formatsHere.includes(format))(
				`that ${what} while it reads its image stops before the mount, leaves the image and writes no record (${format})`,
				async () => {
					const { refused, left, mountedThere } = await forkStoppedWhileReading((into, _imagePath, mounted) =>
						duringRead(into, mounted),
					);

					assert.equal(refused.code, code, String(refused.message));
					if (code === "chain-conflict") {
						assert.match(
							String(refused.message),
							/^Something was mounted at ".+" while the fork read its image: unmount it, or fork into another folder\. /u,
						);
					}
					assert.match(
						String(refused.message),
						/This fork didn't mount its image: Atomic left it at ".+" and wrote no record of the worktree\. Check that nothing else holds it before you delete it/u,
					);
					assert.ok(
						left !== undefined && readFileSync(left).length > 0,
						"the image stays where the fork placed it",
					);
					assert.equal(readdirSync(dirname(left)).includes("chain.json"), false, "and no record of the worktree");
					assert.equal(mountedThere, false, "the fork mounts nothing over it");
				},
			);
		}
	}
});
