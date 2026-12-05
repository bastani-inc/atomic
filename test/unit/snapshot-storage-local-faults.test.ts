import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import {
	dataObjectKey,
	manifestObjectKey,
	type SnapshotChainHead,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

type Hook = ((path: string) => Promise<void> | void) | undefined;

const faults = vi.hoisted(() => ({
	/** Runs after a successful read, so a paused reader holds what it read. */
	readFile: undefined as Hook,
	stat: undefined as Hook,
	unlink: undefined as Hook,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
		const content = await actual.readFile(...args);
		await faults.readFile?.(String(args[0]));
		return content;
	}) as typeof actual.readFile;
	const stat = (async (...args: Parameters<typeof actual.stat>) => {
		await faults.stat?.(String(args[0]));
		return actual.stat(...args);
	}) as typeof actual.stat;
	const unlink = (async (...args: Parameters<typeof actual.unlink>) => {
		await faults.unlink?.(String(args[0]));
		return actual.unlink(...args);
	}) as typeof actual.unlink;
	return { ...actual, readFile, stat, unlink, default: { ...actual, readFile, stat, unlink } };
});

function errnoError(code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`${code}: injected`), { code });
}

function chainHead(generation: number, writerId: string): SnapshotChainHead {
	return {
		version: 1,
		generation,
		writerId,
		snapshotId: `snap-${writerId}-${generation}`,
		manifestKey: manifestObjectKey(`snap-${writerId}-${generation}`),
		manifestSha256: "0".repeat(64),
		baseFingerprint: "base-1",
		updatedAt: new Date(0).toISOString(),
	};
}

const chainId = "wt-0123456789abcdef01234567";
const headFile = `${sep}heads${sep}${chainId}.json`;
const lockFile = `${sep}.locks${sep}head-${chainId}.lock`;
const inTrash = `${sep}.trash${sep}`;

describe("local snapshot store under slow writers and failing file calls", () => {
	let tempDir: string;
	let rootDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-faults-"));
		rootDir = join(tempDir, "store");
	});

	afterEach(async () => {
		faults.readFile = undefined;
		faults.stat = undefined;
		faults.unlink = undefined;
		await rm(tempDir, { recursive: true, force: true });
	});

	it("lets only one of two writers publish a generation when the first one's lock goes stale", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		await store.compareAndSwapHead(chainId, chainHead(1, "seed"), { expectedHeadGeneration: 0 });

		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reached!: () => void;
		const slowReadReached = new Promise<void>((resolve) => {
			reached = resolve;
		});
		faults.readFile = async (path) => {
			if (!path.endsWith(headFile)) return;
			faults.readFile = undefined;
			reached();
			await released;
		};
		const slow = store.compareAndSwapHead(chainId, chainHead(2, "slow"), { expectedHeadGeneration: 1 });
		await slowReadReached;
		const longAgo = new Date(Date.now() - 60_000);
		await utimes(join(rootDir, ".locks", `head-${chainId}.lock`), longAgo, longAgo);

		await store.compareAndSwapHead(chainId, chainHead(2, "fast"), { expectedHeadGeneration: 1 });
		release();
		await assert.rejects(slow, (error: unknown) => error instanceof SnapshotStoreError && error.retryable);
		assert.equal((await store.getHead(chainId))?.head.writerId, "fast");
	});

	it("leaves a lock taken over by another writer in place", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		await store.compareAndSwapHead(chainId, chainHead(1, "seed"), { expectedHeadGeneration: 0 });
		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reached!: () => void;
		const slowReadReached = new Promise<void>((resolve) => {
			reached = resolve;
		});
		faults.readFile = async (path) => {
			if (!path.endsWith(headFile)) return;
			faults.readFile = undefined;
			reached();
			await released;
		};
		const slow = store.compareAndSwapHead(chainId, chainHead(2, "slow"), { expectedHeadGeneration: 1 });
		await slowReadReached;
		const lockPath = join(rootDir, ".locks", `head-${chainId}.lock`);
		await writeFile(lockPath, "another writer");
		release();
		await assert.rejects(slow, (error: unknown) => error instanceof SnapshotStoreError && error.retryable);
		assert.equal((await store.getHead(chainId))?.head.writerId, "seed");
		assert.equal(await readFile(lockPath, "utf8"), "another writer");
	});

	it("gives up on a stale lock it cannot remove instead of retrying forever", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		await mkdir(join(rootDir, ".locks"), { recursive: true });
		const lockPath = join(rootDir, ".locks", `head-${chainId}.lock`);
		await writeFile(lockPath, "crashed writer");
		const longAgo = new Date(Date.now() - 60_000);
		await utimes(lockPath, longAgo, longAgo);
		faults.unlink = (path) => {
			if (path.endsWith(lockFile)) throw errnoError("EACCES");
		};
		const started = Date.now();
		await assert.rejects(
			() => store.compareAndSwapHead(chainId, chainHead(1, "writer"), { expectedHeadGeneration: 0 }),
			(error: unknown) => error instanceof SnapshotStoreError && error.code === "access-denied",
		);
		assert.ok(Date.now() - started < 5_000);
	});

	it("keeps an object whose trashed copy cannot be checked, and reports the delete as failed", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		const payload = new TextEncoder().encode("payload");
		const sha256 = sha256Bytes(payload);
		const key = dataObjectKey(sha256);
		await store.putIfAbsent(key, payload, { sha256, size: payload.byteLength });
		faults.stat = (path) => {
			if (path.includes(inTrash)) {
				faults.stat = undefined;
				throw errnoError("EIO");
			}
		};
		const result = await store.deleteMany([{ key, ifMatchEtag: '"stale"' }]);
		assert.deepEqual(result.deleted, []);
		assert.deepEqual(
			result.failed.map((failure) => failure.key),
			[key],
		);
		assert.deepEqual(await store.get(key, { expectedSha256: sha256 }), payload);
	});

	it("reports a delete whose final removal fails as failed and keeps the object readable", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		const payload = new TextEncoder().encode("payload");
		const sha256 = sha256Bytes(payload);
		const key = dataObjectKey(sha256);
		const put = await store.putIfAbsent(key, payload, { sha256, size: payload.byteLength });
		faults.unlink = (path) => {
			if (path.includes(inTrash)) {
				faults.unlink = undefined;
				throw errnoError("EBUSY");
			}
		};
		const result = await store.deleteMany([{ key, ifMatchEtag: put.etag }]);
		assert.deepEqual(result.deleted, []);
		assert.deepEqual(
			result.failed.map((failure) => failure.key),
			[key],
		);
		assert.deepEqual(await store.get(key, { expectedSha256: sha256 }), payload);
	});
});
