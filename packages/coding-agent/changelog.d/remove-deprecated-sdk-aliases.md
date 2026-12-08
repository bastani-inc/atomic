### Breaking Changes

- The path-mapping names are no longer exported from `@bastani/atomic`: the six helpers deprecated in 0.11.0 (`withWorktreeRootMappings`, `mapPathForCwd`, `mapPathForCwdAsync`, `mapRestoredPath`, `currentWorktreeRestoreNotices` and `withWorktreeRestoreNotices`), and `currentWorktreeRootMappings`, `mapRestoredPathAsync` and `WorktreeRootMapping`. With the helpers gone nothing can set the restores `currentWorktreeRootMappings()` reported, so it always returned `[]` and needs no replacement. A host that moves checkouts maps its own paths, for example with `relative` and `resolve` from `node:path` ([#8019](https://github.com/bastani-inc/atomic/pull/8019), [#8036](https://github.com/bastani-inc/atomic/pull/8036)):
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
