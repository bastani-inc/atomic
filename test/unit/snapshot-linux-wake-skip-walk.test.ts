import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	constants as fsConstants,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	truncateSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	initSnapshotWorktree,
	prepareSnapshotBase,
	restoreSnapshot,
	saveSnapshot,
	snapshotHead,
} from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import {
	bindStackParentBeforeMount,
	mountedImageUnchangedSinceCheckpoint,
} from "../../packages/coding-agent/src/core/snapshots/checkpoint-clone.js";
import { markImageClean } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	isSnapshotError,
	readChainMarker,
	resolveWorktreeStateDir,
	restoreSnapshotInternal,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	CHECKPOINT_BINDING_FILENAME,
	readCheckpointBinding,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";

const xfsRoot = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
const has = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
const canReflinkIn = (dir: string): boolean => {
	const src = join(dir, `.atomic-reflink-probe-src-${process.pid}-${Date.now()}`);
	const dst = join(dir, `.atomic-reflink-probe-dst-${process.pid}-${Date.now()}`);
	try {
		writeFileSync(src, "probe");
		copyFileSync(src, dst, fsConstants.COPYFILE_FICLONE_FORCE);
		return true;
	} catch {
		return false;
	} finally {
		rmSync(src, { force: true });
		rmSync(dst, { force: true });
	}
};

const canMountXfs =
	process.platform === "linux" &&
	xfsRoot !== undefined &&
	existsSync(xfsRoot) &&
	canReflinkIn(xfsRoot) &&
	spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0 &&
	has("mkfs.xfs") !== "" &&
	has("fsfreeze") !== "" &&
	has("xfs_logprint") !== "";

const hasSetfattr = has("setfattr") !== "";

const cleanups: (() => void)[] = [];

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()!();
});

const decodeMountInfoPath = (raw: string): string =>
	raw.replace(/\\([0-7]{3})/gu, (_, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));

const mountsUnder = (root: string): readonly string[] | undefined => {
	let mountInfo: string;
	try {
		mountInfo = readFileSync("/proc/self/mountinfo", "utf8");
	} catch {
		return undefined;
	}
	const resolvedRoot = (() => {
		try {
			return realpathSync(root);
		} catch {
			return resolve(root);
		}
	})();
	const prefix = resolvedRoot.endsWith("/") ? resolvedRoot : `${resolvedRoot}/`;
	const targets: string[] = [];
	for (const line of mountInfo.split("\n")) {
		const sep = line.indexOf(" - ");
		if (sep < 0) continue;
		const fields = line.slice(0, sep).split(" ");
		const encodedTarget = fields[4];
		if (!encodedTarget) continue;
		const target = decodeMountInfoPath(encodedTarget);
		if (target === resolvedRoot || target.startsWith(prefix)) targets.push(target);
	}
	return targets.sort((a, b) => b.length - a.length);
};

async function makeXfsChain(prefix: string, imageDirParent = xfsRoot!) {
	const root = mkdtempSync(join(imageDirParent, prefix));
	cleanups.push(() => {
		const initialMounts = mountsUnder(root);
		if (initialMounts === undefined) return;
		let unmountedAll = true;
		for (const target of initialMounts) {
			spawnSync("sudo", ["-n", "fsfreeze", "-u", target], { stdio: "ignore" });
			const umount = spawnSync("sudo", ["-n", "umount", target], { stdio: "ignore" });
			if (umount.status !== 0) unmountedAll = false;
		}
		const remaining = mountsUnder(root);
		if (unmountedAll && remaining !== undefined && remaining.length === 0) {
			rmSync(root, { recursive: true, force: true });
		}
	});
	const agentDir = join(root, "agent");
	const storeDir = join(root, "store");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(storeDir, { recursive: true });
	const snapshots = {
		on: true,
		storage: pathToFileURL(storeDir).href,
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		imageSizeBytes: 512 * 1024 * 1024,
		compression: "none" as const,
	};
	const common = { chain: "sf002", snapshots, agentDir, env: {} };
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: snapshots.imageSizeBytes,
		setup: (mp) => writeFileSync(join(mp, "base.txt"), "base\n"),
		snapshots,
		agentDir,
		env: {},
	});
	const mountA = join(root, "a");
	await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, ...common });
	writeFileSync(join(mountA, "file.txt"), "initial-content\n");
	const gen1 = await saveSnapshot({ cwd: mountA, ...common });
	assert.ok(gen1.saved, gen1.saved ? "" : gen1.error.message);
	return { root, mountA, snapshots, agentDir, common, prepared, gen1 };
}

describe.runIf(canMountXfs)(
	"Linux built-in wake skips post-mount listing walk when pre-mount parent clone is bound",
	() => {
		test("idle wake skips the listing walk, keeps head saved and save unchanged across repeated wakes", async () => {
			const env = await makeXfsChain("atomic-sf002-idle-");
			for (let i = 1; i <= 3; i += 1) {
				const wakeDir = join(env.root, `wake-${i}`);
				const woke = await restoreSnapshot({ cwd: wakeDir, ...env.common });
				assert.equal(woke.status, "restored", `wake ${i}`);
				const { stateDir } = await resolveWorktreeStateDir(env.snapshots.imageDir, wakeDir);
				const marker = await readChainMarker(stateDir);
				assert.equal(marker?.worktreeListingDigest, undefined, `wake ${i} skipped post-mount listing walk`);
				const binding = await readCheckpointBinding(stateDir);
				assert.ok(
					binding?.parent !== undefined && binding.idle === undefined,
					`wake ${i} bound pre-mount parent only`,
				);

				const head = await snapshotHead({ cwd: wakeDir, ...env.common });
				assert.equal(head.saved, true, `wake ${i} head reports saved: ${JSON.stringify(head)}`);

				const saved = await saveSnapshot({ cwd: wakeDir, ...env.common });
				assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
				if (saved.saved) {
					assert.equal(saved.unchanged, true, `wake ${i} idle save returns unchanged: true`);
					assert.equal(saved.uploadedBytes, 0);
					assert.equal(saved.generation, env.gen1.generation);
				}
			}
		}, 180_000);

		test("wake followed by a write is detected by head and stored as a new generation by save", async () => {
			const env = await makeXfsChain("atomic-sf002-write-");
			const wakeDir = join(env.root, "wake");
			assert.equal((await restoreSnapshot({ cwd: wakeDir, ...env.common })).status, "restored");
			writeFileSync(join(wakeDir, "new.txt"), "hello\n");

			const head = await snapshotHead({ cwd: wakeDir, ...env.common });
			assert.equal(head.saved, false, "head detects write after walk-free wake");

			const saved = await saveSnapshot({ cwd: wakeDir, ...env.common });
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
			if (saved.saved) {
				assert.equal(saved.unchanged, false);
				assert.equal(saved.generation, env.gen1.generation + 1);
			}
		}, 120_000);

		test("every subtle write after a walk-free wake counts as changed (head unsaved and save creates a new generation)", async () => {
			const env = await makeXfsChain("atomic-sf002-subtle-");
			const subtleCases: readonly { readonly name: string; readonly run: (dir: string) => void }[] = [
				{
					name: "touch -m",
					run: (dir) => {
						const r = spawnSync("touch", ["-m", join(dir, "file.txt")], { encoding: "utf8" });
						assert.equal(r.status, 0, r.stderr);
					},
				},
				{
					name: "chmod to the same mode",
					run: (dir) => {
						const st = statSync(join(dir, "file.txt"));
						chmodSync(join(dir, "file.txt"), st.mode & 0o7777);
					},
				},
				{
					name: "utime to the same mtime",
					run: (dir) => {
						const st = statSync(join(dir, "file.txt"));
						utimesSync(join(dir, "file.txt"), st.atime, st.mtime);
					},
				},
				{
					name: "rename there and back",
					run: (dir) => {
						renameSync(join(dir, "file.txt"), join(dir, "file-moved.txt"));
						renameSync(join(dir, "file-moved.txt"), join(dir, "file.txt"));
					},
				},
				...(hasSetfattr
					? [
							{
								name: "setxattr",
								run: (dir: string) => {
									const r = spawnSync("setfattr", ["-n", "user.sf002", "-v", "1", join(dir, "file.txt")], {
										encoding: "utf8",
									});
									assert.equal(r.status, 0, r.stderr);
								},
							},
						]
					: []),
				{
					name: "truncate to the same size",
					run: (dir) => {
						const st = statSync(join(dir, "file.txt"));
						truncateSync(join(dir, "file.txt"), st.size);
					},
				},
				{
					name: "create then delete",
					run: (dir) => {
						writeFileSync(join(dir, "ephemeral.txt"), "x");
						unlinkSync(join(dir, "ephemeral.txt"));
					},
				},
			];

			let expectedGen = env.gen1.generation;
			for (let i = 0; i < subtleCases.length; i += 1) {
				const c = subtleCases[i]!;
				const wakeDir = join(env.root, `subtle-${i}`);
				assert.equal((await restoreSnapshot({ cwd: wakeDir, ...env.common })).status, "restored", c.name);
				c.run(wakeDir);
				const head = await snapshotHead({ cwd: wakeDir, ...env.common });
				assert.equal(head.saved, false, `${c.name}: head must report unsaved`);
				const saved = await saveSnapshot({ cwd: wakeDir, ...env.common });
				assert.ok(saved.saved, `${c.name}: ${saved.saved ? "" : saved.error.message}`);
				if (saved.saved) {
					assert.equal(saved.unchanged, false, `${c.name}: save must not report unchanged`);
					expectedGen += 1;
					assert.equal(saved.generation, expectedGen, `${c.name}: new generation`);
				}
			}
		}, 240_000);

		test("same-head and newer-head restores respect pre-mount parent proof and never return current without proof", async () => {
			const env = await makeXfsChain("atomic-sf002-restore-");
			// 1. Idle wake -> same-head restore returns current.
			const wakeIdle = join(env.root, "wake-idle");
			assert.equal((await restoreSnapshot({ cwd: wakeIdle, ...env.common })).status, "restored");
			const sameIdle = await restoreSnapshot({ cwd: wakeIdle, ...env.common });
			assert.equal(sameIdle.status, "current");

			// 2. Wake -> write -> same-head restore refuses without --force.
			writeFileSync(join(wakeIdle, "dirty.txt"), "keep-me\n");
			await assert.rejects(
				restoreSnapshot({ cwd: wakeIdle, ...env.common }),
				(err) => isSnapshotError(err) && err.code === "chain-conflict" && /unsaved changes/u.test(err.message),
			);
			assert.equal(readFileSync(join(wakeIdle, "dirty.txt"), "utf8"), "keep-me\n");

			// 3. Unproven same-head worktree (no checkpoint binding) -> refuses without --force (never returns current),
			// while session auto-open (allowOverwrite: false) keeps it as current.
			const wakeUnproven = join(env.root, "wake-unproven");
			assert.equal((await restoreSnapshot({ cwd: wakeUnproven, ...env.common })).status, "restored");
			const { stateDir: stateUnproven } = await resolveWorktreeStateDir(env.snapshots.imageDir, wakeUnproven);
			rmSync(join(stateUnproven, CHECKPOINT_BINDING_FILENAME), { force: true });
			await assert.rejects(
				restoreSnapshot({ cwd: wakeUnproven, ...env.common }),
				(err) => isSnapshotError(err) && err.code === "chain-conflict" && /can't tell/u.test(err.message),
			);
			const autoOpen = await restoreSnapshotInternal({
				cwd: wakeUnproven,
				allowOverwrite: false,
				...env.common,
			});
			assert.equal(autoOpen.status, "current");

			// 4. Advance head on A; wake -> write on B -> newer-head restore refuses without --force; idle wake on C replaces cleanly.
			const wakeDirtyNewer = join(env.root, "wake-dirty-newer");
			const wakeCleanNewer = join(env.root, "wake-clean-newer");
			assert.equal((await restoreSnapshot({ cwd: wakeDirtyNewer, ...env.common })).status, "restored");
			assert.equal((await restoreSnapshot({ cwd: wakeCleanNewer, ...env.common })).status, "restored");
			writeFileSync(join(wakeDirtyNewer, "local-edit.txt"), "preserve\n");

			writeFileSync(join(env.mountA, "file.txt"), "gen-2\n");
			const gen2 = await saveSnapshot({ cwd: env.mountA, ...env.common });
			assert.ok(gen2.saved, gen2.saved ? "" : gen2.error.message);

			await assert.rejects(
				restoreSnapshot({ cwd: wakeDirtyNewer, ...env.common }),
				(err) => isSnapshotError(err) && err.code === "chain-conflict" && /unsaved changes/u.test(err.message),
			);
			assert.equal(readFileSync(join(wakeDirtyNewer, "local-edit.txt"), "utf8"), "preserve\n");

			const replacedClean = await restoreSnapshot({ cwd: wakeCleanNewer, ...env.common });
			assert.equal(replacedClean.status, "restored");
			assert.equal(readFileSync(join(wakeCleanNewer, "file.txt"), "utf8"), "gen-2\n");
		}, 240_000);

		test("dirty-log image (unclean detach) whose mount runs log recovery counts as changed", async () => {
			const env = await makeXfsChain("atomic-sf002-dirtylog-");
			// Write to A, force XFS shutdown so the journal holds un-replayed recovery transactions, then unmount.
			writeFileSync(join(env.mountA, "in-log.txt"), "needs-recovery\n");
			spawnSync("sudo", ["-n", "xfs_io", "-x", "-c", "shutdown -f", env.mountA], { stdio: "ignore" });
			spawnSync("sudo", ["-n", "umount", env.mountA], { stdio: "ignore" });
			const { stateDir: stateA } = await resolveWorktreeStateDir(env.snapshots.imageDir, env.mountA);
			const dirtyImgPath = join(stateA, "worktree.img");

			// Save the raw unmounted dirty-log image as generation 2.
			const savedDirty = await saveSnapshot({
				cwd: env.mountA,
				imagePath: dirtyImgPath,
				...env.common,
			});
			assert.ok(savedDirty.saved, savedDirty.saved ? "" : savedDirty.error.message);

			// Wake generation 2 into a new worktree: mount replays the dirty log into AGF/AGI/inode/dir blocks.
			const wakeRecovery = join(env.root, "wake-recovery");
			assert.equal((await restoreSnapshot({ cwd: wakeRecovery, ...env.common })).status, "restored");
			const head = await snapshotHead({ cwd: wakeRecovery, ...env.common });
			assert.equal(head.saved, false, "dirty-log mount recovery must count as changed");
			await assert.rejects(
				restoreSnapshot({ cwd: wakeRecovery, ...env.common }),
				(err) => isSnapshotError(err) && err.code === "chain-conflict",
			);
			const savedClean = await saveSnapshot({ cwd: wakeRecovery, ...env.common });
			assert.ok(savedClean.saved, savedClean.saved ? "" : savedClean.error.message);
			if (savedClean.saved) {
				assert.equal(savedClean.unchanged, false, "save after dirty-log recovery must publish clean generation");
			}
		}, 180_000);

		test("image saved with an open-but-unlinked file counts as changed when woken (mount frees unlinked inode)", async () => {
			const env = await makeXfsChain("atomic-sf002-unlinked-");
			const target = join(env.mountA, "open-unlinked.bin");
			writeFileSync(target, Buffer.alloc(64 * 1024, 0x42));
			const fd = openSync(target, "r+");
			try {
				unlinkSync(target);
				// Save while the unlinked file is still open so the frozen checkpoint records the unlinked inode.
				const savedUnlinked = await saveSnapshot({ cwd: env.mountA, ...env.common });
				assert.ok(savedUnlinked.saved, savedUnlinked.saved ? "" : savedUnlinked.error.message);
			} finally {
				closeSync(fd);
			}

			// Waking that generation mounts the image and XFS frees the unlinked inode (modifying AGF/AGI/inode/btree).
			const wakeUnlinked = join(env.root, "wake-unlinked");
			assert.equal((await restoreSnapshot({ cwd: wakeUnlinked, ...env.common })).status, "restored");
			const head = await snapshotHead({ cwd: wakeUnlinked, ...env.common });
			assert.equal(head.saved, false, "wake that freed an open-unlinked inode must count as changed");
			const savedClean = await saveSnapshot({ cwd: wakeUnlinked, ...env.common });
			assert.ok(savedClean.saved, savedClean.saved ? "" : savedClean.error.message);
			if (savedClean.saved) {
				assert.equal(savedClean.unchanged, false);
			}
		}, 180_000);

		test("on a non-reflink image folder, wake still walks and records worktreeListingDigest", async () => {
			const nonReflinkParent = [tmpdir(), "/dev/shm"].find((dir) => existsSync(dir) && !canReflinkIn(dir));
			if (nonReflinkParent === undefined) return;
			const env = await makeXfsChain("atomic-sf002-noreflink-", nonReflinkParent);
			const wakeDir = join(env.root, "wake-nr");
			const woke = await restoreSnapshot({ cwd: wakeDir, ...env.common });
			assert.equal(woke.status, "restored");
			const { stateDir } = await resolveWorktreeStateDir(env.snapshots.imageDir, wakeDir);
			const binding = await readCheckpointBinding(stateDir);
			assert.equal(binding, undefined, "no checkpoint binding on non-reflink image folder");
			const marker = await readChainMarker(stateDir);
			assert.ok(
				typeof marker?.worktreeListingDigest === "string" && marker.worktreeListingDigest.length === 64,
				"non-reflink wake still walks and records worktreeListingDigest",
			);
		}, 180_000);

		test("pre-mount bind rejects an expectedSource mismatch and mounted check rejects a swapped image path", async () => {
			const env = await makeXfsChain("atomic-sf002-fd-bind-");
			const wakeDir = join(env.root, "wake-fd");
			assert.equal((await restoreSnapshot({ cwd: wakeDir, ...env.common })).status, "restored");
			const { stateDir } = await resolveWorktreeStateDir(env.snapshots.imageDir, wakeDir);
			const marker = await readChainMarker(stateDir);
			assert.ok(marker?.imageStamp !== undefined);
			const head = {
				chain: marker.chain,
				generation: marker.generation,
				snapshotId: marker.snapshotId,
				manifestSha256: marker.manifestSha256,
			};

			// 1. bindStackParentBeforeMount refuses when expectedSource doesn't match the regular file at imagePath
			//    (both inode mismatch and same-inode in-place write after markImageClean).
			const wrongDir = join(env.root, "wrong-bind-state");
			mkdirSync(wrongDir, { recursive: true });
			const boundWrong = await bindStackParentBeforeMount({
				stateDir: wrongDir,
				imagePath: marker.imagePath,
				head,
				expectedSource: {
					...marker.imageStamp,
					ino: String(BigInt(marker.imageStamp.ino) + 1n),
				},
			});
			assert.equal(boundWrong, false, "mismatched expectedSource inode must fail closed");
			assert.equal(await readCheckpointBinding(wrongDir), undefined);

			const sameInodeFile = join(wrongDir, "same-inode.img");
			writeFileSync(sameInodeFile, Buffer.alloc(8192, 0x41));
			const cleanStamp = await markImageClean(sameInodeFile);
			// In-place overwrite keeping dev/ino/size/mode identical while advancing mtimeNs/ctimeNs:
			const fd = openSync(sameInodeFile, "r+");
			try {
				const buf = Buffer.alloc(8192, 0x42);
				writeFileSync(fd, buf);
			} finally {
				closeSync(fd);
			}
			const boundStaleStamp = await bindStackParentBeforeMount({
				stateDir: wrongDir,
				imagePath: sameInodeFile,
				head,
				expectedSource: cleanStamp,
			});
			assert.equal(boundStaleStamp, false, "same-inode write after markImageClean must fail closed");
			assert.equal(await readCheckpointBinding(wrongDir), undefined);

			// 2. If another file replaces imagePath while the original backing inode stays mounted, the mounted parent
			// proof must fail closed (never accepting a decoy file's bytes as proof of the mounted worktree).
			writeFileSync(join(wakeDir, "dirty-under-decoy.txt"), "unsaved-write\n");
			const originalPath = marker.imagePath;
			const movedAside = `${originalPath}.orig-mounted`;
			const decoyPath = `${originalPath}.decoy`;
			copyFileSync(originalPath, decoyPath, fsConstants.COPYFILE_FICLONE_FORCE);
			renameSync(originalPath, movedAside);
			renameSync(decoyPath, originalPath);
			try {
				const verdict = await mountedImageUnchangedSinceCheckpoint({
					stateDir,
					imagePath: originalPath,
					mountPoint: wakeDir,
					format: "xfs-raw",
					head,
				});
				assert.equal(verdict, undefined, "swapped imagePath decoy must fail closed as unproven");
			} finally {
				renameSync(originalPath, decoyPath);
				renameSync(movedAside, originalPath);
				rmSync(decoyPath, { force: true });
			}
		}, 180_000);
	},
);
