import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import {
	collectSnapshotStoreGarbage,
	LocalSnapshotObjectStore,
	MAX_SNAPSHOT_IMAGE_SIZE_BYTES,
	manifestObjectKey,
	openSnapshotObjectStore,
	resolveSnapshotStorageConfig,
	SnapshotStoreError,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	ensureLocalBaseImage,
	forkSnapshot,
	initSnapshotWorktree,
	prepareSnapshotBaseInternal as prepareSnapshotBase,
	restoreSnapshot,
	rollbackSnapshot,
	SnapshotError,
	type SnapshotMountController,
	saveSnapshot,
	toSnapshotError,
} from "../../packages/coding-agent/src/core/snapshots/index.js";

const IMAGE_BYTES = 16 * 1024 * 1024;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function createInMemoryMountController(): SnapshotMountController {
	const mounted = new Map<string, string>();
	return {
		async createImage({ imagePath, sizeBytes }) {
			writeFileSync(imagePath, Buffer.alloc(sizeBytes, 0));
		},
		async mount({ imagePath, mountPoint }) {
			mkdirSync(mountPoint, { recursive: true });
			mounted.set(resolve(mountPoint), resolve(imagePath));
		},
		async unmount({ mountPoint }) {
			mounted.delete(resolve(mountPoint));
		},
		async isMounted(mountPoint) {
			return mounted.has(resolve(mountPoint));
		},
	};
}

function writeAtOffset(filePath: string, offset: number, fillByte: number, length = 4096): void {
	const data = readFileSync(filePath);
	data.fill(fillByte, offset, offset + length);
	writeFileSync(filePath, data);
}

/** An edit made through a mounted worktree: the image's bytes change, and so does a file in the folder. */
function editWorktree(imagePath: string, mountPoint: string, offset: number, fillByte: number): void {
	writeAtOffset(imagePath, offset, fillByte);
	writeFileSync(join(mountPoint, "edited.txt"), `${offset}:${fillByte}\n`);
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("snapshot security, encryption, bounds, and GC mark hardening", () => {
	test("SDK snapshots.encryption encrypts stored manifests and blobs and round-trips restore", async () => {
		const root = makeTempDir("snap-sdk-enc-");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const key = new Uint8Array(32).fill(7);
		const controller = createInMemoryMountController();
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).toString(),
			imageSizeBytes: IMAGE_BYTES,
			baseCacheDir: join(root, "bases-a"),
			imageDir: join(root, "images-a"),
			encryption: { mode: "aes-256-gcm" as const, key },
			mountController: controller,
		};

		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			envHash: "sha256:sdk-enc",
			agentDir,
			env: {},
			snapshots,
		});
		const init = await initSnapshotWorktree({
			cwd: join(root, "work-a"),
			baseId: prepared.base.baseId,
			chain: "enc-chain",
			agentDir,
			env: {},
			snapshots,
		});
		editWorktree(init.imagePath, join(root, "work-a"), 4096, 0xaa);
		const saved = await saveSnapshot({
			cwd: join(root, "work-a"),
			chain: "enc-chain",
			agentDir,
			env: {},
			snapshots,
		});
		assert.equal(saved.saved, true);

		const manifestFiles = readdirSync(join(storeDir, "manifests"));
		assert.equal(manifestFiles.length, 1);
		const magic = readFileSync(join(storeDir, "manifests", manifestFiles[0]!))
			.subarray(0, 6)
			.toString("latin1");
		assert.equal(magic, "ATENC2", "stored manifest must be encrypted when SDK snapshots.encryption is configured");

		const restored = await restoreSnapshot({
			cwd: join(root, "work-b"),
			chain: "enc-chain",
			agentDir,
			env: {},
			snapshots: {
				...snapshots,
				baseCacheDir: join(root, "bases-b"),
				imageDir: join(root, "images-b"),
			},
		});
		assert.equal(restored.status, "restored");
	});

	test("ensureLocalBaseImage refuses a poisoned compact base whose reconstructed raw SHA-256 mismatches rawSha256", async () => {
		const root = makeTempDir("snap-poison-base-");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const controller = createInMemoryMountController();
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).toString(),
			imageSizeBytes: IMAGE_BYTES,
			baseCacheDir: join(root, "bases-a"),
			imageDir: join(root, "images-a"),
			mountController: controller,
		};
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			envHash: "sha256:poison",
			agentDir,
			env: {},
			snapshots,
		});

		const victimRawSha = "a".repeat(64);
		const victimBaseId = `base-${createHash("sha256").update(`${prepared.base.imageFormat}:${victimRawSha}`).digest("hex").slice(0, 32)}`;
		const poisonedRef = {
			...prepared.base,
			baseId: victimBaseId,
			rawSha256: victimRawSha,
		};

		const store = await openSnapshotObjectStore({ url: pathToFileURL(storeDir).toString() });
		try {
			await assert.rejects(
				() => ensureLocalBaseImage(store, poisonedRef, { baseCacheDir: join(root, "victim-bases") }),
				(err: unknown) => err instanceof SnapshotError && err.code === "corrupt",
			);
		} finally {
			await store.close();
		}
	});

	test("ensureLocalBaseImage authorizes host-credential cache hits against store.head", async () => {
		const root = makeTempDir("snap-cred-cache-");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "shared-bases");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const controller = createInMemoryMountController();
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).toString(),
			imageSizeBytes: IMAGE_BYTES,
			baseCacheDir,
			imageDir: join(root, "images"),
			mountController: controller,
		};
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			envHash: "sha256:cred-cache",
			agentDir,
			env: {},
			snapshots,
		});

		const inner = await openSnapshotObjectStore({ url: pathToFileURL(storeDir).toString() });
		try {
			const deniedHostStore = {
				...inner,
				usesHostCredential: true,
				async head() {
					throw new SnapshotStoreError({
						code: "access-denied",
						storageUrl: inner.url,
						operation: "head",
						summary: "Host credential cannot read this prefix",
						hint: "Mint a credential covering this base prefix.",
						retryable: false,
					});
				},
			};
			await assert.rejects(
				() => ensureLocalBaseImage(deniedHostStore, prepared.base, { baseCacheDir }),
				(err: unknown) => err instanceof SnapshotStoreError && err.code === "access-denied",
			);
		} finally {
			await inner.close();
		}
	});

	test("collectSnapshotStoreGarbage fails closed when a head manifest has mismatched chain or generation", async () => {
		const root = makeTempDir("snap-gc-chain-bind-");
		const store = new LocalSnapshotObjectStore(join(root, "store"));
		const orphan = new TextEncoder().encode("must-preserve");
		const orphanSha = sha256Bytes(orphan);
		const orphanKey = `data/sha256/${orphanSha.slice(0, 2)}/${orphanSha}`;
		await store.putIfAbsent(orphanKey, orphan, { sha256: orphanSha, size: orphan.byteLength });

		const badManifestBytes = new TextEncoder().encode(
			JSON.stringify({ version: 3, chain: "wrong-chain", snapshotId: "snap-1", generation: 1, blobs: [] }),
		);
		const badManifestSha = sha256Bytes(badManifestBytes);
		await store.putIfAbsent(manifestObjectKey("snap-1"), badManifestBytes, {
			sha256: badManifestSha,
			size: badManifestBytes.byteLength,
		});
		const headBytes = new TextEncoder().encode(
			JSON.stringify({
				version: 1,
				generation: 1,
				writerId: "w1",
				snapshotId: "snap-1",
				manifestKey: manifestObjectKey("snap-1"),
				manifestSha256: badManifestSha,
				baseFingerprint: "f".repeat(64),
				updatedAt: new Date().toISOString(),
			}),
		);
		await store.putIfAbsent("heads/c1.json", headBytes, {
			sha256: sha256Bytes(headBytes),
			size: headBytes.byteLength,
		});

		await assert.rejects(
			() => collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true }),
			(err: unknown) =>
				err instanceof SnapshotStoreError && err.code === "corrupt" && /wrong-chain/.test(err.message),
		);
		assert.ok(await store.head(orphanKey), "orphan must stay intact when mark fails closed");
	});

	test("rollback and fork refuse a selected history manifest whose chain or generation disagrees with the history entry", async () => {
		const root = makeTempDir("snap-hist-identity-");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const controller = createInMemoryMountController();
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).toString(),
			imageSizeBytes: IMAGE_BYTES,
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			mountController: controller,
		};
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			envHash: "sha256:hist-id",
			agentDir,
			env: {},
			snapshots,
		});
		const init = await initSnapshotWorktree({
			cwd: join(root, "work-a"),
			baseId: prepared.base.baseId,
			chain: "c1",
			agentDir,
			env: {},
			snapshots,
		});
		editWorktree(init.imagePath, join(root, "work-a"), 4096, 0x11);
		const s1 = await saveSnapshot({ cwd: join(root, "work-a"), chain: "c1", agentDir, env: {}, snapshots });
		assert.equal(s1.saved, true);
		editWorktree(init.imagePath, join(root, "work-a"), 4096, 0x22);
		const s2 = await saveSnapshot({ cwd: join(root, "work-a"), chain: "c1", agentDir, env: {}, snapshots });
		assert.equal(s2.saved, true);
		if (!s1.saved || !s2.saved) return;

		// Rewrite gen 1's manifest to declare chain "foreign-chain" while updating gen 2's history hash and head hash.
		const m1Path = join(storeDir, "manifests", `${s1.snapshotId}.json`);
		const m1 = JSON.parse(readFileSync(m1Path, "utf8"));
		m1.chain = "foreign-chain";
		const m1Bytes = Buffer.from(JSON.stringify(m1));
		writeFileSync(m1Path, m1Bytes);

		const m2Path = join(storeDir, "manifests", `${s2.snapshotId}.json`);
		const m2 = JSON.parse(readFileSync(m2Path, "utf8"));
		m2.history[0].manifestSha256 = sha256Bytes(m1Bytes);
		const m2Bytes = Buffer.from(JSON.stringify(m2));
		writeFileSync(m2Path, m2Bytes);

		const hPath = join(storeDir, "heads", "c1.json");
		const h = JSON.parse(readFileSync(hPath, "utf8"));
		h.manifestSha256 = sha256Bytes(m2Bytes);
		writeFileSync(hPath, JSON.stringify(h));

		await assert.rejects(
			() =>
				rollbackSnapshot({
					cwd: join(root, "work-a"),
					chain: "c1",
					generation: 1,
					force: true,
					agentDir,
					env: {},
					snapshots,
				}),
			(err: unknown) => err instanceof SnapshotError && err.code === "corrupt" && /foreign-chain/.test(err.message),
		);
		await assert.rejects(
			() => forkSnapshot({ fromChain: "c1", generation: 1, chain: "c2", agentDir, env: {}, snapshots }),
			(err: unknown) => err instanceof SnapshotError && err.code === "corrupt" && /foreign-chain/.test(err.message),
		);
	});

	test("snapshots.imageSizeBytes enforces the 1 TiB upper bound and toSnapshotError maps storage-not-found cleanly", () => {
		assert.throws(
			() =>
				resolveSnapshotStorageConfig({
					sdk: { imageSizeBytes: MAX_SNAPSHOT_IMAGE_SIZE_BYTES + 4096 },
					env: {},
				}),
			(err: unknown) => (err as { code?: string }).code === "invalid-setting",
		);

		const missingBucket = new SnapshotStoreError({
			code: "storage-not-found" as SnapshotStoreError["code"],
			storageUrl: "az://acct/missing/p",
			operation: "getHead",
			summary: 'Container "missing" does not exist in account "acct"',
			hint: "Check the storage URL.",
			retryable: false,
		});
		const mappedMissing = toSnapshotError(missingBucket);
		assert.equal(mappedMissing.code, "storage-not-found");
		assert.equal(mappedMissing.retryable, false);

		const rejected = new SnapshotStoreError({
			code: "request-rejected" as SnapshotStoreError["code"],
			storageUrl: "s3://bucket/p",
			operation: "putIfAbsent",
			summary: "InvalidRequest: rejected",
			hint: "Check bucket settings.",
			retryable: false,
		});
		const mappedRejected = toSnapshotError(rejected);
		assert.equal(mappedRejected.code, "request-rejected");
		assert.equal(mappedRejected.retryable, false);
	});
});
