import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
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
	listSnapshots,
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
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	mountFolderOlderThanRestore,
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
	test("mounts the new image in a folder it prepares first, and passes the mount no host record when there is none", async () => {
		const env = await savedChain();
		const mountC = env.sandbox.mount("c");
		// Like mount(8), the stand-in mount needs the folder to exist; preparing the mount point makes it.
		const mount = env.mock.controller.mount.bind(env.mock.controller);
		let mounted: Record<string, unknown> = {};
		env.mock.controller.mount = async (context) => {
			if (!existsSync(context.mountPoint)) throw new Error(`mount point ${context.mountPoint} does not exist`);
			mounted = { ...context };
			await mount(context);
		};
		env.mock.controller.prepareMountPoint = async (mountPoint) => {
			mkdirSync(mountPoint, { recursive: true });
		};

		const restored = await restoreSnapshot({ cwd: mountC, chain: CHAIN, ...env.common });

		assert.equal(restored.status, "restored", restored.status === "conversation-only" ? restored.message : "");
		assert.equal(mounted.mountPoint, mountC);
		assert.deepEqual(
			["expect", "generation", "chain"].filter((key) => key in mounted),
			[],
		);
	});

	test("keeps the current image when the built image doesn't hash to what the generation recorded", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		const initB = await initSnapshotWorktree({
			cwd: mountB,
			baseId: env.prepared.base.baseId,
			chain: CHAIN,
			...env.common,
		});
		const before = imageIdentity(initB.imagePath);
		// The generation's record names other bytes than its diff builds, with the head naming that record.
		const headFile = join(env.sandbox.storeDir, "heads", `${CHAIN}.json`);
		const head = JSON.parse(readFileSync(headFile, "utf8")) as { manifestKey: string; manifestSha256: string };
		const manifestPath = join(env.sandbox.storeDir, ...head.manifestKey.split("/"));
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { diff: { targetRawSha256: string } };
		const built = manifest.diff.targetRawSha256;
		manifest.diff.targetRawSha256 = "ab".repeat(32);
		const tampered = Buffer.from(JSON.stringify(manifest));
		writeFileSync(manifestPath, tampered);
		head.manifestSha256 = createHash("sha256").update(tampered).digest("hex");
		writeFileSync(headFile, JSON.stringify(head));
		const callsBefore = env.mock.calls.length;

		await assert.rejects(
			restoreSnapshot({ cwd: mountB, chain: CHAIN, force: true, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "corrupt" &&
				error.retryable === false &&
				error.message === `Restored worktree image checksum mismatch (expected ${"ab".repeat(32)}, got ${built}).`,
		);

		assert.deepEqual(imageIdentity(initB.imagePath), before);
		assert.deepEqual(env.mock.calls.slice(callsBefore), []);
		assert.equal(env.mock.mounted.get(mountB), initB.imagePath);
		assert.deepEqual(stagingLeftovers(initB.imagePath), []);
	});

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

	test("does not mount a previous image again after a failed restore when the controller can't tell it was mounted", async () => {
		const env = await savedChain({ withoutIsMounted: true });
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

		const result = await restoreSnapshot({ cwd: mountB, chain: CHAIN, force: true, ...env.common });

		assert.equal(result.status, "conversation-only");
		assert.deepEqual(imageIdentity(initB.imagePath), before);
		assert.deepEqual(env.mock.calls.slice(callsBefore), [
			`unmount:${mountB}`,
			`mount:${mountB}`,
			`unmount:${mountB}`,
		]);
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
		const afterFailure = await listSnapshots({ cwd: env.mountA, chain: CHAIN, ...env.common });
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
		const afterRollback = await listSnapshots({ cwd: env.mountA, chain: CHAIN, ...env.common });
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

describe("a worktree with unsaved changes is mounted again before a restore refuses only when it is its chain's and detached", () => {
	/**
	 * Worktree B restored at generation 1, its image written to since, while A saved generation 2. With `listed`, B's
	 * folder is older than the restore, so the restore records a listing of its files.
	 */
	async function changedBehindHead(listed = false) {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		if (listed) await mountFolderOlderThanRestore(mountB);
		const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		writeImageBlock(env.imageA, BLOCK * 7, 0xcc);
		assert.equal((await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, true);
		await new Promise((resolve) => setTimeout(resolve, 20));
		writeImageBlock(woke.imagePath, BLOCK * 8, 0xdd);
		const advice = (chain: string) =>
			`Run \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(mountB)}\` to save local edits on a new chain, ` +
			`or \`atomic snapshots restore --chain ${chain} --into ${quoteShellWord(mountB)} --force\` (force: true) to discard local edits and restore.`;
		return { ...env, mountB, imageB: woke.imagePath, advice };
	}

	async function refusalOf(run: Promise<unknown>): Promise<string> {
		const error = await run.then(
			() => assert.fail("the restore went ahead"),
			(caught: unknown) => caught,
		);
		assert.ok(isSnapshotError(error) && error.code === "chain-conflict", String(error));
		return error.message;
	}

	test("opening a session leaves a detached worktree detached", async () => {
		const env = await changedBehindHead();
		env.mock.mounted.delete(env.mountB);
		const kept = await restoreSnapshotInternal({
			cwd: env.mountB,
			chain: CHAIN,
			allowOverwrite: false,
			...env.common,
		});
		assert.equal(kept.status, "conversation-only");
		if (kept.status !== "conversation-only") return;
		assert.ok(kept.message.startsWith(`Local worktree image "${env.imageB}" has unsaved changes`), kept.message);
		assert.equal(env.mock.mounted.has(env.mountB), false);
	});

	test("a worktree still mounted isn't mounted again", async () => {
		const env = await changedBehindHead(true);
		writeFileSync(join(env.mountB, "edited-since.txt"), "an edit\n");
		const message = await refusalOf(restoreSnapshot({ cwd: env.mountB, chain: CHAIN, ...env.common }));
		assert.ok(message.startsWith(`Local worktree image "${env.imageB}" has unsaved changes`), message);
	});

	// The folder's own mode is part of its listing; Windows keeps no such mode to change.
	test.skipIf(process.platform === "win32")(
		"a controller that can't tell whether the image is mounted doesn't mount it again",
		async () => {
			const env = await changedBehindHead(true);
			delete env.mock.controller.isMounted;
			// The folder itself changed since its listing was recorded, and it holds no file a mount would hide.
			chmodSync(env.mountB, 0o750);
			const message = await refusalOf(restoreSnapshot({ cwd: env.mountB, chain: CHAIN, ...env.common }));
			assert.ok(message.startsWith(`Local worktree image "${env.imageB}" has unsaved changes`), message);
		},
	);

	test("a worktree with no record of its files is refused while a controller that names mounted images reports it mounted, and restored once it doesn't", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		const controller = env.mock.controller;
		delete controller.isMounted;
		controller.mountedImagePath = async (mountPoint) => env.mock.mounted.get(mountPoint);

		await assert.rejects(
			restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "chain-conflict" &&
				error.message.includes("Atomic has no record of its files to compare with"),
		);
		env.mock.mounted.delete(mountB);
		const again = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		assert.equal(again.status, "current", JSON.stringify(again));
		assert.equal(env.mock.mounted.get(mountB), woke.imagePath);
	});

	test("with a controller that can't tell what is mounted, a restore into a folder that holds files is refused", async () => {
		const env = await savedChain({ withoutIsMounted: true });
		const folder = env.sandbox.mount("full");
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, "notes.txt"), "kept\n");
		await assert.rejects(
			restoreSnapshot({ cwd: folder, chain: CHAIN, ...env.common }),
			(error) => isSnapshotError(error) && error.code === "target-not-empty",
		);
		assert.equal(readFileSync(join(folder, "notes.txt"), "utf8"), "kept\n");
		assert.equal(env.mock.mounted.has(folder), false);
	});

	test("a detached worktree mounted again gets the record the host expects, and nothing when there is none", async () => {
		const env = await changedBehindHead();
		const mount = env.mock.controller.mount.bind(env.mock.controller);
		let mounted: Record<string, unknown> = {};
		env.mock.controller.mount = async (ctx) => {
			mounted = { ...ctx };
			await mount(ctx);
		};
		for (const expect of [undefined, { digest: "d1" }]) {
			env.mock.mounted.delete(env.mountB);
			const message = await refusalOf(
				restoreSnapshot({ cwd: env.mountB, chain: CHAIN, ...(expect ? { expect } : {}), ...env.common }),
			);
			assert.ok(message.startsWith(`Mounted the worktree at "${env.mountB}" again`), message);
			assert.deepEqual(mounted.expect, expect);
			assert.equal("expect" in mounted, expect !== undefined);
		}
	});

	test("a controller that names the image mounted at a folder decides it is detached", async () => {
		const env = await changedBehindHead();
		const controller = env.mock.controller;
		delete controller.isMounted;
		controller.mountedImagePath = async (mountPoint) => env.mock.mounted.get(mountPoint);
		env.mock.mounted.delete(env.mountB);
		const message = await refusalOf(restoreSnapshot({ cwd: env.mountB, chain: CHAIN, ...env.common }));
		assert.ok(message.startsWith(`Mounted the worktree at "${env.mountB}" again from its image`), message);
		assert.equal(env.mock.mounted.get(env.mountB), env.imageB);
	});

	test("a worktree of another chain isn't mounted again, and the refusal names no move of that chain", async () => {
		const env = await changedBehindHead();
		const other = await forkSnapshot({ fromChain: CHAIN, chain: "other-chain", ...env.common });
		assert.equal(other.generation, 1);
		env.mock.mounted.delete(env.mountB);
		const message = await refusalOf(restoreSnapshot({ cwd: env.mountB, chain: "other-chain", ...env.common }));
		assert.equal(
			message,
			`Local worktree image "${env.imageB}" has unsaved changes or belongs to another state; keeping local files ` +
				`unchanged. ${env.advice("other-chain")}`,
		);
		assert.equal(env.mock.mounted.has(env.mountB), false);
	});
	test("a forced rollback of a worktree set up on the chain but never saved restores the older generation", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 5, 0xbb);
		assert.equal((await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, true);
		const mountZ = env.sandbox.mount("z");
		await initSnapshotWorktree({ cwd: mountZ, baseId: env.prepared.base.baseId, chain: CHAIN, ...env.common });

		const report = await rollbackSnapshot({ cwd: mountZ, chain: CHAIN, generation: 1, force: true, ...env.common });

		assert.equal(report.status, "restored", JSON.stringify(report));
		if (report.status !== "restored") return;
		assert.deepEqual(readImageSlice(report.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
		assert.notDeepEqual(readImageSlice(report.imagePath, BLOCK * 5), Buffer.alloc(BLOCK, 0xbb));
	});

	test("a rollback over unsaved changes of a worktree at the head refuses and names no move of the chain", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 5, 0xbb);
		assert.equal((await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, true);
		await new Promise((resolve) => setTimeout(resolve, 20));
		writeImageBlock(env.imageA, BLOCK * 8, 0xdd);
		writeFileSync(join(env.mountA, "unsaved.txt"), "not saved yet");

		const error = await rollbackSnapshot({ cwd: env.mountA, chain: CHAIN, generation: 1, ...env.common }).then(
			() => assert.fail("the rollback went ahead"),
			(caught: unknown) => caught,
		);
		assert.ok(isSnapshotError(error) && error.code === "chain-conflict", String(error));
		assert.ok(
			error.message.startsWith(
				`Local worktree image "${env.imageA}" has unsaved changes or belongs to another state; keeping local files ` +
					`unchanged. Run \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(env.mountA)}\``,
			),
			error.message,
		);
		assert.equal((await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common })).head?.generation, 2);
	});
});

describe("a forced restore of a released worktree at the head", () => {
	test("mounts its image over files written into its folder since, and restores the head over them", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		await mountFolderOlderThanRestore(mountB);
		const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		// Released at the head: the image is detached, and a program then writes into the bare folder.
		env.mock.mounted.delete(mountB);
		writeFileSync(join(mountB, "late.txt"), "written after the release");

		const forced = await restoreSnapshot({ cwd: mountB, chain: CHAIN, force: true, ...env.common });

		assert.equal(forced.status, "restored", forced.status === "conversation-only" ? forced.message : "");
		assert.equal(env.mock.mounted.has(mountB), true);
	});
});

describe("a restore of a newer generation into a released worktree", () => {
	test("refuses files written into its folder since it was released, saying so, and mounts nothing", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		writeImageBlock(env.imageA, BLOCK * 5, 0xbb);
		assert.equal((await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, true);
		// Released: the image is detached, and a program then writes into the bare folder.
		env.mock.mounted.delete(mountB);
		writeFileSync(join(mountB, "late.txt"), "written after the release");
		const callsBefore = env.mock.calls.length;

		const error = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common }).then(
			() => assert.fail("the restore went ahead"),
			(caught: unknown) => caught,
		);

		assert.ok(isSnapshotError(error) && error.code === "target-not-empty", String(error));
		assert.equal(
			error.message,
			`The worktree folder "${mountB}" has files that were written after the worktree was released (late.txt); mounting ` +
				"its image again would hide them, and they aren't in any snapshot. Move them out of the folder, then open the " +
				"session or run the restore again, or pass `force: true` to mount over them anyway.",
		);
		assert.deepEqual(env.mock.calls.slice(callsBefore), []);
	});
});

describe("a restore of a mounted worktree onto an image path that holds nothing yet", () => {
	test("keeps a file that appears at that path while the old image is detached, and mounts nothing there", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		await mountFolderOlderThanRestore(mountB);
		const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		writeImageBlock(env.imageA, BLOCK * 5, 0xbb);
		assert.equal((await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, true);
		const elsewhere = join(dirname(woke.imagePath), "elsewhere.img");
		const unmount = env.mock.controller.unmount.bind(env.mock.controller);
		env.mock.controller.unmount = async (context) => {
			await unmount(context);
			writeFileSync(elsewhere, "another program's file");
		};

		const error = await restoreSnapshot({ cwd: mountB, chain: CHAIN, imagePath: elsewhere, ...env.common }).then(
			() => assert.fail("the restore went ahead"),
			(caught: unknown) => caught,
		);

		assert.ok(isSnapshotError(error) && error.code === "chain-conflict", String(error));
		assert.equal(
			error.message,
			`A local file appeared at "${elsewhere}" during restore staging; keeping it unchanged. Pass \`force: true\` ` +
				`to replace it. "${mountB}" isn't mounted again, because "${elsewhere}" isn't the image that was mounted there.`,
		);
		assert.equal(readFileSync(elsewhere, "utf8"), "another program's file");
		assert.equal(env.mock.mounted.has(mountB), false);
	});
});

describe("a rollback from a worktree whose record isn't the chain's head", () => {
	test("is refused when the record names another generation, snapshot or manifest than the head, and nothing moves", async () => {
		const variants: [string, (head: { generation: number; snapshotId: string; manifestSha256: string }) => object][] =
			[
				["an older generation of the head's snapshot", (head) => ({ generation: head.generation - 1 })],
				["another snapshot at the head's generation", () => ({ snapshotId: "snap-not-the-head" })],
				["another manifest of the head's snapshot", () => ({ manifestSha256: "0".repeat(64) })],
			];
		for (const [what, recordOf] of variants) {
			const env = await savedChain();
			writeImageBlock(env.imageA, BLOCK * 5, 0xbb);
			assert.equal((await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, true, what);
			const head = (await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common })).head!;
			const stateDir = await stateDirOf(env.sandbox, env.mountA);
			const recorded = (await readChainMarker(stateDir))!;
			await writeChainMarker(stateDir, {
				...recorded,
				...recordOf({
					generation: head.generation,
					snapshotId: head.snapshotId,
					manifestSha256: recorded.manifestSha256,
				}),
			});

			const error = await rollbackSnapshot({ cwd: env.mountA, chain: CHAIN, generation: 1, ...env.common }).then(
				() => assert.fail(`the rollback went ahead (${what})`),
				(caught: unknown) => caught,
			);
			assert.ok(isSnapshotError(error) && error.code === "chain-conflict", `${what}: ${String(error)}`);
			assert.equal(error.conflict, "head-advanced", what);
			assert.equal((await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common })).head?.generation, 2, what);
		}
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

		await new Promise((resolve) => setTimeout(resolve, 20));
		writeImageBlock(woke.imagePath, BLOCK * 8, 0xdd);
		// Detached: nothing records its files, so its image file decides. The refusal mounts it again.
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

		// Detached: nothing records its files, so its image file decides.
		env.mock.mounted.delete(mountB);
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
			(error) =>
				isSnapshotError(error) &&
				error.code === "chain-conflict" &&
				error.conflict === undefined &&
				error.expectedGeneration === undefined,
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

	test.skipIf(process.platform === "win32")(
		"refuses to restore into an image folder other accounts can change, and writes nothing there",
		async () => {
			const env = await savedChain();
			const mountB = env.sandbox.mount("b");
			const shared = join(env.sandbox.imageDir, "shared-images");
			mkdirSync(shared);
			chmodSync(shared, 0o777);

			const outcome = await restoreSnapshot({
				cwd: mountB,
				chain: CHAIN,
				imagePath: join(shared, "worktree.img"),
				...env.common,
			});

			assert.equal(outcome.status, "conversation-only", JSON.stringify(outcome));
			if (outcome.status !== "conversation-only") throw new Error("unreachable");
			assert.equal(outcome.error?.code, "state-folder-not-private");
			assert.match(outcome.error?.message ?? "", /Fix it with: chmod go-w /u);
			assert.deepEqual(readdirSync(shared), []);
			assert.equal(env.mock.mounted.get(mountB), undefined);
		},
	);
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
			rollbackSnapshot({ cwd: mountB, chain: CHAIN, generation: 1, ...common }),
			refusal(mountB, 1, `atomic snapshots rollback --generation 1 --worktree ${quoteShellWord(mountB)} --force`),
		);
		await assert.rejects(
			rollbackSnapshot({ cwd: mountB, chain: CHAIN, snapshotId: env.gen1.snapshotId, ...common }),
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
		assert.equal((await listSnapshots({ chain: CHAIN, ...env.common })).generations.length, 2);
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
		// The record the host expects reaches the mount with the generation and chain it names, and only when there is one.
		const mount = env.mock.controller.mount.bind(env.mock.controller);
		let mounted: Record<string, unknown> = {};
		env.mock.controller.mount = async (ctx) => {
			mounted = { ...ctx };
			await mount(ctx);
		};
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
			const named = seen === undefined ? [undefined, undefined] : [1, CHAIN];
			assert.deepEqual([mounted.generation, mounted.chain], named);
			assert.equal("generation" in mounted || "chain" in mounted, seen !== undefined);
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
		if (opened.status !== "current") throw new Error("unreachable");
		assert.deepEqual(env.mock.calls.slice(callsBefore), [`mount:${mountB}`]);
		// It can't say it mounted the worktree again: the controller couldn't say it wasn't mounted.
		assert.equal(opened.mountedAgain, undefined);
		// An explicit restore can tell neither whether it is mounted nor whether its files changed: it refuses.
		await assert.rejects(
			restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common }),
			(error) => isSnapshotError(error) && error.code === "chain-conflict",
		);
	});

	test("a controller that only names the image mounted at a folder says the worktree was mounted again", async () => {
		const env = await savedChain();
		const controller = env.mock.controller;
		delete controller.isMounted;
		controller.mountedImagePath = async (mountPoint) => env.mock.mounted.get(mountPoint);
		env.mock.mounted.delete(env.mountA);

		const again = await restoreSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });

		assert.equal(again.status, "current");
		if (again.status !== "current") throw new Error("unreachable");
		assert.deepEqual(again.mountedAgain, { unsavedChanges: false });
		assert.equal(env.mock.mounted.get(env.mountA), env.imageA);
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
