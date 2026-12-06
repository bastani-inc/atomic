import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";

/** While set, removing the file at `path` through `node:fs/promises` waits for `until`. */
const heldUnlink = vi.hoisted(() => ({ path: undefined as string | undefined, until: Promise.resolve() }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const unlink = (async (path: Parameters<typeof actual.unlink>[0]) => {
		if (heldUnlink.path !== undefined && String(path) === heldUnlink.path) await heldUnlink.until;
		return await actual.unlink(path);
	}) as typeof actual.unlink;
	return { ...actual, unlink, default: { ...actual, unlink } };
});

const { lockWorktree, worktreeLockHolderPath } = await import(
	"../../packages/coding-agent/src/core/snapshots/restore-slot.js"
);

const tempDirs: string[] = [];

afterEach(() => {
	heldUnlink.path = undefined;
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("the worktree's lock, handed from one operation to the next", () => {
	test("leaves the next holder's name in place, however late the previous holder's cleanup runs", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-worktree-lock-"));
		tempDirs.push(root);
		const stateDir = join(root, "state");
		const mountPoint = join(root, "wt");
		const holderPath = worktreeLockHolderPath(stateDir);

		const save = await lockWorktree(mountPoint, stateDir, "save");
		// Removing the holder file through the asynchronous API waits until the next operation has tried to take the lock.
		let letGo!: () => void;
		heldUnlink.path = holderPath;
		heldUnlink.until = new Promise<void>((resolve) => {
			letGo = resolve;
		});
		const released = Promise.resolve(save.release());
		// While the save's cleanup runs, the lock is still the save's, and the next operation can't take it yet.
		let restore = await lockWorktree(mountPoint, stateDir, "restore").catch(() => undefined);
		letGo();
		await released;
		await new Promise((resolve) => setTimeout(resolve, 50));
		restore ??= await lockWorktree(mountPoint, stateDir, "restore");

		try {
			assert.equal((JSON.parse(readFileSync(holderPath, "utf8")) as { operation?: string }).operation, "restore");
			await assert.rejects(
				lockWorktree(mountPoint, stateDir, "init"),
				(error: Error) =>
					error.message ===
					`Another restore of the worktree at ${mountPoint} is running (atomic, pid ${process.pid}). Wait for it to finish, then run the command again.`,
			);
		} finally {
			restore.release();
		}
	});
});
