import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	initSnapshotWorktree,
	listSnapshotGenerations,
	prepareSnapshotBase,
	restoreSnapshot,
	SnapshotError,
	saveSnapshot,
} from "@bastani/atomic";
import { afterEach, describe, test, vi } from "vitest";
import { detachedImageShowsListing } from "../../packages/coding-agent/src/core/snapshots/detached-image.js";
import { readBackingFileStamp } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import { readChainMarker, tempOwnerName } from "../../packages/coding-agent/src/core/snapshots/markers.js";

/**
 * Runs right after a release save has read the mounted worktree's files (and, here, found them unchanged), as a
 * program that writes just before the release detaches the worktree.
 */
const hooks = vi.hoisted(() => ({ afterFilesLooked: undefined as ((folder: string) => void) | undefined }));

vi.mock("../../packages/coding-agent/src/core/snapshots/worktree-changes.js", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/worktree-changes.js")>();
	return {
		...real,
		readListingAt: async (...args: Parameters<typeof real.readListingAt>) => {
			const listing = await real.readListingAt(...args);
			hooks.afterFilesLooked?.(args[0]);
			return listing;
		},
	};
});

/** A loopback XFS folder with `sudo -n` and `mkfs.xfs`, as the Linux snapshot job sets up; otherwise these don't run. */
const xfsRoot = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
const canMount =
	process.platform === "linux" &&
	xfsRoot !== undefined &&
	spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0 &&
	spawnSync("which", ["mkfs.xfs"], { stdio: "ignore" }).status === 0;

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
	hooks.afterFilesLooked = undefined;
	while (cleanups.length > 0) await cleanups.pop()!();
});

/** A real worktree saved once at generation 1 by a release that keeps it mounted, which records its files. */
async function savedWorktree() {
	const root = mkdtempSync(join(xfsRoot!, "atomic-idle-release-"));
	const agentDir = join(root, "agent");
	const storeDir = join(root, "store");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(storeDir, { recursive: true });
	const snapshots = {
		on: true,
		storage: pathToFileURL(storeDir).toString(),
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		imageSizeBytes: 512 * 1024 * 1024,
		compression: "none" as const,
	};
	const cwd = join(root, "work");
	const elsewhere = join(root, "elsewhere");
	cleanups.push(() => {
		for (const folder of [elsewhere, cwd]) spawnSync("sudo", ["-n", "umount", folder], { stdio: "ignore" });
		rmSync(root, { recursive: true, force: true });
	});
	const env = {};
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: snapshots.imageSizeBytes,
		envHash: "sha256:idle-release-linux-test",
		snapshots,
		agentDir,
		env,
	});
	await initSnapshotWorktree({ cwd, baseId: prepared.base.baseId, chain: "doc", snapshots, agentDir, env });
	writeFileSync(join(cwd, "a.txt"), "first");
	const first = await saveSnapshot({
		cwd,
		chain: "doc",
		reason: "release",
		keepMounted: true,
		snapshots,
		agentDir,
		env,
	});
	assert.equal(first.saved && first.generation, 1, first.saved ? "" : first.error.message);
	const imagePath = () => {
		const folder = readdirSync(snapshots.imageDir).find((name) => name.startsWith("wt-"));
		assert.ok(folder, "the worktree's state folder");
		const image = readdirSync(join(snapshots.imageDir, folder)).find((name) => name.endsWith(".img"));
		assert.ok(image, "the worktree's image");
		return join(snapshots.imageDir, folder, image);
	};
	return {
		root,
		imagePath,
		cwd,
		release: () => saveSnapshot({ cwd, chain: "doc", reason: "release", snapshots, agentDir, env }),
		mountAgain: () => restoreSnapshot({ cwd, chain: "doc", snapshots, agentDir, env }),
		restoreElsewhere: () => restoreSnapshot({ cwd: elsewhere, chain: "doc", snapshots, agentDir, env }),
		elsewhere,
		generations: async () =>
			(await listSnapshotGenerations({ chain: "doc", snapshots, agentDir, env })).generations.map(
				(generation) => generation.generation,
			),
	};
}

const isMountPoint = (folder: string) => spawnSync("mountpoint", ["-q", folder]).status === 0;
/** Read-only checks of a detached image still mounted (each mounts it at a private `atomic-image-check-*` folder). */
const checksLeftMounted = (root: string) =>
	readFileSync("/proc/self/mountinfo", "utf8")
		.split("\n")
		.filter((line) => line.includes(root) && line.includes("atomic-image-check-"));

describe.runIf(canMount)("a Linux release save", () => {
	test("of a worktree nobody changed detaches it and makes no new generation, four times in a row", async () => {
		const w = await savedWorktree();

		for (let release = 1; release <= 4; release++) {
			const released = await w.release();
			assert.equal(released.saved, true, released.saved ? "" : released.error.message);
			assert.equal(released.saved && released.unchanged, true, `release ${release}`);
			assert.equal(released.saved && released.uploadedBytes, 0, `release ${release}`);
			assert.equal(isMountPoint(w.cwd), false, `release ${release} detaches the worktree`);
			assert.deepEqual(checksLeftMounted(w.root), [], `release ${release} leaves no read-only check mounted`);
			await w.mountAgain();
		}
		assert.deepEqual(await w.generations(), [1]);

		writeFileSync(join(w.cwd, "b.txt"), "changed");
		const changed = await w.release();
		assert.equal(changed.saved && changed.unchanged, false, changed.saved ? "" : changed.error.message);
		assert.deepEqual(await w.generations(), [1, 2]);
		await w.restoreElsewhere();
		assert.equal(readFileSync(join(w.elsewhere, "b.txt"), "utf8"), "changed");
	}, 120_000);

	test("after a release that saved a change and a restore that mounts the worktree again, makes no new generation", async () => {
		const w = await savedWorktree();
		writeFileSync(join(w.cwd, "c.txt"), "changed");
		const changed = await w.release();
		assert.equal(changed.saved && changed.generation, 2, changed.saved ? "" : changed.error.message);
		assert.equal((await w.mountAgain()).status, "current");

		const released = await w.release();

		assert.equal(released.saved && released.unchanged, true, released.saved ? "" : released.error.message);
		assert.deepEqual(await w.generations(), [1, 2]);
	}, 120_000);

	test("keeps a write that lands after its files were looked at but before the detach", async () => {
		const w = await savedWorktree();
		hooks.afterFilesLooked = (folder) => {
			if (folder !== w.cwd) return;
			hooks.afterFilesLooked = undefined;
			writeFileSync(join(w.cwd, "late.txt"), "late");
		};

		const released = await w.release();

		assert.equal(released.saved && released.unchanged, false, released.saved ? "" : released.error.message);
		assert.deepEqual(await w.generations(), [1, 2]);
		assert.deepEqual(checksLeftMounted(w.root), []);
		await w.restoreElsewhere();
		assert.equal(readFileSync(join(w.elsewhere, "late.txt"), "utf8"), "late");
	}, 120_000);

	test("doesn't take the files of another image that the read-only check's mount opened by the same name", async () => {
		const w = await savedWorktree();
		// A copy of the image as it was released unchanged: it shows the recorded files.
		const idle = await w.release();
		assert.equal(idle.saved && idle.unchanged, true, idle.saved ? "" : idle.error.message);
		const image = w.imagePath();
		const copy = join(w.root, "copy.img");
		copyFileSync(image, copy);
		await w.mountAgain();
		// A write right after the release looked at the mounted files, and, around the check's own mount, the copy put
		// at the image's name and taken away again, so the name shows the image before and after the check.
		hooks.afterFilesLooked = (folder) => {
			if (folder !== w.cwd) return;
			hooks.afterFilesLooked = undefined;
			writeFileSync(join(w.cwd, "late.txt"), "late");
		};
		const realSudo = spawnSync("sh", ["-c", "command -v sudo"], { encoding: "utf8" }).stdout.trim();
		const bin = join(w.root, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "sudo"),
			[
				"#!/bin/sh",
				'case "$*" in *loop,ro,nouuid*)',
				`  mv "${image}" "${image}.aside" && mv "${copy}" "${image}"`,
				`  "${realSudo}" "$@"; status=$?`,
				`  mv "${image}" "${copy}" && mv "${image}.aside" "${image}"`,
				'  exit "$status" ;;',
				"esac",
				`exec "${realSudo}" "$@"`,
				"",
			].join("\n"),
		);
		chmodSync(join(bin, "sudo"), 0o755);
		const previousPath = process.env.PATH;
		process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
		let released: Awaited<ReturnType<typeof w.release>>;
		try {
			released = await w.release();
		} finally {
			process.env.PATH = previousPath;
		}

		assert.equal(released.saved && released.unchanged, false, released.saved ? "" : released.error.message);
		assert.deepEqual(await w.generations(), [1, 2]);
		assert.deepEqual(checksLeftMounted(w.root), []);
		await w.restoreElsewhere();
		assert.equal(readFileSync(join(w.elsewhere, "late.txt"), "utf8"), "late");
	}, 120_000);

	test("a mount of the image waits while a check of it is still mounted beside it, and reclaims a killed process's", async () => {
		const w = await savedWorktree();
		const idle = await w.release();
		assert.equal(idle.saved && idle.unchanged, true, idle.saved ? "" : idle.error.message);
		const image = w.imagePath();
		const tag = (await tempOwnerName()).split("-")[1]!;
		const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
		const mountCheck = (owner: number, name: string) => {
			const folder = join(dirname(image), `.atomic-image-check-${owner}-${tag}-${name}`);
			mkdirSync(folder);
			const mounted = spawnSync("sudo", ["-n", "mount", "-o", "loop,ro,nouuid", image, folder]);
			assert.equal(mounted.status, 0, String(mounted.stderr));
			return folder;
		};

		// A check of a running process (this one) still mounted: the mount is refused, and nothing is mounted.
		const live = mountCheck(process.pid, "live01");
		await assert.rejects(w.mountAgain(), (error: unknown) => {
			assert.ok(error instanceof SnapshotError);
			assert.equal(error.code, "busy");
			assert.match(error.message, /may still be mounted there/u);
			return true;
		});
		assert.equal(isMountPoint(w.cwd), false);
		spawnSync("sudo", ["-n", "umount", live]);
		rmSync(live, { recursive: true });

		// A check a killed process left: the mount detaches and removes it, then mounts the worktree.
		const left = mountCheck(exited, "dead01");
		assert.equal((await w.mountAgain()).status, "current");
		assert.equal(isMountPoint(w.cwd), true);
		assert.equal(existsSync(left), false, "the killed process's check is detached and removed");
		assert.deepEqual(checksLeftMounted(w.root), []);
	}, 120_000);

	test("never shows a detached image unchanged while its log still holds a write, and its next mount replays it", async () => {
		const w = await savedWorktree();
		// The recorded files, on the file system itself: a release unmounts the worktree cleanly, then it is mounted again.
		const idle = await w.release();
		assert.equal(idle.saved && idle.unchanged, true, idle.saved ? "" : idle.error.message);
		await w.mountAgain();
		const image = w.imagePath();
		const marker = await readChainMarker(dirname(image));
		assert.ok(marker?.worktreeListingDigest !== undefined, "the worktree's files are recorded");
		const file = await readBackingFileStamp(image);

		// A write that reaches the log but not the file system, then a crash: shut it down and detach it.
		const late = openSync(join(w.cwd, "late.txt"), "w");
		writeSync(late, "late");
		fsyncSync(late);
		closeSync(late);
		// `shutdown -f` writes the log first and then nothing more, so the new file is in the log only.
		for (const command of [
			["xfs_io", "-x", "-c", "shutdown -f", w.cwd],
			["umount", w.cwd],
		]) {
			const ran = spawnSync("sudo", ["-n", ...command], { encoding: "utf8" });
			assert.equal(ran.status, 0, `${command.join(" ")}: ${ran.stderr}`);
		}
		// The kernel releases the worktree's loop device in the background after the unmount.
		const deadline = Date.now() + 10_000;
		while (spawnSync("losetup", ["-j", image], { encoding: "utf8" }).stdout.trim() !== "" && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		assert.equal(spawnSync("losetup", ["-j", image], { encoding: "utf8" }).stdout.trim(), "");

		// Read without replaying the log, the image would show the recorded files: the check must not take that view.
		assert.equal(
			await detachedImageShowsListing(image, "xfs-raw", marker.worktreeListingDigest, file, undefined),
			undefined,
		);
		assert.deepEqual(checksLeftMounted(w.root), []);
		await w.mountAgain();
		assert.equal(readFileSync(join(w.cwd, "late.txt"), "utf8"), "late");
	}, 120_000);
});
