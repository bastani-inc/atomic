import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";

/**
 * While `refuse` is set, moving init's fresh copy into a worktree image's place fails as if the folder refused it; while
 * `failAfterMove` is set, the move happens and then reports an error, as a move whose completion couldn't be confirmed.
 */
const installFault = vi.hoisted(() => ({ refuse: false, failAfterMove: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const rename = (async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
		// Only the move of the staged copy (".atomic-clone-*.tmp") to the image path, not the copy's own staging.
		const installing = String(from).includes(".atomic-clone-") && !String(to).endsWith(".tmp");
		if (installFault.refuse && installing) {
			throw Object.assign(new Error(`EACCES: permission denied, rename '${String(from)}'`), { code: "EACCES" });
		}
		if (installFault.failAfterMove && installing) {
			await actual.rename(from, to);
			throw Object.assign(new Error(`EIO: i/o error, rename '${String(from)}'`), { code: "EIO" });
		}
		return await actual.rename(from, to);
	}) as typeof actual.rename;
	return { ...actual, rename, default: { ...actual, rename } };
});

import { quoteShellWord, readBackingFileStamp } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	imageExtensionForFormat,
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshots,
	platformImageFormat,
	readChainMarker,
	readRestoreMarker,
	resolveWorktreeStateDir,
	restoreSnapshot,
	restoreSnapshotInternal,
	rollbackSnapshotInternal,
	saveSnapshot,
	saveSnapshotInternal,
	snapshotHead,
	writeRestoreMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	pendingSaveMarkerPath,
	readPendingSaveMarker,
	tempOwnerTag,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	type MockMountOptions,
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

function readJson(path: string): Record<string, unknown> {
	return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

describe("a save that committed but did not record it locally", () => {
	async function crashedAfterCommit(mockOptions: MockMountOptions = {}) {
		const env = await savedChain(mockOptions);
		const stateDir = await stateDirOf(env.sandbox, env.mountA);
		const before = readFileSync(join(stateDir, "chain.json"));
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		if (!gen2.saved) throw gen2.error;
		const after = readFileSync(join(stateDir, "chain.json"));
		writeFileSync(join(stateDir, "chain.json"), before);
		writeFileSync(pendingSaveMarkerPath(stateDir), after);
		return { ...env, stateDir, gen2 };
	}

	test("is adopted by the next save instead of being reported as a conflict", async () => {
		const env = await crashedAfterCommit();
		const again = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(again.saved, true, again.saved ? "" : again.error.message);
		if (!again.saved) throw new Error("unreachable");
		assert.equal(again.unchanged, true);
		assert.equal(again.generation, 2);
		assert.equal(again.snapshotId, env.gen2.snapshotId);
		assert.equal((await readChainMarker(env.stateDir))?.generation, 2);
		assert.equal(existsSync(pendingSaveMarkerPath(env.stateDir)), false);
	});

	test("is dropped by an init --force that replaces the worktree's image, so no later save adopts it", async () => {
		const env = await crashedAfterCommit();
		await initSnapshotWorktree({
			cwd: env.mountA,
			baseId: env.prepared.base.baseId,
			chain: CHAIN,
			force: true,
			...env.common,
		});
		assert.equal(existsSync(pendingSaveMarkerPath(env.stateDir)), false);
		assert.equal((await readChainMarker(env.stateDir))?.generation, 0);
	});

	test("is dropped before init --force puts a fresh image in place, so an init that fails after it never lets a save publish that image", async () => {
		let failing = false;
		const env = await crashedAfterCommit({
			failMount: () => (failing ? new Error("the host couldn't mount it") : undefined),
		});
		failing = true;
		await assert.rejects(
			initSnapshotWorktree({
				cwd: env.mountA,
				baseId: env.prepared.base.baseId,
				chain: CHAIN,
				force: true,
				...env.common,
			}),
			/couldn't mount/u,
		);
		failing = false;
		assert.equal(existsSync(pendingSaveMarkerPath(env.stateDir)), false);
		assert.equal((await readChainMarker(env.stateDir))?.generation, 0);

		// The save that follows refuses rather than adopt generation 2 for the fresh copy and publish it as generation 3.
		const after = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(after.saved, false);
		const head = await listSnapshots({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(head.head?.generation, 2);
	});

	test("stays for the next save when init --force can't put its fresh image in place", async () => {
		const env = await crashedAfterCommit();
		const image = readFileSync(env.imageA);
		installFault.refuse = true;
		try {
			await assert.rejects(
				initSnapshotWorktree({
					cwd: env.mountA,
					baseId: env.prepared.base.baseId,
					chain: CHAIN,
					force: true,
					...env.common,
				}),
				/EACCES/u,
			);
		} finally {
			installFault.refuse = false;
		}
		assert.deepEqual(readFileSync(env.imageA), image);
		assert.equal(existsSync(pendingSaveMarkerPath(env.stateDir)), true);
		assert.equal((await readChainMarker(env.stateDir))?.generation, 1);
		const again = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(again.saved, true, again.saved ? "" : again.error.message);
		if (!again.saved) throw new Error("unreachable");
		assert.equal(again.generation, 2);
		assert.equal(again.snapshotId, env.gen2.snapshotId);
	});

	test("leaves a worktree with no markers without any when init --force can't put its fresh image in place", async () => {
		const env = await crashedAfterCommit();
		rmSync(join(env.stateDir, "chain.json"));
		rmSync(pendingSaveMarkerPath(env.stateDir));
		installFault.refuse = true;
		try {
			await assert.rejects(
				initSnapshotWorktree({
					cwd: env.mountA,
					baseId: env.prepared.base.baseId,
					chain: CHAIN,
					force: true,
					...env.common,
				}),
				/EACCES/u,
			);
		} finally {
			installFault.refuse = false;
		}
		assert.equal(existsSync(join(env.stateDir, "chain.json")), false);
		assert.equal(existsSync(pendingSaveMarkerPath(env.stateDir)), false);
	});

	test("is not put back once init --force's fresh image took the image path, though the move reported an error", async () => {
		const env = await crashedAfterCommit();
		installFault.failAfterMove = true;
		try {
			await assert.rejects(
				initSnapshotWorktree({
					cwd: env.mountA,
					baseId: env.prepared.base.baseId,
					chain: CHAIN,
					force: true,
					...env.common,
				}),
				/EIO/u,
			);
		} finally {
			installFault.failAfterMove = false;
		}
		// The image path holds the fresh copy, which only init's own marker describes.
		assert.equal((await readChainMarker(env.stateDir))?.generation, 0);
		assert.equal(existsSync(pendingSaveMarkerPath(env.stateDir)), false);
	});

	test("is reported when the state is read, which changes neither marker", async () => {
		const env = await crashedAfterCommit();
		const state = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(state.saved, true);
		if (!state.saved) throw new Error("unreachable");
		assert.equal(state.generation, 2);
		assert.equal(state.snapshotId, env.gen2.snapshotId);
		// Reading the state holds no lock of the worktree: the next save or restore adopts it.
		assert.equal((await readChainMarker(env.stateDir))?.generation, 1);
		assert.equal(existsSync(pendingSaveMarkerPath(env.stateDir)), true);
	});

	test("is adopted by a restore, which then finds the worktree current", async () => {
		const env = await crashedAfterCommit();
		const restored = await restoreSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(restored.status, "current");
		assert.equal((await readChainMarker(env.stateDir))?.generation, 2);
		assert.equal(existsSync(pendingSaveMarkerPath(env.stateDir)), false);
	});

	test("is dropped by a restore when its chain, generation, snapshot or manifest isn't the head's", async () => {
		const env = await crashedAfterCommit();
		const own = readFileSync(join(env.stateDir, "chain.json"));
		const pending = readJson(pendingSaveMarkerPath(env.stateDir));
		const variants = [
			{ chain: "another-chain" },
			{ generation: 9 },
			{ snapshotId: `snap-${"0".repeat(32)}` },
			{ manifestSha256: "0".repeat(64) },
		];
		for (const variant of variants) {
			writeFileSync(join(env.stateDir, "chain.json"), own);
			writeFileSync(pendingSaveMarkerPath(env.stateDir), JSON.stringify({ ...pending, ...variant }));
			await restoreSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common }).catch(() => undefined);
			const what = JSON.stringify(variant);
			assert.equal(existsSync(pendingSaveMarkerPath(env.stateDir)), false, what);
			assert.equal((await readChainMarker(env.stateDir))?.generation, 1, what);
		}
	});

	test("is dropped when it does not match the chain head, and the conflict is reported", async () => {
		const env = await crashedAfterCommit();
		const pending = readJson(pendingSaveMarkerPath(env.stateDir));
		writeFileSync(pendingSaveMarkerPath(env.stateDir), JSON.stringify({ ...pending, generation: 9 }));
		const refused = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(refused.saved, false);
		if (refused.saved) throw new Error("unreachable");
		assert.equal(refused.error.code, "chain-conflict");
		assert.equal(existsSync(pendingSaveMarkerPath(env.stateDir)), false);
		assert.equal((await readChainMarker(env.stateDir))?.generation, 1);
	});
});

describe("the save-in-progress record", () => {
	test("is written before the head moves and removed once the save is recorded", async () => {
		const env = await savedChain();
		const stateDir = await stateDirOf(env.sandbox, env.mountA);
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		let seen: Awaited<ReturnType<typeof readPendingSaveMarker>>;
		const saved = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			onBeforeManifestPut: async () => {
				seen = await readPendingSaveMarker(stateDir);
			},
			...env.common,
		});
		assert.equal(saved.saved, true);
		if (!saved.saved) throw new Error("unreachable");
		assert.equal(seen?.generation, 2);
		assert.equal(seen?.snapshotId, saved.snapshotId);
		assert.equal(existsSync(pendingSaveMarkerPath(stateDir)), false);
	});
});

describe("leftovers of crashed processes", () => {
	test("a save clears scratch folders of processes that exited and keeps live ones", async () => {
		const env = await savedChain();
		const tmpRoot = join(dirname(env.imageA), ".atomic-save-tmp");
		const dead = `save-${2 ** 22 + 4321}-${await tempOwnerTag()}-old`;
		const live = `save-${process.pid}-${await tempOwnerTag()}-busy`;
		mkdirSync(join(tmpRoot, dead), { recursive: true });
		mkdirSync(join(tmpRoot, live), { recursive: true });
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const saved = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(saved.saved, true);
		assert.deepEqual(readdirSync(tmpRoot), [live]);
	});

	test("a save in one worktree removes what killed processes of this machine left in every other worktree folder", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		const folderB = dirname(woke.imagePath);
		const dead = `${2 ** 22 + 99}-${await tempOwnerTag()}`;
		const leftovers = [
			join(folderB, `.atomic-checkpoint-${dead}-x.img`),
			join(folderB, `.atomic-fscheck-${dead}-x.img`),
			join(folderB, `.atomic-restore-stage-${dead}-x.img`),
			join(folderB, ".atomic-save-tmp", `save-${dead}-x`, "chunk"),
			join(folderB, ".atomic-restore-tmp", `wake-${dead}-x`, "chunk"),
			join(env.sandbox.imageDir, ".atomic-fork-tmp", `fork-${dead}-x`, "chunk"),
		];
		const foreignTag = (await tempOwnerTag()) === "00000000" ? "11111111" : "00000000";
		const kept = [
			join(folderB, `.atomic-checkpoint-${process.pid}-${await tempOwnerTag()}-running.img`),
			join(folderB, `.atomic-restore-prev-${dead}-aside.img`),
			join(folderB, `.atomic-checkpoint-${2 ** 22 + 99}-${foreignTag}-another-machine.img`),
			join(folderB, ".atomic-save-tmp", `save-${2 ** 22 + 99}-${foreignTag}-x`, "chunk"),
		];
		for (const path of [...leftovers, ...kept]) {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, "x");
		}

		writeImageBlock(env.imageA, BLOCK * 7, 0xcd);
		const saved = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(saved.saved, true);

		assert.deepEqual(
			leftovers.filter((path) => existsSync(path)),
			[],
		);
		assert.deepEqual(
			kept.filter((path) => !existsSync(path)),
			[],
		);
		assert.deepEqual(readdirSync(join(env.sandbox.imageDir, ".atomic-fork-tmp")), []);
	});

	test("a restore clears staged images and scratch folders of processes that exited", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		const stateDir = await stateDirOf(env.sandbox, mountB);
		const deadPid = `${2 ** 22 + 777}-${await tempOwnerTag()}`;
		mkdirSync(join(stateDir, ".atomic-restore-tmp", `wake-${deadPid}-x`), { recursive: true, mode: 0o700 });
		writeFileSync(join(stateDir, `.atomic-restore-stage-${deadPid}-y.img`), "partial");
		const restored = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		assert.equal(restored.status, "restored");
		assert.deepEqual(readdirSync(join(stateDir, ".atomic-restore-tmp")), []);
		assert.equal(existsSync(join(stateDir, `.atomic-restore-stage-${deadPid}-y.img`)), false);
	});

	test("a restore puts back only the image its own marker for this target moved aside", async () => {
		for (const marker of ["bound", "no-target", "no-backup"] as const) {
			const env = await savedChain();
			const mountB = env.sandbox.mount("b");
			const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
			if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
			const stateDir = await stateDirOf(env.sandbox, mountB);
			writeImageBlock(woke.imagePath, BLOCK * 9, 0x99);
			const original = readFileSync(woke.imagePath);
			const aside = join(
				dirname(woke.imagePath),
				`.atomic-restore-prev-${2 ** 22 + 5}-${randomUUID()}${extname(woke.imagePath)}`,
			);
			const originalStamp = await readBackingFileStamp(woke.imagePath);
			// The restore that crashed had detached the worktree before it moved the image aside.
			env.mock.mounted.delete(mountB);
			renameSync(woke.imagePath, aside);
			await writeRestoreMarker(stateDir, {
				version: 2,
				chain: CHAIN,
				snapshotId: env.gen1.snapshotId,
				generation: 1,
				phase: "swapping",
				startedAt: new Date().toISOString(),
				...(marker === "bound" ? { targetImagePath: woke.imagePath, originalStamp } : {}),
				...(marker !== "no-backup" ? { backupImagePath: aside } : {}),
			});
			const manifest = readJson(join(env.sandbox.storeDir, "manifests", `${env.gen1.snapshotId}.json`)) as {
				diff: { chunks: { dataKey: string }[] };
			};
			const chunkKey = manifest.diff.chunks[0]!.dataKey;
			renameSync(join(env.sandbox.storeDir, ...chunkKey.split("/")), join(env.sandbox.root, "parked-chunk"));

			if (marker === "bound") {
				// The image is put back and mounted again, keeping what it holds.
				const settled = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
				assert.equal(settled.status, "current");
				assert.deepEqual(readFileSync(woke.imagePath), original);
				assert.equal(existsSync(aside), false);
				assert.equal(await readRestoreMarker(stateDir), undefined);
			} else {
				await assert.rejects(
					restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common }),
					(error) => isSnapshotError(error) && error.code === "corrupt",
				);
				assert.deepEqual(readFileSync(aside), original, marker);
				assert.equal(existsSync(woke.imagePath), false, marker);
			}
		}
	});
});

describe("restore re-checks the worktree right before replacing it", () => {
	test("refuses a target path that is not a regular file", async () => {
		const env = await savedChain();
		const dir = join(env.sandbox.imageDir, "not-a-file");
		mkdirSync(dir);
		await assert.rejects(
			restoreSnapshot({ cwd: env.sandbox.mount("d"), chain: CHAIN, imagePath: dir, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "chain-conflict" &&
				error.retryable === false &&
				error.message === `Target image path "${dir}" exists and is not a regular file; refusing to overwrite it.`,
		);
	});
});

describe("mounting a fresh image over a folder that has files", () => {
	test("is refused for init and restore unless forced", async () => {
		const env = await savedChain();
		const busy = env.sandbox.mount("busy");
		mkdirSync(busy, { recursive: true });
		writeFileSync(join(busy, "notes.txt"), "keep me");
		const notEmpty = `The folder "${busy}" is not empty (notes.txt), and a worktree image mounted there would hide those files. Empty the folder or choose another one, or pass \`force: true\` to mount over it anyway.`;

		await assert.rejects(
			initSnapshotWorktree({ cwd: busy, baseId: env.prepared.base.baseId, chain: "other", ...env.common }),
			(error) => isSnapshotError(error) && error.code === "target-not-empty" && error.message === notEmpty,
		);
		await assert.rejects(
			restoreSnapshot({ cwd: busy, chain: CHAIN, ...env.common }),
			(error) => isSnapshotError(error) && error.code === "target-not-empty" && error.message === notEmpty,
		);
		const notEmptyHead = `The folder "${busy}" is not empty (notes.txt), and a worktree image mounted there would hide those files. Empty the folder or choose another one`;
		await assert.rejects(
			restoreSnapshotInternal({ cwd: busy, chain: CHAIN, ...env.common, cli: {} }),
			(error) =>
				isSnapshotError(error) && error.message === `${notEmptyHead}, or pass --force to mount over it anyway.`,
			"the command line names its flag",
		);
		await assert.rejects(
			rollbackSnapshotInternal({ cwd: busy, chain: CHAIN, generation: 1, ...env.common, surface: "rpc" }),
			(error) => isSnapshotError(error) && error.message === `${notEmptyHead}.`,
			"rollback_snapshot has no force option, so RPC is told none",
		);
		assert.equal(readFileSync(join(busy, "notes.txt"), "utf8"), "keep me");

		const forced = await restoreSnapshot({ cwd: busy, chain: CHAIN, force: true, ...env.common });
		assert.equal(forced.status, "restored");
	});
});

describe("restore size limit", () => {
	test("refuses a generation larger than the configured diff limit before downloading it", async () => {
		const env = await savedChain();
		const mountE = env.sandbox.mount("e");
		const manifest = readJson(join(env.sandbox.storeDir, "manifests", `${env.gen1.snapshotId}.json`)) as {
			diff: { diffDataBytes: number; storedBytes: number };
		};
		const result = await restoreSnapshot({
			cwd: mountE,
			chain: CHAIN,
			snapshots: { ...env.snapshots, maxDiffBytes: manifest.diff.diffDataBytes - 1 },
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		assert.equal(result.status, "conversation-only");
		if (result.status !== "conversation-only") throw new Error("unreachable");
		assert.equal(result.error?.code, "image-too-large");
		assert.equal(result.error?.retryable, false);
		assert.equal(
			result.message,
			`Snapshot "${env.gen1.snapshotId}" needs ${manifest.diff.diffDataBytes} diff bytes (${manifest.diff.storedBytes} stored), exceeding snapshots.maxDiffBytes (${manifest.diff.diffDataBytes - 1} bytes, sdk). Raise snapshots.maxDiffBytes to restore it.`,
		);
		const stateDir = await stateDirOf(env.sandbox, mountE);
		assert.equal(existsSync(join(stateDir, `worktree${imageExtensionForFormat(platformImageFormat())}`)), false);
		assert.equal(await readRestoreMarker(stateDir), undefined);

		const listed = await listSnapshots({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(listed.head?.generation, 1);
	});
});

describe("an explicit restore of a worktree that already holds the head", () => {
	test("answers current when nothing changed, refuses over unsaved edits naming both fixes, and with force restores the head", async () => {
		const env = await savedChain();
		const stateDir = await stateDirOf(env.sandbox, env.mountA);
		assert.notEqual((await readChainMarker(stateDir))?.worktreeListingDigest, undefined);

		const clean = await restoreSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(clean.status, "current");

		writeFileSync(join(env.mountA, "unsaved.txt"), "edit");
		writeImageBlock(env.imageA, BLOCK * 4, 0x55);
		await assert.rejects(
			restoreSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "chain-conflict" &&
				error.message.includes("has unsaved changes; nothing was restored") &&
				error.message.includes(`\`atomic snapshots fork --new-chain --worktree ${quoteShellWord(env.mountA)}\``) &&
				error.message.includes(`\`atomic snapshots restore --force --into ${quoteShellWord(env.mountA)}\``),
		);
		assert.equal(readFileSync(join(env.mountA, "unsaved.txt"), "utf8"), "edit");
		assert.equal(readImageSlice(env.imageA, BLOCK * 4)[0], 0x55);

		// Opening a session over the same worktree keeps it as it is.
		const opened = await restoreSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			allowOverwrite: false,
			...env.common,
		});
		assert.equal(opened.status, "current");
		assert.equal(readImageSlice(env.imageA, BLOCK * 4)[0], 0x55);

		const forced = await restoreSnapshot({ cwd: env.mountA, chain: CHAIN, force: true, ...env.common });
		assert.equal(forced.status, "restored");
		if (forced.status !== "restored") return;
		assert.equal(forced.generation, 1);
		assert.equal(readImageSlice(forced.imagePath, BLOCK * 4)[0], 0xaa);
	});
});
