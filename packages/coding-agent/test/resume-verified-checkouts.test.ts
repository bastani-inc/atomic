import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { sleep } from "../../../test/helpers/runtime.js";
import { useTemporaryAgentDir } from "../../../test/helpers/temporary-agent-dir.js";
import { GitSandbox } from "../../../test/helpers/worktree-snapshot.js";
import { prepareSessionResume, sessionResumeOptions } from "../src/core/resume/session-resume.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { captureWorktreeSnapshot } from "../src/core/worktree-snapshot/capture.js";
import type { WorktreeSnapshot } from "../src/core/worktree-snapshot/types.js";

const comparisons = vi.hoisted(() => ({ full: 0 }));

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

useTemporaryAgentDir();

let sandbox: GitSandbox;
const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => {
	sandbox = new GitSandbox();
	comparisons.full = 0;
});
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
	sandbox.dispose();
});

const HOUR_AGO = new Date(Date.now() - 60 * 60 * 1000);
/**
 * Longer than a resume allows for the clock of the checkout's filesystem: a file Git reads besides the working files
 * that changed later than that before a comparison keeps it from being recorded, since it could change again unseen.
 */
const SETTLED_MS = 2_100;

interface Fixture {
	readonly project: string;
	readonly manager: SessionManager;
	readonly snapshot: WorktreeSnapshot;
	resume(): Promise<boolean>;
	recordSnapshot(): Promise<void>;
}

/** A session that recorded a snapshot of its project as it is now. `resume` answers whether the project was restored. */
async function sessionWithProject(): Promise<Fixture> {
	const { clone: project } = await sandbox.remoteWithClone("repo", {
		"README.md": "hello\n",
		"package-lock.json": '{"lockfileVersion":3}\n',
		".gitignore": "build/\n",
	});
	sandbox.write(join(project, "notes.md"), "work in progress\n");
	const database = await openNodeSqliteDatabase(sandbox.path("sessions.sqlite"));
	const store = await SqlSessionStore.open(database);
	cleanups.push(async () => {
		await store.close();
		await database.close();
	});
	const manager = await SessionManager.create(store, project);
	await manager.appendMessage({ role: "user", content: "work", timestamp: Date.now() });
	const fixture: Fixture = {
		project,
		manager,
		snapshot: undefined as unknown as WorktreeSnapshot,
		async resume() {
			const options = sessionResumeOptions(
				"cli",
				project,
				sandbox.path("agent"),
				SettingsManager.inMemory(),
				() => true,
			);
			const prepared = await prepareSessionResume(manager, { ...options, blueprints: "skip" });
			assert.equal(prepared.status, "ready");
			return prepared.status === "ready" && prepared.sessionManager.getCwd() !== project;
		},
		async recordSnapshot() {
			const capture = await captureWorktreeSnapshot(project, { blobs: store.snapshotBlobs });
			if (capture.status !== "captured") throw new Error(capture.status);
			await manager.appendWorktreeSnapshot(project, capture.snapshot.id, capture.snapshot);
			(fixture as { snapshot: WorktreeSnapshot }).snapshot = capture.snapshot;
		},
	};
	await fixture.recordSnapshot();
	// The checkout was made just now; a checkout a session resumes in was set up long before.
	await sleep(SETTLED_MS);
	return fixture;
}

/** Resumes twice: the first resume compares and records, so the second one compares only when `change` matters. */
async function comparedAgainAfter(change: (fixture: Fixture) => Promise<void> | void): Promise<boolean> {
	const fixture = await sessionWithProject();
	assert.equal(await fixture.resume(), false);
	assert.equal(comparisons.full, 1);
	await change(fixture);
	await fixture.resume();
	return comparisons.full === 2;
}

test("a resume on the machine where the session's checkout is unchanged since the last resume does not compare it again (#4660)", async () => {
	const fixture = await sessionWithProject();

	assert.equal(await fixture.resume(), false);
	assert.equal(await fixture.resume(), false);
	assert.equal(await fixture.resume(), false);

	assert.equal(comparisons.full, 1);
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
			const copy = sandbox.path("copy");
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
			await sandbox.git(project, "config", "core.autocrlf", "true");
		}),
		true,
	);
});

test("a resume compares a checkout again after an ignored file was staged in it (#4660)", async () => {
	assert.equal(
		await comparedAgainAfter(async ({ project }) => {
			sandbox.write(join(project, "build", "out.txt"), "built\n");
			await sandbox.git(project, "add", "-f", "build/out.txt");
		}),
		true,
	);
});

test("a resume does not record a checkout whose index skips comparing a file (#4660)", async () => {
	const fixture = await sessionWithProject();
	await sandbox.git(fixture.project, "update-index", "--assume-unchanged", "README.md");

	await fixture.resume();
	await fixture.resume();

	assert.equal(comparisons.full, 2);
});

test("a recorded comparison gives the answer a full comparison gives after a file was added with intent to add (#4660)", async () => {
	const fixture = await sessionWithProject();
	await fixture.resume();
	sandbox.write(join(fixture.project, "intent.txt"), "intent\n");
	await sandbox.git(fixture.project, "add", "-N", "intent.txt");

	const recorded = await fixture.resume();
	rmSync(join(fixture.project, ".git", "atomic-verified-checkout.json"));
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
		assert.equal(existsSync(join(gitDir, "atomic-verified-checkout.json")), false);
	},
);
