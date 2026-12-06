import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";

/** Every random name a save picks is this one, so a test can take a checkpoint's name first. */
const FIXED_ID = "00000000-0000-4000-8000-000000000000";

vi.mock("node:crypto", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:crypto")>()),
	randomUUID: () => FIXED_ID,
}));

const { probeQuickImageCopy, withQuiescedImage } = await import(
	"../../packages/coding-agent/src/core/snapshots/image-platform.js"
);
const { tempOwnerName } = await import("../../packages/coding-agent/src/core/snapshots/markers.js");
const { SnapshotError } = await import("../../packages/coding-agent/src/core/snapshots/index.js");

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("a checkpoint copy whose name another file took", () => {
	test("is refused, the save reports it, and the other file is left as it was", async () => {
		const dir = realpathSync.native(
			mkdtempSync(join(process.env.ATOMIC_BLOCKDIFF_XFS_DIR ?? tmpdir(), "atomic-checkpoint-taken-")),
		);
		tempDirs.push(dir);
		if (!(await probeQuickImageCopy(dir)).supported) return;
		const imagePath = join(dir, "worktree.img");
		writeFileSync(imagePath, Buffer.alloc(4096, 1));
		const mountPoint = join(dir, "mnt");
		mkdirSync(mountPoint);
		const taken = join(dir, `.atomic-checkpoint-${await tempOwnerName()}-${FIXED_ID}.img`);
		writeFileSync(taken, "someone else's file");
		const calls: string[] = [];

		await assert.rejects(
			withQuiescedImage(
				{
					mount: async () => {},
					unmount: async () => {},
					freeze: async () => {
						calls.push("freeze");
					},
					thaw: async () => {
						calls.push("thaw");
					},
				},
				{ imagePath, mountPoint, format: "xfs-raw", chain: "c", generation: 1, baseId: "b" },
				{ releaseMount: false, keepMountedAfterSave: true },
				async () => {
					calls.push("diff");
				},
			),
			(error: unknown) => error instanceof SnapshotError && /left as it is/u.test(error.message),
		);

		assert.equal(readFileSync(taken, "utf8"), "someone else's file");
		assert.deepEqual(calls, ["freeze", "thaw"]);
	});
});
