import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, test } from "vitest";
import {
	forkSnapshot,
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshotGenerations,
	resolveWorktreeStateDir,
	restoreSnapshot,
	saveSnapshot,
	writeRestoreMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	readImageSlice,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	removeSnapshotSandboxes();
});

const SOURCE = "source-chain";

async function twoGenerations() {
	const sandbox = createSnapshotSandbox("atomic-fork-");
	const mock = createMockMount();
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const initA = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: SOURCE, ...common });
	writeImageBlock(initA.imagePath, BLOCK * 4, 0xa1);
	const gen1 = await saveSnapshot({ cwd: mountA, chain: SOURCE, ...common });
	if (!gen1.saved) throw gen1.error;
	writeImageBlock(initA.imagePath, BLOCK * 4, 0xa2);
	const gen2 = await saveSnapshot({ cwd: mountA, chain: SOURCE, ...common });
	if (!gen2.saved) throw gen2.error;
	return { sandbox, mock, snapshots, common, prepared, mountA, imageA: initA.imagePath, gen1, gen2 };
}

/** Every file under `root`, at any depth. */
function storedFiles(root: string): string[] {
	return readdirSync(root, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name));
}

function forkTempLeftovers(imageDir: string): string[] {
	const dir = join(imageDir, ".atomic-fork-tmp");
	return existsSync(dir) ? readdirSync(dir) : [];
}

describe("forking a stored generation", () => {
	test("copies the newest generation into a new chain without touching the source", async () => {
		const env = await twoGenerations();
		const forked = await forkSnapshot({ fromChain: SOURCE, chain: "  copy-1  ", ...env.common });

		assert.equal(forked.chain, "copy-1");
		assert.equal(forked.generation, 1);
		assert.match(forked.snapshotId, /^snap-[0-9a-f]{32}$/u);
		assert.notEqual(forked.snapshotId, env.gen2.snapshotId);
		assert.equal(forked.baseId, env.prepared.base.baseId);
		assert.deepEqual(forked.forkedFrom, { chain: SOURCE, generation: 2, snapshotId: env.gen2.snapshotId });
		assert.equal(forked.restored, undefined);
		assert.deepEqual(forkTempLeftovers(env.sandbox.imageDir), []);

		const copy = await listSnapshotGenerations({ cwd: env.mountA, chain: "copy-1", ...env.common });
		assert.equal(copy.head?.generation, 1);
		assert.deepEqual(
			copy.generations.map((g) => g.generation),
			[1],
		);
		assert.deepEqual(copy.generations[0]!.forkedFrom, forked.forkedFrom);
		const source = await listSnapshotGenerations({ cwd: env.mountA, chain: SOURCE, ...env.common });
		assert.equal(source.head?.snapshotId, env.gen2.snapshotId);

		const woke = await restoreSnapshot({ cwd: env.sandbox.mount("w"), chain: "copy-1", ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xa2));
	});

	test("forks an older generation by number or by snapshot id and restores it into a worktree", async () => {
		const env = await twoGenerations();
		const mountB = env.sandbox.mount("b");
		const byNumber = await forkSnapshot({
			fromChain: SOURCE,
			chain: "old-1",
			generation: 1,
			cwd: mountB,
			...env.common,
		});
		assert.deepEqual(byNumber.forkedFrom, { chain: SOURCE, generation: 1, snapshotId: env.gen1.snapshotId });
		assert.equal(byNumber.restored?.status, "restored");
		if (byNumber.restored?.status !== "restored") throw new Error("unreachable");
		assert.equal(byNumber.restored.chain, "old-1");
		assert.deepEqual(readImageSlice(byNumber.restored.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xa1));

		const byId = await forkSnapshot({
			fromChain: SOURCE,
			chain: "old-2",
			snapshotId: env.gen1.snapshotId,
			into: env.sandbox.mount("c"),
			...env.common,
		});
		assert.equal(byId.forkedFrom.generation, 1);
		assert.equal(byId.restored?.status, "restored");
	});

	test("mints a chain name when none is given", async () => {
		const env = await twoGenerations();
		const forked = await forkSnapshot({
			fromChain: SOURCE,
			...env.common,
			snapshots: { ...env.snapshots, chain: undefined },
		});
		assert.match(forked.chain, /^chain-[0-9a-f]{16}$/u);
	});

	test("refuses to overwrite a chain that already exists and to fork an empty chain", async () => {
		const env = await twoGenerations();
		await assert.rejects(
			forkSnapshot({ fromChain: SOURCE, chain: SOURCE, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "chain-conflict" &&
				error.conflict === "head-advanced" &&
				error.headGeneration === 2 &&
				error.expectedGeneration === 0 &&
				error.retryable === false &&
				error.message ===
					`Target fork chain "${SOURCE}" already has a live head (generation 2); fork refuses to overwrite an existing chain.`,
		);
		await assert.rejects(
			forkSnapshot({ fromChain: "nothing-here", chain: "new-x", ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "base-unavailable" &&
				error.retryable === false &&
				error.message === 'Source chain "nothing-here" has no snapshots to fork.',
		);
		await assert.rejects(
			forkSnapshot({ fromChain: SOURCE, chain: "new-y", generation: 7, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "generation-not-found" &&
				error.message ===
					`Generation 7 does not exist on chain "${SOURCE}"; its newest generation is 2. Run \`atomic snapshots list --chain ${SOURCE}\` to see the generations you can restore or fork.`,
		);
		assert.deepEqual(forkTempLeftovers(env.sandbox.imageDir), []);
	});

	test("needs storage for both the target and the source", async () => {
		const env = await twoGenerations();
		await assert.rejects(
			forkSnapshot({
				fromChain: SOURCE,
				chain: "x",
				...env.common,
				snapshots: { ...env.snapshots, storage: undefined },
			}),
			(error) => isSnapshotError(error) && error.code === "no-storage",
		);
		await assert.rejects(
			forkSnapshot({
				fromChain: SOURCE,
				chain: "x",
				fromSnapshots: { ...env.snapshots, storage: undefined },
				...env.common,
			}),
			(error) => isSnapshotError(error) && error.code === "no-storage",
		);
	});

	test("copies every object into another store so the fork restores from it alone", async () => {
		const env = await twoGenerations();
		const otherDir = join(env.sandbox.root, "other-store");
		const other = { ...env.snapshots, storage: pathToFileURL(otherDir).toString() };

		const forked = await forkSnapshot({
			fromChain: SOURCE,
			chain: "moved",
			fromSnapshots: env.snapshots,
			snapshots: other,
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		assert.equal(forked.generation, 1);
		rmSync(env.sandbox.storeDir, { recursive: true, force: true });

		const woke = await restoreSnapshot({
			cwd: env.sandbox.mount("far"),
			chain: "moved",
			snapshots: { ...other, baseCacheDir: join(env.sandbox.root, "far-bases") },
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.equal(woke.baseCacheHit, false);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xa2));
	});

	test("a fork into another storage location copies none of the bytes that later saves replaced", async () => {
		const env = await twoGenerations();
		const replaced = Buffer.alloc(BLOCK, 0xa1);
		const holds = (root: string, bytes: Buffer): boolean =>
			storedFiles(root).some((file) => {
				const stored = readFileSync(file);
				const zstd = stored.subarray(0, 4).equals(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]));
				return (zstd ? zstdDecompressSync(stored) : stored).includes(bytes);
			});
		// Generation 2 stores only its new block 4 and keeps generation 1's block 4 below it.
		assert.equal(holds(join(env.sandbox.storeDir, "data"), replaced), true);

		const otherDir = join(env.sandbox.root, "fresh-store");
		const other = { ...env.snapshots, storage: pathToFileURL(otherDir).toString() };
		const forked = await forkSnapshot({
			fromChain: SOURCE,
			chain: "elsewhere",
			fromSnapshots: env.snapshots,
			snapshots: other,
			agentDir: env.sandbox.agentDir,
			env: {},
		});

		assert.equal(holds(join(otherDir, "data"), replaced), false);
		const manifest = JSON.parse(readFileSync(join(otherDir, "manifests", `${forked.snapshotId}.json`), "utf8")) as {
			diff: { buckets: { layers: { generation: number }[] }[] };
		};
		for (const bucket of manifest.diff.buckets)
			assert.deepEqual(
				bucket.layers.map((l) => l.generation),
				[1],
			);
		const woke = await restoreSnapshot({
			cwd: env.sandbox.mount("w"),
			chain: "elsewhere",
			snapshots: other,
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xa2));
	});

	test("a fork into another storage location copies no stored object without checking the bytes it holds", async () => {
		const env = await twoGenerations();
		// The source manifest names, for bucket 0, one layer whose stored object holds other bytes than the bucket's.
		const manifestPath = join(env.sandbox.storeDir, "manifests", `${env.gen2.snapshotId}.json`);
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		const bucket = manifest.diff.buckets[0];
		const planted = Buffer.alloc(bucket.rawBytes, 0x5c);
		const plantedSha256 = createHash("sha256").update(planted).digest("hex");
		const plantedKey = `data/sha256/${plantedSha256.slice(0, 2)}/${plantedSha256}`;
		mkdirSync(join(env.sandbox.storeDir, ...plantedKey.split("/").slice(0, -1)), { recursive: true });
		writeFileSync(join(env.sandbox.storeDir, ...plantedKey.split("/")), planted);
		const replacedKeys = new Set(bucket.layers.map((l: { dataKey: string }) => l.dataKey));
		manifest.diff.storedBytes +=
			planted.byteLength - bucket.layers.reduce((n: number, l: { dataBytes: number }) => n + l.dataBytes, 0);
		bucket.layers = [
			{
				ranges: bucket.ranges,
				dataKey: plantedKey,
				dataSha256: plantedSha256,
				dataBytes: planted.byteLength,
				encoding: "none",
				rawSha256: bucket.rawSha256,
				rawBytes: bucket.rawBytes,
				generation: manifest.generation,
			},
		];
		manifest.blobs = [...manifest.blobs.filter((k: string) => !replacedKeys.has(k)), plantedKey].sort();
		const manifestBytes = Buffer.from(JSON.stringify(manifest));
		writeFileSync(manifestPath, manifestBytes);
		const headPath = join(env.sandbox.storeDir, "heads", `${SOURCE}.json`);
		const head = JSON.parse(readFileSync(headPath, "utf8"));
		head.manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
		writeFileSync(headPath, JSON.stringify(head));

		const otherDir = join(env.sandbox.root, "checked-store");
		const other = { ...env.snapshots, storage: pathToFileURL(otherDir).toString() };
		await assert.rejects(
			forkSnapshot({
				fromChain: SOURCE,
				chain: "checked",
				fromSnapshots: env.snapshots,
				snapshots: other,
				agentDir: env.sandbox.agentDir,
				env: {},
			}),
			(error) => isSnapshotError(error) && error.code === "corrupt",
		);
		const target = await listSnapshotGenerations({
			cwd: env.mountA,
			chain: "checked",
			snapshots: other,
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		assert.deepEqual(target.generations, []);
		assert.equal(existsSync(join(otherDir, ...plantedKey.split("/"))), false);
	});

	test("re-uses objects already in the target store and reports a missing source object", async () => {
		const env = await twoGenerations();
		const otherDir = join(env.sandbox.root, "other-store");
		const other = { ...env.snapshots, storage: pathToFileURL(otherDir).toString() };
		cpSync(join(env.sandbox.storeDir, "data"), join(otherDir, "data"), { recursive: true });
		const forked = await forkSnapshot({
			fromChain: SOURCE,
			chain: "warm",
			fromSnapshots: env.snapshots,
			snapshots: other,
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		assert.equal(forked.generation, 1);

		const manifest = JSON.parse(
			readFileSync(join(env.sandbox.storeDir, "manifests", `${env.gen2.snapshotId}.json`), "utf8"),
		) as { diff: { buckets: { layers: { dataKey: string }[] }[] } };
		const chunkKey = manifest.diff.buckets[0]!.layers[0]!.dataKey;
		rmSync(join(env.sandbox.storeDir, ...chunkKey.split("/")));
		const coldDir = join(env.sandbox.root, "cold-store");
		await assert.rejects(
			forkSnapshot({
				fromChain: SOURCE,
				chain: "cold",
				fromSnapshots: env.snapshots,
				snapshots: { ...env.snapshots, storage: pathToFileURL(coldDir).toString() },
				agentDir: env.sandbox.agentDir,
				env: {},
			}),
			(error) =>
				isSnapshotError(error) &&
				error.code === "base-unavailable" &&
				error.retryable === true &&
				error.message ===
					`Cannot fork chain "${SOURCE}" generation 2: source object "${chunkKey}" is missing (it may have been pruned; retry the fork).`,
		);
		const cold = await listSnapshotGenerations({
			cwd: env.mountA,
			chain: "cold",
			snapshots: { ...env.snapshots, storage: pathToFileURL(coldDir).toString() },
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		assert.deepEqual(cold.generations, []);
		assert.deepEqual(forkTempLeftovers(env.sandbox.imageDir), []);
	});

	test("forks a chain whose base is kept in other storage, or publishes an older generation of it again, and either restores from both", async () => {
		const sandbox = createSnapshotSandbox("atomic-fork-base-elsewhere-");
		const mock = createMockMount();
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const chainsDir = join(sandbox.root, "chains-store");
		const snapshots = {
			...snapshotSettings(sandbox, mock.controller),
			storage: pathToFileURL(chainsDir).toString(),
			baseStorage: sandbox.storeUrl,
		};
		const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
		const mountA = sandbox.mount("a");
		const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: SOURCE, ...common });
		writeImageBlock(init.imagePath, BLOCK * 4, 0xb1);
		writeImageBlock(init.imagePath, BLOCK * 9, 0xb2);
		const saved = await saveSnapshot({ cwd: mountA, chain: SOURCE, ...common });
		if (!saved.saved) throw saved.error;

		const forked = await forkSnapshot({ fromChain: SOURCE, chain: "forked", ...common });
		assert.equal(forked.generation, 1);
		const woke = await restoreSnapshot({ cwd: sandbox.mount("b"), chain: "forked", ...common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xb1));
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 9), Buffer.alloc(BLOCK, 0xb2));
		assert.equal(
			existsSync(join(chainsDir, ...prepared.base.compactKey.split("/"))),
			false,
			"the base stays where it is",
		);

		// An older generation of such a chain is published again as its head, and restores from both storages too.
		writeImageBlock(init.imagePath, BLOCK * 4, 0xb3);
		const second = await saveSnapshot({ cwd: mountA, chain: SOURCE, ...common });
		if (!second.saved) throw second.error;
		const rolledBack = await restoreSnapshot({ cwd: sandbox.mount("c"), chain: SOURCE, generation: 1, ...common });
		if (rolledBack.status !== "restored") throw new Error(`unexpected ${rolledBack.status}`);
		assert.equal(rolledBack.generation, 3);
		const again = await restoreSnapshot({ cwd: sandbox.mount("d"), chain: SOURCE, ...common });
		if (again.status !== "restored") throw new Error(`unexpected ${again.status}`);
		assert.equal(again.generation, 3);
		assert.deepEqual(readImageSlice(again.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xb1));
	});
});

describe("forking local worktree edits", () => {
	test("asks for a source chain or a new chain", async () => {
		const env = await twoGenerations();
		await assert.rejects(
			forkSnapshot({ cwd: env.mountA, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "no-chain" &&
				error.retryable === false &&
				error.message ===
					"Specify --from-chain <source> to fork a stored generation, or --new-chain to fork this worktree's local state into a new chain.",
		);
	});

	test("saves the worktree as generation 1 of a new chain and records where it came from", async () => {
		const env = await twoGenerations();
		writeImageBlock(env.imageA, BLOCK * 8, 0xb8);
		const forked = await forkSnapshot({ newChain: true, cwd: env.mountA, chain: " rescue ", ...env.common });
		assert.equal(forked.chain, "rescue");
		assert.equal(forked.generation, 1);
		assert.deepEqual(forked.forkedFrom, { chain: SOURCE, generation: 2, snapshotId: env.gen2.snapshotId });
		const source = await listSnapshotGenerations({ cwd: env.mountA, chain: SOURCE, ...env.common });
		assert.equal(source.head?.generation, 2);

		const minted = await forkSnapshot({
			newChain: true,
			cwd: env.mountA,
			...env.common,
			snapshots: { ...env.snapshots, chain: undefined },
		});
		assert.match(minted.chain, /^chain-[0-9a-f]{16}$/u);
		assert.deepEqual(minted.forkedFrom, { chain: "rescue", generation: 1, snapshotId: forked.snapshotId });
	});

	test("records a local origin for an image that was never on a chain", async () => {
		const env = await twoGenerations();
		const loose = join(env.sandbox.root, "loose.img");
		cpSync(env.imageA, loose);
		const looseBase = join(env.sandbox.root, "loose-base.img");
		cpSync(env.imageA, looseBase);
		chmodSync(looseBase, 0o600);
		writeImageBlock(looseBase, BLOCK * 30, 0x30);
		const forked = await forkSnapshot({
			newChain: true,
			cwd: env.sandbox.mount("loose"),
			chain: "from-loose",
			imagePath: loose,
			baseImagePath: looseBase,
			...env.common,
		});
		assert.deepEqual(forked.forkedFrom, { chain: "local", generation: 0, snapshotId: "" });
		assert.equal(forked.generation, 1);
	});

	test("passes on the reason a local fork could not be saved", async () => {
		const env = await twoGenerations();
		const { stateDir } = await resolveWorktreeStateDir(env.sandbox.imageDir, env.mountA);
		await writeRestoreMarker(stateDir, {
			version: 2,
			chain: SOURCE,
			snapshotId: env.gen2.snapshotId,
			generation: 2,
			startedAt: new Date().toISOString(),
		});
		await assert.rejects(
			forkSnapshot({ newChain: true, cwd: env.mountA, chain: "blocked", ...env.common }),
			(error) => isSnapshotError(error) && error.code === "restore-incomplete",
		);
	});
});
