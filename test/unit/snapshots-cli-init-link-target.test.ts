/**
 * `atomic snapshots init` checks whether the shell is in the folder it would mount over. A worktree folder named by a
 * link is never mounted on: the mount refuses the link and says how to remove it, wherever the shell is, including in
 * the folder the link points to.
 */
import assert from "node:assert/strict";
import { mkdir, symlink } from "node:fs/promises";
import { afterEach, describe, test } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import {
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	removeSnapshotSandboxes,
} from "../helpers/snapshot-image-fixtures.js";

const originalCwd = process.cwd();

afterEach(() => {
	process.chdir(originalCwd);
	removeSnapshotSandboxes();
});

describe.skipIf(process.platform === "win32")("atomic snapshots init with a link where the worktree should be", () => {
	test("refuses the link, also with the shell in the folder the link points to", async () => {
		const sandbox = createSnapshotSandbox("atomic-init-link-target-");
		const physical = sandbox.mount("physical");
		const link = sandbox.mount("link");
		await mkdir(physical);
		await symlink(physical, link);
		const { base } = await prepareTestBase(sandbox, createMockMount().controller);
		const init = async (shellIn: string) => {
			process.chdir(shellIn);
			const err: string[] = [];
			const code = await runSnapshotsCommand(
				["init", "--base", base.baseId, "--storage", sandbox.storeUrl, "--worktree", link],
				{
					cwd: process.cwd(),
					agentDir: sandbox.agentDir,
					env: {},
					stdout: () => undefined,
					stderr: (line) => err.push(line),
				},
			);
			return { code, err };
		};
		for (const shellIn of [physical, sandbox.root]) {
			const result = await init(shellIn);
			assert.equal(result.code, 1, shellIn);
			assert.equal(result.err.length, 1, result.err.join("\n"));
			assert.match(
				result.err[0]!,
				/is a link \(a junction or symbolic link\) to .*, so Atomic won't mount a worktree there\./u,
				shellIn,
			);
		}
	});
});
