import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, test } from "vitest";
import {
	assertSnapshotEncryptionKey,
	EncryptedSnapshotObjectStore,
	loadSnapshotEncryptionKey,
	SNAPSHOT_ENCRYPTION_KEY_ENV,
} from "../../packages/coding-agent/src/core/snapshot-storage/encryption.js";
import { SnapshotConfigError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { openSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/registry.js";
import { sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import {
	dataObjectKey,
	type SnapshotEncryptionOptions,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

let tempDir: string;

beforeEach(async () => {
	tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-enc-settings-"));
});

afterEach(async () => {
	await rm(tempDir, { recursive: true, force: true });
});

interface Refusal {
	readonly field: string;
	readonly summary: string;
	readonly hint: string;
}

async function refusalOf(encryption: unknown): Promise<Refusal> {
	const opening = openSnapshotObjectStore({
		url: pathToFileURL(join(tempDir, "store")).toString(),
		encryption: encryption as SnapshotEncryptionOptions,
		env: {},
	});
	let caught: unknown;
	try {
		await opening;
	} catch (error) {
		caught = error;
	}
	assert.ok(caught instanceof SnapshotConfigError, `expected a SnapshotConfigError, got ${String(caught)}`);
	assert.equal(caught.code, "invalid-setting");
	assert.equal(caught.source, "sdk");
	return { field: caught.field, summary: caught.summary, hint: caught.hint };
}

const MODE_HINT =
	'Set snapshots.encryption.mode to "aes-256-gcm" for client-side encryption, or "sse" for the store\'s own.';

describe("snapshot encryption options that would open a store without the encryption they ask for are refused", () => {
	test("encryption that is not an object is refused and says the two shapes it takes", async () => {
		assert.deepEqual(await refusalOf("aes-256-gcm"), {
			field: "snapshots.encryption",
			summary: "snapshots.encryption must be an object",
			hint: 'Pass { mode: "aes-256-gcm", key } or { mode: "sse" }, or leave snapshots.encryption out.',
		});
	});

	test("encryption without a mode is refused and says so", async () => {
		assert.deepEqual(await refusalOf({ key: randomBytes(32) }), {
			field: "snapshots.encryption.mode",
			summary: "snapshots.encryption is set without a mode",
			hint: MODE_HINT,
		});
	});

	test("an unknown mode is refused and named", async () => {
		assert.deepEqual(await refusalOf({ mode: "aes-128" }), {
			field: "snapshots.encryption.mode",
			summary: 'Invalid snapshots.encryption.mode "aes-128"',
			hint: MODE_HINT,
		});
	});

	test("a key or key file next to the store's own encryption is refused, since it would not be used", async () => {
		const expected = {
			field: "snapshots.encryption.mode",
			summary: 'An encryption key is set, but snapshots.encryption.mode is "sse", so it would not be used',
			hint: 'Set snapshots.encryption.mode to "aes-256-gcm" to encrypt with that key, or remove the key.',
		};
		assert.deepEqual(await refusalOf({ mode: "sse", key: randomBytes(32) }), expected);
		assert.deepEqual(await refusalOf({ mode: "sse", keyFile: join(tempDir, "key") }), expected);
	});

	test("the store's own encryption without a key opens the store", async () => {
		const store = await openSnapshotObjectStore({
			url: pathToFileURL(join(tempDir, "store")).toString(),
			encryption: { mode: "sse" },
			env: {},
		});
		assert.equal(store.storageType, "local");
	});
});

describe("client-side encryption covers snapshot content and leaves bookkeeping readable", () => {
	const ENVELOPE = "ATENC2";

	/** The first bytes stored for `key`, under the name the encrypted store keeps it by. */
	async function storedFirstBytes(key: string, payload = new TextEncoder().encode(`{"payload":"${key}"}`)) {
		const origin = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const encrypted = new EncryptedSnapshotObjectStore(origin, new Uint8Array(randomBytes(32)));
		await encrypted.putIfAbsent(key, payload, { sha256: sha256Bytes(payload), size: payload.byteLength });
		const raw = await origin.get(encrypted.storedObjectKey(key), { expectedSha256: null });
		assert.ok(raw, `${key} was stored`);
		return new TextDecoder().decode(raw.subarray(0, 6));
	}

	test("a data object is stored encrypted", async () => {
		const payload = new TextEncoder().encode('{"payload":"data"}');
		assert.equal(await storedFirstBytes(dataObjectKey(sha256Bytes(payload)), payload), ENVELOPE);
	});

	for (const key of ["manifests/snap-1", "bases/base-1.json"]) {
		test(`${key} is stored encrypted`, async () => {
			assert.equal(await storedFirstBytes(key), ENVELOPE);
		});
	}

	for (const key of ["bases/base-1.lock", "refs/chain.json", "manifest-index"]) {
		test(`${key} is stored as written`, async () => {
			assert.equal(await storedFirstBytes(key), '{"payl');
		});
	}
});

describe("snapshot encryption key decoding", () => {
	test("accepts 32-byte raw, hex, padded base64, and unpadded base64 keys and refuses malformed inputs", async () => {
		const key = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
		const hex = Buffer.from(key).toString("hex");
		const padded = Buffer.from(key).toString("base64");
		const unpadded = padded.slice(0, -1);

		assert.doesNotThrow(() => assertSnapshotEncryptionKey(key, "sdk", "snapshots.encryption.key"));
		assert.doesNotThrow(() => assertSnapshotEncryptionKey(`  ${hex}  `, "env", SNAPSHOT_ENCRYPTION_KEY_ENV));
		assert.doesNotThrow(() => assertSnapshotEncryptionKey(padded, "env", SNAPSHOT_ENCRYPTION_KEY_ENV));
		assert.doesNotThrow(() => assertSnapshotEncryptionKey(unpadded, "env", SNAPSHOT_ENCRYPTION_KEY_ENV));
		assert.doesNotThrow(() => assertSnapshotEncryptionKey(`${unpadded}===`, "env", SNAPSHOT_ENCRYPTION_KEY_ENV));
		assert.deepEqual(
			await loadSnapshotEncryptionKey({ mode: "aes-256-gcm" }, { [SNAPSHOT_ENCRYPTION_KEY_ENV]: unpadded }),
			key,
		);

		const nonCanonicalLastChar = `${unpadded.slice(0, -1)}B=`;
		for (const bad of ["", "not-a-key", hex.slice(0, 62), `${padded}x`, nonCanonicalLastChar, `${unpadded}=x`]) {
			assert.throws(
				() => assertSnapshotEncryptionKey(bad, "env", SNAPSHOT_ENCRYPTION_KEY_ENV),
				(err: unknown) => err instanceof SnapshotConfigError && err.code === "invalid-setting",
				`expected refusal for ${JSON.stringify(bad)}`,
			);
		}
	});

	test("refuses crafted base64 keys with long '=' runs in linear time", () => {
		const adversarial = `${"A".repeat(43)}${"=".repeat(80_000)}x`;
		const start = performance.now();
		assert.throws(
			() => assertSnapshotEncryptionKey(adversarial, "env", SNAPSHOT_ENCRYPTION_KEY_ENV),
			(err: unknown) => err instanceof SnapshotConfigError && err.code === "invalid-setting",
		);
		const elapsedMs = performance.now() - start;
		assert.ok(elapsedMs < 250, `Expected linear-time key validation, took ${elapsedMs.toFixed(1)} ms`);
	});
});
