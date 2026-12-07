import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { dataObjectKey, sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	baseMetadataObjectKey,
	formatHeadAdvancedMessage,
	initSnapshotWorktree,
	isSnapshotError,
	loadNativeBlockdiff,
	prepareSnapshotBaseInternal as prepareSnapshotBase,
	readChainMarker,
	resolveWorktreeStateDir,
	type SnapshotMountContext,
	type SnapshotMountController,
	saveSnapshot,
	saveSnapshotInternal,
	snapshotHead,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	pendingSaveMarkerPath,
	readPendingSaveMarker,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";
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
	vi.useRealTimers();
	removeSnapshotSandboxes();
});

const CHAIN = "publish-chain";

/**
 * A mock controller that records each unmount, may answer it, and runs `hooks.onCheckpoint` while it takes a
 * checkpoint: after the save read the head, before it compares its diff with the head's.
 */
function hookedMount(options: MockMountOptions & { readonly unmountAnswer?: object } = {}) {
	const hooks: { onCheckpoint?: () => void } = {};
	const mock = createMockMount({
		...options,
		attestation: (context) => {
			hooks.onCheckpoint?.();
			hooks.onCheckpoint = undefined;
			return options.attestation?.(context);
		},
	});
	const unmounts: SnapshotMountContext[] = [];
	const controller: SnapshotMountController = {
		...mock.controller,
		unmount: async (context) => {
			unmounts.push(context);
			await mock.controller.unmount(context);
			return options.unmountAnswer as never;
		},
	};
	return { ...mock, controller, unmounts, hooks };
}

async function savedChain(controller: SnapshotMountController, settings: object = {}) {
	const sandbox = createSnapshotSandbox("atomic-publish-edges-");
	const snapshots = { ...snapshotSettings(sandbox, controller), ...settings };
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareSnapshotBase({ imageSizeBytes: snapshots.imageSizeBytes, ...common });
	const mountA = sandbox.mount("a");
	await mountFolderOlderThanRestore(mountA);
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
	writeFileSync(join(mountA, "a.txt"), "one");
	const gen1 = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	if (!gen1.saved) throw gen1.error;
	const { stateDir } = await resolveWorktreeStateDir(sandbox.imageDir, mountA);
	const save = (extra: object = {}) => saveSnapshotInternal({ cwd: mountA, chain: CHAIN, ...common, ...extra });
	return { sandbox, snapshots, common, prepared, mountA, imageA: init.imagePath, stateDir, gen1, save };
}

function headFile(sandbox: SnapshotSandbox): string {
	return join(sandbox.storeDir, "heads", `${CHAIN}.json`);
}

function editJson(path: string, changes: Record<string, unknown>): void {
	writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...changes }));
}

function manifestOf(sandbox: SnapshotSandbox, snapshotId: string) {
	return JSON.parse(readFileSync(join(sandbox.storeDir, "manifests", `${snapshotId}.json`), "utf8")) as {
		base: Record<string, unknown>;
		blobs: string[];
	};
}

function openInFolder(folder: string): number {
	const real = realpathSync(folder);
	return readdirSync("/proc/self/fd").filter((fd) => {
		try {
			return readlinkSync(join("/proc/self/fd", fd)) === real;
		} catch {
			return false;
		}
	}).length;
}

describe("a save whose diff matches the head's", () => {
	test("reports the head unchanged, with nothing omitted and what the first save reported", async () => {
		const mount = hookedMount();
		const env = await savedChain(mount.controller);
		const before = performance.now();
		const again = await env.save();
		const elapsed = performance.now() - before;
		assert.ok(again.saved && again.unchanged, JSON.stringify(again));
		assert.equal(again.generation, 1);
		assert.deepEqual(again.omitted, []);
		assert.deepEqual(again.notPreserved, []);
		for (const key of ["attestation", "forcedWhileInUse", "writtenWhileDetached"])
			assert.equal(key in again, false, key);
		assert.equal(again.fallbackReason, env.gen1.saved ? env.gen1.fallbackReason : undefined);
		assert.ok(again.ms >= 0 && again.ms <= elapsed + 1, `${again.ms} ms of ${elapsed}`);
	});

	test("reports the attestation the head was saved with", async () => {
		const attested = hookedMount({ attestation: ({ generation }) => ({ signed: generation }) });
		const env = await savedChain(attested.controller);
		// The same host, whose checkpoints are no longer attested.
		const plain = { ...attested.controller, checkpoint: createMockMount().controller.checkpoint };
		const again = await env.save({ snapshots: { ...env.snapshots, mountController: plain } });
		assert.ok(again.saved && again.unchanged, JSON.stringify(again));
		assert.deepEqual(again.attestation, { signed: 1 });
	});

	test("refuses when the head is gone by the time the diff is compared", async () => {
		const mount = hookedMount();
		const env = await savedChain(mount.controller);
		mount.hooks.onCheckpoint = () => rmSync(headFile(env.sandbox));
		const refused = await env.save();
		assert.ok(!refused.saved && isSnapshotError(refused.error));
		assert.equal(refused.error.code, "chain-conflict");
		assert.equal(refused.error.conflict, "head-missing");
		assert.equal(
			refused.error.message,
			`Chain "${CHAIN}" head disappeared while verifying unchanged save (expected generation 1).`,
		);
		assert.equal(refused.error.retryable, false);
	});

	for (const [field, value] of [
		["generation", 2],
		["snapshotId", `snap-${"e".repeat(32)}`],
		["manifestSha256", "f".repeat(64)],
	] as const) {
		test(`refuses when the head moved to another ${field} by the time the diff is compared`, async () => {
			const mount = hookedMount();
			const env = await savedChain(mount.controller);
			const head = JSON.parse(readFileSync(headFile(env.sandbox), "utf8")) as Record<string, unknown>;
			const moved: Record<string, unknown> = {
				...head,
				[field]: value,
				...(field === "snapshotId" ? { manifestKey: `manifests/${value}.json` } : {}),
			};
			mount.hooks.onCheckpoint = () => writeFileSync(headFile(env.sandbox), JSON.stringify(moved));
			const refused = await env.save();
			assert.ok(!refused.saved && isSnapshotError(refused.error));
			assert.equal(refused.error.code, "chain-conflict");
			assert.equal(refused.error.conflict, "head-advanced");
			assert.equal(refused.error.headGeneration, moved.generation);
			assert.equal(
				refused.error.message,
				formatHeadAdvancedMessage({
					chain: CHAIN,
					worktree: env.mountA,
					headGeneration: moved.generation as number,
					expectedGeneration: 1,
					headUpdatedAt: moved.updatedAt as string,
				}),
			);
			assert.equal(refused.error.retryable, false);
		});
	}

	test("refuses a head that isn't well formed by the time the diff is compared", async () => {
		const mount = hookedMount();
		const env = await savedChain(mount.controller);
		mount.hooks.onCheckpoint = () => editJson(headFile(env.sandbox), { snapshotId: "../escape" });
		const refused = await env.save();
		assert.ok(!refused.saved && isSnapshotError(refused.error));
		assert.notEqual(refused.error.code, "chain-conflict");
	});

	test("with bases kept in their own storage, reports it unchanged", async () => {
		const mount = hookedMount();
		const sandbox = createSnapshotSandbox("atomic-publish-edges-");
		const baseStore = pathToFileURL(join(sandbox.root, "base-store")).toString();
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			snapshots: { ...snapshotSettings(sandbox, mount.controller), storage: baseStore },
			agentDir: sandbox.agentDir,
			env: {},
		});
		const common = {
			snapshots: { ...snapshotSettings(sandbox, mount.controller), baseStorage: baseStore },
			agentDir: sandbox.agentDir,
			env: {},
		};
		const mountA = sandbox.mount("a");
		const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
		for (let block = 4; block < 8; block += 1) writeImageBlock(init.imagePath, BLOCK * block * 500, block);
		const first = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
		assert.ok(first.saved, first.saved ? "" : first.error.message);
		const blobs = manifestOf(sandbox, first.snapshotId).blobs;
		assert.deepEqual(blobs, [...blobs].sort());
		const again = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
		assert.ok(again.saved && again.unchanged && again.generation === 1, JSON.stringify(again));
	});

	test("refuses while the stored base object has other bytes", async () => {
		const mount = hookedMount();
		const env = await savedChain(mount.controller);
		writeFileSync(
			join(env.sandbox.storeDir, env.prepared.base.compactKey),
			Buffer.alloc(env.prepared.base.compactBytes, 1),
		);
		const again = await env.save();
		assert.equal(again.saved, false);
	});

	test("records the image as it is now, so the worktree reads as saved by its image, then by its files", async () => {
		const mount = hookedMount();
		const env = await savedChain(mount.controller);
		const { worktreeListingDigest: _listing, ...marker } = (await readChainMarker(env.stateDir))!;
		await writeChainMarker(env.stateDir, marker);
		const later = new Date(Date.now() + 5_000);
		utimesSync(env.imageA, later, later);
		const again = await env.save();
		assert.ok(again.saved && again.unchanged, JSON.stringify(again));
		assert.equal(again.partial, false);
		const { worktreeListingDigest: listing, ...stampOnly } = (await readChainMarker(env.stateDir))!;
		assert.match(listing ?? "", /^[0-9a-f]{64}$/u);
		await writeChainMarker(env.stateDir, stampOnly);
		assert.equal((await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, true);
		await writeChainMarker(env.stateDir, { ...stampOnly, worktreeListingDigest: listing });
		const evenLater = new Date(Date.now() + 10_000);
		utimesSync(env.imageA, evenLater, evenLater);
		assert.equal((await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, true);
	});

	test("on release, detaches with force when asked and reports what was using the worktree", async () => {
		const held = [{ pid: 4242, command: "editor" }];
		const mount = hookedMount({ unmountAnswer: { forcedWhileInUse: held } });
		const env = await savedChain(mount.controller);
		const again = await env.save({ reason: "release", force: true });
		assert.ok(again.saved && again.unchanged, JSON.stringify(again));
		assert.equal(mount.unmounts.at(-1)?.force, true);
		assert.deepEqual(again.forcedWhileInUse, held);
	});
});

/**
 * `inner`, with mounts that cover the folder as a real mount does: mounting moves the folder's own directory aside
 * and shows the image's top folder at its path; detaching shows the folder's own directory again.
 */
function coveringMounts(inner: SnapshotMountController): SnapshotMountController {
	const under = (mountPoint: string) => `${mountPoint}.under`;
	const top = (mountPoint: string) => `${mountPoint}.top`;
	return {
		...inner,
		async mount(context) {
			await inner.mount(context);
			mkdirSync(top(context.mountPoint), { recursive: true });
			renameSync(context.mountPoint, under(context.mountPoint));
			renameSync(top(context.mountPoint), context.mountPoint);
		},
		async unmount(context) {
			const result = await inner.unmount(context);
			renameSync(context.mountPoint, top(context.mountPoint));
			renameSync(under(context.mountPoint), context.mountPoint);
			return result;
		},
	};
}

/** Runs `run` while every native diff it starts is preceded by `step`. */
async function beforeEachDiff<T>(step: () => void, run: () => Promise<T>): Promise<T> {
	const native = loadNativeBlockdiff();
	const create = native.blockdiffCreate;
	native.blockdiffCreate = ((...args: Parameters<typeof create>) => {
		step();
		return create(...args);
	}) as typeof create;
	try {
		return await run();
	} finally {
		native.blockdiffCreate = create;
	}
}

/** A write into `folder` that ignores its mode, as a program running as root does. */
function writeAsRoot(folder: string, name: string, text: string): void {
	const mode = statSync(folder).mode & 0o777;
	chmodSync(folder, 0o700);
	writeFileSync(join(folder, name), text);
	chmodSync(folder, mode);
}

describe.skipIf(process.platform === "win32")("a save that detaches the worktree to diff it", () => {
	for (const changed of [false, true]) {
		test(`reports what was written into the folder meanwhile${changed ? ", with a new generation" : ""}`, async () => {
			const mock = createMockMount({ withoutCheckpoint: true });
			const env = await savedChain(coveringMounts(mock.controller));
			writeFileSync(join(env.mountA, "b.txt"), "two");
			if (changed) writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
			let written = false;
			const saved = await beforeEachDiff(
				() => {
					if (written) return;
					written = true;
					writeAsRoot(env.mountA, "during.txt", "written while detached");
				},
				() => env.save(),
			);
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
			assert.equal(saved.unchanged, !changed);
			assert.deepEqual(saved.writtenWhileDetached?.keptIn?.entries, ["during.txt"]);
		});
	}

	test("on release, reports what was using the worktree when it was detached", async () => {
		const held = [{ pid: 4242, command: "editor" }];
		const mount = hookedMount({ withoutCheckpoint: true, unmountAnswer: { forcedWhileInUse: held } });
		const env = await savedChain(mount.controller);
		const again = await env.save({ reason: "release" });
		assert.ok(again.saved && again.unchanged, JSON.stringify(again));
		assert.deepEqual(again.forcedWhileInUse, held);
		assert.equal("writtenWhileDetached" in again, false);
	});
});

describe("a save that publishes a new generation", () => {
	test("refuses chunks that take more room than snapshots.maxDiffBytes allows, though the diff itself fits", async () => {
		const mount = hookedMount();
		// 1000 changed blocks of bytes no compressor can shrink: compressing each block on its own adds a little to each.
		// The diff holds them and the first save's block after its 4 KiB header, exactly snapshots.maxDiffBytes.
		const blocks = 1000;
		const maxDiffBytes = BLOCK + (blocks + 1) * BLOCK;
		const env = await savedChain(mount.controller, { chunkSizeBytes: BLOCK, compression: "zstd" });
		const noise = randomBytes(blocks * BLOCK);
		const image = readFileSync(env.imageA);
		noise.copy(image, BLOCK * 100);
		writeFileSync(env.imageA, image);
		const refused = await env.save({ snapshots: { ...env.snapshots, maxDiffBytes } });
		assert.ok(!refused.saved && isSnapshotError(refused.error));
		assert.equal(refused.error.code, "image-too-large");
		assert.equal(
			refused.error.message,
			"Chunked snapshot diff is 3.9 MiB, exceeding snapshots.maxDiffBytes (3.9 MiB, sdk). Raise snapshots.maxDiffBytes " +
				"to allow larger snapshots.",
		);
		assert.equal(refused.error.retryable, false);
	});

	test("that fails after it started reports nothing omitted", async () => {
		const mount = hookedMount();
		const env = await savedChain(mount.controller);
		rmSync(headFile(env.sandbox));
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const refused = await env.save();
		assert.equal(refused.saved, false);
		assert.deepEqual(refused.omitted, []);
	});

	test("puts back a base object gone from storage, packed as the base was", async () => {
		const mount = hookedMount();
		const env = await savedChain(mount.controller, { compression: "none" });
		rmSync(join(env.sandbox.storeDir, env.prepared.base.compactKey));
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const saved = await env.save();
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		const base = manifestOf(env.sandbox, saved.snapshotId).base;
		assert.equal(base.compactEncoding, "bdiff");
		assert.equal(base.compactKey, env.prepared.base.compactKey);
	});

	test("records where its base came from: the repository, commit and blueprint", async () => {
		const mount = hookedMount();
		const env = await savedChain(mount.controller);
		const record = join(env.sandbox.storeDir, baseMetadataObjectKey(env.prepared.base.baseId));
		editJson(record, { repoUrl: "https://example.com/o/r.git", head: "c".repeat(40), blueprintHash: "bp-1" });
		const mountB = env.sandbox.mount("b");
		const init = await initSnapshotWorktree({
			cwd: mountB,
			baseId: env.prepared.base.baseId,
			chain: "chain-b",
			...env.common,
		});
		writeImageBlock(init.imagePath, BLOCK * 4, 0xcc);
		const saved = await saveSnapshot({ cwd: mountB, chain: "chain-b", ...env.common });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		const base = manifestOf(env.sandbox, saved.snapshotId).base;
		assert.equal(base.repoUrl, "https://example.com/o/r.git");
		assert.equal(base.head, "c".repeat(40));
		assert.equal(base.blueprintHash, "bp-1");
	});

	test.skipIf(process.platform !== "linux")("leaves no folder of the store open", async () => {
		const mount = hookedMount();
		const env = await savedChain(mount.controller);
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const before = openInFolder(env.sandbox.storeDir);
		const saved = await env.save();
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		assert.equal(openInFolder(env.sandbox.storeDir), before);
	});
});

describe("a save whose objects aged past half the collection grace period before its head swap", () => {
	/** Moves the clock two hours on right before the manifest is stored, after doing `step`. */
	function twoHoursLaterAfter(step: () => void) {
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
		return () => {
			step();
			vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
		};
	}

	test("stores again a base object deleted meanwhile, packed as the base was", async () => {
		const mount = hookedMount();
		const env = await savedChain(mount.controller, { compression: "none" });
		const compact = join(env.sandbox.storeDir, env.prepared.base.compactKey);
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const saved = await env.save({ onBeforeManifestPut: twoHoursLaterAfter(() => rmSync(compact)) });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		assert.equal(sha256Bytes(readFileSync(compact)), env.prepared.base.compactSha256);
	});

	test("refuses a base object that has other bytes by then", async () => {
		const mount = hookedMount();
		const env = await savedChain(mount.controller);
		const compact = join(env.sandbox.storeDir, env.prepared.base.compactKey);
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const saved = await env.save({
			onBeforeManifestPut: twoHoursLaterAfter(() =>
				writeFileSync(compact, Buffer.alloc(env.prepared.base.compactBytes, 7)),
			),
		});
		assert.equal(saved.saved, false);
	});

	test("refuses when the base object it would store again packs to other bytes than its record names", async () => {
		const mount = hookedMount();
		const env = await savedChain(mount.controller);
		// An object of the same size that this machine wouldn't pack the same, as another release's packer might.
		const original = readFileSync(join(env.sandbox.storeDir, env.prepared.base.compactKey));
		const repacked = Buffer.from(original);
		repacked[repacked.length - 1] = (repacked[repacked.length - 1]! + 1) % 256;
		const repackedKey = dataObjectKey(sha256Bytes(repacked));
		mkdirSync(dirname(join(env.sandbox.storeDir, repackedKey)), { recursive: true });
		writeFileSync(join(env.sandbox.storeDir, repackedKey), repacked, { flag: "wx" });
		const recordPath = join(env.sandbox.storeDir, baseMetadataObjectKey(env.prepared.base.baseId));
		editJson(recordPath, {
			compactKey: repackedKey,
			compactSha256: sha256Bytes(repacked),
			compactBytes: repacked.byteLength,
		});
		const mountB = env.sandbox.mount("b");
		const init = await initSnapshotWorktree({
			cwd: mountB,
			baseId: env.prepared.base.baseId,
			chain: "chain-b",
			...env.common,
		});
		writeImageBlock(init.imagePath, BLOCK * 4, 0xcc);
		const first = await saveSnapshot({ cwd: mountB, chain: "chain-b", ...env.common });
		assert.ok(first.saved, first.saved ? "" : first.error.message);
		writeImageBlock(init.imagePath, BLOCK * 5, 0xcd);
		const refused = await saveSnapshotInternal({
			cwd: mountB,
			chain: "chain-b",
			...env.common,
			onBeforeManifestPut: twoHoursLaterAfter(() => rmSync(join(env.sandbox.storeDir, repackedKey))),
		});
		assert.ok(!refused.saved && isSnapshotError(refused.error));
		assert.equal(refused.error.code, "unreachable");
		assert.equal(
			refused.error.message,
			`Object "${repackedKey}" was deleted before commit and rebuilt with different compressed bytes; retry save to publish cleanly.`,
		);
		assert.equal(refused.error.retryable, true);
	});
});

describe("a save whose publish fails", () => {
	test("before the head swap, drops its save-in-progress record", async () => {
		const mount = hookedMount();
		const env = await savedChain(mount.controller);
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const failed = await env.save({
			onBeforeManifestPut: () => {
				throw new Error("storage went away");
			},
		});
		assert.equal(failed.saved, false);
		assert.equal(
			readdirSync(env.stateDir).includes(pendingSaveMarkerPath(env.stateDir).split(/[\\/]/u).pop()!),
			false,
		);
	});

	test("on a head another save moved, drops its record and names the head it found", async () => {
		const mount = hookedMount();
		const env = await savedChain(mount.controller);
		const mountB = env.sandbox.mount("b");
		await initSnapshotWorktree({ cwd: mountB, baseId: env.prepared.base.baseId, chain: "chain-b", ...env.common });
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		let movedHead: { generation: number; updatedAt: string } | undefined;
		const raced = await env.save({
			onBeforeManifestPut: () => {
				const head = JSON.parse(readFileSync(headFile(env.sandbox), "utf8")) as Record<string, unknown>;
				movedHead = { generation: 2, updatedAt: "2026-12-07T00:00:00.000Z" };
				writeFileSync(
					headFile(env.sandbox),
					JSON.stringify({
						...head,
						...movedHead,
						snapshotId: `snap-${"e".repeat(32)}`,
						manifestKey: `manifests/snap-${"e".repeat(32)}.json`,
					}),
				);
			},
		});
		assert.ok(!raced.saved && isSnapshotError(raced.error));
		assert.equal(raced.error.code, "chain-conflict");
		assert.equal(raced.error.headGeneration, 2);
		assert.equal(raced.error.headUpdatedAt, movedHead?.updatedAt);
		assert.equal(raced.error.retryable, false);
		assert.equal(
			readdirSync(env.stateDir).includes(pendingSaveMarkerPath(env.stateDir).split(/[\\/]/u).pop()!),
			false,
		);
	});

	test("on a head another writer moved to this save's own snapshot, keeps its save-in-progress record", async () => {
		const mount = hookedMount();
		const env = await savedChain(mount.controller);
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const raced = await env.save({
			onBeforeManifestPut: async () => {
				const pending = (await readPendingSaveMarker(env.stateDir))!;
				const head = JSON.parse(readFileSync(headFile(env.sandbox), "utf8")) as Record<string, unknown>;
				writeFileSync(
					headFile(env.sandbox),
					JSON.stringify({
						...head,
						generation: 2,
						writerId: "another-writer",
						snapshotId: pending.snapshotId,
						manifestKey: `manifests/${pending.snapshotId}.json`,
						manifestSha256: pending.manifestSha256,
					}),
				);
			},
		});
		assert.ok(!raced.saved && isSnapshotError(raced.error));
		assert.equal(raced.error.code, "chain-conflict");
		assert.equal(
			readdirSync(env.stateDir).includes(pendingSaveMarkerPath(env.stateDir).split(/[\\/]/u).pop()!),
			true,
		);
	});

	test("on a head that is gone, says the next generation moved past it", async () => {
		const mount = hookedMount();
		const env = await savedChain(mount.controller);
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const raced = await env.save({ onBeforeManifestPut: () => rmSync(headFile(env.sandbox)) });
		assert.ok(!raced.saved && isSnapshotError(raced.error));
		assert.equal(raced.error.code, "chain-conflict");
		assert.equal(raced.error.headGeneration, 2);
		assert.equal("headUpdatedAt" in raced.error && raced.error.headUpdatedAt !== undefined, false);
	});
});
