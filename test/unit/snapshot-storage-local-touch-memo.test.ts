import assert from "node:assert/strict";
import { mkdtemp, open, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import * as streamUtils from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import { dataObjectKey } from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

vi.mock("../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js", async (importOriginal) => {
	const original = await importOriginal<typeof streamUtils>();
	return { ...original, hashFileStreaming: vi.fn(original.hashFileStreaming) };
});

const hashCalls = () => vi.mocked(streamUtils.hashFileStreaming).mock.calls.length;

describe("touching an object in a local store", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "atomic-local-touch-"));
		vi.mocked(streamUtils.hashFileStreaming).mockClear();
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	async function storeWithObject(memoDir = join(dir, "memo")) {
		const store = new LocalSnapshotObjectStore(join(dir, "store"), undefined, { memoDir });
		const bytes = new TextEncoder().encode("the bytes of a stored base object ".repeat(64));
		const sha256 = streamUtils.sha256Bytes(bytes);
		const key = dataObjectKey(sha256);
		await store.putIfAbsent(key, bytes, { sha256, size: bytes.byteLength });
		return { store, key, sha256, path: join(dir, "store", ...key.split("/")) };
	}

	it("reads an unchanged object once, however many times it is touched", async () => {
		const { store, key, sha256 } = await storeWithObject();
		assert.equal(await store.touch(key, { expectedSha256: sha256 }), true);
		assert.equal(hashCalls(), 1);
		assert.equal(await store.touch(key, { expectedSha256: sha256 }), true);
		assert.equal(await store.touch(key, { expectedSha256: sha256 }), true);
		assert.equal(hashCalls(), 1);
	});

	it("keeps the record for another store on the same folder, as the next save opens one", async () => {
		const { store, key, sha256 } = await storeWithObject();
		assert.equal(await store.touch(key, { expectedSha256: sha256 }), true);
		const next = new LocalSnapshotObjectStore(join(dir, "store"), undefined, { memoDir: join(dir, "memo") });
		assert.equal(await next.touch(key, { expectedSha256: sha256 }), true);
		assert.equal(hashCalls(), 1);
	});

	it("reads the object again and refuses it when its bytes changed in place, even with its times set back", async () => {
		const { store, key, sha256, path } = await storeWithObject();
		assert.equal(await store.touch(key, { expectedSha256: sha256 }), true);
		const { atime, mtime, size } = await stat(path);
		const file = await open(path, "r+");
		await file.write(Buffer.from("X"), 0, 1, 10);
		await file.close();
		await utimes(path, atime, mtime);
		assert.equal((await stat(path)).size, size);

		await assert.rejects(
			store.touch(key, { expectedSha256: sha256 }),
			(error: unknown) =>
				error instanceof SnapshotStoreError &&
				error.code === "corrupt" &&
				/Checksum mismatch touching/u.test(error.message),
		);
		assert.equal(hashCalls(), 2);
	});

	it("reads the object on every touch when no record folder is given", async () => {
		const store = new LocalSnapshotObjectStore(join(dir, "store"));
		const bytes = new TextEncoder().encode("another object");
		const sha256 = streamUtils.sha256Bytes(bytes);
		const key = dataObjectKey(sha256);
		await store.putIfAbsent(key, bytes, { sha256, size: bytes.byteLength });
		assert.equal(await store.touch(key, { expectedSha256: sha256 }), true);
		assert.equal(await new LocalSnapshotObjectStore(join(dir, "store")).touch(key, { expectedSha256: sha256 }), true);
		assert.equal(hashCalls(), 2);
	});

	it("never reads the object for a touch without an expected SHA-256", async () => {
		const { store, key } = await storeWithObject();
		assert.equal(await store.touch(key), true);
		assert.equal(hashCalls(), 0);
	});
});
