/**
 * The worktree listing as the in-process walk reads it, which Windows uses and which the native walk on Linux and
 * macOS must match: the newest change time is the newest of any entry, however deep; a folder that can't be read
 * fails the walk even when it is the last one read; the wait before a save fixes its content is skipped once the
 * margin has already passed; and a worktree with no recorded listing never matches one.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	CHANGE_TIME_MARGIN_MS,
	readClock,
	readWorktreeListing,
	readWorktreeListingInProcess,
	waitOutChangeTimeMargin,
	worktreeMatchesRecordedListing,
} from "../../packages/coding-agent/src/core/snapshots/worktree-changes.js";

const roots: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function worktree(): string {
	const root = mkdtempSync(join(tmpdir(), "atomic-worktree-walk-"));
	roots.push(root);
	return root;
}

const hasNativeWalk = process.platform === "linux" || process.platform === "darwin";

describe.runIf(hasNativeWalk)("the in-process listing walk, against the native one", () => {
	test("gives the newest change time of any entry, here a file deep inside that changed after its folders", async () => {
		const root = worktree();
		mkdirSync(join(root, "src", "lib"), { recursive: true });
		writeFileSync(join(root, "src", "lib", "a.ts"), "one");
		writeFileSync(join(root, "README.md"), "top");
		// File systems keep change times in coarse ticks: a later tick makes the deep file's time differ from the top's.
		await new Promise((resolve) => setTimeout(resolve, 50));
		// Rewriting the deep file changes its change time but not the change time of any folder above it.
		writeFileSync(join(root, "src", "lib", "a.ts"), "two");

		const native = await readWorktreeListing(root);
		const inProcess = await readWorktreeListingInProcess(root);
		assert.equal(inProcess.newestCtimeNs, native.newestCtimeNs);
		assert.equal(inProcess.digest, native.digest);
	});
});

describe("the in-process listing walk", () => {
	test.runIf(typeof process.getuid === "function" && process.getuid() !== 0)(
		"fails on a folder it can't read when that folder is the last one it reads",
		async () => {
			const root = worktree();
			mkdirSync(join(root, "locked"));
			writeFileSync(join(root, "locked", "f"), "x");
			chmodSync(join(root, "locked"), 0o000);
			try {
				await assert.rejects(readWorktreeListingInProcess(root), (error: NodeJS.ErrnoException) => {
					assert.equal(error.code, "EACCES");
					return true;
				});
			} finally {
				chmodSync(join(root, "locked"), 0o755);
			}
		},
	);
});

describe("the wait before a save fixes its content", () => {
	test("returns at once when the margin has already passed since the save started", async () => {
		// Long after this process started, as in a session that has run for a while.
		const now = 3_600_000;
		vi.spyOn(performance, "now").mockReturnValue(now);
		const startedAt = now - 10 * CHANGE_TIME_MARGIN_MS;
		const first = await Promise.race([
			waitOutChangeTimeMargin(startedAt).then(() => "returned"),
			new Promise<string>((resolve) => setImmediate(() => resolve("a timer ran first"))),
		]);
		assert.equal(first, "returned");
	});
});

describe("whether a worktree still has its recorded listing", () => {
	test("is no for a worktree with no recorded listing, even where the worktree can't be read", async () => {
		const missing = join(worktree(), "not-mounted");
		assert.equal(await worktreeMatchesRecordedListing(missing, undefined), false);
		assert.equal(
			await worktreeMatchesRecordedListing(missing, { digest: "not a digest", fixedAt: await readClock() }),
			false,
		);
	});
});
