import assert from "node:assert/strict";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	forkSnapshot,
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshotGenerations,
	quoteShellWord,
	readChainMarker,
	readRestoreMarker,
	resolveWorktreeStateDir,
	restoreSnapshot,
	restoreSnapshotInternal,
	rollbackSnapshot,
	type SnapshotMountController,
	type SnapshotRestoreProgress,
	saveSnapshot,
	snapshotHead,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	readImageSlice,
	recordImageDigestOf,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	removeSnapshotSandboxes();
});

const CHAIN = "chain-1";

async function savedChain(options: { readonly withoutIsMounted?: boolean } = {}) {
	const sandbox = createSnapshotSandbox("atomic-restore-");
	const failNext = new Set<string>();
	const mock = createMockMount({
		withoutIsMounted: options.withoutIsMounted,
		failMount: (ctx) => {
			if (!failNext.has(ctx.mountPoint)) return undefined;
			failNext.delete(ctx.mountPoint);
			return new Error(`mount refused for ${ctx.mountPoint}`);
		},
	});
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const initA = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(initA.imagePath, BLOCK * 4, 0xaa);
	const gen1 = await saveSnapshot({ cwd: mountA, chain: CHAIN, verifyTarget: true, ...common });
	if (!gen1.saved) throw gen1.error;
	return { sandbox, mock, failNext, snapshots, common, prepared, mountA, imageA: initA.imagePath, gen1 };
}

async function stateDirOf(sandbox: SnapshotSandbox, mountPoint: string): Promise<string> {
	return (await resolveWorktreeStateDir(sandbox.imageDir, mountPoint)).stateDir;
}

function manifestOf(sandbox: SnapshotSandbox, snapshotId: string) {
	return JSON.parse(readFileSync(join(sandbox.storeDir, "manifests", `${snapshotId}.json`), "utf8")) as {
		diff: { chunks: { dataKey: string }[] };
	};
}

function stagingLeftovers(imagePath: string): string[] {
	const dir = dirname(imagePath);
	const names = readdirSync(dir).filter(
		(name) => name.startsWith(".atomic-restore-stage-") || name.startsWith(".atomic-restore-prev-"),
	);
	const tmpRoot = join(dir, ".atomic-restore-tmp");
	if (existsSync(tmpRoot)) names.push(...readdirSync(tmpRoot).map((name) => `.atomic-restore-tmp/${name}`));
	return names;
}

function imageIdentity(imagePath: string): { readonly bytes: Buffer; readonly ino: bigint } {
	return { bytes: readFileSync(imagePath), ino: statSync(imagePath, { bigint: true }).ino };
}

describe("restore stages and verifies before replacing the worktree image", () => {
	test("keeps the current image, mount and markers when a stored chunk is missing", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		const initB = await initSnapshotWorktree({
			cwd: mountB,
			baseId: env.prepared.base.baseId,
			chain: CHAIN,
			...env.common,
		});
		writeImageBlock(initB.imagePath, BLOCK * 9, 0x42);
		const before = imageIdentity(initB.imagePath);
		const chunkKey = manifestOf(env.sandbox, env.gen1.snapshotId).diff.chunks[0]!.dataKey;
		rmSync(join(env.sandbox.storeDir, ...chunkKey.split("/")));
		const callsBefore = env.mock.calls.length;

		await assert.rejects(
			restoreSnapshot({ cwd: mountB, chain: CHAIN, force: true, ...env.common }),
			(error) =>
				isSnapshotError(error) && error.code === "corrupt" && /is missing from storage/u.test(error.message),
		);

		assert.deepEqual(imageIdentity(initB.imagePath), before);
		assert.deepEqual(env.mock.calls.slice(callsBefore), []);
		assert.equal(env.mock.mounted.get(mountB), initB.imagePath);
		const stateDir = await stateDirOf(env.sandbox, mountB);
		assert.equal(await readRestoreMarker(stateDir), undefined);
		assert.equal((await readChainMarker(stateDir))?.generation, 0);
		assert.deepEqual(stagingLeftovers(initB.imagePath), []);

		const degraded = await restoreSnapshotInternal({
			cwd: mountB,
			chain: CHAIN,
			force: true,
			degradeOnError: true,
			...env.common,
		});
		assert.equal(degraded.status, "conversation-only");
		if (degraded.status !== "conversation-only") throw new Error("unreachable");
		assert.equal(degraded.why, "error");
		assert.equal(degraded.error?.code, "corrupt");
		assert.deepEqual(imageIdentity(initB.imagePath), before);
	});

	test("puts the previous image back and remounts it when the restored image cannot be mounted", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		const initB = await initSnapshotWorktree({
			cwd: mountB,
			baseId: env.prepared.base.baseId,
			chain: CHAIN,
			...env.common,
		});
		const before = imageIdentity(initB.imagePath);
		env.failNext.add(mountB);
		const callsBefore = env.mock.calls.length;

		// Nothing records the new worktree's files, so the restore over it is forced.
		const result = await restoreSnapshot({ cwd: mountB, chain: CHAIN, force: true, ...env.common });

		assert.equal(result.status, "conversation-only");
		if (result.status !== "conversation-only") throw new Error("unreachable");
		assert.equal(result.why, "error");
		assert.match(result.message, /mount refused/u);
		assert.deepEqual(imageIdentity(initB.imagePath), before);
		assert.deepEqual(env.mock.calls.slice(callsBefore), [
			`unmount:${mountB}`,
			`mount:${mountB}`,
			`unmount:${mountB}`,
			`mount:${mountB}`,
		]);
		assert.equal(env.mock.mounted.get(mountB), initB.imagePath);
		const stateDir = await stateDirOf(env.sandbox, mountB);
		assert.equal(await readRestoreMarker(stateDir), undefined);
		assert.equal((await readChainMarker(stateDir))?.generation, 0);
		assert.deepEqual(stagingLeftovers(initB.imagePath), []);
	});

	test("does not remount a previous image that was not mounted before the failed restore", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		const initB = await initSnapshotWorktree({
			cwd: mountB,
			baseId: env.prepared.base.baseId,
			chain: CHAIN,
			...env.common,
		});
		env.mock.mounted.delete(mountB);
		// Detached, as a save that leaves it detached records the host's content digest of it.
		recordImageDigestOf(await stateDirOf(env.sandbox, mountB));
		env.failNext.add(mountB);
		const callsBefore = env.mock.calls.length;

		const result = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });

		assert.equal(result.status, "conversation-only");
		assert.deepEqual(env.mock.calls.slice(callsBefore), [
			`unmount:${mountB}`,
			`mount:${mountB}`,
			`unmount:${mountB}`,
		]);
		assert.equal(env.mock.mounted.has(mountB), false);
		assert.ok(existsSync(initB.imagePath));
	});

	test("leaves an unfinished-restore marker that blocks saving when a first restore cannot be mounted", async () => {
		const env = await savedChain();
		const mountC = env.sandbox.mount("c");
		env.failNext.add(mountC);

		const failed = await restoreSnapshot({ cwd: mountC, chain: CHAIN, ...env.common });
		assert.equal(failed.status, "conversation-only");

		const stateDir = await stateDirOf(env.sandbox, mountC);
		assert.equal(existsSync(join(stateDir, "worktree.img")), false);
		const marker = await readRestoreMarker(stateDir);
		assert.equal(marker?.chain, CHAIN);
		assert.equal(marker?.snapshotId, env.gen1.snapshotId);
		assert.equal(marker?.generation, 1);

		const refused = await saveSnapshot({ cwd: mountC, chain: CHAIN, ...env.common });
		assert.equal(refused.saved, false);
		if (refused.saved) throw new Error("unreachable");
		assert.equal(refused.error.code, "restore-incomplete");
		assert.deepEqual(refused.omitted, [{ reason: "restore-incomplete" }]);
		const state = await snapshotHead({ cwd: mountC, chain: CHAIN, ...env.common });
		assert.equal(state.saved, false);
		if (state.saved) throw new Error("unreachable");
		assert.deepEqual(state.omitted, [{ reason: "restore-incomplete" }]);
		assert.equal(state.snapshotId, env.gen1.snapshotId);

		const retried = await restoreSnapshot({ cwd: mountC, chain: CHAIN, ...env.common });
		assert.equal(retried.status, "restored");
		if (retried.status !== "restored") throw new Error("unreachable");
		assert.deepEqual(readImageSlice(retried.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
		assert.equal(await readRestoreMarker(stateDir), undefined);
		const after = await snapshotHead({ cwd: mountC, chain: CHAIN, ...env.common });
		assert.equal(after.saved, true);
	});

	test("rolls back to an older generation only after the mount succeeds", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(gen2.saved, true);
		const mountD = env.sandbox.mount("d");
		env.failNext.add(mountD);

		const failed = await restoreSnapshot({ cwd: mountD, chain: CHAIN, generation: 1, ...env.common });
		assert.equal(failed.status, "conversation-only");
		const afterFailure = await listSnapshotGenerations({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(afterFailure.head?.generation, 2);
		assert.deepEqual(
			afterFailure.generations.map((g) => g.generation),
			[1, 2],
		);

		const rolled = await restoreSnapshot({ cwd: mountD, chain: CHAIN, generation: 1, ...env.common });
		assert.equal(rolled.status, "restored");
		if (rolled.status !== "restored") throw new Error("unreachable");
		assert.equal(rolled.generation, 3);
		assert.equal(rolled.skippedUnacknowledged, 2);
		assert.deepEqual(readImageSlice(rolled.imagePath, BLOCK * 6), Buffer.alloc(BLOCK, 0));
		assert.deepEqual(readImageSlice(rolled.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
		const afterRollback = await listSnapshotGenerations({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(afterRollback.head?.generation, 3);
	});

	test("names the newest generation and how to list the others when the requested one does not exist", async () => {
		const env = await savedChain();
		const mountE = env.sandbox.mount("e");
		await assert.rejects(
			restoreSnapshot({ cwd: mountE, chain: CHAIN, generation: 9, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "generation-not-found" &&
				error.message ===
					`Generation 9 does not exist on chain "${CHAIN}"; its newest generation is 1. Run \`atomic snapshots list --chain ${CHAIN}\` to see the generations you can restore or fork.`,
		);
		await assert.rejects(
			restoreSnapshot({ cwd: mountE, chain: CHAIN, snapshotId: "snap-nope", ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "generation-not-found" &&
				error.message ===
					`Snapshot "snap-nope" does not exist on chain "${CHAIN}"; its newest generation is 1. Run \`atomic snapshots list --chain ${CHAIN}\` to see the generations you can restore or fork.`,
		);
		const bySnapshot = await restoreSnapshot({
			cwd: mountE,
			chain: CHAIN,
			snapshotId: env.gen1.snapshotId,
			...env.common,
		});
		assert.equal(bySnapshot.status, "restored");
		if (bySnapshot.status !== "restored") throw new Error("unreachable");
		assert.equal(bySnapshot.generation, 1);
		assert.equal(bySnapshot.skippedUnacknowledged, undefined);
	});
});

describe("restore protects local work", () => {
	test("refuses to discard unsaved edits unless forced", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		writeImageBlock(env.imageA, BLOCK * 7, 0xcc);
		assert.equal((await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, true);

		// The host's content digest of the image, as a save that left it detached records it; an edit made since changes it.
		recordImageDigestOf(await stateDirOf(env.sandbox, mountB));
		await new Promise((resolve) => setTimeout(resolve, 20));
		writeImageBlock(woke.imagePath, BLOCK * 8, 0xdd);
		// Detached: its digest no longer matches the recorded one, so the restore refuses, and mounts it again.
		env.mock.mounted.delete(mountB);
		const advice =
			`Run \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(mountB)}\` to save local edits on a new chain, ` +
			`or \`atomic snapshots restore --chain ${CHAIN} --into ${quoteShellWord(mountB)} --force\` (force: true) to discard local edits and restore.`;
		let headSaved = "";

		await assert.rejects(restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common }), (error) => {
			if (!isSnapshotError(error)) return false;
			headSaved = error.headUpdatedAt ?? "";
			return (
				error.code === "chain-conflict" &&
				error.conflict === "head-advanced" &&
				error.headGeneration === 2 &&
				error.expectedGeneration === 1 &&
				error.message ===
					`Mounted the worktree at "${mountB}" again from its image "${woke.imagePath}", with its unsaved changes; nothing was restored. ` +
						`Chain "${CHAIN}" moved on to generation 2 (saved ${headSaved} from another worktree or machine) since this worktree's generation 1. ${advice}`
			);
		});
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 8), Buffer.alloc(BLOCK, 0xdd));

		const kept = await restoreSnapshotInternal({ cwd: mountB, chain: CHAIN, allowOverwrite: false, ...env.common });
		assert.deepEqual(kept, {
			status: "conversation-only",
			why: "kept",
			message:
				`Local worktree image "${woke.imagePath}" has unsaved changes or belongs to another state; keeping local files unchanged. ` +
				`Chain "${CHAIN}" moved on to generation 2 (saved ${headSaved} from another worktree or machine) since this worktree's generation 1. ${advice}`,
		});
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 8), Buffer.alloc(BLOCK, 0xdd));

		const forced = await restoreSnapshot({ cwd: mountB, chain: CHAIN, force: true, ...env.common });
		assert.equal(forced.status, "restored");
		if (forced.status !== "restored") throw new Error("unreachable");
		assert.equal(forced.generation, 2);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 8), Buffer.alloc(BLOCK, 0));
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 7), Buffer.alloc(BLOCK, 0xcc));
	});

	test("mounts a detached worktree again with its unsaved changes when its chain moved on, and a fork onto a new chain saves them", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		// Another worktree saves generation 2 while this one has unsaved changes and its image is detached, as after a
		// save stopped while it had the image detached.
		writeImageBlock(env.imageA, BLOCK * 7, 0xcc);
		assert.equal((await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, true);
		// The host's content digest of the image, as a save that left it detached records it; the edit since changes it.
		recordImageDigestOf(await stateDirOf(env.sandbox, mountB));
		await new Promise((resolve) => setTimeout(resolve, 20));
		writeImageBlock(woke.imagePath, BLOCK * 8, 0xdd);
		env.mock.mounted.delete(mountB);

		let headSaved = "";
		await assert.rejects(restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common }), (error) => {
			if (!isSnapshotError(error)) return false;
			headSaved = error.headUpdatedAt ?? "";
			return (
				error.code === "chain-conflict" &&
				error.conflict === "head-advanced" &&
				error.message ===
					`Mounted the worktree at "${mountB}" again from its image "${woke.imagePath}", with its unsaved changes; nothing was restored. ` +
						`Chain "${CHAIN}" moved on to generation 2 (saved ${headSaved} from another worktree or machine) since this worktree's generation 1. ` +
						`Run \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(mountB)}\` to save local edits on a new chain, ` +
						`or \`atomic snapshots restore --chain ${CHAIN} --into ${quoteShellWord(mountB)} --force\` (force: true) to discard local edits and restore.`
			);
		});
		assert.equal(env.mock.mounted.get(mountB), woke.imagePath);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 8), Buffer.alloc(BLOCK, 0xdd));

		const forked = await forkSnapshot({ cwd: mountB, newChain: true, ...env.common });
		assert.equal(forked.generation, 1);
		const mountC = env.sandbox.mount("c");
		const fresh = await restoreSnapshot({ cwd: mountC, chain: forked.chain, ...env.common });
		if (fresh.status !== "restored") throw new Error(`unexpected ${fresh.status}`);
		assert.deepEqual(readImageSlice(fresh.imagePath, BLOCK * 8), Buffer.alloc(BLOCK, 0xdd));
		assert.deepEqual(readImageSlice(fresh.imagePath, BLOCK * 7), Buffer.alloc(BLOCK, 0));
	});

	test("moves a clean worktree that is behind to the newest generation without force", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		writeImageBlock(env.imageA, BLOCK * 7, 0xcc);
		assert.equal((await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, true);

		// Detached, as a save that leaves it detached records the host's content digest of it, which then decides.
		env.mock.mounted.delete(mountB);
		recordImageDigestOf(await stateDirOf(env.sandbox, mountB));
		const caughtUp = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		assert.equal(caughtUp.status, "restored");
		if (caughtUp.status !== "restored") throw new Error("unreachable");
		assert.equal(caughtUp.generation, 2);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 7), Buffer.alloc(BLOCK, 0xcc));
	});

	test("refuses to replace an existing file the worktree marker does not own", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		const foreign = join(env.sandbox.imageDir, "foreign.img");
		writeFileSync(foreign, "someone else's image");

		await assert.rejects(
			restoreSnapshot({ cwd: mountB, chain: CHAIN, imagePath: foreign, ...env.common }),
			(error) => isSnapshotError(error) && error.code === "chain-conflict" && error.expectedGeneration === 0,
		);
		assert.equal(readFileSync(foreign, "utf8"), "someone else's image");

		const forced = await restoreSnapshot({
			cwd: mountB,
			chain: CHAIN,
			imagePath: foreign,
			force: true,
			...env.common,
		});
		assert.equal(forced.status, "restored");
		assert.deepEqual(readImageSlice(foreign, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
	});
});

/**
 * A chain at generation 1 and a second worktree restored from it by a host's controller that mounts a private copy of
 * the image, as a copy-attaching host does: the worktree's edits land in the copy, the image file never moves, and a
 * detach throws the copy away. Atomic records no listing of its files.
 */
async function copyAttachedWorktree() {
	const env = await savedChain();
	const copies = new Map<string, string>();
	const calls: string[] = [];
	const controller: SnapshotMountController = {
		...env.mock.controller,
		async mount(ctx) {
			calls.push(`mount:${ctx.mountPoint}`);
			mkdirSync(ctx.mountPoint, { recursive: true });
			const copy = `${ctx.imagePath}.attached`;
			copyFileSync(ctx.imagePath, copy);
			copies.set(ctx.mountPoint, copy);
		},
		async unmount(ctx) {
			calls.push(`unmount:${ctx.mountPoint}`);
			const copy = copies.get(ctx.mountPoint);
			if (copy !== undefined) rmSync(copy, { force: true });
			copies.delete(ctx.mountPoint);
		},
		isMounted: async (mountPoint) => copies.has(mountPoint),
	};
	const common = { ...env.common, snapshots: { ...env.snapshots, mountController: controller } };
	const mountB = env.sandbox.mount("b");
	const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...common });
	if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
	const marker = await readChainMarker(await stateDirOf(env.sandbox, mountB));
	assert.equal(marker?.worktreeListingDigest, undefined);
	const copy = copies.get(mountB)!;
	writeImageBlock(copy, BLOCK * 6, 0xcc);
	return { env, common, mountB, copy, calls };
}

describe("an explicit restore or rollback over a worktree a host's controller mounted, with no record of its files", () => {
	/** The refusal, naming the command that forces what was asked: the head, a generation, or a rollback. */
	const refusal = (mountPoint: string, generation: number, forced: string) => (error: unknown) =>
		isSnapshotError(error) &&
		error.code === "chain-conflict" &&
		error.message ===
			`"${mountPoint}" holds a worktree of chain "${CHAIN}" that Atomic set up, and Atomic can't tell whether it has unsaved changes: ` +
				"its image is attached, and Atomic has no record of its files to compare with. Once the host reports the image unmounted, a content digest from it (`imageDigest`) can show the image untouched. Nothing was restored. " +
				`To keep any changes, save them first (\`atomic snapshots save --worktree ${quoteShellWord(mountPoint)}\`, or \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(mountPoint)}\` when the chain's head has moved on); ` +
				`then, or right away to discard them, restore generation ${generation} with \`${forced}\` (force: true).`;

	test("refuses at the same head, after another worktree published a new head, and for an older generation, touching nothing", async () => {
		const { env, common, mountB, copy, calls } = await copyAttachedWorktree();
		const callsBefore = calls.length;
		await assert.rejects(
			restoreSnapshot({ cwd: mountB, chain: CHAIN, ...common }),
			refusal(mountB, 1, `atomic snapshots restore --into ${quoteShellWord(mountB)} --force`),
		);

		// Another worktree publishes generation 2: restoring the edited worktree would replace it.
		writeImageBlock(env.imageA, BLOCK * 8, 0xdd);
		const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(gen2.saved && gen2.generation === 2);
		await assert.rejects(
			restoreSnapshot({ cwd: mountB, chain: CHAIN, ...common }),
			refusal(mountB, 2, `atomic snapshots restore --into ${quoteShellWord(mountB)} --force`),
		);
		await assert.rejects(
			rollbackSnapshot({ cwd: mountB, chain: CHAIN, to: 1, ...common }),
			refusal(mountB, 1, `atomic snapshots rollback --generation 1 --worktree ${quoteShellWord(mountB)} --force`),
		);
		await assert.rejects(
			rollbackSnapshot({ cwd: mountB, chain: CHAIN, to: env.gen1.snapshotId, ...common }),
			refusal(
				mountB,
				1,
				`atomic snapshots rollback --snapshot ${env.gen1.snapshotId} --worktree ${quoteShellWord(mountB)} --force`,
			),
		);
		await assert.rejects(
			restoreSnapshot({ cwd: mountB, chain: CHAIN, generation: 1, ...common }),
			refusal(mountB, 1, `atomic snapshots restore --generation 1 --into ${quoteShellWord(mountB)} --force`),
		);

		assert.deepEqual(calls.slice(callsBefore), []);
		assert.deepEqual(readImageSlice(copy, BLOCK * 6), Buffer.alloc(BLOCK, 0xcc));
		assert.equal((await listSnapshotGenerations({ chain: CHAIN, ...env.common })).generations.length, 2);
	});

	test("--force replaces it with the generation asked for", async () => {
		const { env, common, mountB, copy } = await copyAttachedWorktree();
		writeImageBlock(env.imageA, BLOCK * 8, 0xdd);
		const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(gen2.saved && gen2.generation === 2);

		const forced = await restoreSnapshot({ cwd: mountB, chain: CHAIN, force: true, ...common });
		assert.equal(forced.status, "restored");
		assert.deepEqual(readImageSlice(copy, BLOCK * 6), Buffer.alloc(BLOCK, 0x00));
		assert.deepEqual(readImageSlice(copy, BLOCK * 8), Buffer.alloc(BLOCK, 0xdd));
	});
});

describe("restore of a worktree that is already current", () => {
	test("re-creates a missing image instead of reporting it current", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		const opened = await restoreSnapshotInternal({ cwd: mountB, chain: CHAIN, allowOverwrite: false, ...env.common });
		assert.equal(opened.status, "current");

		rmSync(woke.imagePath);
		// The image is gone, and the controller has nothing mounted there.
		env.mock.mounted.delete(mountB);
		const again = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		assert.equal(again.status, "restored");
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
	});

	test("mounts a current image that is not mounted and passes the host expectation through", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);

		// Opening a session finds it mounted and current. (An explicit restore refuses: nothing records its files.)
		const callsBefore = env.mock.calls.length;
		const stillMounted = await restoreSnapshotInternal({
			cwd: mountB,
			chain: CHAIN,
			allowOverwrite: false,
			...env.common,
		});
		assert.deepEqual(stillMounted, {
			status: "current",
			snapshotId: env.gen1.snapshotId,
			chain: CHAIN,
			generation: 1,
			baseId: env.prepared.base.baseId,
		});
		assert.deepEqual(env.mock.calls.slice(callsBefore), []);

		const cases: [NodeJS.ProcessEnv, unknown, unknown][] = [
			[{ ATOMIC_SNAPSHOTS_EXPECT: '{"digest":"d1"}' }, undefined, { digest: "d1" }],
			[{ ATOMIC_SNAPSHOTS_EXPECT: "  plain-token  " }, undefined, "plain-token"],
			[{ ATOMIC_SNAPSHOTS_EXPECT: '{"digest":"d1"}' }, { explicit: true }, { explicit: true }],
			[{ ATOMIC_SNAPSHOTS_EXPECT: "   " }, undefined, undefined],
		];
		for (const [env2, expect, seen] of cases) {
			env.mock.mounted.delete(mountB);
			const current = await restoreSnapshot({
				cwd: mountB,
				chain: CHAIN,
				snapshots: env.snapshots,
				agentDir: env.sandbox.agentDir,
				env: env2,
				...(expect !== undefined ? { expect } : {}),
			});
			assert.equal(current.status, "current");
			assert.equal(env.mock.mounted.get(mountB), woke.imagePath);
			assert.deepEqual(env.mock.expects.at(-1), seen);
		}
	});

	test("a session opening mounts again when the controller cannot tell whether the image is mounted", async () => {
		const env = await savedChain({ withoutIsMounted: true });
		const mountB = env.sandbox.mount("b");
		const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		const callsBefore = env.mock.calls.length;
		const opened = await restoreSnapshotInternal({ cwd: mountB, chain: CHAIN, allowOverwrite: false, ...env.common });
		assert.equal(opened.status, "current");
		assert.deepEqual(env.mock.calls.slice(callsBefore), [`mount:${mountB}`]);
		// An explicit restore can tell neither whether it is mounted nor whether its files changed: it refuses.
		await assert.rejects(
			restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common }),
			(error) => isSnapshotError(error) && error.code === "chain-conflict",
		);
	});

	test("an explicit restore over a worktree with no record of its files refuses and touches nothing, and --force restores it", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		// The host's controller mounted it, and Atomic has no listing of its files: an edit no save holds can't be told.
		writeImageBlock(woke.imagePath, BLOCK * 6, 0xcc);
		const callsBefore = env.mock.calls.length;
		await assert.rejects(
			restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "chain-conflict" &&
				error.message ===
					`"${mountB}" holds a worktree of chain "${CHAIN}" that Atomic set up, and Atomic can't tell whether it has unsaved changes: ` +
						"its image is attached, and Atomic has no record of its files to compare with. Once the host reports the image unmounted, a content digest from it (`imageDigest`) can show the image untouched. Nothing was restored. " +
						`To keep any changes, save them first (\`atomic snapshots save --worktree ${quoteShellWord(mountB)}\`, or \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(mountB)}\` when the chain's head has moved on); ` +
						`then, or right away to discard them, restore generation 1 with \`atomic snapshots restore --into ${quoteShellWord(mountB)} --force\` (force: true).`,
		);
		assert.deepEqual(env.mock.calls.slice(callsBefore), []);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 6), Buffer.alloc(BLOCK, 0xcc));

		// Opening a session keeps the worktree as it is.
		const opened = await restoreSnapshotInternal({ cwd: mountB, chain: CHAIN, allowOverwrite: false, ...env.common });
		assert.equal(opened.status, "current");
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 6), Buffer.alloc(BLOCK, 0xcc));

		const forced = await restoreSnapshot({ cwd: mountB, chain: CHAIN, force: true, ...env.common });
		assert.equal(forced.status, "restored");
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 6), Buffer.alloc(BLOCK, 0x00));
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
	});

	test("reports progress through each phase and finishes on mount", async () => {
		const env = await savedChain();
		const events: SnapshotRestoreProgress[] = [];
		const woke = await restoreSnapshot({
			cwd: env.sandbox.mount("p"),
			chain: CHAIN,
			onProgress: (p) => events.push(p),
			...env.common,
		});
		assert.equal(woke.status, "restored");
		const phases = events.map((e) => e.phase).filter((phase, i, all) => i === 0 || all[i - 1] !== phase);
		assert.deepEqual(phases, ["base-download", "diff-download", "apply", "mount"]);
		const last = events.at(-1)!;
		assert.equal(last.phase, "mount");
		assert.equal(last.filesDone, 1);
		assert.equal(last.filesTotal, 1);
		assert.equal(last.bytesDone, last.bytesTotal);
		assert.ok(events.filter((e) => e.phase !== "mount").every((e) => e.filesDone === 0));
	});
});
