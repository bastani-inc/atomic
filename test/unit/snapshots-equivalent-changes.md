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
- config.ts resolveSnapshotStorageConfig (`onSource`): changing `"settings"` to `""` can't change behaviour because `onSource` is read only to build the errors for snapshots that are on (no storage is set, or the storage URL can't be used), and they are on only when a layer set `on`, so its source is never `"default"`.
- config.ts resolveSnapshotStorageConfig (snapshots.storage source): changing `"settings"` to `""` can't change behaviour because the source is computed only when `storagePicked.value` is set.
- config.ts resolveSnapshotStorageConfig (snapshots.baseStorage, both reports): changing `baseStoragePicked.source === "default"` to `false`, `"default"` to `""`, or `"settings"` to `""` can't change behaviour because both run only when `baseStoragePicked.value` is set.
- config.ts resolveSnapshotStorageConfig (snapshots.imageSizeBytes, the integer check and the 1 TiB check): changing `imageSizePicked.source === "default"` to `false`, `"default"` to `""`, or `"settings"` to `""` can't change behaviour because the default size is valid, so both checks fail only for a set value.
- config.ts resolveSnapshotStorageConfig (snapshots.maxDiffBytes): changing `maxDiffPicked.source === "default"` to `false`, `"default"` to `""`, or `"settings"` to `""` can't change behaviour because the check runs only for a set value.
- config.ts resolveSnapshotStorageConfig (snapshots.chunkSizeBytes, the integer check and the multiple-of-4 KiB check): changing `chunkSizePicked.source === "default"` to `false`, `"default"` to `""`, or `"settings"` to `""` can't change behaviour because the default chunk size is valid, so both checks fail only for a set value.
- config.ts resolveSnapshotStorageConfig (snapshots.compression refusal): changing `compressionPicked.source === "default"` to `false`, `"default"` to `""`, or `"settings"` to `""` can't change behaviour because the default compression is valid.
- config.ts resolveSnapshotStorageConfig (snapshots.keepGenerations): changing `keepGenerationsPicked.source === "default"` to `false`, `"default"` to `""`, or `"settings"` to `""` can't change behaviour because the check runs only for a set value.
- config.ts resolveEncryption: changing the default source `"env"` to `""` can't change behaviour because `source` is read only by refusals that run after `picked.value === undefined` has already returned, so a default source is never reported. The environment key is checked separately with its own source.

## Storage URL errors

- config.ts resolveSnapshotStorageConfig (snapshots.storage): changing `!(error instanceof SnapshotConfigError)` to `false` can't change behaviour because `parseSnapshotStorageUrl` throws only `SnapshotConfigError` for a string (every `throw` in url.ts builds one, and its own `catch` blocks rethrow nothing else), so the rethrow branch is never taken.

# RPC snapshot commands (`modes/rpc/rpc-command-handler.ts`)

- rpc-command-handler.ts set_snapshots (persist): changing `nextRpcOverride.credential !== undefined ? { credential: nextRpcOverride.credential } : {}` to always keep `{ credential: nextRpcOverride.credential }` can't change behaviour because the session's RPC layer is read field by field, and a `credential` that is `undefined` is skipped (`sdkOptionsToRawInput` copies only fields that are set, and the settings resolver moves on to the next layer for an unset field), so `{ credential: undefined }` resolves the same as no RPC layer.
- rpc-command-handler.ts set_snapshots: changing `Object.keys(rpcSnapshotsOverride).length > 0` to `>= 0` can't change behaviour for the same reason: an empty RPC layer sets nothing, so passing `{}` instead of `undefined` resolves the same settings.

# Snapshots command line (`cli/snapshots-command.ts`)

## Checks whose other side never happens

- isUnusableStorageCode: changing `code !== undefined` to `true` can't change behaviour because the set holds only strings, so `has(undefined)` is false either way.
- errorPayload: changing `{ retryable: error.retryable }` to `{}` in the last return can't change behaviour because a `SnapshotError` returns earlier in the function, so `isSnapshotError(error)` is always false there.
- withoutFlag: changing `at < 0` to `at <= 0` can't change behaviour because its callers pass a command's whole arguments, whose first word is the subcommand, so the flag is never at index 0.
- pathFromOutside: changing `option !== undefined` to `true` can't change behaviour because `PATH_VALUED_OPTIONS.has(undefined)` is false.
- runSnapshotsCommand: changing `worktreeAt > 0` to `worktreeAt >= 0` can't change behaviour because when `--worktree` is the first word, the first word isn't a subcommand that takes it, so the check fails either way.
- isMountPoint: emptying the `catch` block can't change behaviour because the function then returns `undefined`, which its callers treat like `false`.
- commandFromOutside, and the `--worktree` path rewrite in runSnapshotsCommand: changing `i > 0` to `true` or `i >= 0` can't change behaviour because at index 0 `all[-1]` is `undefined`, which names no option.
- commandLineText, the `--worktree` check in runSnapshotsCommand, and the `base` and host-option checks there: changing a `?? ""` fallback to any other text can't change behaviour because the fallback only has to differ from the subcommands and actions it is compared with, and any text that isn't one of them does.
- runSnapshotsSubcommand: changing `let projectTrusted = false` to `true` can't change behaviour because it keeps that first value only when the settings sources leave out both user and project settings. Then `settingsWriteRefusal` refuses both files for the missing source, and reads `projectTrusted` only after `projectReadable`, which is false.
- runSnapshotsSubcommand: changing `projectReadable ? projectTrust(…) : false` to always ask `projectTrust`, or its `false` to `true`, can't change behaviour. When the sources leave out project settings, the resolver drops the project layer whatever the trust, and `settingsWriteRefusal` refuses the project file before it reads `projectTrusted`.
- runSnapshotsSubcommand: changing `globalReadable || projectReadable` to `true` can't change behaviour. When the sources leave out both files, the resolver drops both layers, and `settingsWriteRefusal` refuses to write either, so reading the files changes nothing.
- status: changing `probe?.message` to `probe.message`, its `?? ""` fallback, or `probe?.ok` to `probe.ok` (in `storageOk` and the exit check) can't change behaviour because these run only when the check threw nothing, and then `probe` is set and its message is a string.
- on and storage: changing the `"cli"` source or the `"snapshots.storage"` field of a refused storage URL to `""` can't change behaviour because both commands print the error's code, summary and hint, which don't name the source or field, and neither command has `--json`.
- on: changing `canonicalStorage !== undefined ? { storage: canonicalStorage } : {}` to always pass `storage` can't change behaviour because `setSnapshotStorageSettings` leaves the saved storage as it is when the patch's storage is `undefined`.
- base fetch: changing `action === "fetch" ? args[2] : undefined` to `args[2]` can't change behaviour because the base ID is read only on the fetch path.
- the host base steps: changing `error instanceof SnapshotsUsageError` to `true` can't change behaviour because the top-level handler prints the same line or JSON and exits with the same code.
- host save `--json-events`: changing `event.attestation !== undefined` to `true` can't change behaviour because `JSON.stringify` leaves out an `undefined` attestation.
- head: changing `report.snapshotId ?? "none"` can't change behaviour because a saved head with no snapshot ID returns earlier.
- rollback: changing `intoDir === undefined ? args : withoutFlag(args, "--into")` to always call `withoutFlag` can't change behaviour because it returns the arguments unchanged when `--into` isn't there.
- fork: changing `fromStorage !== undefined || fromCredFile !== undefined` to drop the credential file check, or `fromStorage !== undefined ? { storage: fromStorage } : {}` to always pass `storage`, can't change behaviour because fork refuses `--from-credential-file` without `--from-storage` before this, so `--from-storage` is set whenever the source options are built.
- fork and restore with a new chain: changing `storageOverride !== undefined ? { storage: storageOverride } : {}` or the same for `baseStorageOverride` to always pass the key can't change behaviour because the mount command they print reads both with `!== undefined`, so a key holding `undefined` adds no option.
- collect: changing the same checks for `--storage` and `--credential-file` can't change behaviour because the resolver reads a layer's value only when it isn't `undefined`. Changing `requireStorageWhenEnabled: false` to `true` or `{}` can't either, because the resolver then throws the same error that `requireSnapshotStorage` throws one line later.

## Messages that name a command under `host`

`named(command)` returns `atomic snapshots host <verb>` for a host command and ignores its argument. Changing that argument to `""` can't change behaviour where the message is reached only under `host`: the `base` actions `checkpoint`, `publish`, `release`, `fetch`, `ensure`, `seed` and `verify` are host-only, `detach` is a host-only command, `--expect-base` and its partners are host-only options (the `init`, `rollback` and `restore` refusals), and only `host restore` refuses `--from-chain` and `--new-chain`.

## Text that matches the engine's messages

- forkBusyError: removing the `?` from `/ ?To detach anyway, …/` can't change behaviour because the engine's busy text always has a sentence and a space before "To detach anyway".
- forkBusyError: removing the `u` flag from the expression built from `ENGINE_QUOTED_WORD` can't change behaviour because every escape in it (`\x60`, `\u2018`-`\u201b`, `\\`) means the same without the flag, and each class is negated or ASCII, so the characters of a path match the same way.

## Caught by a test this tool can't follow

- mountCheckStartLine's Windows suffix and mountCoversShell's Windows check change only what Windows prints. `snapshots-cli-status-report.test.ts` and `snapshots-cli-fork-busy.test.ts` check them in the Windows unit run.
- stoppedAtOnceError and the handler for a second signal run only in a process that a real signal stops. `snapshots-cli-second-signal.test.ts` runs the command in a child process, and `snapshots-cli-command-words.test.ts` sends the process the two signals.
