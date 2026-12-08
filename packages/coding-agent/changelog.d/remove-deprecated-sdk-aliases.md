### Breaking Changes

- The six path-mapping helpers deprecated in 0.11.0 are no longer exported from `@bastani/atomic`: `withWorktreeRootMappings`, `mapPathForCwd`, `mapPathForCwdAsync`, `mapRestoredPath`, `currentWorktreeRestoreNotices` and `withWorktreeRestoreNotices`. A host that moves checkouts maps its own paths; to rewrite a path through restores you keep yourself, call `mapRestoredPathAsync`, which stays, with your own list of `WorktreeRootMapping` restores ([#8019](https://github.com/bastani-inc/atomic/pull/8019)):
  ```typescript
  import { mapRestoredPathAsync, type WorktreeRootMapping } from "@bastani/atomic";
  const restores: WorktreeRootMapping[] = [
    { from: "/old/repo", to: "/work/repo", snapshotId: "snap-1", tree: "tree-1", restoredAt: "2026-12-08T00:00:00Z" },
  ];
  await mapRestoredPathAsync("/old/repo/src/a.ts", restores); // "/work/repo/src/a.ts"
  ```
- `listSnapshotGenerations`, `ListSnapshotGenerationsOptions` and `RpcClient.listSnapshotGenerations`, the 0.11.0-alpha.1 names deprecated in 0.11.0, are removed. Use `listSnapshots`, `ListSnapshotsOptions` and `RpcClient.listSnapshots`: the same function, options type and RPC request (`list_snapshots`) ([#8019](https://github.com/bastani-inc/atomic/pull/8019)):
  ```typescript
  const { generations } = await listSnapshots({ cwd, chain: "main" }); // was listSnapshotGenerations({ cwd, chain: "main" })
  const reply = await client.listSnapshots({ chain: "main" }); // was client.listSnapshotGenerations({ chain: "main" })
  ```
