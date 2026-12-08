import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "vitest";

// RFC #2884: the generated S1 supervisor, S2 command supervision and opaque capabilities are shipped exports.
// `__napiBindingTarget` is a napi-rs 3.10.x loader diagnostic (which binding artifact loaded), not a domain export.
const EXPECTED_NATIVE_EXPORTS = [
	"__napiBindingTarget",
	"AdmissionRefusalKind",
	"AdvisoryLock",
	"AgentStatus",
	"AgentTaskKind",
	"BlockdiffActiveEngine",
	"BlockdiffEngine",
	"CancelCause",
	"CommandOutputSink",
	"CommandTaskKind",
	"FileType",
	"GrepOutputMode",
	"HeldProcessDescendants",
	"HostDeathWatch",
	"HostProcess",
	"HostProcessEventKind",
	"HostSession",
	"NapiSubagentControl",
	"NapiTaskSupervisor",
	"OwnerCloseCause",
	"OwnerLease",
	"PanicOutput",
	"ProcessTreeContainment",
	"RunnerLease",
	"StdinLease",
	"SubscriptionLease",
	"TaskLease",
	"TaskSupervisor",
	"WaitLease",
	"WindowsFileIdentity",
	"WindowsProcessExitHandle",
	"WindowsTemporaryFile",
	"WorktreeFolder",
	"YieldReason",
	"PtySession",
	"SubagentControl",
	"TerminationCause",
	"blockdiffApply",
	"blockdiffBlockHashes",
	"blockdiffCloneFile",
	"blockdiffCreate",
	"blockdiffHashSegments",
	"blockdiffMeasure",
	"blockdiffProbe",
	"blockdiffVerifySegmentHashes",
	"blockdiffView",
	"cloneFile",
	"closeNativeFd",
	"containProcessTree",
	"containProcessTreeAllowingBreakaway",
	"fileSystemOf",
	"fileSystemTypeOfFd",
	"fsyncDescriptor",
	"glob",
	"grep",
	"hasExtendedAttribute",
	"hasMatch",
	"holdProcessDescendants",
	"holdWindowsProcessExit",
	"invalidateFsScanCache",
	"killSupervisedProcessTrees",
	"makeFolderPrivate",
	"monotonicClockMs",
	"mountHelperRequest",
	"mountLinuxLoopVerified",
	"nativeVersion",
	"openWorktreeFolder",
	"pendingStdinInput",
	"processCreationTime",
	"removeWindowsFileOlderThan",
	"pinWindowsFile",
	"secretScanFind",
	"windowsClockTick",
	"readWindowsClockProbe",
	"renameNoReplace",
	"renameNoReplaceAsync",
	"renameReplacingAsync",
	"search",
	"setPanicOutput",
	"signalIgnored",
	"startHostProcess",
	"startHostProcessAsync",
	"syncVolume",
	"takePanicMessages",
	"terminateProcessCreatedAt",
	"tryAdvisoryLock",
	"tryAdvisoryLockAsync",
	"trySharedAdvisoryLock",
	"trySharedAdvisoryLockAsync",
	"watchProcessUntilHostDies",
	"watchSessionEnd",
	"windowsDirectorySecurity",
	"windowsDirectorySecurityAsync",
	"worktreeListing",
] as const;

const requireNativeBinding = process.env.ATOMIC_REQUIRE_NATIVE_BINDING_SMOKE === "1";
let binding: object | undefined;
let loadError: Error | undefined;
try {
	binding = createRequire(import.meta.url)("@bastani/atomic-natives") as object;
} catch (error) {
	loadError = error instanceof Error ? error : new Error(String(error));
}

describe("Atomic native binding export contract", () => {
	it.skipIf(!requireNativeBinding && !binding)("loads the host binding with exactly the supported exports", () => {
		if (!binding) throw loadError ?? new Error("Native binding is required but unavailable");
		assert.deepEqual(Object.keys(binding).sort(), [...EXPECTED_NATIVE_EXPORTS].sort());
	});
});
