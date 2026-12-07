import assert from "node:assert/strict";
import {
	chmodSync,
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	initSnapshotWorktree,
	listSnapshots,
	prepareSnapshotBase,
	restoreSnapshot,
	type SnapshotMountContext,
	type SnapshotMountController,
	saveSnapshot,
} from "@bastani/atomic";
import { afterEach, describe, test, vi } from "vitest";
import { readCheckpointBinding } from "../../packages/coding-agent/src/core/snapshots/markers.js";

/**
 * What a read-only attach of the detached image shows, at the operating system's boundary: the files as they were when
 * the image was detached. The image shows its saved files when no write reached it since its last save (`saved` is
 * the worktree's write count at that save, `atDetach` its count when the detach began); then the check answers with
 * the image's stamp, otherwise with nothing, as the real check does when it sees other files.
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
	/**
	 * Atomic's own mount controller in these tests (see `detachingMounts`): what a save or restore uses when the caller
	 * names no controller, so it takes the path of a worktree Atomic mounts itself.
	 */
	builtIn: undefined as SnapshotMountController | undefined,
	/** The image format a Linux host gets here: a macOS image, unless a test asks for its own (a Linux one). */
	linuxFormat: "apfs-sparseimage" as "apfs-sparseimage" | "xfs-raw",
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/detached-image.js", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/detached-image.js")>();
	const { readBackingFileStamp } = await import("../../packages/coding-agent/src/core/snapshots/image-platform.js");
	return {
		...real,
		detachedImageShowsListing: async (imagePath: string) => {
			image.checks += 1;
			image.onCheck?.(imagePath);
			return image.atDetach === image.saved ? await readBackingFileStamp(imagePath) : undefined;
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
		builtIn: undefined,
		linuxFormat: "apfs-sparseimage",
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
	const hooks = { beforeDetach: undefined as (() => void) | undefined };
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
	return { cwd, edit, save, release, generations, stateDir, restoredImage };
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
	return { ...w, ...mounts, savedBytes: first.saved ? first.diffDataBytes : 0 };
}

describe("a release save", () => {
	test("of a worktree a host's mount controller mounts saves in full and never reads the host's image", async () => {
		const w = await savedWorktree({ host: true });

		const released = await w.save({ reason: "release" });

		assert.equal(released.saved && released.unchanged, false, released.saved ? "" : released.error.message);
		assert.deepEqual(await w.generations(), [1, 2]);
		assert.equal(image.checks, 0, "no read-only check of the host's image");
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
	});
});
