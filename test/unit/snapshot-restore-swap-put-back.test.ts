import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { sha256OfFile } from "../helpers/snapshot-image-fixtures.js";

/** Runs right before restore's next `link` or `rename` from the worktree image, like another program racing it. */
const race: {
	beforeInstallLink?: (src: string, dest: string) => void;
	beforeMoveAside?: (from: string, to: string) => void;
	/** Runs right after restore moves the worktree image aside. */
	afterMoveAside?: (from: string, to: string) => void;
	beforeChainMarkerWrite?: () => void;
	/** Runs right after restore deletes the file at `path`, or moves it to another name (`to`). */
	afterUnlinkOf?: { readonly path: string; readonly run: (to?: string) => void };
	/** Makes restore's next move back of a file whose name starts with this fail, as the file system refusing it. */
	failMoveBackFrom?: string;
	/** Makes restore's next unlink of a file whose name starts with this fail with EPERM. */
	failUnlinkPrefix?: string;
	/** Answers restore's next look at `path` (after `skip` more) with an error of this code, after `run`. */
	failLstatOf?: { readonly path: string; readonly code: string; readonly run: () => void; skip?: number };
} = {};

vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		async link(src: string, dest: string) {
			const hook = race.beforeInstallLink;
			if (hook) {
				race.beforeInstallLink = undefined;
				hook(src, dest);
			}
			return await fs.link(src, dest);
		},
		async rename(from: string, to: string) {
			const hook = race.beforeMoveAside;
			if (hook && basename(String(to)).startsWith(".atomic-restore-prev-")) {
				race.beforeMoveAside = undefined;
				hook(from, to);
			}
			const markerHook = race.beforeChainMarkerWrite;
			if (markerHook && basename(String(to)) === "chain.json") {
				race.beforeChainMarkerWrite = undefined;
				markerHook();
			}
			await fs.rename(from, to);
			const after = race.afterMoveAside;
			if (after && basename(String(to)).startsWith(".atomic-restore-prev-")) {
				race.afterMoveAside = undefined;
				after(from, to);
			}
			const removed = race.afterUnlinkOf;
			if (removed && String(from) === removed.path) {
				race.afterUnlinkOf = undefined;
				removed.run(String(to));
			}
		},
		async lstat(path: string, options?: Parameters<typeof fs.lstat>[1]) {
			const failing = race.failLstatOf;
			if (failing && String(path) === failing.path && (failing.skip ?? 0) > 0) {
				failing.skip = (failing.skip ?? 0) - 1;
			} else if (failing && String(path) === failing.path) {
				race.failLstatOf = undefined;
				failing.run();
				throw Object.assign(new Error(`${failing.code}: can't look at ${path}`), { code: failing.code });
			}
			return await fs.lstat(path, options as never);
		},
		async unlink(path: string) {
			const failPrefix = race.failUnlinkPrefix;
			if (failPrefix && basename(String(path)).startsWith(failPrefix)) {
				race.failUnlinkPrefix = undefined;
				throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${path}'`), { code: "EPERM" });
			}
			await fs.unlink(path);
			const hook = race.afterUnlinkOf;
			if (hook && String(path) === hook.path) {
				race.afterUnlinkOf = undefined;
				hook.run();
			}
		},
	};
});
vi.mock("../../packages/coding-agent/src/core/snapshots/restore-slot.js", async (original) => {
	const real = await original<typeof import("../../packages/coding-agent/src/core/snapshots/restore-slot.js")>();
	return {
		...real,
		async moveNoReplace(from: string, to: string) {
			const failing = race.failMoveBackFrom;
			if (failing && basename(String(from)).startsWith(failing)) {
				race.failMoveBackFrom = undefined;
				// A folder that isn't there: the file system refuses the move, and the move reports it as it reports any.
				return await real.moveNoReplace(from, join(String(to), "missing", "image"));
			}
			return await real.moveNoReplace(from, to);
		},
	};
});
vi.resetModules();
const {
	initSnapshotWorktree,
	prepareSnapshotBase,
	readBackingFileStamp,
	restoreSnapshot,
	SnapshotError,
	saveSnapshot,
	writeRestoreMarker,
} = await import("../../packages/coding-agent/src/core/snapshots/index.js");
const { markImageClean } = await import("../../packages/coding-agent/src/core/snapshots/image-platform.js");
const { readRestoreMarker, resolveWorktreeStateDir } = await import(
	"../../packages/coding-agent/src/core/snapshots/markers.js"
);
const { CHANGE_TIME_MARGIN_MS } = await import("../../packages/coding-agent/src/core/snapshots/worktree-changes.js");
type SnapshotMountController =
	import("../../packages/coding-agent/src/core/snapshots/index.js").SnapshotMountController;

const IMAGE_BYTES = 16 * 1024 * 1024;
const BLOCK = 4096;
const CHAIN = "put-back";
const tempDirs: string[] = [];

afterEach(() => {
	race.beforeInstallLink = undefined;
	race.failLstatOf = undefined;
	race.failMoveBackFrom = undefined;
	race.failUnlinkPrefix = undefined;
	race.afterMoveAside = undefined;
	race.beforeMoveAside = undefined;
	race.afterUnlinkOf = undefined;
	race.beforeChainMarkerWrite = undefined;
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function mountController(hooks: { failMount?: (imagePath: string) => boolean } = {}) {
	const mounted = new Map<string, string>();
	const controller: SnapshotMountController = {
		async createImage({ imagePath, sizeBytes }) {
			writeFileSync(imagePath, Buffer.alloc(sizeBytes, 0));
		},
		async mount({ imagePath, mountPoint }) {
			if (hooks.failMount?.(imagePath)) throw new Error("mount failed");
			mkdirSync(mountPoint, { recursive: true });
			mounted.set(resolve(mountPoint), resolve(imagePath));
		},
		async unmount({ mountPoint }) {
			mounted.delete(resolve(mountPoint));
		},
		async isMounted(mountPoint) {
			return mounted.has(resolve(mountPoint));
		},
		async mountedImagePath(mountPoint) {
			return mounted.get(resolve(mountPoint));
		},
		async imageDigest({ imagePath }) {
			return [...mounted.values()].includes(resolve(imagePath)) ? undefined : sha256OfFile(imagePath);
		},
	};
	return { controller, mounted };
}

/** An edit made through a mounted worktree: the image's bytes change, and so does a file in the folder. */
function editWorktree(imagePath: string, mountPoint: string, offset: number, fill: number): void {
	const data = readFileSync(imagePath);
	data.fill(fill, offset, offset + BLOCK);
	writeFileSync(imagePath, data);
	writeFileSync(join(mountPoint, "edited.txt"), `${offset}:${fill}\n`);
}

/** Puts a new file with other bytes at `path`, the way a program saving a file replaces it. */
function replaceWithOtherFile(path: string, fill: number): Buffer {
	const bytes = Buffer.alloc(IMAGE_BYTES, fill);
	const temp = join(dirname(path), `other-${fill}.tmp`);
	writeFileSync(temp, bytes);
	renameSync(temp, path);
	return bytes;
}

/** A restore into worktree B that crashed right after placing its replacement image, before mounting it. */
async function interruptedRestore(env: Awaited<ReturnType<typeof behindHeadWorktree>>) {
	await env.mount.controller.unmount({ imagePath: env.imageB, mountPoint: env.workB, format: "xfs-raw" });
	const originalStamp = await readBackingFileStamp(env.imageB);
	const backup = join(dirname(env.imageB), `.atomic-restore-prev-1-${randomUUID()}${extname(env.imageB)}`);
	renameSync(env.imageB, backup);
	copyFileSync(backup, env.imageB);
	await writeRestoreMarker(env.stateDir, {
		version: 2,
		chain: CHAIN,
		snapshotId: "snap-crashed",
		generation: 2,
		targetImagePath: env.imageB,
		backupImagePath: backup,
		phase: "installed",
		originalStamp,
		originalClean: true,
		installedStamp: await markImageClean(env.imageB),
		installedDigest: sha256OfFile(env.imageB),
		startedAt: new Date().toISOString(),
	});
	return { backup };
}

/** Worktree B, restored at generation 1 and mounted, while the chain's head is at generation 2. */
async function behindHeadWorktree(hooks: { failMount?: (imagePath: string) => boolean } = {}) {
	const root = mkdtempSync(join(tmpdir(), "snap-put-back-"));
	tempDirs.push(root);
	const storeDir = join(root, "store");
	mkdirSync(storeDir, { recursive: true });
	const mount = mountController(hooks);
	const snapshots = {
		on: true,
		storage: pathToFileURL(storeDir).toString(),
		imageSizeBytes: IMAGE_BYTES,
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		mountController: mount.controller,
	};
	const common = { agentDir: join(root, "agent"), env: {}, snapshots };
	const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE_BYTES, envHash: "sha256:put-back", ...common });
	const workA = join(root, "work-a");
	const workB = join(root, "work-b");
	const init = await initSnapshotWorktree({ cwd: workA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	editWorktree(init.imagePath, workA, BLOCK, 0x10);
	assert.equal((await saveSnapshot({ cwd: workA, chain: CHAIN, ...common })).saved, true);
	// Older than the restore, as the root of a real mounted image is, so the restore records a listing of its files.
	mkdirSync(workB, { recursive: true });
	await new Promise((resolve) => setTimeout(resolve, CHANGE_TIME_MARGIN_MS + 50));
	const woke = await restoreSnapshot({ cwd: workB, chain: CHAIN, ...common });
	if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
	editWorktree(init.imagePath, workA, BLOCK, 0x20);
	assert.equal((await saveSnapshot({ cwd: workA, chain: CHAIN, ...common })).saved, true);
	const { stateDir } = await resolveWorktreeStateDir(snapshots.imageDir, workB);
	return { mount, common, workB, imageB: woke.imagePath, stateDir };
}

function backupsBeside(imagePath: string): string[] {
	return readdirSync(dirname(imagePath))
		.filter((name) => name.startsWith(".atomic-restore-prev-"))
		.map((name) => join(dirname(imagePath), name));
}

function unsupportedLink(): never {
	throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });
}

describe("a restore that must put the worktree's image back only puts back and mounts the image it moved aside", () => {
	test("on a file system that can't install without replacing, the image goes back and is mounted again", async () => {
		const env = await behindHeadWorktree();
		const original = readFileSync(env.imageB);
		race.beforeInstallLink = unsupportedLink;

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
			(error) =>
				error instanceof SnapshotError &&
				error.code === "chain-conflict" &&
				error.message.includes("does not support atomic no-replace install"),
		);

		assert.deepEqual(readFileSync(env.imageB), original);
		assert.deepEqual(backupsBeside(env.imageB), []);
		assert.equal(env.mount.mounted.get(resolve(env.workB)), resolve(env.imageB));
		assert.equal(await readRestoreMarker(env.stateDir), undefined);
	});

	test("a failed mount that wrote to a first image restored into a folder keeps that image, and reports only the failure", async () => {
		const env = await behindHeadWorktree();
		const workC = join(dirname(env.workB), "work-c");
		mkdirSync(workC, { recursive: true });
		const message = "Mounting a disk image needs administrator rights on this machine.";
		const controller = env.mount.controller;
		const mount = controller.mount.bind(controller);
		let written: Buffer | undefined;
		let imageC = "";
		controller.mount = async (request) => {
			if (written !== undefined) return mount(request);
			imageC = request.imagePath;
			editWorktree(imageC, workC, BLOCK * 3, 0x5e);
			written = readFileSync(imageC);
			throw new SnapshotError({ code: "privileges", message, retryable: false });
		};

		await assert.rejects(
			restoreSnapshot({ cwd: workC, chain: CHAIN, ...env.common }),
			(error) => error instanceof SnapshotError && error.code === "privileges" && error.message === message,
		);

		assert.ok(written !== undefined, "the new image was mounted");
		assert.deepEqual(readFileSync(imageC), written, "the image the mount wrote to is kept");
		assert.deepEqual(backupsBeside(imageC), []);
		assert.equal(env.mount.mounted.has(resolve(workC)), false);
	});

	test("finishing an interrupted restore, a file that appears where the previous image goes back is kept, and so is that image", async () => {
		const env = await behindHeadWorktree();
		// A restore crashed right after placing its replacement image, before mounting it.
		await env.mount.controller.unmount({ imagePath: env.imageB, mountPoint: env.workB, format: "xfs-raw" });
		const originalStamp = await readBackingFileStamp(env.imageB);
		const backup = join(dirname(env.imageB), `.atomic-restore-prev-1-${randomUUID()}${extname(env.imageB)}`);
		renameSync(env.imageB, backup);
		copyFileSync(backup, env.imageB);
		await writeRestoreMarker(env.stateDir, {
			version: 2,
			chain: CHAIN,
			snapshotId: "snap-crashed",
			generation: 2,
			targetImagePath: env.imageB,
			backupImagePath: backup,
			phase: "installed",
			originalStamp,
			originalClean: true,
			installedStamp: await markImageClean(env.imageB),
			installedDigest: sha256OfFile(env.imageB),
			startedAt: new Date().toISOString(),
		});
		const previous = readFileSync(backup);
		// Another program puts a file at the image path as soon as the retry removes its own replacement from there.
		race.afterUnlinkOf = { path: env.imageB, run: () => writeFileSync(env.imageB, "another program's file\n") };

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
			(error) =>
				error instanceof SnapshotError &&
				error.code === "chain-conflict" &&
				error.retryable === false &&
				error.message ===
					`A file appeared at "${env.imageB}" while putting back the image an interrupted restore had moved aside; ` +
						`both are kept. Your previous image is at "${backup}".`,
		);
		assert.equal(readFileSync(env.imageB, "utf8"), "another program's file\n");
		assert.ok(existsSync(backup));
		assert.deepEqual(readFileSync(backup), previous);
	});

	test("a retry stopped right after it moved its own replacement away from the image path keeps it for good", async () => {
		const env = await behindHeadWorktree();
		await interruptedRestore(env);
		const placed = readFileSync(env.imageB);
		const folder = dirname(env.imageB);
		const before = new Set(readdirSync(folder));
		// The retry stops right after the move, as if killed there.
		race.afterUnlinkOf = {
			path: env.imageB,
			run: () => {
				throw new Error("stopped right after the move");
			},
		};
		await assert.rejects(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
		// The one new name beside the image: the replacement, moved away to be deleted.
		const moved = readdirSync(folder).filter((name) => name.endsWith(extname(env.imageB)) && !before.has(name));
		assert.equal(moved.length, 1, moved.join(", "));
		// As a killed process leaves it: a process ID in its name is one that has exited.
		const exited = spawnSync(process.execPath, ["-e", "0"]).pid;
		const leftover = join(folder, moved[0]!.replace(/-\d+-([0-9a-f]+)-/u, `-${exited}-$1-`));
		renameSync(join(folder, moved[0]!), leftover);

		// The next restore sweeps what dead processes left, and puts the previous image back.
		await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }).catch(() => undefined);

		assert.ok(existsSync(leftover), "the image moved away before it was proven disposable is kept");
		assert.deepEqual(readFileSync(leftover), placed);
	});

	test("a forced retry whose moved-away replacement changed, while another file took the image path, stops and names both", async () => {
		const env = await behindHeadWorktree();
		const { backup } = await interruptedRestore(env);
		const previous = readFileSync(backup);
		let movedTo = "";
		race.afterUnlinkOf = {
			path: env.imageB,
			run: (to) => {
				movedTo = to ?? "";
				// Written to after the move, through a handle still open, and another program saves a file at the path.
				utimesSync(movedTo, new Date(), new Date(Date.now() + 60_000));
				writeFileSync(env.imageB, "another program's file\n");
			},
		};

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, force: true, ...env.common }),
			(error) =>
				error instanceof SnapshotError &&
				error.code === "chain-conflict" &&
				error.message.includes(`the image moved aside is at "${movedTo}"`),
		);
		assert.equal(readFileSync(env.imageB, "utf8"), "another program's file\n");
		assert.ok(existsSync(movedTo), "the image moved aside stays");
		assert.deepEqual(readFileSync(backup), previous, "and so does the previous image");
		assert.equal((await readRestoreMarker(env.stateDir))?.backupImagePath, backup);
	});

	test("a forced retry whose moved-away replacement changed and can't be moved back stops and says where it is kept", async () => {
		const env = await behindHeadWorktree();
		const { backup } = await interruptedRestore(env);
		let movedTo = "";
		race.afterUnlinkOf = {
			path: env.imageB,
			run: (to) => {
				movedTo = to ?? "";
				// Written to after the move, through a handle still open.
				utimesSync(movedTo, new Date(), new Date(Date.now() + 60_000));
			},
		};
		race.failMoveBackFrom = ".atomic-restore-hold-";

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, force: true, ...env.common }),
			(error) =>
				error instanceof SnapshotError &&
				error.code === "chain-conflict" &&
				error.message.includes("Atomic couldn't move it back safely (") &&
				error.message.includes(`It is kept at "${movedTo}"`) &&
				!error.message.includes("--force"),
		);
		assert.ok(existsSync(movedTo), "the image moved aside stays");
		assert.ok(existsSync(backup), "and so does the previous image");
		assert.equal((await readRestoreMarker(env.stateDir))?.backupImagePath, backup);
	});

	test("a file that took the moved-aside image's name is neither put in its place nor mounted", async () => {
		const env = await behindHeadWorktree();
		let backup = "";
		let otherBytes: Buffer = Buffer.alloc(0);
		race.beforeInstallLink = () => {
			backup = backupsBeside(env.imageB)[0]!;
			otherBytes = replaceWithOtherFile(backup, 0x5a);
			unsupportedLink();
		};

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
			(error) =>
				error instanceof SnapshotError && error.code === "chain-conflict" && error.message.includes(`"${backup}"`),
		);

		assert.equal(readdirSync(dirname(env.imageB)).includes(basename(env.imageB)), false);
		assert.deepEqual(readFileSync(backup), otherBytes);
		assert.equal(env.mount.mounted.has(resolve(env.workB)), false);
		assert.equal((await readRestoreMarker(env.stateDir))?.backupImagePath, backup);
	});

	test("a different file moved aside that can't go back, because yet another took its place, is kept and both are named", async () => {
		const env = await behindHeadWorktree();
		race.beforeMoveAside = (from) => {
			replaceWithOtherFile(from, 0x6b);
		};
		let aside = "";
		race.afterMoveAside = (from, to) => {
			aside = to;
			writeFileSync(from, "a third program's file");
		};

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
			(error) =>
				error instanceof SnapshotError &&
				error.code === "chain-conflict" &&
				error.message ===
					`A different file appeared at "${env.imageB}" while the restore moved it aside, and the image it moved aside ` +
						`to "${aside}" couldn't be put back safely: that name no longer holds the file the restore moved there, or a ` +
						`file took its place at "${env.imageB}". Nothing was mounted or deleted. Check the files at both names: keep ` +
						`the one that holds your work at "${env.imageB}", then retry.`,
		);
		assert.equal(readFileSync(env.imageB, "utf8"), "a third program's file");
		assert.ok(readFileSync(aside).equals(Buffer.alloc(IMAGE_BYTES, 0x6b)), "the file moved aside stays there");
	});

	test("a different file found at the image path as it is moved aside goes back, unmounted", async () => {
		const env = await behindHeadWorktree();
		let otherBytes: Buffer = Buffer.alloc(0);
		race.beforeMoveAside = (from) => {
			otherBytes = replaceWithOtherFile(from, 0x6b);
		};

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
			(error) =>
				error instanceof SnapshotError &&
				error.code === "chain-conflict" &&
				error.message.includes("A different file appeared") &&
				error.message.includes("isn't mounted"),
		);

		assert.deepEqual(readFileSync(env.imageB), otherBytes);
		assert.deepEqual(backupsBeside(env.imageB), []);
		assert.equal(env.mount.mounted.has(resolve(env.workB)), false);
		assert.notEqual(await readRestoreMarker(env.stateDir), undefined);
	});

	test("after a failed mount, a new image that can't be looked at keeps the previous image aside and its record, even once the path is free", async () => {
		let failing = false;
		let imageB = "";
		const env = await behindHeadWorktree({
			failMount: () => {
				if (!failing) return false;
				failing = false;
				// The look at the new image after the detach fails for a moment, and by the time the previous image
				// could go back, the new one is gone.
				race.failLstatOf = { path: imageB, code: "EACCES", run: () => rmSync(imageB) };
				return true;
			},
		});
		imageB = env.imageB;
		const original = readFileSync(env.imageB);
		failing = true;

		await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }).catch(() => undefined);

		const aside = backupsBeside(env.imageB);
		assert.equal(aside.length, 1, "the previous image stays aside");
		assert.ok(readFileSync(aside[0]!).equals(original), "the previous image is unchanged");
		assert.equal(existsSync(env.imageB), false, "nothing was moved into the path");
		assert.equal((await readRestoreMarker(env.stateDir))?.backupImagePath, aside[0]);
	});

	test("writes flushed as the worktree detaches keep it, and an image that then can't be looked at isn't mounted again", async () => {
		const env = await behindHeadWorktree();
		const unmount = env.mount.controller.unmount.bind(env.mount.controller);
		env.mount.controller.unmount = async (context) => {
			await unmount(context);
			// The detach flushes a write into the image; the restore then looks at the image's path to find it and to
			// check it, and the look that decides whether to mount it again fails.
			const flushed = readFileSync(env.imageB);
			flushed[BLOCK * 3] = (flushed[BLOCK * 3]! + 1) & 0xff;
			writeFileSync(env.imageB, flushed);
			race.failLstatOf = { path: env.imageB, code: "EACCES", run: () => {}, skip: 2 };
		};

		const error = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }).then(
			() => assert.fail("the restore went ahead"),
			(caught: unknown) => caught,
		);

		assert.ok(error instanceof SnapshotError && error.code === "chain-conflict", String(error));
		assert.ok(
			error.message.startsWith(
				`Local worktree image "${env.imageB}" had uncommitted writes flushed on unmount or changed during staging; keeping local files unchanged.`,
			),
			error.message,
		);
		assert.equal(env.mount.mounted.has(resolve(env.workB)), false);
		assert.notEqual(await readRestoreMarker(env.stateDir), undefined);
	});

	test("after a failed mount, the previous image goes back but a file that replaces it before the mount isn't mounted", async () => {
		let failing = false;
		let otherBytes: Buffer = Buffer.alloc(0);
		let imageB = "";
		const env = await behindHeadWorktree({
			failMount: () => {
				if (!failing) return false;
				failing = false;
				// Lands after the previous image is back at its path, while the restore records it as clean again.
				race.beforeChainMarkerWrite = () => {
					otherBytes = replaceWithOtherFile(imageB, 0x7c);
				};
				return true;
			},
		});
		imageB = env.imageB;
		failing = true;

		await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }).catch(() => undefined);

		assert.ok(otherBytes.length > 0, "the previous image was never put back");
		assert.deepEqual(readFileSync(env.imageB), otherBytes);
		assert.equal(env.mount.mounted.has(resolve(env.workB)), false);
		assert.notEqual(await readRestoreMarker(env.stateDir), undefined);
	});

	test("backup disposal journals holdBackupPath before rename, reports exact paths on unlink or put-back failure, and retries inspection-only", async () => {
		const setupFinishedWithLeftover = async () => {
			const env = await behindHeadWorktree();
			const done = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });
			assert.equal(done.status, "restored");
			const leftover = join(dirname(env.imageB), `.atomic-restore-prev-1-${randomUUID()}${extname(env.imageB)}`);
			copyFileSync(env.imageB, leftover);
			await writeRestoreMarker(env.stateDir, {
				version: 2,
				chain: CHAIN,
				snapshotId: "snap-finished",
				generation: 2,
				targetImagePath: env.imageB,
				backupImagePath: leftover,
				phase: "installed",
				forced: true,
				originalStamp: await readBackingFileStamp(leftover),
				originalClean: false,
				installedStamp: await readBackingFileStamp(env.imageB),
				startedAt: new Date().toISOString(),
			});
			return { env, leftover, record: join(env.stateDir, "restore.json") };
		};

		// Case 1: stopped right after rename(backup -> holdPath) -> holdBackupPath was ALREADY journaled before rename;
		// retry refuses inspection-only naming holdPath & live image (never clearing restore.json), and deleting holdPath settles it.
		{
			const { env, leftover, record } = await setupFinishedWithLeftover();
			let holdPath = "";
			race.afterUnlinkOf = {
				path: leftover,
				run: (to) => {
					holdPath = to ?? "";
					throw new Error("killed right after rename to holdPath");
				},
			};
			await assert.rejects(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
			assert.ok(basename(holdPath).startsWith(".atomic-restore-hold-"), holdPath);
			assert.equal(existsSync(holdPath), true);
			assert.equal((await readRestoreMarker(env.stateDir))?.holdBackupPath, holdPath);
			assert.equal((await readRestoreMarker(env.stateDir))?.backupImagePath, leftover);

			// Retry refuses inspection-only without moving or deleting anything (even with force: true).
			for (const force of [false, true]) {
				await assert.rejects(
					restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...(force ? { force: true } : {}), ...env.common }),
					(error) =>
						error instanceof SnapshotError &&
						error.code === "chain-conflict" &&
						error.message.includes(`"${holdPath}"`) &&
						error.message.includes(`"${env.imageB}"`) &&
						error.message.includes(`"${record}"`) &&
						error.message.includes("Nothing was moved, mounted, or deleted") &&
						!error.message.includes(`move it back to "${env.imageB}"`),
				);
				assert.equal(existsSync(holdPath), true);
				assert.equal((await readRestoreMarker(env.stateDir))?.holdBackupPath, holdPath);
			}

			// Once the user deletes holdPath and reruns, restore clears restore.json and returns current.
			rmSync(holdPath);
			const settled = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });
			assert.equal(settled.status, "current");
			assert.equal(await readRestoreMarker(env.stateDir), undefined);
		}

		// Case 2: unlink(holdPath) fails -> keeps holdPath & restore.json with clear next step naming both files.
		{
			const { env, leftover, record } = await setupFinishedWithLeftover();
			race.failUnlinkPrefix = ".atomic-restore-hold-";
			let holdPath = "";
			await assert.rejects(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }), (error) => {
				if (!(error instanceof SnapshotError) || error.code !== "chain-conflict") return false;
				const match = /to "([^"]+\.atomic-restore-hold-[^"]+)" to remove it, but could not delete/u.exec(
					error.message,
				);
				holdPath = match?.[1] ?? "";
				return (
					holdPath !== "" &&
					error.message.includes(`"${leftover}"`) &&
					error.message.includes(`"${record}"`) &&
					error.message.includes(`"${env.imageB}"`) &&
					error.message.includes(`delete "${holdPath}" and run the command again`)
				);
			});
			assert.equal(existsSync(holdPath), true);
			assert.equal((await readRestoreMarker(env.stateDir))?.holdBackupPath, holdPath);
		}

		// Case 3: put-back conflict after rename(backup -> holdPath) (moved backup changed + newcomer at backupPath) ->
		// names holdPath, backupPath, live image, and restore.json, and keeps both files for inspection on retry.
		{
			const { env, leftover, record } = await setupFinishedWithLeftover();
			let holdPath = "";
			race.afterUnlinkOf = {
				path: leftover,
				run: (to) => {
					holdPath = to ?? "";
					utimesSync(holdPath, new Date(), new Date(Date.now() + 60_000));
					writeFileSync(leftover, "newcomer at backup path\n");
				},
			};
			await assert.rejects(
				restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
				(error) =>
					error instanceof SnapshotError &&
					error.code === "chain-conflict" &&
					error.message.includes(`Both "${holdPath}" and "${leftover}" were kept`) &&
					error.message.includes(`"${env.imageB}"`) &&
					error.message.includes(`"${record}"`) &&
					error.message.includes(`Inspect "${holdPath}" and "${leftover}" against "${env.imageB}"`),
			);
			assert.equal(existsSync(holdPath), true);
			assert.equal(readFileSync(leftover, "utf8"), "newcomer at backup path\n");
			assert.equal((await readRestoreMarker(env.stateDir))?.holdBackupPath, holdPath);
			// Retry refuses inspection-only naming BOTH holdPath and leftover.
			await assert.rejects(
				restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
				(error) =>
					error instanceof SnapshotError &&
					error.code === "chain-conflict" &&
					error.message.includes(`"${holdPath}"`) &&
					error.message.includes(`"${leftover}"`) &&
					error.message.includes(`"${env.imageB}"`),
			);
		}
	});
});
