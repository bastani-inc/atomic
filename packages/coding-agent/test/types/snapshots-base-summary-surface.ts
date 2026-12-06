/**
 * Compile-time contract: `prepareSnapshotBase` and `initSnapshotWorktree` report a base summary (what identifies a base and its image), not the
 * stored base record, and the package root doesn't export that record's type. `npm run typecheck` compiles this file.
 */
import type * as atomic from "../../src/index.ts";
import type { ExpectedSnapshotBase, PrepareSnapshotBaseResult, SnapshotBaseSummary } from "../../src/index.ts";

export const expectThisBase = (base: SnapshotBaseSummary): ExpectedSnapshotBase => ({
	baseId: base.baseId,
	rawSha256: base.rawSha256,
});
export const summary = (result: PrepareSnapshotBaseResult): SnapshotBaseSummary => result.base;
// @ts-expect-error where the base's compact object is stored stays internal
export type CompactKey = PrepareSnapshotBaseResult["base"]["compactKey"];
// @ts-expect-error the compact object's digest stays internal
export type CompactDigest = PrepareSnapshotBaseResult["base"]["compactSha256"];
// @ts-expect-error the per-GiB hash states stay internal
export type SegmentStates = PrepareSnapshotBaseResult["base"]["rawSha256SegmentStates"];
// @ts-expect-error the stored base record's type stays internal
export type Record = atomic.BlockdiffImageBaseRef;

type InitializedBase = Awaited<ReturnType<typeof atomic.initSnapshotWorktree>>["base"];
export const initializedSummary = (base: InitializedBase): SnapshotBaseSummary => base;
// @ts-expect-error where the base's compact object is stored stays internal after init too
export type InitCompactKey = InitializedBase["compactKey"];

export const baseCommit = (base: SnapshotBaseSummary): string | undefined => base.commit;
// @ts-expect-error "head" names a chain's latest generation elsewhere in this API; the summary says `commit`
export type BaseHead = SnapshotBaseSummary["head"];
