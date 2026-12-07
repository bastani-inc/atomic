/**
 * How many folders the in-process worktree listing walk reads at once, and what it does when one fails: it never has
 * more than 16 folders open, so a large worktree can't use up the process's file descriptors; after a folder fails it
 * starts reading no other; and it rejects only once every folder it was reading is done.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";

/** What the walk's `opendir` calls did, and how to make one fail or read slowly. */
const walk = vi.hoisted(() => ({
	open: 0,
	mostOpen: 0,
	opened: [] as string[],
	failing: undefined as string | undefined,
	failedAt: undefined as number | undefined,
	readDelayMs: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const opendir = (async (
		path: Parameters<typeof actual.opendir>[0],
		options?: Parameters<typeof actual.opendir>[1],
	) => {
		const name = String(path);
		walk.opened.push(name);
		if (walk.failing !== undefined && basename(name) === walk.failing) {
			// Fails while the folders opened beside it are still being read.
			await new Promise((resolve) => setTimeout(resolve, 10));
			walk.failedAt = walk.opened.length;
			throw Object.assign(new Error(`EACCES: permission denied, opendir '${name}'`), { code: "EACCES" });
		}
		const dir = await actual.opendir(path, options);
		walk.open += 1;
		walk.mostOpen = Math.max(walk.mostOpen, walk.open);
		return {
			async *[Symbol.asyncIterator]() {
				try {
					for await (const entry of dir) {
						if (walk.readDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, walk.readDelayMs));
						yield entry;
					}
				} finally {
					walk.open -= 1;
				}
			},
		};
	}) as unknown as typeof actual.opendir;
	return { ...actual, opendir, default: { ...actual, opendir } };
});

const { readWorktreeListingInProcess } = await import(
	"../../packages/coding-agent/src/core/snapshots/worktree-changes.js"
);

const roots: string[] = [];

afterEach(() => {
	Object.assign(walk, { open: 0, mostOpen: 0, opened: [], failing: undefined, failedAt: undefined, readDelayMs: 0 });
	while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

/** A worktree of `folders` sibling folders, each holding two files. */
function wideWorktree(folders: number): string {
	const root = mkdtempSync(join(tmpdir(), "atomic-worktree-walk-width-"));
	roots.push(root);
	for (let index = 0; index < folders; index += 1) {
		mkdirSync(join(root, `pkg-${index}`));
		writeFileSync(join(root, `pkg-${index}`, "a.ts"), "a");
		writeFileSync(join(root, `pkg-${index}`, "b.ts"), "b");
	}
	return root;
}

describe("the in-process worktree listing walk", () => {
	test("reads at most 16 folders at once, however many there are", async () => {
		const root = wideWorktree(40);
		walk.readDelayMs = 2;

		await readWorktreeListingInProcess(root);
		assert.equal(walk.opened.length, 41, "it read the top folder and every folder in it");
		assert.ok(walk.mostOpen > 1, "it reads folders side by side");
		assert.ok(walk.mostOpen <= 16, `it had ${walk.mostOpen} folders open at once`);
	});

	test("after a folder fails, starts reading no other, and rejects only once the folders it was reading are done", async () => {
		const root = wideWorktree(40);
		walk.readDelayMs = 20;
		walk.failing = "pkg-0";

		await assert.rejects(
			readWorktreeListingInProcess(root),
			(error: NodeJS.ErrnoException) => error.code === "EACCES",
		);
		assert.equal(walk.open, 0, "a folder was still being read when the walk rejected");
		assert.ok(walk.failedAt !== undefined);
		assert.equal(walk.opened.length, walk.failedAt, "it opened folders after one failed");
	});
});
