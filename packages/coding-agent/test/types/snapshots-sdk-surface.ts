/**
 * Compile-time contract for the worktree snapshot SDK surface of `@bastani/atomic`.
 *
 * The package root exports the documented snapshot functions, their option and report types, the error class and
 * the mount hook. Engine helpers, chain markers, the pre-0.11 cleanup, the base cache, the session entry layout, the
 * host commands' base steps and the functions the CLI and sessions use internally stay out of it. `npm run typecheck` compiles this file, so a dropped public name or a leaked internal
 * one becomes a build error.
 */
import * as atomic from "../../src/index.ts";
import {
	type AgentSessionSnapshotsHandle,
	forkSnapshot,
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshots,
	prepareSnapshotBase,
	type RemoveSnapshotChainReport,
	type RestoreSnapshotOptions,
	restoreSnapshot,
	rollbackSnapshot,
	SnapshotError,
	type SnapshotErrorCode,
	type SnapshotGenerationRef,
	type SnapshotHeadReport,
	type SnapshotKeptLayer,
	type SnapshotMemoryImageReport,
	type SnapshotMountController,
	type SnapshotRestoreReport,
	type SnapshotSaveReport,
	type SnapshotSdkOptions,
	type SnapshotStatusReport,
	saveSnapshot,
	snapshotHead,
	snapshotStatus,
} from "../../src/index.ts";

export const publicSnapshotFunctions = [
	forkSnapshot,
	initSnapshotWorktree,
	listSnapshots,
	prepareSnapshotBase,
	restoreSnapshot,
	rollbackSnapshot,
	saveSnapshot,
	snapshotHead,
	snapshotStatus,
] as const;

export function describeStatus(status: SnapshotStatusReport): string {
	// `on` is what was asked for; `active` says whether anything is being saved.
	const saving: boolean = status.active;
	const turnedOn: boolean = status.on;
	return `${turnedOn ? "on" : "off"}/${saving ? "saving" : "not saving"}/${status.configError?.code ?? "ok"}`;
}

// A mount helper's own refusal code, beside Atomic's code for it.
export const helperCodeOf = (error: SnapshotError): string | undefined => error.toJSON().helperCode ?? error.helperCode;

export function describeFailure(error: unknown): SnapshotErrorCode | undefined {
	return isSnapshotError(error) ? error.code : error instanceof SnapshotError ? error.code : undefined;
}

export type Reports = SnapshotSaveReport | SnapshotRestoreReport | SnapshotHeadReport;
// A report's memory image can be named by its own exported type.
export const memoryImageOf = (
	report: Extract<SnapshotSaveReport, { saved: true }>,
): SnapshotMemoryImageReport | undefined => report.memory;
export const keptLayersOf = (report: RemoveSnapshotChainReport): readonly SnapshotKeptLayer[] => report.keptLayers;
export const keptByOf = (layer: SnapshotKeptLayer): readonly SnapshotGenerationRef[] => layer.keptBy;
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
// @ts-expect-error base cache: `atomic snapshots host ensure|seed`
export const ensureBase = atomic.ensureSnapshotBase;
// @ts-expect-error base cache: `atomic snapshots host verify`
export const verifyCache = atomic.verifyLocalBaseCache;
// @ts-expect-error session entry layout
export const pointerType = atomic.SNAPSHOT_POINTER_CUSTOM_TYPE;
// @ts-expect-error session entry layout
export const tombstoneType = atomic.LEGACY_SNAPSHOT_TOMBSTONE_TYPE;
// @ts-expect-error session entry layout
export type Pointer = atomic.SessionSnapshotPointer;
// @ts-expect-error host base step: `atomic snapshots host checkpoint`
export const checkpointBase = atomic.checkpointSnapshotBase;
// @ts-expect-error host base step: `atomic snapshots host publish`
export const publishBase = atomic.publishSnapshotBaseFromHandle;
// @ts-expect-error host base step: `atomic snapshots host release`
export const releaseBase = atomic.releaseSnapshotBaseCheckpoint;
// @ts-expect-error host base step: `atomic snapshots host fetch`
export const fetchBase = atomic.fetchSnapshotBase;
// @ts-expect-error host base step types
export type Published = atomic.PublishedSnapshotBase;
// @ts-expect-error host base step types
export type Checkpoint = atomic.SnapshotBaseCheckpoint;
// @ts-expect-error host base step types
export type HostOptions = atomic.SnapshotHostOptions;
// @ts-expect-error internal manifest layer helper
export const layerRefsInternal = atomic.manifestLayerRefs;
// @ts-expect-error internal kept-layer byte union helper
export const keptLayerBytesInternal = atomic.keptLayersStoredBytes;
// @ts-expect-error the engine's runtime override, which only the RPC handler sets
export const runtimeOverride: atomic.AgentSession["_setRuntimeSnapshotsOverride"] = () => {};
