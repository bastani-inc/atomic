import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { sweepStaleWorktreeFolders, tempOwnerTag } from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A private temporary folder holding an image folder, a worktree-named link to `victim`, and a stale entry in each. */
async function layout(imageMode: number) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "atomic-sweep-")));
	tempDirs.push(base);
	const images = join(base, "images");
	mkdirSync(images, { mode: 0o700 });
	chmodSync(images, imageMode);
	const victim = join(base, "victim");
	mkdirSync(victim, { mode: 0o700 });
	// A process ID no live process has: the sweep removes entries of dead processes only.
	const name = `.atomic-clone-4194000-${await tempOwnerTag()}-x`;
	writeFileSync(join(victim, name), "yours");
	symlinkSync(victim, join(images, "wt-0123456789abcdef01234567"));
	const own = join(images, "wt-89abcdef0123456789abcdef");
	mkdirSync(own, { mode: 0o700 });
	writeFileSync(join(own, name), "stale");
	return { images, behindLink: join(victim, name), ownStale: join(own, name) };
}

describe.skipIf(process.platform === "win32")("sweeping stale temporary files in the image folder", () => {
	test("an image folder other accounts can write is refused before anything in it is swept", async () => {
		const { images, behindLink, ownStale } = await layout(0o1777);
		const error = await sweepStaleWorktreeFolders(images).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof SnapshotError, String(error));
		assert.equal(error.code, "state-folder-not-private");
		assert.ok(existsSync(behindLink), "a file behind a worktree-named link was removed");
		assert.ok(existsSync(ownStale));
	});

	test("a worktree-named link in a private image folder is skipped, and the worktree folders are still swept", async () => {
		const { images, behindLink, ownStale } = await layout(0o700);
		await sweepStaleWorktreeFolders(images);
		assert.ok(existsSync(behindLink), "a file behind a worktree-named link was removed");
		assert.ok(!existsSync(ownStale), "a stale entry in a worktree folder was kept");
	});

	test.skipIf(process.getuid?.() === 0)(
		"an image folder Atomic may pass through but not list is left as it is, without an error",
		async () => {
			const { images, ownStale } = await layout(0o700);
			chmodSync(images, 0o300);
			try {
				await sweepStaleWorktreeFolders(images);
			} finally {
				chmodSync(images, 0o700);
			}
			assert.ok(existsSync(ownStale));
		},
	);
});
