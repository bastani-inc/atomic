/**
 * After a save writes its manifest, it re-stamps every object it named that is at least half the grace older than the
 * manifest on the store's clock, so a collector running meanwhile can't delete it. The manifest's time is the store
 * clock its upload reported, else the one a read of it reports, else its last-modified time. With none of those it
 * re-stamps every object.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { publishSnapshot } from "../../packages/coding-agent/src/core/snapshot-storage/gc.js";
import {
	LocalSnapshotObjectStore,
	type SnapshotObjectMeta,
	type SnapshotObjectStore,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

const dirs: string[] = [];

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const blob = (text: string) => {
	const source = new TextEncoder().encode(text);
	return { sha256: sha256Bytes(source), size: source.byteLength, source };
};

/**
 * A local store whose manifest upload reports `uploadClock` as the store clock (none when it is undefined), and whose
 * read of the manifest answers `manifestMeta`. It records the signal each read of the manifest was given.
 */
function storeAnsweringManifestReadWith(
	manifestMeta: (meta: SnapshotObjectMeta | undefined) => SnapshotObjectMeta | undefined,
	uploadClock?: Date,
) {
	const dir = mkdtempSync(join(tmpdir(), "atomic-gc-publish-clock-"));
	dirs.push(dir);
	const local = new LocalSnapshotObjectStore(join(dir, "store"));
	const manifestReadSignals: (AbortSignal | undefined)[] = [];
	const store = new Proxy(local, {
		get(target, property) {
			if (property === "putIfAbsent") {
				return async (...args: Parameters<SnapshotObjectStore["putIfAbsent"]>) => {
					const result = await target.putIfAbsent(...args);
					if (!args[0].startsWith("manifests/")) return result;
					const { storeNow: _storeNow, ...withoutClock } = result;
					return uploadClock === undefined ? withoutClock : { ...withoutClock, storeNow: uploadClock };
				};
			}
			if (property === "head") {
				return async (...args: Parameters<SnapshotObjectStore["head"]>) => {
					const meta = await target.head(...args);
					if (!args[0].startsWith("manifests/")) return meta;
					manifestReadSignals.push(args[1]?.signal);
					return manifestMeta(meta);
				};
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as SnapshotObjectStore;
	return { store, manifestReadSignals };
}

const publish = (store: SnapshotObjectStore, signal?: AbortSignal) =>
	publishSnapshot(store, {
		snapshotId: "s1",
		blobs: [blob("one"), blob("two")],
		manifestBytes: new TextEncoder().encode(JSON.stringify({ version: 3, snapshotId: "s1" })),
		...(signal !== undefined ? { signal } : {}),
	});

describe("a save's grace", () => {
	test("must be a whole number of seconds, and the refusal names the value", async () => {
		const { store } = storeAnsweringManifestReadWith((meta) => meta);
		await assert.rejects(
			publishSnapshot(store, { snapshotId: "s1", blobs: [], manifestBytes: new Uint8Array(), graceSeconds: 1.5 }),
			(error: unknown) =>
				error instanceof Error &&
				(error as { summary?: string }).summary === "Invalid graceSeconds value 1.5" &&
				(error as { operation?: string }).operation === "publishSnapshot",
		);
	});
});

describe("the manifest time a save re-stamps against", () => {
	test("is the store clock the manifest's upload reported, before what a read of the manifest reports", async () => {
		const later = new Date(Date.now() + 2 * 3600_000);
		const { store } = storeAnsweringManifestReadWith(
			(meta) => (meta === undefined ? undefined : { key: meta.key, size: meta.size, lastModified: new Date() }),
			later,
		);
		assert.equal((await publish(store)).restampedBlobs, 2);
	});

	test("is the store clock a read of the manifest reports, before its last-modified time", async () => {
		const later = new Date(Date.now() + 2 * 3600_000);
		const { store, manifestReadSignals } = storeAnsweringManifestReadWith((meta) =>
			meta === undefined ? undefined : { ...meta, storeNow: later, lastModified: new Date(Date.now() - 3600_000) },
		);
		const signal = new AbortController().signal;
		const result = await publish(store, signal);
		assert.equal(result.restampedBlobs, 2);
		assert.deepEqual(manifestReadSignals, [signal]);
	});

	test("is the manifest's last-modified time when the store reports no clock", async () => {
		const { store } = storeAnsweringManifestReadWith((meta) =>
			meta === undefined
				? undefined
				: { key: meta.key, size: meta.size, lastModified: new Date(Date.now() + 1_000) },
		);
		assert.equal((await publish(store)).restampedBlobs, 0);
	});

	test("is unknown, so every object is re-stamped, when the manifest can't be read or its time is at or before 1970", async () => {
		for (const answer of [
			() => undefined,
			(meta: SnapshotObjectMeta | undefined) =>
				meta === undefined ? undefined : { key: meta.key, size: meta.size, lastModified: new Date(0) },
		]) {
			const { store } = storeAnsweringManifestReadWith(answer);
			assert.equal((await publish(store)).restampedBlobs, 2);
		}
	});
});

describe("the chain head a save writes", () => {
	const chain = { chainId: "c1", writerId: "w1", baseFingerprint: "f".repeat(64), expectedHeadGeneration: 0 };

	test("is stamped with the manifest's time on the store clock when the save gives no time", async () => {
		const later = new Date(Date.now() + 2 * 3600_000);
		const { store } = storeAnsweringManifestReadWith((meta) => meta, later);
		await publishSnapshot(store, {
			snapshotId: "s1",
			blobs: [blob("one")],
			manifestBytes: new TextEncoder().encode(JSON.stringify({ version: 3, snapshotId: "s1" })),
			chain,
		});
		assert.equal((await store.getHead("c1"))?.head.updatedAt, later.toISOString());
	});

	test("keeps the time the save gives", async () => {
		const { store } = storeAnsweringManifestReadWith((meta) => meta, new Date(Date.now() + 2 * 3600_000));
		await publishSnapshot(store, {
			snapshotId: "s1",
			blobs: [blob("one")],
			manifestBytes: new TextEncoder().encode(JSON.stringify({ version: 3, snapshotId: "s1" })),
			chain: { ...chain, updatedAt: "2026-12-06T12:00:00.000Z" },
		});
		assert.equal((await store.getHead("c1"))?.head.updatedAt, "2026-12-06T12:00:00.000Z");
	});
});
