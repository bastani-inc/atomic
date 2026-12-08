/**
 * Compile-time contract: the package root doesn't name the session's path mapping. The six path-mapping helpers left
 * the root in 0.12.0, and `PathContinuation`, the shape of the checkouts a session continued in instead, was never
 * public: only the session's own file tools follow it. `currentWorktreeRootMappings`, `mapRestoredPathAsync` and
 * `WorktreeRootMapping` still work and are deprecated; they leave the root in 0.13.0. `npm run typecheck` compiles this
 * file, and `npm run check` fails on a `biome-ignore` below that suppresses nothing, as it does once a name loses its
 * `@deprecated` tag.
 */
import type * as atomic from "../../src/index.ts";
import {
	// biome-ignore lint/suspicious/noDeprecatedImports: deprecated in 0.12.0, leaves the root in 0.13.0
	currentWorktreeRootMappings,
	// biome-ignore lint/suspicious/noDeprecatedImports: deprecated in 0.12.0, leaves the root in 0.13.0
	mapRestoredPathAsync,
	// biome-ignore lint/suspicious/noDeprecatedImports: deprecated in 0.12.0, leaves the root in 0.13.0
	type WorktreeRootMapping,
} from "../../src/index.ts";

export const mappings: readonly WorktreeRootMapping[] = currentWorktreeRootMappings();
export const mapped: Promise<string> = mapRestoredPathAsync("/work/repo", mappings);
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
