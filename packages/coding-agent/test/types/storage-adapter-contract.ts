/**
 * Compile-time contract: the storage adapter contract (`SessionStore` from `@bastani/atomic/storage`) doesn't carry the
 * sweep of pre-0.11.0 snapshot entries, which only Atomic's built-in stores do, and neither entry point exports the
 * built-in stores' own interface. `npm run typecheck` compiles this file.
 */

import type { SessionStore } from "../../src/core/storage/index.js";
import type * as atomic from "../../src/index.ts";

// @ts-expect-error the built-in stores' own sweep of one session's pre-0.11.0 snapshot entries
export type Sweep = SessionStore["sweepLegacySession"];
// @ts-expect-error the built-in stores' own background sweep of pre-0.11.0 snapshot entries
export type BackgroundSweep = SessionStore["sweepLegacyBackground"];
// @ts-expect-error the built-in stores' interface stays internal
export type BuiltIn = atomic.BuiltInSessionStore;
