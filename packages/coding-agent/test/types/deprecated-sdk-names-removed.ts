/**
 * Compile-time contract: the names deprecated before 0.12.0 are gone from the public SDK. `npm run typecheck` compiles
 * this file, and each `@ts-expect-error` below fails it once its name is exported again.
 */
import type * as ai from "@bastani/atomic-ai";
import type * as cloudflare from "@bastani/atomic-ai/api/cloudflare-gateway-binding";
import type * as storage from "../../src/core/storage/index.ts";
import type * as atomic from "../../src/index.ts";

// @ts-expect-error left in 0.12.0: use ATOMIC_ATTRIBUTION
export type PiAttribution = typeof ai.PI_ATTRIBUTION;
// @ts-expect-error left in 0.12.0: no transport needs it
export type ToolRedefinitions = typeof ai.hasToolRedefinitions;
// @ts-expect-error left in 0.12.0: createGatewayBindingFetch takes AiGatewayBinding
export type GatewayRun = cloudflare.AiGatewayBindingGateway;
// @ts-expect-error left in 0.12.0 with the universal-endpoint surface
export type UniversalRequest = cloudflare.AiGatewayUniversalRequestLike;
// @ts-expect-error left the package root in 0.12.0
export type RootGatewayRun = atomic.AiGatewayBindingGateway;

// @ts-expect-error left the package root in 0.12.0: no built-in compaction cap applies
export type CompressionRatio = typeof atomic.COMPACTOR_COMPRESSION_RATIO;
// @ts-expect-error left the package root in 0.12.0
export type MaxTokens = typeof atomic.COMPACTED_OUTPUT_MAX_TOKENS;
// @ts-expect-error left the package root in 0.12.0
export type TriggerShare = typeof atomic.COMPACTED_OUTPUT_MAX_TRIGGER_SHARE;
// @ts-expect-error left the package root in 0.12.0
export type LineWidth = typeof atomic.COMPACTOR_LINE_WIDTH;
// @ts-expect-error left the package root in 0.12.0
export type OutputCap = typeof atomic.compactedOutputTokenCap;

// @ts-expect-error left the package root in 0.12.0: run atomic storage join postgres://…
export type JoinCommand = typeof atomic.TEAM_JOIN_COMMAND;
// @ts-expect-error left @bastani/atomic/storage in 0.12.0: use POSTGRES_ADAPTER_PACKAGE
export type LibsqlPackage = typeof storage.LIBSQL_ADAPTER_PACKAGE;
// @ts-expect-error left @bastani/atomic/storage in 0.12.0
export type TeamProfile = typeof storage.teamProfileSelection;
// @ts-expect-error left @bastani/atomic/storage in 0.12.0
export type JoinTeam = typeof storage.joinTeam;
// @ts-expect-error left @bastani/atomic/storage in 0.12.0
export type LeaveTeam = typeof storage.leaveTeam;
// @ts-expect-error left @bastani/atomic/storage in 0.12.0
export type ProfileEnv = typeof storage.TEAM_PROFILE_ENV;
// @ts-expect-error left @bastani/atomic/storage in 0.12.0
export type JoinHint = typeof storage.SHARED_STORAGE_JOIN_HINT;

export type StillPostgres = typeof storage.POSTGRES_ADAPTER_PACKAGE;
