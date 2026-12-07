import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	imageExtensionForFormat,
	initSnapshotWorktree,
	isSnapshotError,
	platformImageFormat,
	quoteShellWord,
	readChainMarker,
	readRestoreMarker,
	resolveWorktreeStateDir,
	restoreSnapshot,
	restoreSnapshotInternal,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	type MockMountOptions,
	mountFolderOlderThanRestore,
	prepareTestBase,
	readImageSlice,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	removeSnapshotSandboxes();
});

const CHAIN = "crash-chain";

async function savedChain(mockOptions: MockMountOptions = {}) {
	const sandbox = createSnapshotSandbox("atomic-crash-");
	const hooks: { onUnmount?: (mountPoint: string, imagePath: string) => void } = {};
	const mock = createMockMount({
		...mockOptions,
		onUnmount: (ctx) => hooks.onUnmount?.(ctx.mountPoint, ctx.imagePath),
	});
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const initA = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(initA.imagePath, BLOCK * 4, 0xaa);
	const gen1 = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	if (!gen1.saved) throw gen1.error;
	return { sandbox, mock, hooks, snapshots, common, prepared, mountA, imageA: initA.imagePath, gen1 };
}

async function stateDirOf(sandbox: SnapshotSandbox, mountPoint: string): Promise<string> {
	return (await resolveWorktreeStateDir(sandbox.imageDir, mountPoint)).stateDir;
}

describe("restore re-checks the worktree right before replacing it", () => {
	test("keeps writes that reached the image while it was being unmounted", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		await mountFolderOlderThanRestore(mountB);
		const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		writeImageBlock(env.imageA, BLOCK * 7, 0xc7);
		assert.equal((await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, true);
		env.hooks.onUnmount = (mountPoint, imagePath) => {
			if (mountPoint === mountB) writeImageBlock(imagePath, BLOCK * 8, 0xd8);
		};
		const stateDir = await stateDirOf(env.sandbox, mountB);
		const message =
			`Local worktree image "${woke.imagePath}" had uncommitted writes flushed on unmount or changed during staging; keeping local files unchanged. ` +
			`Run \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(mountB)}\` to save local edits on a new chain, ` +
			`or \`atomic snapshots restore --chain ${CHAIN} --into ${quoteShellWord(mountB)} --force\` (force: true) to discard local edits and restore.`;

		await assert.rejects(
			restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "chain-conflict" &&
				error.conflict === "head-advanced" &&
				error.headGeneration === 2 &&
				error.expectedGeneration === 1 &&
				error.retryable === false &&
				error.message === message,
		);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 8), Buffer.alloc(BLOCK, 0xd8));
		assert.equal(env.mock.mounted.get(mountB), woke.imagePath);
		assert.equal(await readRestoreMarker(stateDir), undefined);
		assert.equal((await readChainMarker(stateDir))?.generation, 1);

		const kept = await restoreSnapshotInternal({ cwd: mountB, chain: CHAIN, allowOverwrite: false, ...env.common });
		assert.equal(kept.status, "conversation-only");
		if (kept.status !== "conversation-only") throw new Error("unreachable");
		assert.equal(kept.why, "kept");
	}, 120_000);

	test("keeps the restore's record when the worktree with flushed writes can't be mounted again", async () => {
		let refuseMounts = false;
		const env = await savedChain({ failMount: () => (refuseMounts ? new Error("mount refused") : undefined) });
		const mountB = env.sandbox.mount("b");
		await mountFolderOlderThanRestore(mountB);
		const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		writeImageBlock(env.imageA, BLOCK * 7, 0xc7);
		assert.equal((await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, true);
		env.hooks.onUnmount = (mountPoint, imagePath) => {
			if (mountPoint !== mountB) return;
			writeImageBlock(imagePath, BLOCK * 8, 0xd8);
			refuseMounts = true;
		};
		const stateDir = await stateDirOf(env.sandbox, mountB);

		await assert.rejects(
			restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common }),
			(error) => isSnapshotError(error) && error.code === "chain-conflict",
		);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 8), Buffer.alloc(BLOCK, 0xd8));
		assert.equal(env.mock.mounted.has(mountB), false);
		assert.notEqual(
			await readRestoreMarker(stateDir),
			undefined,
			"a save refuses until a restore settles the worktree",
		);
	}, 120_000);

	test("reports writes flushed during unmount without throwing when the open is automatic", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		await mountFolderOlderThanRestore(mountB);
		const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		writeImageBlock(env.imageA, BLOCK * 7, 0xc7);
		assert.equal((await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, true);
		env.hooks.onUnmount = (mountPoint, imagePath) => {
			if (mountPoint === mountB) writeImageBlock(imagePath, BLOCK * 8, 0xd8);
		};

		const degraded = await restoreSnapshotInternal({
			cwd: mountB,
			chain: CHAIN,
			degradeOnError: true,
			...env.common,
		});
		assert.equal(degraded.status, "conversation-only");
		if (degraded.status !== "conversation-only") throw new Error("unreachable");
		assert.equal(degraded.why, "error");
		assert.equal(degraded.error?.code, "chain-conflict");
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 8), Buffer.alloc(BLOCK, 0xd8));
	}, 120_000);

	for (const [surface, fix] of [
		["sdk", " Pass `force: true` to replace it."],
		["cli", " Pass --force to replace it."],
		["rpc", ""],
	] as const) {
		test(`keeps a file that appeared at the target while the image was being staged, naming the caller's force option (${surface})`, async () => {
			const env = await savedChain();
			const mountC = env.sandbox.mount("c");
			const stateDir = await stateDirOf(env.sandbox, mountC);
			const target = join(stateDir, `worktree${imageExtensionForFormat(platformImageFormat())}`);
			env.hooks.onUnmount = (mountPoint) => {
				if (mountPoint === mountC) writeFileSync(target, "someone else's file");
			};
			const restore =
				surface === "sdk"
					? restoreSnapshot({ cwd: mountC, chain: CHAIN, ...env.common })
					: restoreSnapshotInternal({
							cwd: mountC,
							chain: CHAIN,
							...env.common,
							...(surface === "cli" ? { cli: {} } : { surface }),
						});
			await assert.rejects(
				restore,
				(error) =>
					isSnapshotError(error) &&
					error.code === "chain-conflict" &&
					error.retryable === false &&
					error.message ===
						`A local file appeared at "${target}" during restore staging; keeping it unchanged.${fix}`,
			);
			assert.equal(readFileSync(target, "utf8"), "someone else's file");
			assert.deepEqual(
				readdirSync(stateDir).filter((name) => name.startsWith(".atomic-restore-stage-")),
				[],
			);
		}, 120_000);
	}
});
