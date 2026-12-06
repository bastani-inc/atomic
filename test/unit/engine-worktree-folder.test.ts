import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	leaveWorktreeFolder,
	returnToWorktreeFolder,
} from "../../packages/coding-agent/src/modes/interactive-engine/engine-folder.ts";

const startedIn = process.cwd();
const tempDirs: string[] = [];

afterEach(() => {
	process.chdir(startedIn);
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function worktree(): { readonly parent: string; readonly folder: string; readonly inside: string } {
	const parent = realpathSync(mkdtempSync(join(tmpdir(), "atomic-engine-folder-")));
	tempDirs.push(parent);
	const folder = join(parent, "wt");
	const inside = join(folder, "src");
	mkdirSync(inside, { recursive: true });
	return { parent, folder, inside };
}

describe("the terminal UI's engine stepping out of the worktree for the last save", () => {
	test("leaves the worktree for the folder that holds it, and comes back to where it was", () => {
		const { parent, folder, inside } = worktree();
		process.chdir(inside);

		assert.equal(leaveWorktreeFolder(folder), true);
		assert.equal(process.cwd(), parent);

		returnToWorktreeFolder();
		assert.equal(process.cwd(), inside);
	});

	test("stays put when its folder is not in the worktree, and has nothing to come back to", () => {
		const { parent, folder } = worktree();
		process.chdir(parent);

		assert.equal(leaveWorktreeFolder(folder), false);
		returnToWorktreeFolder();
		assert.equal(process.cwd(), parent);
	});

	test("stays in the folder that holds the worktree when the worktree isn't there to come back to", () => {
		const { parent, folder } = worktree();
		process.chdir(folder);
		assert.equal(leaveWorktreeFolder(folder), true);
		rmSync(folder, { recursive: true, force: true });

		returnToWorktreeFolder();
		assert.equal(process.cwd(), parent);
	});
});
