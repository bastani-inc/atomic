/**
 * Compile-time contract: the package root keeps `withWorktreeRootMappings` and doesn't name `PathContinuation`, the
 * shape of the checkouts a session continued in instead, which only the session's own file tools follow.
 * `npm run typecheck` compiles this file.
 */
import type * as atomic from "../../src/index.ts";
import { withWorktreeRootMappings } from "../../src/index.ts";

export const scoped = withWorktreeRootMappings([], () => 1);
// @ts-expect-error internal to the session's path mapping
export type Continuation = atomic.PathContinuation;
