### Changed

- `listSnapshotGenerations`, `ListSnapshotGenerationsOptions` and `RpcClient.listSnapshotGenerations` from 0.11.0-alpha.1 keep working as deprecated aliases of `listSnapshots`, `ListSnapshotsOptions` and `RpcClient.listSnapshots`: the same function, type and request. An alpha.1 process updated in place keeps running. Use the new names; the aliases leave the package in 0.12.0.
