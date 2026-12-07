/**
 * Lazy loader for `@bastani/atomic-natives` blockdiff, secret-scan and host mount-helper bindings using
 * `createModuleRequire` so the compiled CLI respects Atomic's binary-boundary import gates.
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
	MountHelperRequestOptions,
	MountHelperResponse,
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
	fileSystemTypeOfFd(fd: number): number;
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
		typeof binding.fileSystemTypeOfFd !== "function"
	) {
		throw new Error("Atomic's native module does not export blockdiff bindings. Rebuild or reinstall Atomic.");
	}
	cachedBinding = binding as NativeBlockdiffBinding;
	return cachedBinding;
}
