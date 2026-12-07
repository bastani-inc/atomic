import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import {
	dataObjectKey,
	openSnapshotObjectStore,
	type SnapshotObjectStore,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	baseCacheDirForStore,
	invalidBaseRefField,
	MAX_BASE_IMAGE_BYTES,
} from "../../packages/coding-agent/src/core/snapshots/base-image.js";
import {
	type BlockdiffImageBaseRef,
	baseMetadataObjectKey,
	buildCompactBaseBlobFromLocalImage,
	computeBaseId,
	ensureLocalBaseImage,
	ensureSnapshotBase,
	initSnapshotWorktree,
	isSnapshotError,
	prepareSnapshotBaseInternal as prepareSnapshotBase,
	restoreSnapshot,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

const GIB = 2 ** 30;
/** Budget for tests that allocate, write, and hash a dense 1 GiB+ base image on Windows NTFS. */
const LARGE_BASE_IMAGE_TEST_TIMEOUT_MS = 180_000;
const stores: SnapshotObjectStore[] = [];

afterEach(async () => {
	while (stores.length > 0) await stores.pop()!.close();
	removeSnapshotSandboxes();
});

async function openStore(sandbox: SnapshotSandbox): Promise<SnapshotObjectStore> {
	const store = await openSnapshotObjectStore({ url: pathToFileURL(sandbox.storeDir).toString(), cacheMaxBytes: 0 });
	stores.push(store);
	return store;
}

async function fileSha256(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}

/** What a cold wake left in the base cache: admitted images and stamps, and any half-written temp files. */
function cacheEntries(cacheDir: string): string[] {
	return existsSync(cacheDir) ? readdirSync(cacheDir).sort() : [];
}

function isCorrupt(message: RegExp): (error: unknown) => boolean {
	return (error) => isSnapshotError(error) && error.code === "corrupt" && message.test(error.message);
}

/**
 * Stores, in place of `base`'s own record, what a publish records when the image changes between its hash pass and
 * its compact pass unseen: the image's record, naming the compact object of other bytes of the same size.
 */
async function storeTornRecord(sandbox: SnapshotSandbox, store: SnapshotObjectStore, base: BlockdiffImageBaseRef) {
	const otherImage = join(sandbox.root, "other-image.raw");
	writeFileSync(otherImage, Buffer.alloc(base.imageBytes, 0x5a));
	const scratch = join(sandbox.root, "scratch");
	mkdirSync(scratch, { recursive: true });
	const other = await buildCompactBaseBlobFromLocalImage(otherImage, scratch, "zstd");
	await store.putIfAbsent(
		other.compactKey,
		{ filePath: other.uploadPath, size: other.compactBytes },
		{ sha256: other.compactSha256, size: other.compactBytes },
	);
	const torn: BlockdiffImageBaseRef = {
		...base,
		compactKey: other.compactKey,
		compactSha256: other.compactSha256,
		compactBytes: other.compactBytes,
		compactEncoding: other.compactEncoding,
		compactRawSha256: other.compactRawSha256,
		compactRawBytes: other.compactRawBytes,
	};
	const recordKey = baseMetadataObjectKey(base.baseId);
	await store.deleteMany([{ key: recordKey }]);
	const bytes = new TextEncoder().encode(JSON.stringify(torn));
	await store.putIfAbsent(recordKey, bytes, { sha256: sha256Bytes(bytes), size: bytes.byteLength });
	return { other, recordKey };
}

describe("a base image larger than 1 GiB is checked one GiB per thread", () => {
	test(
		"its record holds one SHA-256 state per whole GiB, and a cold wake admits the image only from them",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-base-segments-");
			const mock = createMockMount();
			const imageSizeBytes = GIB + 4 * 1024 * 1024;
			const prepared = await prepareSnapshotBase({
				imageSizeBytes,
				snapshots: snapshotSettings(sandbox, mock.controller, { imageSizeBytes }),
				agentDir: sandbox.agentDir,
				env: {},
			});
			const base = prepared.base;
			assert.equal(base.imageBytes, imageSizeBytes);
			assert.equal(base.rawSha256SegmentStates?.length, 1);
			assert.match(base.rawSha256SegmentStates[0]!, /^[0-9a-f]{64}$/);

			const store = await openStore(sandbox);
			const coldCache = join(sandbox.root, "cold-bases");
			const scoped = baseCacheDirForStore(coldCache, store.url);

			const flipped = base.rawSha256SegmentStates[0]!.startsWith("0") ? "1" : "0";
			const wrongState = {
				...base,
				rawSha256SegmentStates: [`${flipped}${base.rawSha256SegmentStates[0]!.slice(1)}`],
			};
			await assert.rejects(
				ensureLocalBaseImage(store, wrongState, { baseCacheDir: coldCache }),
				isCorrupt(/is not the image /),
			);
			assert.deepEqual(cacheEntries(scoped), []);

			const woken = await ensureLocalBaseImage(store, base, { baseCacheDir: coldCache });
			assert.equal(woken.cacheHit, false);
			assert.equal(await fileSha256(woken.filePath), base.rawSha256);
		},
		LARGE_BASE_IMAGE_TEST_TIMEOUT_MS,
	);
});

describe("a cold wake admits a base image only when every byte hashes to its recorded SHA-256", () => {
	test("a record that names another image's SHA-256 for this compact object is refused and admits nothing", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-poison-");
		const mock = createMockMount();
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const otherRawSha256 = createHash("sha256").update("another image").digest("hex");
		const poisoned: BlockdiffImageBaseRef = {
			...prepared.base,
			baseId: computeBaseId(prepared.base.imageFormat, otherRawSha256),
			rawSha256: otherRawSha256,
		};
		const store = await openStore(sandbox);
		const coldCache = join(sandbox.root, "victim-bases");

		await assert.rejects(ensureLocalBaseImage(store, poisoned, { baseCacheDir: coldCache }), (error) => {
			assert.ok(isSnapshotError(error));
			assert.equal(error.code, "corrupt");
			assert.equal(
				error.message,
				`Materialized base "${poisoned.baseId}" is not the image this snapshot's copy of its base record names ` +
					`(16777216 bytes with SHA-256 ${otherRawSha256}): the base object or that copy is damaged. The stored ` +
					`record "bases/${poisoned.baseId}.json" isn't read here, so deleting it or preparing the base again ` +
					"doesn't change this.",
			);
			return true;
		});
		assert.deepEqual(cacheEntries(baseCacheDirForStore(coldCache, store.url)), []);
	});

	test("a stored record whose compact object holds another image names itself, and preparing again after deleting it heals the base", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-torn-");
		const mock = createMockMount();
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const store = await openStore(sandbox);
		const { other, recordKey } = await storeTornRecord(sandbox, store, prepared.base);
		const coldMachine = (cache: string) => ({
			baseId: prepared.base.baseId,
			snapshots: snapshotSettings(sandbox, mock.controller, { baseCacheDir: join(sandbox.root, cache) }),
			agentDir: sandbox.agentDir,
			env: {},
		});

		await assert.rejects(
			ensureSnapshotBase(coldMachine("cold-1")),
			isCorrupt(
				new RegExp(
					`is not the image its record names .*Delete "${recordKey.replaceAll(".", "\\.")}" from the storage that ` +
						"holds prepared bases .*, then prepare the base again and use the base ID it prints: as long as that record is " +
						"stored, preparing the same image again reuses it",
				),
			),
		);

		// Preparing again while that record is stored reuses it, so other machines keep refusing the base.
		const reprepared = await prepareTestBase(sandbox, mock.controller);
		assert.equal(reprepared.reused, true);
		assert.equal(reprepared.base.compactKey, other.compactKey);

		await store.deleteMany([{ key: recordKey }]);
		const healed = await prepareTestBase(sandbox, mock.controller);
		assert.equal(healed.reused, false);
		assert.equal(healed.base.compactKey, prepared.base.compactKey);
		const woken = await ensureSnapshotBase(coldMachine("cold-2"));
		assert.equal(woken.cacheHit, false);
		assert.equal(await fileSha256(woken.localBasePath), prepared.base.rawSha256);
	});

	test("a restore whose snapshot copied a damaged record says what failed without telling anyone to delete the healthy record", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-torn-copy-");
		const mock = createMockMount();
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const store = await openStore(sandbox);
		const { other, recordKey } = await storeTornRecord(sandbox, store, prepared.base);

		// A machine that already holds the base locally sets up and saves a worktree while the record is damaged, so the
		// snapshot's manifest keeps a copy of that record.
		const warm = snapshotSettings(sandbox, mock.controller);
		const mountA = join(sandbox.root, "mnt-a");
		const init = await initSnapshotWorktree({
			cwd: mountA,
			baseId: prepared.base.baseId,
			chain: "copied-record",
			snapshots: warm,
			agentDir: sandbox.agentDir,
			env: {},
		});
		writeImageBlock(init.imagePath, 4096 * 4, 0xaa);
		const saved = await saveSnapshot({
			cwd: mountA,
			chain: "copied-record",
			snapshots: warm,
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		if (!saved.saved) throw new Error("unreachable");
		const manifest = JSON.parse(
			readFileSync(join(sandbox.storeDir, "manifests", `${saved.snapshotId}.json`), "utf8"),
		) as { base: { compactKey: string } };
		assert.equal(manifest.base.compactKey, other.compactKey);

		// The record is fixed afterwards; the snapshot's copy isn't.
		await store.deleteMany([{ key: recordKey }]);
		assert.equal((await prepareTestBase(sandbox, mock.controller)).reused, false);

		const coldAgentDir = join(sandbox.root, "agent-b");
		mkdirSync(coldAgentDir, { recursive: true });
		const cold = snapshotSettings(sandbox, mock.controller, {
			baseCacheDir: join(sandbox.root, "cold-bases"),
			imageDir: join(sandbox.root, "images-b"),
		});
		const refusal = await restoreSnapshot({
			cwd: join(sandbox.root, "mnt-b"),
			chain: "copied-record",
			snapshots: cold,
			agentDir: coldAgentDir,
			env: {},
		}).then(
			() => assert.fail("the restore built an image its snapshot doesn't name"),
			(error: unknown) => error,
		);
		assert.ok(
			isCorrupt(
				/is not the image this snapshot's copy of its base record names .*the base object or that copy is damaged/,
			)(refusal),
			String(refusal),
		);
		const message = (refusal as Error).message;
		assert.doesNotMatch(message, /\bDelete\b/);
		assert.match(message, /deleting it or preparing the base again doesn't change this/);

		const fromRecord = await ensureSnapshotBase({
			baseId: prepared.base.baseId,
			snapshots: snapshotSettings(sandbox, mock.controller, { baseCacheDir: join(sandbox.root, "cold-bases-2") }),
			agentDir: coldAgentDir,
			env: {},
		});
		assert.equal(await fileSha256(fromRecord.localBasePath), prepared.base.rawSha256);
	});

	test(
		"a save of a worktree on such a base records the base's segment states in its manifest",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-base-segments-");
			const mock = createMockMount();
			const imageSizeBytes = GIB + 4 * 1024 * 1024;
			const snapshots = snapshotSettings(sandbox, mock.controller, { imageSizeBytes });
			const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
			const prepared = await prepareSnapshotBase({ imageSizeBytes, ...common });
			const mount = sandbox.mount("a");
			const init = await initSnapshotWorktree({
				cwd: mount,
				baseId: prepared.base.baseId,
				chain: "segments",
				...common,
			});
			writeImageBlock(init.imagePath, 4096 * 4, 0xaa);
			const saved = await saveSnapshot({ cwd: mount, chain: "segments", ...common });
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
			const manifest = JSON.parse(
				readFileSync(join(sandbox.storeDir, "manifests", `${saved.snapshotId}.json`), "utf8"),
			) as { base: { rawSha256SegmentStates?: string[] } };
			assert.equal(manifest.base.rawSha256SegmentStates?.length, 1);
			assert.deepEqual(manifest.base.rawSha256SegmentStates, prepared.base.rawSha256SegmentStates);
		},
		LARGE_BASE_IMAGE_TEST_TIMEOUT_MS,
	);

	test("a record with segment states that don't fit its size is refused before anything is downloaded", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-states-");
		const mock = createMockMount();
		const prepared = await prepareTestBase(sandbox, mock.controller);
		assert.equal(prepared.base.rawSha256SegmentStates, undefined);
		const store = await openStore(sandbox);
		const coldCache = join(sandbox.root, "cold-bases");

		await assert.rejects(
			ensureLocalBaseImage(
				store,
				{ ...prepared.base, rawSha256SegmentStates: ["a".repeat(64)] },
				{ baseCacheDir: coldCache },
			),
			isCorrupt(/rawSha256SegmentStates has 1 states, but a 16777216-byte image has 0/),
		);
		assert.equal(existsSync(coldCache), false);
	});
});

describe("recorded segment states", () => {
	const raw = "c".repeat(64);
	const compactSha256 = "d".repeat(64);
	const record = (imageBytes: number, rawSha256SegmentStates?: readonly string[]) => ({
		baseId: computeBaseId("xfs-raw", raw),
		imageFormat: "xfs-raw" as const,
		imageBytes,
		rawSha256: raw,
		...(rawSha256SegmentStates ? { rawSha256SegmentStates } : {}),
		compactKey: dataObjectKey(compactSha256),
		compactSha256,
		compactBytes: 1000,
		compactEncoding: "bdiff+zstd" as const,
		compactRawSha256: "e".repeat(64),
		compactRawBytes: 4096,
	});
	const states = (count: number) => Array.from({ length: count }, (_, i) => i.toString(16).padStart(64, "0"));

	test("are one per whole GiB before the image's end, up to 1023 for a 1 TiB image", () => {
		assert.equal(invalidBaseRefField(record(0, [])), undefined);
		assert.equal(invalidBaseRefField(record(GIB)), undefined);
		assert.equal(invalidBaseRefField(record(GIB, [])), undefined);
		assert.equal(invalidBaseRefField(record(GIB + 4096, states(1))), undefined);
		assert.equal(invalidBaseRefField(record(20 * GIB, states(19))), undefined);
		assert.equal(invalidBaseRefField(record(MAX_BASE_IMAGE_BYTES, states(1023))), undefined);
		assert.equal(
			invalidBaseRefField(record(MAX_BASE_IMAGE_BYTES, states(1022))),
			"rawSha256SegmentStates has 1022 states, but a 1099511627776-byte image has 1023",
		);
		assert.equal(
			invalidBaseRefField(record(20 * GIB, states(20))),
			"rawSha256SegmentStates has 20 states, but a 21474836480-byte image has 19",
		);
		assert.equal(
			invalidBaseRefField(record(MAX_BASE_IMAGE_BYTES + 4096, states(1024))),
			"imageBytes is larger than 1 TiB",
		);
	});

	test("are each 64 lowercase hex characters", () => {
		const upper = states(19);
		upper[3] = "A".repeat(64);
		assert.equal(
			invalidBaseRefField(record(20 * GIB, upper)),
			"rawSha256SegmentStates holds a value that is not 64 lowercase hex characters",
		);
		assert.equal(
			invalidBaseRefField({ ...record(20 * GIB), rawSha256SegmentStates: "0".repeat(64) as never }),
			"rawSha256SegmentStates is not a list",
		);
		const nested: unknown[] = states(19);
		nested[3] = ["0".repeat(64)];
		assert.equal(
			invalidBaseRefField(record(20 * GIB, nested as string[])),
			"rawSha256SegmentStates holds a value that is not 64 lowercase hex characters",
		);
	});
});
