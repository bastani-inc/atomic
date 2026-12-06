import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { readBackingFileStamp } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	initSnapshotWorktree,
	isSnapshotError,
	quoteShellWord,
	readChainMarker,
	resolveWorktreeStateDir,
	restoreSnapshot,
	saveSnapshot,
	saveSnapshotInternal,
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
 * Worktree B, restored at generation 1 by a host's controller and left detached by a release save, while worktree C
 * moved the chain's head on. The host detaches the worktree to save it (no `checkpoint`), so the save
 * reads the detached image itself. `duringPublish` runs while the release save publishes.
 */
async function detachedBehindHead(
	mockOptions: MockMountOptions = { withoutCheckpoint: true },
	duringPublish?: (imagePath: string) => void,
) {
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
	// A change, so the release save publishes a generation.
	if (duringPublish) writeImageBlock(woke.imagePath, BLOCK * 5, 0x5b);
	const released = await saveSnapshotInternal({
		cwd: mountB,
		chain: CHAIN,
		reason: "release",
		...(duringPublish ? { onBeforeManifestPut: async () => duringPublish(woke.imagePath) } : {}),
		...common,
	});
	assert.equal(released.saved, true, released.saved ? "" : released.error.message);
	assert.equal(mock.mounted.has(mountB), false, "the release save left worktree B detached");

	// Another worktree moves the chain's head on.
	const mountC = sandbox.mount("c");
	const third = await restoreSnapshot({ cwd: mountC, chain: CHAIN, ...common });
	if (third.status !== "restored") throw new Error(`unexpected ${third.status}`);
	writeImageBlock(third.imagePath, BLOCK * 6, 0xbb);
	assert.equal((await saveSnapshot({ cwd: mountC, chain: CHAIN, ...common })).saved, true);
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
		const env = await detachedBehindHead({ withoutCheckpoint: true, withoutImageDigest: true });
		assert.equal((await readChainMarker(env.stateDir))?.imageDigest, undefined);
		const before = readFileSync(env.imageB);

		await assert.rejects(
			restoreSnapshot({ cwd: env.mountB, chain: CHAIN, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "chain-conflict" &&
				error.message ===
					`"${env.mountB}" holds a worktree of chain "${CHAIN}" that Atomic set up, and Atomic can't tell whether it has unsaved changes: ` +
						"its host gives no content digest for its image (the mount controller's `imageDigest`, or the mount helper's `image-digest`, gave none). " +
						`Nothing was restored; the worktree is mounted again from its image "${env.imageB}", with any changes it holds. ` +
						`To keep any changes, save them first (\`atomic snapshots save --worktree ${quoteShellWord(env.mountB)}\`, or \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(env.mountB)}\` when the chain's head has moved on); ` +
						`then, or right away to discard them, restore generation 2 with \`atomic snapshots restore --into ${quoteShellWord(env.mountB)} --force\` (force: true).`,
		);
		assert.deepEqual(readFileSync(env.imageB), before);
		assert.equal(env.mock.mounted.get(env.mountB), env.imageB, "the refusal mounted the worktree again");

		const forced = await restoreSnapshot({ cwd: env.mountB, chain: CHAIN, force: true, ...env.common });
		assert.equal(forced.status, "restored");
		if (forced.status !== "restored") throw new Error("unreachable");
		assert.deepEqual(readImageSlice(forced.imagePath, BLOCK * 6), Buffer.alloc(BLOCK, 0xbb));
	});

	test("keeps a write that landed while a release save from a copy published, before the worktree was detached", async () => {
		// The host copies the mounted image to save it, so the image it detaches afterwards may hold writes the copy
		// doesn't: no digest of it is recorded as the saved content's.
		const env = await detachedBehindHead({}, (imagePath) => writeImageBlock(imagePath, BLOCK * 9, 0xe9));
		assert.equal((await readChainMarker(env.stateDir))?.imageDigest, undefined);

		await assert.rejects(
			restoreSnapshot({ cwd: env.mountB, chain: CHAIN, ...env.common }),
			(error) => isSnapshotError(error) && error.code === "chain-conflict",
		);
		assert.deepEqual(readImageSlice(env.imageB, BLOCK * 9), Buffer.alloc(BLOCK, 0xe9));
	});
});
