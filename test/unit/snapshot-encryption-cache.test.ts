import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	dataObjectKey,
	openSnapshotObjectStore,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { createSnapshotSandbox, removeSnapshotSandboxes } from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	removeSnapshotSandboxes();
});

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index + 7);

describe("the read-through cache never answers an encrypted store with plaintext cached without its key", () => {
	test("plaintext read through the cache unencrypted is never served when the same store and cache are reopened with a key", async () => {
		const sandbox = createSnapshotSandbox("atomic-cache-plain-then-aes-");
		const cacheDir = join(sandbox.root, "cache");
		const bytes = new TextEncoder().encode("content written without client-side encryption");
		const sha256 = sha256Bytes(bytes);
		const key = dataObjectKey(sha256);

		const plain = await openSnapshotObjectStore({ url: sandbox.storeUrl, cacheDir, env: {} });
		await plain.putIfAbsent(key, bytes, { sha256, size: bytes.byteLength });
		assert.deepEqual(await plain.get(key, { expectedSha256: sha256 }), bytes);
		// Reopened: one folder is open under one key at a time.
		await plain.close();

		const encrypted = await openSnapshotObjectStore({
			url: sandbox.storeUrl,
			cacheDir,
			encryption: { mode: "aes-256-gcm", key: KEY },
			env: {},
		});
		assert.equal(
			await encrypted.get(key, { expectedSha256: sha256 }),
			undefined,
			"an encrypted store never reads an object stored under its content address, so the warm cache must not answer for it",
		);
	});
});
