import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { readBackingFileStamp } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	initSnapshotWorktree,
	isSnapshotError,
	readChainMarker,
	resolveWorktreeStateDir,
	restoreSnapshot,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	type MockMountOptions,
	prepareTestBase,
	readImageSlice,
	removeSnapshotSandboxes,
	sha256OfFile,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	removeSnapshotSandboxes();
});

const CHAIN = "digest-chain";

/**
 * Worktree B, restored at generation 1 by a host's controller and left detached by a release save, while worktree A
 * moved the chain's head on to generation 2.
 */
async function detachedBehindHead(mockOptions: MockMountOptions = {}) {
	const sandbox = createSnapshotSandbox("atomic-host-digest-");
	const mock = createMockMount(mockOptions);
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const initA = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(initA.imagePath, BLOCK * 4, 0xaa);
	assert.equal((await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common })).saved, true);

	const mountB = sandbox.mount("b");
	const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...common });
	if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
	const released = await saveSnapshot({ cwd: mountB, chain: CHAIN, reason: "release", ...common });
	assert.equal(released.saved, true, released.saved ? "" : released.error.message);
	assert.equal(mock.mounted.has(mountB), false, "the release save left worktree B detached");

	writeImageBlock(initA.imagePath, BLOCK * 6, 0xbb);
	assert.equal((await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common })).saved, true);
	const { stateDir } = await resolveWorktreeStateDir(sandbox.imageDir, mountB);
	return { mock, common, mountB, imageB: woke.imagePath, stateDir };
}

describe("an image a host owns, replaced by a restore", () => {
	test("is replaced without --force when the host's digest shows it untouched since a save left it detached", async () => {
		const env = await detachedBehindHead();
		assert.equal((await readChainMarker(env.stateDir))?.imageDigest, sha256OfFile(env.imageB));

		const restored = await restoreSnapshot({ cwd: env.mountB, chain: CHAIN, ...env.common });
		assert.equal(restored.status, "restored");
		if (restored.status !== "restored") throw new Error("unreachable");
		assert.equal(restored.generation, 2);
		assert.deepEqual(readImageSlice(restored.imagePath, BLOCK * 6), Buffer.alloc(BLOCK, 0xbb));
	});

	test("keeps a write made while the clock was set back, though the image's times say nothing changed", async () => {
		const env = await detachedBehindHead();
		writeImageBlock(env.imageB, BLOCK * 8, 0xcd);
		// The write left the image's times exactly as the marker recorded them, as a clock set back to the tick of the
		// last write and forward again can.
		const markerPath = join(env.stateDir, "chain.json");
		const marker = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
		writeFileSync(markerPath, JSON.stringify({ ...marker, imageStamp: await readBackingFileStamp(env.imageB) }));

		await assert.rejects(
			restoreSnapshot({ cwd: env.mountB, chain: CHAIN, ...env.common }),
			(error) => isSnapshotError(error) && error.code === "chain-conflict",
		);
		assert.deepEqual(readImageSlice(env.imageB, BLOCK * 8), Buffer.alloc(BLOCK, 0xcd));
	});

	test("from a host that gives no digest, is refused without --force and replaced with it", async () => {
		const env = await detachedBehindHead({ withoutImageDigest: true });
		assert.equal((await readChainMarker(env.stateDir))?.imageDigest, undefined);
		const before = readFileSync(env.imageB);

		await assert.rejects(
			restoreSnapshot({ cwd: env.mountB, chain: CHAIN, ...env.common }),
			(error) => isSnapshotError(error) && error.code === "chain-conflict",
		);
		assert.deepEqual(readFileSync(env.imageB), before);

		const forced = await restoreSnapshot({ cwd: env.mountB, chain: CHAIN, force: true, ...env.common });
		assert.equal(forced.status, "restored");
		if (forced.status !== "restored") throw new Error("unreachable");
		assert.deepEqual(readImageSlice(forced.imagePath, BLOCK * 6), Buffer.alloc(BLOCK, 0xbb));
	});
});
