import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "vitest";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";
import {
	type RawSnapshotSettingsInput,
	resolveSnapshotStorageConfig,
	type SnapshotConfigResolutionInput,
} from "../../packages/coding-agent/src/core/snapshot-storage/config.js";
import { SnapshotConfigError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";

const DOCS = "https://docs.bastani.ai/worktree-snapshots/cloud-storage";

/** Each layer that carries a snapshots object, with how to put `snapshots` into it. */
const OBJECT_LAYERS: readonly {
	readonly source: "global" | "project" | "cli" | "sdk" | "rpc";
	readonly input: (snapshots: RawSnapshotSettingsInput) => SnapshotConfigResolutionInput;
}[] = [
	{ source: "global", input: (snapshots) => ({ globalSettings: snapshots, env: {} }) },
	{ source: "project", input: (snapshots) => ({ projectSettings: snapshots, projectTrusted: true, env: {} }) },
	{ source: "cli", input: (snapshots) => ({ cli: snapshots, env: {} }) },
	{ source: "sdk", input: (snapshots) => ({ sdk: snapshots, env: {} }) },
	{ source: "rpc", input: (snapshots) => ({ rpc: snapshots, env: {} }) },
];

describe("the mount helper's image and slot folders", () => {
	it("are unset when a layer gives an empty or blank folder, and resolve against the working folder otherwise", () => {
		const cwd = resolve("/", "work", "repo");
		for (const layer of OBJECT_LAYERS) {
			for (const blank of ["", "   ", "\t"]) {
				const config = resolveSnapshotStorageConfig({
					...layer.input({ mountHelperImageDir: blank, mountHelperSlotDir: blank }),
					cwd,
				});
				assert.equal(
					config.mountHelperImageDir,
					undefined,
					`${layer.source} image folder ${JSON.stringify(blank)}`,
				);
				assert.equal(config.mountHelperSlotDir, undefined, `${layer.source} slot folder ${JSON.stringify(blank)}`);
			}

			const config = resolveSnapshotStorageConfig({
				...layer.input({ mountHelperImageDir: "helper/images", mountHelperSlotDir: "helper/slots" }),
				cwd,
			});
			assert.equal(config.mountHelperImageDir, resolve("/", "work", "repo", "helper", "images"), layer.source);
			assert.equal(config.mountHelperSlotDir, resolve("/", "work", "repo", "helper", "slots"), layer.source);
		}
	});
});

describe("a client-side encryption key given as bytes", () => {
	it("is accepted as 32 bytes, or as the hex or base64 text of a 32-byte key", () => {
		const objectLayers = OBJECT_LAYERS.filter((layer) => layer.source !== "global" && layer.source !== "project");
		const raw = Buffer.alloc(32, 7);
		const keys = [
			new Uint8Array(raw),
			new TextEncoder().encode(raw.toString("base64")),
			new TextEncoder().encode(` ${raw.toString("hex")}\n`),
		];
		for (const layer of objectLayers) {
			for (const key of keys) {
				const config = resolveSnapshotStorageConfig(layer.input({ encryption: { mode: "aes-256-gcm", key } }));
				assert.equal(config.encryption?.mode, "aes-256-gcm", `${layer.source}: ${key.byteLength}-byte key`);
			}
		}
	});

	it("is refused when it is neither 32 bytes nor the text of a 32-byte key, naming snapshots.encryption.key and the layer that set it", () => {
		const objectLayers = OBJECT_LAYERS.filter((layer) => layer.source !== "global" && layer.source !== "project");
		for (const layer of objectLayers) {
			for (const key of [new Uint8Array(16).fill(7), new Uint8Array(33).fill(7), new Uint8Array(0)]) {
				let refusal: SnapshotConfigError | undefined;
				try {
					resolveSnapshotStorageConfig(layer.input({ encryption: { mode: "aes-256-gcm", key } }));
				} catch (error) {
					assert.ok(error instanceof SnapshotConfigError, `expected a SnapshotConfigError, got ${String(error)}`);
					refusal = error;
				}
				assert.ok(refusal !== undefined, `${layer.source}: a ${key.byteLength}-byte key was accepted`);
				assert.deepEqual(
					{
						code: refusal.code,
						source: refusal.source,
						field: refusal.field,
						summary: refusal.summary,
						hint: refusal.hint,
					},
					{
						code: "invalid-setting",
						source: layer.source,
						field: "snapshots.encryption.key",
						summary: "Snapshot client-side encryption key must decode to exactly 32 bytes (256 bits)",
						hint: `Use the key this storage was encrypted with, as 32 bytes, 64 hex digits or base64 (for new storage, make one with \`openssl rand -base64 32\`): pass it as snapshots.encryption.key. See ${DOCS}`,
					},
					`${layer.source}: ${key.byteLength}-byte key`,
				);
			}
		}
	});
});

describe("ATOMIC_SNAPSHOTS_ENCRYPTION_KEY", () => {
	it("leaves client-side encryption off when it is empty or blank, and turns it on when it holds a key", () => {
		for (const blank of ["", "   ", "\n", " \t "]) {
			const config = resolveSnapshotStorageConfig({ env: { ATOMIC_SNAPSHOTS_ENCRYPTION_KEY: blank } });
			assert.equal(config.encryption, undefined, JSON.stringify(blank));
		}

		const key = Buffer.alloc(32, 7).toString("base64");
		const config = resolveSnapshotStorageConfig({ env: { ATOMIC_SNAPSHOTS_ENCRYPTION_KEY: `  ${key}\n` } });
		assert.deepEqual(config.encryption, { mode: "aes-256-gcm" });
	});
});

describe("the snapshot settings SettingsManager.getSnapshotStorageConfig returns", () => {
	it("carry a storageError only when the storage setting can't be used", () => {
		const usable = SettingsManager.inMemory({}).getSnapshotStorageConfig({ env: {} });
		assert.equal(Object.hasOwn(usable, "storageError"), false);

		const unusable = SettingsManager.inMemory({
			snapshots: { storage: "not a storage url" },
		}).getSnapshotStorageConfig({
			env: {},
		});
		assert.equal(Object.hasOwn(unusable, "storageError"), true);
		assert.equal(unusable.storageError?.code, "bad-storage-url");
		assert.equal(unusable.storageError?.field, "snapshots.storage");
	});
});
