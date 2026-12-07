import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	sweepStaleImageTempFiles,
	sweepStalePidTempEntries,
	sweepStaleWorktreeFolders,
	tempOwnerTag,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";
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

	test("a copy folder a killed process left is removed only while it is private and holds nothing but its one copy", async () => {
		const base = realpathSync(mkdtempSync(join(tmpdir(), "atomic-sweep-copy-")));
		tempDirs.push(base);
		const images = join(base, "images");
		mkdirSync(images, { mode: 0o700 });
		// A process ID no live process has, and this account's owner tag: each entry below is a dead process's.
		const stale = `.atomic-clone-4194000-${await tempOwnerTag()}-`;
		const folder = (name: string, files: Record<string, string>) => {
			mkdirSync(join(images, name), { mode: 0o700 });
			for (const [file, content] of Object.entries(files)) writeFileSync(join(images, name, file), content);
			return name;
		};
		const onlyCopy = folder(`${stale}${randomUUID()}`, { "copy.img": "copy" });
		const withMore = folder(`${stale}${randomUUID()}`, { "copy.img": "copy", "notes.txt": "yours" });
		const twoCopies = folder(`${stale}${randomUUID()}`, { "copy.img": "copy", "copy.vhdx": "yours" });
		const othersCanWrite = folder(`${stale}${randomUUID()}`, { "copy.img": "copy" });
		chmodSync(join(images, othersCanWrite), 0o777);
		const otherName = folder(`${stale}not-a-copy-folder`, { "copy.img": "copy" });
		const withFolder = `${stale}${randomUUID()}`;
		mkdirSync(join(images, withFolder, "copy.img"), { recursive: true });
		writeFileSync(join(images, withFolder, "copy.img", "inside.txt"), "yours");
		// A single temporary image file of the same prefix is unlinked, never removed as a folder.
		const file = `${stale}${randomUUID()}.tmp`;
		writeFileSync(join(images, file), "stale copy");
		const victim = join(base, "victim");
		mkdirSync(victim, { mode: 0o700 });
		writeFileSync(join(victim, "copy.img"), "yours");
		const link = `${stale}${randomUUID()}`;
		symlinkSync(victim, join(images, link));

		await sweepStaleImageTempFiles([images]);

		assert.deepEqual(readdirSync(images).sort(), [otherName, othersCanWrite, twoCopies, withFolder, withMore].sort());
		assert.deepEqual(readdirSync(join(images, twoCopies)).sort(), ["copy.img", "copy.vhdx"]);
		assert.deepEqual(readdirSync(join(images, othersCanWrite)), ["copy.img"]);
		assert.deepEqual(readdirSync(join(images, withMore)).sort(), ["copy.img", "notes.txt"]);
		assert.deepEqual(readdirSync(join(images, otherName)), ["copy.img"]);
		assert.ok(existsSync(join(images, withFolder, "copy.img", "inside.txt")));
		assert.deepEqual(readdirSync(victim), ["copy.img"], "the sweep followed a link named like a copy folder");
		assert.ok(!existsSync(join(images, onlyCopy)));
		assert.ok(!existsSync(join(images, file)));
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

	test("a worktree folder other accounts can write, and a log-replay folder that is a link, are never entered", async () => {
		const { images } = await layout(0o700);
		const tag = await tempOwnerTag();
		const outside = join(images, "..", "outside");
		mkdirSync(join(outside, "mnt"), { recursive: true });
		writeFileSync(join(outside, "image"), "keep");
		// A worktree folder another account can write: anything in it could be a planted link.
		const shared = join(images, "wt-aaaaaaaaaaaaaaaaaaaaaaaa");
		mkdirSync(shared, { mode: 0o700 });
		chmodSync(shared, 0o777);
		const sharedStale = join(shared, `.atomic-clone-4194000-${tag}-x`);
		writeFileSync(sharedStale, "stale");
		// A log-replay folder that is a link, in a private worktree folder.
		const own = join(images, "wt-bbbbbbbbbbbbbbbbbbbbbbbb");
		mkdirSync(own, { mode: 0o700 });
		symlinkSync(outside, join(own, `.atomic-logclean-4194000-${tag}-y`));
		const reclaimed: string[] = [];

		await sweepStaleWorktreeFolders(images, {
			reclaimStaleMount: async (staging) => {
				reclaimed.push(staging);
			},
		});

		assert.ok(existsSync(sharedStale), "an entry in a folder other accounts can write was removed");
		assert.ok(existsSync(join(outside, "mnt")), "a folder behind a linked log-replay folder was removed");
		assert.ok(existsSync(join(outside, "image")));
		assert.deepEqual(reclaimed, []);
	});

	test("removes only entries named for a process of this machine that ended, never a running one's", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-sweep-")));
		tempDirs.push(dir);
		const tag = await tempOwnerTag();
		const running = spawn("sleep", ["60"], { stdio: "ignore" });
		try {
			await new Promise((started) => running.once("spawn", started));
			// Process IDs no live process has: the sweep judges an entry only by the ID right after the prefix.
			const kept = [`.atomic-x-${running.pid}-${tag}-running`, `.atomic-x-part4194001-${tag}-not-an-id`];
			for (const name of [...kept, `.atomic-x-4194001-${tag}-ended`]) writeFileSync(join(dir, name), "");

			await sweepStalePidTempEntries(dir, ".atomic-x-");

			assert.deepEqual(readdirSync(dir).sort(), [...kept].sort());
		} finally {
			running.kill();
		}
	});
});
