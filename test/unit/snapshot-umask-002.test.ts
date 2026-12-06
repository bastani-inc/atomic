import assert from "node:assert/strict";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	initSnapshotWorktree,
	restoreSnapshot,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	removeSnapshotSandboxes();
});

/** Every folder at or under `root`, with its permission bits. */
function foldersUnder(root: string): { path: string; mode: number }[] {
	const found = [{ path: root, mode: lstatSync(root).mode & 0o7777 }];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (entry.isDirectory()) found.push(...foldersUnder(join(root, entry.name)));
	}
	return found;
}

describe.skipIf(process.platform === "win32")("snapshot folders under umask 002", () => {
	test("a base, a worktree, a save and a restore work, and no folder Atomic makes is group-writable", async () => {
		const sandbox = createSnapshotSandbox("atomic-umask-002-");
		const mock = createMockMount();
		const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
		// Ubuntu's default for a login shell: new folders are group-writable unless the code that makes them says otherwise.
		const previous = process.umask(0o002);
		try {
			const prepared = await prepareTestBase(sandbox, mock.controller);
			const mountA = sandbox.mount("a");
			const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: "c1", ...common });
			writeImageBlock(init.imagePath, BLOCK * 3, 0x5a);
			const saved = await saveSnapshot({ cwd: mountA, chain: "c1", ...common });
			assert.ok(saved.saved, JSON.stringify(saved));
			const restored = await restoreSnapshot({ cwd: sandbox.mount("b"), chain: "c1", ...common });
			assert.equal(restored.status, "restored", JSON.stringify(restored));
		} finally {
			process.umask(previous);
		}
		const groupWritable = [sandbox.imageDir, sandbox.baseCacheDir]
			.flatMap(foldersUnder)
			.filter(({ mode }) => (mode & 0o022) !== 0 && (mode & 0o1000) === 0);
		assert.deepEqual(groupWritable, []);
	});
});
