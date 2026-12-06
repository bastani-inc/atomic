import assert from "node:assert/strict";
import {
	chmodSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	changedBetween,
	keepChangedSince,
	makeTreeMatch,
	readTreeStamps,
	treeDifferences,
} from "../../packages/coding-agent/src/core/snapshots/files-in-place.js";

const posix = process.platform !== "win32";
const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function folder(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function write(path: string, text: string, mtimeSeconds = 1_700_000_000): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text);
	utimesSync(path, mtimeSeconds, mtimeSeconds);
}

describe("making a live worktree hold an earlier version's files in place", () => {
	test("files, folders and links end up exactly like the earlier version, and extra entries go", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(earlier, "src/index.ts"), "export const answer = 1;\n");
		write(join(earlier, "README.md"), "hello\n");
		write(join(earlier, "nested/deep/data.json"), "{}\n");
		if (posix) {
			symlinkSync("src/index.ts", join(earlier, "entry"));
			chmodSync(join(earlier, "README.md"), 0o640);
		}

		write(join(live, "src/index.ts"), "export const answer = 2;\n", 1_800_000_000);
		write(join(live, "src/added-later.ts"), "later\n");
		write(join(live, "nested"), "now a file\n");
		write(join(live, "README.md"), "hello\n");

		const report = await makeTreeMatch(earlier, live);

		assert.deepEqual(await treeDifferences(earlier, live), []);
		assert.equal(readFileSync(join(live, "src/index.ts"), "utf8"), "export const answer = 1;\n");
		assert.equal(readFileSync(join(live, "nested/deep/data.json"), "utf8"), "{}\n");
		assert.deepEqual(readdirSync(join(live, "src")), ["index.ts"]);
		assert.ok(report.removed >= 1, "the file added later is removed");
		assert.deepEqual(report.kept, []);
		if (posix) {
			assert.equal(readlinkSync(join(live, "entry")), "src/index.ts");
			assert.equal(statSync(join(live, "README.md")).mode & 0o777, 0o640);
		}
		assert.deepEqual(
			readdirSync(live).filter((name) => name.startsWith(".atomic-restore-files-")),
			[],
			"no temporary files are left behind",
		);
	});

	test.skipIf(!posix)(
		"a link in the live worktree is replaced, never written through, so nothing outside changes",
		async () => {
			const earlier = folder("atomic-files-earlier-");
			const live = folder("atomic-files-live-");
			const outside = folder("atomic-files-outside-");
			write(join(outside, "keep.txt"), "outside stays\n");
			write(join(earlier, "config/settings.json"), '{ "restored": true }\n');
			write(join(earlier, "secret-link-target.txt"), "inside\n");
			symlinkSync(outside, join(live, "config"));
			symlinkSync(join(outside, "keep.txt"), join(live, "secret-link-target.txt"));

			await makeTreeMatch(earlier, live);

			assert.deepEqual(readdirSync(outside), ["keep.txt"]);
			assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "outside stays\n");
			assert.ok(lstatSync(join(live, "config")).isDirectory());
			assert.ok(lstatSync(join(live, "secret-link-target.txt")).isFile());
			assert.equal(readFileSync(join(live, "config/settings.json"), "utf8"), '{ "restored": true }\n');
			assert.deepEqual(await treeDifferences(earlier, live), []);
		},
	);

	test.skipIf(!posix)(
		"a link the earlier version holds is restored as a link that points where it pointed",
		async () => {
			const earlier = folder("atomic-files-earlier-");
			const live = folder("atomic-files-live-");
			const outside = folder("atomic-files-outside-");
			symlinkSync(outside, join(earlier, "cache"));
			write(join(live, "cache/stale.txt"), "stale\n");

			await makeTreeMatch(earlier, live);

			assert.ok(lstatSync(join(live, "cache")).isSymbolicLink());
			assert.equal(readlinkSync(join(live, "cache")), outside);
			assert.deepEqual(readdirSync(outside), [], "restoring the link didn't write into what it points to");
		},
	);

	test.skipIf(!posix)("files that share contents through a hard link still share them afterwards", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(earlier, "store/blob"), "shared\n");
		linkSync(join(earlier, "store/blob"), join(earlier, "node_modules-pkg"));

		await makeTreeMatch(earlier, live);

		assert.equal(statSync(join(live, "store/blob")).ino, statSync(join(live, "node_modules-pkg")).ino);
	});

	test("a file changed after the match shows up as a difference", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(earlier, "app.js"), "v1\n");
		await makeTreeMatch(earlier, live);
		write(join(live, "app.js"), "v2 written by a dev server\n", 1_800_000_000);
		write(join(live, "server.log"), "started\n");

		assert.deepEqual(await treeDifferences(earlier, live), ["app.js", "server.log"]);
	});

	test("the operating system's own folders at the top of a volume are left alone", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		const bookkeeping =
			process.platform === "darwin" ? ".fseventsd" : process.platform === "win32" ? "$RECYCLE.BIN" : undefined;
		if (bookkeeping === undefined) return;
		write(join(live, bookkeeping, "state"), "os\n");
		await makeTreeMatch(earlier, live);
		assert.equal(readFileSync(join(live, bookkeeping, "state"), "utf8"), "os\n");
		assert.deepEqual(await treeDifferences(earlier, live), []);
	});

	test("a file a running program changed after the save is kept and reported, never overwritten", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(earlier, "app.js"), "v1\n");
		write(join(earlier, "server.log"), "old log\n");
		write(join(live, "app.js"), "v2\n", 1_800_000_000);
		write(join(live, "server.log"), "log at save time\n", 1_800_000_000);
		write(join(live, "scratch.txt"), "made before the save\n");
		const saved = await readTreeStamps(live);

		writeFileSync(join(live, "server.log"), "a dev server kept logging\n");
		write(join(live, "new-after-save.txt"), "made after the save\n");

		const report = await makeTreeMatch(earlier, live, { keep: keepChangedSince(live, saved) });

		assert.deepEqual(report.kept, ["new-after-save.txt", "server.log"]);
		assert.equal(readFileSync(join(live, "server.log"), "utf8"), "a dev server kept logging\n");
		assert.equal(readFileSync(join(live, "new-after-save.txt"), "utf8"), "made after the save\n");
		assert.equal(readFileSync(join(live, "app.js"), "utf8"), "v1\n", "unchanged since the save, so restored");
		assert.ok(!readdirSync(live).includes("scratch.txt"), "unchanged since the save, so removed");
		assert.deepEqual(await treeDifferences(earlier, live), ["new-after-save.txt", "server.log"]);
	});

	test("recordings taken before and after a change name exactly what changed", async () => {
		const live = folder("atomic-files-live-");
		write(join(live, "a.txt"), "a\n");
		write(join(live, "b/c.txt"), "c\n");
		const before = await readTreeStamps(live);
		writeFileSync(join(live, "b/c.txt"), "changed\n");
		write(join(live, "d.txt"), "new\n");
		rmSync(join(live, "a.txt"));
		const after = await readTreeStamps(live);
		assert.deepEqual(changedBetween(before, after), ["a.txt", "b/c.txt", "d.txt"]);
	});
});
