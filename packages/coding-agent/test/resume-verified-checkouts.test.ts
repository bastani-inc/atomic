import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, vi } from "vitest";
import {
	type ComparisonCount,
	RECORD_FILE,
	RECORDS_COMPARISONS,
	useVerifiedCheckoutFixture,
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

const HOUR_AGO = new Date(Date.now() - 60 * 60 * 1000);

test.runIf(RECORDS_COMPARISONS)(
	"a resume on the machine where the session's checkout is unchanged since the last resume does not compare it again (#4660)",
	async () => {
		const fixture = await sessionWithProject();

		assert.equal(await fixture.resume(), false);
		assert.equal(await fixture.resume(), false);
		assert.equal(await fixture.resume(), false);

		assert.equal(comparisons.full, 1);
	},
);

// Git for Windows reads a file's creation time as its change time and has no inode numbers, so `git status` cannot
// see an edit that keeps a file's size and modification time, which a full comparison of an untracked file sees.
test.runIf(!RECORDS_COMPARISONS)("a resume on Windows compares the session's checkout every time (#4660)", async () => {
	const fixture = await sessionWithProject();

	assert.equal(await fixture.resume(), false);
	assert.equal(await fixture.resume(), false);

	assert.equal(comparisons.full, 2);
	assert.equal(existsSync(join(fixture.project, ".git", RECORD_FILE)), false);
});

test("a resume compares a checkout again after a tracked file was edited between resumes (#4660)", async () => {
	assert.equal(await comparedAgainAfter(({ project }) => writeFileSync(join(project, "README.md"), "edited\n")), true);
});

test("a resume compares a checkout again after its lockfile changed (#4660)", async () => {
	assert.equal(
		await comparedAgainAfter(({ project }) =>
			writeFileSync(join(project, "package-lock.json"), '{"lockfileVersion":3,"packages":{}}\n'),
		),
		true,
	);
});

test("a resume compares a checkout again after an edit that keeps a file's size and times (#4660)", async () => {
	assert.equal(
		await comparedAgainAfter(({ project }) => {
			const file = join(project, "notes.md");
			const before = statSync(file);
			writeFileSync(file, "work in progresS\n");
			utimesSync(file, before.atime, before.mtime);
		}),
		true,
	);
});

test("a resume compares a checkout again after a new untracked file appeared (#4660)", async () => {
	assert.equal(await comparedAgainAfter(({ project }) => writeFileSync(join(project, "new.txt"), "new\n")), true);
});

test("a resume compares a checkout again after the session recorded a newer snapshot (#4660)", async () => {
	assert.equal(
		await comparedAgainAfter(async (fixture) => {
			writeFileSync(join(fixture.project, "notes.md"), "more work\n");
			await fixture.recordSnapshot();
		}),
		true,
	);
});

test("a resume compares a checkout again after it was replaced by a copy that keeps its files' times (#4660)", async () => {
	assert.equal(
		await comparedAgainAfter(({ project }) => {
			const copy = sandbox().path("copy");
			cpSync(project, copy, { recursive: true, preserveTimestamps: true });
			writeFileSync(join(copy, "README.md"), "hellO\n");
			utimesSync(join(copy, "README.md"), HOUR_AGO, HOUR_AGO);
			rmSync(project, { recursive: true, force: true });
			renameSync(copy, project);
		}),
		true,
	);
});

test("a resume compares a checkout again after its ignore rules outside the tree changed (#4660)", async () => {
	assert.equal(
		await comparedAgainAfter(({ project }) => writeFileSync(join(project, ".git", "info", "exclude"), "notes.md\n")),
		true,
	);
});

test("a resume compares a checkout again after its Git configuration changed (#4660)", async () => {
	assert.equal(
		await comparedAgainAfter(async ({ project }) => {
			await sandbox().git(project, "config", "core.autocrlf", "true");
		}),
		true,
	);
});

test("a resume compares a checkout again after an ignored file was staged in it (#4660)", async () => {
	assert.equal(
		await comparedAgainAfter(async ({ project }) => {
			sandbox().write(join(project, "build", "out.txt"), "built\n");
			await sandbox().git(project, "add", "-f", "build/out.txt");
		}),
		true,
	);
});

test("a resume does not record a checkout whose index skips comparing a file (#4660)", async () => {
	const fixture = await sessionWithProject();
	await sandbox().git(fixture.project, "update-index", "--assume-unchanged", "README.md");

	await fixture.resume();
	await fixture.resume();

	assert.equal(comparisons.full, 2);
});

test("a recorded comparison gives the answer a full comparison gives after a file was added with intent to add (#4660)", async () => {
	const fixture = await sessionWithProject();
	await fixture.resume();
	sandbox().write(join(fixture.project, "intent.txt"), "intent\n");
	await sandbox().git(fixture.project, "add", "-N", "intent.txt");

	const recorded = await fixture.resume();
	// Windows records no comparison, so there may be none to remove.
	rmSync(join(fixture.project, ".git", RECORD_FILE), { force: true });
	const full = comparisons.full;
	const compared = await fixture.resume();

	assert.equal(comparisons.full, full + 1);
	assert.equal(recorded, compared);
});

// Windows does not stop a process from creating files in a read-only directory, and root ignores the mode.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a checkout whose Git directory cannot be written is compared on every resume, and resumes as before (#4660)",
	async () => {
		const fixture = await sessionWithProject();
		const gitDir = join(fixture.project, ".git");
		chmodSync(gitDir, 0o555);
		try {
			assert.equal(await fixture.resume(), false);
			assert.equal(await fixture.resume(), false);
		} finally {
			chmodSync(gitDir, 0o755);
		}

		assert.equal(comparisons.full, 2);
		assert.equal(existsSync(join(gitDir, RECORD_FILE)), false);
	},
);
