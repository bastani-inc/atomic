import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

/** Writes to files whose path contains `fullDisk.marker` fail as on a full disk while `fullDisk.on` is set. */
const fullDisk = vi.hoisted(() => ({ on: false, marker: "" }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const noSpace = (syscall: string) =>
		Object.assign(new Error(`ENOSPC: no space left on device, ${syscall}`), {
			code: "ENOSPC",
			errno: -28,
			syscall,
		});
	const open = (async (...args: Parameters<typeof actual.open>) => {
		const handle = await actual.open(...args);
		if (!fullDisk.on || !String(args[0]).includes(fullDisk.marker)) return handle;
		return new Proxy(handle, {
			get(target, property, receiver) {
				if (property === "write") return async () => Promise.reject(noSpace("write"));
				const value = Reflect.get(target, property, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	}) as typeof actual.open;
	return { ...actual, default: { ...actual, open }, open };
});

const { openSnapshotObjectStore, sha256Bytes, SnapshotStoreError } = await import(
	"../../packages/coding-agent/src/core/snapshot-storage/index.js"
);
const { toSnapshotError } = await import("../../packages/coding-agent/src/core/snapshots/types.js");
const { probeSnapshotStorage } = await import("../../packages/coding-agent/src/core/snapshot-storage/verify.js");

describe("a full disk under file:// snapshot storage", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-store-full-"));
	});

	afterEach(async () => {
		fullDisk.on = false;
		await rm(tempDir, { recursive: true, force: true });
	});

	it("is reported as no-space, naming the storage and how to reclaim a stopped save's chunks", async () => {
		const storeDir = join(tempDir, "store");
		const store = await openSnapshotObjectStore({ url: pathToFileURL(storeDir).href });
		fullDisk.marker = storeDir;
		fullDisk.on = true;
		const bytes = new TextEncoder().encode("chunk");
		const failure = await store
			.putIfAbsent("data/sha256/ab/x", bytes, { sha256: sha256Bytes(bytes), size: bytes.byteLength })
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		await store.close();
		assert.ok(failure instanceof SnapshotStoreError, String(failure));
		assert.equal(failure.code, "no-space");
		assert.equal(failure.retryable, false);
		assert.equal(
			failure.summary,
			`The disk that holds snapshot storage ${pathToFileURL(storeDir).href} is full (ENOSPC), so nothing was saved`,
		);
		assert.equal(
			failure.hint,
			"Free space on that disk, then save again. A save that stopped partway leaves the chunks it already stored; " +
				"`atomic snapshots cleanup` deletes them once they are older than its grace period (1 hour by default), or right " +
				"away with `atomic snapshots cleanup --grace 0 --no-active-writers` while nothing else saves to this storage.",
		);

		const mapped = toSnapshotError(failure);
		assert.equal(mapped.code, "no-space");
		assert.equal(mapped.message, failure.message);
	});

	it("checking storage on a full disk reports it as no-space with the store's own message", async () => {
		const storeDir = join(tempDir, "store");
		const store = await openSnapshotObjectStore({ url: pathToFileURL(storeDir).href });
		fullDisk.marker = storeDir;
		fullDisk.on = true;
		const probe = await probeSnapshotStorage(store);
		fullDisk.on = false;
		await store.close();
		assert.equal(probe.ok, false);
		assert.equal(probe.canWrite, false);
		assert.equal(probe.canRead, false);
		assert.equal(probe.errorCode, "no-space");
		assert.equal(
			probe.message,
			`The disk that holds snapshot storage ${pathToFileURL(storeDir).href} is full (ENOSPC), so nothing was saved (no-space). ` +
				"Free space on that disk, then save again. A save that stopped partway leaves the chunks it already stored; " +
				"`atomic snapshots cleanup` deletes them once they are older than its grace period (1 hour by default), or right " +
				"away with `atomic snapshots cleanup --grace 0 --no-active-writers` while nothing else saves to this storage.",
		);
	});

	it("a full disk anywhere else names the file Atomic was writing", () => {
		const native = Object.assign(
			new Error("ENOSPC: no space left on device, mkdtemp '/images/wt-1/.atomic-save-tmp/x'"),
			{
				code: "ENOSPC",
				path: "/images/wt-1/.atomic-save-tmp/x",
			},
		);
		const mapped = toSnapshotError(native);
		assert.equal(mapped.code, "no-space");
		assert.equal(
			mapped.message,
			`There's no space left on the disk that holds "/images/wt-1/.atomic-save-tmp/x" (ENOSPC), so nothing was saved. Free space on that disk and try again.`,
		);
	});
});
