import assert from "node:assert/strict";
import { closeSync, openSync, readSync, writeSync } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { openSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/registry.js";
import {
	sha256Bytes,
	verifyFileIntegrity,
} from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import { dataObjectKey } from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

const hooks = vi.hoisted(() => ({
	afterUtimes: undefined as (() => void) | undefined,
	nativeModuleMissing: false,
	nativeHashNeverEnds: false,
	nativeDigest: undefined as string | undefined,
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/native-blockdiff.js", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/native-blockdiff.js")>();
	return {
		...original,
		loadNativeBlockdiff() {
			if (hooks.nativeModuleMissing) throw new Error("Cannot find module '@bastani/atomic-natives'");
			if (hooks.nativeDigest !== undefined) {
				const sha256 = hooks.nativeDigest;
				return {
					...original.loadNativeBlockdiff(),
					blockdiffHashSegments: async (path: string) => ({
						sha256,
						size: (await stat(path)).size,
						segmentStates: [],
					}),
				};
			}
			if (hooks.nativeHashNeverEnds) {
				return { ...original.loadNativeBlockdiff(), blockdiffHashSegments: () => new Promise<never>(() => {}) };
			}
			return original.loadNativeBlockdiff();
		},
	};
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...original,
		async utimes(...args: Parameters<typeof original.utimes>) {
			await original.utimes(...args);
			const afterUtimes = hooks.afterUtimes;
			hooks.afterUtimes = undefined;
			afterUtimes?.();
		},
	};
});

/** Changes one byte of the file in place, keeping its length. */
function flipByte(path: string, position: number): void {
	const fd = openSync(path, "r+");
	try {
		const byte = Buffer.alloc(1);
		readSync(fd, byte, 0, 1, position);
		byte[0] = byte[0]! ^ 0xff;
		writeSync(fd, byte, 0, 1, position);
	} finally {
		closeSync(fd);
	}
}

describe("touching an object in a file:// store", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "atomic-local-touch-"));
		hooks.afterUtimes = undefined;
		hooks.nativeModuleMissing = false;
		hooks.nativeHashNeverEnds = false;
		hooks.nativeDigest = undefined;
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	const open = () =>
		openSnapshotObjectStore({
			url: pathToFileURL(join(dir, "store")).toString(),
			cacheDir: join(dir, "cache"),
			agentDir: join(dir, "agent"),
		});

	async function storedObject() {
		const store = await open();
		const bytes = new TextEncoder().encode("the bytes of a stored base object ".repeat(64));
		const sha256 = sha256Bytes(bytes);
		const key = dataObjectKey(sha256);
		await store.putIfAbsent(key, bytes, { sha256, size: bytes.byteLength });
		return { store, sha256, key, path: join(dir, "store", ...key.split("/")) };
	}

	const refusesChangedBytes = (error: unknown) =>
		error instanceof SnapshotStoreError &&
		error.code === "corrupt" &&
		/Checksum mismatch touching/u.test(error.message);

	for (const nativeModuleMissing of [false, true]) {
		it(`re-stamps an intact object and refuses a changed one${nativeModuleMissing ? " without Atomic's native module" : ""}`, async () => {
			hooks.nativeModuleMissing = nativeModuleMissing;
			const { store, sha256, key, path } = await storedObject();
			assert.equal(await store.touch(key, { expectedSha256: sha256 }), true);
			flipByte(path, 10);
			await assert.rejects(store.touch(key, { expectedSha256: sha256 }), refusesChangedBytes);
		});
	}

	it("refuses bytes that changed right after an earlier touch set the object's times, from a new store too", async () => {
		const { store, sha256, key, path } = await storedObject();
		hooks.afterUtimes = () => flipByte(path, 10);
		assert.equal(await store.touch(key, { expectedSha256: sha256 }), true);
		assert.equal(hooks.afterUtimes, undefined, "the bytes changed during the first touch");

		await assert.rejects((await open()).touch(key, { expectedSha256: sha256 }), refusesChangedBytes);
		await assert.rejects(store.touch(key, { expectedSha256: sha256 }), refusesChangedBytes);
	});

	it("stops checking a file at once for a signal already aborted, without starting the native hash", async () => {
		hooks.nativeHashNeverEnds = true;
		const path = join(dir, "object");
		await writeFile(path, "the bytes of a stored object");
		const outcome = await Promise.race([
			verifyFileIntegrity(path, { storageUrl: "file:///store", key: "object", signal: AbortSignal.abort() }).then(
				() => "checked",
				(error: unknown) => (error instanceof Error ? error.name : "failed"),
			),
			new Promise<string>((resolve) => setTimeout(() => resolve("still waiting for the native hash"), 1000)),
		]);
		assert.equal(outcome, "AbortError");
	});

	it("checks a file by the digest Atomic's native module computes when it is there", async () => {
		const path = join(dir, "object");
		await writeFile(path, "the bytes of a stored object");
		hooks.nativeDigest = "a".repeat(64);
		const checked = await verifyFileIntegrity(path, {
			storageUrl: "file:///store",
			key: "object",
			expectedSha256: "a".repeat(64),
		});
		assert.deepEqual(checked, { sha256: "a".repeat(64), bytes: 28 });
	});
});
