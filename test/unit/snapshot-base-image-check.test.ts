import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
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
	isSnapshotError,
	prepareSnapshotBase,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
	snapshotSettings,
} from "../helpers/snapshot-image-fixtures.js";

const GIB = 2 ** 30;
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

describe("a base image larger than 1 GiB is checked one GiB per thread", () => {
	test("its record holds one SHA-256 state per whole GiB, and a cold wake admits the image only from them", async () => {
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
		const wrongState = { ...base, rawSha256SegmentStates: [`${flipped}${base.rawSha256SegmentStates[0]!.slice(1)}`] };
		await assert.rejects(
			ensureLocalBaseImage(store, wrongState, { baseCacheDir: coldCache }),
			isCorrupt(/is not the image its record names/),
		);
		assert.deepEqual(cacheEntries(scoped), []);

		const woken = await ensureLocalBaseImage(store, base, { baseCacheDir: coldCache });
		assert.equal(woken.cacheHit, false);
		assert.equal(await fileSha256(woken.filePath), base.rawSha256);
	}, 180_000);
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

		await assert.rejects(
			ensureLocalBaseImage(store, poisoned, { baseCacheDir: coldCache }),
			isCorrupt(/is not the image its record names/),
		);
		assert.deepEqual(cacheEntries(baseCacheDirForStore(coldCache, store.url)), []);
	});

	test("a record whose compact object holds another image names itself, and preparing again after deleting it heals the base", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-torn-");
		const mock = createMockMount();
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const store = await openStore(sandbox);

		// What a publish records when the image changes between its hash pass and its compact pass unseen: the image's
		// own record, naming the compact object of the bytes the second pass read.
		const otherImage = join(sandbox.root, "other-image.raw");
		writeFileSync(otherImage, Buffer.alloc(prepared.base.imageBytes, 0x5a));
		const scratch = join(sandbox.root, "scratch");
		mkdirSync(scratch, { recursive: true });
		const other = await buildCompactBaseBlobFromLocalImage(otherImage, scratch, "zstd");
		await store.putIfAbsent(
			other.compactKey,
			{ filePath: other.uploadPath, size: other.compactBytes },
			{ sha256: other.compactSha256, size: other.compactBytes },
		);
		const torn: BlockdiffImageBaseRef = {
			...prepared.base,
			compactKey: other.compactKey,
			compactSha256: other.compactSha256,
			compactBytes: other.compactBytes,
			compactEncoding: other.compactEncoding,
			compactRawSha256: other.compactRawSha256,
			compactRawBytes: other.compactRawBytes,
		};
		const recordKey = baseMetadataObjectKey(prepared.base.baseId);
		const replaceRecord = async (record: BlockdiffImageBaseRef) => {
			await store.deleteMany([{ key: recordKey }]);
			const bytes = new TextEncoder().encode(JSON.stringify(record));
			await store.putIfAbsent(recordKey, bytes, { sha256: sha256Bytes(bytes), size: bytes.byteLength });
		};
		await replaceRecord(torn);

		await assert.rejects(
			ensureLocalBaseImage(store, torn, { baseCacheDir: join(sandbox.root, "cold-1") }),
			isCorrupt(
				new RegExp(
					`is not the image its record names .*Delete "${recordKey.replaceAll(".", "\\.")}" from the storage that ` +
						"holds prepared bases .*, then prepare the base again: while that record is stored, preparing the base reuses it",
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
		const woken = await ensureLocalBaseImage(store, healed.base, { baseCacheDir: join(sandbox.root, "cold-2") });
		assert.equal(await fileSha256(woken.filePath), prepared.base.rawSha256);
	});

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
	});
});
