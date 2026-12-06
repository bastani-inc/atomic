import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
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
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import { markImageClean, readBackingFileStamp } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	initSnapshotWorktree,
	prepareSnapshotBase,
	restoreSnapshot,
	restoreSnapshotInternal,
	SnapshotError,
	type SnapshotMountController,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	readChainMarker,
	readRestoreMarker,
	resolveWorktreeStateDir,
	writeRestoreMarker,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { localImageUntouched } from "../../packages/coding-agent/src/core/snapshots/restore.js";
import {
	restoreSlotLockPath,
	restoreWorktreeLockPath,
} from "../../packages/coding-agent/src/core/snapshots/restore-slot.js";
import { mountFolderOlderThanRestore, recordFilesOf, sha256OfFile } from "../helpers/snapshot-image-fixtures.js";

const IMAGE_BYTES = 16 * 1024 * 1024;
const BLOCK = 4096;
const CHAIN = "interrupted";
const tempDirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
	for (const child of children.splice(0)) child.kill("SIGKILL");
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Gate {
	readonly reached: Promise<void>;
	open(): void;
}

function gate(): Gate & { arrive(): Promise<void> } {
	let arrived!: () => void;
	let release!: () => void;
	const reached = new Promise<void>((resolveReached) => {
		arrived = resolveReached;
	});
	const opened = new Promise<void>((resolveOpened) => {
		release = resolveOpened;
	});
	return {
		reached,
		open: () => release(),
		arrive: async () => {
			arrived();
			await opened;
		},
	};
}

interface MountHooks {
	unmountGate?: () => Promise<void>;
	failMount?: (imagePath: string) => boolean;
	failUnmount?: () => boolean;
	/** Runs as the mount returns, like a program that writes to the worktree as soon as it appears. */
	afterMount?: (imagePath: string, mountPoint: string) => void;
	/** A host that reports no content digest for its images. */
	withoutImageDigest?: boolean;
}

function mountController(hooks: MountHooks = {}) {
	const mounted = new Map<string, string>();
	const controller: SnapshotMountController = {
		async createImage({ imagePath, sizeBytes }) {
			writeFileSync(imagePath, Buffer.alloc(sizeBytes, 0));
		},
		async mount({ imagePath, mountPoint }) {
			if (hooks.failMount?.(imagePath)) throw new Error("mount failed");
			mkdirSync(mountPoint, { recursive: true });
			mounted.set(resolve(mountPoint), resolve(imagePath));
			hooks.afterMount?.(imagePath, mountPoint);
		},
		async unmount({ mountPoint }) {
			await hooks.unmountGate?.();
			if (hooks.failUnmount?.()) throw new Error("unmount failed");
			mounted.delete(resolve(mountPoint));
		},
		async isMounted(mountPoint) {
			return mounted.has(resolve(mountPoint));
		},
		async mountedImagePath(mountPoint) {
			return mounted.get(resolve(mountPoint));
		},
		// The digest of an image's bytes, while nothing has it mounted.
		...(hooks.withoutImageDigest
			? {}
			: {
					async imageDigest({ imagePath }: { readonly imagePath: string }) {
						return [...mounted.values()].includes(resolve(imagePath)) ? undefined : sha256OfFile(imagePath);
					},
				}),
	};
	return { controller, mounted };
}

function writeBlock(imagePath: string, offset: number, fill: number): void {
	const data = readFileSync(imagePath);
	data.fill(fill, offset, offset + BLOCK);
	writeFileSync(imagePath, data);
}

/** An edit made through a mounted worktree: the image's bytes change, and so does a file in the folder. */
function editWorktree(imagePath: string, mountPoint: string, offset: number, fill: number): void {
	writeBlock(imagePath, offset, fill);
	writeFileSync(join(mountPoint, "edited.txt"), `${offset}:${fill}\n`);
}

function blockOf(imagePath: string, offset: number): Buffer {
	return readFileSync(imagePath).subarray(offset, offset + BLOCK);
}

/** Chain at generation 2 saved from worktree A, with worktree B restored at generation 1 (behind head). */
async function behindHeadWorktree(hooks: MountHooks = {}) {
	const root = mkdtempSync(join(tmpdir(), "snap-interrupted-"));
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
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: IMAGE_BYTES,
		envHash: "sha256:interrupted",
		...common,
	});
	const workA = join(root, "work-a");
	const workB = join(root, "work-b");
	const init = await initSnapshotWorktree({ cwd: workA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	editWorktree(init.imagePath, workA, BLOCK, 0x10);
	assert.equal((await saveSnapshot({ cwd: workA, chain: CHAIN, ...common })).saved, true);
	await mountFolderOlderThanRestore(workB);
	const woke = await restoreSnapshot({ cwd: workB, chain: CHAIN, ...common });
	if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
	editWorktree(init.imagePath, workA, BLOCK, 0x20);
	assert.equal((await saveSnapshot({ cwd: workA, chain: CHAIN, ...common })).saved, true);
	const { stateDir } = await resolveWorktreeStateDir(snapshots.imageDir, workB);
	// The host's controller records no list of worktree B's files, and an explicit restore over a mounted worktree with
	// none refuses: B is given one, as a worktree on Atomic's own mount has.
	await recordFilesOf(stateDir, workB);
	return { root, mount, common, workB, imageB: woke.imagePath, stateDir };
}

function backupsBeside(imagePath: string): string[] {
	return readdirSync(dirname(imagePath)).filter((name) => name.startsWith(".atomic-restore-prev-"));
}

/** Leaves worktree B as a restore that crashed right after placing its replacement image, before mounting it. */
async function crashAfterInstall(env: Awaited<ReturnType<typeof behindHeadWorktree>>): Promise<string> {
	await env.mount.controller.unmount({ imagePath: env.imageB, mountPoint: env.workB, format: "xfs-raw" });
	const originalStamp = await readBackingFileStamp(env.imageB);
	const backup = join(dirname(env.imageB), `.atomic-restore-prev-1-${randomUUID()}${extname(env.imageB)}`);
	renameSync(env.imageB, backup);
	copyFileSync(backup, env.imageB);
	writeBlock(env.imageB, BLOCK, 0x20);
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
		// What the stand-in host's content digest said about the placed image before anything mounted it.
		installedDigest: sha256OfFile(env.imageB),
		startedAt: new Date().toISOString(),
	});
	return backup;
}

describe("a restore interrupted part way never overwrites what it didn't make", () => {
	test("a crash after the swap was announced but before anything moved keeps a later edit to the image", async () => {
		const env = await behindHeadWorktree();
		await writeRestoreMarker(env.stateDir, {
			version: 2,
			chain: CHAIN,
			snapshotId: "snap-crashed",
			generation: 2,
			targetImagePath: env.imageB,
			backupImagePath: join(dirname(env.imageB), `.atomic-restore-prev-1-never-made${extname(env.imageB)}`),
			phase: "swapping",
			startedAt: new Date().toISOString(),
		});
		editWorktree(env.imageB, env.workB, BLOCK * 3, 0x77);

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
			(error) => error instanceof SnapshotError && error.code === "chain-conflict",
		);
		assert.deepEqual(blockOf(env.imageB, BLOCK * 3), Buffer.alloc(BLOCK, 0x77));
	});

	test("a crash after the replacement was placed finishes on retry and puts nothing aside for good", async () => {
		const env = await behindHeadWorktree();
		const backup = await crashAfterInstall(env);

		const retried = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });

		assert.equal(retried.status, "restored");
		if (retried.status !== "restored") throw new Error("unreachable");
		assert.equal(retried.generation, 2);
		assert.deepEqual(blockOf(env.imageB, BLOCK), Buffer.alloc(BLOCK, 0x20));
		assert.equal(existsSync(backup), false);
		assert.deepEqual(backupsBeside(env.imageB), []);
		assert.equal(await readRestoreMarker(env.stateDir), undefined);
		assert.equal((await readChainMarker(env.stateDir))?.generation, 2);
	});

	test("a crash after the replacement was placed keeps both images when its host reports no content digest", async () => {
		const env = await behindHeadWorktree({ withoutImageDigest: true });
		const backup = await crashAfterInstall(env);
		const placed = readFileSync(env.imageB);
		const backupBytes = readFileSync(backup);

		// Its times are exactly as the restore recorded them, and still prove nothing.
		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
			(error) =>
				error instanceof SnapshotError &&
				error.code === "chain-conflict" &&
				error.message.includes(`your previous image is kept at "${backup}"`),
		);
		assert.deepEqual(readFileSync(env.imageB), placed);
		assert.deepEqual(readFileSync(backup), backupBytes);
		assert.equal((await readRestoreMarker(env.stateDir))?.backupImagePath, backup);
	});

	test("a crash after the replacement was placed, then a write to it, keeps both images and names both", async () => {
		const env = await behindHeadWorktree();
		const backup = await crashAfterInstall(env);
		writeBlock(env.imageB, BLOCK * 5, 0x55);
		const backupBytes = readFileSync(backup);

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
			(error) =>
				error instanceof SnapshotError &&
				error.code === "chain-conflict" &&
				error.message.includes(`The image at that path is the restored generation 2 of chain "${CHAIN}"`) &&
				error.message.includes(`your previous image is kept at "${backup}"`),
		);
		assert.deepEqual(blockOf(env.imageB, BLOCK * 5), Buffer.alloc(BLOCK, 0x55));
		assert.deepEqual(readFileSync(backup), backupBytes);
		assert.equal((await readRestoreMarker(env.stateDir))?.backupImagePath, backup);
	});

	test("a forced retry that fails to mount leaves no image aside that no marker names", async () => {
		let failMounts = false;
		const env = await behindHeadWorktree({ failMount: () => failMounts });
		const backup = await crashAfterInstall(env);
		writeBlock(env.imageB, BLOCK * 5, 0x55);
		const edited = readFileSync(env.imageB);
		failMounts = true;

		const outcome = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, force: true, ...env.common });
		assert.equal(outcome.status, "conversation-only");

		assert.equal(existsSync(backup), false);
		const named = (await readRestoreMarker(env.stateDir))?.backupImagePath;
		for (const name of backupsBeside(env.imageB)) {
			assert.equal(join(dirname(env.imageB), name), named, `${name} is aside but no marker names it`);
		}
		assert.deepEqual(readFileSync(env.imageB), edited);
	});

	test("a crash after the original was moved aside puts it back and still counts it as saved", async () => {
		const env = await behindHeadWorktree();
		await env.mount.controller.unmount({ imagePath: env.imageB, mountPoint: env.workB, format: "xfs-raw" });
		const originalStamp = await readBackingFileStamp(env.imageB);
		const backup = join(dirname(env.imageB), `.atomic-restore-prev-1-${randomUUID()}${extname(env.imageB)}`);
		renameSync(env.imageB, backup);
		await writeRestoreMarker(env.stateDir, {
			version: 2,
			chain: CHAIN,
			snapshotId: "snap-crashed",
			generation: 2,
			targetImagePath: env.imageB,
			backupImagePath: backup,
			phase: "swapping",
			originalStamp,
			originalClean: true,
			originalDigest: sha256OfFile(backup),
			startedAt: new Date().toISOString(),
		});

		const retried = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });

		assert.equal(retried.status, "restored");
		assert.deepEqual(blockOf(env.imageB, BLOCK), Buffer.alloc(BLOCK, 0x20));
		assert.deepEqual(backupsBeside(env.imageB), []);
		assert.equal(await readRestoreMarker(env.stateDir), undefined);
	});

	test("an image aside that changed since it was moved is neither moved nor deleted", async () => {
		const env = await behindHeadWorktree();
		await env.mount.controller.unmount({ imagePath: env.imageB, mountPoint: env.workB, format: "xfs-raw" });
		const originalStamp = await readBackingFileStamp(env.imageB);
		const backup = join(dirname(env.imageB), `.atomic-restore-prev-1-${randomUUID()}${extname(env.imageB)}`);
		renameSync(env.imageB, backup);
		writeBlock(backup, BLOCK * 6, 0x66);
		const backupBytes = readFileSync(backup);
		await writeRestoreMarker(env.stateDir, {
			version: 2,
			chain: CHAIN,
			snapshotId: "snap-crashed",
			generation: 2,
			targetImagePath: env.imageB,
			backupImagePath: backup,
			phase: "swapping",
			originalStamp,
			originalClean: true,
			startedAt: new Date().toISOString(),
		});

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, force: true, ...env.common }),
			(error) =>
				error instanceof SnapshotError &&
				error.code === "chain-conflict" &&
				error.message.includes(`"${backup}"`) &&
				error.message.includes("nothing was moved or deleted"),
		);
		assert.deepEqual(readFileSync(backup), backupBytes);
		assert.equal(existsSync(env.imageB), false);
		assert.equal((await readRestoreMarker(env.stateDir))?.backupImagePath, backup);
	});

	test("a failed mount that wrote to the restored image keeps it and the previous image, and names both", async () => {
		let failMounts = false;
		const env = await behindHeadWorktree({
			failMount: (imagePath) => {
				if (!failMounts) return false;
				writeBlock(imagePath, BLOCK * 7, 0x7e);
				return true;
			},
		});
		const original = readFileSync(env.imageB);
		failMounts = true;

		const outcome = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });

		assert.equal(outcome.status, "conversation-only");
		if (outcome.status !== "conversation-only") throw new Error("unreachable");
		const aside = backupsBeside(env.imageB).map((name) => join(dirname(env.imageB), name));
		assert.equal(aside.length, 1);
		assert.deepEqual(readFileSync(aside[0]!), original);
		assert.deepEqual(blockOf(env.imageB, BLOCK * 7), Buffer.alloc(BLOCK, 0x7e));
		assert.match(outcome.message, /your previous image is kept at/u);
		assert.equal((await readRestoreMarker(env.stateDir))?.backupImagePath, aside[0]);
	});

	test("a restore that can't detach the image after a failed mount removes nothing", async () => {
		let failing = false;
		let mountFailed = false;
		const env = await behindHeadWorktree({
			failMount: (imagePath) => {
				if (!failing) return false;
				writeBlock(imagePath, BLOCK * 7, 0x7e);
				mountFailed = true;
				return true;
			},
			failUnmount: () => mountFailed,
		});
		const original = readFileSync(env.imageB);
		await env.mount.controller.unmount({ imagePath: env.imageB, mountPoint: env.workB, format: "xfs-raw" });
		failing = true;

		await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }).catch(() => undefined);

		const aside = backupsBeside(env.imageB).map((name) => join(dirname(env.imageB), name));
		assert.deepEqual(blockOf(env.imageB, BLOCK * 7), Buffer.alloc(BLOCK, 0x7e));
		assert.equal(aside.length, 1);
		assert.deepEqual(readFileSync(aside[0]!), original);
	});

	test("a restore that recorded its image but crashed before cleaning up finishes the cleanup on the next open", async () => {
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
			originalStamp: await readBackingFileStamp(leftover),
			originalClean: false,
			installedStamp: await readBackingFileStamp(leftover),
			startedAt: new Date().toISOString(),
		});

		const reopened = await restoreSnapshotInternal({
			cwd: env.workB,
			chain: CHAIN,
			allowOverwrite: false,
			...env.common,
		});

		assert.equal(reopened.status, "current");
		assert.equal(existsSync(leftover), false);
		assert.equal(await readRestoreMarker(env.stateDir), undefined);
	});

	test("a marker that doesn't name this target never moves the backup it names", async () => {
		const env = await behindHeadWorktree();
		await env.mount.controller.unmount({ imagePath: env.imageB, mountPoint: env.workB, format: "xfs-raw" });
		const stray = join(dirname(env.imageB), `.atomic-restore-prev-1-unbound${extname(env.imageB)}`);
		renameSync(env.imageB, stray);
		const strayBytes = readFileSync(stray);
		await writeRestoreMarker(env.stateDir, {
			version: 2,
			chain: CHAIN,
			snapshotId: "snap-unbound",
			generation: 2,
			backupImagePath: stray,
			phase: "swapping",
			startedAt: new Date().toISOString(),
		});

		await restoreSnapshot({ cwd: env.workB, chain: CHAIN, force: true, ...env.common }).catch(() => undefined);

		assert.equal(existsSync(stray), true);
		assert.deepEqual(readFileSync(stray), strayBytes);
	});
});

describe("a restore records as saved only what the restored generation holds", () => {
	test("a write that lands as the restored worktree mounts keeps a later in-place rollback from replacing it", async () => {
		let writeOnMount = false;
		const env = await behindHeadWorktree({
			afterMount: (imagePath, mountPoint) => {
				if (writeOnMount) editWorktree(imagePath, mountPoint, BLOCK * 9, 0x99);
			},
		});
		const workC = join(env.root, "work-c");
		writeOnMount = true;
		const woke = await restoreSnapshot({ cwd: workC, chain: CHAIN, ...env.common });
		writeOnMount = false;
		assert.equal(woke.status, "restored");
		if (woke.status !== "restored") throw new Error("unreachable");

		await assert.rejects(
			restoreSnapshot({ cwd: workC, chain: CHAIN, generation: 1, ...env.common }),
			(error) => error instanceof SnapshotError && error.code === "chain-conflict",
		);
		assert.deepEqual(blockOf(woke.imagePath, BLOCK * 9), Buffer.alloc(BLOCK, 0x99), "the write is still there");
	});
	test("a write that lands as an already-current worktree is mounted again is never recorded as saved", async () => {
		let writeOnMount = false;
		const env = await behindHeadWorktree({
			afterMount: (imagePath, mountPoint) => {
				if (writeOnMount) editWorktree(imagePath, mountPoint, BLOCK * 10, 0xaa);
			},
		});
		const workC = join(env.root, "work-c");
		const woke = await restoreSnapshot({ cwd: workC, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		await env.mount.controller.unmount({ imagePath: woke.imagePath, mountPoint: workC, format: "xfs-raw" });

		writeOnMount = true;
		const current = await restoreSnapshot({ cwd: workC, chain: CHAIN, ...env.common });
		writeOnMount = false;
		assert.equal(current.status, "current");

		await assert.rejects(
			restoreSnapshot({ cwd: workC, chain: CHAIN, generation: 1, ...env.common }),
			(error) => error instanceof SnapshotError && error.code === "chain-conflict",
		);
		assert.deepEqual(blockOf(woke.imagePath, BLOCK * 10), Buffer.alloc(BLOCK, 0xaa), "the write is still there");
	});
});

describe("a released worktree's image never hides files written into its folder", () => {
	test("a restore of the current head refuses to mount over them, and mounts over them only when forced", async () => {
		const env = await behindHeadWorktree();
		const workC = join(env.root, "work-c");
		const woke = await restoreSnapshot({ cwd: workC, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		const released = await saveSnapshot({ cwd: workC, chain: CHAIN, reason: "release", ...env.common });
		assert.equal(released.saved, true, released.saved ? "" : released.error.message);
		assert.equal(env.mount.mounted.has(resolve(workC)), false, "the release detached the worktree");
		writeFileSync(join(workC, "notes.txt"), "written after the release\n");

		await assert.rejects(
			restoreSnapshot({ cwd: workC, chain: CHAIN, ...env.common }),
			(error) =>
				error instanceof SnapshotError &&
				error.code === "target-not-empty" &&
				error.message.includes("notes.txt") &&
				error.message.includes("written after the worktree was released"),
		);
		assert.equal(env.mount.mounted.has(resolve(workC)), false, "nothing was mounted over the file");
		assert.equal(readFileSync(join(workC, "notes.txt"), "utf8"), "written after the release\n");

		// The stand-in mount leaves the folder's own files in view, so the forced restore sees notes.txt as an unsaved
		// edit and restores the head over it; a real mount hides the file and answers current.
		const forced = await restoreSnapshot({ cwd: workC, chain: CHAIN, force: true, ...env.common });
		assert.equal(forced.status, "restored");
		assert.equal(env.mount.mounted.has(resolve(workC)), true);
	});
});

describe("one restore into an image at a time", () => {
	test("a second restore into the same image while one runs is refused as busy and changes nothing", async () => {
		const held = gate();
		let armed = false;
		const env = await behindHeadWorktree({
			unmountGate: async () => {
				if (!armed) return;
				armed = false;
				await held.arrive();
			},
		});
		armed = true;
		const running = restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });
		await held.reached;

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
			(error) => error instanceof SnapshotError && error.code === "busy" && error.retryable === true,
		);
		held.open();
		assert.equal((await running).status, "restored");
	});

	test("the lock dies with its holder: a restore proceeds once the holding process is killed", async () => {
		const env = await behindHeadWorktree();
		const nativeIndex = fileURLToPath(new URL("../../packages/natives/native/index.js", import.meta.url));
		const holder = spawn(
			process.execPath,
			[
				"-e",
				`const lock = require(${JSON.stringify(nativeIndex)}).tryAdvisoryLock(${JSON.stringify(restoreSlotLockPath(env.imageB))}, 0);` +
					`if (!lock) process.exit(3); process.stdout.write("locked\\n"); setInterval(() => {}, 1000);`,
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		children.push(holder);
		await new Promise<void>((resolveLocked, rejectLocked) => {
			holder.stdout!.on("data", (chunk: Buffer) => {
				if (chunk.toString().includes("locked")) resolveLocked();
			});
			holder.on("exit", (code) => rejectLocked(new Error(`lock holder exited with ${code}`)));
		});

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
			(error) => error instanceof SnapshotError && error.code === "busy",
		);

		const exited = new Promise((resolveExit) => holder.once("exit", resolveExit));
		holder.kill("SIGKILL");
		await exited;
		assert.equal((await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common })).status, "restored");
	});

	test("a restore into a worktree folder another restore holds is refused as busy, even into another image", async () => {
		const env = await behindHeadWorktree();
		const nativeIndex = fileURLToPath(new URL("../../packages/natives/native/index.js", import.meta.url));
		const holder = spawn(
			process.execPath,
			[
				"-e",
				`const lock = require(${JSON.stringify(nativeIndex)}).tryAdvisoryLock(${JSON.stringify(restoreWorktreeLockPath(env.stateDir))}, 0);` +
					`if (!lock) process.exit(3); process.stdout.write("locked\\n"); setInterval(() => {}, 1000);`,
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		children.push(holder);
		await new Promise<void>((resolveLocked, rejectLocked) => {
			holder.stdout!.on("data", (chunk: Buffer) => {
				if (chunk.toString().includes("locked")) resolveLocked();
			});
			holder.on("exit", (code) => rejectLocked(new Error(`lock holder exited with ${code}`)));
		});
		const otherImage = join(env.root, "images", "other", "worktree.img");

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, imagePath: otherImage, ...env.common }),
			(error) =>
				error instanceof SnapshotError &&
				error.code === "busy" &&
				error.retryable === true &&
				error.message ===
					`Another save or restore of the worktree at ${env.workB} is running. Wait for it to finish, then run the command again.`,
		);
		assert.equal(existsSync(otherImage), false);
	});

	test("lock files a killed restore left behind, empty or naming any process, never block the next restore", async () => {
		const env = await behindHeadWorktree();
		for (const leftover of ["", `${process.pid}:old`, "1:old", "999999999:old"]) {
			writeFileSync(restoreWorktreeLockPath(env.stateDir), leftover);
			writeFileSync(restoreSlotLockPath(env.imageB), leftover);
			const restored = await restoreSnapshotInternal({
				cwd: env.workB,
				chain: CHAIN,
				allowOverwrite: false,
				...env.common,
			});
			assert.notEqual(restored.status, "conversation-only", JSON.stringify({ leftover, restored }));
		}
	});
});

describe("a save never names a base its storage can't rebuild", () => {
	async function splitBaseWorktree(extra: Record<string, unknown> = {}) {
		const root = mkdtempSync(join(tmpdir(), "snap-ext-base-"));
		tempDirs.push(root);
		const baseStoreDir = join(root, "base-store");
		const docStoreDir = join(root, "doc-store");
		mkdirSync(baseStoreDir, { recursive: true });
		mkdirSync(docStoreDir, { recursive: true });
		const mount = mountController();
		const shared = {
			imageSizeBytes: IMAGE_BYTES,
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			mountController: mount.controller,
			...extra,
		};
		const agentDir = join(root, "agent");
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			envHash: "sha256:ext-base",
			agentDir,
			env: {},
			snapshots: { on: true, storage: pathToFileURL(baseStoreDir).toString(), ...shared },
		});
		const snapshots = {
			on: true,
			storage: pathToFileURL(docStoreDir).toString(),
			baseStorage: pathToFileURL(baseStoreDir).toString(),
			...shared,
		};
		const work = join(root, "work-a");
		const init = await initSnapshotWorktree({
			cwd: work,
			baseId: prepared.base.baseId,
			chain: "split",
			agentDir,
			env: {},
			snapshots,
		});
		const save = () => saveSnapshot({ cwd: work, chain: "split", agentDir, env: {}, snapshots });
		return { compactPath: join(baseStoreDir, prepared.base.compactKey), image: init.imagePath, work, save };
	}

	function replaceSameSize(path: string): void {
		const replaced = readFileSync(path);
		replaced[Math.floor(replaced.length / 2)] ^= 0xff;
		writeFileSync(path, replaced);
	}

	test("a compact base replaced in base storage by other bytes of the same size refuses the save", async () => {
		const env = await splitBaseWorktree();
		editWorktree(env.image, env.work, BLOCK, 0x31);
		assert.equal((await env.save()).saved, true);
		replaceSameSize(env.compactPath);
		editWorktree(env.image, env.work, BLOCK * 2, 0x32);

		const saved = await env.save();

		assert.equal(saved.saved, false);
		if (saved.saved) throw new Error("unreachable");
		assert.equal(saved.error.code, "corrupt");
		assert.match(saved.error.message, /doesn't match its recorded SHA-256/u);
	});

	test("a warm read-through cache never vouches for base bytes that changed in base storage", async () => {
		const cacheDir = mkdtempSync(join(tmpdir(), "snap-read-cache-"));
		tempDirs.push(cacheDir);
		const env = await splitBaseWorktree({ cacheDir });
		editWorktree(env.image, env.work, BLOCK, 0x41);
		assert.equal((await env.save()).saved, true);
		replaceSameSize(env.compactPath);
		editWorktree(env.image, env.work, BLOCK * 2, 0x42);

		const saved = await env.save();

		assert.equal(saved.saved, false);
		if (saved.saved) throw new Error("unreachable");
		assert.equal(saved.error.code, "corrupt");
	});
});

describe("a matching file listing never vouches for another file at the image's path", () => {
	const recorded = { dev: "64", ino: "1001", size: "16777216", mtimeNs: "100", ctimeNs: "200", mode: 0o100600 };

	test("with the files unchanged, mount bookkeeping that moved the times still counts as untouched", () => {
		for (const hostDigestUnchanged of [true, false]) {
			assert.equal(
				localImageUntouched(recorded, { ...recorded, mtimeNs: "900", ctimeNs: "950" }, true, hostDigestUnchanged),
				true,
			);
		}
	});

	test("with the files unchanged, a different file now at the path is not the image that was checked", () => {
		assert.equal(localImageUntouched(recorded, { ...recorded, ino: "2002" }, true, true), false);
		assert.equal(localImageUntouched(recorded, { ...recorded, dev: "65" }, true, true), false);
		assert.equal(localImageUntouched(recorded, { ...recorded, size: "4096" }, true, true), false);
	});

	test("without a file listing, an image a host owns counts as untouched only when its host's digest says so", () => {
		assert.equal(localImageUntouched(recorded, { ...recorded, mtimeNs: "900", ctimeNs: "950" }, false, true), true);
		// Times exactly as recorded prove nothing: a write made while the clock was set back can leave them so.
		assert.equal(localImageUntouched(recorded, { ...recorded }, false, false), false);
		assert.equal(localImageUntouched(recorded, undefined, false, true), false);
	});

	test("without a file listing, Atomic's own image never counts as untouched, whatever its times say", () => {
		// The times a write made while the clock was set back can leave exactly as they were.
		assert.equal(localImageUntouched(recorded, { ...recorded }, false, false), false);
	});

	test("an image it can't stat, or one with no recorded stamp, is never untouched", () => {
		assert.equal(localImageUntouched(undefined, recorded, true, true), false);
		assert.equal(localImageUntouched(recorded, undefined, true, true), false);
	});
});
