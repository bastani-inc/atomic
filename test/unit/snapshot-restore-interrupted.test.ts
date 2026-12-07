import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import { markImageClean, readBackingFileStamp } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	initSnapshotWorktree,
	prepareSnapshotBaseInternal as prepareSnapshotBase,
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
	tempOwnerName,
	writeRestoreMarker,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { localImageUntouched } from "../../packages/coding-agent/src/core/snapshots/restore.js";
import {
	restoreSlotLockPath,
	restoreWorktreeLockPath,
} from "../../packages/coding-agent/src/core/snapshots/restore-slot.js";
import { mountFolderOlderThanRestore, sha256OfFile } from "../helpers/snapshot-image-fixtures.js";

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
	/** Runs as the unmount returns, like a file system that flushes cached writes into the image. */
	onUnmount?: (imagePath: string) => void;
	/** Runs as the mount returns, like a program that writes to the worktree as soon as it appears. */
	afterMount?: (imagePath: string, mountPoint: string) => void;
	/** A host that reports no content digest for its images. */
	withoutImageDigest?: boolean;
	/** A host that also returns its digest before unmount, to test that recovery re-checks after unmount. */
	digestWhileMounted?: boolean;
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
		async unmount({ imagePath, mountPoint }) {
			await hooks.unmountGate?.();
			if (hooks.failUnmount?.()) throw new Error("unmount failed");
			mounted.delete(resolve(mountPoint));
			hooks.onUnmount?.(imagePath);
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
						return !hooks.digestWhileMounted && [...mounted.values()].includes(resolve(imagePath))
							? undefined
							: sha256OfFile(imagePath);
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
			(error) => error instanceof SnapshotError && error.code === "chain-conflict" && error.retryable === false,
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

	test("a crash after the replacement was placed keeps both images when another file with the same bytes replaced the path or installedStamp is missing", async () => {
		// Case 1: different inode at targetImagePath with identical bytes (same host imageDigest!).
		{
			const env = await behindHeadWorktree();
			const backup = await crashAfterInstall(env);
			const placed = readFileSync(env.imageB);
			const backupBytes = readFileSync(backup);
			const replacement = join(dirname(env.imageB), `same-bytes-${randomUUID()}.img`);
			writeFileSync(replacement, placed);
			renameSync(replacement, env.imageB);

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
		}
		// Case 2: installedDigest matches, but installedStamp is missing from restore.json.
		{
			const env = await behindHeadWorktree();
			const backup = await crashAfterInstall(env);
			const placed = readFileSync(env.imageB);
			const backupBytes = readFileSync(backup);
			const existing = (await readRestoreMarker(env.stateDir))!;
			const { installedStamp: _omit, ...withoutStamp } = existing;
			await writeRestoreMarker(env.stateDir, withoutStamp);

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
		}
	});

	test("a placed replacement that is mounted and changed is kept mounted, with both images named", async () => {
		const env = await behindHeadWorktree();
		const backup = await crashAfterInstall(env);
		await env.mount.controller.mount({ imagePath: env.imageB, mountPoint: env.workB, format: "xfs-raw" });
		writeBlock(env.imageB, BLOCK * 5, 0x55);

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
			(error) =>
				error instanceof SnapshotError && error.message.includes(`your previous image is kept at "${backup}"`),
		);
		assert.equal(env.mount.mounted.get(resolve(env.workB)), resolve(env.imageB));
		assert.deepEqual(blockOf(env.imageB, BLOCK * 5), Buffer.alloc(BLOCK, 0x55));
	});

	test("a placed replacement that a write flushed as it was detached is kept, with both images named", async () => {
		let flushes = false;
		const env = await behindHeadWorktree({
			digestWhileMounted: true,
			onUnmount: (imagePath) => {
				if (flushes) writeBlock(imagePath, BLOCK * 6, 0x66);
			},
		});
		const backup = await crashAfterInstall(env);
		await env.mount.controller.mount({ imagePath: env.imageB, mountPoint: env.workB, format: "xfs-raw" });
		flushes = true;

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
			(error) =>
				error instanceof SnapshotError && error.message.includes(`your previous image is kept at "${backup}"`),
		);
		assert.deepEqual(blockOf(env.imageB, BLOCK * 6), Buffer.alloc(BLOCK, 0x66));
		assert.equal(existsSync(backup), true);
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
				error.retryable === false &&
				error.message ===
					`An earlier restore into "${env.imageB}" was interrupted. The image at that path is the restored generation 2 ` +
						`of chain "${CHAIN}", changed since that restore placed it; your previous image is kept at "${backup}". Keep ` +
						`the one you want at "${env.imageB}", delete the other, then retry, or pass \`force: true\` to restore ` +
						`over "${env.imageB}" and delete "${backup}".`,
		);
		assert.deepEqual(blockOf(env.imageB, BLOCK * 5), Buffer.alloc(BLOCK, 0x55));
		assert.deepEqual(readFileSync(backup), backupBytes);
		assert.equal((await readRestoreMarker(env.stateDir))?.backupImagePath, backup);

		// Opening a session keeps both and says so, without refusing.
		const kept = await restoreSnapshotInternal({
			cwd: env.workB,
			chain: CHAIN,
			allowOverwrite: false,
			...env.common,
		});
		assert.equal(kept.status, "conversation-only");
		if (kept.status !== "conversation-only") return;
		assert.equal(kept.why, "kept");
		assert.ok(kept.message.startsWith(`An earlier restore into "${env.imageB}" was interrupted.`), kept.message);
		assert.deepEqual(readFileSync(backup), backupBytes);
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"an image an earlier restore names aside that can't be looked at is neither moved nor deleted, and the refusal says why",
		async () => {
			const env = await behindHeadWorktree();
			const locked = join(env.root, "locked");
			mkdirSync(locked);
			const backup = join(locked, `.atomic-restore-prev-1-${randomUUID()}${extname(env.imageB)}`);
			writeFileSync(backup, "an image");
			await writeRestoreMarker(env.stateDir, {
				version: 2,
				chain: CHAIN,
				snapshotId: "snap-locked",
				generation: 2,
				targetImagePath: env.imageB,
				backupImagePath: backup,
				phase: "swapping",
				startedAt: new Date().toISOString(),
			});
			chmodSync(locked, 0o000);
			try {
				await assert.rejects(
					restoreSnapshot({ cwd: env.workB, chain: CHAIN, force: true, ...env.common }),
					(error) =>
						error instanceof SnapshotError &&
						error.code === "chain-conflict" &&
						error.message.startsWith(
							`An earlier restore into "${env.imageB}" names "${backup}" as the image it moved aside, but it can't be inspected (EACCES`,
						),
				);
			} finally {
				chmodSync(locked, 0o700);
			}
			assert.equal(readFileSync(backup, "utf8"), "an image");
		},
	);

	test("a forced retry that fails before it swaps keeps the image aside named by the earlier restore's record", async () => {
		const env = await behindHeadWorktree();
		const backup = await crashAfterInstall(env);
		writeBlock(env.imageB, BLOCK * 5, 0x55);
		// The data of the head the retry restores is gone, so it fails while downloading.
		const store = join(env.root, "store");
		const head = JSON.parse(readFileSync(join(store, "heads", `${CHAIN}.json`), "utf8")) as { manifestKey: string };
		const manifest = JSON.parse(readFileSync(join(store, head.manifestKey), "utf8")) as {
			diff: { chunks: { dataKey: string }[] };
		};
		for (const chunk of manifest.diff.chunks) rmSync(join(store, chunk.dataKey), { force: true });

		await assert.rejects(restoreSnapshot({ cwd: env.workB, chain: CHAIN, force: true, ...env.common }));

		assert.equal(existsSync(backup), true);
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

	/** Leaves worktree B as a restore that crashed right after moving its image aside, the marker given `fields`. */
	async function crashAfterMoveAside(
		env: Awaited<ReturnType<typeof behindHeadWorktree>>,
		fields: { readonly originalClean?: boolean } = {},
	): Promise<Buffer> {
		await env.mount.controller.unmount({ imagePath: env.imageB, mountPoint: env.workB, format: "xfs-raw" });
		const original = readFileSync(env.imageB);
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
			originalClean: fields.originalClean ?? true,
			startedAt: new Date().toISOString(),
		});
		// The worktree's record keeps no listing or digest of its image, so only its record of the image can count it as saved.
		const marker = JSON.parse(readFileSync(join(env.stateDir, "chain.json"), "utf8")) as Record<string, unknown>;
		delete marker.worktreeListingDigest;
		delete marker.imageDigest;
		writeFileSync(join(env.stateDir, "chain.json"), JSON.stringify(marker));
		return original;
	}

	test("a file that appeared where an image was moved aside is kept with that image, and both are named", async () => {
		const env = await behindHeadWorktree();
		const original = await crashAfterMoveAside(env);
		writeFileSync(env.imageB, "another program's file\n");
		const backup = join(dirname(env.imageB), backupsBeside(env.imageB)[0]!);

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
			(error) =>
				error instanceof SnapshotError &&
				error.code === "chain-conflict" &&
				error.message ===
					`An earlier restore into "${env.imageB}" was interrupted. The image at that path is the restored generation 2 ` +
						`of chain "${CHAIN}", or a file that appeared there; your previous image is kept at "${backup}". Keep ` +
						`the one you want at "${env.imageB}", delete the other, then retry, or pass \`force: true\` to restore ` +
						`over "${env.imageB}" and delete "${backup}".`,
		);
		assert.equal(readFileSync(env.imageB, "utf8"), "another program's file\n");
		assert.deepEqual(readFileSync(backup), original);
	});

	test("an original that wasn't saved clean is put back, and the retry refuses to replace it", async () => {
		const env = await behindHeadWorktree();
		const original = await crashAfterMoveAside(env, { originalClean: false });
		const recorded = readFileSync(join(env.stateDir, "chain.json"));

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
			(error) => error instanceof SnapshotError && error.code === "chain-conflict" && error.retryable === false,
		);
		assert.deepEqual(readFileSync(env.imageB), original);
		assert.deepEqual(backupsBeside(env.imageB), []);
		assert.deepEqual(readFileSync(join(env.stateDir, "chain.json")), recorded);
	});

	test("an original put back into an image the worktree's record doesn't name leaves that record as it is", async () => {
		const env = await behindHeadWorktree();
		await crashAfterMoveAside(env);
		const marker = JSON.parse(readFileSync(join(env.stateDir, "chain.json"), "utf8")) as { imagePath: string };
		writeFileSync(
			join(env.stateDir, "chain.json"),
			JSON.stringify({ ...marker, imagePath: join(env.root, "another.img") }),
		);
		const recorded = readFileSync(join(env.stateDir, "chain.json"));

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, imagePath: env.imageB, ...env.common }),
			(error) => error instanceof SnapshotError && error.code === "chain-conflict" && error.retryable === false,
		);
		assert.deepEqual(readFileSync(join(env.stateDir, "chain.json")), recorded);
	});

	test("an original put back for a worktree with no record of its own is kept, and the retry refuses to replace it", async () => {
		const env = await behindHeadWorktree();
		const original = await crashAfterMoveAside(env);
		rmSync(join(env.stateDir, "chain.json"));

		await assert.rejects(
			restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
			(error) => error instanceof SnapshotError && error.code === "chain-conflict" && error.retryable === false,
		);
		assert.deepEqual(readFileSync(env.imageB), original);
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
				error.retryable === false &&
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
		assert.equal(outcome.error?.retryable, false);
		assert.ok(
			outcome.message.endsWith(
				` The restored image stays at "${env.imageB}" because it may have been written to while mounted; your ` +
					`previous image is kept at "${aside[0]}". Keep the one you want at "${env.imageB}", delete the other, then retry.`,
			),
			outcome.message,
		);
		assert.equal((await readRestoreMarker(env.stateDir))?.backupImagePath, aside[0]);
	});

	test("a previous image put back that can't be mounted again keeps the record of the restore", async () => {
		let failMounts = false;
		const env = await behindHeadWorktree({ failMount: () => failMounts });
		const original = readFileSync(env.imageB);
		failMounts = true;

		const outcome = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });

		assert.equal(outcome.status, "conversation-only");
		assert.deepEqual(readFileSync(env.imageB), original);
		assert.deepEqual(backupsBeside(env.imageB), []);
		assert.equal(env.mount.mounted.has(resolve(env.workB)), false);
		assert.equal((await readRestoreMarker(env.stateDir))?.targetImagePath, env.imageB);
	});

	test("a restore that can't detach the image after a mount that failed without writing keeps both images and names both", async () => {
		let failing = false;
		let mountFailed = false;
		const env = await behindHeadWorktree({
			failMount: () => {
				if (!failing) return false;
				mountFailed = true;
				return true;
			},
			failUnmount: () => mountFailed,
		});
		const original = readFileSync(env.imageB);
		await env.mount.controller.unmount({ imagePath: env.imageB, mountPoint: env.workB, format: "xfs-raw" });
		failing = true;

		const outcome = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });

		assert.equal(outcome.status, "conversation-only");
		if (outcome.status !== "conversation-only") throw new Error("unreachable");
		const aside = backupsBeside(env.imageB).map((name) => join(dirname(env.imageB), name));
		assert.equal(aside.length, 1);
		assert.deepEqual(readFileSync(aside[0]!), original);
		assert.notDeepEqual(readFileSync(env.imageB), original);
		assert.ok(
			outcome.message.endsWith(
				` The restored image stays at "${env.imageB}" because it may have been written to while mounted; your ` +
					`previous image is kept at "${aside[0]}". Keep the one you want at "${env.imageB}", delete the other, then retry.`,
			),
			outcome.message,
		);
		// The restore's record stays, naming the replacement it installed, for the next run to settle.
		const record = await readRestoreMarker(env.stateDir);
		assert.equal(record?.phase, "installed");
		assert.equal(record?.backupImagePath, aside[0]);
	});

	/** Worktree B, mounted, with a restore of the head into it whose mount fails, and `afterDetach` run as that restore detaches the new image. */
	async function failedMountThen(afterDetach: (imagePath: string) => void) {
		let failing = false;
		let failed = false;
		const env = await behindHeadWorktree({
			failMount: () => {
				if (!failing || failed) return false;
				failed = true;
				return true;
			},
			onUnmount: (imagePath) => {
				if (failed) afterDetach(imagePath);
			},
		});
		const original = readFileSync(env.imageB);
		failing = true;
		const outcome = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });
		return { env, original, outcome };
	}

	test("a failed mount whose new image is gone once detached puts the previous image back and mounts it", async () => {
		const { env, original, outcome } = await failedMountThen((imagePath) => rmSync(imagePath));
		assert.equal(outcome.status, "conversation-only");
		if (outcome.status !== "conversation-only") throw new Error("unreachable");
		assert.equal(outcome.message, "mount failed");
		assert.ok(readFileSync(env.imageB).equals(original), "the previous image is back at its path");
		assert.deepEqual(backupsBeside(env.imageB), []);
		assert.equal(env.mount.mounted.get(resolve(env.workB)), resolve(env.imageB));
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"a failed mount whose new image can't be looked at once detached keeps both images and names both",
		async () => {
			let locked = "";
			const { env, original, outcome } = await failedMountThen((imagePath) => {
				locked = dirname(imagePath);
				chmodSync(locked, 0o000);
			});
			chmodSync(locked, 0o700);
			assert.equal(outcome.status, "conversation-only");
			if (outcome.status !== "conversation-only") throw new Error("unreachable");
			const aside = backupsBeside(env.imageB).map((name) => join(dirname(env.imageB), name));
			assert.equal(aside.length, 1);
			assert.ok(readFileSync(aside[0]!).equals(original), "the previous image stays aside");
			assert.ok(
				outcome.message.endsWith(
					` The restored image stays at "${env.imageB}" because it may have been written to while mounted; your ` +
						`previous image is kept at "${aside[0]}". Keep the one you want at "${env.imageB}", delete the other, then retry.`,
				),
				outcome.message,
			);
		},
	);

	test("a restore whose previous image aside was replaced before it finished keeps that file and its record", async () => {
		let armed = false;
		let replacedAside = "";
		const env = await behindHeadWorktree({
			afterMount: (imagePath) => {
				if (!armed) return;
				armed = false;
				const [name] = backupsBeside(imagePath);
				replacedAside = join(dirname(imagePath), name!);
				const bytes = readFileSync(replacedAside);
				rmSync(replacedAside);
				writeFileSync(replacedAside, bytes);
			},
		});
		const original = readFileSync(env.imageB);
		armed = true;

		const outcome = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });

		assert.equal(outcome.status, "restored", JSON.stringify(outcome));
		assert.ok(readFileSync(replacedAside).equals(original), "the file that took the previous image's place stays");
		assert.equal((await readRestoreMarker(env.stateDir))?.backupImagePath, replacedAside);
	});

	test("a previous image written to while it was aside goes back after a failed mount, but isn't recorded as saved", async () => {
		let failing = false;
		let imageB = "";
		const env = await behindHeadWorktree({
			failMount: () => {
				if (!failing) return false;
				failing = false;
				// A write to the previous image while it is aside: same size, same file, other bytes.
				const [aside] = backupsBeside(imageB);
				writeBlock(join(dirname(imageB), aside!), BLOCK * 3, 0x33);
				return true;
			},
		});
		imageB = env.imageB;
		const recordedBefore = (await readChainMarker(env.stateDir))?.imageStamp;
		failing = true;

		const outcome = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });

		assert.equal(outcome.status, "conversation-only");
		assert.deepEqual(blockOf(env.imageB, BLOCK * 3), Buffer.alloc(BLOCK, 0x33));
		assert.deepEqual(backupsBeside(env.imageB), []);
		// The record still names the image as it was saved, not the image with the write.
		assert.deepEqual((await readChainMarker(env.stateDir))?.imageStamp, recordedBefore);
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

	test("a restore that recorded its image with nothing aside finishes on the next open", async () => {
		const env = await behindHeadWorktree();
		const done = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });
		assert.equal(done.status, "restored");
		await writeRestoreMarker(env.stateDir, {
			version: 2,
			chain: CHAIN,
			snapshotId: "snap-finished",
			generation: 2,
			targetImagePath: env.imageB,
			phase: "installed",
			installedStamp: await readBackingFileStamp(env.imageB),
			startedAt: new Date().toISOString(),
		});

		const reopened = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });

		assert.equal(reopened.status, "current");
		assert.equal(await readRestoreMarker(env.stateDir), undefined);
	});

	test("an image an earlier restore left aside is kept unless that restore finished with this worktree's record of the image", async () => {
		const variants: [string, (marker: Record<string, unknown>) => Record<string, unknown> | undefined, string?][] = [
			["the restore had not placed its image", (marker) => marker, "swapping"],
			["the record is of another chain", (marker) => ({ ...marker, chain: "another-chain" })],
			["the record is of another generation", (marker) => ({ ...marker, generation: 1 })],
			[
				"the record names another image",
				(marker) => ({ ...marker, imagePath: `${String(marker.imagePath)}.other` }),
			],
			["the record keeps no stamp of the image", ({ imageStamp: _stamp, ...marker }) => marker],
			["there is no record", () => undefined],
		];
		for (const [what, recordOf, phase] of variants) {
			const env = await behindHeadWorktree();
			const done = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });
			assert.equal(done.status, "restored", what);
			const leftover = join(dirname(env.imageB), `.atomic-restore-prev-1-${randomUUID()}${extname(env.imageB)}`);
			copyFileSync(env.imageB, leftover);
			await writeRestoreMarker(env.stateDir, {
				version: 2,
				chain: CHAIN,
				snapshotId: "snap-finished",
				generation: 2,
				targetImagePath: env.imageB,
				backupImagePath: leftover,
				phase: phase === "swapping" ? "swapping" : "installed",
				originalStamp: await readBackingFileStamp(leftover),
				originalClean: false,
				installedStamp: await readBackingFileStamp(leftover),
				startedAt: new Date().toISOString(),
			});
			const chainMarker = join(env.stateDir, "chain.json");
			const record = recordOf(JSON.parse(readFileSync(chainMarker, "utf8")) as Record<string, unknown>);
			if (record === undefined) rmSync(chainMarker);
			else writeFileSync(chainMarker, JSON.stringify(record));

			await assert.rejects(
				restoreSnapshot({ cwd: env.workB, chain: CHAIN, imagePath: env.imageB, ...env.common }),
				(error) => error instanceof SnapshotError && error.code === "chain-conflict",
				what,
			);
			assert.equal(existsSync(leftover), true, what);
		}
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
			forced: true,
			originalStamp: await readBackingFileStamp(leftover),
			originalClean: false,
			installedStamp: await readBackingFileStamp(leftover),
			startedAt: new Date().toISOString(),
		});

		const reopened = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });

		assert.equal(reopened.status, "current");
		assert.equal(existsSync(leftover), false);
		assert.equal(await readRestoreMarker(env.stateDir), undefined);
	});

	test("an unforced restore that recorded its image keeps a backup whose content proof no longer holds on retry", async () => {
		// Case 1: unforced retry where the backup was modified (digest changed) even with originalStamp matching.
		{
			const env = await behindHeadWorktree();
			const done = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });
			assert.equal(done.status, "restored");
			const leftover = join(dirname(env.imageB), `.atomic-restore-prev-1-${randomUUID()}${extname(env.imageB)}`);
			copyFileSync(env.imageB, leftover);
			const originalDigest = sha256OfFile(leftover);
			writeBlock(leftover, BLOCK * 4, 0x99);
			const modifiedBytes = readFileSync(leftover);
			await writeRestoreMarker(env.stateDir, {
				version: 2,
				chain: CHAIN,
				snapshotId: "snap-finished",
				generation: 2,
				targetImagePath: env.imageB,
				backupImagePath: leftover,
				phase: "installed",
				originalStamp: await readBackingFileStamp(leftover),
				originalClean: true,
				originalDigest,
				installedStamp: await readBackingFileStamp(env.imageB),
				startedAt: new Date().toISOString(),
			});

			await assert.rejects(
				restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
				(error) =>
					error instanceof SnapshotError && error.code === "chain-conflict" && error.message.includes(leftover),
			);
			assert.equal(existsSync(leftover), true, "modified backup is preserved");
			assert.deepEqual(readFileSync(leftover), modifiedBytes);
			assert.notEqual(await readRestoreMarker(env.stateDir), undefined);
		}
		// Case 2: unforced restore where a writer modifies the held backup AFTER rename and before final cleanup.
		{
			let tamperedBackup = "";
			const env = await behindHeadWorktree({
				afterMount: (imagePath) => {
					const prev = backupsBeside(imagePath);
					if (prev.length === 1) {
						tamperedBackup = join(dirname(imagePath), prev[0]!);
						const before = statSync(tamperedBackup);
						writeBlock(tamperedBackup, BLOCK * 3, 0x77);
						// Even if mtime is restored (clock stepped back), re-proving content catches the write!
						utimesSync(tamperedBackup, before.atime, before.mtime);
					}
				},
			});
			const restored = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });
			assert.equal(restored.status, "restored");
			assert.ok(tamperedBackup !== "", "backup existed during mount");
			assert.equal(existsSync(tamperedBackup), true, "backup modified after swap is preserved");
			assert.deepEqual(blockOf(tamperedBackup, BLOCK * 3), Buffer.alloc(BLOCK, 0x77));
			assert.notEqual(
				await readRestoreMarker(env.stateDir),
				undefined,
				"restore.json stays naming preserved backup",
			);
		}
		// Case 3: keep-local never remounts a newcomer file that replaced targetImagePath during detach.
		{
			let swapPhase = false;
			let newcomer = "";
			const env = await behindHeadWorktree({
				onUnmount: (imagePath) => {
					if (!swapPhase) return;
					const tmp = join(dirname(imagePath), `newcomer-${randomUUID()}.img`);
					writeFileSync(tmp, Buffer.alloc(IMAGE_BYTES, 0xee));
					renameSync(tmp, imagePath);
					newcomer = imagePath;
				},
			});
			swapPhase = true;
			await assert.rejects(
				restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }),
				(error) =>
					error instanceof SnapshotError &&
					error.code === "chain-conflict" &&
					error.message.includes("isn't mounted again, because"),
			);
			assert.ok(newcomer !== "");
			assert.equal(env.mount.mounted.has(resolve(env.workB)), false, "newcomer file must not be mounted");
			assert.notEqual(await readRestoreMarker(env.stateDir), undefined, "restore.json stays");
		}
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

	test("a marker that names another image as its target never moves the image it names aside", async () => {
		const env = await behindHeadWorktree();
		await env.mount.controller.unmount({ imagePath: env.imageB, mountPoint: env.workB, format: "xfs-raw" });
		const originalStamp = await readBackingFileStamp(env.imageB);
		const backup = join(dirname(env.imageB), `.atomic-restore-prev-1-${randomUUID()}${extname(env.imageB)}`);
		renameSync(env.imageB, backup);
		const backupBytes = readFileSync(backup);
		await writeRestoreMarker(env.stateDir, {
			version: 2,
			chain: CHAIN,
			snapshotId: "snap-elsewhere",
			generation: 2,
			targetImagePath: join(dirname(env.imageB), `elsewhere${extname(env.imageB)}`),
			backupImagePath: backup,
			phase: "swapping",
			originalStamp,
			originalClean: true,
			startedAt: new Date().toISOString(),
		});

		await restoreSnapshot({ cwd: env.workB, chain: CHAIN, force: true, ...env.common }).catch(() => undefined);

		assert.equal(existsSync(backup), true);
		assert.deepEqual(readFileSync(backup), backupBytes);
	});
});

describe("a restore never moves an image an earlier restore names aside unless it is that restore's own, unchanged", () => {
	/** Worktree B's image moved to `backup`, as a crashed restore leaves it, with `marker` changes to what it records. */
	async function crashedAside(
		backupAt: (imagePath: string) => string,
		change: { readonly originalStamp?: "missing"; readonly asFolder?: boolean } = {},
	) {
		const env = await behindHeadWorktree();
		await env.mount.controller.unmount({ imagePath: env.imageB, mountPoint: env.workB, format: "xfs-raw" });
		const originalStamp = await readBackingFileStamp(env.imageB);
		const backup = backupAt(env.imageB);
		mkdirSync(dirname(backup), { recursive: true });
		if (change.asFolder === true) {
			mkdirSync(backup);
			renameSync(env.imageB, join(backup, "image"));
		} else {
			renameSync(env.imageB, backup);
		}
		await writeRestoreMarker(env.stateDir, {
			version: 2,
			chain: CHAIN,
			snapshotId: "snap-crashed",
			generation: 2,
			targetImagePath: env.imageB,
			backupImagePath: backup,
			phase: "swapping",
			...(change.originalStamp === "missing" ? {} : { originalStamp }),
			originalClean: true,
			startedAt: new Date().toISOString(),
		});
		return { env, backup };
	}

	async function refusal(env: Awaited<ReturnType<typeof behindHeadWorktree>>): Promise<string> {
		const error = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, force: true, ...env.common }).then(
			() => assert.fail("the restore went ahead"),
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof SnapshotError && error.code === "chain-conflict", String(error));
		assert.equal(error.retryable, false);
		return error.message;
	}

	const name = (imagePath: string, body: string) => `.atomic-restore-prev-${body}${extname(imagePath)}`;

	test("one in another folder, or not named as a restore names its backup, is refused and left where it is", async () => {
		for (const backupAt of [
			(imagePath: string) => join(dirname(imagePath), "elsewhere", name(imagePath, `1-${randomUUID()}`)),
			(imagePath: string) => join(dirname(imagePath), `.atomic-restore-PREV-1-${randomUUID()}${extname(imagePath)}`),
			(imagePath: string) => join(dirname(imagePath), `.atomic-restore-prev-1-${randomUUID()}.bak`),
			(imagePath: string) => join(dirname(imagePath), name(imagePath, "my backup")),
		]) {
			const { env, backup } = await crashedAside(backupAt);
			const message = await refusal(env);
			assert.equal(
				message,
				`An earlier restore into "${env.imageB}" names "${backup}" as the image it moved aside, but it isn't where or how ` +
					`a restore of this image names its backup; nothing was moved or deleted. Check that file: move it back to ` +
					`"${env.imageB}" if it holds your work, or delete it, then retry.`,
			);
			assert.equal(existsSync(backup), true);
		}
	});

	test("a folder at the name a backup would have is refused as not a regular file", async () => {
		const { env } = await crashedAside(
			(imagePath) => join(dirname(imagePath), name(imagePath, `1-${randomUUID()}`)),
			{
				asFolder: true,
			},
		);
		assert.match(await refusal(env), /, but it isn't a regular file; nothing was moved or deleted\./u);
	});

	test("a backup its restore recorded no stamp of is refused as not the image that restore moved aside", async () => {
		const { env, backup } = await crashedAside(
			(imagePath) => join(dirname(imagePath), name(imagePath, `1-${randomUUID()}`)),
			{ originalStamp: "missing" },
		);
		assert.match(
			await refusal(env),
			/, but it isn't the image that restore moved aside, unchanged; nothing was moved or deleted\./u,
		);
		assert.equal(existsSync(backup), true);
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
			(error) => error instanceof SnapshotError && error.code === "chain-conflict" && error.retryable === false,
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
			(error) => error instanceof SnapshotError && error.code === "chain-conflict" && error.retryable === false,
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

describe("temporary images a killed restore left beside the worktree's image", () => {
	test("are removed by the next restore once the process that made them has ended, also in a folder of the caller's choosing", async () => {
		const env = await behindHeadWorktree();
		const tag = (await tempOwnerName()).split("-")[1]!;
		const ended = spawnSync(process.execPath, ["-e", ""]).pid!;
		// An image path the caller names, in a folder of the image folder that isn't a worktree's own.
		const folder = join(env.common.snapshots.imageDir, "chosen");
		mkdirSync(folder, { recursive: true });
		const leftovers = [
			`.atomic-restore-stage-${ended}-${tag}-left.img`,
			`.atomic-restore-discard-${ended}-${tag}-left.img`,
		];
		const kept = [
			// Its process still runs.
			`.atomic-restore-stage-${process.pid}-${tag}-running.img`,
			// Named like one, but not a restore's.
			`${ended}-${tag}-someone-elses.img`,
		];
		for (const name of [...leftovers, ...kept]) writeFileSync(join(folder, name), "left behind");

		const done = await restoreSnapshot({
			cwd: join(env.root, "work-c"),
			chain: CHAIN,
			imagePath: join(folder, "worktree.img"),
			...env.common,
		});

		assert.equal(done.status, "restored", done.status === "conversation-only" ? done.message : "");
		for (const name of leftovers) assert.equal(existsSync(join(folder, name)), false, name);
		for (const name of kept) assert.equal(existsSync(join(folder, name)), true, name);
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
			const restored = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });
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
		assert.equal(localImageUntouched(recorded, { ...recorded }, false, false), false);
	});

	test("an image it can't stat, or one with no recorded stamp, is never untouched", () => {
		assert.equal(localImageUntouched(undefined, recorded, true, true), false);
		assert.equal(localImageUntouched(recorded, undefined, true, true), false);
	});
});
