import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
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

/** How many full comparisons of a checkout with its snapshot the resumes made. */
export interface ComparisonCount {
	full: number;
}

/**
 * Longer than a resume allows for the clock of the checkout's filesystem: a file Git reads besides the working files
 * that changed later than that before a comparison keeps it from being recorded, since it could change again unseen.
 */
const SETTLED_MS = 2_100;

/** Git for Windows reads a file's creation time as its change time, so a resume there compares every time. */
export const RECORDS_COMPARISONS = process.platform !== "win32";

/** The record of a comparison, and the index it kept, in the checkout's Git directory. */
export const RECORD_FILE = "atomic-verified-checkout.json";
export const RECORD_INDEX_FILE = "atomic-verified-checkout.index";

export interface VerifiedCheckoutFixture {
	readonly project: string;
	readonly manager: SessionManager;
	readonly snapshot: WorktreeSnapshot;
	/** Resumes the session; answers whether the project was restored into another worktree. */
	resume(signal?: AbortSignal): Promise<boolean>;
	recordSnapshot(): Promise<void>;
}

export interface ProjectSetup {
	/** The project's files in its first commit, besides its README, lockfile and `.gitignore`. */
	readonly files?: Readonly<Record<string, string>>;
	/** What is done in the checkout after its first commit and before the session records a snapshot of it. */
	readonly prepare?: (project: string) => Promise<void> | void;
	/** The checkout the session works in, instead of the clone: given the clone, it returns another checkout's root. */
	readonly checkout?: (clone: string) => Promise<string>;
}

/** A sandbox per test, the comparisons the resumes made, and sessions whose checkout a resume compares. */
export function useVerifiedCheckoutFixture(comparisons: ComparisonCount) {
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

	/** A session that recorded a snapshot of its project as it is now. */
	async function sessionWithProject(setup: ProjectSetup = {}): Promise<VerifiedCheckoutFixture> {
		const { clone } = await sandbox.remoteWithClone("repo", {
			"README.md": "hello\n",
			"package-lock.json": '{"lockfileVersion":3}\n',
			".gitignore": "build/\n",
			...setup.files,
		});
		const project = setup.checkout === undefined ? clone : await setup.checkout(clone);
		sandbox.write(join(project, "notes.md"), "work in progress\n");
		await setup.prepare?.(project);
		const database = await openNodeSqliteDatabase(sandbox.path("sessions.sqlite"));
		const store = await SqlSessionStore.open(database);
		cleanups.push(async () => {
			await store.close();
			await database.close();
		});
		const manager = await SessionManager.create(store, project);
		await manager.appendMessage({ role: "user", content: "work", timestamp: Date.now() });
		const fixture: VerifiedCheckoutFixture = {
			project,
			manager,
			snapshot: undefined as unknown as WorktreeSnapshot,
			async resume(signal) {
				const options = sessionResumeOptions(
					"cli",
					project,
					sandbox.path("agent"),
					SettingsManager.inMemory(),
					() => true,
				);
				const prepared = await prepareSessionResume(manager, { ...options, blueprints: "skip", signal });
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
	async function comparedAgainAfter(
		change: (fixture: VerifiedCheckoutFixture) => Promise<void> | void,
		setup?: ProjectSetup,
	): Promise<boolean> {
		const fixture = await sessionWithProject(setup);
		assert.equal(await fixture.resume(), false);
		assert.equal(comparisons.full, 1);
		await change(fixture);
		await fixture.resume();
		return comparisons.full === 2;
	}

	return {
		sandbox: () => sandbox,
		sessionWithProject,
		comparedAgainAfter,
	};
}
