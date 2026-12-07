import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { initSnapshotWorktree, prepareSnapshotBase } from "@bastani/atomic";
import { afterEach, test } from "vitest";
import { prepareSnapshotBaseInternal } from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	createMockMount,
	createSnapshotSandbox,
	removeSnapshotSandboxes,
	snapshotSettings,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	removeSnapshotSandboxes();
});

/** What the SDK's `prepareSnapshotBase` and `initSnapshotWorktree` report of a base: its identity and image, nothing about how it is stored. */
const SUMMARY_KEYS = ["arch", "baseId", "createdAt", "imageBytes", "imageFormat", "os", "rawSha256"];

test("prepareSnapshotBase and initSnapshotWorktree report a base summary, and the CLI's entry point still has the stored record", async () => {
	const sandbox = createSnapshotSandbox("atomic-base-summary-");
	const mock = createMockMount();
	const settings = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };

	const prepared = await prepareSnapshotBase(settings);
	assert.deepEqual(Object.keys(prepared.base).sort(), SUMMARY_KEYS);
	assert.equal(prepared.reused, false);

	const cwd = join(sandbox.root, "worktree");
	mkdirSync(cwd);
	const initialized = await initSnapshotWorktree({ ...settings, cwd, baseId: prepared.base.baseId });
	assert.deepEqual(Object.keys(initialized.base).sort(), SUMMARY_KEYS);
	assert.equal(initialized.base.rawSha256, prepared.base.rawSha256);

	const again = await prepareSnapshotBaseInternal(settings);
	assert.equal(again.base.baseId, prepared.base.baseId);
	assert.equal(again.base.rawSha256, prepared.base.rawSha256);
	assert.equal(typeof again.base.compactKey, "string");
	assert.equal(typeof again.base.compactSha256, "string");
});
