import assert from "node:assert/strict";
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { useTemporaryAgentDir } from "../../../test/helpers/temporary-agent-dir.js";
import { GitSandbox } from "../../../test/helpers/worktree-snapshot.js";
import { prepareSessionResume, sessionResumeOptions } from "../src/core/resume/session-resume.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { captureWorktreeSnapshot } from "../src/core/worktree-snapshot/capture.js";
import type { VerifyWorktreeOptions } from "../src/core/worktree-snapshot/restore.js";
import type { WorktreeSnapshot } from "../src/core/worktree-snapshot/types.js";

const verification = vi.hoisted(() => ({
	calls: 0,
	inFlight: 0,
	maxInFlight: 0,
	/** Checkouts whose comparison waits until it is stopped. */
	held: new Set<string>(),
	stopped: 0,
}));

vi.mock("../src/core/worktree-snapshot/restore.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/core/worktree-snapshot/restore.ts")>();
	const counted = async <T>(
		root: string,
		options: VerifyWorktreeOptions | undefined,
		compare: () => Promise<T>,
	): Promise<T> => {
		verification.calls++;
		verification.inFlight++;
		verification.maxInFlight = Math.max(verification.maxInFlight, verification.inFlight);
		try {
			if (verification.held.has(root)) {
				await new Promise((_resolve, reject) =>
					options?.signal?.addEventListener("abort", () => {
						verification.stopped++;
						reject(options.signal?.reason);
					}),
				);
			}
			await new Promise((resolve) => setTimeout(resolve, 25));
			return await compare();
		} finally {
			verification.inFlight--;
		}
	};
	return {
		...original,
		verifyWorktree: (snapshot: WorktreeSnapshot, root: string, options?: VerifyWorktreeOptions) =>
			counted(root, options, () => original.verifyWorktree(snapshot, root, options)),
		verifyWorktreeKeeping: (...args: Parameters<typeof original.verifyWorktreeKeeping>) =>
			counted(args[1], args[2], () => original.verifyWorktreeKeeping(...args)),
	};
});

useTemporaryAgentDir();

let sandbox: GitSandbox;
const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => {
	sandbox = new GitSandbox();
	verification.calls = 0;
	verification.inFlight = 0;
	verification.maxInFlight = 0;
	verification.held.clear();
	verification.stopped = 0;
});
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
	sandbox.dispose();
});

/** A session that recorded snapshots of a project and `siblings` worktrees of it, all still as recorded. */
async function sessionWithCheckouts(siblings: number): Promise<{ manager: SessionManager; project: string }> {
	const { clone: project } = await sandbox.remoteWithClone("repo", { "README.md": "hello\n" });
	const roots = [project];
	for (let index = 0; index < siblings; index++) {
		const worktree = sandbox.path(`sibling-${index}`);
		await sandbox.git(project, "worktree", "add", "-q", "-b", `sibling-${index}`, worktree);
		sandbox.write(`${worktree}/work.txt`, `work ${index}\n`);
		roots.push(worktree);
	}
	const database = await openNodeSqliteDatabase(sandbox.path("sessions.sqlite"));
	const store = await SqlSessionStore.open(database);
	cleanups.push(async () => {
		await store.close();
		await database.close();
	});
	const manager = await SessionManager.create(store, project);
	await manager.appendMessage({ role: "user", content: "work", timestamp: Date.now() });
	for (const root of roots) {
		const capture = await captureWorktreeSnapshot(root, { blobs: store.snapshotBlobs });
		if (capture.status !== "captured") throw new Error(capture.status);
		await manager.appendWorktreeSnapshot(root, capture.snapshot.id, capture.snapshot);
	}
	return { manager, project };
}

test("a resume compares each recorded checkout with its snapshot once, several at a time (#4660)", async () => {
	const { manager, project } = await sessionWithCheckouts(3);
	const options = sessionResumeOptions("cli", project, sandbox.path("agent"), SettingsManager.inMemory(), () => true);

	const prepared = await prepareSessionResume(manager, { ...options, blueprints: "skip" });

	assert.equal(prepared.status === "ready" && prepared.sessionManager.getCwd(), project);
	assert.equal(verification.calls, 4);
	assert.ok(verification.maxInFlight > 1, `at most ${verification.maxInFlight} at once`);
});

/** A session that recorded snapshots of a project and of `others` clones of other repositories. */
async function sessionWithClones(
	others: number,
): Promise<{ manager: SessionManager; project: string; clones: string[] }> {
	const { clone: project } = await sandbox.remoteWithClone("repo", { "README.md": "hello\n" });
	const clones: string[] = [];
	for (let index = 0; index < others; index++) {
		clones.push((await sandbox.remoteWithClone(`other-${index}`, { "README.md": `other ${index}\n` })).clone);
	}
	const database = await openNodeSqliteDatabase(sandbox.path("sessions.sqlite"));
	const store = await SqlSessionStore.open(database);
	cleanups.push(async () => {
		await store.close();
		await database.close();
	});
	const manager = await SessionManager.create(store, project);
	await manager.appendMessage({ role: "user", content: "work", timestamp: Date.now() });
	for (const root of [project, ...clones]) {
		const capture = await captureWorktreeSnapshot(root, { blobs: store.snapshotBlobs });
		if (capture.status !== "captured") throw new Error(capture.status);
		await manager.appendWorktreeSnapshot(root, capture.snapshot.id, capture.snapshot);
	}
	return { manager, project, clones };
}

test("a checkout that changes while the user answers the dirty-checkout prompt is compared as it is then (#4660)", async () => {
	const { manager, project, clones } = await sessionWithClones(1);
	const other = clones[0]!;
	// The session continues on another node, launched in a changed copy of its project.
	const launch = sandbox.path("node-b", "repo");
	cpSync(project, launch, { recursive: true });
	sandbox.write(join(launch, "README.md"), "changed on node b\n");
	rmSync(project, { recursive: true, force: true });
	const options = sessionResumeOptions("cli", launch, sandbox.path("agent"), SettingsManager.inMemory(), () => true);

	const prepared = await prepareSessionResume(manager, {
		...options,
		blueprints: "skip",
		chooseDirtyCheckout: async () => {
			sandbox.write(join(other, "README.md"), "changed while the prompt was up\n");
			return "restore";
		},
	});

	assert.equal(prepared.status, "ready");
	const notices = prepared.status === "ready" ? prepared.notices.map((notice) => notice.message) : [];
	assert.ok(
		notices.some((message) => message.includes(` of ${other} into `) || message.includes(`restoring ${other} `)),
		notices.join("\n"),
	);
});

test("a resume compares the checkout it works in at the same time as its other checkouts (#4660)", async () => {
	const { manager, project } = await sessionWithCheckouts(3);
	const options = sessionResumeOptions("cli", project, sandbox.path("agent"), SettingsManager.inMemory(), () => true);

	const prepared = await prepareSessionResume(manager, { ...options, blueprints: "skip" });

	assert.equal(prepared.status === "ready" && prepared.sessionManager.getCwd(), project);
	assert.equal(verification.calls, 4);
	assert.equal(verification.maxInFlight, 4);
});

test("a resume compares at most four checkouts at once (#4660)", async () => {
	const { manager, project } = await sessionWithCheckouts(6);
	const options = sessionResumeOptions("cli", project, sandbox.path("agent"), SettingsManager.inMemory(), () => true);

	const prepared = await prepareSessionResume(manager, { ...options, blueprints: "skip" });

	assert.equal(prepared.status, "ready");
	assert.equal(verification.calls, 7);
	assert.equal(verification.maxInFlight, 4);
});

test("a resume that ends before it reads a checkout's comparison stops it and returns with none running (#4660)", async () => {
	const { manager, project } = await sessionWithCheckouts(2);
	// The session continues on another node, launched in a changed copy of its project: the user cancels there.
	const launch = sandbox.path("node-b", "repo");
	cpSync(project, launch, { recursive: true });
	sandbox.write(join(launch, "README.md"), "changed on node b\n");
	rmSync(project, { recursive: true, force: true });
	for (const sibling of [0, 1]) verification.held.add(sandbox.path(`sibling-${sibling}`));
	const options = sessionResumeOptions("cli", launch, sandbox.path("agent"), SettingsManager.inMemory(), () => true);

	const prepared = await prepareSessionResume(manager, {
		...options,
		blueprints: "skip",
		chooseDirtyCheckout: async () => "cancel",
	});

	assert.equal(prepared.status, "cancelled");
	assert.equal(verification.stopped, 2);
	assert.equal(verification.inFlight, 0);
});
