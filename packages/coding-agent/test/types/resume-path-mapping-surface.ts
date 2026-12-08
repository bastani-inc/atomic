/**
 * Compile-time contract: the package root doesn't name the session's path mapping. The nine path-mapping names left
 * the root in 0.12.0, and `PathContinuation`, the shape of the checkouts a session continued in instead, was never
 * public: only the session's own file tools follow it. `npm run typecheck` compiles this file, and each
 * `@ts-expect-error` below fails it once its name is on the root again.
 */
import type * as atomic from "../../src/index.ts";

// @ts-expect-error internal to the session's path mapping
export type Continuation = atomic.PathContinuation;
// @ts-expect-error left the package root in 0.12.0
export type WithMappings = typeof atomic.withWorktreeRootMappings;
// @ts-expect-error left the package root in 0.12.0
export type MapPath = typeof atomic.mapPathForCwd;
// @ts-expect-error left the package root in 0.12.0
export type MapPathAsync = typeof atomic.mapPathForCwdAsync;
// @ts-expect-error left the package root in 0.12.0
export type MapRestored = typeof atomic.mapRestoredPath;
// @ts-expect-error left the package root in 0.12.0
export type CurrentNotices = typeof atomic.currentWorktreeRestoreNotices;
// @ts-expect-error left the package root in 0.12.0
export type WithNotices = typeof atomic.withWorktreeRestoreNotices;
// @ts-expect-error left the package root in 0.12.0
export type CurrentMappings = typeof atomic.currentWorktreeRootMappings;
// @ts-expect-error left the package root in 0.12.0
export type MapRestoredAsync = typeof atomic.mapRestoredPathAsync;
// @ts-expect-error left the package root in 0.12.0
export type Mapping = atomic.WorktreeRootMapping;
