/**
 * Lazy loader for `@bastani/atomic-natives` blockdiff, secret-scan, host mount-helper, volume-sync, file-clone and no-replace
 * rename bindings using `createModuleRequire` so the compiled CLI respects Atomic's binary-boundary import gates.
 */

import type {
	BlockdiffApplyOptions,
	BlockdiffApplyResult,
	BlockdiffCapabilities,
	BlockdiffCreateOptions,
	BlockdiffCreateResult,
	BlockdiffMeasureOptions,
	BlockdiffMeasureResult,
	BlockdiffSegmentCheckResult,
	BlockdiffSegmentHashesResult,
	CloneFileOutcome,
	MountHelperRequestOptions,
	MountHelperResponse,
	MountLinuxLoopOptions,
	MountLinuxLoopOutcome,
	SecretScanMatch,
	SecretScanOptions,
} from "@bastani/atomic-natives";
import { createModuleRequire } from "../../utils/module-require.js";

export interface NativeBlockdiffBinding {
	blockdiffProbe(directory: string): Promise<BlockdiffCapabilities>;
	blockdiffCreate(options: BlockdiffCreateOptions): Promise<BlockdiffCreateResult>;
	blockdiffApply(options: BlockdiffApplyOptions): Promise<BlockdiffApplyResult>;
	blockdiffCloneFile(source: string, destination: string): Promise<boolean>;
	blockdiffMeasure(options: BlockdiffMeasureOptions): Promise<BlockdiffMeasureResult>;
	blockdiffHashSegments(filePath: string, segmentBytes: number): Promise<BlockdiffSegmentHashesResult>;
	blockdiffVerifySegmentHashes(
		filePath: string,
		expectedSha256: string,
		segmentBytes: number,
		segmentStates: string[],
		maxThreads: number,
	): Promise<BlockdiffSegmentCheckResult>;
	secretScanFind(options: SecretScanOptions): Promise<SecretScanMatch | undefined | null>;
	mountHelperRequest(options: MountHelperRequestOptions): Promise<MountHelperResponse>;
	closeNativeFd(fd: number): void;
	/** macOS: writes what is still in memory for the volume holding `path` to its disk, and waits until it is there. */
	syncVolume(path: string): Promise<void>;
	/** macOS: creates `destination` as an APFS clone of the regular file at `source`, and says which file it cloned or why it failed. */
	cloneFile(
		source: string,
		destination: string,
		expectedDevice?: string,
		expectedInode?: string,
	): Promise<CloneFileOutcome>;
	/** Moves `from` to `to` only while nothing is at `to`; `false`, with nothing moved, when something is there. */
	renameNoReplaceAsync(from: string, to: string): Promise<boolean>;
	fileSystemTypeOfFd(fd: number): number;
	/**
	 * Linux: attaches a verified worktree image by pinned file descriptor (`LOOP_CONFIGURE` with
	 * `LO_FLAGS_AUTOCLEAR`, `offset = 0`, `sizelimit = 0`, read-write) and mounts it as XFS.
	 * Optional so older native bindings degrade cleanly to direct `mount -o loop` verification.
	 */
	mountLinuxLoopVerified?: (options: MountLinuxLoopOptions) => Promise<MountLinuxLoopOutcome>;
}

const NATIVE_PACKAGE = "@bastani/atomic-natives";
let cachedBinding: NativeBlockdiffBinding | undefined;

export function loadNativeBlockdiff(): NativeBlockdiffBinding {
	if (cachedBinding !== undefined) return cachedBinding;
	const binding = createModuleRequire(import.meta.url)(NATIVE_PACKAGE) as Partial<NativeBlockdiffBinding>;
	if (
		typeof binding.blockdiffProbe !== "function" ||
		typeof binding.blockdiffCreate !== "function" ||
		typeof binding.blockdiffApply !== "function" ||
		typeof binding.blockdiffCloneFile !== "function" ||
		typeof binding.blockdiffMeasure !== "function" ||
		typeof binding.blockdiffHashSegments !== "function" ||
		typeof binding.blockdiffVerifySegmentHashes !== "function" ||
		typeof binding.secretScanFind !== "function" ||
		typeof binding.mountHelperRequest !== "function" ||
		typeof binding.closeNativeFd !== "function" ||
		typeof binding.syncVolume !== "function" ||
		typeof binding.cloneFile !== "function" ||
		typeof binding.renameNoReplaceAsync !== "function" ||
		typeof binding.fileSystemTypeOfFd !== "function"
	) {
		throw new Error("Atomic's native module does not export blockdiff bindings. Rebuild or reinstall Atomic.");
	}
	cachedBinding = binding as NativeBlockdiffBinding;
	return cachedBinding;
}
