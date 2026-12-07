import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { describe, it } from "vitest";
import {
	formatSnapshotSettingSource,
	parseAllowedSettingsSources,
	type RawSnapshotSettingsInput,
	resolveSnapshotStorageConfig,
	resolveSnapshotsOnRequest,
	type SnapshotConfigResolutionInput,
	snapshotStorageError,
	toOpenSnapshotBaseStoreOptions,
	toOpenSnapshotObjectStoreOptions,
} from "../../packages/coding-agent/src/core/snapshot-storage/config.js";
import { SnapshotConfigError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";

const DOCS = "https://docs.bastani.ai/worktree-snapshots/cloud-storage";
const STORAGE = "az://acct/container/snapshot-settings-refusals";
const BASE_STORAGE = "az://acct/container/snapshot-settings-refusals-bases";
const KEY_32 = Buffer.alloc(32, 7).toString("base64");

/** A path from the root of the current drive, absolute on every platform (`/creds/x` here, `C:\creds\x` on Windows). */
const absolute = (...parts: string[]): string => resolve("/", ...parts);

/** The parts of a settings refusal a person reads. */
interface Refusal {
	readonly code: string;
	readonly source: string;
	readonly field: string;
	readonly summary: string;
	readonly hint: string;
	readonly message: string;
}

function refusalOf(run: () => unknown): Refusal {
	try {
		run();
	} catch (error) {
		assert.ok(error instanceof SnapshotConfigError, `expected a SnapshotConfigError, got ${String(error)}`);
		return {
			code: error.code,
			source: error.source,
			field: error.field,
			summary: error.summary,
			hint: error.hint,
			message: error.message,
		};
	}
	assert.fail("expected the settings to be refused");
}

function expected(code: string, source: string, field: string, summary: string, hint: string): Refusal {
	return { code, source, field, summary, hint, message: `${summary} (${code}). ${hint}` };
}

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

describe("snapshot settings refuse each invalid value with the setting, its source and the fix", () => {
	it("refuses an on value that isn't true or false, naming the layer that set it", () => {
		for (const layer of OBJECT_LAYERS) {
			assert.deepEqual(
				refusalOf(() => resolveSnapshotStorageConfig(layer.input({ on: "yes" as unknown as boolean }))),
				expected(
					"invalid-setting",
					layer.source,
					"snapshots.on",
					'Invalid snapshots.on value "yes"',
					"Set snapshots.on to true or false.",
				),
				layer.source,
			);
		}
	});

	it("refuses a storage or base storage that isn't a string, naming the layer that set it", () => {
		for (const layer of OBJECT_LAYERS) {
			const storageNumber = resolveSnapshotStorageConfig(layer.input({ storage: 42 as unknown as string }), {
				requireStorageWhenEnabled: false,
			});
			assert.ok(storageNumber.storageError !== undefined, layer.source);
			assert.deepEqual(
				{
					code: storageNumber.storageError.code,
					source: storageNumber.storageError.source,
					field: storageNumber.storageError.field,
					summary: storageNumber.storageError.summary,
					hint: storageNumber.storageError.hint,
					message: storageNumber.storageError.message,
				},
				expected(
					"bad-storage-url",
					layer.source,
					"snapshots.storage",
					"snapshots.storage must be a URL string",
					`Set snapshots.storage to an az://, s3://, gs://, or file:// URL. See ${DOCS}`,
				),
				layer.source,
			);
			assert.equal(storageNumber.storage, undefined);
			assert.equal(storageNumber.active, false);

			assert.deepEqual(
				refusalOf(() => resolveSnapshotStorageConfig(layer.input({ baseStorage: 42 as unknown as string }))),
				expected(
					"bad-storage-url",
					layer.source,
					"snapshots.baseStorage",
					"snapshots.baseStorage must be a URL string",
					`Set snapshots.baseStorage to an az://, s3://, gs://, or file:// URL. See ${DOCS}`,
				),
				layer.source,
			);
		}
	});

	it("refuses a base storage that isn't a storage URL with the URL's own error and the layer that set it", () => {
		for (const layer of OBJECT_LAYERS) {
			const refusal = refusalOf(() =>
				resolveSnapshotStorageConfig(layer.input({ baseStorage: "ftp://example.com/bases" })),
			);
			assert.equal(refusal.code, "bad-storage-url", layer.source);
			assert.equal(refusal.source, layer.source);
			assert.equal(refusal.field, "snapshots.baseStorage");
		}
		const fromEnv = refusalOf(() =>
			resolveSnapshotStorageConfig({ env: { ATOMIC_SNAPSHOTS_BASE_STORAGE: "ftp://example.com/bases" } }),
		);
		assert.deepEqual(
			[fromEnv.code, fromEnv.source, fromEnv.field],
			["bad-storage-url", "env", "snapshots.baseStorage"],
		);
	});

	it("refuses an unknown engine, trimming what was set and naming the layer", () => {
		for (const layer of OBJECT_LAYERS) {
			assert.deepEqual(
				refusalOf(() => resolveSnapshotStorageConfig(layer.input({ engine: " fast " }))),
				expected(
					"invalid-setting",
					layer.source,
					"snapshots.engine",
					'Invalid snapshots.engine value "fast"',
					"Set snapshots.engine to one of: auto, metadata-only, or content.",
				),
				layer.source,
			);
		}
		assert.deepEqual(
			refusalOf(() => resolveSnapshotStorageConfig({ env: { ATOMIC_SNAPSHOTS_ENGINE: "fast" } })),
			expected(
				"invalid-setting",
				"env",
				"snapshots.engine",
				'Invalid snapshots.engine value "fast"',
				"Set snapshots.engine to one of: auto, metadata-only, or content.",
			),
		);
		for (const engine of ["auto", "metadata-only", "content"] as const) {
			const resolved = resolveSnapshotStorageConfig({ cli: { engine: ` ${engine} ` }, env: {} });
			assert.equal(resolved.engine, engine);
			assert.equal(resolved.engineSource, "cli");
		}
	});

	it("refuses an image size below 16 MiB, above 1 TiB or not a whole number, naming the layer", () => {
		for (const layer of OBJECT_LAYERS) {
			assert.deepEqual(
				refusalOf(() => resolveSnapshotStorageConfig(layer.input({ imageSizeBytes: 16 * 1024 * 1024 - 1 }))),
				expected(
					"invalid-setting",
					layer.source,
					"snapshots.imageSizeBytes",
					'Invalid snapshots.imageSizeBytes value "16777215"',
					"snapshots.imageSizeBytes must be an integer >= 16777216.",
				),
				layer.source,
			);
			assert.deepEqual(
				refusalOf(() =>
					resolveSnapshotStorageConfig(layer.input({ imageSizeBytes: 1024 * 1024 * 1024 * 1024 + 4096 })),
				),
				expected(
					"invalid-setting",
					layer.source,
					"snapshots.imageSizeBytes",
					'Invalid snapshots.imageSizeBytes value "1099511631872"',
					"snapshots.imageSizeBytes must be at most 1 TiB (1099511627776 bytes).",
				),
				layer.source,
			);
		}
		const smallest = resolveSnapshotStorageConfig({ sdk: { imageSizeBytes: 16 * 1024 * 1024 }, env: {} });
		assert.deepEqual([smallest.imageSizeBytes, smallest.imageSizeBytesSource], [16777216, "sdk"]);
		const largest = resolveSnapshotStorageConfig({ sdk: { imageSizeBytes: 1024 * 1024 * 1024 * 1024 }, env: {} });
		assert.equal(largest.imageSizeBytes, 1099511627776);
	});

	it("refuses a diff limit below one byte, naming the layer", () => {
		for (const layer of OBJECT_LAYERS) {
			assert.deepEqual(
				refusalOf(() => resolveSnapshotStorageConfig(layer.input({ maxDiffBytes: 0 }))),
				expected(
					"invalid-setting",
					layer.source,
					"snapshots.maxDiffBytes",
					'Invalid snapshots.maxDiffBytes value "0"',
					"snapshots.maxDiffBytes must be an integer >= 1.",
				),
				layer.source,
			);
		}
		const one = resolveSnapshotStorageConfig({ rpc: { maxDiffBytes: 1 }, env: {} });
		assert.deepEqual([one.maxDiffBytes, one.maxDiffBytesSource], [1, "rpc"]);
	});

	it("refuses a chunk size that isn't a multiple of 4 KiB between 4 KiB and 64 MiB, naming the layer", () => {
		for (const layer of OBJECT_LAYERS) {
			assert.deepEqual(
				refusalOf(() => resolveSnapshotStorageConfig(layer.input({ chunkSizeBytes: 4095 }))),
				expected(
					"invalid-setting",
					layer.source,
					"snapshots.chunkSizeBytes",
					'Invalid snapshots.chunkSizeBytes value "4095"',
					"snapshots.chunkSizeBytes must be an integer >= 4096.",
				),
				layer.source,
			);
			for (const chunkSizeBytes of [4096 + 1, 64 * 1024 * 1024 + 4096]) {
				assert.deepEqual(
					refusalOf(() => resolveSnapshotStorageConfig(layer.input({ chunkSizeBytes }))),
					expected(
						"invalid-setting",
						layer.source,
						"snapshots.chunkSizeBytes",
						`Invalid snapshots.chunkSizeBytes value "${chunkSizeBytes}"`,
						"snapshots.chunkSizeBytes must be a multiple of 4096 bytes between 4096 and 67108864.",
					),
					`${layer.source} ${chunkSizeBytes}`,
				);
			}
		}
		for (const chunkSizeBytes of [4096, 64 * 1024 * 1024]) {
			const resolved = resolveSnapshotStorageConfig({ cli: { chunkSizeBytes }, env: {} });
			assert.deepEqual([resolved.chunkSizeBytes, resolved.chunkSizeBytesSource], [chunkSizeBytes, "cli"]);
		}
	});

	it("refuses a compression other than zstd or none, read case-insensitively, naming the layer", () => {
		for (const layer of OBJECT_LAYERS) {
			assert.deepEqual(
				refusalOf(() => resolveSnapshotStorageConfig(layer.input({ compression: " Gzip " }))),
				expected(
					"invalid-setting",
					layer.source,
					"snapshots.compression",
					'Invalid snapshots.compression value "gzip"',
					'Set snapshots.compression to "zstd" or "none".',
				),
				layer.source,
			);
		}
		const none = resolveSnapshotStorageConfig({ env: { ATOMIC_SNAPSHOTS_COMPRESSION: " NONE " } });
		assert.deepEqual([none.compression, none.compressionSource], ["none", "env"]);
	});

	it("refuses keeping fewer than one generation, naming the layer, and keeps every generation when unset", () => {
		for (const layer of OBJECT_LAYERS) {
			assert.deepEqual(
				refusalOf(() => resolveSnapshotStorageConfig(layer.input({ keepGenerations: 0 }))),
				expected(
					"invalid-setting",
					layer.source,
					"snapshots.keepGenerations",
					'Invalid snapshots.keepGenerations value "0"',
					"snapshots.keepGenerations must be an integer >= 1.",
				),
				layer.source,
			);
		}
		const kept = resolveSnapshotStorageConfig({
			projectSettings: { keepGenerations: 3 },
			projectTrusted: true,
			env: {},
		});
		assert.deepEqual([kept.keepGenerations, kept.keepGenerationsSource], [3, "project"]);
		const unset = resolveSnapshotStorageConfig({ env: {} });
		assert.equal("keepGenerations" in unset, false);
		assert.equal(unset.keepGenerationsSource, "default");
	});

	it("refuses a negative read-through cache size, naming the layer", () => {
		for (const layer of OBJECT_LAYERS) {
			assert.deepEqual(
				refusalOf(() => resolveSnapshotStorageConfig(layer.input({ cacheMaxBytes: -1 }))),
				expected(
					"invalid-setting",
					layer.source,
					"snapshots.cacheMaxBytes",
					'Invalid snapshots.cacheMaxBytes value "-1"',
					"snapshots.cacheMaxBytes must be an integer >= 0.",
				),
				layer.source,
			);
		}
		assert.equal(resolveSnapshotStorageConfig({ sdk: { cacheMaxBytes: 0 }, env: {} }).cacheMaxBytes, 0);
	});

	it("refuses an RPC, SDK or flag option named enabled, and names the field each surface spells", () => {
		const hint = "Use `on: true` to turn worktree snapshots on, or `on: false` to turn them off.";
		const summary = "The snapshots option `enabled` is named `on`";
		assert.deepEqual(
			refusalOf(() => resolveSnapshotStorageConfig({ rpc: { enabled: true }, env: {} })),
			expected("invalid-setting", "rpc", "set_snapshots.enabled", summary, hint),
		);
		assert.deepEqual(
			refusalOf(() => resolveSnapshotStorageConfig({ sdk: { enabled: false }, env: {} })),
			expected("invalid-setting", "sdk", "snapshots.enabled", summary, hint),
		);
		assert.deepEqual(
			refusalOf(() => resolveSnapshotStorageConfig({ cli: { enabled: true }, env: {} })),
			expected("invalid-setting", "cli", "snapshots.enabled", summary, hint),
		);
		const explicitUndefined = resolveSnapshotStorageConfig({ sdk: { enabled: undefined, on: false }, env: {} });
		assert.deepEqual([explicitUndefined.on, explicitUndefined.onSource], [false, "sdk"]);
	});

	it("ignores settings.json's 0.10 enabled switch, reports it per file, and still applies the rest of the file", () => {
		const resolved = resolveSnapshotStorageConfig({
			globalSettings: { enabled: true, engine: "content" },
			projectSettings: { enabled: false, compression: "none" },
			projectTrusted: true,
			env: {},
		});
		assert.equal(resolved.on, false);
		assert.equal(resolved.onSource, "default");
		assert.deepEqual([resolved.engine, resolved.engineSource], ["content", "global"]);
		assert.deepEqual([resolved.compression, resolved.compressionSource], ["none", "project"]);
		const legacy =
			"`snapshots.enabled` is the switch of Atomic 0.10's older snapshots and no longer turns snapshots on. To turn worktree snapshots on, run `atomic snapshots on --storage <url>` (it writes `snapshots.on` and removes this key); otherwise delete the key.";
		assert.deepEqual(resolved.removedSettings, [
			{ key: "snapshots.enabled", source: "global", message: legacy },
			{ key: "snapshots.enabled", source: "project", message: legacy },
		]);
	});

	it("uses a mount helper, base credential file and local folders only when they hold more than spaces", () => {
		const cwd = absolute("work", "folder");
		const blank = resolveSnapshotStorageConfig({
			cli: { mountHelper: "   ", baseCredentialFile: "  ", imageDir: " ", baseCacheDir: " ", cacheDir: " " },
			env: {},
			cwd,
			agentDir: "/agent",
		});
		assert.equal("mountHelper" in blank, false);
		assert.equal(blank.mountHelperSource, "cli");
		assert.equal("baseCredentialFile" in blank, false);
		assert.equal(blank.imageDir, join("/agent", "snapshot-images"));
		assert.equal(blank.baseCacheDir, join("/agent", "snapshot-bases"));
		assert.equal(blank.cacheDir, undefined);

		const set = resolveSnapshotStorageConfig({
			cli: { mountHelper: "  /usr/local/bin/mount-helper  ", baseCredentialFile: " base-cred.json " },
			env: {},
			cwd,
			agentDir: "/agent",
		});
		assert.equal(set.mountHelper, "/usr/local/bin/mount-helper");
		assert.equal(set.baseCredentialFile, join(cwd, "base-cred.json"));
		assert.equal(set.baseCredentialFileSource, "cli");
	});

	it("reports the type of the base storage it resolved", () => {
		const resolved = resolveSnapshotStorageConfig({ sdk: { baseStorage: BASE_STORAGE }, env: {} });
		assert.deepEqual(
			[resolved.baseStorage, resolved.baseStorageType, resolved.baseStorageSource],
			[BASE_STORAGE, "azure", "sdk"],
		);
		const unset = resolveSnapshotStorageConfig({ env: {} });
		assert.equal("baseStorage" in unset, false);
		assert.equal("baseStorageType" in unset, false);
	});
});

describe("snapshot encryption settings refuse anything that could save plaintext or use a key that can't load", () => {
	const objectLayers = OBJECT_LAYERS.filter((layer) => layer.source !== "global" && layer.source !== "project");
	const modeHint =
		'Set snapshots.encryption.mode to "aes-256-gcm" for client-side encryption, or "sse" for the store\'s own.';

	it("refuses encryption that isn't an object", () => {
		for (const layer of objectLayers) {
			for (const value of ["aes-256-gcm", null]) {
				assert.deepEqual(
					refusalOf(() =>
						resolveSnapshotStorageConfig(
							layer.input({ encryption: value as unknown as RawSnapshotSettingsInput["encryption"] }),
						),
					),
					expected(
						"invalid-setting",
						layer.source,
						"snapshots.encryption",
						"snapshots.encryption must be an object",
						'Set snapshots.encryption to { "mode": "aes-256-gcm", "keyFile": "<path>" } or { "mode": "sse" }.',
					),
					`${layer.source} ${String(value)}`,
				);
			}
		}
	});

	it("refuses encryption without a mode, and says so differently when a key or key file is set", () => {
		for (const layer of objectLayers) {
			const noMode = { keyFile: "/keys/snapshots.key" } as unknown as RawSnapshotSettingsInput["encryption"];
			assert.deepEqual(
				refusalOf(() => resolveSnapshotStorageConfig(layer.input({ encryption: noMode }))),
				expected(
					"invalid-setting",
					layer.source,
					"snapshots.encryption.mode",
					"An encryption key is set, but snapshots.encryption.mode is missing",
					'Set snapshots.encryption.mode to "aes-256-gcm" to encrypt with that key.',
				),
				layer.source,
			);
			const keyOnly = { key: new Uint8Array(32) } as unknown as RawSnapshotSettingsInput["encryption"];
			assert.equal(
				refusalOf(() => resolveSnapshotStorageConfig(layer.input({ encryption: keyOnly }))).summary,
				"An encryption key is set, but snapshots.encryption.mode is missing",
			);
			assert.deepEqual(
				refusalOf(() =>
					resolveSnapshotStorageConfig(
						layer.input({ encryption: {} as unknown as RawSnapshotSettingsInput["encryption"] }),
					),
				),
				expected(
					"invalid-setting",
					layer.source,
					"snapshots.encryption.mode",
					"snapshots.encryption is set without a mode",
					modeHint,
				),
				layer.source,
			);
		}
	});

	it("refuses an unknown mode", () => {
		for (const layer of objectLayers) {
			assert.deepEqual(
				refusalOf(() =>
					resolveSnapshotStorageConfig(
						layer.input({ encryption: { mode: "aes-128" } as unknown as RawSnapshotSettingsInput["encryption"] }),
					),
				),
				expected(
					"invalid-setting",
					layer.source,
					"snapshots.encryption.mode",
					'Invalid snapshots.encryption.mode "aes-128"',
					modeHint,
				),
				layer.source,
			);
		}
	});

	it("refuses a key next to server-side encryption, whether it's a key, a key file or the environment key", () => {
		const summary = 'An encryption key is set, but snapshots.encryption.mode is "sse", so it would not be used';
		const hint = 'Set snapshots.encryption.mode to "aes-256-gcm" to encrypt with that key, or remove the key.';
		for (const layer of objectLayers) {
			for (const encryption of [
				{ mode: "sse", key: new Uint8Array(32) },
				{ mode: "sse", keyFile: "/keys/snapshots.key" },
			]) {
				assert.deepEqual(
					refusalOf(() =>
						resolveSnapshotStorageConfig(
							layer.input({ encryption: encryption as unknown as RawSnapshotSettingsInput["encryption"] }),
						),
					),
					expected("invalid-setting", layer.source, "snapshots.encryption.mode", summary, hint),
					layer.source,
				);
			}
			assert.deepEqual(
				refusalOf(() =>
					resolveSnapshotStorageConfig({
						...layer.input({ encryption: { mode: "sse" } }),
						env: { ATOMIC_SNAPSHOTS_ENCRYPTION_KEY: KEY_32 },
					}),
				),
				expected("invalid-setting", layer.source, "snapshots.encryption.mode", summary, hint),
				`${layer.source} env key`,
			);
			assert.deepEqual(resolveSnapshotStorageConfig(layer.input({ encryption: { mode: "sse" } })).encryption, {
				mode: "sse",
			});
		}
	});

	it("refuses a key file that isn't a path", () => {
		for (const layer of objectLayers) {
			for (const keyFile of ["   ", 7]) {
				assert.deepEqual(
					refusalOf(() =>
						resolveSnapshotStorageConfig(
							layer.input({
								encryption: {
									mode: "aes-256-gcm",
									keyFile,
								} as unknown as RawSnapshotSettingsInput["encryption"],
							}),
						),
					),
					expected(
						"invalid-setting",
						layer.source,
						"snapshots.encryption.keyFile",
						"snapshots.encryption.keyFile must be a path",
						"Set snapshots.encryption.keyFile to the path of a mode-0600 file holding a 32-byte key.",
					),
					`${layer.source} ${String(keyFile)}`,
				);
			}
		}
	});

	it("refuses a key that isn't bytes", () => {
		for (const layer of objectLayers) {
			assert.deepEqual(
				refusalOf(() =>
					resolveSnapshotStorageConfig(
						layer.input({
							encryption: {
								mode: "aes-256-gcm",
								key: KEY_32,
							} as unknown as RawSnapshotSettingsInput["encryption"],
						}),
					),
				),
				expected(
					"invalid-setting",
					layer.source,
					"snapshots.encryption.key",
					"snapshots.encryption.key must be the key's bytes (a Uint8Array)",
					"Pass the 32 key bytes as a Uint8Array, or set ATOMIC_SNAPSHOTS_ENCRYPTION_KEY or snapshots.encryption.keyFile.",
				),
				layer.source,
			);
		}
	});

	it("refuses client-side encryption with no key anywhere, and accepts it with a key, a key file or the environment key", () => {
		for (const layer of objectLayers) {
			assert.deepEqual(
				refusalOf(() => resolveSnapshotStorageConfig(layer.input({ encryption: { mode: "aes-256-gcm" } }))),
				expected(
					"invalid-setting",
					layer.source,
					"snapshots.encryption",
					'Client-side snapshot encryption ("aes-256-gcm") is on, but no encryption key is configured',
					`Set ATOMIC_SNAPSHOTS_ENCRYPTION_KEY or snapshots.encryption.keyFile to a 32-byte key (generate one with \`openssl rand -base64 32\`), or set snapshots.encryption.mode to "sse". See ${DOCS}`,
				),
				layer.source,
			);
			const key = new Uint8Array(32).fill(3);
			assert.deepEqual(
				resolveSnapshotStorageConfig(layer.input({ encryption: { mode: "aes-256-gcm", key } })).encryption,
				{ mode: "aes-256-gcm", key },
			);
			assert.deepEqual(
				resolveSnapshotStorageConfig(
					layer.input({
						encryption: {
							mode: "aes-256-gcm",
							keyFile: "/keys/snapshots.key",
						} as unknown as RawSnapshotSettingsInput["encryption"],
					}),
				).encryption,
				{ mode: "aes-256-gcm", keyFile: "/keys/snapshots.key" },
			);
			assert.deepEqual(
				resolveSnapshotStorageConfig({
					...layer.input({ encryption: { mode: "aes-256-gcm" } }),
					env: { ATOMIC_SNAPSHOTS_ENCRYPTION_KEY: KEY_32 },
				}).encryption,
				{ mode: "aes-256-gcm" },
			);
		}
		assert.deepEqual(resolveSnapshotStorageConfig({ env: { ATOMIC_SNAPSHOTS_ENCRYPTION_KEY: KEY_32 } }).encryption, {
			mode: "aes-256-gcm",
		});
		assert.equal(resolveSnapshotStorageConfig({ env: {} }).encryption, undefined);
	});
});

describe("ATOMIC_SNAPSHOTS_SETTINGS_SOURCES", () => {
	it("reads every token and alias, trimmed and in any case, and skips empty ones", () => {
		const allowed = parseAllowedSettingsSources({
			ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: " ENV , Flags,, user ,PROJECT, sdk , Rpc ",
		});
		assert.deepEqual([...(allowed ?? [])].sort(), ["cli", "env", "global", "project", "rpc", "sdk"]);
		assert.deepEqual([...(parseAllowedSettingsSources({ ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "cli" }) ?? [])], ["cli"]);
		assert.deepEqual(
			[...(parseAllowedSettingsSources({ ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "global" }) ?? [])],
			["global"],
		);
		assert.deepEqual(
			[...(parseAllowedSettingsSources({ ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "user" }) ?? [])],
			["global"],
		);
		assert.deepEqual(
			[...(parseAllowedSettingsSources({ ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "project" }) ?? [])],
			["project"],
		);
		assert.deepEqual([...(parseAllowedSettingsSources({ ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "sdk" }) ?? [])], ["sdk"]);
		assert.deepEqual([...(parseAllowedSettingsSources({ ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "rpc" }) ?? [])], ["rpc"]);
		assert.deepEqual([...(parseAllowedSettingsSources({ ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env" }) ?? [])], ["env"]);
		assert.deepEqual([...(parseAllowedSettingsSources({ ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: ", ," }) ?? [])], []);
		assert.equal(parseAllowedSettingsSources({ ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "   " }), undefined);
		assert.equal(parseAllowedSettingsSources({}), undefined);
	});

	it("refuses an unknown token, quoting it as read", () => {
		assert.deepEqual(
			refusalOf(() => parseAllowedSettingsSources({ ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env, Settings" })),
			expected(
				"invalid-setting",
				"env",
				"ATOMIC_SNAPSHOTS_SETTINGS_SOURCES",
				'Invalid ATOMIC_SNAPSHOTS_SETTINGS_SOURCES token "settings"',
				"Use a comma-separated list of: env, flags (or cli), sdk, rpc, project, user (or global).",
			),
		);
	});

	it("leaves every layer it doesn't name out of what snapshots resolve to", () => {
		const everyLayer: SnapshotConfigResolutionInput = {
			rpc: { engine: "content" },
			sdk: { engine: "metadata-only", compression: "none" },
			cli: { chain: "chain-from-flags" },
			env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,project", ATOMIC_SNAPSHOTS_STORAGE: STORAGE },
			projectSettings: { keepGenerations: 2 },
			projectTrusted: true,
			globalSettings: { maxDiffBytes: 5 },
		};
		const resolved = resolveSnapshotStorageConfig(everyLayer);
		assert.deepEqual(
			[resolved.engineSource, resolved.compressionSource, resolved.chainSource, resolved.storageSource],
			["default", "default", "default", "env"],
		);
		assert.deepEqual([resolved.keepGenerations, resolved.maxDiffBytesSource], [2, "default"]);
	});
});

describe("what a layer asks for snapshots", () => {
	it("is read from the highest layer that sets a boolean, and leniently when another value doesn't resolve", () => {
		const env = { ATOMIC_SNAPSHOTS: "0" };
		assert.deepEqual(
			resolveSnapshotsOnRequest({
				rpc: { on: true },
				sdk: { on: false },
				cli: { on: false },
				env,
				projectSettings: { on: false },
				projectTrusted: true,
				globalSettings: { on: false },
			}),
			{ on: true, source: "rpc" },
		);
		assert.deepEqual(resolveSnapshotsOnRequest({ sdk: { on: true }, cli: { on: false }, env }), {
			on: true,
			source: "sdk",
		});
		assert.deepEqual(resolveSnapshotsOnRequest({ cli: { on: true }, env }), { on: true, source: "cli" });
		assert.deepEqual(resolveSnapshotsOnRequest({ env: { ATOMIC_SNAPSHOTS: "1" }, globalSettings: { on: false } }), {
			on: true,
			source: "env",
		});
		assert.deepEqual(
			resolveSnapshotsOnRequest({
				env: {},
				projectSettings: { on: true },
				projectTrusted: true,
				globalSettings: { on: false },
			}),
			{ on: true, source: "project" },
		);
		assert.deepEqual(
			resolveSnapshotsOnRequest({ env: {}, projectSettings: { on: true }, globalSettings: { on: false } }),
			{ on: false, source: "global" },
		);
		assert.deepEqual(resolveSnapshotsOnRequest({ env: {}, projectTrusted: true, globalSettings: { on: true } }), {
			on: true,
			source: "global",
		});
		assert.deepEqual(
			resolveSnapshotsOnRequest({ env: { ATOMIC_SNAPSHOTS: "maybe" }, globalSettings: { on: true } }),
			{
				on: true,
				source: "global",
			},
		);
		assert.deepEqual(resolveSnapshotsOnRequest({ env: {}, cli: { on: "yes" as unknown as boolean } }), {
			on: false,
			source: "default",
		});
	});

	it("with an unreadable source list, reads only the RPC, SDK, flag and environment layers", () => {
		const env = { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "nonsense" };
		assert.deepEqual(resolveSnapshotsOnRequest({ env, rpc: { on: true } }), { on: true, source: "rpc" });
		assert.deepEqual(resolveSnapshotsOnRequest({ env, sdk: { on: true } }), { on: true, source: "sdk" });
		assert.deepEqual(resolveSnapshotsOnRequest({ env, cli: { on: true } }), { on: true, source: "cli" });
		assert.deepEqual(resolveSnapshotsOnRequest({ env: { ...env, ATOMIC_SNAPSHOTS: "1" } }), {
			on: true,
			source: "env",
		});
		assert.deepEqual(
			resolveSnapshotsOnRequest({
				env,
				projectSettings: { on: true },
				projectTrusted: true,
				globalSettings: { on: true },
			}),
			{ on: false, source: "default" },
		);
	});

	it("leaves out the layers a readable source list leaves out", () => {
		assert.deepEqual(
			resolveSnapshotsOnRequest({
				env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "global" },
				rpc: { on: true },
				globalSettings: { on: false },
			}),
			{ on: false, source: "global" },
		);
	});
});

describe("why there's no usable snapshot storage", () => {
	it("names where an unusable storage URL came from, keeps its own error, and otherwise names every way to set storage", () => {
		const badUrl = resolveSnapshotStorageConfig(
			{ cli: { on: true, storage: "ftp://example.com/x" }, env: {} },
			{
				requireStorageWhenEnabled: false,
			},
		);
		assert.ok(badUrl.storageError !== undefined);
		const unusable = snapshotStorageError(badUrl);
		assert.deepEqual(
			[unusable.code, unusable.source, unusable.field],
			["bad-storage-url", "cli", "snapshots.storage"],
		);
		assert.equal(
			unusable.summary,
			"Snapshots are turned on by --snapshots, but the snapshot storage from --snapshots-storage can't be used, so no snapshots are being saved: Unsupported snapshot storage URL scheme",
		);
		assert.equal(unusable.hint, `To turn snapshots off instead: leave out --snapshots. ${badUrl.storageError.hint}`);
		assert.equal(unusable.cause, badUrl.storageError);
		assert.equal(snapshotStorageError({ ...badUrl, on: false }), badUrl.storageError);

		const unset = resolveSnapshotStorageConfig({ cli: { on: true }, env: {} }, { requireStorageWhenEnabled: false });
		const error = snapshotStorageError(unset);
		assert.equal(error.code, "no-storage");
		assert.equal(error.source, "cli");
		assert.equal(
			error.summary,
			"Snapshots are turned on by --snapshots, but no snapshot storage is set, so no snapshots are being saved",
		);

		const off = snapshotStorageError({ on: false, onSource: "default" });
		assert.equal(off.source, "settings");
		assert.equal(off.summary, "No snapshot storage is set");

		// `atomic snapshots on` asks with on: false for a config that was turned on without storage: the message must
		// not say snapshots are on.
		const askedOff = snapshotStorageError({ ...unset, on: false });
		assert.equal(askedOff.code, "no-storage");
		assert.equal(askedOff.summary, "No snapshot storage is set");
	});
});

describe("store options carry exactly what the settings resolved", () => {
	it("opens the base store with the base storage, its own credential file and the shared options", () => {
		const encryption = { mode: "sse" as const };
		const s3 = { region: "us-east-1" };
		const gcs = { projectId: "p" };
		const azure = { maxConcurrency: 2 };
		const resolved = resolveSnapshotStorageConfig({
			sdk: {
				storage: STORAGE,
				baseStorage: BASE_STORAGE,
				baseCredentialFile: absolute("creds", "base.json"),
				credentialFile: absolute("creds", "storage.json"),
				cacheDir: absolute("cache"),
				encryption,
				s3: s3 as unknown as RawSnapshotSettingsInput["s3"],
				gcs: gcs as unknown as RawSnapshotSettingsInput["gcs"],
				azure: azure as unknown as RawSnapshotSettingsInput["azure"],
			},
			env: {},
			agentDir: "/agent",
		});
		const env = { HOME: "/home/someone" };
		const options = toOpenSnapshotBaseStoreOptions(resolved, env);
		assert.deepEqual(options, {
			url: BASE_STORAGE,
			agentDir: "/agent",
			cacheDir: absolute("cache"),
			cacheMaxBytes: resolved.cacheMaxBytes,
			credentialFile: absolute("creds", "base.json"),
			azure,
			s3,
			gcs,
			encryption,
			tuning: resolved.tuning,
			env,
		});
		const baseCredential = { type: "bearer" as const, token: "t" };
		const withProvider = toOpenSnapshotBaseStoreOptions({
			...resolved,
			baseCredential: baseCredential as unknown as typeof resolved.baseCredential,
		});
		assert.equal((withProvider as { credential?: unknown }).credential, baseCredential);
		assert.equal("env" in (withProvider ?? {}), false);

		const bare = resolveSnapshotStorageConfig({ sdk: { baseStorage: BASE_STORAGE }, env: {}, agentDir: "/agent" });
		const bareOptions = toOpenSnapshotBaseStoreOptions(bare);
		assert.deepEqual(Object.keys(bareOptions ?? {}).sort(), ["agentDir", "cacheMaxBytes", "tuning", "url"]);
		assert.equal(toOpenSnapshotBaseStoreOptions(resolveSnapshotStorageConfig({ env: {} })), undefined);
	});

	it("opens the snapshot store with the storage and its own credential file, never the base one", () => {
		const resolved = resolveSnapshotStorageConfig({
			sdk: {
				storage: STORAGE,
				credentialFile: absolute("creds", "storage.json"),
				baseCredentialFile: absolute("creds", "base.json"),
			},
			env: {},
			agentDir: "/agent",
		});
		const options = toOpenSnapshotObjectStoreOptions(resolved);
		assert.equal(options.url, STORAGE);
		assert.equal(options.credentialFile, absolute("creds", "storage.json"));
	});
});

describe("where a setting came from, as status names it", () => {
	it("names each layer, with the settings file paths when the folders are known", () => {
		assert.equal(formatSnapshotSettingSource("rpc"), "RPC");
		assert.equal(formatSnapshotSettingSource("sdk"), "SDK");
		assert.equal(formatSnapshotSettingSource("cli"), "CLI flag");
		assert.equal(formatSnapshotSettingSource("env"), "environment variable");
		assert.equal(formatSnapshotSettingSource("default"), "default");
		assert.equal(formatSnapshotSettingSource("project"), "project settings: .atomic/settings.json");
		assert.equal(formatSnapshotSettingSource("global"), "global settings: ~/.atomic/agent/settings.json");
		assert.equal(formatSnapshotSettingSource("project", {}), "project settings: .atomic/settings.json");
		assert.equal(formatSnapshotSettingSource("global", {}), "global settings: ~/.atomic/agent/settings.json");
		assert.equal(
			formatSnapshotSettingSource("project", { cwd: "/repo" }),
			`project settings: ${join("/repo", ".atomic", "settings.json")}`,
		);
		assert.equal(
			formatSnapshotSettingSource("global", { agentDir: "/agent" }),
			`global settings: ${join("/agent", "settings.json")}`,
		);
	});
});
