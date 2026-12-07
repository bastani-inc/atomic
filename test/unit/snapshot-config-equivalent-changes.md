# Changes to the snapshot settings resolver that can't change what it does

Mutation testing changes the code one small step at a time and runs the tests against each change. A change that no test
notices is either a missing test or a change that can't make any difference. This file lists the second kind for the
snapshot settings resolver (`packages/coding-agent/src/core/snapshot-storage/config.ts`), one line per change, with the
reason it can't make a difference.

- config.ts resolveSnapshotsOnRequest: emptying the `catch` block that sets `envOn = undefined` can't change behaviour because the call that throws, `parseEnvBoolean`, is the right-hand side of the assignment in the `try` block, so a throw leaves `envOn` at its initial value, `undefined`.
- config.ts resolveSnapshotStorageConfig: changing `storageError !== undefined` to `true` where it builds the resolved settings can't change behaviour because it only adds a `storageError` key whose value is `undefined`. Every reader of the resolved settings (`capture.ts`, `rpc-command-handler.ts`, `snapshots-command.ts`, `snapshotStorageError` and `requireSnapshotStorage`) reads the value of `storageError`, never whether the key is present, and nothing lists the resolved settings' keys or writes them out.
