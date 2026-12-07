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
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	truncateSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	initSnapshotWorktree,
	prepareSnapshotBase,
	restoreSnapshot,
	rollbackSnapshot,
	saveSnapshot,
	snapshotHead,
} from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { loadImageManifest } from "../../packages/coding-agent/src/core/snapshots/capture.js";
import {
	bindStackParentBeforeMount,
	mountedImageUnchangedSinceCheckpoint,
} from "../../packages/coding-agent/src/core/snapshots/checkpoint-clone.js";
import {
	markImageClean,
	resolveMountController,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	isSnapshotError,
	readChainMarker,
	resolveWorktreeStateDir,
	restoreSnapshotInternal,
	saveSnapshotInternal,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	CHECKPOINT_BINDING_FILENAME,
	readCheckpointBinding,
	writeChainMarker,
	writePendingSaveMarker,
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

		test("reflink mounted saves skip the listing walk and preserve head, idle save, rollback, and release", async () => {
			const env = await makeXfsChain("atomic-save-skip-walk-chain-");
			const wakeDir = join(env.root, "wake-save");
			assert.equal((await restoreSnapshot({ cwd: wakeDir, ...env.common })).status, "restored");
			const { stateDir } = await resolveWorktreeStateDir(env.snapshots.imageDir, wakeDir);

			// 1st changed save after a walk-free wake skips the listing walk and binds idle + parent.
			writeFileSync(join(wakeDir, "turn-1.txt"), "turn-1\n");
			const save1 = await saveSnapshot({ cwd: wakeDir, ...env.common });
			assert.ok(save1.saved, save1.saved ? "" : save1.error.message);
			assert.equal(save1.unchanged, false);
			assert.equal(save1.generation, 2);

			const marker1 = await readChainMarker(stateDir);
			assert.equal(marker1?.worktreeListingDigest, undefined, "reflink save skips listing walk");
			assert.equal(marker1?.worktreeListingFixedAt, undefined);
			assert.equal(marker1?.savedWhileMounted, true);
			const binding1 = await readCheckpointBinding(stateDir);
			assert.ok(
				binding1?.parent !== undefined && binding1.idle === binding1.parent && binding1.generation === 2,
				`expected idle === parent bound to gen 2, got ${JSON.stringify(binding1)}`,
			);

			// Head and idle save prove unchanged state via the kept idle checkpoint (zero upload).
			const head1 = await snapshotHead({ cwd: wakeDir, ...env.common });
			assert.equal(head1.saved, true, JSON.stringify(head1));
			assert.equal(head1.generation, 2);
			const idle1 = await saveSnapshot({ cwd: wakeDir, ...env.common });
			assert.ok(idle1.saved, idle1.saved ? "" : idle1.error.message);
			assert.equal(idle1.unchanged, true);
			assert.equal(idle1.uploadedBytes, 0);

			// 2nd changed save also skips the listing walk and advances idle + parent to gen 3.
			writeFileSync(join(wakeDir, "turn-2.txt"), "turn-2\n");
			const save2 = await saveSnapshot({ cwd: wakeDir, ...env.common });
			assert.ok(save2.saved, save2.saved ? "" : save2.error.message);
			assert.equal(save2.unchanged, false);
			assert.equal(save2.generation, 3);
			assert.equal((await readChainMarker(stateDir))?.worktreeListingDigest, undefined);
			const binding2 = await readCheckpointBinding(stateDir);
			assert.ok(binding2?.idle !== undefined && binding2.idle === binding2.parent && binding2.generation === 3);

			// Unforced rollback succeeds via the kept idle checkpoint, then refuses over unsaved edits.
			const rolled = await rollbackSnapshot({ cwd: wakeDir, generation: 1, ...env.common });
			assert.equal(rolled.status, "restored");
			if (rolled.status === "restored") assert.equal(rolled.generation, 4);
			assert.equal(existsSync(join(wakeDir, "turn-1.txt")), false);
			assert.equal(readFileSync(join(wakeDir, "file.txt"), "utf8"), "initial-content\n");

			writeFileSync(join(wakeDir, "unsaved.txt"), "keep-me\n");
			await assert.rejects(
				rollbackSnapshot({ cwd: wakeDir, generation: 2, ...env.common }),
				(err) => isSnapshotError(err) && err.code === "chain-conflict",
			);
			assert.equal(readFileSync(join(wakeDir, "unsaved.txt"), "utf8"), "keep-me\n");

			// Save the edit (walk skipped), confirm head saved, release cleanly, and wake on a fresh folder.
			const save5 = await saveSnapshot({ cwd: wakeDir, ...env.common });
			assert.ok(save5.saved, save5.saved ? "" : save5.error.message);
			assert.equal(save5.generation, 5);
			assert.equal((await readChainMarker(stateDir))?.worktreeListingDigest, undefined);
			assert.equal((await snapshotHead({ cwd: wakeDir, ...env.common })).saved, true);

			const released = await saveSnapshot({ cwd: wakeDir, reason: "release", ...env.common });
			assert.ok(released.saved, released.saved ? "" : released.error.message);
			assert.deepEqual(mountsUnder(wakeDir), [], "release save detached the worktree");

			const wakeAfter = join(env.root, "wake-after-release");
			assert.equal((await restoreSnapshot({ cwd: wakeAfter, ...env.common })).status, "restored");
			assert.equal(readFileSync(join(wakeAfter, "unsaved.txt"), "utf8"), "keep-me\n");
		}, 180_000);

		test("upload-gap tamper and crash before keepCheckpointClone fail closed and rebuild checkpoint on next save", async () => {
			const env = await makeXfsChain("atomic-save-skip-walk-crash-tamper-");
			const wtTamper = join(env.root, "wt-tamper");
			assert.equal((await restoreSnapshot({ cwd: wtTamper, ...env.common })).status, "restored");
			const { stateDir } = await resolveWorktreeStateDir(env.snapshots.imageDir, wtTamper);

			// 1. Tamper with the sealed staged checkpoint during remote upload: keepCheckpointClone must drop it.
			writeFileSync(join(wtTamper, "tamper-edit.txt"), "published\n");
			let tamperedStaged = false;
			const savedTampered = await saveSnapshotInternal({
				cwd: wtTamper,
				...env.common,
				onBeforeManifestPut: () => {
					const stagedName = readdirSync(stateDir).find(
						(name) => name.startsWith("checkpoint-staged-") && name.endsWith(".img"),
					);
					assert.ok(stagedName !== undefined, "expected staged checkpoint file before manifest put");
					const stagedPath = join(stateDir, stagedName);
					chmodSync(stagedPath, 0o600);
					const fd = openSync(stagedPath, "r+");
					try {
						writeSync(fd, Buffer.from([0xff]), 0, 1, 0);
					} finally {
						closeSync(fd);
					}
					chmodSync(stagedPath, 0o400);
					tamperedStaged = true;
				},
			});
			assert.equal(tamperedStaged, true);
			assert.ok(savedTampered.saved, savedTampered.saved ? "" : savedTampered.error.message);
			assert.equal(savedTampered.generation, 2);

			const marker2 = await readChainMarker(stateDir);
			assert.equal(marker2?.worktreeListingDigest, undefined);
			assert.equal(marker2?.savedWhileMounted, true);
			assert.equal(await readCheckpointBinding(stateDir), undefined, "tampered stage must not bind checkpoint.json");

			// Without a checkpoint binding or recorded listing, mounted snapshotHead reports unverified (never trusting
			// imageStamp while mounted) and unforced restore refuses fail-closed.
			const headAfterTamper = await snapshotHead({ cwd: wtTamper, ...env.common });
			assert.equal(headAfterTamper.saved, false);
			assert.equal(headAfterTamper.omitted?.[0]?.reason, "unverified", JSON.stringify(headAfterTamper));
			assert.deepEqual(headAfterTamper.changedPaths, []);
			await assert.rejects(
				restoreSnapshot({ cwd: wtTamper, ...env.common }),
				(err) => isSnapshotError(err) && err.code === "chain-conflict" && /can't tell/u.test(err.message),
			);

			// 1a. Zero-edit clean retry after failed promotion on a stacked head (v4): saveSnapshot must NOT
			//     short-circuit via imageStamp without rebuilding checkpoint.json; it rebuilds a verified full v3
			//     baseline and restores head + unforced restore immediately.
			const cleanRetryStacked = await saveSnapshot({ cwd: wtTamper, ...env.common });
			assert.ok(cleanRetryStacked.saved, cleanRetryStacked.saved ? "" : cleanRetryStacked.error.message);
			assert.equal(cleanRetryStacked.unchanged, false);
			assert.equal(cleanRetryStacked.generation, 3);
			const binding3 = await readCheckpointBinding(stateDir);
			assert.ok(binding3?.idle !== undefined && binding3.idle === binding3.parent && binding3.generation === 3);
			assert.equal((await snapshotHead({ cwd: wtTamper, ...env.common })).saved, true);
			assert.equal((await restoreSnapshot({ cwd: wtTamper, ...env.common })).status, "current");

			// 1b. Zero-edit clean retry after losing checkpoint.json on a full (v3) head (gen 3): saveSnapshot skips
			//     the timestamp shortcut and rebuilds checkpoint.json cleanly (never stuck in an unverified loop),
			//     restoring head, zero-upload idle saves, and unforced restore.
			rmSync(join(stateDir, CHECKPOINT_BINDING_FILENAME), { force: true });
			assert.equal((await readChainMarker(stateDir))?.worktreeListingDigest, undefined);
			await assert.rejects(
				restoreSnapshot({ cwd: wtTamper, ...env.common }),
				(err) => isSnapshotError(err) && err.code === "chain-conflict" && /can't tell/u.test(err.message),
			);
			const cleanRetryFull = await saveSnapshot({ cwd: wtTamper, ...env.common });
			assert.ok(cleanRetryFull.saved, cleanRetryFull.saved ? "" : cleanRetryFull.error.message);
			const retryFullGen = cleanRetryFull.generation;
			const bindingRebuilt = await readCheckpointBinding(stateDir);
			assert.ok(
				bindingRebuilt?.idle !== undefined &&
					bindingRebuilt.idle === bindingRebuilt.parent &&
					bindingRebuilt.generation === retryFullGen,
			);
			const headAfterFullRetry = await snapshotHead({ cwd: wtTamper, ...env.common });
			assert.equal(headAfterFullRetry.saved, true);
			assert.equal(headAfterFullRetry.generation, retryFullGen);
			const idleAfterFullRetry = await saveSnapshot({ cwd: wtTamper, ...env.common });
			assert.ok(idleAfterFullRetry.saved && idleAfterFullRetry.unchanged && idleAfterFullRetry.uploadedBytes === 0);
			assert.equal((await restoreSnapshot({ cwd: wtTamper, ...env.common })).status, "current");

			// 1b-ii. Unchanged diff fast path (`diffShowsNoChange === true` on a v3 full head) also promotes its
			//        sealed checkpoint clone when checkpoint.json and worktreeListingDigest were lost: release-save a
			//        full v3 head, delete checkpoint.json + listing, then retry on the identical unmounted image and
			//        verify unchanged: true, 0 bytes uploaded, same generation, AND checkpoint.json rebound.
			const wtUnchangedDiff = join(env.root, "wt-unchanged-diff");
			assert.equal((await restoreSnapshot({ cwd: wtUnchangedDiff, ...env.common })).status, "restored");
			const { stateDir: udStateDir } = await resolveWorktreeStateDir(env.snapshots.imageDir, wtUnchangedDiff);
			writeFileSync(join(wtUnchangedDiff, "unchanged-diff.txt"), "v3-full\n");
			const releasedV3 = await saveSnapshot({
				cwd: wtUnchangedDiff,
				reason: "release",
				full: true,
				...env.common,
			});
			assert.ok(releasedV3.saved, releasedV3.saved ? "" : releasedV3.error.message);
			assert.equal(releasedV3.unchanged, false);
			const udGen = releasedV3.generation;
			const udMarker = (await readChainMarker(udStateDir))!;
			const {
				worktreeListingDigest: _udDigest,
				worktreeListingFixedAt: _udFixed,
				imageStamp: _udStamp,
				...udStripped
			} = udMarker;
			await writeChainMarker(udStateDir, udStripped);
			rmSync(join(udStateDir, CHECKPOINT_BINDING_FILENAME), { force: true });
			const udRetry = await saveSnapshot({
				cwd: wtUnchangedDiff,
				imagePath: udMarker.imagePath,
				...env.common,
			});
			assert.ok(udRetry.saved, udRetry.saved ? "" : udRetry.error.message);
			assert.equal(udRetry.unchanged, true, "identical v3 full image takes diffShowsNoChange unchanged fast path");
			assert.equal(udRetry.uploadedBytes, 0);
			assert.equal(udRetry.generation, udGen);
			const udBinding = await readCheckpointBinding(udStateDir);
			assert.ok(
				udBinding?.idle !== undefined && udBinding.idle === udBinding.parent && udBinding.generation === udGen,
				`expected unchanged diff fast path to rebind checkpoint.json at gen ${udGen}, got ${JSON.stringify(udBinding)}`,
			);
			assert.equal(
				udBinding.lowerLayersCheckedAt,
				undefined,
				"unchanged diff fast path must not mark unchecked head chunks fresh",
			);
			// Remount wtUnchangedDiff from its local image (returns `current` without downloading), then delete
			// a stored diff chunk of udGen: because lowerLayersCheckedAt was left unset, the next save must probe
			// storage, see the missing chunk, and store a self-contained v3 full diff that wakes cleanly instead
			// of stacking an unrestorable v4 layer on top of missing chunks.
			assert.equal((await restoreSnapshot({ cwd: wtUnchangedDiff, ...env.common })).status, "current");
			const storeDir = join(env.root, "store");
			const localStore = new LocalSnapshotObjectStore(storeDir);
			try {
				const udManifest = await loadImageManifest(localStore, releasedV3.snapshotId);
				const firstChunk = udManifest.diff.chunks[0];
				assert.ok(firstChunk !== undefined, "expected stored diff chunk on udGen manifest");
				rmSync(join(storeDir, ...firstChunk.dataKey.split("/")), { force: true });
				writeFileSync(join(wtUnchangedDiff, "after-missing-chunk.txt"), "self-contained-recovery\n");
				const recoveredFull = await saveSnapshot({ cwd: wtUnchangedDiff, ...env.common });
				assert.ok(recoveredFull.saved, recoveredFull.saved ? "" : recoveredFull.error.message);
				assert.equal(recoveredFull.unchanged, false);
				const udRecoveredGen = recoveredFull.generation;
				assert.equal(udRecoveredGen, udGen + 1);
				assert.equal(
					(await loadImageManifest(localStore, recoveredFull.snapshotId)).version,
					3,
					"next save after unchecked-chunk promotion must write a self-contained full v3 diff when a head chunk is missing",
				);
				const wakeRecovered = join(env.root, "wt-verify-recovered-full");
				assert.equal((await restoreSnapshot({ cwd: wakeRecovered, ...env.common })).status, "restored");
				assert.equal(
					readFileSync(join(wakeRecovered, "after-missing-chunk.txt"), "utf8"),
					"self-contained-recovery\n",
				);
				// Restore the main wtTamper worktree to head (udRecoveredGen) before continuing the tamper/crash steps.
				assert.equal((await restoreSnapshot({ cwd: wtTamper, force: true, ...env.common })).status, "restored");

				// 1c. Dirty write while checkpoint.json is missing reports unverified on mounted head, is captured by the
				//     next save, and rebuilds checkpoint.json cleanly.
				rmSync(join(stateDir, CHECKPOINT_BINDING_FILENAME), { force: true });
				writeFileSync(join(wtTamper, "after-tamper.txt"), "dirty\n");
				const headDirtyUnproven = await snapshotHead({ cwd: wtTamper, ...env.common });
				assert.equal(headDirtyUnproven.saved, false);
				assert.equal(headDirtyUnproven.omitted?.[0]?.reason, "unverified", JSON.stringify(headDirtyUnproven));
				assert.deepEqual(headDirtyUnproven.changedPaths, []);
				const rebuilt = await saveSnapshot({ cwd: wtTamper, ...env.common });
				assert.ok(rebuilt.saved, rebuilt.saved ? "" : rebuilt.error.message);
				assert.equal(rebuilt.unchanged, false);
				const dirtyGen = rebuilt.generation;
				assert.equal(dirtyGen, udRecoveredGen + 1);
				const bindingDirty = await readCheckpointBinding(stateDir);
				assert.ok(
					bindingDirty?.idle !== undefined &&
						bindingDirty.idle === bindingDirty.parent &&
						bindingDirty.generation === dirtyGen,
				);
				assert.equal((await snapshotHead({ cwd: wtTamper, ...env.common })).saved, true);
				const idleAfterRebuild = await saveSnapshot({ cwd: wtTamper, ...env.common });
				assert.ok(idleAfterRebuild.saved && idleAfterRebuild.unchanged && idleAfterRebuild.uploadedBytes === 0);
				assert.equal((await restoreSnapshot({ cwd: wtTamper, ...env.common })).status, "current");

				// 2. Crash between publishSnapshot/writePendingSaveMarker and writeChainMarker/keepCheckpointClone:
				//    pending-save.json carries savedWhileMounted: true without worktreeListingDigest.
				const markerPrev = (await readChainMarker(stateDir))!;
				writeFileSync(join(wtTamper, "pending-edit.txt"), "pending-gen\n");
				const savedPending = await saveSnapshot({ cwd: wtTamper, ...env.common });
				assert.ok(savedPending.saved, savedPending.saved ? "" : savedPending.error.message);
				assert.equal(savedPending.generation, dirtyGen + 1);
				const markerPending = (await readChainMarker(stateDir))!;
				assert.equal(markerPending.worktreeListingDigest, undefined);
				assert.equal(markerPending.savedWhileMounted, true);

				// Simulate crash before writeChainMarker and keepCheckpointClone (chain.json still dirtyGen, binding missing).
				await writePendingSaveMarker(stateDir, markerPending);
				await writeChainMarker(stateDir, markerPrev);
				rmSync(join(stateDir, CHECKPOINT_BINDING_FILENAME), { force: true });

				writeFileSync(join(wtTamper, "dirty-post-crash.txt"), "unsaved\n");
				const headPendingCrash = await snapshotHead({ cwd: wtTamper, ...env.common });
				assert.equal(headPendingCrash.saved, false);
				assert.equal(headPendingCrash.omitted?.[0]?.reason, "unverified", JSON.stringify(headPendingCrash));
				const afterPending = await saveSnapshot({ cwd: wtTamper, ...env.common });
				assert.ok(afterPending.saved, afterPending.saved ? "" : afterPending.error.message);
				assert.equal(afterPending.unchanged, false);
				assert.equal(afterPending.generation, dirtyGen + 2);
				const bindingAfterPending = await readCheckpointBinding(stateDir);
				assert.ok(
					bindingAfterPending?.idle !== undefined &&
						bindingAfterPending.idle === bindingAfterPending.parent &&
						bindingAfterPending.generation === dirtyGen + 2,
				);

				// Verify both post-tamper and post-crash writes actually landed in the newest generation on a fresh wake.
				const verifyWake = join(env.root, "wt-verify-post-crash");
				assert.equal((await restoreSnapshot({ cwd: verifyWake, ...env.common })).status, "restored");
				assert.equal(readFileSync(join(verifyWake, "after-tamper.txt"), "utf8"), "dirty\n");
				assert.equal(readFileSync(join(verifyWake, "dirty-post-crash.txt"), "utf8"), "unsaved\n");
			} finally {
				await localStore.close();
			}

			// 3. Crash between writeChainMarker and keepCheckpointClone followed by external unmount:
			//    savedWhileMounted: true still triggers unverified (never falsely saved or silently overwritten).
			rmSync(join(stateDir, CHECKPOINT_BINDING_FILENAME), { force: true });
			const umount = spawnSync("sudo", ["-n", "umount", wtTamper], { stdio: "ignore" });
			assert.equal(umount.status, 0, "external umount must succeed");
			const headUnmounted = await snapshotHead({ cwd: wtTamper, ...env.common });
			assert.equal(headUnmounted.saved, false);
			assert.equal(headUnmounted.omitted?.[0]?.reason, "unverified", JSON.stringify(headUnmounted));
			// Same-head restore over the detached unproven image remounts without overwriting and flags
			// unsavedChanges: true; an unforced rollback then refuses fail-closed as unproven.
			const remounted = await restoreSnapshot({ cwd: wtTamper, ...env.common });
			assert.equal(remounted.status, "current");
			if (remounted.status === "current") {
				assert.deepEqual(remounted.mountedAgain, { unsavedChanges: true });
			}
			await assert.rejects(
				rollbackSnapshot({ cwd: wtTamper, generation: 1, ...env.common }),
				(err) => isSnapshotError(err) && err.code === "chain-conflict" && /can't tell/u.test(err.message),
			);
		}, 180_000);

		test("non-reflink bounded copy, cross-device EXDEV staging, and SDK mountController still record worktreeListingDigest", async () => {
			const nonReflinkParent = [tmpdir(), "/dev/shm"].find((dir) => existsSync(dir) && !canReflinkIn(dir));
			if (nonReflinkParent !== undefined) {
				// 1. Non-reflink busy worktree -> diffBoundedFullCopy must keep readListingToRecord.
				const nrEnv = await makeXfsChain("atomic-save-skip-walk-noreflink-busy-", nonReflinkParent);
				const busyFile = join(nrEnv.mountA, "busy-holder.txt");
				writeFileSync(busyFile, "held-open\n");
				const heldFd = openSync(busyFile, "r");
				try {
					const savedBusy = await saveSnapshot({
						cwd: nrEnv.mountA,
						reason: "release",
						keepMounted: true,
						...nrEnv.common,
					});
					assert.ok(savedBusy.saved, savedBusy.saved ? "" : savedBusy.error.message);
					assert.equal(savedBusy.unchanged, false);
				} finally {
					closeSync(heldFd);
				}
				const { stateDir: nrStateDir } = await resolveWorktreeStateDir(nrEnv.snapshots.imageDir, nrEnv.mountA);
				const nrMarker = await readChainMarker(nrStateDir);
				assert.ok(
					typeof nrMarker?.worktreeListingDigest === "string" && nrMarker.worktreeListingDigest.length === 64,
					"non-reflink diffBoundedFullCopy must still record worktreeListingDigest",
				);
				// Move image mtime to verify head and idle save still work via the recorded listing on non-reflink.
				const later = new Date(Date.now() + 5_000);
				utimesSync(nrMarker.imagePath, later, later);
				assert.equal((await snapshotHead({ cwd: nrEnv.mountA, ...nrEnv.common })).saved, true);
				const nrIdle = await saveSnapshot({ cwd: nrEnv.mountA, ...nrEnv.common });
				assert.ok(nrIdle.saved && nrIdle.unchanged && nrIdle.uploadedBytes === 0);

				// 2. Cross-device EXDEV staging (image on XFS reflink, stateDir on tmpfs) must keep readListingToRecord.
				const xdevEnv = await makeXfsChain("atomic-save-skip-walk-xdev-");
				const { stateDir: xfsStateDir } = await resolveWorktreeStateDir(xdevEnv.snapshots.imageDir, xdevEnv.mountA);
				const xfsMarker = (await readChainMarker(xfsStateDir))!;
				const crossImageDir = mkdtempSync(join(nonReflinkParent, "atomic-save-skip-walk-xdev-state-"));
				cleanups.push(() => rmSync(crossImageDir, { recursive: true, force: true }));
				const { stateDir: crossStateDir } = await resolveWorktreeStateDir(crossImageDir, xdevEnv.mountA);
				mkdirSync(crossStateDir, { recursive: true });
				await writeChainMarker(crossStateDir, xfsMarker);
				writeFileSync(join(xdevEnv.mountA, "xdev-edit.txt"), "cross-device\n");
				const savedXdev = await saveSnapshot({
					cwd: xdevEnv.mountA,
					imagePath: xfsMarker.imagePath,
					chain: xdevEnv.common.chain,
					snapshots: { ...xdevEnv.snapshots, imageDir: crossImageDir },
					agentDir: xdevEnv.agentDir,
					env: {},
				});
				assert.ok(savedXdev.saved, savedXdev.saved ? "" : savedXdev.error.message);
				const crossMarker = await readChainMarker(crossStateDir);
				assert.ok(
					typeof crossMarker?.worktreeListingDigest === "string" &&
						crossMarker.worktreeListingDigest.length === 64,
					"cross-device EXDEV staging failure must still record worktreeListingDigest",
				);
			}

			// 3. SDK mountController with freeze/thaw on an XFS reflink folder must still record worktreeListingDigest.
			const sdkEnv = await makeXfsChain("atomic-save-skip-walk-sdk-ctrl-");
			const builtIn = resolveMountController({});
			const sdkController = {
				mount: builtIn.mount.bind(builtIn),
				unmount: builtIn.unmount.bind(builtIn),
				isMounted: builtIn.isMounted!.bind(builtIn),
				freeze: builtIn.freeze!.bind(builtIn),
				thaw: builtIn.thaw!.bind(builtIn),
			};
			writeFileSync(join(sdkEnv.mountA, "sdk-edit.txt"), "sdk-controller\n");
			const savedSdk = await saveSnapshot({
				cwd: sdkEnv.mountA,
				chain: sdkEnv.common.chain,
				snapshots: { ...sdkEnv.snapshots, mountController: sdkController },
				agentDir: sdkEnv.agentDir,
				env: {},
			});
			assert.ok(savedSdk.saved, savedSdk.saved ? "" : savedSdk.error.message);
			const { stateDir: sdkStateDir } = await resolveWorktreeStateDir(sdkEnv.snapshots.imageDir, sdkEnv.mountA);
			const sdkMarker = await readChainMarker(sdkStateDir);
			assert.ok(
				typeof sdkMarker?.worktreeListingDigest === "string" && sdkMarker.worktreeListingDigest.length === 64,
				"SDK mountController with freeze/thaw must still record worktreeListingDigest",
			);
		}, 180_000);
	},
);
