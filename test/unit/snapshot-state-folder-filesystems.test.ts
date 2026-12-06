import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	readChainMarker,
	readMountsIndex,
	readRestoreMarker,
	registerMountBinding,
	type WorktreeChainMarker,
	worktreeStateDir,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

/**
 * Atomic trusts a snapshot state folder's permissions only on a local disk whose file system keeps the permissions it
 * checks: on a network share or a userspace file system the server or daemon decides who can rename or replace a
 * folder. On Linux the file system type each folder reports is replaced here to put a folder on one; macOS mounts a
 * FAT disk image; Windows uses a network share path.
 */

const fileSystemTypes = vi.hoisted(() => new Map<string, number>());
/** Folders whose next lstat reports them missing, as if another process had not created them yet. */
const missingOnce = vi.hoisted(() => new Set<string>());

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		lstat: (async (path: Parameters<typeof actual.lstat>[0], options?: Parameters<typeof actual.lstat>[1]) => {
			if (missingOnce.delete(String(path))) {
				throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${String(path)}'`), {
					code: "ENOENT",
				});
			}
			return actual.lstat(path, options);
		}) as typeof actual.lstat,
		statfs: async (path: Parameters<typeof actual.statfs>[0]) => {
			const real = await actual.statfs(path);
			const type = fileSystemTypes.get(String(path));
			return type === undefined ? real : { ...real, type };
		},
	};
});

const NFS = 0x6969;
const FUSE = 0x65735546;
const OVERLAYFS = 0x794c7630;
const ZFS = 0x2fc12fc1;
const UNKNOWN = 0x12345678;
const ECRYPTFS = 0xf15f;
const WORKTREE_ID = "wt-0123456789abcdef01234567";

const roots: string[] = [];
const mounts: string[] = [];
afterEach(() => {
	fileSystemTypes.clear();
	missingOnce.clear();
	for (const mount of mounts.splice(0)) execFileSync("hdiutil", ["detach", mount, "-force"], { stdio: "ignore" });
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
	const dir = mkdtempSync(join(tmpdir(), "snap-fs-"));
	roots.push(dir);
	return dir;
}

function marker(imageDir: string): WorktreeChainMarker {
	return {
		version: 2,
		worktreeId: WORKTREE_ID,
		chain: "c1",
		generation: 0,
		snapshotId: "",
		manifestSha256: "",
		baseId: "base-0123456789abcdef0123456789abcdef",
		baseRawSha256: "a".repeat(64),
		imagePath: join(imageDir, WORKTREE_ID, "worktree.img"),
		mountPoint: join(imageDir, "mnt"),
		imageFormat: "xfs-raw",
		imageBytes: 32 * 1024 * 1024,
		updatedAt: "2026-12-05T12:00:00.000Z",
	};
}

async function refusalFrom(work: Promise<unknown>, folder: string): Promise<string> {
	const error = await work.then(
		() => undefined,
		(caught: unknown) => caught,
	);
	assert.ok(error instanceof SnapshotError, String(error));
	assert.equal(error.code, "state-folder-not-private", error.message);
	assert.ok(error.message.includes(`"${folder}"`), error.message);
	assert.ok(
		error.message.includes(
			"Set snapshots.imageDir to a folder on a local disk; snapshot storage (file://, s3://, …) can still live on a network share.",
		),
		error.message,
	);
	return error.message;
}

describe.skipIf(process.platform !== "linux")("snapshot state folders on Linux file systems", () => {
	test("a state folder on an NFS file system is refused, naming the file system", async () => {
		const imageDir = join(tempRoot(), "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		fileSystemTypes.set(stateDir, NFS);
		const message = await refusalFrom(readChainMarker(stateDir), stateDir);
		assert.match(message, /because it is on an NFS file system/u);
	});

	test("a folder above on a FUSE file system is refused before anything is created in it", async () => {
		const shared = join(tempRoot(), "shared");
		mkdirSync(shared, { mode: 0o700 });
		fileSystemTypes.set(shared, FUSE);
		const imageDir = join(shared, "images");
		const message = await refusalFrom(
			writeChainMarker(worktreeStateDir(imageDir, WORKTREE_ID), marker(imageDir)),
			shared,
		);
		assert.match(message, /above it is on a FUSE file system/u);
		assert.deepEqual(readdirSync(shared), []);
	});

	test("a private state folder on overlayfs, as in a container, is accepted on its owner and permissions", async () => {
		const imageDir = join(tempRoot(), "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		for (const folder of [imageDir, stateDir, dirname(imageDir)]) fileSystemTypes.set(folder, OVERLAYFS);
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
		chmodSync(stateDir, 0o777);
		const message = await readChainMarker(stateDir).then(
			() => "",
			(caught: unknown) => (caught as Error).message,
		);
		assert.match(message, /other accounts can write it \(mode 0777\)/u);
	});

	test("a folder on eCryptfs is refused, naming eCryptfs", async () => {
		const imageDir = join(tempRoot(), "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		fileSystemTypes.set(stateDir, ECRYPTFS);
		const message = await refusalFrom(readChainMarker(stateDir), stateDir);
		assert.match(message, /because it is on an eCryptfs file system/u);
	});

	test("a file system Atomic doesn't know to be a local disk is refused, giving its type", async () => {
		const imageDir = join(tempRoot(), "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		fileSystemTypes.set(imageDir, UNKNOWN);
		const message = await refusalFrom(readChainMarker(stateDir), imageDir);
		assert.match(message, /type 0x12345678/u);
	});

	test("ZFS, whose Linux builds keep only POSIX access control lists, is accepted", async () => {
		const imageDir = join(tempRoot(), "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		fileSystemTypes.set(imageDir, ZFS);
		fileSystemTypes.set(stateDir, ZFS);
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
	});
});

test.skipIf(process.platform !== "darwin")(
	"on macOS, a folder above on a file system without the permissions Atomic checks (FAT) is refused before anything is created",
	async () => {
		const root = tempRoot();
		const image = join(root, "fat.dmg");
		execFileSync("hdiutil", ["create", "-size", "32m", "-fs", "MS-DOS", "-volname", "ATOMICFAT", image], {
			stdio: ["ignore", "ignore", "pipe"],
		});
		const mount = join(root, "mnt");
		mkdirSync(mount);
		execFileSync("hdiutil", ["attach", "-nobrowse", "-mountpoint", mount, image], {
			stdio: ["ignore", "ignore", "pipe"],
		});
		mounts.push(mount);
		const imageDir = join(mount, "images");
		const message = await refusalFrom(
			writeChainMarker(worktreeStateDir(imageDir, WORKTREE_ID), marker(imageDir)),
			mount,
		);
		assert.match(message, /above it is on a file system that doesn't keep the permissions Atomic checks \(msdos\)/u);
		assert.ok(!readdirSync(mount).includes("images"), "a folder was created on the refused file system");
	},
);

test.skipIf(process.platform !== "win32")(
	"on Windows, a state folder on a network share is refused before Atomic opens anything there",
	async () => {
		const imageDir = "\\\\atomic-test.invalid\\share\\images";
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		const message = await refusalFrom(writeChainMarker(stateDir, marker(imageDir)), stateDir);
		assert.match(message, /because it is on a network share/u);
		assert.match(await refusalFrom(readChainMarker(stateDir), imageDir), /because it is on a network share/u);
	},
);

test.skipIf(process.platform === "win32")(
	"a marker in a state folder that appears after Atomic found it missing is not read",
	async () => {
		const imageDir = join(tempRoot(), "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		await registerMountBinding(imageDir, join(imageDir, "mnt"), WORKTREE_ID);
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
		missingOnce.add(stateDir);
		assert.equal(await readChainMarker(stateDir), undefined);
		missingOnce.add(stateDir);
		assert.equal(await readRestoreMarker(stateDir), undefined);
		assert.notDeepEqual(await readMountsIndex(imageDir), {});
		missingOnce.add(imageDir);
		assert.deepEqual(await readMountsIndex(imageDir), {});
	},
);
