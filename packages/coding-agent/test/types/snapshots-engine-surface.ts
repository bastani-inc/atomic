/**
 * Compile-time contract: Atomic picks how a save finds changed blocks, so no snapshot option chooses it. The save report
 * and the last snapshot in a status still say which one ran. `npm run typecheck` compiles this file.
 */
import type * as atomic from "../../src/index.ts";
import type { SnapshotSaveReport, SnapshotSdkOptions, SnapshotStatusReport } from "../../src/index.ts";

export const options: SnapshotSdkOptions = { on: true, storage: "file:///srv/snapshots" };
// @ts-expect-error no option chooses the engine
export const withEngine: SnapshotSdkOptions = { on: true, engine: "content" };
// @ts-expect-error the engine's input type stays internal
export type Engine = atomic.BlockdiffEngine;
// @ts-expect-error status doesn't report a configured engine
export type ConfiguredEngine = SnapshotStatusReport["engine"];
// @ts-expect-error status doesn't report where a configured engine came from
export type ConfiguredEngineSource = SnapshotStatusReport["engineSource"];

export const ranEngine = (report: Extract<SnapshotSaveReport, { saved: true }>): string => report.engine;
export const lastEngine = (status: SnapshotStatusReport): string | undefined => status.last?.engine;
