import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";

/** While set, the file system under this folder reports this many bytes free. */
const disk = vi.hoisted(() => ({ folder: undefined as string | undefined, freeBytes: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const statfs = (async (...args: Parameters<typeof actual.statfs>) => {
		const real = await actual.statfs(...args);
		if (disk.folder === undefined || !String(args[0]).startsWith(disk.folder)) return real;
		return { ...real, bavail: Math.floor(disk.freeBytes / Number(real.bsize)) };
	}) as typeof actual.statfs;
	return { ...actual, default: { ...actual, statfs }, statfs };
});

const { assertSaveRoom, mergedDiffRoom } = await import(
	"../../packages/coding-agent/src/core/snapshots/image-platform.ts"
);

const MIB = 1024 * 1024;

describe("a save on macOS or Windows checks for room before it detaches the worktree", () => {
	const dirs: string[] = [];
	afterEach(() => {
		disk.folder = undefined;
		while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
	});

	function imageWith(usedBytes: number): string {
		const folder = mkdtempSync(join(tmpdir(), "atomic-save-room-"));
		dirs.push(folder);
		const imagePath = join(folder, "worktree.vhdx");
		writeFileSync(imagePath, Buffer.alloc(usedBytes, 1));
		return imagePath;
	}

	for (const platform of ["darwin", "win32"] as const) {
		it(`${platform}: refuses with no-space, naming what it needs and what is free, when the disk is short`, async () => {
			const imagePath = imageWith(8 * MIB);
			disk.folder = join(imagePath, "..");
			disk.freeBytes = 512 * MIB;
			await assert.rejects(assertSaveRoom(imagePath, 4 * 1024 * MIB, platform), (error: unknown) => {
				assert.ok(error instanceof Error && "code" in error);
				assert.equal(error.code, "no-space");
				assert.match(
					error.message,
					/^Not enough free disk space to save the worktree image ".*worktree\.vhdx": a save needs 1\.0 GiB free in ".*" \(what it may write, up to the image's used size and snapshots\.maxDiffBytes, plus 1 GiB spare\), and 512 MiB is free\. Nothing was saved or detached\./u,
				);
				return true;
			});
		});

		it(`${platform}: goes ahead when the disk has room for what the save may write plus the spare`, async () => {
			const imagePath = imageWith(8 * MIB);
			disk.folder = join(imagePath, "..");
			disk.freeBytes = 2048 * MIB;
			await assertSaveRoom(imagePath, 4 * 1024 * MIB, platform);
		});
	}

	it("counts no more than snapshots.maxDiffBytes of the image, since a larger diff is refused anyway", async () => {
		const imagePath = imageWith(64 * MIB);
		disk.folder = join(imagePath, "..");
		disk.freeBytes = 1024 * MIB + 16 * MIB;
		assert.equal(await assertSaveRoom(imagePath, 8 * MIB, "darwin"), 8 * MIB, "what it measured the save may write");
		await assert.rejects(assertSaveRoom(imagePath, 64 * MIB, "darwin"), /no-space|Not enough free disk space/u);
	});

	it("leaves Linux to its own checks", async () => {
		const imagePath = imageWith(8 * MIB);
		disk.folder = join(imagePath, "..");
		disk.freeBytes = 0;
		await assertSaveRoom(imagePath, 4 * 1024 * MIB, "linux");
	});
});

describe("a merged diff stays within the room a save measured and the room on the disk it's written to", () => {
	const dirs: string[] = [];
	afterEach(() => {
		disk.folder = undefined;
		while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
	});

	function scratchFolder(freeBytes: number): string {
		const folder = mkdtempSync(join(tmpdir(), "atomic-merge-room-"));
		dirs.push(folder);
		disk.folder = folder;
		disk.freeBytes = freeBytes;
		return folder;
	}

	it("grows no larger than the save's room check measured, however much the disk has", async () => {
		assert.equal(await mergedDiffRoom(scratchFolder(64 * 1024 * MIB), 8 * MIB), 8 * MIB);
	});

	it("leaves the 1 GiB spare free on the disk it's written to", async () => {
		assert.equal(await mergedDiffRoom(scratchFolder(1024 * MIB + 3 * MIB), 8 * MIB), 3 * MIB);
	});

	it("isn't merged at all when that disk has no more than the spare", async () => {
		assert.equal(await mergedDiffRoom(scratchFolder(1024 * MIB), 8 * MIB), undefined);
	});
});
