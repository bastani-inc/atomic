/**
 * In-place worktree restore / wake (`restoreSnapshot`) on Cognition's blockdiff.
 *
 * Upholds:
 * - `WakeEqualsSleep` + `RestoreExact`: reproduces contents, deletions, modes, executable bits,
 *   and symlinks byte-for-byte on the same OS.
 * - `SingleWriterChain`: claims chain ownership by advancing generation via conditional CAS
 *   BEFORE mutating the worktree; simultaneous double wake gets `chain-conflict`.
 * - `NeverSavedFromTornRestore`: writes `<gitDir>/atomic-snapshot-restore.json` before touching
 *   worktree files and clears it only after the restore finishes.
 * - `NoWrongBase` + `ChecksumVerifiedOnRead`: verifies every object's SHA-256 on download,
 *   verifies base size & SHA-256 inside `blockdiffApply`, and verifies `targetSha256` before
 *   moving each file into place.
 * - `CrossOSRestore`: maps metadata that cannot carry across OSes (Windows executable bits and
 *   uncreatable symlinks -> `notPreserved`; Windows reserved names and case collisions -> `omitted`).
 * - Emits `onProgress` at least every 5 seconds while bytes move.
 */

import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, rename, rm, symlink, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { BlockdiffApplyOptions, BlockdiffApplyResult } from "@bastani/atomic-natives";
import { createModuleRequire } from "../../utils/module-require.js";
import {
	openSnapshotObjectStore,
	type ResolvedSnapshotStorageConfig,
	type SnapshotObjectStore,
	toOpenSnapshotObjectStoreOptions,
} from "../snapshot-storage/index.js";
import { loadManifestV2, resolveChainKey, resolveEffectiveSnapshotConfig, scanWorktreeState } from "./capture.js";
import { acquireBaseCommit, inspectRepository, materializeRawHeadBlob, runGitAsync } from "./git-base.js";
import {
	clearRestoreMarker,
	readChainMarker,
	readRestoreMarker,
	writeChainMarker,
	writeRestoreMarker,
} from "./markers.js";
import { findCaseInsensitiveCollisions, isSafeRepoRelPath, windowsPathIncompatibility } from "./policy.js";
import {
	type RestoreSnapshotOptions,
	SnapshotError,
	type SnapshotNotPreserved,
	type SnapshotOmission,
	type SnapshotRestoreProgress,
	type SnapshotRestoreReport,
	type SnapshotSdkOptions,
	toSnapshotError,
} from "./types.js";

interface NativeBlockdiffApplyBinding {
	blockdiffApply(options: BlockdiffApplyOptions): Promise<BlockdiffApplyResult>;
}

const NATIVE_PACKAGE = "@bastani/atomic-natives";
let cachedApplyNative: NativeBlockdiffApplyBinding | undefined;

function loadNativeBlockdiffApply(): NativeBlockdiffApplyBinding {
	if (cachedApplyNative !== undefined) return cachedApplyNative;
	const binding = createModuleRequire(import.meta.url)(NATIVE_PACKAGE) as Partial<NativeBlockdiffApplyBinding>;
	if (typeof binding.blockdiffApply !== "function") {
		throw new Error("Atomic's native module does not export blockdiff bindings. Rebuild or reinstall Atomic.");
	}
	cachedApplyNative = binding as NativeBlockdiffApplyBinding;
	return cachedApplyNative;
}

const PROGRESS_HEARTBEAT_MS = 4000;

function defaultWriterId(): string {
	const host =
		hostname()
			.replace(/[^A-Za-z0-9._-]/gu, "_")
			.slice(0, 48) || "host";
	return `${host}-${process.pid}-${randomUUID().slice(0, 8)}`;
}

async function copyAtomic(srcPath: string, destPath: string, mode?: number): Promise<void> {
	await mkdir(dirname(destPath), { recursive: true });
	const tmp = join(dirname(destPath), `.atomic-restore-${process.pid}-${randomUUID()}.tmp`);
	try {
		await copyFile(srcPath, tmp);
		if (process.platform !== "win32" && mode !== undefined) {
			await chmod(tmp, mode & 0o777);
		}
		await rename(tmp, destPath);
	} catch (error) {
		await unlink(tmp).catch(() => {});
		throw error;
	}
}

export interface InternalRestoreSnapshotOptions extends RestoreSnapshotOptions {
	readonly defaultChain?: string;
	readonly cli?: SnapshotSdkOptions;
	readonly rpc?: SnapshotSdkOptions;
	/** Internal test hook invoked after the restore marker is written and before restore completes. */
	readonly onAfterMarkerWritten?: () => Promise<void> | void;
}

export async function restoreSnapshot(options: RestoreSnapshotOptions): Promise<SnapshotRestoreReport> {
	return restoreSnapshotInternal(options);
}

export async function restoreSnapshotInternal(options: InternalRestoreSnapshotOptions): Promise<SnapshotRestoreReport> {
	const started = performance.now();
	const targetCwd = resolve(options.into ?? options.cwd);

	let config: ResolvedSnapshotStorageConfig;
	try {
		config = await resolveEffectiveSnapshotConfig({
			cwd: targetCwd,
			agentDir: options.agentDir,
			env: options.env,
			cli: options.cli,
			sdk: options.snapshots,
			rpc: options.rpc,
			chainOverride: options.chain,
			requireStorageWhenEnabled: false,
		});
	} catch (error) {
		const err = toSnapshotError(error);
		return {
			status: "conversation-only",
			why: "error",
			message: err.message,
			error: err,
		};
	}

	if (!config.enabled) {
		return {
			status: "conversation-only",
			why: "snapshots-off",
			message:
				"Worktree snapshots are turned off, so only the conversation was opened; files in this directory were left unchanged.",
		};
	}

	if (!config.storage) {
		return {
			status: "conversation-only",
			why: "no-storage",
			message:
				"Snapshots are enabled, but no snapshot storage URL is configured; the conversation continues without restoring files.",
		};
	}

	let store: SnapshotObjectStore | undefined;
	let tempDir: string | undefined;
	let heartbeat: ReturnType<typeof setInterval> | undefined;

	try {
		const repo = await inspectRepository(targetCwd, { env: options.env, signal: options.signal });
		const localMarker = await readChainMarker(repo.gitDir);
		const chain = resolveChainKey({
			config,
			defaultChain: options.defaultChain,
			markerChain: localMarker?.chain,
			mintIfMissing: false,
		});
		store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, options.env));

		const headState = await store.getHead(chain, { signal: options.signal });
		if (!headState) {
			if (options.hadLegacySnapshots) {
				return {
					status: "conversation-only",
					why: "older-format",
					message: options.legacySnapshotsAlreadyRemoved
						? "This session's saved files were made by an older Atomic and were removed; the conversation continues without them."
						: "This session's earlier worktree snapshots use an older format and are no longer restored; the conversation continues without them, and old snapshot data will be cleared after your first prompt.",
				};
			}
			return { status: "none", chain };
		}

		const manifest = await loadManifestV2(
			store,
			headState.head.snapshotId,
			headState.head.manifestSha256,
			options.signal,
		);

		const existingRestoreMarker = await readRestoreMarker(repo.gitDir);

		// Unless recovering from an interrupted wake, check whether the worktree is already current or holds unsaved local work.
		if (!existingRestoreMarker) {
			const currentScan = await scanWorktreeState(repo.repoRoot, config, {
				env: options.env,
				signal: options.signal,
			});

			if (currentScan.blockingOmitted.length === 0 && currentScan.treeDigest === manifest.treeDigest) {
				// Worktree already holds the exact head snapshot. Claim ownership if we are not already the owner.
				let generation = headState.head.generation;
				if (
					!localMarker ||
					localMarker.chain !== chain ||
					localMarker.generation !== headState.head.generation ||
					localMarker.snapshotId !== headState.head.snapshotId ||
					localMarker.manifestSha256 !== headState.head.manifestSha256
				) {
					const nextGeneration = headState.head.generation + 1;
					const nowIso = new Date().toISOString();
					await store.compareAndSwapHead(
						chain,
						{
							...headState.head,
							generation: nextGeneration,
							writerId: defaultWriterId(),
							updatedAt: nowIso,
						},
						{
							expectedHeadGeneration: headState.head.generation,
							expectedEtag: headState.etag,
							expectedGeneration: headState.generation,
							signal: options.signal,
						},
					);
					generation = nextGeneration;
					await writeChainMarker(repo.gitDir, {
						version: 1,
						chain,
						...(config.storage ? { storageUrl: config.storage } : {}),
						generation,
						snapshotId: manifest.snapshotId,
						manifestSha256: headState.head.manifestSha256,
						baseFingerprint: manifest.baseFingerprint,
						head: manifest.head,
						treeDigest: manifest.treeDigest,
						engine: manifest.engine,
						updatedAt: nowIso,
						...(manifest.omitted && manifest.omitted.length > 0 ? { omitted: manifest.omitted } : {}),
					});
				}
				return {
					status: "current",
					snapshotId: manifest.snapshotId,
					chain,
					generation,
				};
			}

			// Never overwrite unsaved local work that differs from both the remote head and our last saved/woken marker.
			const hasLocalEdits = currentScan.changedPaths.length > 0 || currentScan.omitted.length > 0;
			const matchesLastKnownLocal = localMarker !== undefined && localMarker.treeDigest === currentScan.treeDigest;
			if (hasLocalEdits && !matchesLastKnownLocal) {
				return {
					status: "kept",
					snapshotId: manifest.snapshotId,
					chain,
					why: "own-work",
					message: "Kept your unsaved local changes instead of overwriting the worktree with the remote snapshot.",
				};
			}
		}

		// Claim chain ownership BEFORE mutating the worktree (`SingleWriterChain`).
		const claimedGeneration = headState.head.generation + 1;
		const claimTimeIso = new Date().toISOString();
		await store.compareAndSwapHead(
			chain,
			{
				...headState.head,
				generation: claimedGeneration,
				writerId: defaultWriterId(),
				updatedAt: claimTimeIso,
			},
			{
				expectedHeadGeneration: headState.head.generation,
				expectedEtag: headState.etag,
				expectedGeneration: headState.generation,
				signal: options.signal,
			},
		);

		// Write interrupted-wake marker BEFORE touching any worktree file (`NeverSavedFromTornRestore`).
		await writeRestoreMarker(repo.gitDir, {
			version: 1,
			chain,
			snapshotId: manifest.snapshotId,
			generation: claimedGeneration,
			startedAt: claimTimeIso,
		});
		if (options.onAfterMarkerWritten) {
			await options.onAfterMarkerWritten();
		}

		const stagingParent = join(repo.gitDir, "atomic-snapshot-tmp");
		await mkdir(stagingParent, { recursive: true });
		tempDir = await mkdtemp(join(stagingParent, "restore-"));

		const bytesTotal = manifest.files.reduce((sum, f) => sum + f.targetSize, 0);
		const filesTotal = manifest.files.length;
		let bytesDone = 0;
		let filesDone = 0;
		const emitProgress = (): void => {
			if (!options.onProgress) return;
			const progress: SnapshotRestoreProgress = {
				bytesDone,
				bytesTotal,
				filesDone,
				filesTotal,
			};
			options.onProgress(progress);
		};
		emitProgress();
		if (options.onProgress) {
			heartbeat = setInterval(emitProgress, PROGRESS_HEARTBEAT_MS);
			heartbeat.unref?.();
		}

		// Step 1: acquire the exact base commit (`baseFrom` -> process git remote -> manifest bundle -> `base-unavailable`).
		await acquireBaseCommit(repo.repoRoot, manifest, {
			baseFrom: config.baseFrom,
			store,
			tempDir,
			env: options.env,
			signal: options.signal,
		});

		// Verify the commit's tree matches manifest.tree (`NoWrongBase`).
		const treeCheck = await runGitAsync(["rev-parse", "--verify", `${manifest.head}^{tree}`], {
			cwd: repo.repoRoot,
			env: options.env,
			signal: options.signal,
		});
		if (treeCheck.exitCode !== 0 || treeCheck.stdout.toString("utf8").trim() !== manifest.tree) {
			throw new SnapshotError({
				code: "wrong-base",
				message: `Commit ${manifest.head} tree does not match snapshot manifest base tree ${manifest.tree}.`,
				retryable: false,
			});
		}

		// Step 2: check out the exact base commit cleanly and clear stale untracked files.
		const checkoutArgs = manifest.branch
			? ["checkout", "--force", "-B", manifest.branch, manifest.head]
			: ["checkout", "--force", "--detach", manifest.head];
		const checkoutRes = await runGitAsync(checkoutArgs, {
			cwd: repo.repoRoot,
			env: options.env,
			signal: options.signal,
		});
		if (checkoutRes.exitCode !== 0) {
			throw new SnapshotError({
				code: "io",
				message: `Failed to check out base commit ${manifest.head}: ${checkoutRes.stderr}`,
				retryable: false,
			});
		}
		await runGitAsync(["clean", "-fd"], {
			cwd: repo.repoRoot,
			env: options.env,
			signal: options.signal,
		});

		const notPreserved: SnapshotNotPreserved[] = [...manifest.notPreserved];
		const omitted: SnapshotOmission[] = [...(manifest.omitted ?? [])];
		const isWindows = process.platform === "win32";
		const collidingCasePaths = isWindows
			? findCaseInsensitiveCollisions([
					...manifest.files.map((f) => f.path),
					...manifest.symlinks.map((s) => s.path),
				])
			: new Set<string>();

		// Step 3: apply deletions from manifest.
		for (const relPath of manifest.deleted) {
			if (!isSafeRepoRelPath(relPath)) continue;
			await rm(join(repo.repoRoot, relPath), { force: true, recursive: true }).catch(() => {});
		}

		// Step 4: apply every file entry with verified SHA-256 and exact base verification.
		let restoredFiles = 0;
		for (const entry of manifest.files) {
			options.signal?.throwIfAborted();
			if (!isSafeRepoRelPath(entry.path)) {
				throw new SnapshotError({
					code: "corrupt",
					message: `Snapshot manifest contains unsafe path "${entry.path}".`,
					retryable: false,
				});
			}

			if (isWindows) {
				const incompat = windowsPathIncompatibility(entry.path);
				if (incompat) {
					omitted.push({ reason: incompat, path: entry.path, bytes: entry.targetSize });
					filesDone += 1;
					emitProgress();
					continue;
				}
				if (collidingCasePaths.has(entry.path)) {
					omitted.push({ reason: "case-collision", path: entry.path, bytes: entry.targetSize });
					filesDone += 1;
					emitProgress();
					continue;
				}
				if (entry.executable) {
					notPreserved.push({ kind: "executable-bit", path: entry.path });
				}
			}

			const destPath = join(repo.repoRoot, entry.path);
			await mkdir(dirname(destPath), { recursive: true });
			const downloadedObj = join(tempDir, `${randomUUID()}.obj`);
			const found = await store.getToFile(entry.dataKey, downloadedObj, {
				expectedSha256: entry.dataSha256,
				signal: options.signal,
			});
			if (!found) {
				throw new SnapshotError({
					code: "corrupt",
					message: `Snapshot data object "${entry.dataKey}" for "${entry.path}" is missing from storage.`,
					retryable: false,
				});
			}

			try {
				if (entry.encoding === "bdiff") {
					let baseFile: string | undefined;
					if (entry.baseBlobOid) {
						const base = await materializeRawHeadBlob(repo.repoRoot, repo.gitDir, entry.baseBlobOid, {
							env: options.env,
							signal: options.signal,
						});
						if (entry.baseSha256 && base.sha256 !== entry.baseSha256) {
							throw new SnapshotError({
								code: "wrong-base",
								message: `Base blob SHA-256 mismatch for "${entry.path}" (expected ${entry.baseSha256}, got ${base.sha256}).`,
								retryable: false,
							});
						}
						baseFile = base.filePath;
					}

					const applied = await loadNativeBlockdiffApply().blockdiffApply({
						bdiffInput: downloadedObj,
						targetFile: destPath,
						...(baseFile ? { baseFile } : {}),
						...(entry.baseSha256 ? { expectedBaseSha256: entry.baseSha256 } : {}),
						verify: true,
					});
					if (applied.targetSha256 !== entry.targetSha256) {
						throw new SnapshotError({
							code: "corrupt",
							message: `Restored file "${entry.path}" checksum mismatch (expected ${entry.targetSha256}, got ${applied.targetSha256 ?? "none"}).`,
							retryable: false,
						});
					}
					if (!isWindows) {
						await chmod(destPath, entry.mode & 0o777);
					}
				} else {
					if (entry.dataSha256 !== entry.targetSha256) {
						throw new SnapshotError({
							code: "corrupt",
							message: `Raw snapshot entry "${entry.path}" digest mismatch in manifest.`,
							retryable: false,
						});
					}
					await copyAtomic(downloadedObj, destPath, entry.mode);
				}
			} finally {
				await unlink(downloadedObj).catch(() => {});
			}

			restoredFiles += 1;
			filesDone += 1;
			bytesDone += entry.targetSize;
			emitProgress();
		}

		// Step 5: restore symlinks (reporting Windows symlink refusal in `notPreserved`).
		for (const link of manifest.symlinks) {
			if (!isSafeRepoRelPath(link.path)) continue;
			if (isWindows) {
				const incompat = windowsPathIncompatibility(link.path);
				if (incompat || collidingCasePaths.has(link.path)) {
					omitted.push({ reason: incompat ?? "case-collision", path: link.path });
					continue;
				}
			}
			const destPath = join(repo.repoRoot, link.path);
			await mkdir(dirname(destPath), { recursive: true });
			await rm(destPath, { force: true, recursive: true }).catch(() => {});
			try {
				await symlink(link.target, destPath);
			} catch (error) {
				if (isWindows) {
					notPreserved.push({ kind: "symlink", path: link.path, target: link.target });
				} else {
					throw toSnapshotError(error);
				}
			}
		}

		// Step 6: write local chain marker with claimed generation and clear interrupted-wake marker.
		await writeChainMarker(repo.gitDir, {
			version: 1,
			chain,
			...(config.storage ? { storageUrl: config.storage } : {}),
			generation: claimedGeneration,
			snapshotId: manifest.snapshotId,
			manifestSha256: headState.head.manifestSha256,
			baseFingerprint: manifest.baseFingerprint,
			head: manifest.head,
			treeDigest: manifest.treeDigest,
			engine: manifest.engine,
			updatedAt: claimTimeIso,
			...(manifest.omitted && manifest.omitted.length > 0 ? { omitted: manifest.omitted } : {}),
		});
		await clearRestoreMarker(repo.gitDir);

		return {
			status: "restored",
			snapshotId: manifest.snapshotId,
			chain,
			generation: claimedGeneration,
			files: restoredFiles,
			bytes: bytesDone,
			ms: Math.round(performance.now() - started),
			notPreserved,
			omitted,
		};
	} catch (error) {
		const err = toSnapshotError(error);
		// Hard conflict/base/corrupt errors propagate to callers so hosts can map `chain-conflict` -> `session-held` retry.
		if (
			err.code === "chain-conflict" ||
			err.code === "base-unavailable" ||
			err.code === "wrong-base" ||
			err.code === "corrupt" ||
			err.code === "credentials-missing" ||
			err.code === "credentials-invalid" ||
			err.code === "credentials-expired" ||
			err.code === "access-denied" ||
			err.code === "unreachable" ||
			err.code === "throttled" ||
			err.code === "not-a-repository" ||
			err.code === "unborn-head"
		) {
			throw err;
		}
		return {
			status: "conversation-only",
			why: "error",
			message: err.message,
			error: err,
		};
	} finally {
		if (heartbeat) clearInterval(heartbeat);
		if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
		if (store) await store.close().catch(() => {});
	}
}
