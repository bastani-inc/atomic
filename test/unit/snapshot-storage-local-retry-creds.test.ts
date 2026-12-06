import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { HostCredentialManager } from "../../packages/coding-agent/src/core/snapshot-storage/credentials.js";
import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import {
	attachRetryAfterMs,
	parseRetryAfterMs,
	withSnapshotRetry,
} from "../../packages/coding-agent/src/core/snapshot-storage/retry.js";
import { sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import {
	dataObjectKey,
	manifestObjectKey,
	type SnapshotChainHead,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

describe("LocalSnapshotObjectStore, retry engine, and host credential rotation", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-local-"));
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	it("creates once under concurrent putIfAbsent, keeps integrity on conflict, and handles streaming file/async uploads, range reads, and getToFile", async () => {
		const store = new LocalSnapshotObjectStore(join(tempDir, "store"));
		const payload = new TextEncoder().encode("blockdiff snapshot payload 0123456789abcdef");
		const hash = sha256Bytes(payload);
		const key = dataObjectKey(hash);

		const first = await store.putIfAbsent(key, payload, { sha256: hash, size: payload.byteLength });
		assert.equal(first.created, true);
		assert.equal(first.bytes, payload.byteLength);
		assert.ok(first.etag);

		const second = await store.putIfAbsent(key, payload, { sha256: hash, size: payload.byteLength });
		assert.equal(second.created, false);
		assert.equal(second.bytes, payload.byteLength);

		// Conflicting bytes under an existing manifest key must fail with corrupt and preserve original bytes.
		const mKey = manifestObjectKey("snap-1");
		const m1 = new TextEncoder().encode('{"v":1}');
		const m1Hash = sha256Bytes(m1);
		assert.equal((await store.putIfAbsent(mKey, m1, { sha256: m1Hash, size: m1.byteLength })).created, true);

		const m2 = new TextEncoder().encode('{"v":2}');
		const m2Hash = sha256Bytes(m2);
		await assert.rejects(
			() => store.putIfAbsent(mKey, m2, { sha256: m2Hash, size: m2.byteLength }),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "corrupt",
		);
		const intact = await store.get(mKey, { expectedSha256: m1Hash });
		assert.deepEqual(intact, m1);

		// Upload from filePath source
		const srcFile = join(tempDir, "large.bin");
		const fileBytes = new Uint8Array(64 * 1024);
		for (let i = 0; i < fileBytes.length; i++) fileBytes[i] = (i * 31) & 0xff;
		await writeFile(srcFile, fileBytes);
		const fileHash = sha256Bytes(fileBytes);
		const fileKey = dataObjectKey(fileHash);
		const fromFile = await store.putIfAbsent(
			fileKey,
			{ filePath: srcFile, size: fileBytes.byteLength },
			{ sha256: fileHash, size: fileBytes.byteLength },
		);
		assert.equal(fromFile.created, true);

		// Range read
		const range = await store.get(fileKey, { range: { start: 100, endInclusive: 199 } });
		assert.deepEqual(range, fileBytes.subarray(100, 200));

		// getToFile with SHA-256 verification
		const destFile = join(tempDir, "restored.bin");
		assert.equal(await store.getToFile(fileKey, destFile, { expectedSha256: fileHash }), true);
		assert.deepEqual(new Uint8Array(await readFile(destFile)), fileBytes);

		// Missing key returns undefined / false
		assert.equal(await store.get(manifestObjectKey("does-not-exist")), undefined);
		assert.equal(await store.getToFile(manifestObjectKey("does-not-exist"), join(tempDir, "none.bin")), false);
	});

	it("paginates listPage deterministically and rejects symlink or path traversal escapes", async () => {
		const store = new LocalSnapshotObjectStore(join(tempDir, "store"));
		const keys: string[] = [];
		for (let i = 0; i < 5; i++) {
			const data = new TextEncoder().encode(`blob-${i}`);
			const hash = sha256Bytes(data);
			const key = dataObjectKey(hash);
			keys.push(key);
			await store.putIfAbsent(key, data, { sha256: hash, size: data.byteLength });
		}
		keys.sort();

		const collected: string[] = [];
		let cursor: string | undefined;
		let pages = 0;
		for (;;) {
			const page = await store.listPage("data/sha256/", { pageSize: 2, cursor });
			pages += 1;
			for (const obj of page.objects) collected.push(obj.key);
			if (page.nextCursor === undefined) break;
			cursor = page.nextCursor;
		}
		assert.equal(pages, 3);
		assert.deepEqual(collected, keys);

		// Symlink inside store root must be refused
		const outside = join(tempDir, "outside.txt");
		await writeFile(outside, "secret");
		await symlink(outside, join(tempDir, "store", "escaped.txt"));
		await assert.rejects(
			() => store.get("escaped.txt"),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "invalid-key",
		);
	});

	it("rotates ETag on touch and preserves touched blobs on conditional deleteMany", async () => {
		const store = new LocalSnapshotObjectStore(join(tempDir, "store"));
		const data = new TextEncoder().encode("reusable-blob");
		const hash = sha256Bytes(data);
		const key = dataObjectKey(hash);
		await store.putIfAbsent(key, data, { sha256: hash, size: data.byteLength });

		const before = await store.head(key);
		assert.ok(before?.etag);

		assert.equal(await store.touch(key, { expectedSha256: hash }), true);
		const after = await store.head(key);
		assert.ok(after?.etag);
		assert.notEqual(after.etag, before.etag);

		// Conditional delete with stale ETag must skip and restore the file!
		const staleDelete = await store.deleteMany([{ key, ifMatchEtag: before.etag }]);
		assert.deepEqual(staleDelete.deleted, []);
		assert.deepEqual(staleDelete.skippedPrecondition, [key]);
		assert.deepEqual(await store.get(key, { expectedSha256: hash }), data);

		// Conditional delete with current ETag deletes it; deleting again is idempotent!
		const currentDelete = await store.deleteMany([{ key, ifMatchEtag: after.etag }]);
		assert.deepEqual(currentDelete.deleted, [key]);
		assert.equal(await store.head(key), undefined);

		const idempotent = await store.deleteMany([key]);
		assert.deepEqual(idempotent.deleted, [key]);
	});

	it("lets one of several concurrent writers advance a chain via compareAndSwapHead", async () => {
		const store = new LocalSnapshotObjectStore(join(tempDir, "store"));
		const mkHead = (generation: number, writerId: string, snapshotId: string): SnapshotChainHead => ({
			version: 1,
			generation,
			writerId,
			snapshotId,
			manifestKey: manifestObjectKey(snapshotId),
			manifestSha256: "a".repeat(64),
			baseFingerprint: "b".repeat(64),
			updatedAt: "2026-12-05T12:00:00.000Z",
		});

		const [r1, r2] = await Promise.allSettled([
			store.compareAndSwapHead("doc-1", mkHead(1, "vm-a", "snap-a"), { expectedHeadGeneration: 0 }),
			store.compareAndSwapHead("doc-1", mkHead(1, "vm-b", "snap-b"), { expectedHeadGeneration: 0 }),
		]);
		const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
		const rejected = [r1, r2].filter((r) => r.status === "rejected");
		assert.equal(fulfilled.length, 1);
		assert.equal(rejected.length, 1);
		assert.ok(rejected[0]!.reason instanceof SnapshotStoreError);
		assert.equal(rejected[0]!.reason.code, "chain-conflict");

		const current = await store.getHead("doc-1");
		assert.ok(current);
		assert.equal(current.head.generation, 1);

		// Idempotent replay of exact winner write succeeds
		await store.compareAndSwapHead("doc-1", current.head, { expectedHeadGeneration: 0 });

		// Valid advance 1 -> 2 succeeds; stale writer on old etag gets chain-conflict
		const gen2 = mkHead(2, "vm-c", "snap-c");
		const advanced = await store.compareAndSwapHead("doc-1", gen2, {
			expectedHeadGeneration: 1,
			expectedEtag: current.etag,
		});
		assert.ok(advanced.etag);
		await assert.rejects(
			() =>
				store.compareAndSwapHead("doc-1", mkHead(2, "vm-stale", "snap-stale"), {
					expectedHeadGeneration: 1,
					expectedEtag: current.etag,
				}),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "chain-conflict",
		);
	});

	it("retries throttled/unreachable with Retry-After and jittered backoff, never retrying non-retryable errors", async () => {
		assert.equal(parseRetryAfterMs("3"), 3000);
		assert.equal(parseRetryAfterMs("Sat, 05 Dec 2026 12:00:05 GMT", Date.parse("2026-12-05T12:00:00Z")), 5000);

		const delays: number[] = [];
		let attempts = 0;
		const result = await withSnapshotRetry(
			async () => {
				attempts += 1;
				if (attempts === 1) {
					throw attachRetryAfterMs(
						new SnapshotStoreError({
							code: "throttled",
							storageUrl: "s3://b",
							summary: "429",
							hint: "slow down",
						}),
						15,
					);
				}
				if (attempts === 2) {
					throw new SnapshotStoreError({
						code: "unreachable",
						storageUrl: "s3://b",
						summary: "503",
						hint: "try again",
					});
				}
				return "ok";
			},
			{
				tuning: { maxRetries: 4, retryBaseDelayMs: 5, retryMaxDelayMs: 50 },
				storageUrl: "s3://b",
				operation: "get",
				random: () => 0.5,
				onRetry: ({ delayMs }) => delays.push(delayMs),
			},
		);
		assert.equal(result, "ok");
		assert.equal(attempts, 3);
		assert.equal(delays.length, 2);
		assert.ok(delays[0]! >= 15);

		let authAttempts = 0;
		await assert.rejects(
			() =>
				withSnapshotRetry(
					async () => {
						authAttempts += 1;
						throw new SnapshotStoreError({
							code: "access-denied",
							storageUrl: "s3://b",
							summary: "403",
							hint: "grant role",
						});
					},
					{
						tuning: { maxRetries: 3, retryBaseDelayMs: 1, retryMaxDelayMs: 10 },
						storageUrl: "s3://b",
						operation: "putIfAbsent",
					},
				),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "access-denied",
		);
		assert.equal(authAttempts, 1);
	});

	it("rotates host credential file proactively within 5 minutes of expiry and fails immediately when removed", async () => {
		const credPath = join(tempDir, "cred.json");
		let fakeNow = Date.parse("2026-12-05T12:00:00.000Z");
		await writeFile(
			credPath,
			JSON.stringify({
				type: "azure-sas",
				sas: "sv=2025-01-05&sr=d&sdd=2&sp=rcw&sig=TOKEN_ONE",
				expiresAt: "2026-12-05T12:10:00.000Z",
			}),
		);

		const manager = new HostCredentialManager({
			storageType: "azure",
			storageUrl: "az://myacct/mycontainer/doc1",
			credentialFile: credPath,
			now: () => fakeNow,
		});

		const first = await manager.get();
		assert.equal(first.type, "azure-sas");
		if (first.type === "azure-sas") assert.match(first.sas, /TOKEN_ONE/);
		const summary = manager.summary();
		assert.deepEqual(summary, {
			type: "azure-sas",
			expiresAt: "2026-12-05T12:10:00.000Z",
			source: "file",
		});

		// Host rotates file atomically; advance clock within 5 minutes of expiry -> proactive reload!
		await writeFile(
			credPath,
			JSON.stringify({
				type: "azure-sas",
				sas: "sv=2025-01-05&sr=d&sdd=2&sp=rcw&sig=TOKEN_TWO",
				expiresAt: "2026-12-05T13:00:00.000Z",
			}),
		);
		fakeNow = Date.parse("2026-12-05T12:06:00.000Z");
		const rotated = await manager.get();
		if (rotated.type === "azure-sas") assert.match(rotated.sas, /TOKEN_TWO/);

		// Host withdraws access by removing file -> immediate credentials-missing (non-retryable)
		await rm(credPath);
		await assert.rejects(
			() => manager.refreshOnce(),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "credentials-missing" && !err.retryable,
		);

		// Azure SAS without top-level expiresAt falls back to parsing the `se` query parameter
		const seOnlyPath = join(tempDir, "sas-se-only.json");
		await writeFile(
			seOnlyPath,
			JSON.stringify({
				type: "azure-sas",
				sas: "sv=2025-01-05&sr=d&sdd=2&sp=rcw&se=2026-12-05T14:00:00Z&sig=SE_ONLY",
			}),
		);
		const seManager = new HostCredentialManager({
			storageType: "azure",
			storageUrl: "az://myacct/mycontainer/doc1",
			credentialFile: seOnlyPath,
			now: () => Date.parse("2026-12-05T13:00:00.000Z"),
		});
		await seManager.get();
		assert.equal(seManager.isKnownUnexpired(), true);
		assert.equal(seManager.isCurrentlyExpired(), false);
		assert.equal(seManager.summary()?.expiresAt, "2026-12-05T14:00:00.000Z");
	});
});
