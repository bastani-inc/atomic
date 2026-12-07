import assert from "node:assert/strict";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	readFileSync,
	readlinkSync,
	rmSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import {
	initSnapshotWorktree,
	isSnapshotError,
	loadNativeBlockdiff,
	prepareSnapshotBaseInternal as prepareSnapshotBase,
	readChainMarker,
	resolveWorktreeStateDir,
	type SnapshotCheckpointContext,
	type SnapshotMountContext,
	type SnapshotMountController,
	type SnapshotSaveEvent,
	saveSnapshot,
	saveSnapshotInternal,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	IMAGE_BYTES,
	type MockMountOptions,
	mountFolderOlderThanRestore,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	removeSnapshotSandboxes();
});

const CHAIN = "paths-chain";

/** A mock controller that also records every mount and unmount context, and may answer an unmount. */
function recordingMount(options: MockMountOptions & { readonly unmountAnswer?: object } = {}) {
	const mock = createMockMount(options);
	const unmounts: SnapshotMountContext[] = [];
	const controller: SnapshotMountController = {
		...mock.controller,
		unmount: async (context) => {
			unmounts.push(context);
			await mock.controller.unmount(context);
			return options.unmountAnswer as never;
		},
	};
	return { ...mock, controller, unmounts };
}

async function savedChain(controller: SnapshotMountController = createMockMount().controller, settings: object = {}) {
	const sandbox = createSnapshotSandbox("atomic-save-paths-");
	const snapshots = { ...snapshotSettings(sandbox, controller), ...settings };
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE_BYTES, ...common });
	const mountA = sandbox.mount("a");
	await mountFolderOlderThanRestore(mountA);
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
	writeFileSync(join(mountA, "a.txt"), "one");
	const gen1 = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	if (!gen1.saved) throw gen1.error;
	const { stateDir } = await resolveWorktreeStateDir(sandbox.imageDir, mountA);
	return { sandbox, snapshots, common, prepared, mountA, imageA: init.imagePath, stateDir, gen1 };
}

type Env = Awaited<ReturnType<typeof savedChain>>;

function headFile(sandbox: SnapshotSandbox): string {
	return join(sandbox.storeDir, "heads", `${CHAIN}.json`);
}

async function timed<T>(run: () => Promise<T>): Promise<{ result: T; elapsed: number }> {
	const before = performance.now();
	const result = await run();
	return { result, elapsed: performance.now() - before };
}

describe("a save of a worktree that hasn't changed since the head was saved", () => {
	test("reports the head as it is, with nothing omitted, without a new generation", async () => {
		const env = await savedChain(createMockMount({ withoutCheckpoint: true }).controller);
		const { result, elapsed } = await timed(() => saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common }));
		assert.ok(result.saved, result.saved ? "" : result.error.message);
		assert.equal(result.unchanged, true);
		assert.equal(result.generation, 1);
		assert.equal(result.snapshotId, env.gen1.snapshotId);
		assert.equal(result.partial, false);
		assert.deepEqual(result.omitted, []);
		assert.deepEqual(result.notPreserved, []);
		assert.equal("attestation" in result, false);
		assert.ok(result.ms >= 0 && result.ms <= elapsed + 1, `${result.ms} ms of ${elapsed}`);
	});

	for (const [label, change, refusedAs] of [
		["removed", (path: string) => rmSync(path), "chain-conflict"],
		["moved to another generation", (path: string) => editJson(path, { generation: 2 }), "chain-conflict"],
		["moved to another snapshot", (path: string) => editJson(path, { snapshotId: "snap-moved" }), "corrupt"],
		[
			"moved to another manifest",
			(path: string) => editJson(path, { manifestSha256: "f".repeat(64) }),
			"chain-conflict",
		],
	] as const) {
		test(`doesn't call it unchanged when the head is ${label} while the save checks the worktree`, async () => {
			const mock = createMockMount({ withoutCheckpoint: true });
			let onCheck: (() => void) | undefined;
			const controller: SnapshotMountController = {
				...mock.controller,
				isMounted: async (mountPoint) => {
					onCheck?.();
					onCheck = undefined;
					return mock.mounted.has(mountPoint);
				},
			};
			const env = await savedChain(controller);
			onCheck = () => change(headFile(env.sandbox));
			const result = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
			assert.ok(!(result.saved && result.unchanged && result.generation === 1), JSON.stringify(result));
			assert.ok(!result.saved && isSnapshotError(result.error), JSON.stringify(result));
			assert.equal(result.error.code, refusedAs, result.error.message);
			if (label === "removed") {
				assert.equal(
					result.error.message,
					`Chain "${CHAIN}" head disappeared while verifying unchanged save (expected generation 1).`,
				);
			}
		});
	}

	test("reports the attestation of a head an attesting host saved", async () => {
		const attesting = createMockMount({ attestation: ({ generation }) => ({ signed: generation }) });
		const env = await savedChain(attesting.controller);
		// The same host without checkpoints: the worktree is still mounted by it.
		const { checkpoint: _checkpoint, release: _release, ...plain } = attesting.controller;
		const again = await saveSnapshot({
			cwd: env.mountA,
			chain: CHAIN,
			...env.common,
			snapshots: { ...env.snapshots, mountController: plain },
		});
		assert.ok(again.saved && again.unchanged, JSON.stringify(again));
		assert.deepEqual(again.attestation, { signed: 1 });
	});

	test("with bases kept in their own storage, stops when it is cancelled while it checks the worktree", async () => {
		const mock = createMockMount({ withoutCheckpoint: true });
		const cancel = new AbortController();
		let onCheck: (() => void) | undefined;
		const controller: SnapshotMountController = {
			...mock.controller,
			isMounted: async (mountPoint) => {
				onCheck?.();
				onCheck = undefined;
				return mock.mounted.has(mountPoint);
			},
		};
		const sandbox = createSnapshotSandbox("atomic-save-paths-");
		const baseStore = pathToFileURL(join(sandbox.root, "base-store")).toString();
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			snapshots: { ...snapshotSettings(sandbox, controller), storage: baseStore },
			agentDir: sandbox.agentDir,
			env: {},
		});
		const common = {
			snapshots: { ...snapshotSettings(sandbox, controller), baseStorage: baseStore },
			agentDir: sandbox.agentDir,
			env: {},
		};
		const mountA = sandbox.mount("a");
		await mountFolderOlderThanRestore(mountA);
		const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
		writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
		const first = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
		assert.ok(first.saved, first.saved ? "" : first.error.message);
		onCheck = () => cancel.abort();
		const again = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common, signal: cancel.signal });
		assert.equal(again.saved, false);
	});

	test.skipIf(process.platform !== "linux")(
		"with Atomic's own controller and no image stamp in the record, checks the files, then refuses a folder that isn't mounted",
		async () => {
			const env = await savedChain(createMockMount({ withoutCheckpoint: true }).controller);
			const { imageStamp: _stamp, ...marker } = (await readChainMarker(env.stateDir))!;
			await writeChainMarker(env.stateDir, marker);
			const { mountController: _controller, ...builtIn } = env.snapshots;
			const result = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common, snapshots: builtIn });
			assert.ok(!result.saved && isSnapshotError(result.error));
			assert.equal(result.error.code, "not-mounted");
		},
	);

	test("doesn't call it unchanged while the base object is gone from storage, and stores it again", async () => {
		const env = await savedChain(createMockMount({ withoutCheckpoint: true }).controller);
		const compact = join(env.sandbox.storeDir, env.prepared.base.compactKey);
		rmSync(compact);
		const result = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(result.saved, result.saved ? "" : result.error.message);
		assert.equal(existsSync(compact), true);
	});

	test("refuses while the stored base object has other bytes", async () => {
		const env = await savedChain(createMockMount({ withoutCheckpoint: true }).controller);
		writeFileSync(
			join(env.sandbox.storeDir, env.prepared.base.compactKey),
			Buffer.alloc(env.prepared.base.compactBytes, 1),
		);
		const result = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(result.saved, false);
	});
});

describe("a save whose new chunks share their bytes", () => {
	test("uploads a chunk two parts of the image share once, and counts its bytes once", async () => {
		const env = await savedChain();
		const bucket = 8 * 1024 * 1024;
		// Both 8 MiB parts of the image end up holding the same two changed blocks, so both make the same chunk.
		writeImageBlock(env.imageA, BLOCK * 8, 0x5e);
		writeImageBlock(env.imageA, bucket + BLOCK * 4, 0xaa);
		writeImageBlock(env.imageA, bucket + BLOCK * 8, 0x5e);
		const saved = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		if (!saved.saved) throw saved.error;
		const manifest = JSON.parse(
			readFileSync(join(env.sandbox.storeDir, "manifests", `${saved.snapshotId}.json`), "utf8"),
		) as { diff: { chunks: { dataKey: string; dataBytes: number }[] } };
		const [first, second] = manifest.diff.chunks;
		assert.equal(manifest.diff.chunks.length, 2);
		assert.equal(second!.dataKey, first!.dataKey, "one object holds both chunks");
		assert.equal(saved.uploadedBytes, first!.dataBytes);
	});
});

describe("what a save records and tells the mount controller", () => {
	test("records that the image file holds the generation it saved", async () => {
		const env = await savedChain();
		assert.equal((await readChainMarker(env.stateDir))?.imageGeneration, 1);
		writeImageBlock(env.imageA, BLOCK * 6, 0xb1);
		const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		if (!gen2.saved) throw gen2.error;
		assert.equal((await readChainMarker(env.stateDir))?.imageGeneration, 2);
	});

	test("names the chain the worktree holds only for a save that writes another chain", async () => {
		const mock = createMockMount();
		const checkpoints: SnapshotCheckpointContext[] = [];
		const controller: SnapshotMountController = {
			...mock.controller,
			checkpoint: async (context) => {
				checkpoints.push(context);
				return mock.controller.checkpoint!(context);
			},
		};
		const env = await savedChain(controller);
		writeImageBlock(env.imageA, BLOCK * 6, 0xb2);
		const own = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		if (!own.saved) throw own.error;
		writeImageBlock(env.imageA, BLOCK * 7, 0xb3);
		const fork = await saveSnapshot({ cwd: env.mountA, chain: "paths-fork", newChain: true, ...env.common });
		if (!fork.saved) throw fork.error;
		assert.deepEqual(
			checkpoints.map((context) => [context.chain, context.restoreChain]),
			[
				[CHAIN, undefined],
				[CHAIN, undefined],
				["paths-fork", CHAIN],
			],
		);
	});
});

describe("a save that names an image file that isn't mounted", () => {
	async function loose(env: Env) {
		const cwd = env.sandbox.mount("loose");
		const image = join(env.sandbox.imageDir, "loose.img");
		copyFileSync(env.imageA, image);
		writeImageBlock(image, BLOCK * 9, 0x9d);
		const { mountController: _controller, ...builtIn } = env.snapshots;
		const save = (extra: object = {}) =>
			saveSnapshotInternal({
				cwd,
				chain: "loose-chain",
				imagePath: image,
				baseId: env.prepared.base.baseId,
				...env.common,
				snapshots: builtIn,
				...extra,
			});
		return { cwd, image, save };
	}

	test.skipIf(process.platform !== "linux")(
		"diffs the file as it is, and records no listing of the folder",
		async () => {
			const env = await savedChain();
			const { cwd, save } = await loose(env);
			const events: SnapshotSaveEvent[] = [];
			const saved = await save({ onEvent: (event: SnapshotSaveEvent) => events.push(event) });
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
			assert.deepEqual(events, [{ type: "checkpoint-captured", generation: 1 }]);
			const marker = await readChainMarker((await resolveWorktreeStateDir(env.sandbox.imageDir, cwd)).stateDir);
			assert.equal(marker?.worktreeListingDigest, undefined);
		},
	);

	test.skipIf(process.platform !== "linux")("refuses a file that changes while it is diffed", async () => {
		const env = await savedChain();
		const { image, save } = await loose(env);
		const { result, elapsed } = await timed(() => save({ onEvent: () => writeImageBlock(image, BLOCK * 11, 0x11) }));
		assert.ok(!result.saved && isSnapshotError(result.error));
		assert.deepEqual(result.omitted, [{ reason: "changed-during-save" }]);
		assert.equal(result.error.code, "changed-during-save");
		assert.equal(
			result.error.message,
			`Backing image "${image}" changed during blockdiff creation; chain head was not advanced.`,
		);
		assert.equal(result.error.retryable, true);
		assert.ok(result.ms >= 0 && result.ms <= elapsed + 1, `${result.ms} ms of ${elapsed}`);
	});

	test.skipIf(process.platform !== "linux")("scans the file for listed secrets", async () => {
		const env = await savedChain();
		const { image, save } = await loose(env);
		const secret = "a-secret-value-that-must-not-leave";
		const fd = Buffer.from(secret);
		const bytes = Buffer.alloc(BLOCK, 0x20);
		fd.copy(bytes, 100);
		const buffer = readFileSync(image);
		bytes.copy(buffer, BLOCK * 9);
		writeFileSync(image, buffer);
		const secrets = join(env.sandbox.root, "secrets.json");
		writeFileSync(secrets, JSON.stringify({ values: [secret] }), { mode: 0o600 });
		const refused = await save({ scanSecretsFile: secrets });
		assert.ok(!refused.saved && isSnapshotError(refused.error));
		assert.equal(refused.error.code, "secret-in-diff");
	});

	for (const [label, where] of [
		["in the settings", "snapshots"],
		["by the caller", "options"],
	] as const) {
		test(`with a controller given ${label}, still checkpoints the worktree through it`, async () => {
			const env = await savedChain();
			const mock = createMockMount();
			const { cwd, image } = await loose(env);
			const { mountController: _controller, ...builtIn } = env.snapshots;
			const saved = await saveSnapshotInternal({
				cwd,
				chain: "loose-chain",
				imagePath: image,
				baseId: env.prepared.base.baseId,
				...env.common,
				...(where === "snapshots"
					? { snapshots: { ...builtIn, mountController: mock.controller } }
					: { snapshots: builtIn, mountController: mock.controller }),
			});
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
			assert.ok(mock.calls.includes("checkpoint"), mock.calls.join(", "));
		});
	}

	test.skipIf(process.platform !== "linux")("on release, leaves an image that isn't mounted as it is", async () => {
		const env = await savedChain();
		const { save } = await loose(env);
		const saved = await save({ reason: "release" });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
	});
});

describe("a save that detaches the worktree to diff it", () => {
	test("tells the caller when the worktree is detached, and passes on the processes that may hold it", async () => {
		const recording = recordingMount({ withoutCheckpoint: true });
		const env = await savedChain(recording.controller);
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		let detached = 0;
		const saved = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			reason: "release",
			forceWhenOnlyHeldBy: [4242],
			onDetached: () => {
				detached += 1;
			},
			...env.common,
		});
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		assert.equal(detached, 1);
		assert.deepEqual(recording.unmounts.at(-1)?.forceWhenOnlyHeldBy, [4242]);
	});

	test("a failed release leaves a worktree that wasn't mounted unmounted", async () => {
		const mock = createMockMount({ withoutCheckpoint: true });
		const env = await savedChain(mock.controller);
		await mock.controller.unmount({ imagePath: env.imageA, mountPoint: env.mountA, format: "xfs-raw" });
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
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
		assert.equal(mock.mounted.has(env.mountA), false);
	});

	test("a failed release mounts the worktree again with its files where they were", async () => {
		const mock = createMockMount({ withoutCheckpoint: true });
		const env = await savedChain(mock.controller);
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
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
		assert.equal(mock.mounted.has(env.mountA), true);
		assert.equal(readFileSync(join(env.mountA, "a.txt"), "utf8"), "one");
	});

	test("a forced release passes force to the detach", async () => {
		const recording = recordingMount();
		const env = await savedChain(recording.controller);
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const saved = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			reason: "release",
			force: true,
			...env.common,
		});
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		assert.equal(recording.unmounts.at(-1)?.force, true);
	});
});

/** Runs `run` while every native diff it starts is followed by a write to the file it diffed. */
async function writingAfterEachDiff<T>(run: () => Promise<T>): Promise<T> {
	const native = loadNativeBlockdiff();
	const create = native.blockdiffCreate;
	native.blockdiffCreate = (async (...args: Parameters<typeof create>) => {
		const created = await create(...args);
		const [options] = args;
		const target =
			options.targetFd !== undefined ? readlinkSync(`/proc/self/fd/${options.targetFd}`) : options.targetFile;
		if (target !== undefined && !target.endsWith(".bdiff")) appendFileSync(target, "x");
		return created;
	}) as typeof create;
	try {
		return await run();
	} finally {
		native.blockdiffCreate = create;
	}
}

/** A host whose checkpoint hands back no copy, only a handle: the save diffs the worktree's own image then. */
function handleOnlyMount() {
	const controller: SnapshotMountController = {
		...createMockMount().controller,
		checkpoint: async () => ({ handle: "no-copy" }),
		release: async () => {},
	};
	return controller;
}

describe.skipIf(process.platform !== "linux")("a save whose image changes while it is diffed", () => {
	test("refuses a checkpoint copy handed over as a descriptor", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const refused = await writingAfterEachDiff(() => saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common }));
		assert.ok(!refused.saved && isSnapshotError(refused.error));
		assert.equal(refused.error.code, "changed-during-save");
		assert.match(
			refused.error.message,
			/^Checkpoint descriptor fd:\d+ changed during blockdiff creation; chain head was not advanced\.$/u,
		);
		assert.equal(refused.error.retryable, true);
	});

	test("refuses a checkpoint copy handed over by its path", async () => {
		const mock = createMockMount();
		const copies: string[] = [];
		const byPath: SnapshotMountController = {
			...mock.controller,
			checkpoint: async ({ imagePath }) => {
				const clonePath = `${imagePath}.copy-${copies.length}`;
				copyFileSync(imagePath, clonePath);
				copies.push(clonePath);
				return { clonePath, handle: clonePath };
			},
			release: async ({ handle }) => rmSync(String(handle), { force: true }),
		};
		const env = await savedChain(byPath);
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const refused = await writingAfterEachDiff(() => saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common }));
		assert.ok(!refused.saved && isSnapshotError(refused.error));
		assert.equal(refused.error.code, "changed-during-save");
		assert.equal(
			refused.error.message,
			`Backing image "${copies.at(-1)}" changed during blockdiff creation; chain head was not advanced.`,
		);
		assert.equal(refused.error.retryable, true);
	});
});

describe("a save through a host whose checkpoint hands back no copy", () => {
	test("diffs the worktree's own image", async () => {
		const env = await savedChain(handleOnlyMount());
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const saved = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(saved.saved && !saved.unchanged, saved.saved ? "" : saved.error.message);
		assert.equal(saved.generation, 2);
	});

	test("scans the image for listed secrets", async () => {
		const env = await savedChain(handleOnlyMount());
		const secret = "a-secret-value-that-must-not-leave";
		const block = Buffer.alloc(BLOCK, 0x20);
		Buffer.from(secret).copy(block, 100);
		const image = readFileSync(env.imageA);
		block.copy(image, BLOCK * 6);
		writeFileSync(env.imageA, image);
		const secrets = join(env.sandbox.root, "secrets.json");
		writeFileSync(secrets, JSON.stringify({ values: [secret] }), { mode: 0o600 });
		const refused = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			scanSecretsFile: secrets,
			...env.common,
		});
		assert.ok(!refused.saved && isSnapshotError(refused.error));
		assert.equal(refused.error.code, "secret-in-diff");
	});
});

describe("a save of a worktree of the wrong size or too big a diff", () => {
	// Only Linux makes raw images; a sparse bundle or dynamic disk grows as the worktree fills.
	test.skipIf(process.platform !== "linux")("refuses a raw image that isn't its base's size", async () => {
		const env = await savedChain();
		truncateSync(env.imageA, IMAGE_BYTES + BLOCK);
		const refused = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(!refused.saved && isSnapshotError(refused.error));
		assert.equal(refused.error.code, "wrong-base");
		assert.equal(
			refused.error.message,
			`Worktree image "${env.imageA}" is ${IMAGE_BYTES + BLOCK} bytes, but its base "${env.prepared.base.baseId}" is ` +
				`${IMAGE_BYTES} bytes. A snapshot stores an image as changes to its base, so the image must stay the size of its ` +
				"base, and this one can't be saved. Restore the chain to get an image of the right size, or start a new chain " +
				"from a base of this size.",
		);
		assert.equal(refused.error.retryable, false);
	});

	test("refuses a diff larger than snapshots.maxDiffBytes", async () => {
		const env = await savedChain();
		for (let block = 20; block < 40; block += 1) writeImageBlock(env.imageA, BLOCK * block, block);
		const refused = await saveSnapshot({
			cwd: env.mountA,
			chain: CHAIN,
			...env.common,
			snapshots: { ...env.snapshots, maxDiffBytes: 16 * BLOCK },
		});
		assert.ok(!refused.saved && isSnapshotError(refused.error));
		assert.equal(refused.error.code, "image-too-large");
		// The diff holds 21 changed blocks (84 KiB) after its 4 KiB header.
		assert.equal(
			refused.error.message,
			"Snapshot diff is 88.0 KiB, exceeding snapshots.maxDiffBytes (64.0 KiB, sdk). Raise snapshots.maxDiffBytes or " +
				"clean large temporary files inside the worktree.",
		);
		assert.equal(refused.error.retryable, false);
	});
});

function editJson(path: string, changes: Record<string, unknown>): void {
	writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...changes }));
}
