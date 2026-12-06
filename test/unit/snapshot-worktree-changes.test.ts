import assert from "node:assert/strict";
import {
	chmodSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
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
	readClock,
	readListingToRecord,
	readWorktreeListing,
	waitOutChangeTimeMargin,
	worktreeMatchesRecordedListing,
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

async function settledListing(root: string, os: NodeJS.Platform = process.platform): Promise<string> {
	await sleep(SETTLE_MS);
	return (await readWorktreeListing(root, { os })).digest;
}

describe("what counts as a change to a mounted worktree", () => {
	test("nothing changed: two listings in a row match, and reading files changes nothing", async () => {
		const root = makeWorktree();
		const recorded = await settledListing(root);
		readFileSync(join(root, "src", "deep", "a.txt"));
		readFileSync(join(root, "README.md"));
		assert.equal(await worktreeMatchesRecordedListing(root, recorded), true);
		assert.equal(await worktreeMatchesRecordedListing(root, recorded), true);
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
				name: "setting a file's times back after writing it",
				edit: (r) => {
					const path = join(r, "src", "deep", "a.txt");
					const before = statSync(path);
					writeFileSync(path, "omega\n");
					utimesSync(path, before.atime, before.mtime);
				},
			},
			{
				name: "changing a file's mode",
				edit: (r) => chmodSync(join(r, "src", "deep", "a.txt"), 0o600),
				posix: true,
			},
			{ name: "changing the top folder's mode", edit: (r) => chmodSync(r, 0o755), posix: true },
			{ name: "setting the top folder's times", edit: (r) => utimesSync(r, new Date(0), new Date(981173106000)) },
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
			const recorded = await settledListing(root);
			edit(root);
			assert.equal(await worktreeMatchesRecordedListing(root, recorded), false);
		});
	}

	test("what the operating system writes in its own folders at the top doesn't count where it makes them", async () => {
		const root = makeWorktree();
		const mac = await settledListing(root, "darwin");
		writeFileSync(join(root, ".fseventsd", "log"), "1");
		writeFileSync(join(root, ".fseventsd", "next"), "2");
		assert.equal(await worktreeMatchesRecordedListing(root, mac, { os: "darwin" }), true);

		const linux = await settledListing(root, "linux");
		writeFileSync(join(root, ".fseventsd", "log"), "2");
		assert.equal(await worktreeMatchesRecordedListing(root, linux, { os: "linux" }), false);
	});

	test("a listing is recorded only when every entry is older than the fixed content by the margin", async () => {
		const root = makeWorktree();
		await sleep(SETTLE_MS);
		const fixedAt = await readClock();
		assert.equal(await readListingToRecord(root, fixedAt), (await readWorktreeListing(root)).digest);

		writeFileSync(join(root, "src", "deep", "a.txt"), "late\n");
		assert.equal(await readListingToRecord(root, await readClock()), undefined);
	});

	test("a file written right before a save starts never keeps that save from recording its listing", async () => {
		const root = makeWorktree();
		for (let write = 0; write < 30; write += 1) {
			writeFileSync(join(root, "README.md"), `write ${write}\n`);
			// What a save does first: note when it started, wait out the margin, then fix its content.
			const startedAt = performance.now();
			await waitOutChangeTimeMargin(startedAt);
			const fixedAt = await readClock();
			assert.notEqual(await readListingToRecord(root, fixedAt), undefined, `write ${write}`);
		}
	});

	test("a listing is not recorded when the wall clock moved back after the content was fixed", async () => {
		const root = makeWorktree();
		await sleep(SETTLE_MS);
		const now = await readClock();
		const readBeforeAStepBack = { ...now, wallMs: now.wallMs + 30_000 };
		assert.equal(await readListingToRecord(root, readBeforeAStepBack), undefined);
		assert.ok(CHANGE_TIME_MARGIN_MS < 30_000);
	});
});
