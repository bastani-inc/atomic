### Breaking Changes

- The six path-mapping helpers deprecated in 0.11.0 are no longer exported from `@bastani/atomic`: `withWorktreeRootMappings`, `mapPathForCwd`, `mapPathForCwdAsync`, `mapRestoredPath`, `currentWorktreeRestoreNotices` and `withWorktreeRestoreNotices`. A host that moves checkouts maps its own paths, for example with `relative` and `resolve` from `node:path` ([#8019](https://github.com/bastani-inc/atomic/pull/8019)):
  ```typescript
  import { isAbsolute, relative, resolve, sep } from "node:path";
  function moveUnder(path: string, from: string, to: string): string {
    const rest = relative(from, path);
    return rest === ".." || rest.startsWith(`..${sep}`) || isAbsolute(rest) ? path : resolve(to, rest);
  }
  moveUnder("/old/repo/src/a.ts", "/old/repo", "/work/repo"); // "/work/repo/src/a.ts"
  ```
- `listSnapshotGenerations`, `ListSnapshotGenerationsOptions` and `RpcClient.listSnapshotGenerations`, the 0.11.0-alpha.1 names deprecated in 0.11.0, are removed. Use `listSnapshots`, `ListSnapshotsOptions` and `RpcClient.listSnapshots`: the same function, options type and RPC request (`list_snapshots`) ([#8019](https://github.com/bastani-inc/atomic/pull/8019)):
  ```typescript
  const { generations } = await listSnapshots({ cwd, chain: "main" }); // was listSnapshotGenerations({ cwd, chain: "main" })
  const reply = await client.listSnapshots({ chain: "main" }); // was client.listSnapshotGenerations({ chain: "main" })
  ```

### Changed

- Deprecated `currentWorktreeRootMappings`, `mapRestoredPathAsync` and `WorktreeRootMapping` on the `@bastani/atomic` root. They still work and leave the root in 0.13.0. With `withWorktreeRootMappings` and the other path-mapping helpers removed, nothing can set the restores `currentWorktreeRootMappings()` reports, so it always returns `[]` and needs no replacement; instead of `mapRestoredPathAsync`, map your own paths as shown under Breaking Changes ([#8019](https://github.com/bastani-inc/atomic/pull/8019))
