# RPC snapshot mutants the tests don't kill

A mutation-testing re-score of #7043's changes at a9d57172 left these mutants alive in the RPC files. Each one below was applied by hand and the focused tests run; every other survivor in these files is killed by a test. Most can't change behaviour; the last section lists one that differs only when the effective settings change between two reads in one command. Line:column numbers are a9d57172's.

## packages/coding-agent/src/modes/rpc/rpc-error-decoding.ts

- 63:8, 64:8, 67:8, 70:8 `assertRpcSuccess`: changing `response.errorDetails.<field> !== undefined` to `true` can't change behaviour because it only adds `<field>: undefined` to the `SnapshotError` init, and the `SnapshotError` constructor sets `conflict`, `headGeneration`, `expectedGeneration` and `headUpdatedAt` only when they are defined.

## packages/coding-agent/src/modes/rpc/rpc-command-handler.ts

- 257:8 `sessionSnapshotLayers`: changing `internal._snapshotsOptions !== undefined` to `true` can't change behaviour because it passes `sdk: undefined`, and the settings loader turns an undefined SDK layer into no layer, as it does for an absent one.
- 258:8 (`rpc !== undefined` to `true`, the whole condition to `true`, `&&` to `||`) and 258:29 (`Object.keys(rpc).length > 0` to `true` or `>= 0`) `sessionSnapshotLayers`: can't change behaviour because the RPC layer passed in is always an object, so the only difference is passing an empty RPC layer, and a layer with no settings picks nothing.
- 314:9 `currentRpcSnapshotsState`: changing `marker?.snapshotId` to `marker.snapshotId` can't change behaviour because with no chain record it throws inside the `try` that already treats any failure to read the record as "no last save".
- 433:17 `leave_worktree_folder`: changing `worktree !== undefined` to `true` in `left && worktree !== undefined` can't change behaviour because `leaveWorktreeFolder` returns `left: true` only for a defined worktree.
- 947:15, 958:15 `set_snapshots`: changing the refusal's `source: "rpc"` to `""` can't change behaviour because an RPC refusal carries only the error's code, retryable flag and message, and the message (`summary (code). hint`) doesn't include the source.
- 948:14, 959:14 `set_snapshots`: changing the refusal's `field` to `""` can't change behaviour for the same reason: the field isn't part of the message or of the response's error details.
- 995:11 `set_snapshots`: changing `!preview.storageType || !preview.storage` to `&&` can't change behaviour because the storage URL and its type are set together when the URL parses, so one is never set without the other.
- 1014:14, 1015:14, 1016:14 `set_snapshots` with `persist`: changing `command.on/storage/chain !== undefined` to `true` can't change behaviour because it only adds fields holding `undefined` to the settings patch, and `setSnapshotStorageSettings` applies a field only when it is defined.
- 1018:26 `set_snapshots` with `persist`: changing the default scope `"global"` to `""` can't change behaviour because `setSnapshotStorageSettings` treats every scope other than `"project"` as global.
- 1019:9 `set_snapshots` with `persist`: changing `{ persist: true }` to `{}` can't change behaviour because `setSnapshotStorageSettings` keeps a change in memory only when `persist` is exactly `false`.
- 1030:7 `set_snapshots`: changing `Object.keys(rpcSnapshotsOverride).length > 0` to `true` or `>= 0` can't change behaviour because it hands the session `{}` instead of `undefined`, and `setRuntimeSnapshotsOverride` does the same with both (every reader of the override treats an empty one as no override).
- 1104:11 `fork_snapshot`: changing `command.fromChain !== undefined` to `true` can't change behaviour because it passes `fromChain: undefined`, and `forkSnapshot` tests `fromChain` for truth, as it does for an absent one.

## Not killed: effective settings change between two reads

- 276:32 `checkRpcSnapshotStorage`: changing `requireStorageWhenEnabled: false` to `true` changes nothing while the effective settings stay as they were when `set_snapshots` computed `active` (active settings always have a storage URL that parsed). The check reads the settings again, and if the effective settings differ by then (a settings.json edit is one way), the mutant can report a different error: with a storage URL that no longer parses next to another invalid field, it reports the storage error first, and today's code reports the other field. The focused tests don't force that change between the two reads.

## Code removed since a9d57172

- 351:13 `currentRpcSnapshotsState`: `engine: "auto"` (and the `engine` field it belonged to) was removed from the RPC snapshot state by #7464 (0a033194a6).
