import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, vi } from "vitest";
import { isWorkspaceDriftError } from "../src/core/workspace/errors.js";
import { verifyWorktree } from "../src/core/worktree-snapshot/restore.js";
import {
	type ComparisonCount,
	type ProjectSetup,
	RECORD_FILE,
	RECORD_INDEX_FILE,
	RECORDS_COMPARISONS,
	useVerifiedCheckoutFixture,
	type VerifiedCheckoutFixture,
} from "./resume-verified-checkouts-helpers.js";

const comparisons = vi.hoisted((): ComparisonCount => ({ full: 0 }));

vi.mock("../src/core/worktree-snapshot/restore.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/core/worktree-snapshot/restore.ts")>();
	return {
		...original,
		verifyWorktreeKeeping: (...args: Parameters<typeof original.verifyWorktreeKeeping>) => {
			comparisons.full++;
			return original.verifyWorktreeKeeping(...args);
		},
	};
});

const { sandbox, sessionWithProject, comparedAgainAfter } = useVerifiedCheckoutFixture(comparisons);

/**
 * Writes an untracked file with Windows line endings, which a `text` attribute normalizes when Git reads it, dated
 * well before the user's index, as a file written before the last `git status` is: Git keeps such a file's times in a
 * comparison's index and trusts them later instead of reading the file again. Git compares whole seconds when it was
 * built without nanosecond times.
 */
function writeCrlfFile(project: string, directory = ""): void {
	const file = join(project, directory, "crlf.txt");
	sandbox().write(file, "one\r\ntwo\r\n");
	const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
	utimesSync(file, hourAgo, hourAgo);
	const now = new Date();
	utimesSync(join(project, ".git", "index"), now, now);
}

/**
 * Resumes once, which compares and records, makes `change`, and resumes again: whether that resume compared the
 * checkout, and whether a full comparison finds it changed.
 */
async function resumedAfter(
	change: (fixture: VerifiedCheckoutFixture) => Promise<void> | void,
	setup?: ProjectSetup,
): Promise<{ readonly compared: boolean; readonly changed: boolean }> {
	const fixture = await sessionWithProject(setup);
	await fixture.resume();
	await change(fixture);
	const before = comparisons.full;
	await fixture.resume();
	const compared = comparisons.full === before + 1;
	const changed = await verifyWorktree(fixture.snapshot, fixture.project).then(
		() => false,
		(error: unknown) => isWorkspaceDriftError(error),
	);
	return { compared, changed };
}

/** What a resume does when a full comparison would find the checkout changed: it compares. */
const COMPARED_AND_CHANGED = { compared: true, changed: true };

test("a resume compares a checkout again after a file staged although ignored, gone when it was captured, is back (#4660)", async () => {
	const resumed = await resumedAfter(({ project }) => writeFileSync(join(project, "build", "out.txt"), "built\n"), {
		prepare: async (project) => {
			sandbox().write(join(project, "build", "out.txt"), "built\n");
			await sandbox().git(project, "add", "-f", "build/out.txt");
			rmSync(join(project, "build", "out.txt"));
		},
	});

	assert.deepEqual(resumed, COMPARED_AND_CHANGED);
});

test("a resume compares a checkout again after a committed file an ignore rule covers, gone when it was captured, is back (#4660)", async () => {
	const resumed = await resumedAfter(({ project }) => writeFileSync(join(project, "kept.txt"), "kept\n"), {
		files: { "kept.txt": "kept\n" },
		prepare: (project) => {
			writeFileSync(join(project, ".git", "info", "exclude"), "kept.txt\n");
			rmSync(join(project, "kept.txt"));
		},
	});

	assert.deepEqual(resumed, COMPARED_AND_CHANGED);
});

// Creating a symbolic link on Windows needs a privilege a test runner may not have.
test.skipIf(process.platform === "win32")(
	"a resume compares a checkout again after the snapshot-ignore file was edited through the link to it (#4660)",
	async () => {
		const target = () => sandbox().path("dotfiles", "snapshot-ignore");
		const resumed = await resumedAfter(() => writeFileSync(target(), ""), {
			prepare: (project) => {
				sandbox().write(target(), "extra.txt\n");
				mkdirSync(join(project, ".atomic"), { recursive: true });
				symlinkSync(target(), join(project, ".atomic", "snapshot-ignore"));
				writeFileSync(join(project, "extra.txt"), "extra\n");
			},
		});

		assert.deepEqual(resumed, COMPARED_AND_CHANGED);
	},
);

test.skipIf(process.platform === "win32")(
	"a resume compares a checkout again after the attributes file Git is configured with was edited through the link to it (#4660)",
	async () => {
		const target = () => sandbox().path("dotfiles", "attributes");
		const resumed = await resumedAfter(() => writeFileSync(target(), "*.txt text\n"), {
			prepare: async (project) => {
				sandbox().write(target(), "");
				const link = sandbox().path("attributes");
				symlinkSync(target(), link);
				await sandbox().git(project, "config", "core.attributesFile", link);
				writeCrlfFile(project);
			},
		});

		assert.deepEqual(resumed, COMPARED_AND_CHANGED);
	},
);

for (const directory of ["", "docs"]) {
	test(`a resume compares a checkout again after an attributes file an ignore rule covers appeared in ${directory || "the root"} (#4660)`, async () => {
		const resumed = await resumedAfter(
			({ project }) => writeFileSync(join(project, directory, ".gitattributes"), "*.txt text\n"),
			{
				files: { ".gitignore": "build/\n.gitattributes\n" },
				prepare: (project) => writeCrlfFile(project, directory),
			},
		);

		assert.deepEqual(resumed, COMPARED_AND_CHANGED);
	});
}

test("a resume compares a checkout again after the snapshot's tree left the checkout's repository (#4660)", async () => {
	const resumed = await resumedAfter(({ project, snapshot }) =>
		rmSync(join(project, ".git", "objects", snapshot.tree.slice(0, 2), snapshot.tree.slice(2))),
	);

	assert.deepEqual(resumed, COMPARED_AND_CHANGED);
});

test.runIf(RECORDS_COMPARISONS)(
	"a resume in a linked worktree does not compare it again while it is unchanged, and does after an edit (#4660)",
	async () => {
		const fixture = await sessionWithProject({
			checkout: async (clone) => {
				const linked = sandbox().path("linked");
				await sandbox().git(clone, "worktree", "add", "-q", linked);
				return linked;
			},
		});

		assert.equal(await fixture.resume(), false);
		assert.equal(await fixture.resume(), false);
		assert.equal(comparisons.full, 1);
		writeFileSync(join(fixture.project, "README.md"), "edited\n");
		await fixture.resume();

		assert.equal(comparisons.full, 2);
	},
);

test("a resume does not record a checkout whose Git reads attributes from a revision (#4660)", async () => {
	const fixture = await sessionWithProject({
		prepare: async (project) => {
			await sandbox().git(project, "config", "attr.tree", "HEAD");
		},
	});

	await fixture.resume();
	await fixture.resume();

	assert.equal(comparisons.full, 2);
});

test("a resume does not record a checkout with a submodule (#4660)", async () => {
	const fixture = await sessionWithProject({
		prepare: async (project) => {
			const { remote } = await sandbox().remoteWithClone("library");
			await sandbox().git(project, "submodule", "add", "-q", remote, "library");
			await sandbox().git(project, "commit", "-q", "-m", "library");
		},
	});

	await fixture.resume();
	await fixture.resume();

	assert.equal(comparisons.full, 2);
});

test("a resume does not record a checkout whose index skips a file in the working tree (#4660)", async () => {
	const fixture = await sessionWithProject({
		prepare: async (project) => {
			await sandbox().git(project, "update-index", "--skip-worktree", "README.md");
		},
	});

	await fixture.resume();
	await fixture.resume();

	assert.equal(comparisons.full, 2);
});

test.runIf(RECORDS_COMPARISONS)(
	"a resume compares a checkout again when its record cannot be read, and records it again (#4660)",
	async () => {
		const fixture = await sessionWithProject();
		await fixture.resume();
		writeFileSync(join(fixture.project, ".git", RECORD_FILE), '{"version":');

		await fixture.resume();
		await fixture.resume();

		assert.equal(comparisons.full, 2);
	},
);

test("a resume compares a checkout again when the index its record names changed (#4660)", async () => {
	assert.equal(
		await comparedAgainAfter(({ project }) => appendFileSync(join(project, ".git", RECORD_INDEX_FILE), "\0")),
		true,
	);
});
