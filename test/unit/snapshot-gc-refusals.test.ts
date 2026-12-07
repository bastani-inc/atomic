import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	collectSnapshotStoreGarbage,
	type SnapshotObjectStore,
	SnapshotStoreError,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { dataObjectKey } from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function newStore(): LocalSnapshotObjectStore {
	const root = mkdtempSync(join(tmpdir(), "atomic-gc-refusals-"));
	tempDirs.push(root);
	return new LocalSnapshotObjectStore(join(root, "store"));
}

async function put(store: LocalSnapshotObjectStore, key: string, text: string): Promise<string> {
	const bytes = new TextEncoder().encode(text);
	const sha256 = sha256Bytes(bytes);
	await store.putIfAbsent(key, bytes, { sha256, size: bytes.byteLength });
	return sha256;
}

/** What a collection that refused tells a person: its code, the object, what is wrong and what it did. */
interface Refusal {
	readonly code: string;
	readonly key: string | undefined;
	readonly operation: string | undefined;
	readonly summary: string;
	readonly hint: string;
	readonly retryable: boolean;
	readonly message: string;
}

/** `store`, except that reading `key` finds nothing, as when the object is deleted between the listing and the read. */
function vanishingOnRead(store: LocalSnapshotObjectStore, key: string): SnapshotObjectStore {
	return new Proxy(store, {
		get(target, prop) {
			if (prop === "get") {
				return async (read: string, options?: Parameters<SnapshotObjectStore["get"]>[1]) =>
					read === key ? undefined : await target.get(read, options);
			}
			const value = Reflect.get(target, prop, target) as unknown;
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

async function refusalOf(store: SnapshotObjectStore): Promise<Refusal> {
	try {
		await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true });
	} catch (error) {
		assert.ok(error instanceof SnapshotStoreError, String(error));
		return {
			code: error.code,
			key: error.key,
			operation: error.operation,
			summary: error.summary,
			hint: error.hint,
			retryable: error.retryable,
			message: error.message,
		};
	}
	assert.fail("expected the collection to refuse");
}

function refusal(key: string, operation: string, summary: string, hint: string): Refusal {
	return {
		code: "corrupt",
		key,
		operation,
		summary,
		hint,
		retryable: false,
		message: `${summary} (corrupt). ${hint}`,
	};
}

const BASE_HINT = "Aborted garbage collection so the objects a prepared base needs are never deleted.";
const HEAD_HINT = "Aborting garbage collection so blobs reachable from this chain head are preserved.";
const MANIFEST_HINT =
	"Nothing was deleted, because the collector can't tell which objects that snapshot still needs. Restore the manifest, or remove the chain head that names it if that snapshot is lost.";
const HASH = "a".repeat(64);

describe("garbage collection refuses to delete anything when a record it relies on is unreadable", () => {
	test("a prepared base record that isn't JSON, isn't an object, or doesn't name its compact object by hash", async () => {
		const key = "bases/base-1.json";
		const cases: readonly (readonly [string, string])[] = [
			["{not json", `Prepared base record "${key}" is not valid JSON`],
			["null", `Prepared base record "${key}" must be a JSON object`],
			["7", `Prepared base record "${key}" must be a JSON object`],
			[
				JSON.stringify({ compactKey: dataObjectKey(HASH) }),
				`Prepared base record "${key}" does not name its compact object as data/sha256/<compactSha256>`,
			],
			[
				JSON.stringify({ compactSha256: HASH, compactKey: 5 }),
				`Prepared base record "${key}" does not name its compact object as data/sha256/<compactSha256>`,
			],
		];
		for (const [text, summary] of cases) {
			const store = newStore();
			await put(store, key, text);
			assert.deepEqual(await refusalOf(store), refusal(key, "parseBaseRecord", summary, BASE_HINT), text);
		}
	});

	test("a chain head that isn't JSON, or doesn't name a valid manifest of a generation of at least 1", async () => {
		const key = "heads/chain-1.json";
		const valid = {
			snapshotId: "snap-1",
			manifestKey: "manifests/snap-1.json",
			manifestSha256: HASH,
			generation: 1,
		};
		const unreadable = `Chain head "${key}" is unreadable during garbage collection`;
		const notValid = `Chain head "${key}" does not name a valid snapshot manifest`;
		const cases: readonly (readonly [string, string])[] = [
			["{not json", unreadable],
			["null", notValid],
			[JSON.stringify({ ...valid, snapshotId: 7 }), notValid],
			[JSON.stringify({ ...valid, snapshotId: "../escape" }), notValid],
			[JSON.stringify({ ...valid, manifestKey: "manifests/other.json" }), notValid],
			[JSON.stringify({ ...valid, manifestSha256: 7 }), notValid],
			[JSON.stringify({ ...valid, manifestSha256: "not-hex" }), notValid],
			[JSON.stringify({ ...valid, generation: "1" }), notValid],
			[JSON.stringify({ ...valid, generation: 1.5 }), notValid],
			[JSON.stringify({ ...valid, generation: 0 }), notValid],
		];
		for (const [text, summary] of cases) {
			const store = newStore();
			await put(store, key, text);
			assert.deepEqual(await refusalOf(store), refusal(key, "collectGarbage", summary, HEAD_HINT), text);
		}
	});

	test("a manifest a chain head names that is missing, changed, of another chain or of another generation", async () => {
		const headKey = "heads/chain-1.json";
		const manifestKey = "manifests/snap-1.json";
		const namedBy = `Snapshot manifest "${manifestKey}", named by chain head "${headKey}", `;
		const head = (manifestSha256: string, generation = 1) =>
			JSON.stringify({ snapshotId: "snap-1", manifestKey, manifestSha256, generation });

		const missing = newStore();
		await put(missing, headKey, head(HASH));
		assert.deepEqual(
			await refusalOf(missing),
			refusal(manifestKey, "collectGarbage", `${namedBy}is missing`, MANIFEST_HINT),
		);

		const changed = newStore();
		await put(changed, manifestKey, JSON.stringify({ version: 3, chain: "chain-1", generation: 1 }));
		await put(changed, headKey, head(HASH));
		assert.deepEqual(
			await refusalOf(changed),
			refusal(manifestKey, "collectGarbage", `${namedBy}does not match the SHA-256 recorded for it`, MANIFEST_HINT),
		);

		const otherChain = newStore();
		const otherChainSha = await put(
			otherChain,
			manifestKey,
			JSON.stringify({ version: 3, chain: "chain-2", generation: 1 }),
		);
		await put(otherChain, headKey, head(otherChainSha));
		assert.deepEqual(
			await refusalOf(otherChain),
			refusal(
				manifestKey,
				"collectGarbage",
				`${namedBy}belongs to chain "chain-2" instead of "chain-1"`,
				MANIFEST_HINT,
			),
		);

		const otherGeneration = newStore();
		const otherGenerationSha = await put(
			otherGeneration,
			manifestKey,
			JSON.stringify({ version: 3, chain: "chain-1", generation: 2 }),
		);
		await put(otherGeneration, headKey, head(otherGenerationSha));
		assert.deepEqual(
			await refusalOf(otherGeneration),
			refusal(manifestKey, "collectGarbage", `${namedBy}has generation 2 instead of 1`, MANIFEST_HINT),
		);
	});

	test("a manifest that names no chain, or one of an older format whose generation differs, is read and its data kept", async () => {
		const headKey = "heads/chain-1.json";
		const manifestKey = "manifests/snap-1.json";
		for (const manifest of [
			{ version: 3, generation: 1 },
			{ version: 3, chain: "", generation: 1 },
			{ version: 3, chain: 5, generation: 1 },
			{ version: 2, chain: "chain-1", generation: 7 },
		]) {
			const store = newStore();
			const kept = new TextEncoder().encode("data the snapshot needs");
			const keptSha = sha256Bytes(kept);
			await store.putIfAbsent(dataObjectKey(keptSha), kept, { sha256: keptSha, size: kept.byteLength });
			const unused = new TextEncoder().encode("data nothing names");
			const unusedSha = sha256Bytes(unused);
			await store.putIfAbsent(dataObjectKey(unusedSha), unused, { sha256: unusedSha, size: unused.byteLength });
			const manifestSha256 = await put(store, manifestKey, JSON.stringify({ ...manifest, blobs: [keptSha] }));
			await put(
				store,
				headKey,
				JSON.stringify({ snapshotId: "snap-1", manifestKey, manifestSha256, generation: 1 }),
			);

			await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true });
			assert.ok(await store.head(dataObjectKey(keptSha)), JSON.stringify(manifest));
			assert.equal(await store.head(dataObjectKey(unusedSha)), undefined, JSON.stringify(manifest));
		}
	});

	test("a prepared base record or chain head that disappears between the listing and the read", async () => {
		const baseKey = "bases/base-1.json";
		const bases = newStore();
		await put(bases, baseKey, JSON.stringify({ compactKey: dataObjectKey(HASH), compactSha256: HASH }));
		assert.deepEqual(
			await refusalOf(vanishingOnRead(bases, baseKey)),
			refusal(
				baseKey,
				"collectGarbage",
				`Prepared base record "${baseKey}" vanished during garbage collection`,
				HEAD_HINT,
			),
		);

		const headKey = "heads/chain-1.json";
		const heads = newStore();
		await put(heads, headKey, "{}");
		assert.deepEqual(
			await refusalOf(vanishingOnRead(heads, headKey)),
			refusal(headKey, "collectGarbage", `Chain head "${headKey}" vanished during garbage collection`, HEAD_HINT),
		);
	});
});
