# Snapshots: mutation-testing changes that can't change behaviour

Mutation testing changes one piece of code at a time and checks that some test fails. This file lists, one line each, the
changes to the snapshot settings, command line and RPC code that no test can catch because they can't change what Atomic
does, with the reason. Paths are under `packages/coding-agent/src/`.

# Snapshot settings (`core/snapshot-storage/config.ts`)

## How a setting's source is reported

`resolveSnapshotStorageConfig` reports where a refused value came from as `X.source === "default" ? "settings" : X.source`. Every one of those reports sits in a branch that runs only when `X.value !== undefined`, and the `pick` helper returns the source `"default"` only together with an `undefined` value. So `X.source === "default"` is always false there. Changing it to `true`, or `===` to `!==`, is caught (the error then names `"settings"` instead of the layer). The changes below are not:

- config.ts resolveSnapshotStorageConfig (snapshots.on refusal): changing `onPicked.source === "default"` to `false` can't change behaviour because the refusal runs only when `onPicked.value` is set, so the source is never `"default"`.
- config.ts resolveSnapshotStorageConfig (snapshots.on refusal): changing `"default"` to `""` can't change behaviour, for the same reason: the comparison is false either way.
- config.ts resolveSnapshotStorageConfig (snapshots.on refusal): changing `"settings"` to `""` can't change behaviour because that branch is never taken.
- config.ts resolveSnapshotStorageConfig (`onSource`): changing `"settings"` to `""` can't change behaviour because `onSource` is read only to build the no-storage error, which is built only when snapshots are on, and they are on only when a layer set `on`, so its source is never `"default"`.
- config.ts resolveSnapshotStorageConfig (snapshots.storage source): changing `"settings"` to `""` can't change behaviour because the source is computed only when `storagePicked.value` is set.
- config.ts resolveSnapshotStorageConfig (snapshots.baseStorage, both reports): changing `baseStoragePicked.source === "default"` to `false`, `"default"` to `""`, or `"settings"` to `""` can't change behaviour because both run only when `baseStoragePicked.value` is set.
- config.ts resolveSnapshotStorageConfig (snapshots.engine refusal): changing `enginePicked.source === "default"` to `false`, `"default"` to `""`, or `"settings"` to `""` can't change behaviour because an unset engine resolves to `"auto"`, which is valid, so the refusal runs only for a set value.
- config.ts resolveSnapshotStorageConfig (snapshots.imageSizeBytes, the integer check and the 1 TiB check): changing `imageSizePicked.source === "default"` to `false`, `"default"` to `""`, or `"settings"` to `""` can't change behaviour because the default size is valid, so both checks fail only for a set value.
- config.ts resolveSnapshotStorageConfig (snapshots.maxDiffBytes): changing `maxDiffPicked.source === "default"` to `false`, `"default"` to `""`, or `"settings"` to `""` can't change behaviour because the check runs only for a set value.
- config.ts resolveSnapshotStorageConfig (snapshots.chunkSizeBytes, the integer check and the multiple-of-4 KiB check): changing `chunkSizePicked.source === "default"` to `false`, `"default"` to `""`, or `"settings"` to `""` can't change behaviour because the default chunk size is valid, so both checks fail only for a set value.
- config.ts resolveSnapshotStorageConfig (snapshots.compression refusal): changing `compressionPicked.source === "default"` to `false`, `"default"` to `""`, or `"settings"` to `""` can't change behaviour because the default compression is valid.
- config.ts resolveSnapshotStorageConfig (snapshots.keepGenerations): changing `keepGenerationsPicked.source === "default"` to `false`, `"default"` to `""`, or `"settings"` to `""` can't change behaviour because the check runs only for a set value.
- config.ts resolveEncryption: changing the default source `"env"` to `""` can't change behaviour because `source` is read only by refusals that run after `picked.value === undefined` has already returned, so a default source is never reported. The environment key is checked separately with its own source.

## settings.json blocks that aren't plain objects

- config.ts settingsFileLayer: changing `raw === null` to `false` or to `raw !== null`, `typeof raw !== "object"` to `false` or to `typeof raw === "object"`, or `"object"` to `""` can't change behaviour because the function only removes the 0.10 key `enabled`, and nothing reads `enabled` from the settings-file layers: `pick` is never called with `"enabled"`, and the legacy-key notice reads the raw file, not this result. Returning the block with or without `enabled` resolves the same settings.
- config.ts resolveSnapshotStorageConfig (collectRemovedFrom): changing `typeof raw !== "object"` to `false` can't change behaviour because the only non-objects that reach it are strings and numbers (`null` is caught by `!raw` first), and indexing one with a removed setting's name gives `undefined`, so nothing is reported either way.
- config.ts resolveSnapshotStorageConfig (collectLegacyEnabled): changing `raw !== null` to `true` can't change behaviour today because a `null` block never reaches it: the inline-secret check before it already throws on `null`. That earlier throw is a bug that has been reported; once it's fixed, a test for a `null` block will kill this change.
- config.ts resolveSnapshotStorageConfig (collectLegacyEnabled): changing `typeof raw === "object"` to `true` can't change behaviour because a string or number block has no `enabled` property, so nothing is reported either way.

## Storage URL errors

- config.ts resolveSnapshotStorageConfig (snapshots.storage): changing `!(error instanceof SnapshotConfigError)` to `false` can't change behaviour because `parseSnapshotStorageUrl` throws only `SnapshotConfigError` for a string (every `throw` in url.ts builds one, and its own `catch` blocks rethrow nothing else), so the rethrow branch is never taken.

# RPC snapshot commands (`modes/rpc/rpc-command-handler.ts`)

- rpc-command-handler.ts set_snapshots (persist): changing `nextRpcOverride.credential !== undefined ? { credential: nextRpcOverride.credential } : {}` to always keep `{ credential: nextRpcOverride.credential }` can't change behaviour because the session's RPC layer is read field by field, and a `credential` that is `undefined` is skipped (`sdkOptionsToRawInput` copies only fields that are set, and the settings resolver moves on to the next layer for an unset field), so `{ credential: undefined }` resolves the same as no RPC layer.
- rpc-command-handler.ts set_snapshots: changing `Object.keys(rpcSnapshotsOverride).length > 0` to `>= 0` can't change behaviour for the same reason: an empty RPC layer sets nothing, so passing `{}` instead of `undefined` resolves the same settings.
