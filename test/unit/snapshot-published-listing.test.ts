import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initSnapshotWorktree, saveSnapshot } from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import { validateImageManifest } from "../../packages/coding-agent/src/core/snapshots/capture.js";
import { isSnapshotError } from "../../packages/coding-agent/src/core/snapshots/index.js";
import { readWorktreeListing } from "../../packages/coding-agent/src/core/snapshots/worktree-changes.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

const CHAIN = "published-listing";

afterEach(() => removeSnapshotSandboxes());

async function savedGeneration() {
	const sandbox = createSnapshotSandbox("atomic-published-listing-");
	const mock = createMockMount();
	const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mount = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mount, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeFileSync(join(mount, "notes.txt"), "saved\n");
	writeImageBlock(init.imagePath, BLOCK * 4, 0xa1);
	await new Promise((resolveLater) => setTimeout(resolveLater, 250));
	const saved = await saveSnapshot({ cwd: mount, chain: CHAIN, ...common });
	if (!saved.saved) throw saved.error;
	const manifestText = readFileSync(join(sandbox.storeDir, "manifests", `${saved.snapshotId}.json`), "utf8");
	return { mount, saved, manifest: JSON.parse(manifestText) as Record<string, unknown> };
}

describe("the listing a save publishes with its generation", () => {
	test("is the listing of the worktree it saved", async () => {
		const { mount, manifest } = await savedGeneration();
		assert.match(String(manifest.worktreeListingDigest), /^[0-9a-f]{64}$/u);
		assert.equal(manifest.worktreeListingDigest, (await readWorktreeListing(mount)).digest);
	});

	test("makes a stored manifest fail to load when it isn't a SHA-256 digest", async () => {
		const { saved, manifest } = await savedGeneration();
		assert.doesNotThrow(() => validateImageManifest(manifest as never, saved.snapshotId));
		for (const bad of ["ABCDEF".repeat(10).padEnd(64, "0"), "abc", 42]) {
			assert.throws(
				() => validateImageManifest({ ...manifest, worktreeListingDigest: bad } as never, saved.snapshotId),
				(error: unknown) =>
					isSnapshotError(error) && error.code === "corrupt" && /worktreeListingDigest/u.test(error.message),
			);
		}
	});
});
