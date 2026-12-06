import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	readChainMarker,
	type WorktreeChainMarker,
	worktreeStateDir,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

/**
 * On Linux, Atomic trusts a snapshot state folder's permission bits and POSIX access control lists only where this
 * machine's kernel enforces exactly those: on a network or userspace file system the server or daemon decides who can
 * rename or replace a folder. The file system type each folder reports is replaced here to put a folder on one.
 */

const fileSystemTypes = vi.hoisted(() => new Map<string, number>());

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		statfs: async (path: Parameters<typeof actual.statfs>[0]) => {
			const real = await actual.statfs(path);
			const type = fileSystemTypes.get(String(path));
			return type === undefined ? real : { ...real, type };
		},
	};
});

const NFS = 0x6969;
const FUSE = 0x65735546;
const ZFS = 0x2fc12fc1;
const UNKNOWN = 0x12345678;
const WORKTREE_ID = "wt-0123456789abcdef01234567";

const roots: string[] = [];
afterEach(() => {
	fileSystemTypes.clear();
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
	assert.ok(error.message.includes("Set snapshots.imageDir to a folder on a local disk"), error.message);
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
