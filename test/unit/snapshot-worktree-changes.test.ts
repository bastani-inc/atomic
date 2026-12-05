import assert from "node:assert/strict";
import {
	chmodSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	CHANGE_TIME_MARGIN_MS,
	findWorktreeChangeSince,
	readMountedWorktreeBaseline,
	readWorktreeRoot,
} from "../../packages/coding-agent/src/core/snapshots/worktree-changes.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** Longer than the margin, so files written before it are older than a baseline taken after it. */
const SETTLE_MS = CHANGE_TIME_MARGIN_MS + 50;

function sleep(ms: number): Promise<void> {
	return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/** A worktree with a nested folder, a file, a symlink and an operating-system volume folder at the top. */
function makeWorktree(): string {
	const root = mkdtempSync(join(tmpdir(), "atomic-worktree-changes-"));
	tempDirs.push(root);
	mkdirSync(join(root, "src", "deep"), { recursive: true });
	writeFileSync(join(root, "src", "deep", "a.txt"), "alpha\n");
	writeFileSync(join(root, "README.md"), "readme\n");
	if (process.platform !== "win32") symlinkSync("README.md", join(root, "link"));
	mkdirSync(join(root, ".fseventsd"));
	writeFileSync(join(root, ".fseventsd", "log"), "0");
	return root;
}

async function settledBaseline(root: string, os: NodeJS.Platform = process.platform) {
	await sleep(SETTLE_MS);
	return { fixedAtMs: Date.now(), root: await readWorktreeRoot(root, os) };
}

describe("what counts as a change to a mounted worktree", () => {
	test("nothing changed: two walks in a row find nothing, and reading files changes nothing", async () => {
		const root = makeWorktree();
		const baseline = await settledBaseline(root);
		readFileSync(join(root, "src", "deep", "a.txt"));
		readFileSync(join(root, "README.md"));
		assert.equal(await findWorktreeChangeSince(root, baseline), undefined);
		assert.equal(await findWorktreeChangeSince(root, baseline), undefined);
	});

	const edits: ReadonlyArray<{ readonly name: string; readonly edit: (root: string) => void; readonly posix?: true }> =
		[
			{
				name: "rewriting a file with the same size",
				edit: (r) => writeFileSync(join(r, "src", "deep", "a.txt"), "ALPHA\n"),
			},
			{
				name: "creating a file in a nested folder",
				edit: (r) => writeFileSync(join(r, "src", "deep", "b.txt"), "b"),
			},
			{ name: "deleting a nested file", edit: (r) => unlinkSync(join(r, "src", "deep", "a.txt")) },
			{ name: "deleting a top-level file", edit: (r) => unlinkSync(join(r, "README.md")) },
			{ name: "creating a top-level file", edit: (r) => writeFileSync(join(r, "NEW.md"), "new") },
			{
				name: "renaming a file inside a folder",
				edit: (r) => renameSync(join(r, "src", "deep", "a.txt"), join(r, "src", "deep", "z.txt")),
			},
			{
				name: "setting a file's mtime back after writing it",
				edit: (r) => {
					const path = join(r, "src", "deep", "a.txt");
					writeFileSync(path, "omega\n");
					utimesSync(path, new Date(0), new Date(0));
				},
			},
			{
				name: "changing a file's mode",
				edit: (r) => chmodSync(join(r, "src", "deep", "a.txt"), 0o600),
				posix: true,
			},
			{ name: "changing the top folder's mode", edit: (r) => chmodSync(r, 0o755), posix: true },
			{
				name: "adding a hard link",
				edit: (r) => linkSync(join(r, "README.md"), join(r, "src", "hard")),
				posix: true,
			},
			{
				name: "pointing a symlink somewhere else",
				edit: (r) => {
					unlinkSync(join(r, "link"));
					symlinkSync("src", join(r, "link"));
				},
				posix: true,
			},
		];
	for (const { name, edit, posix } of edits) {
		test.skipIf(posix === true && process.platform === "win32")(`${name} is a change`, async () => {
			const root = makeWorktree();
			const baseline = await settledBaseline(root);
			edit(root);
			assert.notEqual(await findWorktreeChangeSince(root, baseline), undefined);
		});
	}

	test("the operating system's own folders at the top don't count where that system makes them", async () => {
		const root = makeWorktree();
		const mac = await settledBaseline(root, "darwin");
		writeFileSync(join(root, ".fseventsd", "log"), "1");
		mkdirSync(join(root, ".Spotlight-V100"));
		assert.equal(await findWorktreeChangeSince(root, mac, { os: "darwin" }), undefined);

		const linux = await settledBaseline(root, "linux");
		writeFileSync(join(root, ".fseventsd", "log"), "2");
		assert.equal(await findWorktreeChangeSince(root, linux, { os: "linux" }), join(root, ".fseventsd", "log"));
	});

	test("a change made just before the content was fixed counts, so a racing write can't hide behind it", async () => {
		const root = makeWorktree();
		await sleep(SETTLE_MS);
		writeFileSync(join(root, "src", "deep", "a.txt"), "late\n");
		const baseline = { fixedAtMs: Date.now() + CHANGE_TIME_MARGIN_MS / 2, root: await readWorktreeRoot(root) };
		assert.equal(await findWorktreeChangeSince(root, baseline), join(root, "src", "deep", "a.txt"));
	});

	test("a worktree mounted from an untouched image gets a baseline, one changed since the mount started doesn't", async () => {
		const root = makeWorktree();
		await sleep(SETTLE_MS);
		const baseline = await readMountedWorktreeBaseline(root, Date.now());
		assert.ok(baseline);
		assert.equal(
			await findWorktreeChangeSince(root, { fixedAtMs: baseline.contentFixedAtMs, root: baseline.worktreeRoot }),
			undefined,
		);

		const mountedAtMs = Date.now();
		writeFileSync(join(root, "created-after-mount.txt"), "x");
		assert.equal(await readMountedWorktreeBaseline(root, mountedAtMs), undefined);
	});
});
