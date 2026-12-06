import assert from "node:assert/strict";
import { closeSync, openSync, readSync, writeSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { openSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/registry.js";
import { sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import { dataObjectKey } from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

const hooks = vi.hoisted(() => ({ afterUtimes: undefined as (() => void) | undefined }));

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

	it("refuses bytes that changed right after an earlier touch set the object's times, from a new store too", async () => {
		const store = await open();
		const bytes = new TextEncoder().encode("the bytes of a stored base object ".repeat(64));
		const sha256 = sha256Bytes(bytes);
		const key = dataObjectKey(sha256);
		await store.putIfAbsent(key, bytes, { sha256, size: bytes.byteLength });
		const path = join(dir, "store", ...key.split("/"));

		hooks.afterUtimes = () => flipByte(path, 10);
		assert.equal(await store.touch(key, { expectedSha256: sha256 }), true);
		assert.equal(hooks.afterUtimes, undefined, "the bytes changed during the first touch");

		const refusesChangedBytes = (error: unknown) =>
			error instanceof SnapshotStoreError &&
			error.code === "corrupt" &&
			/Checksum mismatch touching/u.test(error.message);
		await assert.rejects((await open()).touch(key, { expectedSha256: sha256 }), refusesChangedBytes);
		await assert.rejects(store.touch(key, { expectedSha256: sha256 }), refusesChangedBytes);
	});
});
