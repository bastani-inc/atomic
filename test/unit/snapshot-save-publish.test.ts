import assert from "node:assert/strict";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import {
	forkSnapshot,
	formatHeadAdvancedMessage,
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshots,
	readChainMarker,
	resolveWorktreeStateDir,
	restoreSnapshot,
	rollbackSnapshot,
	saveSnapshot,
	saveSnapshotInternal,
	snapshotHead,
	snapshotStatus,
	WORKTREE_NOT_SET_UP,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { tempOwnerTag } from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { quoteShellWord } from "../../packages/coding-agent/src/utils/shell-word.ts";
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

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

const CHAIN = "save-chain";
const FAR = BLOCK * 3000;

async function savedChain(mockOptions: MockMountOptions = {}, extraSettings: object = {}) {
	const sandbox = createSnapshotSandbox("atomic-save-");
	const mock = createMockMount(mockOptions);
	const snapshots = snapshotSettings(sandbox, mock.controller, extraSettings);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const initA = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(initA.imagePath, BLOCK * 4, 0xaa);
	const gen1 = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	if (!gen1.saved) throw gen1.error;
	return { sandbox, mock, snapshots, common, prepared, mountA, imageA: initA.imagePath, gen1 };
}

async function markerOf(sandbox: SnapshotSandbox, mountPoint: string) {
	return readChainMarker((await resolveWorktreeStateDir(sandbox.imageDir, mountPoint)).stateDir);
}

async function headGeneration(env: Awaited<ReturnType<typeof savedChain>>): Promise<number | undefined> {
	return (await listSnapshots({ cwd: env.mountA, chain: CHAIN, ...env.common })).head?.generation;
}

describe("saving on release detaches only after the snapshot is durable", () => {
	test("keeps the worktree mounted and the marker unchanged when publishing fails", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 5, 0xbb);
		const callsBefore = env.mock.calls.length;

		const failed = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			reason: "release",
			onBeforeManifestPut: () => {
				throw new Error("storage went away");
			},
			...env.common,
		});

		assert.equal(failed.saved, false);
		if (failed.saved) throw new Error("unreachable");
		assert.match(failed.error.message, /storage went away/u);
		assert.deepEqual(env.mock.calls.slice(callsBefore), ["checkpoint", "release"]);
		assert.equal(env.mock.mounted.get(env.mountA), env.imageA);
		assert.equal((await markerOf(env.sandbox, env.mountA))?.generation, 1);
		assert.equal(await headGeneration(env), 1);
	});

	test("unmounts after the head has moved, not before", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 5, 0xbb);
		const callsBefore = env.mock.calls.length;
		let mountedWhileWriting: boolean | undefined;

		const saved = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			reason: "release",
			onBeforeManifestPut: () => {
				mountedWhileWriting = env.mock.mounted.has(env.mountA);
			},
			...env.common,
		});

		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		assert.equal(mountedWhileWriting, true);
		assert.deepEqual(env.mock.calls.slice(callsBefore), ["checkpoint", "release", `unmount:${env.mountA}`]);
		assert.equal(env.mock.mounted.has(env.mountA), false);
		assert.equal((await markerOf(env.sandbox, env.mountA))?.generation, 2);
		assert.equal(await headGeneration(env), 2);
	});

	test("keeps the worktree mounted after a turn-end save", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 5, 0xbb);
		const callsBefore = env.mock.calls.length;
		const saved = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, reason: "turn-end", ...env.common });
		assert.equal(saved.saved, true);
		assert.deepEqual(env.mock.calls.slice(callsBefore), ["checkpoint", "release"]);
		assert.equal(env.mock.mounted.get(env.mountA), env.imageA);
	});
});

describe("saving an unchanged worktree", () => {
	test("uploads nothing, keeps the head and still detaches on release", async () => {
		const env = await savedChain();
		const quiet = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(quiet.saved, true);
		if (!quiet.saved) throw new Error("unreachable");
		assert.equal(quiet.unchanged, true);
		assert.equal(quiet.uploadedBytes, 0);
		assert.equal(quiet.generation, 1);
		assert.equal(quiet.snapshotId, env.gen1.snapshotId);
		assert.equal(env.mock.mounted.get(env.mountA), env.imageA);

		const callsBefore = env.mock.calls.length;
		const released = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, reason: "release", ...env.common });
		assert.equal(released.saved, true);
		if (!released.saved) throw new Error("unreachable");
		assert.equal(released.unchanged, true);
		assert.deepEqual(env.mock.calls.slice(callsBefore), ["checkpoint", "release", `unmount:${env.mountA}`]);
		assert.equal(env.mock.mounted.has(env.mountA), false);
		assert.equal(await headGeneration(env), 1);
	});

	test("gives each checkpoint a host attests its own generation, reusing every chunk when nothing changed", async () => {
		const env = await savedChain({ attestation: ({ generation }) => ({ signedFor: generation }) });
		assert.deepEqual(env.gen1.attestation, { signedFor: 1 });
		const quiet = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(quiet.saved, true);
		if (!quiet.saved) throw new Error("unreachable");
		assert.equal(quiet.unchanged, false);
		assert.equal(quiet.generation, 2);
		assert.equal(quiet.uploadedBytes, 0);
		assert.deepEqual(quiet.attestation, { signedFor: 2 });

		writeImageBlock(env.imageA, BLOCK * 5, 0xbb);
		const changed = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(changed.saved, true);
		if (!changed.saved) throw new Error("unreachable");
		assert.deepEqual(changed.attestation, { signedFor: 3 });
	});

	test("writes a new generation when the base object was collected from storage", async () => {
		const env = await savedChain();
		rmSync(join(env.sandbox.storeDir, ...env.prepared.base.compactKey.split("/")));

		const resaved = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(resaved.saved, true, resaved.saved ? "" : resaved.error.message);
		if (!resaved.saved) throw new Error("unreachable");
		assert.equal(resaved.unchanged, false);
		assert.equal(resaved.generation, 2);
		assert.ok(resaved.uploadedBytes > 0);

		const fresh = await restoreSnapshot({
			cwd: env.sandbox.mount("fresh"),
			chain: CHAIN,
			...env.common,
			snapshots: { ...env.snapshots, baseCacheDir: join(env.sandbox.root, "other-bases") },
		});
		assert.equal(fresh.status, "restored");
		if (fresh.status !== "restored") throw new Error("unreachable");
		assert.equal(fresh.baseCacheHit, false);
		assert.deepEqual(readImageSlice(fresh.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
	});
});

describe("saving with chunks shared across generations", () => {
	test("rebuilds and uploads a reused chunk that was removed from storage", async () => {
		const env = await savedChain();
		const manifest1 = JSON.parse(
			readFileSync(join(env.sandbox.storeDir, "manifests", `${env.gen1.snapshotId}.json`), "utf8"),
		) as { diff: { chunks: { bucket: number; dataKey: string }[] } };
		const bucket0 = manifest1.diff.chunks.find((c) => c.bucket === 0)!;
		rmSync(join(env.sandbox.storeDir, ...bucket0.dataKey.split("/")));

		writeImageBlock(env.imageA, FAR, 0xcc);
		const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(gen2.saved, true, gen2.saved ? "" : gen2.error.message);

		const woke = await restoreSnapshot({ cwd: env.sandbox.mount("b"), chain: CHAIN, ...env.common });
		assert.equal(woke.status, "restored");
		if (woke.status !== "restored") throw new Error("unreachable");
		assert.equal(woke.generation, 2);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
		assert.deepEqual(readImageSlice(woke.imagePath, FAR), Buffer.alloc(BLOCK, 0xcc));
	});

	test("keeps only the configured number of generations in history", async () => {
		const env = await savedChain({}, { keepGenerations: 2 });
		for (const [i, fill] of [0x21, 0x22, 0x23].entries()) {
			writeImageBlock(env.imageA, BLOCK * (10 + i), fill);
			const saved = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
			assert.equal(saved.saved, true);
		}
		const listed = await listSnapshots({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(listed.head?.generation, 4);
		assert.deepEqual(
			listed.generations.map((g) => g.generation),
			[3, 4],
		);
	});
});

describe("saving while another machine moves the chain", () => {
	test("refuses to overwrite a head that advanced during the save and leaves the worktree as it was", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		writeImageBlock(env.imageA, BLOCK * 5, 0xbb);
		let headUpdatedAt: string | undefined;

		const raced = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			reason: "release",
			onBeforeManifestPut: async () => {
				writeImageBlock(woke.imagePath, BLOCK * 6, 0xee);
				const other = await saveSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
				assert.equal(other.saved, true);
				const listed = await listSnapshots({ cwd: mountB, chain: CHAIN, ...env.common });
				headUpdatedAt = listed.head?.updatedAt;
			},
			...env.common,
		});

		assert.equal(raced.saved, false);
		if (raced.saved) throw new Error("unreachable");
		assert.equal(raced.error.code, "chain-conflict");
		assert.equal(raced.error.conflict, "head-advanced");
		assert.equal(raced.error.headGeneration, 2);
		assert.equal(raced.error.expectedGeneration, 1);
		assert.equal(raced.error.headUpdatedAt, headUpdatedAt);
		assert.equal(
			raced.error.message,
			formatHeadAdvancedMessage({
				chain: CHAIN,
				worktree: env.mountA,
				headGeneration: 2,
				expectedGeneration: 1,
				headUpdatedAt,
			}),
		);
		assert.equal((await markerOf(env.sandbox, env.mountA))?.generation, 1);
		assert.equal(env.mock.mounted.get(env.mountA), env.imageA);
	});
});

describe("a worktree behind a head that moved on this machine", () => {
	test("a save and a restore name the worktree's own generation, not another machine", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 5, 0xbb);
		const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(gen2.saved, true, gen2.saved ? "" : gen2.error.message);
		// Restoring generation 1 into another folder of this machine publishes it as generation 3.
		const r1 = env.sandbox.mount("r1");
		await mountFolderOlderThanRestore(r1);
		const rolled = await restoreSnapshot({ cwd: r1, chain: CHAIN, generation: 1, ...env.common });
		assert.equal(rolled.status, "restored");
		const headUpdatedAt = (await listSnapshots({ cwd: r1, chain: CHAIN, ...env.common })).head?.updatedAt;
		const tail = (head: number) =>
			`Your local changes are untouched in this worktree and were not saved to "${CHAIN}". Run ` +
			`\`atomic snapshots fork --new-chain --worktree ${quoteShellWord(env.mountA)}\` to save this worktree as generation 1 ` +
			"of a new chain, or move your local changes aside and run " +
			`\`atomic snapshots restore --chain ${CHAIN} --into ${quoteShellWord(env.mountA)}\` to switch to generation ${head}.`;

		writeImageBlock(env.imageA, BLOCK * 6, 0xcc);
		const behind = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(behind.saved, false);
		if (behind.saved) throw new Error("unreachable");
		assert.equal(behind.error.code, "chain-conflict");
		assert.equal(
			behind.error.message,
			`The head of chain "${CHAIN}" is generation 3 (updated ${headUpdatedAt}), but the worktree at ${env.mountA} is ` +
				"at generation 2: another save, restore or rollback of the chain, on this machine or another, moved the head " +
				`since. ${tail(3)}`,
		);

		// Restoring generation 2 into a third folder publishes generation 4; restoring generation 1 into r1 again is refused,
		// naming r1's own generation.
		const r2 = env.sandbox.mount("r2");
		assert.equal((await restoreSnapshot({ cwd: r2, chain: CHAIN, generation: 2, ...env.common })).status, "restored");
		await assert.rejects(
			restoreSnapshot({ cwd: r1, chain: CHAIN, generation: 1, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "chain-conflict" &&
				error.conflict === "head-advanced" &&
				error.retryable === false &&
				error.message.startsWith(`The head of chain "${CHAIN}" is generation 4 (updated `) &&
				error.message.includes(`but the worktree at ${r1} is at generation 3: another save,`),
		);
	});
});

describe("one save or restore of a worktree at a time", () => {
	test("a save or a restore of a worktree that another save is running on is refused as busy, naming that save", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 5, 0xbb);
		let reached!: () => void;
		const inside = new Promise<void>((resolve) => {
			reached = resolve;
		});
		let finish!: () => void;
		const held = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const first = saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			onBeforeManifestPut: async () => {
				reached();
				await held;
			},
			...env.common,
		});
		await inside;
		const busy =
			`Another save of the worktree at ${env.mountA} is running (atomic, pid ${process.pid}). Wait for it to ` +
			"finish, then run the command again.";

		const second = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(second.saved, false);
		if (second.saved) throw new Error("unreachable");
		assert.equal(second.error.code, "busy");
		assert.equal(second.error.retryable, true);
		assert.equal(second.error.message, busy);
		await assert.rejects(
			restoreSnapshot({ cwd: env.mountA, chain: CHAIN, generation: 1, force: true, ...env.common }),
			(error) => isSnapshotError(error) && error.code === "busy" && error.message === busy,
		);

		finish();
		const saved = await first;
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		assert.equal(await headGeneration(env), 2);
		assert.equal((await markerOf(env.sandbox, env.mountA))?.generation, 2);
		const after = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(after.saved, true, after.saved ? "" : after.error.message);
	});
});

describe("init of a worktree another operation is changing", () => {
	test("init --force of a worktree a save is running on is refused as busy, naming the save", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 5, 0xbb);
		let reached!: () => void;
		const inside = new Promise<void>((resolve) => {
			reached = resolve;
		});
		let finish!: () => void;
		const held = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const saving = saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			onBeforeManifestPut: async () => {
				reached();
				await held;
			},
			...env.common,
		});
		await inside;
		await assert.rejects(
			initSnapshotWorktree({
				cwd: env.mountA,
				baseId: env.prepared.base.baseId,
				chain: CHAIN,
				force: true,
				...env.common,
			}),
			(error) =>
				isSnapshotError(error) &&
				error.code === "busy" &&
				error.retryable === true &&
				error.message ===
					`Another save of the worktree at ${env.mountA} is running (atomic, pid ${process.pid}). Wait for it to ` +
						"finish, then run the command again.",
		);
		finish();
		const saved = await saving;
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		assert.deepEqual(readImageSlice(env.imageA, BLOCK * 5), Buffer.alloc(BLOCK, 0xbb), "init left the image alone");
	});

	test("init into a folder a restore is mounting is refused as busy, naming the restore", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		let reached!: () => void;
		const inside = new Promise<void>((resolve) => {
			reached = resolve;
		});
		let finish!: () => void;
		const held = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const mount = env.mock.controller.mount.bind(env.mock.controller);
		env.mock.controller.mount = async (context) => {
			if (context.mountPoint === mountB) {
				reached();
				await held;
			}
			return mount(context);
		};
		const restoring = restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		await inside;
		await assert.rejects(
			initSnapshotWorktree({ cwd: mountB, baseId: env.prepared.base.baseId, chain: "c-other", ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "busy" &&
				error.message ===
					`Another restore of the worktree at ${mountB} is running (atomic, pid ${process.pid}). Wait for it to ` +
						"finish, then run the command again.",
		);
		finish();
		const restored = await restoring;
		assert.equal(restored.status, "restored");
		assert.equal((await markerOf(env.sandbox, mountB))?.chain, CHAIN);
	});
});

describe("a worktree whose save was killed while it had the image detached", () => {
	test("status says it isn't mounted, and the restore it prints mounts it again with its unsaved changes", async () => {
		const env = await savedChain();
		// The stand-in mount shows the image's files in the folder while it is mounted and keeps them aside while not.
		const held = join(env.sandbox.root, "image-files");
		mkdirSync(held);
		const mount = env.mock.controller.mount.bind(env.mock.controller);
		env.mock.controller.mount = async (context) => {
			await mount(context);
			for (const name of readdirSync(held)) renameSync(join(held, name), join(context.mountPoint, name));
		};
		writeFileSync(join(env.mountA, "unsaved.txt"), "not saved yet");
		writeImageBlock(env.imageA, BLOCK * 7, 0x77);
		// The save detached the image and was killed before it mounted it again: the folder is empty and unmounted.
		for (const name of readdirSync(env.mountA)) renameSync(join(env.mountA, name), join(held, name));
		env.mock.mounted.delete(env.mountA);
		const command = `atomic snapshots restore --chain ${CHAIN} --into ${env.mountA}`;

		const status = await snapshotStatus({ cwd: env.mountA, ...env.common });
		assert.equal(
			status.notMounted?.message,
			`The worktree at "${env.mountA}" isn't mounted: a save that released it or a session that closed with a save ` +
				`detached its image "${env.imageA}", a save was stopped while the image was detached, the disk that holds ` +
				"the image filled up, or the machine restarted. That folder is not your worktree, so nothing there can be " +
				"saved; the worktree's files, unsaved changes included, are in its image. Move aside anything written in " +
				`the folder since, then mount the worktree again with \`${command}\`, which keeps its unsaved changes.`,
		);
		const again = await restoreSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(again.status, "current");
		if (again.status !== "current") throw new Error("unreachable");
		assert.deepEqual(again.mountedAgain, { unsavedChanges: true });
		assert.equal(readFileSync(join(env.mountA, "unsaved.txt"), "utf8"), "not saved yet");
		assert.equal((await snapshotStatus({ cwd: env.mountA, ...env.common })).notMounted, undefined);
		const saved = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		if (!saved.saved) throw new Error("unreachable");
		assert.equal(saved.generation, 2);
		assert.deepEqual(readImageSlice(env.imageA, BLOCK * 7), Buffer.alloc(BLOCK, 0x77));
	});

	test("the restore that mounts it again makes its folder first when the folder is gone", async () => {
		const env = await savedChain();
		// Like mount(8), the stand-in mount needs the folder to exist; preparing the mount point makes it.
		const mount = env.mock.controller.mount.bind(env.mock.controller);
		env.mock.controller.mount = async (context) => {
			if (!existsSync(context.mountPoint)) throw new Error(`mount point ${context.mountPoint} does not exist`);
			await mount(context);
		};
		env.mock.controller.prepareMountPoint = async (mountPoint) => {
			mkdirSync(mountPoint, { recursive: true });
		};
		writeImageBlock(env.imageA, BLOCK * 7, 0x77);
		env.mock.mounted.delete(env.mountA);
		rmSync(env.mountA, { recursive: true });

		const again = await restoreSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });

		assert.equal(again.status, "current", again.status === "conversation-only" ? again.message : "");
		if (again.status !== "current") throw new Error("unreachable");
		assert.deepEqual(again.mountedAgain, { unsavedChanges: true });
		assert.equal(env.mock.mounted.get(env.mountA), env.imageA);
	});
});

describe("saving with an explicit base image", () => {
	test("refuses a base file that is missing, not a file, the wrong size or the wrong content", async () => {
		const env = await savedChain();
		const baseId = env.prepared.base.baseId;
		const imageBytes = env.prepared.base.imageBytes;
		writeImageBlock(env.imageA, BLOCK * 5, 0xbb);
		const dir = join(env.sandbox.root, "explicit");
		mkdirSync(join(dir, "a-directory"), { recursive: true });
		const short = join(dir, "short.img");
		writeFileSync(short, Buffer.alloc(BLOCK));
		const tampered = join(dir, "tampered.img");
		copyFileSync(env.prepared.localBasePath, tampered);
		chmodSync(tampered, 0o644);
		writeImageBlock(tampered, BLOCK * 2, 0x77);
		const good = join(dir, "good.img");
		copyFileSync(env.prepared.localBasePath, good);

		const expectWrongBase = async (baseImagePath: string, message: string | RegExp) => {
			const res = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, baseImagePath, ...env.common });
			assert.equal(res.saved, false, baseImagePath);
			if (res.saved) throw new Error("unreachable");
			assert.equal(res.error.code, "wrong-base", res.error.message);
			if (typeof message === "string") assert.equal(res.error.message, message);
			else assert.match(res.error.message, message);
		};
		const missing = join(dir, "missing.img");
		await expectWrongBase(missing, `Explicit base image "${missing}" does not exist or is not a regular file.`);
		await expectWrongBase(
			join(dir, "a-directory"),
			`Explicit base image "${join(dir, "a-directory")}" does not exist or is not a regular file.`,
		);
		await expectWrongBase(
			short,
			`Explicit base image "${short}" size (${BLOCK} bytes) does not match base "${baseId}" (${imageBytes} bytes).`,
		);
		await expectWrongBase(
			tampered,
			new RegExp(
				`^Explicit base image "${tampered.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}" digest \\([0-9a-f]{64}\\) does not match base "${baseId}" \\(${env.prepared.base.rawSha256}\\)\\.$`,
				"u",
			),
		);
		assert.equal((await markerOf(env.sandbox, env.mountA))?.generation, 1);

		const ok = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, baseImagePath: good, ...env.common });
		assert.equal(ok.saved, true, ok.saved ? "" : ok.error.message);
		if (!ok.saved) throw new Error("unreachable");
		assert.equal(ok.generation, 2);
	});
});

describe("saving after snapshots.imageDir changed", () => {
	test("a worktree whose image is in the earlier image folder says so and how to keep or move it", async () => {
		const sandbox = createSnapshotSandbox("atomic-save-image-dir-moved-");
		const mock = createMockMount();
		mock.controller.mountedImagePath = async (mountPoint) => mock.mounted.get(mountPoint);
		const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const mount = sandbox.mount("a");
		const init = await initSnapshotWorktree({
			cwd: mount,
			baseId: prepared.base.baseId,
			chain: "c-moved",
			...common,
		});

		const newImageDir = join(sandbox.root, "xfs-images");
		const moved = await saveSnapshot({
			cwd: mount,
			snapshots: { ...common.snapshots, imageDir: newImageDir },
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(moved.saved, false);
		if (moved.saved) throw new Error("unreachable");
		assert.equal(moved.error.code, "not-mounted");
		assert.match(
			moved.error.message,
			new RegExp(
				`^${escapeRegExp(mount)} is a snapshot worktree whose image is in ${escapeRegExp(dirname(dirname(init.imagePath)))}, but snapshots\\.imageDir is now ${escapeRegExp(newImageDir)}, so Atomic doesn't save it\\.`,
				"u",
			),
		);
		assert.ok(
			moved.error.message.endsWith(`run \`atomic snapshots restore --chain c-moved --into ${mount}\`.`),
			moved.error.message,
		);

		const status = await snapshotStatus({
			cwd: mount,
			snapshots: { ...common.snapshots, imageDir: newImageDir },
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.deepEqual(status.imageInOtherFolder, {
			imagePath: init.imagePath,
			imageDir: dirname(dirname(init.imagePath)),
			chain: "c-moved",
			message: moved.error.message,
		});
		const unchanged = await snapshotStatus({ cwd: mount, ...common });
		assert.equal(unchanged.imageInOtherFolder, undefined, "the worktree's own image folder is not another one");
	});
});

describe("a worktree image path outside snapshots.imageDir", () => {
	test("init, restore and fork refuse it before they change anything, and say how to fix it", async () => {
		const env = await savedChain();
		const outside = join(env.sandbox.root, "outside", "wt.img");
		mkdirSync(dirname(outside), { recursive: true });
		const refusal =
			`The image path "${outside}" is outside snapshots.imageDir (${env.sandbox.imageDir}), where Atomic keeps ` +
			`worktree images. Choose a path in ${env.sandbox.imageDir}, leave --image (imagePath) out to use the default one ` +
			`there, or set snapshots.imageDir to ${dirname(outside)}.`;
		const callsBefore = env.mock.calls.length;

		await assert.rejects(
			initSnapshotWorktree({
				cwd: env.sandbox.mount("b"),
				baseId: env.prepared.base.baseId,
				chain: "c-outside",
				imagePath: outside,
				...env.common,
			}),
			(error) => isSnapshotError(error) && error.code === "invalid-setting" && error.message === refusal,
		);
		await assert.rejects(
			restoreSnapshot({ cwd: env.sandbox.mount("c"), chain: CHAIN, imagePath: outside, ...env.common }),
			(error) => isSnapshotError(error) && error.code === "invalid-setting" && error.message === refusal,
		);
		await assert.rejects(
			forkSnapshot({
				fromChain: CHAIN,
				chain: "c-fork-outside",
				into: env.sandbox.mount("d"),
				imagePath: outside,
				...env.common,
			}),
			(error) => isSnapshotError(error) && error.code === "invalid-setting" && error.message === refusal,
		);
		assert.equal(
			(await listSnapshots({ cwd: env.mountA, chain: "c-fork-outside", ...env.common })).head,
			undefined,
			"the fork published no chain",
		);
		assert.equal(existsSync(outside), false);
		assert.equal(env.mock.calls.length, callsBefore, "nothing was mounted");
	});

	test("with Atomic's own disk tools, init, restore and fork refuse an image whose extension isn't this machine's", async () => {
		const env = await savedChain();
		const own = { ...env.common, snapshots: { ...env.common.snapshots, mountController: undefined } };
		const [extension, format] =
			process.platform === "win32"
				? [".vhdx", "vhdx-ntfs"]
				: process.platform === "darwin"
					? [".sparseimage", "apfs-sparseimage"]
					: [".img", "xfs-raw"];
		const wrong = join(env.sandbox.imageDir, "wt.bin");
		const refusal =
			`The image path "${wrong}" doesn't end in "${extension}", the extension of worktree images on this machine ` +
			`(${format}), which the disk tools use to tell the image type. Use "${join(env.sandbox.imageDir, `wt${extension}`)}", ` +
			"or leave --image (imagePath) out to use the default one.";
		const refused = (error: unknown) =>
			isSnapshotError(error) && error.code === "invalid-setting" && error.message === refusal;

		// The base and chains don't exist: the refusal comes before anything is read or mounted.
		await assert.rejects(
			initSnapshotWorktree({ cwd: env.sandbox.mount("b"), baseId: "base-none", imagePath: wrong, ...own }),
			refused,
		);
		await assert.rejects(
			restoreSnapshot({ cwd: env.sandbox.mount("c"), chain: "c-none", imagePath: wrong, ...own }),
			refused,
		);
		await assert.rejects(
			forkSnapshot({ fromChain: "c-none", chain: "c-new", into: env.sandbox.mount("d"), imagePath: wrong, ...own }),
			refused,
		);
		assert.equal(existsSync(wrong), false);

		// A host's own mount controller decides how its images are named.
		const hosted = await initSnapshotWorktree({
			cwd: env.sandbox.mount("e"),
			baseId: env.prepared.base.baseId,
			chain: "c-hosted",
			imagePath: wrong,
			...env.common,
		});
		assert.equal(hosted.imagePath, wrong);
	});

	test.skipIf(process.platform === "win32")(
		"init, restore and fork refuse a path inside the folder that goes through a link, before they write anything",
		async () => {
			const env = await savedChain();
			const elsewhere = join(env.sandbox.root, "elsewhere");
			mkdirSync(elsewhere);
			// A folder inside snapshots.imageDir that is a link to one outside it, and an image path that is itself a link.
			const alias = join(env.sandbox.imageDir, "alias");
			symlinkSync(elsewhere, alias);
			const linkedImage = join(env.sandbox.imageDir, "linked.img");
			symlinkSync(join(elsewhere, "target.img"), linkedImage);
			const refusal = (path: string, link: string) =>
				`The image path "${path}" goes through "${link}", a link, and Atomic writes worktree images only into ` +
				`folders inside snapshots.imageDir (${env.sandbox.imageDir}). Choose a path in ` +
				`${env.sandbox.imageDir} that goes through no link, or leave --image (imagePath) out to use the default ` +
				"one there.";

			for (const [path, link] of [
				[join(alias, "wt.img"), alias],
				[join(alias, "new", "wt.img"), alias],
				[linkedImage, linkedImage],
			] as const) {
				const refused = (error: unknown) =>
					isSnapshotError(error) && error.code === "invalid-setting" && error.message === refusal(path, link);
				await assert.rejects(
					initSnapshotWorktree({
						cwd: env.sandbox.mount("b"),
						baseId: env.prepared.base.baseId,
						chain: "c-linked",
						imagePath: path,
						...env.common,
					}),
					refused,
				);
				await assert.rejects(
					restoreSnapshot({ cwd: env.sandbox.mount("c"), chain: CHAIN, imagePath: path, ...env.common }),
					refused,
				);
				await assert.rejects(
					rollbackSnapshot({
						cwd: env.sandbox.mount("c"),
						chain: CHAIN,
						generation: 1,
						imagePath: path,
						...env.common,
					}),
					refused,
				);
				await assert.rejects(
					forkSnapshot({
						fromChain: CHAIN,
						chain: "c-fork-linked",
						into: env.sandbox.mount("d"),
						imagePath: path,
						...env.common,
					}),
					refused,
				);
			}
			assert.deepEqual(readdirSync(elsewhere), [], "nothing was written outside the image folder");
			assert.equal(
				(await listSnapshots({ cwd: env.mountA, chain: "c-fork-linked", ...env.common })).head,
				undefined,
				"the fork published no chain",
			);
		},
	);

	test("a worktree an earlier build set up with its image outside says what saves it, and saving it that way works", async () => {
		const env = await savedChain();
		const outside = join(env.sandbox.root, "outside", "wt.img");
		mkdirSync(dirname(outside), { recursive: true });
		const { stateDir } = await resolveWorktreeStateDir(env.sandbox.imageDir, env.mountA);
		const marker = await readChainMarker(stateDir);
		if (marker === undefined) throw new Error("no marker");
		copyFileSync(env.imageA, outside);
		env.mock.mounted.set(env.mountA, outside);
		await writeChainMarker(stateDir, { ...marker, imagePath: outside });
		writeImageBlock(outside, BLOCK * 6, 0xcd);

		const refused = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(refused.saved, false);
		if (refused.saved) throw new Error("unreachable");
		assert.equal(refused.error.code, "invalid-setting");
		assert.equal(
			refused.error.message,
			`The worktree at ${env.mountA} keeps its image at "${outside}", outside snapshots.imageDir ` +
				`(${env.sandbox.imageDir}), so Atomic doesn't use that image from the worktree's record. Save it by naming ` +
				`the image: \`atomic snapshots save --worktree ${env.mountA} --image ${outside}\` (imagePath in the SDK). ` +
				`Then restore the chain into a new folder, which keeps its image in ${env.sandbox.imageDir}: ` +
				`\`atomic snapshots restore --chain ${CHAIN} --into NEW_DIR\`.`,
		);

		const named = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, imagePath: outside, ...env.common });
		assert.equal(named.saved, true, named.saved ? "" : named.error.message);
		const elsewhere = env.sandbox.mount("new");
		const restored = await restoreSnapshot({ cwd: elsewhere, chain: CHAIN, ...env.common });
		assert.equal(restored.status, "restored");
		if (restored.status !== "restored") throw new Error("unreachable");
		assert.equal(dirname(dirname(restored.imagePath)), env.sandbox.imageDir);
		assert.deepEqual(readImageSlice(restored.imagePath, BLOCK * 6), Buffer.alloc(BLOCK, 0xcd));
	});

	test("a save of an image named outside removes what crashed saves left beside it", async () => {
		const env = await savedChain();
		const outside = join(env.sandbox.root, "outside", "wt.img");
		mkdirSync(dirname(outside), { recursive: true, mode: 0o700 });
		const { stateDir } = await resolveWorktreeStateDir(env.sandbox.imageDir, env.mountA);
		const marker = await readChainMarker(stateDir);
		if (marker === undefined) throw new Error("no marker");
		copyFileSync(env.imageA, outside);
		env.mock.mounted.set(env.mountA, outside);
		await writeChainMarker(stateDir, { ...marker, imagePath: outside });
		const tag = await tempOwnerTag();
		const deadPid = 4194399;
		const leftovers = [`.atomic-checkpoint-${deadPid}-${tag}-a.img`, `.atomic-copy-probe-${deadPid}-${tag}-b`].map(
			(name) => join(dirname(outside), name),
		);
		const ownCopy = join(dirname(outside), `.atomic-checkpoint-${process.pid}-${tag}-in-use.img`);
		for (const path of [...leftovers, ownCopy]) writeFileSync(path, "x");

		const saved = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, imagePath: outside, ...env.common });
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		assert.deepEqual(
			leftovers.filter((path) => existsSync(path)),
			[],
		);
		assert.ok(existsSync(ownCopy), "a copy that belongs to a running process is kept");
	});
});

describe("saving after snapshot storage changed", () => {
	test("a worktree whose base is in the storage it was set up with says so and how to reach it", async () => {
		const sandbox = createSnapshotSandbox("atomic-save-moved-");
		const mock = createMockMount();
		const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const mount = sandbox.mount("a");
		const init = await initSnapshotWorktree({ cwd: mount, baseId: prepared.base.baseId, ...common });
		writeImageBlock(init.imagePath, BLOCK * 4, 0xab);

		const newStoreDir = join(sandbox.root, "new-store");
		mkdirSync(newStoreDir, { recursive: true });
		const newStorage = pathToFileURL(newStoreDir).toString();
		const moved = await saveSnapshot({
			cwd: mount,
			snapshots: { ...common.snapshots, storage: newStorage },
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(moved.saved, false);
		if (moved.saved) throw new Error("unreachable");
		assert.equal(moved.error.code, "base-unavailable");
		assert.equal(
			moved.error.message,
			`This worktree's base "${prepared.base.baseId}" isn't in snapshot storage ${newStorage}; the worktree was set up with ${sandbox.storeUrl}. Set the SDK option snapshots.baseStorage (or snapshots.baseStorage in settings.json) to the storage that holds that base (${sandbox.storeUrl}, if it still does) so saves read the base from there, or set the snapshot storage from the SDK option snapshots.storage back to ${sandbox.storeUrl}.`,
		);

		const readingOldBases = await saveSnapshot({
			cwd: mount,
			snapshots: { ...common.snapshots, storage: newStorage, baseStorage: sandbox.storeUrl },
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(readingOldBases.saved, true, readingOldBases.saved ? "" : readingOldBases.error.message);
	});

	test("a worktree whose base is gone from the storage it was set up with too isn't told the base is there", async () => {
		const sandbox = createSnapshotSandbox("atomic-save-moved-base-gone-");
		const mock = createMockMount();
		const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const mount = sandbox.mount("a");
		const init = await initSnapshotWorktree({ cwd: mount, baseId: prepared.base.baseId, ...common });
		writeImageBlock(init.imagePath, BLOCK * 4, 0xab);
		rmSync(join(sandbox.storeDir, "bases", `${prepared.base.baseId}.json`));

		const newStoreDir = join(sandbox.root, "new-store");
		mkdirSync(newStoreDir, { recursive: true });
		const newStorage = pathToFileURL(newStoreDir).toString();
		const moved = await saveSnapshot({
			cwd: mount,
			snapshots: { ...common.snapshots, storage: newStorage },
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(moved.saved, false);
		if (moved.saved) throw new Error("unreachable");
		assert.equal(moved.error.code, "base-unavailable");
		assert.doesNotMatch(moved.error.message, /still there/u);
		assert.ok(
			moved.error.message.includes(`to the storage that holds that base (${sandbox.storeUrl}, if it still does)`),
			moved.error.message,
		);
	});

	test("a worktree with saved generations names where it last saved, and the base a new chain here needs", async () => {
		const sandbox = createSnapshotSandbox("atomic-save-moved-chain-");
		const mock = createMockMount();
		const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const mount = sandbox.mount("a");
		const init = await initSnapshotWorktree({ cwd: mount, baseId: prepared.base.baseId, ...common });
		writeImageBlock(init.imagePath, BLOCK * 4, 0xab);
		const first = await saveSnapshot({ cwd: mount, chain: CHAIN, ...common });
		assert.equal(first.saved, true, first.saved ? "" : first.error.message);
		writeImageBlock(init.imagePath, BLOCK * 5, 0xcd);

		const newStoreDir = join(sandbox.root, "new-store");
		mkdirSync(newStoreDir, { recursive: true });
		const newStorage = pathToFileURL(newStoreDir).toString();
		const moved = await saveSnapshot({
			cwd: mount,
			chain: CHAIN,
			snapshots: { ...common.snapshots, storage: newStorage },
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(moved.saved, false);
		if (moved.saved) throw new Error("unreachable");
		assert.equal(moved.error.code, "chain-conflict");
		assert.equal(
			moved.error.message,
			`Chain "${CHAIN}" has no head in snapshot storage ${newStorage}, and this worktree last saved generation 1 of it to ${sandbox.storeUrl}. ` +
				`To keep saving to that chain, set the snapshot storage from the SDK option snapshots.storage back to ${sandbox.storeUrl}, with the base storage it used then, if any. ` +
				`To start a new chain in ${newStorage} from this worktree instead, Atomic needs its base "${prepared.base.baseId}", which it didn't find in ${newStorage}: ` +
				"set the SDK option snapshots.baseStorage (or snapshots.baseStorage in settings.json) to the storage that held " +
				"that base when this worktree last saved, then pass a new `chain` with the same options.",
		);

		// The way out it names works: the base storage set to where the base is, then a new chain.
		const newChain = await saveSnapshot({
			cwd: mount,
			chain: "moved-chain",
			newChain: true,
			snapshots: { ...common.snapshots, storage: newStorage, baseStorage: sandbox.storeUrl },
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(newChain.saved, true, newChain.saved ? "" : newChain.error.message);
	});

	test("when the base storage in use holds the base, the refusal says a new chain can start as it is", async () => {
		const sandbox = createSnapshotSandbox("atomic-save-moved-base-kept-");
		const mock = createMockMount();
		const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const mount = sandbox.mount("a");
		const init = await initSnapshotWorktree({ cwd: mount, baseId: prepared.base.baseId, ...common });
		writeImageBlock(init.imagePath, BLOCK * 4, 0xab);
		const first = await saveSnapshot({ cwd: mount, chain: CHAIN, ...common });
		assert.equal(first.saved, true, first.saved ? "" : first.error.message);
		writeImageBlock(init.imagePath, BLOCK * 5, 0xcd);

		const newStoreDir = join(sandbox.root, "new-store");
		mkdirSync(newStoreDir, { recursive: true });
		const newStorage = pathToFileURL(newStoreDir).toString();
		const moved = { ...common.snapshots, storage: newStorage, baseStorage: sandbox.storeUrl };
		const refused = await saveSnapshot({
			cwd: mount,
			chain: CHAIN,
			snapshots: moved,
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(refused.saved, false);
		if (refused.saved) throw new Error("unreachable");
		assert.equal(refused.error.code, "chain-conflict");
		assert.equal(
			refused.error.message,
			`Chain "${CHAIN}" has no head in snapshot storage ${newStorage}, and this worktree last saved generation 1 of it to ${sandbox.storeUrl}. ` +
				`To keep saving to that chain, set the snapshot storage from the SDK option snapshots.storage back to ${sandbox.storeUrl}, with the base storage it used then, if any. ` +
				`To start a new chain in ${newStorage} from this worktree instead, pass a new \`chain\` with the same options; ` +
				`its base "${prepared.base.baseId}" is in ${sandbox.storeUrl}.`,
		);

		const newChain = await saveSnapshot({
			cwd: mount,
			chain: "moved-chain",
			newChain: true,
			snapshots: moved,
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(newChain.saved, true, newChain.saved ? "" : newChain.error.message);
	});

	for (const [surface, override, fixes] of [
		[
			"cli",
			(storage: string) => ({ cli: { storage } }),
			{
				keep: "set the snapshot storage from --storage back to",
				found: "run the save again with --chain <new id> and its other options kept; its base",
				notFound:
					"set snapshots.baseStorage (or --base-storage) to the storage that held that base when this worktree last saved, then run the save again with --chain <new id> and its other options kept.",
				earlier: "Set snapshots.baseStorage (or --base-storage) to",
			},
		],
		[
			"rpc",
			(storage: string) => ({ surface: "rpc" as const, rpc: { storage } }),
			{
				keep: "set the snapshot storage from the RPC command set_snapshots back to",
				found: "send set_snapshots with a new `chain`, then save_snapshot again; its base",
				notFound:
					"set snapshots.baseStorage in settings.json (or ATOMIC_SNAPSHOTS_BASE_STORAGE) to the storage that held that base when this worktree last saved, then send set_snapshots with a new `chain`, then save_snapshot again.",
				earlier: "Set snapshots.baseStorage in settings.json (or ATOMIC_SNAPSHOTS_BASE_STORAGE) to",
			},
		],
	] as const) {
		test(`after a storage change, the refusals name the ${surface} caller's way to a new chain and to the base storage`, async () => {
			const sandbox = createSnapshotSandbox(`atomic-save-moved-${surface}-`);
			const mock = createMockMount();
			const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
			const prepared = await prepareTestBase(sandbox, mock.controller);
			const newStoreDir = join(sandbox.root, "new-store");
			mkdirSync(newStoreDir, { recursive: true });
			const newStorage = pathToFileURL(newStoreDir).toString();

			// A worktree set up with the first storage, before it ever saved: its base is still there.
			const fresh = sandbox.mount("fresh");
			await initSnapshotWorktree({ cwd: fresh, baseId: prepared.base.baseId, ...common });
			// The SDK layer outranks the command line's, so the storage the setup used leaves it.
			const { storage: _setupStorage, ...withoutStorage } = common.snapshots;
			// The new storage comes from this caller's own override, which wins over the settings it would otherwise read.
			const earlier = await saveSnapshotInternal({
				cwd: fresh,
				...common,
				snapshots: withoutStorage,
				...override(newStorage),
			});
			assert.equal(earlier.saved, false);
			if (earlier.saved) throw new Error("unreachable");
			assert.ok(earlier.error.message.includes(fixes.earlier), earlier.error.message);
			assert.ok(
				earlier.error.message.endsWith(`, or ${fixes.keep} ${sandbox.storeUrl}.`),
				`${earlier.error.message}\nexpected to end with: , or ${fixes.keep} ${sandbox.storeUrl}.`,
			);

			const mount = sandbox.mount("a");
			const init = await initSnapshotWorktree({ cwd: mount, baseId: prepared.base.baseId, ...common });
			writeImageBlock(init.imagePath, BLOCK * 4, 0xab);
			const first = await saveSnapshot({ cwd: mount, chain: CHAIN, ...common });
			assert.equal(first.saved, true, first.saved ? "" : first.error.message);
			writeImageBlock(init.imagePath, BLOCK * 5, 0xcd);
			for (const [baseStorage, fix] of [
				[undefined, fixes.notFound],
				[sandbox.storeUrl, fixes.found],
			] as const) {
				const refused = await saveSnapshotInternal({
					cwd: mount,
					chain: CHAIN,
					...common,
					snapshots: { ...withoutStorage, ...(baseStorage ? { baseStorage } : {}) },
					...override(newStorage),
				});
				assert.equal(refused.saved, false);
				if (refused.saved) throw new Error("unreachable");
				assert.equal(refused.error.code, "chain-conflict");
				assert.ok(refused.error.message.includes(`${fixes.keep} ${sandbox.storeUrl},`), refused.error.message);
				assert.ok(refused.error.message.includes(fix), refused.error.message);
				assert.doesNotMatch(refused.error.message, surface === "cli" ? /newChain/u : /--new-chain|--base-storage/u);
				assert.doesNotMatch(refused.error.message, /atomic snapshots save --new-chain/u);
			}
		});
	}

	test("a base record without its data object doesn't count as the base being there", async () => {
		const sandbox = createSnapshotSandbox("atomic-save-moved-base-data-gone-");
		const mock = createMockMount();
		const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const mount = sandbox.mount("a");
		const init = await initSnapshotWorktree({ cwd: mount, baseId: prepared.base.baseId, ...common });
		writeImageBlock(init.imagePath, BLOCK * 4, 0xab);
		const first = await saveSnapshot({ cwd: mount, chain: CHAIN, ...common });
		assert.equal(first.saved, true, first.saved ? "" : first.error.message);
		writeImageBlock(init.imagePath, BLOCK * 5, 0xcd);
		// The base's record stays, but its data object is gone from the storage that holds the record.
		rmSync(join(sandbox.storeDir, ...prepared.base.compactKey.split("/")));

		const newStoreDir = join(sandbox.root, "new-store");
		mkdirSync(newStoreDir, { recursive: true });
		const newStorage = pathToFileURL(newStoreDir).toString();
		const refused = await saveSnapshot({
			cwd: mount,
			chain: CHAIN,
			snapshots: { ...common.snapshots, storage: newStorage, baseStorage: sandbox.storeUrl },
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(refused.saved, false);
		if (refused.saved) throw new Error("unreachable");
		assert.equal(refused.error.code, "chain-conflict");
		assert.ok(
			refused.error.message.includes(
				`Atomic needs its base "${prepared.base.baseId}", which it didn't find in ${sandbox.storeUrl}:`,
			),
			refused.error.message,
		);
		assert.doesNotMatch(refused.error.message, / is in /u);
	});

	test("setting storage back to where the chain is keeps saving to it", async () => {
		const sandbox = createSnapshotSandbox("atomic-save-moved-back-");
		const mock = createMockMount();
		const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const mount = sandbox.mount("a");
		const init = await initSnapshotWorktree({ cwd: mount, baseId: prepared.base.baseId, ...common });
		writeImageBlock(init.imagePath, BLOCK * 4, 0xab);
		const first = await saveSnapshot({ cwd: mount, chain: CHAIN, ...common });
		assert.equal(first.saved, true, first.saved ? "" : first.error.message);
		writeImageBlock(init.imagePath, BLOCK * 5, 0xcd);
		const newStoreDir = join(sandbox.root, "new-store");
		mkdirSync(newStoreDir, { recursive: true });
		const refused = await saveSnapshot({
			cwd: mount,
			chain: CHAIN,
			snapshots: { ...common.snapshots, storage: pathToFileURL(newStoreDir).toString() },
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(refused.saved, false);

		const back = await saveSnapshot({ cwd: mount, chain: CHAIN, ...common });
		assert.equal(back.saved, true, back.saved ? "" : back.error.message);
		if (!back.saved) throw new Error("unreachable");
		assert.equal(back.generation, 2);
	});
});

describe("saving without the pieces a snapshot needs", () => {
	test("names the missing disk image and the missing base", async () => {
		const sandbox = createSnapshotSandbox("atomic-save-missing-");
		const mock = createMockMount();
		const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
		const mount = sandbox.mount("plain");

		const noImage = await saveSnapshot({ cwd: mount, chain: CHAIN, ...common });
		assert.equal(noImage.saved, false);
		if (noImage.saved) throw new Error("unreachable");
		assert.equal(noImage.error.code, "not-mounted");
		assert.equal(
			noImage.error.message,
			`${mount} isn't a snapshot worktree, so there is nothing to save. To make one, create a base with \`atomic snapshots base create --repo <url>\`, then run \`atomic snapshots init --base <baseId> --worktree <dir>\` and work in that folder.`,
		);

		const image = join(sandbox.root, "loose.img");
		writeFileSync(image, Buffer.alloc(BLOCK));
		const noBase = await saveSnapshot({ cwd: mount, chain: CHAIN, imagePath: image, ...common });
		assert.equal(noBase.saved, false);
		if (noBase.saved) throw new Error("unreachable");
		assert.equal(noBase.error.code, "base-unavailable");
		assert.equal(
			noBase.error.message,
			"No prepared base image is associated with this worktree. Initialize with `atomic snapshots init --base <baseId>` or pass `baseId`.",
		);
		assert.equal(statSync(image).size, BLOCK);
	});

	test("explains that snapshots are off", async () => {
		const sandbox = createSnapshotSandbox("atomic-save-off-");
		const mock = createMockMount();
		const res = await saveSnapshot({
			cwd: sandbox.mount("x"),
			snapshots: { ...snapshotSettings(sandbox, mock.controller), on: false },
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(res.saved, false);
		if (res.saved) throw new Error("unreachable");
		assert.equal(res.error.code, "snapshots-off");
		assert.equal(
			res.error.message,
			"Snapshots are turned off. Enable them with `atomic snapshots on --storage <url>`.",
		);
		assert.deepEqual(res.omitted, []);
	});
});

describe("snapshot state of a worktree", () => {
	test("reports fresh, initialized, current and behind worktrees", async () => {
		const env = await savedChain();
		const fresh = await snapshotHead({ cwd: env.sandbox.mount("fresh"), chain: "other-chain", ...env.common });
		assert.deepEqual(fresh, {
			saved: false,
			snapshotId: null,
			chain: "other-chain",
			omitted: [{ reason: "unverified", message: WORKTREE_NOT_SET_UP }],
			changedPaths: [],
			changedCount: 0,
		});

		const mountB = env.sandbox.mount("b");
		await initSnapshotWorktree({
			cwd: mountB,
			baseId: env.prepared.base.baseId,
			chain: "other-chain",
			...env.common,
		});
		assert.deepEqual(await snapshotHead({ cwd: mountB, ...env.common }), {
			saved: true,
			snapshotId: null,
			chain: "other-chain",
			generation: 0,
			baseId: env.prepared.base.baseId,
		});

		const current = await snapshotHead({ cwd: env.mountA, ...env.common });
		assert.equal(current.saved, true);
		if (!current.saved) throw new Error("unreachable");
		assert.equal(current.chain, CHAIN);
		assert.equal(current.generation, 1);
		assert.equal(current.snapshotId, env.gen1.snapshotId);
		assert.equal(current.baseId, env.prepared.base.baseId);
		assert.equal(current.head?.generation, 1);
		assert.equal(current.head?.snapshotId, env.gen1.snapshotId);

		const mountC = env.sandbox.mount("c");
		const woke = await restoreSnapshot({ cwd: mountC, chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		writeImageBlock(woke.imagePath, BLOCK * 6, 0x66);
		const gen2 = await saveSnapshot({ cwd: mountC, chain: CHAIN, ...env.common });
		if (!gen2.saved) throw gen2.error;

		const behind = await snapshotHead({ cwd: env.mountA, ...env.common });
		assert.equal(behind.saved, false);
		if (behind.saved) throw new Error("unreachable");
		assert.equal(behind.snapshotId, gen2.snapshotId);
		assert.equal(behind.baseId, env.prepared.base.baseId);
		assert.equal(behind.head?.generation, 2);
		assert.deepEqual(behind.omitted, []);
		assert.equal(behind.error, undefined);
	});

	test("reports a worktree edited after its last save as not saved", async () => {
		const env = await savedChain();
		const before = await snapshotHead({ cwd: env.mountA, ...env.common });
		assert.equal(before.saved, true);
		await new Promise((resolve) => setTimeout(resolve, 20));
		writeImageBlock(env.imageA, BLOCK * 11, 0x1b);
		writeFileSync(join(env.mountA, "edited.txt"), "edited");
		const after = await snapshotHead({ cwd: env.mountA, ...env.common });
		assert.equal(after.saved, false);
		if (after.saved) throw new Error("unreachable");
		assert.equal(after.snapshotId, env.gen1.snapshotId);
		assert.deepEqual(after.changedPaths, [env.imageA]);
		assert.equal(after.changedCount, 1);
		assert.equal(after.head?.generation, 1);
	});

	test("reports a saved worktree whose chain head disappeared from storage", async () => {
		const env = await savedChain();
		rmSync(join(env.sandbox.storeDir, "heads"), { recursive: true, force: true });
		const state = await snapshotHead({ cwd: env.mountA, ...env.common });
		assert.deepEqual(state, {
			saved: false,
			snapshotId: env.gen1.snapshotId,
			chain: CHAIN,
			baseId: env.prepared.base.baseId,
			omitted: [],
			changedPaths: [],
			changedCount: 0,
		});
		const listed = await listSnapshots({ cwd: env.mountA, ...env.common });
		assert.deepEqual(listed, { chain: CHAIN, generations: [] });
	});

	test("reports snapshots being off as an error with the chain it would use", async () => {
		const env = await savedChain();
		const off = await snapshotHead({
			cwd: env.mountA,
			chain: "named",
			snapshots: { ...env.snapshots, on: false },
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		assert.equal(off.saved, false);
		if (off.saved) throw new Error("unreachable");
		assert.equal(off.chain, "named");
		assert.equal(off.error?.code, "snapshots-off");
		assert.equal(off.snapshotId, null);
	});

	test("reports an unreadable chain marker as an error instead of throwing", async () => {
		const env = await savedChain();
		const { stateDir } = await resolveWorktreeStateDir(env.sandbox.imageDir, env.mountA);
		writeFileSync(join(stateDir, "chain.json"), "{ broken");
		const state = await snapshotHead({ cwd: env.mountA, chain: "named", ...env.common });
		assert.equal(state.saved, false);
		if (state.saved) throw new Error("unreachable");
		assert.equal(state.chain, "named");
		assert.equal(state.error?.code, "io");
	});
});

describe("listing generations", () => {
	test("needs a storage location", async () => {
		const sandbox = createSnapshotSandbox("atomic-list-");
		const mock = createMockMount();
		await assert.rejects(
			listSnapshots({
				cwd: sandbox.mount("x"),
				chain: CHAIN,
				snapshots: { ...snapshotSettings(sandbox, mock.controller), storage: undefined },
				agentDir: sandbox.agentDir,
				env: {},
			}),
			(error) => isSnapshotError(error) && error.code === "no-storage",
		);
	});
});
