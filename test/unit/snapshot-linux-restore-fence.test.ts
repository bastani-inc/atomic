/**
 * Restores with Atomic's built-in Linux mount controller, on a loopback XFS folder (`ATOMIC_BLOCKDIFF_XFS_DIR`) with
 * passwordless sudo, as the blockdiff-xfs CI lane runs them. Unmounting an XFS worktree writes to its image, so the
 * image's stamp alone can't say the worktree is untouched there; the files can, read under a read-only remount:
 * - a restore that fails after mounting puts the previous image back and counts it clean again, because its files
 *   showed it untouched when it was unmounted;
 * - a restore that fails after mounting and can't detach the restored worktree, because something holds it open,
 *   leaves that worktree writable;
 * - a worktree that already holds the head and recorded no listing to compare its files with is left as it is: an
 *   explicit restore without force answers that it is current;
 * - a restore of a newer generation into a worktree with unsaved changes refuses them as a chain conflict, also when
 *   the snapshot settings come from the settings file rather than the call.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

const cleanups: (() => void)[] = [];

afterEach(() => {
	while (cleanups.length > 0) {
		try {
			cleanups.pop()!();
		} catch {}
	}
});

function unmount(mountPoint: string): void {
	const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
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
	test("that fails after mounting puts the previous image back and counts it clean when its files were untouched", async () => {
		const at = await mountedWorktree("rollback");
		writeFileSync(join(at.worktree, "package.json"), '{ "generation": 1 }\n');
		await at.save();
		writeFileSync(join(at.worktree, "package.json"), '{ "generation": 2 }\n');
		await at.save();
		const before = await readChainMarker(at.stateDir);

		// Rolling back to generation 1 publishes it as generation 3 after mounting it; a head folder nothing can write
		// makes that publish fail after the mount succeeded.
		const heads = join(at.root, "store", "heads");
		let lockedHeads = false;
		try {
			const outcome = await restoreSnapshot({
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
		assert.equal(readFileSync(join(at.worktree, "package.json"), "utf8"), '{ "generation": 2 }\n');
		assert.equal(await readRestoreMarker(at.stateDir), undefined);
		const after = await readChainMarker(at.stateDir);
		assert.equal(after?.generation, 2);
		// Unmounting rewrote the image, so only its files, read under the read-only remount, showed it clean.
		assert.notDeepEqual(after?.imageStamp, before?.imageStamp, "the image put back is marked clean again");
	}, 300_000);

	test("that fails after mounting and can't detach the worktree it restored leaves that worktree writable", async () => {
		const at = await mountedWorktree("busy");
		writeFileSync(join(at.worktree, "package.json"), '{ "generation": 1 }\n');
		await at.save();
		writeFileSync(join(at.worktree, "package.json"), '{ "generation": 2 }\n');
		await at.save();
		const mountedDevice = () => statSync(at.worktree).dev;
		const folderDevice = statSync(join(at.worktree, "..")).dev;

		// Once the restored image is mounted, a process works in it, so the rollback after the failed publish can't
		// detach it.
		const heads = join(at.root, "store", "heads");
		let holder: ReturnType<typeof spawn> | undefined;
		cleanups.push(() => holder?.kill("SIGKILL"));
		try {
			const outcome = await restoreSnapshot({
				cwd: at.worktree,
				chain: at.chain,
				generation: 1,
				snapshots: at.snapshots,
				agentDir: at.agentDir,
				env: {},
				onProgress: (progress) => {
					if (progress.phase !== "mount" || holder !== undefined) return;
					chmodSync(heads, 0o555);
					holder = spawn(
						"sh",
						[
							"-c",
							`while [ ! -e "${at.worktree}/package.json" ]; do sleep 0.01; done; cd "${at.worktree}" && exec sleep 60`,
						],
						{ stdio: "ignore" },
					);
				},
			}).catch((error: unknown) => ({ status: "threw" as const, error }));
			assert.notEqual(outcome.status, "restored");
		} finally {
			chmodSync(heads, 0o755);
		}
		assert.ok(holder !== undefined);
		assert.notEqual(mountedDevice(), folderDevice, "the restored worktree is still mounted");
		writeFileSync(join(at.worktree, "after-the-failed-restore.txt"), "still writable\n");
		holder.kill("SIGKILL");
	}, 300_000);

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

	test("into a worktree that holds the head and recorded no listing answers that it is current", async () => {
		const at = await mountedWorktree("no-listing");
		writeFileSync(join(at.worktree, "package.json"), '{ "saved": true }\n');
		await at.save();
		// As an earlier build left it: a marker of the head without the worktree's listing.
		const marker = await readChainMarker(at.stateDir);
		assert.ok(marker?.worktreeListingDigest !== undefined);
		const { worktreeListingDigest: _listing, ...withoutListing } = marker;
		await writeChainMarker(at.stateDir, withoutListing);
		writeFileSync(join(at.worktree, "package.json"), '{ "saved": true, "edited": true }\n');

		const outcome = await restoreSnapshot({
			cwd: at.worktree,
			chain: at.chain,
			snapshots: at.snapshots,
			agentDir: at.agentDir,
			env: {},
		});
		assert.equal(outcome.status, "current", JSON.stringify(outcome));
		assert.equal(readFileSync(join(at.worktree, "package.json"), "utf8"), '{ "saved": true, "edited": true }\n');
	}, 300_000);
});
