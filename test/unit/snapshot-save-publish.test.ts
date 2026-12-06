import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, test } from "vitest";
import {
	formatHeadAdvancedMessage,
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshotGenerations,
	readChainMarker,
	resolveWorktreeStateDir,
	restoreSnapshot,
	saveSnapshot,
	saveSnapshotInternal,
	snapshotHead,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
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
	return (await listSnapshotGenerations({ cwd: env.mountA, chain: CHAIN, ...env.common })).head?.generation;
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
		) as { diff: { buckets: { bucket: number; layers: { dataKey: string }[] }[] } };
		const bucket0 = manifest1.diff.buckets.find((b) => b.bucket === 0)!;
		rmSync(join(env.sandbox.storeDir, ...bucket0.layers[0]!.dataKey.split("/")));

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

	test("a small edit uploads about the changed block, not its whole bucket", async () => {
		const env = await savedChain();
		// 400 blocks of bytes that don't compress, in the same bucket as the block the small edit changes.
		const noise = randomBytes(400 * BLOCK);
		const fd = openSync(env.imageA, "r+");
		try {
			writeSync(fd, noise, 0, noise.byteLength, BLOCK * 8);
		} finally {
			closeSync(fd);
		}
		const big = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(big.saved, true);
		if (!big.saved) throw new Error("unreachable");

		writeImageBlock(env.imageA, BLOCK * 200, 0x5a);
		const small = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(small.saved, true);
		if (!small.saved) throw new Error("unreachable");
		assert.ok(big.uploadedBytes > 0);
		assert.ok(
			small.uploadedBytes * 10 < big.uploadedBytes,
			`the small edit uploaded ${small.uploadedBytes} bytes; the save that changed 400 blocks uploaded ${big.uploadedBytes}`,
		);

		const woke = await restoreSnapshot({ cwd: env.sandbox.mount("b"), chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 200), Buffer.alloc(BLOCK, 0x5a));
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 201), noise.subarray(193 * BLOCK, 194 * BLOCK));
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
	});

	test("a save after rolling back stores the image it saved, not the generation it last saved itself", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 5, 0xb1);
		const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(gen2.saved, true);

		const rolled = await restoreSnapshot({ cwd: env.mountA, chain: CHAIN, generation: 1, ...env.common });
		if (rolled.status !== "restored") throw new Error(`unexpected ${rolled.status}`);
		writeImageBlock(rolled.imagePath, BLOCK * 6, 0xb2);
		const after = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(after.saved, true);
		if (!after.saved) throw new Error("unreachable");

		const woke = await restoreSnapshot({ cwd: env.sandbox.mount("b"), chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.equal(woke.generation, after.generation);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 5), Buffer.alloc(BLOCK, 0));
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 6), Buffer.alloc(BLOCK, 0xb2));
	});

	test("keeps only the configured number of generations in history", async () => {
		const env = await savedChain({}, { keepGenerations: 2 });
		for (const [i, fill] of [0x21, 0x22, 0x23].entries()) {
			writeImageBlock(env.imageA, BLOCK * (10 + i), fill);
			const saved = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
			assert.equal(saved.saved, true);
		}
		const listed = await listSnapshotGenerations({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(listed.head?.generation, 4);
		assert.deepEqual(
			listed.generations.map((g) => g.generation),
			[3, 4],
		);
	});
});

describe("saving with snapshots.keepGenerations", () => {
	/** The uncompressed bytes of every stored object the generation's manifest names. */
	function namedBytes(env: Awaited<ReturnType<typeof savedChain>>, snapshotId: string): Buffer[] {
		const manifest = JSON.parse(
			readFileSync(join(env.sandbox.storeDir, "manifests", `${snapshotId}.json`), "utf8"),
		) as {
			diff: { buckets: { layers: { dataKey: string; encoding: string }[] }[] };
		};
		return manifest.diff.buckets.flatMap((b) =>
			b.layers.map((l) => {
				const stored = readFileSync(join(env.sandbox.storeDir, ...l.dataKey.split("/")));
				return l.encoding === "zstd" ? zstdDecompressSync(stored) : stored;
			}),
		);
	}

	test("a save stops naming bytes that only generations no longer kept had", async () => {
		const env = await savedChain({}, { keepGenerations: 2 });
		const first = Buffer.alloc(BLOCK, 0xaa);
		writeImageBlock(env.imageA, BLOCK * 4, 0xab);
		const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		if (!gen2.saved) throw gen2.error;
		// Generation 2 adds its block 4 on top of generation 1's, which both generations still need.
		assert.equal(
			namedBytes(env, gen2.snapshotId).some((bytes) => bytes.includes(first)),
			true,
		);

		// Generation 3 changes another bucket only. With two generations kept, generation 1 is pruned, and no
		// kept generation has its block 4 any more.
		writeImageBlock(env.imageA, FAR, 0x11);
		const gen3 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		if (!gen3.saved) throw gen3.error;
		assert.equal(gen3.generation, 3);
		assert.equal(
			namedBytes(env, gen3.snapshotId).some((bytes) => bytes.includes(first)),
			false,
		);

		const woke = await restoreSnapshot({ cwd: env.sandbox.mount("b"), chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xab));
		assert.deepEqual(readImageSlice(woke.imagePath, FAR), Buffer.alloc(BLOCK, 0x11));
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
				const listed = await listSnapshotGenerations({ cwd: mountB, chain: CHAIN, ...env.common });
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
			formatHeadAdvancedMessage({ chain: CHAIN, headGeneration: 2, expectedGeneration: 1, headUpdatedAt }),
		);
		assert.equal((await markerOf(env.sandbox, env.mountA))?.generation, 1);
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
			`This worktree's base "${prepared.base.baseId}" isn't in snapshot storage ${newStorage}: the worktree was set up with ${sandbox.storeUrl}, and its base is still there. Set snapshots.baseStorage (or --base-storage) to ${sandbox.storeUrl} so saves read the base from there, or set snapshots.storage back to it.`,
		);

		const readingOldBases = await saveSnapshot({
			cwd: mount,
			snapshots: { ...common.snapshots, storage: newStorage, baseStorage: sandbox.storeUrl },
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(readingOldBases.saved, true, readingOldBases.saved ? "" : readingOldBases.error.message);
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
		assert.deepEqual(fresh, { saved: true, snapshotId: null, chain: "other-chain", generation: 0 });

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
		const listed = await listSnapshotGenerations({ cwd: env.mountA, ...env.common });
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
			listSnapshotGenerations({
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
