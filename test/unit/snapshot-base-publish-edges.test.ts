import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	dataObjectKey,
	isSnapshotStoreError,
	openSnapshotObjectStore,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	baseMetadataObjectKey,
	isSnapshotError,
	loadBaseRefFromStore,
	publishSnapshotBaseFromDescriptor,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createSnapshotSandbox,
	IMAGE_BYTES,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

const stores: SnapshotObjectStore[] = [];
const fds: number[] = [];

afterEach(async () => {
	while (stores.length > 0) await stores.pop()!.close();
	while (fds.length > 0) closeSync(fds.pop()!);
	removeSnapshotSandboxes();
});

type PutRest = Parameters<SnapshotObjectStore["putIfAbsent"]> extends [string, ...infer R] ? R : never;

/** A store that behaves like `store`, with some of its methods replaced. */
function storeWith(store: SnapshotObjectStore, overrides: Partial<Record<keyof SnapshotObjectStore, unknown>>) {
	return Object.assign(Object.create(store) as SnapshotObjectStore, overrides);
}

const isBaseRecord = (key: string) => /^bases\/base-[0-9a-f]{32}\.json$/u.test(key);

async function setup(compression: "zstd" | "none" = "zstd") {
	const sandbox = createSnapshotSandbox("atomic-base-publish-");
	const store = await openSnapshotObjectStore({ url: sandbox.storeUrl, cacheMaxBytes: 0 });
	stores.push(store);
	mkdirSync(sandbox.imageDir, { recursive: true });
	const imagePath = join(sandbox.imageDir, "clone.img");
	writeFileSync(imagePath, "");
	truncateSync(imagePath, IMAGE_BYTES);
	writeImageBlock(imagePath, 0, 0x11);
	writeImageBlock(imagePath, 37 * BLOCK, 0x22);
	const rawSha256 = createHash("sha256").update(readFileSync(imagePath)).digest("hex");
	const tempDir = join(sandbox.root, "tmp");
	const publish = (
		target: SnapshotObjectStore,
		extra: Partial<Parameters<typeof publishSnapshotBaseFromDescriptor>[1]> = {},
	) => {
		const fd = openSync(imagePath, "r");
		fds.push(fd);
		return publishSnapshotBaseFromDescriptor(target, { fd, tempDir, compression, format: "xfs-raw", ...extra });
	};
	const editRecord = (baseId: string, change: (record: Record<string, unknown>) => unknown) => {
		const path = join(sandbox.storeDir, baseMetadataObjectKey(baseId));
		writeFileSync(path, JSON.stringify(change(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)));
	};
	return { sandbox, store, imagePath, rawSha256, tempDir, publish, editRecord };
}

function storedSha256(sandbox: SnapshotSandbox, key: string): string | undefined {
	const path = join(sandbox.storeDir, key);
	return existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : undefined;
}

describe.skipIf(process.platform === "win32")("publishing a base from a read-only descriptor", () => {
	test("publishes the image as this platform's disk-image format when none is given", async () => {
		const { store, publish } = await setup();
		const published = await publish(store, { format: undefined });
		const expected: Partial<Record<NodeJS.Platform, string>> = { linux: "xfs-raw", darwin: "apfs-sparseimage" };
		assert.equal(published.base.imageFormat, expected[process.platform]);
	});

	test("records the repository remote without its credentials, and the blueprint hash", async () => {
		const { store, publish } = await setup();
		const published = await publish(store, {
			repoUrl: "https://builder:s3cret@example.com/o/r.git?token=abc",
			blueprintHash: "bp-1",
		});
		assert.equal(published.base.repoUrl, "https://example.com/o/r.git");
		assert.equal(published.base.blueprintHash, "bp-1");
		assert.deepEqual(await loadBaseRefFromStore(store, published.base.baseId), published.base);
	});

	test("packs the image inside the given temporary folder, and removes what it made there", async () => {
		const { sandbox, store, tempDir, publish } = await setup();
		const uploadedFrom: string[] = [];
		const recording = storeWith(store, {
			async putIfAbsent(key: string, ...rest: PutRest) {
				const [source] = rest;
				if (key.startsWith("data/") && typeof source === "object" && "filePath" in source) {
					uploadedFrom.push(source.filePath);
				}
				return store.putIfAbsent(key, ...rest);
			},
		});
		await publish(recording);
		assert.equal(uploadedFrom.length, 1);
		assert.ok(uploadedFrom[0]!.startsWith(`${tempDir}${sep}`), uploadedFrom[0]);
		assert.deepEqual(readdirSync(tempDir), []);
		assert.deepEqual(
			readdirSync(sandbox.root).filter((name) => name.startsWith("tmp")),
			["tmp"],
		);
	});

	for (const compression of ["none", "zstd"] as const) {
		test(`puts back the object of an image published before when it is gone from storage (${compression})`, async () => {
			const { sandbox, store, publish } = await setup(compression);
			const first = await publish(store);
			rmSync(join(sandbox.storeDir, first.base.compactKey));
			const second = await publish(store);
			assert.equal(second.reused, true);
			assert.deepEqual(second.base, first.base);
			assert.equal(storedSha256(sandbox, first.base.compactKey), first.base.compactSha256);
		});
	}

	test("refuses an image published before whose missing object this machine packs under another key", async () => {
		const { sandbox, store, publish, editRecord } = await setup();
		const first = await publish(store);
		const otherSha256 = "ab".repeat(32);
		editRecord(first.base.baseId, (record) => ({
			...record,
			compactSha256: otherSha256,
			compactKey: dataObjectKey(otherSha256),
		}));
		await assert.rejects(publish(store), (error) => {
			assert.ok(isSnapshotError(error));
			assert.equal(error.code, "base-unavailable");
			assert.equal(
				error.message,
				`Prepared base "${first.base.baseId}" names base image object "data/sha256/ab/${otherSha256}", which is missing from ` +
					`snapshot storage, and this machine rebuilds it as "${first.base.compactKey}". Delete ` +
					`"bases/${first.base.baseId}.json" from snapshot storage and prepare the base again.`,
			);
			assert.equal(error.retryable, false);
			return true;
		});
		assert.equal(existsSync(join(sandbox.storeDir, "data", "sha256", "ab", otherSha256)), false);
	});

	test("refuses an image published before whose record names another size", async () => {
		const { store, rawSha256, publish, editRecord } = await setup();
		const first = await publish(store);
		editRecord(first.base.baseId, (record) => ({ ...record, imageBytes: 2 * IMAGE_BYTES }));
		await assert.rejects(publish(store), (error) => {
			assert.ok(isSnapshotError(error));
			assert.equal(error.code, "corrupt");
			assert.equal(
				error.message,
				`Prepared base metadata "bases/${first.base.baseId}.json" describes a 33554432-byte xfs-raw image ` +
					`${rawSha256}, not this 16777216-byte xfs-raw image ${rawSha256}.`,
			);
			return true;
		});
	});

	test("refuses an image published before whose stored object no longer has its bytes", async () => {
		const { sandbox, store, publish } = await setup();
		const first = await publish(store);
		const objectPath = join(sandbox.storeDir, first.base.compactKey);
		writeFileSync(objectPath, Buffer.alloc(first.base.compactBytes, 0x7f));
		await assert.rejects(publish(store), (error) => isSnapshotStoreError(error) && error.code === "corrupt");
	});

	test("refuses to publish when storage says the object is already stored but holds other bytes", async () => {
		const { sandbox, store, publish } = await setup();
		const claimsStored = storeWith(store, {
			async putIfAbsent(key: string, ...rest: PutRest) {
				if (!key.startsWith("data/")) return store.putIfAbsent(key, ...rest);
				mkdirSync(dirname(join(sandbox.storeDir, key)), { recursive: true });
				writeFileSync(join(sandbox.storeDir, key), "other bytes");
				return { created: false, bytes: 11 };
			},
		});
		await assert.rejects(publish(claimsStored), (error) => isSnapshotStoreError(error) && error.code === "corrupt");
		const basesDir = join(sandbox.storeDir, "bases");
		assert.deepEqual(existsSync(basesDir) ? readdirSync(basesDir).filter(isBaseRecordName) : [], []);
	});

	test("uploads the object again when storage says it is already stored but it is gone", async () => {
		const { sandbox, store, publish } = await setup();
		let claimed = false;
		const claimsStored = storeWith(store, {
			async putIfAbsent(key: string, ...rest: PutRest) {
				if (key.startsWith("data/") && !claimed) {
					claimed = true;
					return { created: false, bytes: 0 };
				}
				return store.putIfAbsent(key, ...rest);
			},
		});
		const published = await publish(claimsStored);
		assert.equal(claimed, true);
		assert.equal(published.reused, false);
		assert.equal(storedSha256(sandbox, published.base.compactKey), published.base.compactSha256);
	});

	test("reuses the base another publisher stored while this one was packing", async () => {
		const { store, publish } = await setup();
		const first = await publish(store, { head: "a".repeat(40) });
		let hidden = false;
		const racing = storeWith(store, {
			async get(key: string, ...rest: unknown[]) {
				if (isBaseRecord(key) && !hidden) {
					hidden = true;
					return undefined;
				}
				return (store.get as (key: string, ...rest: unknown[]) => unknown)(key, ...rest);
			},
		});
		const second = await publish(racing);
		assert.equal(hidden, true);
		assert.equal(second.reused, true);
		assert.deepEqual(second.base, first.base);
	});

	test("fails with storage's own error when its base record can't be stored and no other publisher stored one", async () => {
		const { store, publish } = await setup();
		const refusal = new Error("storage refused the base record");
		const failing = storeWith(store, {
			async putIfAbsent(key: string, ...rest: PutRest) {
				if (isBaseRecord(key)) throw refusal;
				return store.putIfAbsent(key, ...rest);
			},
		});
		await assert.rejects(publish(failing), (error) => error === refusal);
	});
});

function isBaseRecordName(name: string): boolean {
	return /^base-[0-9a-f]{32}\.json$/u.test(name);
}
