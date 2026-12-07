import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { blockdiffCreate } from "@bastani/atomic-natives";
import { afterEach, describe, test, vi } from "vitest";
import {
	manifestObjectKey,
	openSnapshotObjectStore,
	type SnapshotObjectStore,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { splitBdiffIntoAlignedChunks } from "../../packages/coding-agent/src/core/snapshots/bdiff-chunks.js";
import { resolveEffectiveSnapshotConfig } from "../../packages/coding-agent/src/core/snapshots/capture.js";
import {
	forkSnapshot,
	initSnapshotWorktree,
	isSnapshotError,
	restoreSnapshot,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { loadNativeBlockdiff } from "../../packages/coding-agent/src/core/snapshots/native-blockdiff.js";
import { stageGenerationImage } from "../../packages/coding-agent/src/core/snapshots/restore.js";
import { spawnSyncCollect } from "../helpers/runtime.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	IMAGE_BYTES,
	prepareTestBase,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";
import { startStandInMountHelper } from "../helpers/stand-in-mount-helper.js";

type Json = Record<string, unknown>;

const stores: SnapshotObjectStore[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	while (cleanups.length > 0) await cleanups.pop()!();
	while (stores.length > 0) await stores.pop()!.close();
	removeSnapshotSandboxes();
});

const STACK = "stack";

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Makes the block at `index` a hole where the file system can (Linux), and zeros elsewhere. */
function punchBlock(file: string, index: number): void {
	if (process.platform === "linux") {
		const punched = spawnSyncCollect(["fallocate", "-p", "-o", String(index * BLOCK), "-l", String(BLOCK), file]);
		if (punched.exitCode === 0) return;
	}
	writeImageBlock(file, index * BLOCK, 0);
}

/**
 * What each save of the stacked chain changes: blocks written with a byte, and blocks punched out (`0`). Save 3 also
 * puts back a block save 1 wrote, so only a stack applied in order rebuilds it.
 */
const EDITS: readonly (readonly [block: number, byte: number])[][] = [
	[
		[3, 0x31],
		[700, 0x32],
		[2100, 0x33],
	],
	[
		[3, 0x41],
		[701, 0x42],
		[2100, 0],
	],
	[
		[3, 0x31],
		[702, 0x51],
		[1, 0],
	],
	[
		[700, 0],
		[2101, 0x61],
		[3000, 0x62],
	],
	[
		[3, 0x71],
		[702, 0],
		[4000, 0x72],
	],
];

interface StackedChain {
	readonly sandbox: SnapshotSandbox;
	readonly store: SnapshotObjectStore;
	readonly snapshots: ReturnType<typeof snapshotSettings>;
	readonly mounted: ReadonlyMap<string, string>;
	/** `images[k - 1]` holds generation k's image bytes. */
	readonly images: readonly string[];
	/** The stored chunk keys of each generation's own layer. */
	readonly layerChunkKeys: readonly (readonly string[])[];
}

/**
 * Publishes chain "stack", whose generation k is the base with the diffs of saves 1..k applied in order, each diff
 * taken against the image before it. Generation 3 starts over with one diff against the base, as a save past the
 * stack bound does, so generations 1 and 3 are single-diff (version 3) and 2, 4 and 5 are stacks (version 4).
 */
async function stackedChain(
	options: {
		readonly recordImageDigest?: boolean;
		/** Each generation's bucket size, in order; the store's own when left out. */
		readonly chunkSizes?: readonly number[];
	} = {},
): Promise<StackedChain> {
	const sandbox = createSnapshotSandbox("atomic-stacked-restore-");
	const mock = createMockMount();
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const source = sandbox.mount("source");
	const init = await initSnapshotWorktree({
		cwd: source,
		baseId: prepared.base.baseId,
		chain: "source",
		snapshots,
		agentDir: sandbox.agentDir,
		env: {},
	});
	const images: string[] = [];
	for (const [index, edits] of EDITS.entries()) {
		for (const [block, byte] of edits) {
			if (byte === 0) punchBlock(init.imagePath, block);
			else writeImageBlock(init.imagePath, block * BLOCK, byte);
		}
		const image = join(sandbox.root, `generation-${index + 1}.img`);
		copyFileSync(init.imagePath, image);
		images.push(image);
	}
	// A real save, for the base fields and the shape every manifest of this store has.
	const saved = await saveSnapshot({ cwd: source, chain: "source", snapshots, agentDir: sandbox.agentDir, env: {} });
	if (!saved.saved) throw saved.error;
	const template = JSON.parse(
		readFileSync(join(sandbox.storeDir, "manifests", `${saved.snapshotId}.json`), "utf8"),
	) as Json;
	const diff = template.diff as Json;
	const store = await openSnapshotObjectStore({ url: sandbox.storeUrl, cacheMaxBytes: 0 });
	stores.push(store);

	const layers: Json[] = [];
	const layerChunkKeys: string[][] = [];
	const history: Json[] = [];
	for (const [index, image] of images.entries()) {
		const generation = index + 1;
		const startsOver = generation === 1 || generation === 3;
		const bdiffPath = join(sandbox.root, `layer-${generation}.bdiff`);
		const created = await blockdiffCreate({
			bdiffOutput: bdiffPath,
			targetFile: image,
			baseFile: startsOver ? prepared.localBasePath : images[index - 1]!,
			verify: true,
		});
		const split = await splitBdiffIntoAlignedChunks(bdiffPath, {
			tempDir: sandbox.root,
			chunkSizeBytes: options.chunkSizes?.[index] ?? (diff.chunkSizeBytes as number),
			compression: "zstd",
		});
		for (const piece of split.chunks) {
			const bytes = readFileSync(piece.filePath!);
			await store.putIfAbsent(piece.chunk.dataKey, bytes, {
				sha256: piece.chunk.dataSha256,
				size: bytes.byteLength,
			});
		}
		const snapshotId = `snap-stacked-${generation}`;
		const previous = layers.at(-1);
		const layer = {
			generation,
			snapshotId,
			against: startsOver ? "base" : { generation: previous!.generation, snapshotId: previous!.snapshotId },
			chunkSizeBytes: options.chunkSizes?.[index] ?? diff.chunkSizeBytes,
			chunks: split.chunks.map((piece) => piece.chunk),
			rangeCount: split.totalRangeCount,
			diffDataBytes: split.totalDiffDataBytes,
			storedBytes: split.totalStoredBytes,
			rawBdiffSha256: created.bdiffSha256,
			imageBytes: IMAGE_BYTES,
			...(options.recordImageDigest === false ? {} : { targetRawSha256: sha256File(image) }),
		};
		layerChunkKeys.push(layer.chunks.map((chunk) => chunk.dataKey));
		const stack = startsOver ? [layer] : [...layers.slice(layers.findLastIndex((l) => l.against === "base")), layer];
		layers.push(layer);
		const { generation: _g, snapshotId: _s, against: _a, imageBytes: _i, ...ownDiff } = layer;
		const manifest = {
			...template,
			...(stack.length > 1 ? { version: 4, layers: stack } : {}),
			chain: STACK,
			snapshotId,
			generation,
			createdAt: new Date(Date.UTC(2026, 0, generation)).toISOString(),
			diff: ownDiff,
			history: [...history],
			blobs: [
				...new Set([
					(template.base as Json).compactKey as string,
					...stack.flatMap((l) => (l.chunks as { dataKey: string }[]).map((chunk) => chunk.dataKey)),
				]),
			],
		};
		const bytes = new TextEncoder().encode(JSON.stringify(manifest));
		const manifestSha256 = sha256Bytes(bytes);
		await store.putIfAbsent(manifestObjectKey(snapshotId), bytes, { sha256: manifestSha256, size: bytes.byteLength });
		await store.compareAndSwapHead(
			STACK,
			{
				version: 1,
				generation,
				writerId: "stacked-test",
				snapshotId,
				manifestKey: manifestObjectKey(snapshotId),
				manifestSha256,
				baseFingerprint: (template.base as Json).rawSha256 as string,
				updatedAt: manifest.createdAt,
			},
			{ expectedHeadGeneration: generation - 1 },
		);
		history.push({
			generation,
			snapshotId,
			manifestKey: manifestObjectKey(snapshotId),
			manifestSha256,
			baseId: (template.base as Json).baseId,
			dataBytes: layer.storedBytes,
			diffDataBytes: layer.diffDataBytes,
			createdAt: manifest.createdAt,
		});
	}
	return { sandbox, store, snapshots, mounted: mock.mounted, images, layerChunkKeys };
}

function stagedLeftovers(folder: string): string[] {
	return existsSync(folder) ? readdirSync(folder).filter((name) => name.startsWith(".atomic-restore-stage-")) : [];
}

describe("restoring a generation stacked from layers", () => {
	test("every generation restores byte for byte, through stacks, a restart from the base and punched holes", async () => {
		const chain = await stackedChain();
		const { sandbox, snapshots } = chain;
		const head = await restoreSnapshot({
			cwd: sandbox.mount("head"),
			chain: STACK,
			snapshots,
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(head.status, "restored");
		assert.ok(head.status === "restored" && readFileSync(head.imagePath).equals(readFileSync(chain.images[4]!)));
		for (const generation of [1, 2, 3, 4]) {
			const forked = await forkSnapshot({
				fromChain: STACK,
				generation,
				chain: `fork-${generation}`,
				into: sandbox.mount(`fork-${generation}`),
				snapshots,
				agentDir: sandbox.agentDir,
				env: {},
			});
			assert.ok(forked.restored?.status === "restored", `generation ${generation}: ${JSON.stringify(forked)}`);
			assert.ok(
				readFileSync(forked.restored.imagePath).equals(readFileSync(chain.images[generation - 1]!)),
				`generation ${generation}`,
			);
		}
	});

	test("where the first layer shares the base's blocks, the later layers are written in place, not through image copies", async () => {
		const chain = await stackedChain();
		const { sandbox, snapshots } = chain;
		const native = loadNativeBlockdiff();
		const apply = native.blockdiffApply.bind(native);
		const layerApplies: string[] = [];
		// Report every apply as sharing blocks, as XFS, btrfs and ReFS do, whatever this machine's file system can.
		vi.spyOn(native, "blockdiffApply").mockImplementation(async (options) => {
			if (/layer-\d+\.bdiff$/u.test(options.bdiffInput)) layerApplies.push(options.bdiffInput);
			return { ...(await apply(options)), usedReflink: true };
		});
		const head = await restoreSnapshot({
			cwd: sandbox.mount("shared-blocks"),
			chain: STACK,
			snapshots,
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.ok(head.status === "restored" && readFileSync(head.imagePath).equals(readFileSync(chain.images[4]!)));
		assert.equal(head.status === "restored" && head.usedReflink, true);
		// Generation 5 stacks three layers: only the first goes through a copy of the base.
		assert.deepEqual(
			layerApplies.map((path) => path.split(/[\\/]/u).at(-1)),
			["layer-1.bdiff"],
		);
	});

	test("an image named in a folder other than the worktree's checked state folder takes each later layer in a new file", async () => {
		const chain = await stackedChain();
		const { sandbox, snapshots } = chain;
		const native = loadNativeBlockdiff();
		const apply = native.blockdiffApply.bind(native);
		const layerApplies: string[] = [];
		vi.spyOn(native, "blockdiffApply").mockImplementation(async (options) => {
			if (/layer-\d+\.bdiff$/u.test(options.bdiffInput)) layerApplies.push(options.bdiffInput);
			return { ...(await apply(options)), usedReflink: true };
		});
		const imagePath = join(sandbox.imageDir, "elsewhere", "named.img");
		const head = await restoreSnapshot({
			cwd: sandbox.mount("named"),
			chain: STACK,
			imagePath,
			snapshots,
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.ok(head.status === "restored", JSON.stringify(head));
		assert.ok(readFileSync(imagePath).equals(readFileSync(chain.images[4]!)));
		assert.deepEqual(
			layerApplies.map((path) => path.split(/[\\/]/u).at(-1)),
			["layer-1.bdiff", "layer-2.bdiff", "layer-3.bdiff"],
		);
	});

	test.skipIf(process.platform !== "linux")(
		"in a mount helper's images folder, which other programs may write, each later layer goes into a new file",
		async () => {
			const chain = await stackedChain();
			const { sandbox } = chain;
			const images = join(sandbox.root, "helper-images");
			const slots = join(sandbox.root, "slots");
			mkdirSync(images, { recursive: true });
			mkdirSync(slots, { recursive: true });
			const helper = await startStandInMountHelper({
				root: sandbox.root,
				images,
				slots,
				onCleanup: (cleanup) => cleanups.push(cleanup),
			});
			const { mountController: _ownController, ...settings } = chain.snapshots;
			const native = loadNativeBlockdiff();
			const apply = native.blockdiffApply.bind(native);
			const layerApplies: string[] = [];
			// Report every apply as sharing blocks, so the only reason to copy is the folder.
			vi.spyOn(native, "blockdiffApply").mockImplementation(async (options) => {
				if (/layer-\d+\.bdiff$/u.test(options.bdiffInput)) layerApplies.push(options.bdiffInput);
				return { ...(await apply(options)), usedReflink: true };
			});
			const head = await restoreSnapshot({
				cwd: join(slots, "stacked.root"),
				chain: STACK,
				imagePath: join(images, "stacked.img"),
				snapshots: {
					...settings,
					mountHelper: helper.path,
					mountHelperImageDir: images,
					mountHelperSlotDir: slots,
				},
				agentDir: sandbox.agentDir,
				env: {},
			});
			assert.ok(head.status === "restored", JSON.stringify(head));
			assert.ok(readFileSync(join(images, "stacked.img")).equals(readFileSync(chain.images[4]!)));
			// Generation 5 stacks three layers: every one goes through a native apply into a file of its own.
			assert.deepEqual(
				layerApplies.map((path) => path.split(/[\\/]/u).at(-1)),
				["layer-1.bdiff", "layer-2.bdiff", "layer-3.bdiff"],
			);
		},
	);

	test("every generation restores byte for byte when its layers use different bucket sizes", async () => {
		const MIB = 1024 * 1024;
		// Small buckets make many small chunks; 64 MiB buckets cover the whole image with one.
		const chain = await stackedChain({ chunkSizes: [8 * MIB, 64 * 1024, 64 * MIB, MIB, 64 * MIB] });
		const { sandbox, snapshots } = chain;
		const head = await restoreSnapshot({
			cwd: sandbox.mount("mixed-head"),
			chain: STACK,
			snapshots,
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.ok(head.status === "restored" && readFileSync(head.imagePath).equals(readFileSync(chain.images[4]!)));
		for (const generation of [1, 2, 3, 4]) {
			const forked = await forkSnapshot({
				fromChain: STACK,
				generation,
				chain: `mixed-${generation}`,
				into: sandbox.mount(`mixed-${generation}`),
				snapshots,
				agentDir: sandbox.agentDir,
				env: {},
			});
			assert.ok(forked.restored?.status === "restored", `generation ${generation}`);
			assert.ok(
				readFileSync(forked.restored.imagePath).equals(readFileSync(chain.images[generation - 1]!)),
				`generation ${generation}`,
			);
		}
	});

	test("a rollback to a stacked generation restores it and publishes its layers as the new head", async () => {
		const chain = await stackedChain();
		const { sandbox, snapshots } = chain;
		const worktree = sandbox.mount("rollback");
		await restoreSnapshot({ cwd: worktree, chain: STACK, snapshots, agentDir: sandbox.agentDir, env: {} });
		// The stand-in mount keeps no record of the worktree's files, so a restore over it must be forced.
		const rolledBack = await restoreSnapshot({
			cwd: worktree,
			chain: STACK,
			generation: 2,
			force: true,
			snapshots,
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.ok(rolledBack.status === "restored" && rolledBack.generation === 6, JSON.stringify(rolledBack));
		assert.ok(readFileSync(rolledBack.imagePath).equals(readFileSync(chain.images[1]!)));
		// The new head is generation 2's stack again, so it restores to the same bytes elsewhere.
		const again = await restoreSnapshot({
			cwd: sandbox.mount("after-rollback"),
			chain: STACK,
			snapshots,
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.ok(again.status === "restored" && again.generation === 6);
		assert.ok(readFileSync(again.imagePath).equals(readFileSync(chain.images[1]!)));
	});

	test("a stop between layers, or as the last one finishes, leaves the worktree and the chain as they were", async () => {
		const chain = await stackedChain();
		const { sandbox, snapshots } = chain;
		const worktree = sandbox.mount("stopped");
		// Rolling back to generation 2 makes it head generation 6, and the worktree holds its image.
		const first = await restoreSnapshot({
			cwd: worktree,
			chain: STACK,
			generation: 2,
			snapshots,
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.ok(first.status === "restored" && first.generation === 6);
		const before = readFileSync(first.imagePath);
		const headBefore = await chain.store.getHead(STACK);
		// Generation 5 stacks three layers.
		for (const [label, stopsAt] of [
			["after the first layer", (done: number, total: number) => done > 0 && done < total],
			["as the last layer finishes", (done: number, total: number) => done > 0 && done === total],
		] as const) {
			const stop = new AbortController();
			let stoppedAt = 0;
			const stopped = await restoreSnapshot({
				cwd: worktree,
				chain: STACK,
				generation: 5,
				force: true,
				snapshots,
				agentDir: sandbox.agentDir,
				env: {},
				signal: stop.signal,
				onProgress: (progress) => {
					if (
						progress.phase === "apply" &&
						!stop.signal.aborted &&
						stopsAt(progress.bytesDone, progress.bytesTotal)
					) {
						stoppedAt = progress.bytesDone;
						stop.abort(new Error(`stopped ${label}`));
					}
				},
			});
			// A stop is no reason to lose the conversation: the restore reports it and carries on without the worktree.
			assert.equal(stopped.status, "conversation-only", label);
			assert.equal(stopped.status === "conversation-only" && stopped.error?.message, `stopped ${label}`);
			assert.ok(stoppedAt > 0, label);
			assert.ok(readFileSync(first.imagePath).equals(before), `${label}: the worktree's image is untouched`);
			assert.deepEqual(
				(await chain.store.getHead(STACK))?.head,
				headBefore?.head,
				`${label}: the chain is unchanged`,
			);
			assert.deepEqual(stagedLeftovers(join(first.imagePath, "..")), [], `${label}: nothing staged is left`);
		}
		const resumed = await restoreSnapshot({
			cwd: worktree,
			chain: STACK,
			generation: 5,
			force: true,
			snapshots,
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.ok(resumed.status === "restored" && resumed.generation === 7, JSON.stringify(resumed));
		assert.ok(readFileSync(resumed.imagePath).equals(readFileSync(chain.images[4]!)));
	});

	test("a wake of a stacked head that stops as its last layer finishes installs and mounts nothing", async () => {
		// Without a recorded image checksum, nothing reads the staged image after the last layer.
		const chain = await stackedChain({ recordImageDigest: false });
		const { sandbox, snapshots } = chain;
		const worktree = sandbox.mount("cold");
		const stop = new AbortController();
		const stopped = await restoreSnapshot({
			cwd: worktree,
			chain: STACK,
			snapshots,
			agentDir: sandbox.agentDir,
			env: {},
			signal: stop.signal,
			onProgress: (progress) => {
				if (progress.phase === "apply" && progress.bytesTotal > 0 && progress.bytesDone === progress.bytesTotal) {
					stop.abort(new Error("stopped as the last layer finished"));
				}
			},
		});
		assert.equal(stopped.status, "conversation-only");
		assert.equal(
			stopped.status === "conversation-only" && stopped.error?.message,
			"stopped as the last layer finished",
		);
		assert.equal(chain.mounted.has(worktree), false, "nothing was mounted");
		assert.deepEqual(stagedLeftovers(sandbox.imageDir), []);
		const woken = await restoreSnapshot({
			cwd: worktree,
			chain: STACK,
			snapshots,
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.ok(woken.status === "restored" && readFileSync(woken.imagePath).equals(readFileSync(chain.images[4]!)));
	});

	test("a stack with a lower layer missing or corrupt is refused before the worktree changes", async () => {
		const chain = await stackedChain();
		const { sandbox, snapshots } = chain;
		// Generation 5 stacks on generations 3 and 4: break a chunk only generation 4's layer stores.
		const onlyInLayer4 = chain.layerChunkKeys[3]!.filter(
			(key) => !chain.layerChunkKeys[2]!.includes(key) && !chain.layerChunkKeys[4]!.includes(key),
		);
		assert.ok(onlyInLayer4.length > 0);
		const brokenKey = onlyInLayer4[0]!;
		const chunkFile = join(sandbox.storeDir, brokenKey);
		const good = readFileSync(chunkFile);
		const refused =
			(code: string) =>
			(error: unknown): boolean =>
				isSnapshotError(error) && error.code === code && error.message.includes(brokenKey);
		// A rollback checks every object it will publish before it fetches any; the worktree holds generation 1.
		const worktree = sandbox.mount("refused");
		const first = await restoreSnapshot({
			cwd: worktree,
			chain: STACK,
			generation: 1,
			snapshots,
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.ok(first.status === "restored" && first.generation === 6);
		const before = readFileSync(first.imagePath);
		const headBefore = (await chain.store.getHead(STACK))?.head;
		for (const [label, breakIt, rollbackCode] of [
			[
				"corrupt",
				() =>
					writeFileSync(
						chunkFile,
						Buffer.concat([good.subarray(0, good.length - 1), Buffer.from([good.at(-1)! ^ 0xff])]),
					),
				"corrupt",
			],
			["missing", () => rmSync(chunkFile), "base-unavailable"],
		] as const) {
			breakIt();
			// A wake of the head fetches and checks every layer before it applies any.
			const fresh = sandbox.mount(`fresh-${label}`);
			await assert.rejects(
				restoreSnapshot({
					cwd: fresh,
					chain: STACK,
					generation: 5,
					snapshots,
					agentDir: sandbox.agentDir,
					env: {},
				}),
				refused(rollbackCode),
				`${label}: rollback into a new worktree`,
			);
			await assert.rejects(
				restoreSnapshot({
					cwd: worktree,
					chain: STACK,
					generation: 5,
					force: true,
					snapshots,
					agentDir: sandbox.agentDir,
					env: {},
				}),
				refused(rollbackCode),
				`${label}: rollback over a worktree`,
			);
			assert.ok(readFileSync(first.imagePath).equals(before), `${label}: the worktree's image is untouched`);
			assert.deepEqual((await chain.store.getHead(STACK))?.head, headBefore, `${label}: the chain is unchanged`);
		}
	});

	test("a wake of a stacked head refuses a lower layer whose chunk is missing or corrupt", async () => {
		const chain = await stackedChain();
		const { sandbox, snapshots } = chain;
		const onlyInLayer4 = chain.layerChunkKeys[3]!.filter(
			(key) => !chain.layerChunkKeys[2]!.includes(key) && !chain.layerChunkKeys[4]!.includes(key),
		);
		const brokenKey = onlyInLayer4[0]!;
		const chunkFile = join(sandbox.storeDir, brokenKey);
		const good = readFileSync(chunkFile);
		for (const [label, breakIt] of [
			[
				"corrupt",
				() =>
					writeFileSync(
						chunkFile,
						Buffer.concat([good.subarray(0, good.length - 1), Buffer.from([good.at(-1)! ^ 0xff])]),
					),
			],
			["missing", () => rmSync(chunkFile)],
		] as const) {
			breakIt();
			const fresh = sandbox.mount(`wake-${label}`);
			await assert.rejects(
				restoreSnapshot({ cwd: fresh, chain: STACK, snapshots, agentDir: sandbox.agentDir, env: {} }),
				(error: unknown) => isSnapshotError(error) && error.code === "corrupt" && error.message.includes(brokenKey),
				label,
			);
			assert.deepEqual(stagedLeftovers(sandbox.imageDir), [], `${label}: nothing staged is left`);
		}
	});

	/** The settings a restore of files reads the stacked chain with. */
	async function restoreFilesConfig(chain: StackedChain) {
		return await resolveEffectiveSnapshotConfig({
			cwd: chain.sandbox.root,
			agentDir: chain.sandbox.agentDir,
			env: {},
			sdk: chain.snapshots,
			requireStorageWhenEnabled: false,
		});
	}

	// On Windows a staged copy is given a disk identity of its own, which only a real VHDX file can take; this fixture's
	// images are stand-ins.
	test.skipIf(process.platform === "win32")(
		"a restore of files stages each generation byte for byte, through stacks and a restart from the base",
		async () => {
			const chain = await stackedChain();
			const config = await restoreFilesConfig(chain);
			for (const generation of [1, 2, 3, 4, 5]) {
				const stagingDir = join(chain.sandbox.root, `files-${generation}`);
				mkdirSync(stagingDir, { mode: 0o700 });
				const staged = await stageGenerationImage({ config, chain: STACK, generation, stagingDir });
				assert.equal(staged.generation, generation);
				assert.ok(
					readFileSync(staged.imagePath).equals(readFileSync(chain.images[generation - 1]!)),
					`generation ${generation}`,
				);
				assert.deepEqual(
					readdirSync(stagingDir),
					[basename(staged.imagePath)],
					`generation ${generation}: only the image`,
				);
			}
		},
	);

	test.skipIf(process.platform === "win32")(
		"a restore of files writes a stack's later layers into its private staged copy, not through image copies",
		async () => {
			const chain = await stackedChain();
			const config = await restoreFilesConfig(chain);
			const native = loadNativeBlockdiff();
			const apply = native.blockdiffApply.bind(native);
			const layerApplies: string[] = [];
			// Report every apply as sharing blocks, as XFS, btrfs and ReFS do, whatever this machine's file system can.
			vi.spyOn(native, "blockdiffApply").mockImplementation(async (options) => {
				if (/layer-\d+\.bdiff$/u.test(options.bdiffInput)) layerApplies.push(options.bdiffInput);
				return { ...(await apply(options)), usedReflink: true };
			});
			const stagingDir = join(chain.sandbox.root, "files-in-place");
			mkdirSync(stagingDir, { mode: 0o700 });

			const staged = await stageGenerationImage({ config, chain: STACK, generation: 5, stagingDir });

			assert.ok(readFileSync(staged.imagePath).equals(readFileSync(chain.images[4]!)));
			// Generation 5 stacks three layers: only the first goes through a copy of the base.
			assert.deepEqual(
				layerApplies.map((path) => path.split(/[\\/]/u).at(-1)),
				["layer-1.bdiff"],
			);
			assert.deepEqual(readdirSync(stagingDir), [basename(staged.imagePath)]);
		},
	);

	test("a restore of files over snapshots.maxDiffBytes names the diff and stored bytes of every layer, and stages nothing", async () => {
		const chain = await stackedChain();
		const config = await restoreFilesConfig(chain);
		const stagingDir = join(chain.sandbox.root, "files-too-small");
		mkdirSync(stagingDir, { mode: 0o700 });
		await assert.rejects(
			stageGenerationImage({ config: { ...config, maxDiffBytes: 1 }, chain: STACK, generation: 4, stagingDir }),
			(error: unknown) =>
				isSnapshotError(error) &&
				error.code === "image-too-large" &&
				/^Version 4 needs \d+ diff bytes \(\d+ stored\), more than snapshots\.maxDiffBytes \(1\) allows\./u.test(
					error.message,
				),
		);
		assert.deepEqual(readdirSync(stagingDir), []);
	});
});
