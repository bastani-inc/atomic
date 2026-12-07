/**
 * Restores with Atomic's built-in Linux mount controller, on a loopback XFS folder (`ATOMIC_BLOCKDIFF_XFS_DIR`) with
 * passwordless sudo, as the blockdiff-xfs CI lane runs them. Built-in Linux compares the worktree image against its
 * checkpoint copy before unmounting rather than trusting file timestamps or a Linux file listing:
 * - a restore that fails after mounting keeps both the newly mounted image and the previous image on disk with
 *   `restore.json` naming both (never trusting a Linux file listing to unlink the newly mounted image);
 * - a restore that fails after mounting and can't detach the restored worktree, because a file in it is held open,
 *   leaves that worktree writable, with the restored generation in it and its record kept for a later run;
 * - a restore through a mount controller the caller passes that fails after mounting keeps the restored image;
 * - a worktree that already holds the head and recorded no listing to compare its files with is left as it is: an
 *   explicit restore without force answers that it is current;
 * - a restore of a newer generation into a worktree with unsaved changes refuses them as a chain conflict, also when
 *   the snapshot settings come from the settings file rather than the call.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	initSnapshotWorktree,
	prepareSnapshotBase,
	restoreSnapshot,
	SnapshotError,
	saveSnapshot,
} from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import { createDefaultMountController } from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	readChainMarker,
	readRestoreMarker,
	resolveWorktreeStateDir,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";

const xfsRoot = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
const canSudo =
	(typeof process.getuid === "function" && process.getuid() === 0) ||
	spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0;
const hasXfsTools =
	spawnSync("which", ["mkfs.xfs"], { stdio: "ignore" }).status === 0 &&
	spawnSync("which", ["fsfreeze"], { stdio: "ignore" }).status === 0;
const runsHere = process.platform === "linux" && xfsRoot !== undefined && canSudo && hasXfsTools;
const asRoot = typeof process.getuid === "function" && process.getuid() === 0;

const cleanups: (() => void)[] = [];

afterEach(() => {
	while (cleanups.length > 0) {
		try {
			cleanups.pop()!();
		} catch {}
	}
});

function unmount(mountPoint: string): void {
	spawnSync(asRoot ? "umount" : "sudo", asRoot ? [mountPoint] : ["-n", "umount", mountPoint], { stdio: "ignore" });
}

/** A base with one file, and a worktree of it mounted at `worktree`, on the XFS folder. */
async function mountedWorktree(name: string) {
	const root = mkdtempSync(join(xfsRoot!, `atomic-linux-fence-${name}-`));
	const worktree = join(root, "worktree");
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	cleanups.push(() => unmount(worktree));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const snapshots = {
		on: true,
		storage: pathToFileURL(join(root, "store")).toString(),
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		// The smallest image mkfs.xfs makes is about 300 MiB.
		imageSizeBytes: 512 * 1024 * 1024,
	};
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: snapshots.imageSizeBytes,
		setup: (mountPoint) => writeFileSync(join(mountPoint, "package.json"), '{ "base": true }\n'),
		snapshots,
		agentDir,
		env: {},
	});
	const chain = `fence-${name}`;
	await initSnapshotWorktree({ cwd: worktree, baseId: prepared.base.baseId, chain, snapshots, agentDir, env: {} });
	const save = async () => {
		const saved = await saveSnapshot({ cwd: worktree, chain, reason: "manual", snapshots, agentDir, env: {} });
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
	};
	const { stateDir } = await resolveWorktreeStateDir(snapshots.imageDir, worktree);
	return { root, worktree, chain, snapshots, agentDir, save, stateDir, prepared };
}

describe.runIf(runsHere)("a restore with the built-in Linux mount controller", () => {
	// A head folder nothing can write makes the publish fail, which needs a user other than root.
	test.skipIf(asRoot)(
		"that fails after mounting keeps both images and restore.json on Linux without trusting a file listing",
		async () => {
			const at = await mountedWorktree("rollback");
			writeFileSync(join(at.worktree, "package.json"), '{ "generation": 1 }\n');
			await at.save();
			writeFileSync(join(at.worktree, "package.json"), '{ "generation": 2 }\n');
			await at.save();
			const before = await readChainMarker(at.stateDir);
			assert.ok(before !== undefined);

			// Rolling back to generation 1 publishes it as generation 3 after mounting it; a head folder nothing can write
			// makes that publish fail after the mount succeeded.
			const heads = join(at.root, "store", "heads");
			let lockedHeads = false;
			let outcome: { readonly status: string; readonly error?: unknown };
			try {
				outcome = await restoreSnapshot({
					cwd: at.worktree,
					chain: at.chain,
					generation: 1,
					snapshots: at.snapshots,
					agentDir: at.agentDir,
					env: {},
					onProgress: (progress) => {
						if (progress.phase === "mount" && !lockedHeads) {
							chmodSync(heads, 0o555);
							lockedHeads = true;
						}
					},
				}).catch((error: unknown) => ({ status: "threw" as const, error }));
				assert.notEqual(outcome.status, "restored");
			} finally {
				chmodSync(heads, 0o755);
			}
			assert.equal(lockedHeads, true);
			// Built-in Linux has no idle checkpoint clone for the newly mounted image and never trusts a Linux listing:
			// both images and restore.json stay on disk and are named in the error.
			const record = await readRestoreMarker(at.stateDir);
			assert.ok(record?.backupImagePath !== undefined, "restore.json keeps naming the previous image");
			assert.ok(existsSync(before.imagePath), "the restored image stays at the target path");
			assert.ok(existsSync(record.backupImagePath), "the previous image stays aside");
			const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error ?? "");
			assert.ok(message.includes(`The restored image stays at "${before.imagePath}"`), message);
			assert.ok(message.includes(`your previous image is kept at "${record.backupImagePath}"`), message);
			assert.ok(
				message.includes(`Keep the one you want at "${before.imagePath}", delete the other, then retry.`),
				message,
			);
			const after = await readChainMarker(at.stateDir);
			assert.equal(after?.generation, 2);
		},
		300_000,
	);

	test.skipIf(asRoot)(
		"that fails after mounting and can't detach the worktree it restored, which a file held open keeps busy, leaves that worktree writable",
		async () => {
			const at = await mountedWorktree("busy");
			writeFileSync(join(at.worktree, "package.json"), '{ "generation": 1 }\n');
			await at.save();
			writeFileSync(join(at.worktree, "package.json"), '{ "generation": 2 }\n');
			await at.save();
			const folderDevice = statSync(join(at.worktree, "..")).dev;

			// Once the restored image is mounted, this process holds a file in it open, and only then makes the head folder
			// unwritable, so the publish that follows fails and the rollback after it can't detach the worktree. The restore
			// waits on files and storage between its mount and that publish, and the watch below runs at each of those waits.
			const heads = join(at.root, "store", "heads");
			let held: number | undefined;
			let watching = false;
			let watchError: unknown;
			// The watch ends with the restore, or after a minute without a mount, and never throws: what went wrong is
			// asserted below, and the cleanup never meets a watch still running.
			let watchEnded = false;
			const watchDeadline = Date.now() + 60_000;
			const holdOnceMounted = (): void => {
				if (watchEnded) return;
				try {
					if (statSync(at.worktree).dev !== folderDevice) {
						held = openSync(join(at.worktree, "package.json"), "r");
						chmodSync(heads, 0o555);
						return;
					}
				} catch (error) {
					watchError = error;
					return;
				}
				if (Date.now() < watchDeadline) setImmediate(holdOnceMounted);
			};
			cleanups.push(() => {
				watchEnded = true;
				if (held !== undefined) closeSync(held);
			});
			let outcome: { readonly status: string };
			try {
				outcome = await restoreSnapshot({
					cwd: at.worktree,
					chain: at.chain,
					generation: 1,
					snapshots: at.snapshots,
					agentDir: at.agentDir,
					env: {},
					onProgress: (progress) => {
						if (progress.phase !== "mount" || watching) return;
						watching = true;
						holdOnceMounted();
					},
				}).catch((error: unknown) => ({ status: "threw" as const, error }));
			} finally {
				watchEnded = true;
				chmodSync(heads, 0o755);
			}
			assert.equal(watchError, undefined);
			assert.notEqual(outcome.status, "restored");
			assert.ok(held !== undefined, "the restored worktree was held open before the restore ended");
			// The rollback couldn't detach the restored generation: it is still what the worktree shows, and the restore
			// record still names both images for a later run to finish.
			assert.notEqual(statSync(at.worktree).dev, folderDevice, "the restored worktree is still mounted");
			assert.equal(readFileSync(join(at.worktree, "package.json"), "utf8"), '{ "generation": 1 }\n');
			assert.notEqual(await readRestoreMarker(at.stateDir), undefined);
			writeFileSync(join(at.worktree, "after-the-failed-restore.txt"), "still writable\n");
		},
		300_000,
	);

	test("of a newer generation into a worktree with unsaved changes refuses them, configured by the settings file", async () => {
		const at = await mountedWorktree("settings");
		writeFileSync(join(at.worktree, "package.json"), '{ "from": "a" }\n');
		await at.save();
		const other = join(at.root, "other");
		cleanups.push(() => unmount(other));
		const woke = await restoreSnapshot({
			cwd: other,
			chain: at.chain,
			snapshots: at.snapshots,
			agentDir: at.agentDir,
			env: {},
		});
		assert.equal(woke.status, "restored");
		writeFileSync(join(other, "package.json"), '{ "from": "b" }\n');
		const saved = await saveSnapshot({
			cwd: other,
			chain: at.chain,
			reason: "manual",
			snapshots: at.snapshots,
			agentDir: at.agentDir,
			env: {},
		});
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		writeFileSync(join(at.worktree, "package.json"), '{ "unsaved": "a" }\n');
		// The same snapshot settings, given to Atomic by its settings file instead of the call.
		const { imageSizeBytes: _size, ...settings } = at.snapshots;
		writeFileSync(join(at.agentDir, "settings.json"), JSON.stringify({ snapshots: settings }));

		await assert.rejects(
			restoreSnapshot({ cwd: at.worktree, chain: at.chain, agentDir: at.agentDir, env: {} }),
			(error: unknown) => error instanceof SnapshotError && error.code === "chain-conflict",
		);
		assert.equal(readFileSync(join(at.worktree, "package.json"), "utf8"), '{ "unsaved": "a" }\n');
	}, 300_000);

	// A head folder nothing can write makes the publish fail, which needs a user other than root.
	test.skipIf(asRoot)(
		"through a mount controller the caller passes, that fails after mounting, keeps the restored image: only Atomic's own mount is fenced",
		async () => {
			const at = await mountedWorktree("explicit");
			writeFileSync(join(at.worktree, "package.json"), '{ "generation": 1 }\n');
			await at.save();
			writeFileSync(join(at.worktree, "package.json"), '{ "generation": 2 }\n');
			await at.save();
			const other = join(at.root, "other");
			cleanups.push(() => unmount(other));

			// The caller's controller is the built-in Linux one, mounting a loop device of the image, yet Atomic can't
			// know that: a rollback that can't vouch for the restored image by its stamp keeps it.
			const heads = join(at.root, "store", "heads");
			try {
				const outcome = await restoreSnapshot({
					cwd: other,
					chain: at.chain,
					generation: 1,
					snapshots: { ...at.snapshots, mountController: createDefaultMountController("linux") },
					agentDir: at.agentDir,
					env: {},
					onProgress: (progress) => {
						if (progress.phase === "mount") chmodSync(heads, 0o555);
					},
				}).catch((error: unknown) => ({ status: "threw" as const, error }));
				assert.notEqual(outcome.status, "restored");
			} finally {
				chmodSync(heads, 0o755);
			}
			const { stateDir } = await resolveWorktreeStateDir(at.snapshots.imageDir, other);
			const record = await readRestoreMarker(stateDir);
			const restoredImage = record?.targetImagePath;
			assert.ok(restoredImage !== undefined, "the restore record still names the restored image");
			assert.ok(existsSync(restoredImage), "the restored image is kept");
		},
		300_000,
	);

	test("into a worktree that holds the head with no listing uses the checkpoint proof and refuses over unsaved edits without --force", async () => {
		const at = await mountedWorktree("no-listing");
		writeFileSync(join(at.worktree, "package.json"), '{ "saved": true }\n');
		await at.save();
		// A marker of the head without the worktree's listing (as after a walk-free Linux wake):
		// built-in Linux uses the checkpoint copy, returning `current` only while unchanged and refusing once edited.
		const marker = await readChainMarker(at.stateDir);
		assert.ok(marker !== undefined);
		const { worktreeListingDigest: _listing, ...withoutListing } = marker;
		await writeChainMarker(at.stateDir, withoutListing);

		const clean = await restoreSnapshot({
			cwd: at.worktree,
			chain: at.chain,
			snapshots: at.snapshots,
			agentDir: at.agentDir,
			env: {},
		});
		assert.equal(clean.status, "current", JSON.stringify(clean));

		writeFileSync(join(at.worktree, "package.json"), '{ "saved": true, "edited": true }\n');
		await assert.rejects(
			restoreSnapshot({
				cwd: at.worktree,
				chain: at.chain,
				snapshots: at.snapshots,
				agentDir: at.agentDir,
				env: {},
			}),
			(err) => err instanceof Error && /unsaved changes/u.test(err.message),
		);
		assert.equal(readFileSync(join(at.worktree, "package.json"), "utf8"), '{ "saved": true, "edited": true }\n');
	}, 300_000);
});
