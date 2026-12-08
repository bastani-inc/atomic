### Breaking Changes

- `@bastani/atomic` no longer exports the path-mapping names. These are the six helpers that 0.11.0 deprecated: `withWorktreeRootMappings`, `mapPathForCwd`, `mapPathForCwdAsync`, `mapRestoredPath`, `currentWorktreeRestoreNotices` and `withWorktreeRestoreNotices`. They also include `currentWorktreeRootMappings`, `mapRestoredPathAsync` and `WorktreeRootMapping`. Without the six helpers, no code can add the restores that `currentWorktreeRootMappings()` showed, so it has no replacement. If your host moves checkouts, map the paths in your host. For example, use `relative` and `resolve` from `node:path` ([#8019](https://github.com/bastani-inc/atomic/pull/8019), [#8036](https://github.com/bastani-inc/atomic/pull/8036)):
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
