/**
 * Compile-time contract: one name per concept across the snapshot SDK, RPC and CLI. Listing a chain is `listSnapshots`
 * (CLI `snapshots list`, RPC `list_snapshots`), and a rollback names its target with `generation` or `snapshotId`, as a
 * fork does. `listSnapshotGenerations` is only a deprecated alias of `listSnapshots`. `npm run typecheck` compiles
 * this file.
 */

import type { ListSnapshotsOptions, RollbackSnapshotOptions, RpcCommand } from "../../src/index.ts";
import * as atomic from "../../src/index.ts";

export const list = atomic.listSnapshots;
export const listOptions: ListSnapshotsOptions = { chain: "chain-1" };
// The alpha.1 name stays as a deprecated alias of the same function and options type, so alpha.1 code keeps compiling.
export const oldList: typeof atomic.listSnapshots = atomic.listSnapshotGenerations;
export const oldListOptions: atomic.ListSnapshotGenerationsOptions = listOptions;

export const byGeneration: RollbackSnapshotOptions = { cwd: "/work/repo", generation: 1 };
export const bySnapshot: RollbackSnapshotOptions = { cwd: "/work/repo", snapshotId: "snap-1" };
// @ts-expect-error a rollback no longer takes `to`
export const oldTo: RollbackSnapshotOptions = { cwd: "/work/repo", to: 1 };
// @ts-expect-error a rollback names its target
export const noTarget: RollbackSnapshotOptions = { cwd: "/work/repo" };
// @ts-expect-error a rollback names one target, not two
export const twoTargets: RollbackSnapshotOptions = { cwd: "/work/repo", generation: 1, snapshotId: "snap-1" };

type RollbackCommand = Extract<RpcCommand, { type: "rollback_snapshot" }>;
export const rpcByGeneration: RollbackCommand = { type: "rollback_snapshot", generation: 1 };
export const rpcBySnapshot: RollbackCommand = { type: "rollback_snapshot", snapshotId: "snap-1" };
// @ts-expect-error rollback_snapshot no longer takes `to`
export const rpcOldTo: RollbackCommand = { type: "rollback_snapshot", to: 1 };
// @ts-expect-error rollback_snapshot names its target
export const rpcNoTarget: RollbackCommand = { type: "rollback_snapshot" };
