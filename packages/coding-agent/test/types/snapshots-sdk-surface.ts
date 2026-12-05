/**
 * Compile-time contract for the worktree snapshot SDK surface of `@bastani/atomic`.
 *
 * The package root exports the documented snapshot functions, their option and report types, the error class and
 * the mount hook. Engine helpers, chain markers, the pre-0.11 cleanup and the functions the CLI and sessions use
 * internally stay out of it. `npm run typecheck` compiles this file, so a dropped public name or a leaked internal
 * one becomes a build error.
 */
import * as atomic from "../../src/index.ts";
import {
	type AgentSessionSnapshotsHandle,
	ensureSnapshotBase,
	forkSnapshot,
	initSnapshotWorktree,
	isSnapshotError,
	LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
	listSnapshotGenerations,
	prepareSnapshotBase,
	type RestoreSnapshotOptions,
	restoreSnapshot,
	rollbackSnapshot,
	type SessionSnapshotPointer,
	SNAPSHOT_POINTER_CUSTOM_TYPE,
	SnapshotError,
	type SnapshotErrorCode,
	type SnapshotHeadReport,
	type SnapshotMountController,
	type SnapshotRestoreReport,
	type SnapshotSaveReport,
	type SnapshotSdkOptions,
	type SnapshotStatusReport,
	saveSnapshot,
	snapshotHead,
	snapshotStatus,
	verifyLocalBaseCache,
} from "../../src/index.ts";

export const publicSnapshotFunctions = [
	ensureSnapshotBase,
	forkSnapshot,
	initSnapshotWorktree,
	listSnapshotGenerations,
	prepareSnapshotBase,
	restoreSnapshot,
	rollbackSnapshot,
	saveSnapshot,
	snapshotHead,
	snapshotStatus,
	verifyLocalBaseCache,
] as const;

export const entryTypes: readonly string[] = [SNAPSHOT_POINTER_CUSTOM_TYPE, LEGACY_SNAPSHOT_TOMBSTONE_TYPE];

export function describeStatus(status: SnapshotStatusReport): string {
	// `on` is what was asked for; `active` says whether anything is being saved.
	const saving: boolean = status.active;
	const turnedOn: boolean = status.on;
	return `${turnedOn ? "on" : "off"}/${saving ? "saving" : "not saving"}/${status.configError?.code ?? "ok"}`;
}

export function describeFailure(error: unknown): SnapshotErrorCode | undefined {
	return isSnapshotError(error) ? error.code : error instanceof SnapshotError ? error.code : undefined;
}

export function pointerKey(pointer: SessionSnapshotPointer): string {
	return `${pointer.storageUrl}#${pointer.manifestKey}@${pointer.generation}`;
}

export type Reports = SnapshotSaveReport | SnapshotRestoreReport | SnapshotHeadReport;
export type Handle = Pick<AgentSessionSnapshotsHandle, "save" | "status" | "head">;
export type RestoreForce = NonNullable<RestoreSnapshotOptions["force"]>;
export type Controller = SnapshotMountController;
export const turnOn: SnapshotSdkOptions = { on: true, storage: "file:///srv/snapshots" };
// @ts-expect-error the 0.10 name `enabled` is not a snapshot option
export const oldName: SnapshotSdkOptions = { enabled: true };

// Internals are not part of the package root.
// @ts-expect-error internal save entry point
export const saveInternal = atomic.saveSnapshotInternal;
// @ts-expect-error internal restore entry point
export const restoreInternal = atomic.restoreSnapshotInternal;
// @ts-expect-error internal status entry point
export const statusInternal = atomic.snapshotStatusInternal;
// @ts-expect-error pre-0.11 cleanup internals
export const sweep = atomic.sweepLegacySessionInSql;
// @ts-expect-error chain marker internals
export const marker = atomic.readChainMarker;
// @ts-expect-error bounded concurrency helper
export const bounded = atomic.runBounded;
// @ts-expect-error process helper
export const command = atomic.runCommandAsync;
// @ts-expect-error file system arguments
export const mkfsArgs = atomic.PINNED_XFS_MKFS_ARGS;
// @ts-expect-error native binding loader
export const native = atomic.loadNativeBlockdiff;
// @ts-expect-error settings resolution used by sessions and the CLI
export const resolveConfig = atomic.resolveEffectiveSnapshotConfig;
