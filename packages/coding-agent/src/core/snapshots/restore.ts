/**
 * Disk-image worktree restore, rollback (`rollbackSnapshot` / `restore --generation N`),
 * and fork (`forkSnapshot` / `atomic snapshots fork`) on chunked Manifest v3:
 *
 * - Refuses cross-OS or mismatched `imageFormat` before touching mounts or chain heads.
 * - Claim-free wakes: waking the current head leaves the store head at generation `G`;
 *   single-writer safety is enforced by save-time CAS (`G -> G+1`) fenced on `chain`,
 *   `generation`, `snapshotId`, and `manifestSha256`.
 * - Restoring an explicit older generation (`head.generation > G`, rollback or skipping an
 *   unacknowledged newer head): verifies objects, applies onto a reflink clone of the base, calls
 *   `mount` first (so a privileged mount helper can verify any signed expected digest), and only
 *   after `mount` succeeds publishes `G`'s content as new head `head + 1` via `publishSnapshot`
 *   and CAS, reporting `skippedUnacknowledged: head.generation`.
 * - Fork supports both stored-generation forks (`fromChain`, same-store or cross-prefix with two
 *   credentials, publishing generation 1 through `publishSnapshot` and refusing if target already
 *   has a head) and local-worktree forks (`newChain: true` without `fromChain`, saving this
 *   worktree's current local state as generation 1 of a new chain without discarding local edits).
 */

import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	DEFAULT_SNAPSHOT_GRACE_SECONDS,
	ENV_SNAPSHOTS_EXPECT,
	manifestObjectKey,
	openSnapshotObjectStore,
	type PublishSnapshotBlobInput,
	publishSnapshot,
	type ResolvedSnapshotStorageConfig,
	type SnapshotObjectStore,
	sha256Bytes,
	toOpenSnapshotObjectStoreOptions,
} from "../snapshot-storage/index.js";
import { ensureLocalBaseImage } from "./base-image.js";
import { reassembleBdiffFromChunks, runBounded } from "./bdiff-chunks.js";
import {
	extractChainHistory,
	formatHeadAdvancedMessage,
	loadImageManifestV3,
	mintWorktreeChainId,
	resolveChainKey,
	resolveEffectiveSnapshotConfig,
	saveSnapshotInternal,
} from "./capture.js";
import { imageExtensionForFormat, platformImageFormat, resolveMountController } from "./image-platform.js";
import {
	clearRestoreMarker,
	readChainMarker,
	readRestoreMarker,
	registerMountBinding,
	resolveWorktreeStateDir,
	writeChainMarker,
	writeRestoreMarker,
} from "./markers.js";
import { loadNativeBlockdiff } from "./native-blockdiff.js";
import {
	type BlockdiffImageManifestV3,
	type ForkSnapshotOptions,
	type ForkSnapshotReport,
	type RestoreSnapshotOptions,
	type RollbackSnapshotOptions,
	SnapshotError,
	type SnapshotGenerationRecord,
	type SnapshotRestorePhase,
	type SnapshotRestoreProgress,
	type SnapshotRestoreReport,
	type SnapshotSdkOptions,
	toSnapshotError,
} from "./types.js";

const PROGRESS_HEARTBEAT_MS = 4000;

function defaultWriterId(): string {
	const host =
		hostname()
			.replace(/[^A-Za-z0-9._-]/gu, "_")
			.slice(0, 48) || "host";
	return `${host}-${process.pid}-${randomUUID().slice(0, 8)}`;
}

function parseExpectOption(explicit: unknown, env: NodeJS.ProcessEnv | undefined): unknown {
	if (explicit !== undefined) return explicit;
	const raw = (env ?? process.env)[ENV_SNAPSHOTS_EXPECT]?.trim();
	if (!raw) return undefined;
	try {
		return JSON.parse(raw);
	} catch {
		return raw;
	}
}

function findGenerationRecord(
	history: readonly SnapshotGenerationRecord[],
	target: { readonly generation?: number; readonly snapshotId?: string },
	chain: string,
): SnapshotGenerationRecord {
	const found = history.find(
		(entry) =>
			(target.generation !== undefined && entry.generation === target.generation) ||
			(target.snapshotId !== undefined && entry.snapshotId === target.snapshotId),
	);
	if (!found) {
		const label =
			target.generation !== undefined ? `generation ${target.generation}` : `snapshot "${target.snapshotId}"`;
		throw new SnapshotError({
			code: "base-unavailable",
			message: `Target ${label} was not found in chain "${chain}" history (available generations: ${history.map((h) => h.generation).join(", ") || "none"}).`,
			retryable: false,
		});
	}
	return found;
}

export interface InternalRestoreSnapshotOptions extends RestoreSnapshotOptions {
	readonly defaultChain?: string;
	readonly cli?: SnapshotSdkOptions;
	readonly rpc?: SnapshotSdkOptions;
	readonly onAfterMarkerWritten?: () => Promise<void> | void;
}

/**
 * Restores a chain's latest snapshot (claim-free, leaving store head at `G`) or restores an
 * explicit generation (`options.generation` / `options.snapshotId`). When the store head is newer
 * than the requested generation, mounts FIRST (so a mount helper verifies the expected digest) and
 * only then publishes the restored generation as a new head `head + 1` via CAS.
 */
export async function restoreSnapshot(options: RestoreSnapshotOptions): Promise<SnapshotRestoreReport> {
	return restoreSnapshotInternal(options);
}

/** Convenience wrapper for explicit rollback to an earlier (or later) generation or snapshotId. */
export async function rollbackSnapshot(options: RollbackSnapshotOptions): Promise<SnapshotRestoreReport> {
	return restoreSnapshotInternal({
		cwd: options.cwd,
		chain: options.chain,
		...(typeof options.to === "number" ? { generation: options.to } : { snapshotId: options.to }),
		into: options.into,
		imagePath: options.imagePath,
		expect: options.expect,
		verifyBase: options.verifyBase,
		snapshots: options.snapshots,
		mountController: options.mountController,
		agentDir: options.agentDir,
		env: options.env,
		onProgress: options.onProgress,
		signal: options.signal,
	});
}

export async function restoreSnapshotInternal(options: InternalRestoreSnapshotOptions): Promise<SnapshotRestoreReport> {
	const started = performance.now();
	const mountPoint = resolve(options.into ?? options.cwd);
	const requestedSpecific = options.generation !== undefined || options.snapshotId !== undefined;

	let config: ResolvedSnapshotStorageConfig;
	try {
		config = await resolveEffectiveSnapshotConfig({
			cwd: mountPoint,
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
		return { status: "conversation-only", why: "error", message: err.message, error: err };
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

	const localFormat = platformImageFormat();
	const controller = resolveMountController({
		mountController: options.mountController ?? options.snapshots?.mountController,
		mountHelper: config.mountHelper,
	});
	const expectPayload = parseExpectOption(options.expect, options.env);
	let store: SnapshotObjectStore | undefined;
	let tempDir: string | undefined;
	let heartbeat: ReturnType<typeof setInterval> | undefined;

	try {
		const { worktreeId, stateDir } = await resolveWorktreeStateDir(config.imageDir, mountPoint);
		await mkdir(stateDir, { recursive: true });
		const localMarker = await readChainMarker(stateDir);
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

		const headManifest = await loadImageManifestV3(
			store,
			headState.head.snapshotId,
			headState.head.manifestSha256,
			options.signal,
		);
		const fullHistory = extractChainHistory(headManifest, headState.head.generation, headState.head.manifestSha256);

		let manifestToApply = headManifest;
		let targetGenNumber = headState.head.generation;
		if (requestedSpecific) {
			const record = findGenerationRecord(
				fullHistory,
				{ generation: options.generation, snapshotId: options.snapshotId },
				chain,
			);
			targetGenNumber = record.generation;
			manifestToApply =
				record.snapshotId === headManifest.snapshotId
					? headManifest
					: await loadImageManifestV3(store, record.snapshotId, record.manifestSha256, options.signal);
		}

		const isOlderThanHead =
			requestedSpecific &&
			(targetGenNumber !== headState.head.generation || manifestToApply.snapshotId !== headManifest.snapshotId);

		// Same-OS enforcement (`OsMismatchNeverRestores`): refuse BEFORE touching mounts or CAS!
		if (manifestToApply.os !== process.platform || manifestToApply.imageFormat !== localFormat) {
			const osErr = new SnapshotError({
				code: "os-mismatch",
				message:
					`This worktree snapshot was created on ${manifestToApply.os} (${manifestToApply.imageFormat}) and cannot be mounted on ${process.platform} (${localFormat}). ` +
					"Continuing conversation-only.",
				retryable: false,
			});
			return {
				status: "conversation-only",
				why: "os-mismatch",
				message: osErr.message,
				error: osErr,
			};
		}

		const existingRestoreMarker = await readRestoreMarker(stateDir);
		const targetImagePath = options.imagePath
			? resolve(options.imagePath)
			: (localMarker?.imagePath ?? join(stateDir, `worktree${imageExtensionForFormat(localFormat)}`));

		// Already current fast-path (when waking the current head and marker matches).
		if (
			!isOlderThanHead &&
			!existingRestoreMarker &&
			localMarker !== undefined &&
			localMarker.chain === chain &&
			localMarker.generation === headState.head.generation &&
			localMarker.snapshotId === headState.head.snapshotId &&
			localMarker.manifestSha256 === headState.head.manifestSha256
		) {
			const mounted = typeof controller.isMounted === "function" ? await controller.isMounted(mountPoint) : true;
			if (!mounted) {
				await mkdir(mountPoint, { recursive: true });
				await controller.mount({
					imagePath: targetImagePath,
					mountPoint,
					format: localFormat,
					...(expectPayload !== undefined ? { expect: expectPayload } : {}),
					signal: options.signal,
				});
			}
			return {
				status: "current",
				snapshotId: headManifest.snapshotId,
				chain,
				generation: headState.head.generation,
				baseId: headManifest.base.baseId,
			};
		}

		// When restoring an explicit older generation (`head.generation > G`):
		// 1. If this worktree already holds a chain marker for this chain that doesn't match the head, refuse.
		// 2. Pre-touch base + every chunk before touching mounts so missing objects fail cleanly.
		const requiredRollbackObjects: { readonly key: string; readonly sha256: string }[] = [];
		const rollbackStampMap = new Map<string, number | undefined>();
		if (isOlderThanHead) {
			if (
				localMarker &&
				localMarker.chain === chain &&
				localMarker.generation > 0 &&
				(localMarker.generation !== headState.head.generation ||
					localMarker.snapshotId !== headState.head.snapshotId ||
					localMarker.manifestSha256 !== headState.head.manifestSha256)
			) {
				throw new SnapshotError({
					code: "chain-conflict",
					conflict: "head-advanced",
					headGeneration: headState.head.generation,
					expectedGeneration: localMarker.generation,
					headUpdatedAt: headState.head.updatedAt,
					message: formatHeadAdvancedMessage({
						chain,
						headGeneration: headState.head.generation,
						expectedGeneration: localMarker.generation,
						headUpdatedAt: headState.head.updatedAt,
					}),
					retryable: false,
				});
			}
			requiredRollbackObjects.push(
				{ key: manifestToApply.base.compactKey, sha256: manifestToApply.base.compactSha256 },
				...manifestToApply.diff.chunks.map((c) => ({ key: c.dataKey, sha256: c.dataSha256 })),
			);
			const storeRef = store;
			await runBounded(
				requiredRollbackObjects,
				16,
				async (obj): Promise<void> => {
					const touched = await storeRef.touch(obj.key, {
						expectedSha256: obj.sha256,
						signal: options.signal,
					});
					if (!touched) {
						throw new SnapshotError({
							code: "base-unavailable",
							message: `Cannot restore chain "${chain}" generation ${targetGenNumber}: object "${obj.key}" is no longer in storage.`,
							retryable: false,
						});
					}
					const meta = await storeRef.head(obj.key, { signal: options.signal });
					rollbackStampMap.set(obj.key, meta?.lastModified ? meta.lastModified.getTime() : undefined);
				},
				options.signal,
			);
		}

		const restoreTimeIso = new Date().toISOString();
		const targetFinalGeneration = isOlderThanHead ? headState.head.generation + 1 : headState.head.generation;

		// Write interrupted-wake marker BEFORE unmounting or replacing the local image (`NeverSavedFromTornRestore`).
		await writeRestoreMarker(stateDir, {
			version: 2,
			chain,
			snapshotId: manifestToApply.snapshotId,
			generation: targetFinalGeneration,
			startedAt: restoreTimeIso,
		});
		if (options.onAfterMarkerWritten) {
			await options.onAfterMarkerWritten();
		}

		let currentPhase: SnapshotRestorePhase = "base-download";
		let bytesDone = 0;
		let bytesTotal = manifestToApply.diff.storedBytes;
		const emitProgress = (override?: Partial<SnapshotRestoreProgress>): void => {
			if (!options.onProgress) return;
			if (override?.phase !== undefined) currentPhase = override.phase;
			if (override?.bytesDone !== undefined) bytesDone = override.bytesDone;
			if (override?.bytesTotal !== undefined) bytesTotal = override.bytesTotal;
			options.onProgress({
				phase: currentPhase,
				bytesDone,
				bytesTotal,
				filesDone: currentPhase === "mount" ? 1 : 0,
				filesTotal: 1,
			});
		};
		emitProgress({ phase: "base-download", bytesDone: 0, bytesTotal: manifestToApply.base.compactBytes });
		if (options.onProgress) {
			heartbeat = setInterval(() => emitProgress(), PROGRESS_HEARTBEAT_MS);
			heartbeat.unref?.();
		}

		await controller.unmount({ imagePath: targetImagePath, mountPoint, format: localFormat, signal: options.signal });

		// Step 1: ensure local verified base image.
		const ensuredBase = await ensureLocalBaseImage(
			store,
			{ ...manifestToApply.base, imageFormat: manifestToApply.imageFormat },
			{
				baseCacheDir: config.baseCacheDir,
				verifyBase: options.verifyBase,
				onProgress: (p) => emitProgress(p),
				signal: options.signal,
			},
		);

		// Step 2: download all chunks in parallel, verify every chunk, and reassemble ONE `BDIFFv1\0`
		// on the same filesystem as `targetImagePath` so `blockdiffApply` uses `copy_file_range` reflinks!
		const tmpRoot = join(dirname(targetImagePath), ".atomic-restore-tmp");
		await mkdir(tmpRoot, { recursive: true });
		tempDir = await mkdtemp(join(tmpRoot, "wake-"));

		const reassembledBdiffPath = join(tempDir, "reassembled.bdiff");
		emitProgress({ phase: "diff-download", bytesDone: 0, bytesTotal: manifestToApply.diff.storedBytes });
		await reassembleBdiffFromChunks(store, {
			targetSize: manifestToApply.imageBytes,
			baseSize: manifestToApply.base.imageBytes,
			chunkSizeBytes: manifestToApply.diff.chunkSizeBytes,
			chunks: manifestToApply.diff.chunks,
			outBdiffPath: reassembledBdiffPath,
			concurrency: 16,
			onChunkDone: (_chunk, done, total) =>
				emitProgress({ phase: "diff-download", bytesDone: done, bytesTotal: total }),
			signal: options.signal,
		});
		emitProgress({
			phase: "diff-download",
			bytesDone: manifestToApply.diff.storedBytes,
			bytesTotal: manifestToApply.diff.storedBytes,
		});

		// Step 3: ONE `blockdiffApply` onto a reflink clone of the cached read-only base.
		emitProgress({ phase: "apply", bytesDone: 0, bytesTotal: manifestToApply.diff.diffDataBytes });
		await mkdir(dirname(targetImagePath), { recursive: true });
		const native = loadNativeBlockdiff();
		const applied = await native.blockdiffApply({
			bdiffInput: reassembledBdiffPath,
			targetFile: targetImagePath,
			baseFile: ensuredBase.filePath,
			verify: Boolean(manifestToApply.diff.targetRawSha256),
		});
		if (manifestToApply.diff.targetRawSha256 && applied.targetSha256 !== manifestToApply.diff.targetRawSha256) {
			throw new SnapshotError({
				code: "corrupt",
				message: `Restored worktree image checksum mismatch (expected ${manifestToApply.diff.targetRawSha256}, got ${applied.targetSha256 ?? "none"}).`,
				retryable: false,
			});
		}
		// Cached bases are stored read-only (0444); ensure the restored worktree image is writable.
		await chmod(targetImagePath, process.platform === "win32" ? 0o666 : 0o600);
		emitProgress({
			phase: "apply",
			bytesDone: manifestToApply.diff.diffDataBytes,
			bytesTotal: manifestToApply.diff.diffDataBytes,
		});

		// Step 4: mount the restored disk image FIRST (so privileged mount helper verifies signed expected digest + xfs_repair).
		emitProgress({
			phase: "mount",
			bytesDone: manifestToApply.diff.diffDataBytes,
			bytesTotal: manifestToApply.diff.diffDataBytes,
		});
		await mkdir(mountPoint, { recursive: true });
		await controller.mount({
			imagePath: targetImagePath,
			mountPoint,
			format: localFormat,
			...(expectPayload !== undefined ? { expect: expectPayload } : {}),
			signal: options.signal,
		});

		// Step 5: ONLY AFTER `mount` succeeds, if restoring an explicit older generation (`head > G`),
		// publish `G`'s content as new head `head + 1` via `publishSnapshot`'s 4 rules + CAS!
		// Normal / claim-free wake leaves the store head untouched at `headState.head.generation`.
		let finalSnapshotId = headState.head.snapshotId;
		let finalManifestSha256 = headState.head.manifestSha256;
		let finalGeneration = headState.head.generation;
		let skippedUnacknowledged: number | undefined;

		if (isOlderThanHead) {
			const storeRef = store;
			const newGen = headState.head.generation + 1;
			const newSnapshotId = `snap-${sha256Bytes(new TextEncoder().encode(`rollback\0${restoreTimeIso}\0${manifestToApply.snapshotId}\0${randomUUID()}`)).slice(0, 32)}`;
			const keptHistory =
				config.keepGenerations !== undefined
					? fullHistory.slice(Math.max(0, fullHistory.length - Math.max(0, config.keepGenerations - 1)))
					: fullHistory;

			const rollbackManifest: BlockdiffImageManifestV3 = {
				...manifestToApply,
				chain,
				snapshotId: newSnapshotId,
				generation: newGen,
				baseId: manifestToApply.base.baseId,
				createdAt: restoreTimeIso,
				rolledBackFromGeneration: targetGenNumber,
				history: keptHistory,
			};
			const rollbackManifestBytes = new TextEncoder().encode(JSON.stringify(rollbackManifest));
			const rollbackManifestKey = manifestObjectKey(newSnapshotId);
			const halfGraceMs = Math.floor((DEFAULT_SNAPSHOT_GRACE_SECONDS * 1000) / 2);
			let manifestTimeMs: number | undefined;

			const guardedStore: SnapshotObjectStore = {
				storageType: storeRef.storageType,
				url: storeRef.url,
				usesHostCredential: storeRef.usesHostCredential,
				putIfAbsent: async (key, data, putOpts) => {
					const res = await storeRef.putIfAbsent(key, data, putOpts);
					if (key === rollbackManifestKey) {
						manifestTimeMs = res.storeNow?.getTime() ?? Date.now();
					}
					return res;
				},
				get: (key, opts) => storeRef.get(key, opts),
				getToFile: (key, dest, opts) => storeRef.getToFile(key, dest, opts),
				head: (key, opts) => storeRef.head(key, opts),
				touch: (key, opts) => storeRef.touch(key, opts),
				list: (prefix, opts) => storeRef.list(prefix, opts),
				listPage: (prefix, opts) => storeRef.listPage(prefix, opts),
				deleteMany: (targets, opts) => storeRef.deleteMany(targets, opts),
				getHead: (c, opts) => storeRef.getHead(c, opts),
				compareAndSwapHead: async (c, headVal, opts) => {
					if (manifestTimeMs !== undefined) {
						await runBounded(
							requiredRollbackObjects,
							16,
							async (obj): Promise<void> => {
								const prevMs = rollbackStampMap.get(obj.key);
								if (prevMs !== undefined && manifestTimeMs! - prevMs < halfGraceMs) return;
								const ok = await storeRef.touch(obj.key, {
									expectedSha256: obj.sha256,
									signal: options.signal,
								});
								if (!ok) {
									throw new SnapshotError({
										code: "base-unavailable",
										message: `Rollback object "${obj.key}" disappeared before head CAS; rollback aborted safely.`,
										retryable: false,
									});
								}
							},
							options.signal,
						);
					}
					return storeRef.compareAndSwapHead(c, headVal, opts);
				},
				close: () => storeRef.close(),
			};

			try {
				const published = await publishSnapshot(guardedStore, {
					snapshotId: newSnapshotId,
					blobs: [],
					manifestBytes: rollbackManifestBytes,
					chain: {
						chainId: chain,
						writerId: defaultWriterId(),
						baseFingerprint: manifestToApply.base.rawSha256,
						expectedHeadGeneration: headState.head.generation,
						expectedEtag: headState.etag,
						expectedGeneration: headState.generation,
						updatedAt: restoreTimeIso,
					},
					signal: options.signal,
				});
				finalSnapshotId = newSnapshotId;
				finalManifestSha256 = published.manifestSha256;
				finalGeneration = published.headGeneration ?? newGen;
				skippedUnacknowledged = headState.head.generation;
			} catch (casErr) {
				await controller.unmount({ imagePath: targetImagePath, mountPoint, format: localFormat }).catch(() => {});
				const mapped = toSnapshotError(casErr);
				if (mapped.code === "chain-conflict") {
					const latest = await storeRef.getHead(chain, { signal: options.signal }).catch(() => undefined);
					const latestGen = latest?.head.generation ?? headState.head.generation + 1;
					throw new SnapshotError({
						code: "chain-conflict",
						conflict: "head-advanced",
						headGeneration: latestGen,
						expectedGeneration: headState.head.generation,
						...(latest?.head.updatedAt ? { headUpdatedAt: latest.head.updatedAt } : {}),
						message: formatHeadAdvancedMessage({
							chain,
							headGeneration: latestGen,
							expectedGeneration: headState.head.generation,
							headUpdatedAt: latest?.head.updatedAt,
						}),
						retryable: false,
						cause: casErr,
					});
				}
				throw casErr;
			}
		}

		await writeChainMarker(stateDir, {
			version: 2,
			worktreeId,
			chain,
			...(config.storage ? { storageUrl: config.storage } : {}),
			generation: finalGeneration,
			snapshotId: finalSnapshotId,
			manifestSha256: finalManifestSha256,
			baseId: manifestToApply.base.baseId,
			baseRawSha256: manifestToApply.base.rawSha256,
			imagePath: targetImagePath,
			mountPoint,
			imageFormat: localFormat,
			imageBytes: applied.targetSize,
			engine: manifestToApply.engine,
			lastRawBdiffSha256: manifestToApply.diff.rawBdiffSha256,
			updatedAt: restoreTimeIso,
		});
		await registerMountBinding(config.imageDir, mountPoint, worktreeId);
		await clearRestoreMarker(stateDir);

		return {
			status: "restored",
			snapshotId: finalSnapshotId,
			chain,
			generation: finalGeneration,
			baseId: manifestToApply.base.baseId,
			imagePath: targetImagePath,
			bytes: manifestToApply.diff.storedBytes,
			usedReflink: applied.usedReflink,
			baseCacheHit: ensuredBase.cacheHit,
			files: 1,
			ms: Math.round(performance.now() - started),
			...(skippedUnacknowledged !== undefined ? { skippedUnacknowledged } : {}),
			omitted: [],
			notPreserved: [],
		};
	} catch (error) {
		const err = toSnapshotError(error);
		if (
			err.code === "chain-conflict" ||
			err.code === "base-unavailable" ||
			err.code === "wrong-base" ||
			err.code === "corrupt" ||
			err.code === "privileges" ||
			err.code === "credentials-missing" ||
			err.code === "credentials-invalid" ||
			err.code === "credentials-expired" ||
			err.code === "access-denied" ||
			err.code === "unreachable" ||
			err.code === "throttled"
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

/**
 * Forks either:
 * 1. A stored generation from `options.fromChain` into a brand-new chain (`options.chain` or
 *    minted `wt-<16-hex>`), leaving the source chain untouched (supporting same-store AND
 *    cross-prefix / two-credential forks under `publishSnapshot`'s 4 rules); OR
 * 2. This worktree's current local image state (`options.newChain: true` without `options.fromChain`)
 *    into generation 1 of a brand-new chain — the one-step recovery after `head-advanced`!
 */
export async function forkSnapshot(options: ForkSnapshotOptions): Promise<ForkSnapshotReport> {
	const started = performance.now();
	const cwd = resolve(options.into ?? options.cwd ?? process.cwd());

	// Local worktree fork (`atomic snapshots fork --new-chain`): save this worktree's current state
	// onto generation 1 of a brand-new chain without touching or overwriting the advanced chain!
	if (!options.fromChain) {
		if (!options.newChain) {
			throw new SnapshotError({
				code: "no-chain",
				message:
					"Specify --from-chain <source> to fork a stored generation, or --new-chain to fork this worktree's local state into a new chain.",
				retryable: false,
			});
		}
		const targetConfig = await resolveEffectiveSnapshotConfig({
			cwd,
			agentDir: options.agentDir,
			env: options.env,
			sdk: options.snapshots,
			chainOverride: options.chain,
			requireStorageWhenEnabled: false,
		});
		const { stateDir } = await resolveWorktreeStateDir(targetConfig.imageDir, cwd);
		const priorMarker = await readChainMarker(stateDir);
		const targetChain = options.chain?.trim() || mintWorktreeChainId();
		const saved = await saveSnapshotInternal({
			cwd,
			chain: targetChain,
			newChain: true,
			reason: "manual",
			imagePath: options.imagePath,
			baseImagePath: options.baseImagePath,
			snapshots: { ...(options.snapshots ?? {}), enabled: true, chain: targetChain },
			mountController: options.mountController,
			agentDir: options.agentDir,
			env: options.env,
			signal: options.signal,
		});
		if (!saved.saved) {
			throw saved.error;
		}
		return {
			chain: saved.chain,
			generation: 1,
			snapshotId: saved.snapshotId,
			baseId: saved.baseId,
			forkedFrom: {
				chain: priorMarker?.chain ?? "local",
				generation: priorMarker?.generation ?? 0,
				snapshotId: priorMarker?.snapshotId ?? "",
			},
			ms: Math.round(performance.now() - started),
		};
	}

	const targetConfig = await resolveEffectiveSnapshotConfig({
		cwd,
		agentDir: options.agentDir,
		env: options.env,
		sdk: options.snapshots,
		chainOverride: options.chain,
		requireStorageWhenEnabled: false,
	});
	if (!targetConfig.storage) {
		throw new SnapshotError({
			code: "no-storage",
			message: "Configure snapshots.storage (or pass --storage <url>) before forking a snapshot chain.",
			retryable: false,
		});
	}

	const sourceConfig = options.fromSnapshots
		? await resolveEffectiveSnapshotConfig({
				cwd,
				agentDir: options.agentDir,
				env: options.env,
				sdk: options.fromSnapshots,
				requireStorageWhenEnabled: false,
			})
		: targetConfig;
	if (!sourceConfig.storage) {
		throw new SnapshotError({
			code: "no-storage",
			message: "Source snapshot storage URL is required to fork a snapshot chain.",
			retryable: false,
		});
	}

	const targetChain = targetConfig.chain?.trim() || mintWorktreeChainId();
	const targetStore = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(targetConfig, options.env));
	const sameStore = sourceConfig.storage === targetConfig.storage && !options.fromSnapshots;
	const sourceStore = sameStore
		? targetStore
		: await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(sourceConfig, options.env));

	const tmpRoot = join(targetConfig.imageDir, ".atomic-fork-tmp");
	let tempDir: string | undefined;

	try {
		// 1. Refuse immediately if target chain already has a live head!
		const existingTargetHead = await targetStore.getHead(targetChain, { signal: options.signal });
		if (existingTargetHead) {
			throw new SnapshotError({
				code: "chain-conflict",
				conflict: "head-advanced",
				headGeneration: existingTargetHead.head.generation,
				expectedGeneration: 0,
				headUpdatedAt: existingTargetHead.head.updatedAt,
				message: `Target fork chain "${targetChain}" already has a live head (generation ${existingTargetHead.head.generation}); fork refuses to overwrite an existing chain.`,
				retryable: false,
			});
		}

		// 2. Read source chain head & resolve target generation manifest.
		const sourceHead = await sourceStore.getHead(options.fromChain, { signal: options.signal });
		if (!sourceHead) {
			throw new SnapshotError({
				code: "base-unavailable",
				message: `Source chain "${options.fromChain}" has no snapshots to fork.`,
				retryable: false,
			});
		}
		const sourceHeadManifest = await loadImageManifestV3(
			sourceStore,
			sourceHead.head.snapshotId,
			sourceHead.head.manifestSha256,
			options.signal,
		);
		const sourceHistory = extractChainHistory(
			sourceHeadManifest,
			sourceHead.head.generation,
			sourceHead.head.manifestSha256,
		);
		const sourceRecord =
			options.generation !== undefined || options.snapshotId !== undefined
				? findGenerationRecord(
						sourceHistory,
						{ generation: options.generation, snapshotId: options.snapshotId },
						options.fromChain,
					)
				: sourceHistory[sourceHistory.length - 1]!;

		const sourceManifest =
			sourceRecord.snapshotId === sourceHeadManifest.snapshotId
				? sourceHeadManifest
				: await loadImageManifestV3(
						sourceStore,
						sourceRecord.snapshotId,
						sourceRecord.manifestSha256,
						options.signal,
					);

		// 3. Copy missing objects (base + chunks) into target prefix with SHA-256 verification and
		//    publish through `publishSnapshot`'s exact 4 rules (Rule 1 re-stamp dedupes, manifest last,
		//    Rule 3 post-manifest re-stamp, gen-1 `If-None-Match` head CAS)!
		await mkdir(tmpRoot, { recursive: true });
		tempDir = await mkdtemp(join(tmpRoot, "fork-"));

		const requiredObjects: { readonly key: string; readonly sha256: string; readonly size: number }[] = [
			{
				key: sourceManifest.base.compactKey,
				sha256: sourceManifest.base.compactSha256,
				size: sourceManifest.base.compactBytes,
			},
			...sourceManifest.diff.chunks.map((c) => ({
				key: c.dataKey,
				sha256: c.dataSha256,
				size: c.dataBytes,
			})),
		];
		const uniqueObjects = [...new Map(requiredObjects.map((o) => [o.key, o])).values()];

		const blobsToPublish: PublishSnapshotBlobInput[] = [];
		const restampTrackers: {
			readonly key: string;
			readonly sha256: string;
			readonly size: number;
			readonly stampMs: number | undefined;
		}[] = [];

		await runBounded(
			uniqueObjects,
			16,
			async (obj): Promise<void> => {
				// If object ALREADY exists in target prefix, re-stamp it (Rule 1) instead of copying!
				const targetTouched = await targetStore.touch(obj.key, {
					expectedSha256: obj.sha256,
					signal: options.signal,
				});
				if (targetTouched) {
					const meta = await targetStore.head(obj.key, { signal: options.signal });
					restampTrackers.push({
						key: obj.key,
						sha256: obj.sha256,
						size: obj.size,
						stampMs: meta?.lastModified ? meta.lastModified.getTime() : undefined,
					});
					return;
				}
				// Missing from target prefix: fetch & verify exact SHA-256 from source store, aborting if missing!
				const tmpObjPath = join(tempDir!, `${obj.sha256}.obj`);
				const found = await sourceStore.getToFile(obj.key, tmpObjPath, {
					expectedSha256: obj.sha256,
					signal: options.signal,
				});
				if (!found) {
					throw new SnapshotError({
						code: "base-unavailable",
						message: `Cannot fork chain "${options.fromChain}" generation ${sourceRecord.generation}: source object "${obj.key}" is missing (it may have been pruned; retry the fork).`,
						retryable: true,
					});
				}
				blobsToPublish.push({
					sha256: obj.sha256,
					size: obj.size,
					source: { filePath: tmpObjPath, size: obj.size },
				});
			},
			options.signal,
		);

		const createdAt = new Date().toISOString();
		const forkedSnapshotId = `snap-${sha256Bytes(new TextEncoder().encode(`fork\0${createdAt}\0${sourceManifest.snapshotId}\0${randomUUID()}`)).slice(0, 32)}`;
		const forkedFrom = {
			chain: options.fromChain,
			generation: sourceRecord.generation,
			snapshotId: sourceRecord.snapshotId,
		};
		const forkedManifest: BlockdiffImageManifestV3 = {
			...sourceManifest,
			chain: targetChain,
			snapshotId: forkedSnapshotId,
			generation: 1,
			baseId: sourceManifest.base.baseId,
			createdAt,
			forkedFrom,
			history: [],
		};
		const forkedManifestBytes = new TextEncoder().encode(JSON.stringify(forkedManifest));
		const forkedManifestKey = manifestObjectKey(forkedSnapshotId);
		const halfGraceMs = Math.floor((DEFAULT_SNAPSHOT_GRACE_SECONDS * 1000) / 2);
		let manifestTimeMs: number | undefined;

		const guardedTargetStore: SnapshotObjectStore = {
			storageType: targetStore.storageType,
			url: targetStore.url,
			usesHostCredential: targetStore.usesHostCredential,
			putIfAbsent: async (key, data, putOpts) => {
				const res = await targetStore.putIfAbsent(key, data, putOpts);
				if (key === forkedManifestKey) {
					manifestTimeMs = res.storeNow?.getTime() ?? Date.now();
				}
				return res;
			},
			get: (key, opts) => targetStore.get(key, opts),
			getToFile: (key, dest, opts) => targetStore.getToFile(key, dest, opts),
			head: (key, opts) => targetStore.head(key, opts),
			touch: (key, opts) => targetStore.touch(key, opts),
			list: (prefix, opts) => targetStore.list(prefix, opts),
			listPage: (prefix, opts) => targetStore.listPage(prefix, opts),
			deleteMany: (targets, opts) => targetStore.deleteMany(targets, opts),
			getHead: (c, opts) => targetStore.getHead(c, opts),
			compareAndSwapHead: async (c, headVal, opts) => {
				if (manifestTimeMs !== undefined && restampTrackers.length > 0) {
					await runBounded(
						restampTrackers,
						16,
						async (t): Promise<void> => {
							if (t.stampMs !== undefined && manifestTimeMs! - t.stampMs < halfGraceMs) return;
							const ok = await targetStore.touch(t.key, {
								expectedSha256: t.sha256,
								signal: options.signal,
							});
							if (!ok) {
								throw new SnapshotError({
									code: "base-unavailable",
									message: `Fork target object "${t.key}" disappeared before head publish; fork aborted safely.`,
									retryable: true,
								});
							}
						},
						options.signal,
					);
				}
				return targetStore.compareAndSwapHead(c, headVal, opts);
			},
			close: () => targetStore.close(),
		};

		await publishSnapshot(guardedTargetStore, {
			snapshotId: forkedSnapshotId,
			blobs: blobsToPublish,
			manifestBytes: forkedManifestBytes,
			chain: {
				chainId: targetChain,
				writerId: defaultWriterId(),
				baseFingerprint: sourceManifest.base.rawSha256,
				expectedHeadGeneration: 0,
				updatedAt: createdAt,
			},
			signal: options.signal,
		});

		let restored: SnapshotRestoreReport | undefined;
		if (options.cwd !== undefined || options.into !== undefined) {
			restored = await restoreSnapshotInternal({
				cwd: options.cwd ?? cwd,
				into: options.into,
				chain: targetChain,
				imagePath: options.imagePath,
				expect: options.expect,
				verifyBase: options.verifyBase,
				snapshots: { ...(options.snapshots ?? {}), enabled: true, storage: targetConfig.storage },
				mountController: options.mountController,
				agentDir: options.agentDir,
				env: options.env,
				onProgress: options.onProgress,
				signal: options.signal,
			});
		}

		return {
			chain: targetChain,
			generation: 1,
			snapshotId: forkedSnapshotId,
			baseId: sourceManifest.base.baseId,
			forkedFrom,
			...(restored ? { restored } : {}),
			ms: Math.round(performance.now() - started),
		};
	} finally {
		if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
		await targetStore.close().catch(() => {});
		if (!sameStore) await sourceStore.close().catch(() => {});
	}
}
