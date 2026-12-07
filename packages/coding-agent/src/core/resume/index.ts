import * as pathMapping from "./path-mapping.ts";

export {
	ACTIONS_GITHUB_BASE_URL_ENV,
	type ActionFetcher,
	type ActionFetchRequest,
	parseActionReference,
	type RunActionOptions,
	runAction,
} from "./blueprint/actions.ts";
export {
	awaitBlueprintReady,
	type BlueprintBuildFinished,
	type BlueprintBuildNotice,
	type BlueprintBuildWaiting,
	blueprintBuildPending,
	blueprintBuildSettled,
	onBlueprintBuildFinished,
	onBlueprintBuildWaiting,
} from "./blueprint/barrier.ts";
export {
	BLUEPRINT_FULL_BUILD_MAX_AGE_MS,
	type BlueprintBuildConfig,
	type BlueprintBuildOutcome,
	type BlueprintBuildStatus,
	type BlueprintFailure,
	type BlueprintLayer,
	type BlueprintLayerState,
	type BlueprintRepository,
	describeBlueprints,
	needsRebuild,
	runBlueprintBuild,
} from "./blueprint/build.ts";
export { BLUEPRINT_CONTEXT_TYPE, renderBlueprintContext } from "./blueprint/context.ts";
export {
	BlueprintBuildFailedError,
	type BlueprintBuildFailedErrorCode,
	type BlueprintBuildFailedErrorFields,
	type BlueprintBuildPhase,
	BlueprintError,
	type BlueprintErrorCode,
	type BlueprintErrorFields,
	type BlueprintErrorFieldValue,
	type BlueprintErrorName,
	BlueprintInvalidError,
	type BlueprintInvalidErrorCode,
	type BlueprintInvalidErrorFields,
	type BlueprintInvalidReason,
	type BlueprintScope,
	type BlueprintSection,
	BlueprintStepFailedError,
	type BlueprintStepFailedErrorCode,
	type BlueprintStepFailedErrorFields,
	type BlueprintStepLocation,
	BlueprintStepTimedOutError,
	type BlueprintStepTimedOutErrorCode,
	type BlueprintStepTimedOutErrorFields,
	BlueprintUsesUnsupportedError,
	type BlueprintUsesUnsupportedErrorCode,
	type BlueprintUsesUnsupportedErrorFields,
	type BlueprintUsesUnsupportedReason,
	findBlueprintError,
	isBlueprintBuildFailedError,
	isBlueprintError,
	isBlueprintInvalidError,
	isBlueprintStepFailedError,
	isBlueprintStepTimedOutError,
	isBlueprintUsesUnsupportedError,
	rehydrateBlueprintError,
	type SerializedBlueprintError,
	serializeBlueprintError,
} from "./blueprint/errors.ts";
export { type BlueprintNotice, blueprintNotices } from "./blueprint/notices.ts";
export {
	type BlueprintCheckout,
	blueprintRepository,
	inheritedRemotes,
	type RestoreLink,
	type ResumedBlueprints,
	recordBlueprintContext,
	recordRestoredWorktreeContext,
	type SetUpBlueprintsOptions,
	setUpResumedBlueprints,
} from "./blueprint/resume.ts";
export { BLUEPRINT_RULES, hostPlatform, parseBlueprint, selectDocument } from "./blueprint/schema.ts";
export { BLUEPRINT_STEP_TIMEOUT_MS } from "./blueprint/steps.ts";
export type {
	BlueprintDocument,
	BlueprintPlatform,
	BlueprintShell,
	BlueprintStep,
	BlueprintWarning,
	IncludedWorkspace,
	KnowledgeItem,
	ParsedBlueprint,
	RunStep,
	UsesStep,
} from "./blueprint/types.ts";
export {
	findResumeError,
	isResumeCatalogTimeoutError,
	isResumeCatalogUnavailableError,
	isResumeError,
	isResumeNotFoundError,
	isResumePreconditionError,
	isRetryableResumeError,
	ResumeCatalogTimeoutError,
	type ResumeCatalogTimeoutErrorCode,
	type ResumeCatalogTimeoutErrorFields,
	ResumeCatalogUnavailableError,
	type ResumeCatalogUnavailableErrorCode,
	type ResumeCatalogUnavailableErrorFields,
	type ResumeEntryPoint,
	ResumeError,
	type ResumeErrorCode,
	type ResumeErrorFields,
	type ResumeErrorFieldValue,
	type ResumeErrorName,
	ResumeNotFoundError,
	type ResumeNotFoundErrorCode,
	type ResumeNotFoundErrorFields,
	type ResumeNotFoundReason,
	ResumePreconditionError,
	type ResumePreconditionErrorCode,
	type ResumePreconditionErrorFields,
	type ResumePreconditionProblem,
	type ResumePreconditionProblemCode,
	type ResumeSubject,
	rehydrateResumeError,
	type SerializedResumeError,
	serializeResumeError,
} from "./errors.ts";
export { isResumeFailure, resumeFailureMessage } from "./failure.ts";
export {
	RESUME_CATALOG_TIMEOUT_MS,
	type ResumeLookupTarget,
	resumeLookupError,
	resumeNotFoundError,
	withResumeLookupDeadline,
} from "./not-found.ts";
export { currentWorktreeRootMappings, mapRestoredPathAsync, type WorktreeRootMapping } from "./path-mapping.ts";

/** @deprecated Leaves the `@bastani/atomic` root in 0.12.0. A host that moves checkouts maps its own paths. */
export const withWorktreeRootMappings = pathMapping.withWorktreeRootMappings;
/** @deprecated Leaves the `@bastani/atomic` root in 0.12.0, with `withWorktreeRootMappings`. */
export const mapPathForCwd = pathMapping.mapPathForCwd;
/** @deprecated Leaves the `@bastani/atomic` root in 0.12.0, with `withWorktreeRootMappings`. */
export const mapPathForCwdAsync = pathMapping.mapPathForCwdAsync;
/** @deprecated Leaves the `@bastani/atomic` root in 0.12.0, with `withWorktreeRootMappings`. */
export const mapRestoredPath = pathMapping.mapRestoredPath;
/** @deprecated Leaves the `@bastani/atomic` root in 0.12.0. */
export const currentWorktreeRestoreNotices = pathMapping.currentWorktreeRestoreNotices;
/** @deprecated Leaves the `@bastani/atomic` root in 0.12.0, with `currentWorktreeRestoreNotices`. */
export const withWorktreeRestoreNotices = pathMapping.withWorktreeRestoreNotices;
export {
	checkResumeStoragePreconditions,
	type ResumePreflightIo,
	type ResumeStorageTarget,
	storagePreconditionProblems,
} from "./preflight.ts";
export {
	continueSessionWhereItWorked,
	type PreparedSessionResume,
	type PrepareSessionResumeOptions,
	prepareSessionResume,
	type ResumeNotice,
	resumeStoreDir,
	savedProjectTrust,
	savedProjectTrustAsync,
	sessionResumeOptions,
} from "./session-resume.ts";
export {
	type BlueprintStepExit,
	type BlueprintStepTiming,
	type CheckoutRestoreMode,
	type CheckoutRestoreTimings,
	formatResumeTimings,
	latestResumeTimings,
	RESUME_TIMINGS_TYPE,
	type RestoreFetchMode,
	type RestorePhase,
	type ResumeTimings,
} from "./timings.ts";
