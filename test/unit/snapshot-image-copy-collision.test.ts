import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";

/** Every temporary name the copy picks is this one, so a test can put a file there first. */
const FIXED_ID = "00000000-0000-4000-8000-000000000000";

vi.mock("node:crypto", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:crypto")>()),
	randomUUID: () => FIXED_ID,
}));

const { cloneImageReflinkOrCopy } = await import("../../packages/coding-agent/src/core/snapshots/image-platform.js");
const { tempOwnerName } = await import("../../packages/coding-agent/src/core/snapshots/markers.js");

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("copying a worktree image under a name another file already has", () => {
	test("fails and leaves that file as it was", async () => {
		const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "atomic-copy-collision-")));
		tempDirs.push(dir);
		const source = join(dir, "worktree.img");
		writeFileSync(source, Buffer.alloc(8192, 7));
		const taken = join(dir, `.atomic-clone-${await tempOwnerName()}-${FIXED_ID}.tmp`);
		writeFileSync(taken, "not this copy's file");

		await assert.rejects(cloneImageReflinkOrCopy(source, join(dir, "copy.img")), (error: unknown) => {
			assert.equal((error as NodeJS.ErrnoException).code, "EEXIST");
			return true;
		});

		assert.equal(readFileSync(taken, "utf8"), "not this copy's file");
		assert.equal(existsSync(join(dir, "copy.img")), false);
		assert.deepEqual(readdirSync(dir).sort(), [
			`.atomic-clone-${await tempOwnerName()}-${FIXED_ID}.tmp`,
			"worktree.img",
		]);
	});
});
