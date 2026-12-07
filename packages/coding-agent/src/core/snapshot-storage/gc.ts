/**
 * Snapshot publication (a snapshot is saved only once its objects are durable, and one writer
 * advances a chain at a time) and mark-and-sweep garbage collection (safe under concurrent writes,
 * and never deleting an object a manifest or head references).
 *
 * Modeled on restic's forget/prune bucket-root separation and kopia's two-phase server-time
 * mark-and-sweep, with zero `list`, `delete`, or lock calls on the writer hot path so
 * prefix-scoped `sp=rcw` credentials work cleanly.
 *
 * Four load-bearing safety rules hold across concurrent writers and collectors:
 * 1. Writers re-stamp deduped objects (`touch` -> updates store timestamp and precondition token).
 * 2. Collectors delete candidates conditionally with the precondition token observed during scan.
 * 3. After the manifest PUT succeeds at store clock `m`, writers re-stamp (or re-create if gone)
 *    any blob whose last put/touch store time `t` satisfies `m - t >= graceSeconds / 2`, before
 *    advancing the chain head and reporting `saved`.
 * 4. Collectors perform a second manifest+head mark pass before deleting any candidate.
 *
 * Rule 2 needs a store that refuses a delete whose precondition a re-stamp made stale. Before it marks anything, the
 * collector checks this on a probe object; where the store does not refuse it, the collector deletes (data objects
 * and manifests alike) only when the caller confirms that no save runs during the collection (`noActiveWriters`).
 */

import { randomUUID } from "node:crypto";
import { readWithoutKeyRefusal } from "./encryption.js";
import { SnapshotStoreError } from "./errors.js";
import { sleepAbortable } from "./retry.js";
import { sha256Bytes } from "./stream-utils.js";
import {
	assertSha256Hex,
	dataObjectKey,
	gcLockObjectKey,
	isDataObjectKey,
	manifestObjectKey,
	type SnapshotByteSource,
	type SnapshotChainHead,
	type SnapshotDeleteFailure,
	type SnapshotDeleteManyResult,
	type SnapshotDeleteTarget,
	type SnapshotObjectMeta,
	type SnapshotObjectStore,
	sha256FromDataObjectKey,
} from "./types.js";

export const DEFAULT_SNAPSHOT_GRACE_SECONDS = 3600;
/** Shortest grace `cleanup` accepts without `noActiveWriters`: the age past which writers re-stamp reused objects. */
export const MIN_SAFE_SNAPSHOT_GRACE_SECONDS = DEFAULT_SNAPSHOT_GRACE_SECONDS / 2;
export const DEFAULT_PUBLISH_CONCURRENCY = 32;
const DEFAULT_GC_LOCK_TTL_SECONDS = 900;
const DELETE_FENCE_PROBE_PREFIX = "locks/probe-";
/** Last-Modified has one-second resolution, so the probe re-stamps its object in a later second than the put. */
const DELETE_FENCE_PROBE_WAIT_MS = 1100;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
/** Listed keys outside these shapes are never read as marks and never deleted. */
const HEAD_OBJECT_KEY = /^heads\/([A-Za-z0-9._-]+)\.json$/u;
const MANIFEST_OBJECT_KEY = /^manifests\/[A-Za-z0-9._-]+\.json$/u;
const BASE_OBJECT_KEY = /^bases\/[A-Za-z0-9._-]+\.json$/u;
const GC_LOCK_OBJECT_KEY = /^locks\/gc-[A-Za-z0-9._-]+\.json$/u;
/** A probe key carries its collector's lock ID and the attempt number. */
const DELETE_FENCE_PROBE_OBJECT_KEY = /^locks\/probe-([A-Za-z0-9._-]+)-[12]\.json$/u;
const GC_LOCK_PREFIX = "locks/gc-";

/** The manifest key a snapshot id read from storage names, or `undefined` when the id is malformed. */
function canonicalManifestKey(snapshotId: unknown): string | undefined {
	if (typeof snapshotId !== "string") return undefined;
	try {
		return manifestObjectKey(snapshotId);
	} catch {
		return undefined;
	}
}

async function runBoundedPool<T>(
	items: readonly T[],
	concurrency: number,
	parentSignal: AbortSignal | undefined,
	fn: (item: T, index: number, signal: AbortSignal) => Promise<void>,
): Promise<void> {
	if (items.length === 0) return;
	parentSignal?.throwIfAborted();
	const controller = new AbortController();
	const onParentAbort = () => controller.abort(parentSignal?.reason ?? new Error("Operation aborted"));
	parentSignal?.addEventListener("abort", onParentAbort, { once: true });

	const workerCount = Math.min(Math.max(1, Math.floor(concurrency)), items.length);
	let nextIndex = 0;
	let firstError: unknown;
	let hasError = false;

	const worker = async (): Promise<void> => {
		while (!hasError) {
			if (controller.signal.aborted) return;
			const idx = nextIndex++;
			if (idx >= items.length) return;
			try {
				await fn(items[idx]!, idx, controller.signal);
			} catch (error) {
				if (!hasError) {
					hasError = true;
					firstError = error;
					controller.abort(error);
				}
				return;
			}
		}
	};

	try {
		await Promise.all(Array.from({ length: workerCount }, () => worker()));
		if (hasError) throw firstError;
	} finally {
		parentSignal?.removeEventListener("abort", onParentAbort);
	}
}

export interface PublishSnapshotBlobInput {
	readonly sha256: string;
	readonly size: number;
	readonly source: SnapshotByteSource;
}

export interface PublishSnapshotChainInput {
	readonly chainId: string;
	readonly writerId: string;
	readonly baseFingerprint: string;
	readonly expectedHeadGeneration: number;
	readonly expectedEtag?: string;
	readonly expectedGeneration?: string;
	readonly updatedAt?: string;
}

export interface PublishSnapshotOptions {
	readonly snapshotId: string;
	readonly blobs: readonly PublishSnapshotBlobInput[];
	readonly manifestBytes: Uint8Array;
	readonly chain?: PublishSnapshotChainInput;
	/**
	 * Collector grace this save protects against. After the manifest, the save re-stamps every object at least half
	 * this old, and never waits longer than half the default (1800 s), the shortest grace a collector accepts while
	 * saves run. Default 3600 s.
	 */
	readonly graceSeconds?: number;
	/** Maximum concurrent blob uploads / re-stamps. Default 32. */
	readonly concurrency?: number;
	readonly signal?: AbortSignal;
}

export interface PublishSnapshotResult {
	readonly snapshotId: string;
	readonly manifestKey: string;
	readonly manifestSha256: string;
	readonly uploadedBlobs: number;
	readonly dedupedBlobs: number;
	readonly restampedBlobs: number;
	readonly headGeneration?: number;
	readonly headEtag?: string;
}

export async function putManifest(
	store: SnapshotObjectStore,
	snapshotId: string,
	bytes: Uint8Array,
	options?: { readonly sha256?: string; readonly signal?: AbortSignal },
): Promise<{ readonly key: string; readonly sha256: string; readonly created: boolean; readonly storeNow?: Date }> {
	const key = manifestObjectKey(snapshotId);
	const sha256 = options?.sha256 !== undefined ? assertSha256Hex(options.sha256, store.url) : sha256Bytes(bytes);
	const res = await store.putIfAbsent(key, bytes, {
		sha256,
		size: bytes.byteLength,
		contentType: "application/json",
		signal: options?.signal,
	});
	return { key, sha256, created: res.created, storeNow: res.storeNow };
}

export async function getManifest(
	store: SnapshotObjectStore,
	snapshotId: string,
	options?: { readonly expectedSha256?: string; readonly signal?: AbortSignal },
): Promise<Uint8Array | undefined> {
	return store.get(manifestObjectKey(snapshotId), {
		expectedSha256: options?.expectedSha256,
		signal: options?.signal,
	});
}

export async function forgetManifest(
	store: SnapshotObjectStore,
	snapshotId: string,
	options?: { readonly signal?: AbortSignal },
): Promise<void> {
	const res = await store.deleteMany([manifestObjectKey(snapshotId)], { signal: options?.signal });
	if (res.failed.length > 0) {
		const failure = res.failed[0]!;
		throw new SnapshotStoreError({
			code: "unreachable",
			storageUrl: store.url,
			key: failure.key,
			operation: "forgetManifest",
			summary: `Failed to delete manifest "${failure.key}": ${failure.message}`,
			hint: "Check delete permissions on the snapshot storage prefix.",
			retryable: false,
		});
	}
}

/**
 * Refuses an object that client-side encryption wrote, read from a store opened without it: the collector stops on
 * the setting to change, deleting nothing, instead of reporting the object as damaged.
 */
function refuseReadWithoutKey(raw: Uint8Array, storageUrl: string, key: string, operation: string): void {
	const refusal = readWithoutKeyRefusal(raw, storageUrl);
	if (refusal === undefined) return;
	throw new SnapshotStoreError({
		code: "invalid-setting",
		storageUrl,
		key,
		operation,
		summary: refusal.summary,
		hint: refusal.hint,
		retryable: false,
	});
}

/**
 * Extracts every referenced `data/sha256/<2-hex>/<64-hex>` key from a snapshot manifest JSON.
 * Walks known manifest reference fields defensively so every schema version's live blobs are marked.
 */
/**
 * Whether a manifest of `version` describes one generation of a chain: v3, one diff against its base, or v4, a stack of
 * layers whose `blobs` name every layer's chunks. Their `history` names the chain's retained generations, and one a live
 * head has moved past may be pruned.
 */
function isChainManifestVersion(version: unknown): boolean {
	return version === 3 || version === 4;
}

export function extractManifestDataKeys(manifestBytes: Uint8Array, storageUrl = "", key = ""): Set<string> {
	refuseReadWithoutKey(manifestBytes, storageUrl, key, "parseManifest");
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(manifestBytes));
	} catch (error) {
		throw new SnapshotStoreError({
			code: "corrupt",
			storageUrl,
			key,
			operation: "parseManifest",
			summary: `Snapshot manifest "${key}" is not valid JSON`,
			hint: "Aborted garbage collection so objects referenced by an unreadable manifest are never deleted.",
			retryable: false,
			cause: error,
		});
	}
	if (typeof parsed !== "object" || parsed === null) {
		throw new SnapshotStoreError({
			code: "corrupt",
			storageUrl,
			key,
			operation: "parseManifest",
			summary: `Snapshot manifest "${key}" must be a JSON object`,
			hint: "Aborted garbage collection so objects referenced by an unreadable manifest are never deleted.",
			retryable: false,
		});
	}

	const keys = new Set<string>();
	const addRef = (value: unknown): void => {
		if (typeof value !== "string") return;
		if (SHA256_HEX.test(value)) {
			keys.add(dataObjectKey(value));
			return;
		}
		if (sha256FromDataObjectKey(value) !== undefined) {
			keys.add(value);
		}
	};

	const walk = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const item of node) walk(item);
			return;
		}
		if (typeof node !== "object" || node === null) return;
		for (const [prop, val] of Object.entries(node as Record<string, unknown>)) {
			if (prop === "blobs" || prop === "dataKeys" || prop === "blobHashes" || prop === "objectKeys") {
				if (Array.isArray(val)) {
					for (const entry of val) {
						if (typeof entry === "string") addRef(entry);
						else walk(entry);
					}
					continue;
				}
			}
			if (
				prop === "sha256" ||
				prop === "blobSha256" ||
				prop === "diffSha256" ||
				prop === "baseSha256" ||
				prop === "payloadSha256" ||
				prop === "bundleSha256" ||
				prop === "dataKey" ||
				prop === "blobKey" ||
				prop === "key" ||
				prop === "hash"
			) {
				addRef(val);
			}
			if (typeof val === "object" && val !== null) {
				walk(val);
			}
		}
	};

	walk(parsed);
	return keys;
}

/**
 * Returns the compact base object key named by a prepared base record (`bases/<baseId>.json`).
 * Throws `corrupt` when the record is unreadable or its key and hash disagree, so the collector
 * stops before deleting anything a base may still need.
 */
function extractBaseCompactKey(recordBytes: Uint8Array, storageUrl = "", key = ""): string {
	refuseReadWithoutKey(recordBytes, storageUrl, key, "parseBaseRecord");
	const corrupt = (summary: string, cause?: unknown): SnapshotStoreError =>
		new SnapshotStoreError({
			code: "corrupt",
			storageUrl,
			key,
			operation: "parseBaseRecord",
			summary,
			hint: "Aborted garbage collection so the objects a prepared base needs are never deleted.",
			retryable: false,
			cause,
		});
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(recordBytes));
	} catch (error) {
		throw corrupt(`Prepared base record "${key}" is not valid JSON`, error);
	}
	if (typeof parsed !== "object" || parsed === null) {
		throw corrupt(`Prepared base record "${key}" must be a JSON object`);
	}
	const { compactKey, compactSha256 } = parsed as { readonly compactKey?: unknown; readonly compactSha256?: unknown };
	if (
		typeof compactSha256 !== "string" ||
		!SHA256_HEX.test(compactSha256) ||
		typeof compactKey !== "string" ||
		compactKey !== dataObjectKey(compactSha256)
	) {
		throw corrupt(`Prepared base record "${key}" does not name its compact object as data/sha256/<compactSha256>`);
	}
	return compactKey;
}

/**
 * Publishes a complete snapshot durably using ONLY hot-path operations (`putIfAbsent`, `touch`,
 * `compareAndSwapHead` — zero `list`, zero `delete`, zero writer locks):
 *
 * 1. Uploads every data object and re-stamps any deduped object (`created: false`).
 * 2. Writes the immutable manifest last and records the manifest store clock `m`.
 * 3. Re-stamps (or re-creates if gone) any blob whose last put/touch store time `τ` has
 *    `m - τ >= min(graceSeconds, DEFAULT_SNAPSHOT_GRACE_SECONDS) / 2`, closing slow-writer stalls against concurrent GC.
 * 4. Conditionally advances the chain head (one writer wins), if a chain is provided.
 */
export async function publishSnapshot(
	store: SnapshotObjectStore,
	options: PublishSnapshotOptions,
): Promise<PublishSnapshotResult> {
	const graceSeconds = options.graceSeconds ?? DEFAULT_SNAPSHOT_GRACE_SECONDS;
	if (!Number.isSafeInteger(graceSeconds) || graceSeconds < 0) {
		throw new SnapshotStoreError({
			code: "invalid-setting",
			storageUrl: store.url,
			operation: "publishSnapshot",
			summary: `Invalid graceSeconds value ${String(graceSeconds)}`,
			hint: "graceSeconds must be a non-negative integer.",
			retryable: false,
		});
	}
	const halfGraceMs = Math.floor((Math.min(graceSeconds, DEFAULT_SNAPSHOT_GRACE_SECONDS) * 1000) / 2);
	const concurrency = options.concurrency ?? DEFAULT_PUBLISH_CONCURRENCY;
	if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
		throw new SnapshotStoreError({
			code: "invalid-setting",
			storageUrl: store.url,
			operation: "publishSnapshot",
			summary: `Invalid publishSnapshot concurrency value ${String(concurrency)}`,
			hint: "concurrency must be a positive integer.",
			retryable: false,
		});
	}

	let uploadedBlobs = 0;
	let dedupedBlobs = 0;
	let restampedBlobs = 0;

	const uniqueBlobs: { readonly input: PublishSnapshotBlobInput; readonly cleanHash: string; readonly key: string }[] =
		[];
	const seenHashes = new Set<string>();
	for (const blob of options.blobs) {
		const cleanHash = assertSha256Hex(blob.sha256, store.url);
		if (seenHashes.has(cleanHash)) continue;
		seenHashes.add(cleanHash);
		uniqueBlobs.push({ input: blob, cleanHash, key: dataObjectKey(cleanHash) });
	}

	const blobStates: { readonly input: PublishSnapshotBlobInput; readonly key: string; lastStoreTimeMs: number }[] =
		new Array(uniqueBlobs.length);
	/** Monotonic store clock observed strictly BEFORE initiating future uploads/touches (lower-bound anchor). */
	let priorStoreNowMs: number | undefined;
	const observeStoreNow = (date: Date | undefined): void => {
		if (date === undefined) return;
		const ms = date.getTime();
		if (priorStoreNowMs === undefined || ms > priorStoreNowMs) {
			priorStoreNowMs = ms;
		}
	};

	const lowerBoundStampMs = (beforeStoreMs: number | undefined, objectLastModified?: Date): number => {
		const lm =
			objectLastModified !== undefined && objectLastModified.getTime() > 0
				? objectLastModified.getTime()
				: undefined;
		if (beforeStoreMs !== undefined && lm !== undefined) return Math.min(beforeStoreMs, lm);
		if (lm !== undefined) return lm;
		if (beforeStoreMs !== undefined) return beforeStoreMs;
		return 0;
	};

	// Step 1: Bounded-concurrency blob uploads and dedup re-stamps while keeping
	// `priorStoreNowMs` strictly a lower-bound clock anchor captured before each op starts.
	await runBoundedPool(uniqueBlobs, concurrency, options.signal, async ({ input: blob, cleanHash, key }, idx, sig) => {
		const beforePutStoreMs = priorStoreNowMs;
		let putRes = await store.putIfAbsent(key, blob.source, {
			sha256: cleanHash,
			size: blob.size,
			signal: sig,
		});
		observeStoreNow(putRes.storeNow);

		// Never use a post-upload HTTP Date header as τ; anchor τ strictly at <= the object's own lastModified.
		let touchTimeMs: number;
		if (putRes.created) {
			uploadedBlobs += 1;
			if (putRes.lastModified !== undefined && putRes.lastModified.getTime() > 0) {
				touchTimeMs = lowerBoundStampMs(beforePutStoreMs, putRes.lastModified);
			} else {
				const createdMeta = await store.head(key, { signal: sig });
				observeStoreNow(createdMeta?.storeNow);
				touchTimeMs = lowerBoundStampMs(beforePutStoreMs, createdMeta?.lastModified);
			}
		} else {
			dedupedBlobs += 1;
			// Rule 1: Re-stamp deduped objects to rotate the precondition token and refresh age.
			const beforeTouchStoreMs = priorStoreNowMs;
			const touched = await store.touch(key, { expectedSha256: cleanHash, signal: sig });
			if (!touched) {
				// Object was collected in the race window between 412 and touch; recreate it fresh.
				putRes = await store.putIfAbsent(key, blob.source, {
					sha256: cleanHash,
					size: blob.size,
					signal: sig,
				});
				observeStoreNow(putRes.storeNow);
				if (putRes.created) {
					uploadedBlobs += 1;
					dedupedBlobs -= 1;
				}
				const recreatedMeta =
					putRes.lastModified !== undefined && putRes.lastModified.getTime() > 0
						? { lastModified: putRes.lastModified }
						: await store.head(key, { signal: sig });
				touchTimeMs = lowerBoundStampMs(beforeTouchStoreMs, recreatedMeta?.lastModified);
			} else {
				const meta = await store.head(key, { signal: sig });
				observeStoreNow(meta?.storeNow);
				// Use the object's own lastModified (never meta.storeNow from a potentially stalled HEAD).
				touchTimeMs = lowerBoundStampMs(beforeTouchStoreMs, meta?.lastModified);
			}
		}

		blobStates[idx] = { input: blob, key, lastStoreTimeMs: touchTimeMs };
	});

	// Step 2: Write manifest LAST after every referenced data object is durably committed.
	const manifestRes = await putManifest(store, options.snapshotId, options.manifestBytes, {
		signal: options.signal,
	});
	const manifestStoreTimeMs = await manifestStoreClockMs(store, manifestRes, options.signal);

	// Step 3 (Rule 3): Post-manifest re-stamp keyed on store clock `m` against lower-bound `τ` (concurrently).
	const staleStates = blobStates.filter((state) => manifestStoreTimeMs - state.lastStoreTimeMs >= halfGraceMs);
	await runBoundedPool(staleStates, concurrency, options.signal, async (state, _idx, sig) => {
		const touched = await store.touch(state.key, {
			expectedSha256: state.input.sha256,
			signal: sig,
		});
		if (!touched) {
			const recreated = await store.putIfAbsent(state.key, state.input.source, {
				sha256: state.input.sha256,
				size: state.input.size,
				signal: sig,
			});
			state.lastStoreTimeMs = lowerBoundStampMs(manifestStoreTimeMs, recreated.lastModified);
		} else {
			const meta = await store.head(state.key, { signal: sig });
			state.lastStoreTimeMs = lowerBoundStampMs(manifestStoreTimeMs, meta?.lastModified);
		}
		restampedBlobs += 1;
	});

	// Step 4: Conditionally advance chain head (one writer wins).
	let headGeneration: number | undefined;
	let headEtag: string | undefined;
	if (options.chain !== undefined) {
		const nextGen = options.chain.expectedHeadGeneration + 1;
		const nextHead: SnapshotChainHead = {
			version: 1,
			generation: nextGen,
			writerId: options.chain.writerId,
			snapshotId: options.snapshotId,
			manifestKey: manifestRes.key,
			manifestSha256: manifestRes.sha256,
			baseFingerprint: options.chain.baseFingerprint,
			updatedAt:
				options.chain.updatedAt ??
				new Date(Number.isFinite(manifestStoreTimeMs) ? manifestStoreTimeMs : Date.now()).toISOString(),
		};
		const casRes = await store.compareAndSwapHead(options.chain.chainId, nextHead, {
			expectedHeadGeneration: options.chain.expectedHeadGeneration,
			expectedEtag: options.chain.expectedEtag,
			expectedGeneration: options.chain.expectedGeneration,
			signal: options.signal,
		});
		headGeneration = nextGen;
		headEtag = casRes.etag;
	}

	return {
		snapshotId: options.snapshotId,
		manifestKey: manifestRes.key,
		manifestSha256: manifestRes.sha256,
		uploadedBlobs,
		dedupedBlobs,
		restampedBlobs,
		headGeneration,
		headEtag,
	};
}

/**
 * Store-clock time at or after the manifest became visible to collectors: the PUT's Date header, else the
 * HEAD's Date header, else the manifest's own Last-Modified. When the store reports none of these it
 * returns +Infinity, so every blob is re-stamped. The local clock is never used: it can run behind the
 * store's and skip a re-stamp a concurrent collector made necessary.
 */
async function manifestStoreClockMs(
	store: SnapshotObjectStore,
	manifestRes: { readonly key: string; readonly storeNow?: Date },
	signal: AbortSignal | undefined,
): Promise<number> {
	if (manifestRes.storeNow !== undefined) return manifestRes.storeNow.getTime();
	const meta = await store.head(manifestRes.key, { signal });
	if (meta?.storeNow !== undefined) return meta.storeNow.getTime();
	const lastModifiedMs = meta?.lastModified.getTime();
	return lastModifiedMs !== undefined && lastModifiedMs > 0 ? lastModifiedMs : Number.POSITIVE_INFINITY;
}

interface GcLockPayload {
	readonly version: 1;
	readonly gcId: string;
	readonly createdAt: string;
	readonly expiresAt: string;
}

export interface CollectSnapshotStoreGarbageOptions {
	/** Unreferenced data objects newer than this on the store clock are never deleted. Default 3600 s. */
	readonly graceSeconds?: number;
	/** Report candidates without acquiring locks or deleting anything. */
	readonly dryRun?: boolean;
	/**
	 * Chains to treat as removed, for a dry run only: as if they had no head and none of their manifests, which is
	 * what `removeSnapshotChain` leaves. A collection that deletes refuses it.
	 */
	readonly excludeChains?: ReadonlySet<string>;
	/** Additional data keys (or sha256 hashes) that must be preserved regardless of manifests. */
	readonly extraPinnedKeys?: ReadonlySet<string>;
	/** Operator GC lock TTL in seconds. Default 900 s. */
	readonly lockTtlSeconds?: number;
	/**
	 * The caller's assertion that no snapshot save runs or starts against this storage during this collection. It is
	 * required for a grace shorter than `MIN_SAFE_SNAPSHOT_GRACE_SECONDS` (writers re-stamp reused objects only when
	 * they are older than that) and on stores that do not refuse a delete whose precondition a re-stamp made stale,
	 * such as Amazon S3 general-purpose buckets and MinIO, where collection otherwise fails with
	 * `conditional-delete-unsupported` and deletes nothing. Safe only when the host has stopped every writer.
	 */
	readonly noActiveWriters?: boolean;
	readonly signal?: AbortSignal;
}

/** A reference to one generation of a chain, as a chain's head or history names it. */
export interface SnapshotGenerationRef {
	readonly chain: string;
	readonly generation: number;
	readonly snapshotId: string;
}

/**
 * A `.bdiff` layer of a manifest a collection drops (or of a chain it treats as removed) that stays stored because a kept
 * generation's layers name it. A layer is known by the SHA-256 of its whole `.bdiff`, whichever generation wrote it.
 */
export interface SnapshotKeptLayer {
	readonly rawBdiffSha256: string;
	/** Bytes its stored chunks take. */
	readonly storedBytes: number;
	/** The kept generations whose layers name it. */
	readonly keptBy: readonly SnapshotGenerationRef[];
}

/** Per-layer stored chunk sizes, used to sum distinct stored bytes across reported layers without double-counting shared chunks. */
const keptLayerChunkSizes = new WeakMap<SnapshotKeptLayer, ReadonlyMap<string, number>>();

/**
 * Total bytes of the distinct stored chunk objects referenced across `layers`, counting a chunk shared by multiple
 * layers once. Falls back to `layer.storedBytes` for synthetic layer objects not produced by `collectSnapshotStoreGarbage`.
 */
export function keptLayersStoredBytes(layers: readonly SnapshotKeptLayer[]): number {
	const seenChunks = new Map<string, number>();
	let unattributed = 0;
	for (const layer of layers) {
		const chunks = keptLayerChunkSizes.get(layer);
		if (chunks === undefined) {
			unattributed += layer.storedBytes;
			continue;
		}
		for (const [key, size] of chunks) {
			seenChunks.set(key, size);
		}
	}
	let total = unattributed;
	for (const size of seenChunks.values()) total += size;
	return total;
}

export interface CollectSnapshotStoreGarbageResult {
	readonly status: "collected" | "dry-run" | "skipped";
	readonly skipReason?: "another-cleanup-running";
	readonly dryRun: boolean;
	readonly manifestsScanned: number;
	readonly headsScanned: number;
	readonly dataObjectsScanned: number;
	readonly liveObjects: number;
	readonly candidateObjects: readonly string[];
	readonly deleted: readonly string[];
	readonly prunedManifests?: readonly string[];
	readonly skippedPrecondition: readonly string[];
	readonly failed: readonly SnapshotDeleteFailure[];
	readonly bytesReclaimed: number;
	/**
	 * The layers of the manifests this run drops (or would drop, in a dry run; with `excludeChains`, also those of the
	 * chains it treats as removed) that stay stored because a kept generation's layers name them, each once.
	 */
	readonly keptLayers?: readonly SnapshotKeptLayer[];
	/** Store clock this run observed, when the store sent a Date header or listed any object. */
	readonly storeNow?: Date;
}

function storeKindLabel(url: string): string {
	const scheme = url.slice(0, Math.max(0, url.indexOf(":"))).toLowerCase();
	if (scheme === "s3") return "S3 storage";
	if (scheme === "gs") return "Google Cloud Storage bucket";
	if (scheme === "az") return "Azure storage";
	if (scheme === "file") return "local folder";
	return "storage";
}

/** The version tokens the probe's refused delete relied on besides the time condition. */
interface DeleteFenceShape {
	readonly generation: boolean;
	readonly metageneration: boolean;
}

type DeleteFenceVerdict =
	| { readonly outcome: "enforced"; readonly fence: DeleteFenceShape }
	| { readonly outcome: "not-enforced"; readonly reason: string }
	| { readonly outcome: "interrupted"; readonly cause: "vanished" | "lock-expired" };

/**
 * The delete preconditions a collector sends on a store that refuses a stale delete: the store time (S3, Azure, local
 * folders) and, on GCS, the generation and metageneration. Never the ETag: a re-stamp keeps the ETag of an
 * unencrypted S3 object, and HTTP lets a server ignore a time condition when an `If-Match` is also present.
 */
function fencedDeleteTarget(meta: SnapshotObjectMeta): SnapshotDeleteTarget {
	return {
		key: meta.key,
		ifUnmodifiedSince: meta.lastModified,
		...(meta.generation === undefined ? {} : { ifGenerationMatch: meta.generation }),
		...(meta.metageneration === undefined ? {} : { ifMetagenerationMatch: meta.metageneration }),
	};
}

/**
 * Checks on a probe object whether the store refuses a delete whose precondition a re-stamp made stale, sending
 * exactly the preconditions that the collector's own deletes send (`fencedDeleteTarget`). The probe key carries the
 * collector's lock ID, so other collectors leave it alone while that lock is live. A probe that vanishes before its
 * delete proves nothing either way and reports `interrupted`, and so does a check that ends after the collector's lock
 * expired (`lockDeadlineMs`, on `performance.now()`), because another collector may then have removed the probe.
 */
async function probeDeleteFence(
	store: SnapshotObjectStore,
	gcId: string,
	attempt: 1 | 2,
	lockDeadlineMs: number,
	signal?: AbortSignal,
): Promise<DeleteFenceVerdict> {
	const probeKey = `${DELETE_FENCE_PROBE_PREFIX}${gcId}-${attempt}.json`;
	const bytes = new TextEncoder().encode(JSON.stringify({ version: 1, purpose: "garbage-collection delete check" }));
	try {
		await store.putIfAbsent(probeKey, bytes, {
			sha256: sha256Bytes(bytes),
			size: bytes.byteLength,
			contentType: "application/json",
			signal,
		});
		await sleepAbortable(DELETE_FENCE_PROBE_WAIT_MS, signal);
		const before = await store.head(probeKey, { signal });
		if (before === undefined || !(await store.touch(probeKey, { signal }))) {
			return { outcome: "interrupted", cause: "vanished" };
		}
		if ((await store.head(probeKey, { signal })) === undefined) return { outcome: "interrupted", cause: "vanished" };
		const res = await store.deleteMany([fencedDeleteTarget(before)], { signal });
		if (performance.now() > lockDeadlineMs) return { outcome: "interrupted", cause: "lock-expired" };
		if (res.skippedPrecondition.includes(probeKey)) {
			return {
				outcome: "enforced",
				fence: { generation: before.generation !== undefined, metageneration: before.metageneration !== undefined },
			};
		}
		if (res.deleted.includes(probeKey)) {
			return {
				outcome: "not-enforced",
				reason: "it deleted a re-stamped object using a precondition read before the re-stamp",
			};
		}
		const failure = res.failed.find((f) => f.key === probeKey);
		return {
			outcome: "not-enforced",
			reason: `it rejected a delete conditioned on the object's last-modified time (${failure?.message ?? "no answer"})`,
		};
	} finally {
		// Not tied to the caller's signal, so an aborted collection still removes its probe.
		await store.deleteMany([probeKey]).catch(() => {});
	}
}

/**
 * The collector's delete step. Data deletes and manifest prunes send the same preconditions: the fenced shape only
 * when this run's check found the store refuses a stale delete, and the version conditions every store accepts only
 * when the caller asserted that no save runs (`noActiveWriters`; Amazon S3 general-purpose buckets reject the time
 * condition). Without either, it refuses and deletes nothing, so a run that skipped the check can never delete.
 */
export async function deleteCollectedObjects(
	store: SnapshotObjectStore,
	options: {
		readonly candidates: readonly SnapshotObjectMeta[];
		readonly manifests: readonly SnapshotObjectMeta[];
		readonly probeVerdict: DeleteFenceVerdict | undefined;
		readonly noActiveWriters: boolean;
		readonly signal?: AbortSignal;
	},
): Promise<{ readonly deleteRes: SnapshotDeleteManyResult; readonly manifestDeleteRes: SnapshotDeleteManyResult }> {
	const verdict = options.probeVerdict;
	if (verdict?.outcome !== "enforced" && !options.noActiveWriters) {
		throw new SnapshotStoreError({
			code: "conditional-delete-unsupported",
			storageUrl: store.url,
			operation: "collectGarbage",
			summary: "Nothing was deleted: the check that this storage refuses a stale delete did not run",
			hint: "Run garbage collection again, or pass noActiveWriters (--no-active-writers) while no save runs against this storage.",
			retryable: false,
		});
	}
	// On a fenced store, an object listed without a version token the fence relied on (GCS ignores the time condition
	// on delete) cannot be deleted safely; it is kept and reported as skipped.
	const fence = verdict?.outcome === "enforced" ? verdict.fence : undefined;
	const unfenceable = (c: SnapshotObjectMeta): boolean =>
		fence !== undefined &&
		((fence.generation && c.generation === undefined) || (fence.metageneration && c.metageneration === undefined));
	const toDeleteTarget = (c: SnapshotObjectMeta): SnapshotDeleteTarget =>
		fence !== undefined
			? fencedDeleteTarget(c)
			: {
					key: c.key,
					...(c.etag === undefined ? {} : { ifMatchEtag: c.etag }),
					...(c.generation === undefined ? {} : { ifGenerationMatch: c.generation }),
					...(c.metageneration === undefined ? {} : { ifMetagenerationMatch: c.metageneration }),
				};
	const deleteFenced = async (objects: readonly SnapshotObjectMeta[]): Promise<SnapshotDeleteManyResult> => {
		const kept = objects.filter(unfenceable).map((c) => c.key);
		const targets = objects.filter((c) => !unfenceable(c)).map(toDeleteTarget);
		const res =
			targets.length === 0
				? { deleted: [], skippedPrecondition: [], failed: [] }
				: await store.deleteMany(targets, { signal: options.signal });
		return kept.length === 0 ? res : { ...res, skippedPrecondition: [...res.skippedPrecondition, ...kept] };
	};
	const deleteRes = await deleteFenced(options.candidates);
	const manifestDeleteRes = await deleteFenced(options.manifests);
	return { deleteRes, manifestDeleteRes };
}

/**
 * Lists every object under `prefix` with the store's clock: the first page's Date header, or else the newest
 * listed Last-Modified. A listing that returns a key outside `prefix` stops the collection. Both are at most the store's true time, so grace and lock-expiry checks err toward
 * keeping objects. The local clock is never used, since it can run ahead of the store's.
 */
async function listAllWithStoreClock(
	store: SnapshotObjectStore,
	prefix: string,
	signal?: AbortSignal,
): Promise<{ readonly objects: SnapshotObjectMeta[]; readonly storeNow?: Date }> {
	const objects: SnapshotObjectMeta[] = [];
	let cursor: string | undefined;
	let storeNow: Date | undefined;
	for (;;) {
		const page = await store.listPage(prefix, { cursor, signal });
		const stray = page.objects.find((object) => !object.key.startsWith(prefix));
		if (stray !== undefined) {
			throw new SnapshotStoreError({
				code: "corrupt",
				storageUrl: store.url,
				key: stray.key,
				operation: "collectGarbage",
				summary: `Listing "${prefix}" returned "${stray.key}", which is outside that prefix`,
				hint: "Garbage collection stopped before deleting anything. Check the storage endpoint and prefix.",
				retryable: false,
			});
		}
		storeNow ??= page.storeNow;
		objects.push(...page.objects);
		if (page.nextCursor === undefined) break;
		cursor = page.nextCursor;
	}
	return { objects, storeNow: storeNow ?? latestDate(...objects.map((object) => object.lastModified)) };
}

function latestDate(...dates: readonly (Date | undefined)[]): Date | undefined {
	let latest: Date | undefined;
	for (const date of dates) {
		if (date === undefined || !(date.getTime() > 0)) continue;
		if (latest === undefined || date.getTime() > latest.getTime()) latest = date;
	}
	return latest;
}

/**
 * Operator mark-and-sweep garbage collector over a SnapshotObjectStore prefix.
 *
 * Marks live blobs from every manifest under `manifests/`, every chain head under `heads/`, and
 * every prepared base under `bases/` (its compact object), selects unmarked objects older than
 * `graceSeconds` on the store clock, re-lists manifests, heads and bases in Mark Pass 2, and deletes
 * remaining candidates conditionally using the precondition tokens observed during scan.
 */
/** A layer a manifest names: its identity and the data keys of its chunks. */
interface ManifestLayerRef {
	readonly rawBdiffSha256: string;
	readonly dataKeys: readonly string[];
}

/**
 * The generation a v3 or v4 manifest (`raw`) describes and the layers it names: a v4 manifest's `layers`, or a v3
 * manifest's `diff`. Only canonical content-addressed chunk keys (`data/sha256/<hex64>`) are accepted, matching what
 * the collector marks. When `verifiedManifestKey` is given, `generation` is returned only when the manifest's embedded
 * `snapshotId` names that exact key. `undefined` for anything else; malformed layers are left out.
 */
export function manifestLayerRefs(
	raw: Uint8Array,
	verifiedManifestKey?: string,
): { readonly generation?: SnapshotGenerationRef; readonly layers: readonly ManifestLayerRef[] } | undefined {
	let manifest: {
		readonly version?: unknown;
		readonly chain?: unknown;
		readonly generation?: unknown;
		readonly snapshotId?: unknown;
		readonly diff?: unknown;
		readonly layers?: unknown;
	};
	try {
		manifest = JSON.parse(new TextDecoder().decode(raw)) as typeof manifest;
	} catch {
		return undefined;
	}
	if (manifest === null || typeof manifest !== "object" || !isChainManifestVersion(manifest.version)) return undefined;
	const listed: unknown[] =
		manifest.version === 4 && Array.isArray(manifest.layers) ? manifest.layers : [manifest.diff];
	const layers: ManifestLayerRef[] = [];
	for (const layer of listed) {
		const { rawBdiffSha256, chunks } = (layer ?? {}) as {
			readonly rawBdiffSha256?: unknown;
			readonly chunks?: unknown;
		};
		if (typeof rawBdiffSha256 !== "string" || !SHA256_HEX.test(rawBdiffSha256) || !Array.isArray(chunks)) continue;
		const dataKeys: string[] = [];
		for (const chunk of chunks) {
			const rawKey = (chunk as { readonly dataKey?: unknown } | null)?.dataKey;
			if (typeof rawKey !== "string") continue;
			if (sha256FromDataObjectKey(rawKey) !== undefined) {
				dataKeys.push(rawKey);
			} else if (SHA256_HEX.test(rawKey)) {
				dataKeys.push(dataObjectKey(rawKey));
			}
		}
		layers.push({ rawBdiffSha256, dataKeys });
	}
	const { chain, generation, snapshotId } = manifest;
	const manifestKey = canonicalManifestKey(snapshotId);
	const validGeneration =
		typeof chain === "string" &&
		chain.length > 0 &&
		typeof generation === "number" &&
		Number.isSafeInteger(generation) &&
		generation >= 1 &&
		manifestKey !== undefined &&
		(verifiedManifestKey === undefined || manifestKey === verifiedManifestKey);
	return {
		...(validGeneration ? { generation: { chain, generation, snapshotId: snapshotId as string } } : {}),
		layers,
	};
}

export async function collectSnapshotStoreGarbage(
	store: SnapshotObjectStore,
	options: CollectSnapshotStoreGarbageOptions = {},
): Promise<CollectSnapshotStoreGarbageResult> {
	const graceSeconds = options.graceSeconds ?? DEFAULT_SNAPSHOT_GRACE_SECONDS;
	if (!Number.isSafeInteger(graceSeconds) || graceSeconds < 0) {
		throw new SnapshotStoreError({
			code: "invalid-setting",
			storageUrl: store.url,
			operation: "collectGarbage",
			summary: `Invalid graceSeconds value ${String(graceSeconds)}`,
			hint: "graceSeconds must be a non-negative integer.",
			retryable: false,
		});
	}
	const dryRun = options.dryRun === true;
	if (!dryRun && options.excludeChains !== undefined && options.excludeChains.size > 0) {
		throw new SnapshotStoreError({
			code: "invalid-setting",
			storageUrl: store.url,
			operation: "collectGarbage",
			summary: "excludeChains is for dry runs only",
			hint: "Pass dryRun: true with excludeChains, or remove the chain's head first.",
			retryable: false,
		});
	}
	if (!dryRun && options.noActiveWriters !== true && graceSeconds < MIN_SAFE_SNAPSHOT_GRACE_SECONDS) {
		throw new SnapshotStoreError({
			code: "invalid-setting",
			storageUrl: store.url,
			operation: "collectGarbage",
			summary: `graceSeconds ${graceSeconds} can delete data that a running save uploaded but hasn't named in a snapshot yet`,
			hint: `Saves re-stamp only objects at least ${MIN_SAFE_SNAPSHOT_GRACE_SECONDS} seconds old. Use graceSeconds of at least ${MIN_SAFE_SNAPSHOT_GRACE_SECONDS}, or pass noActiveWriters: true (--no-active-writers) while nothing is saving snapshots to this storage.`,
			retryable: false,
		});
	}
	const lockTtlSeconds = Math.max(10, options.lockTtlSeconds ?? DEFAULT_GC_LOCK_TTL_SECONDS);

	let ownLockKey: string | undefined;
	let gcId: string | undefined;
	let lockDeadlineMs = Number.POSITIVE_INFINITY;

	try {
		// Step 1: Operator-vs-operator GC lock (skipped in dry-run).
		if (!dryRun) {
			gcId = randomUUID();
			ownLockKey = gcLockObjectKey(gcId);
			const nowMs = Date.now();
			const payload: GcLockPayload = {
				version: 1,
				gcId,
				createdAt: new Date(nowMs).toISOString(),
				expiresAt: new Date(nowMs + lockTtlSeconds * 1000).toISOString(),
			};
			const bytes = new TextEncoder().encode(JSON.stringify(payload));
			lockDeadlineMs = performance.now() + lockTtlSeconds * 1000;
			await store.putIfAbsent(ownLockKey, bytes, {
				sha256: sha256Bytes(bytes),
				size: bytes.byteLength,
				contentType: "application/json",
				signal: options.signal,
			});

			const { objects: locks, storeNow } = await listAllWithStoreClock(store, GC_LOCK_PREFIX, options.signal);
			const expiredLocks: string[] = [];
			const liveLockIds = new Set<string>();
			let competingLock: string | undefined;

			// A lock expires on the store clock: its Last-Modified plus the shorter of our TTL and the TTL its holder
			// chose (expiresAt - createdAt, a duration on the holder's own clock, so skew cancels out).
			const storeNowMs = storeNow?.getTime();
			for (const lockMeta of locks) {
				if (lockMeta.key === ownLockKey || !GC_LOCK_OBJECT_KEY.test(lockMeta.key)) continue;
				const lockAgeMs = storeNowMs === undefined ? 0 : storeNowMs - lockMeta.lastModified.getTime();
				let expired = lockAgeMs >= lockTtlSeconds * 1000;
				if (!expired) {
					const raw = await store.get(lockMeta.key, { signal: options.signal }).catch(() => undefined);
					if (raw !== undefined) {
						try {
							const parsed = JSON.parse(new TextDecoder().decode(raw)) as Partial<GcLockPayload>;
							const holderTtlMs =
								typeof parsed.expiresAt === "string" && typeof parsed.createdAt === "string"
									? Date.parse(parsed.expiresAt) - Date.parse(parsed.createdAt)
									: Number.NaN;
							if (!Number.isNaN(holderTtlMs) && lockAgeMs >= holderTtlMs) {
								expired = true;
							}
						} catch {
							// Treat unparseable lock older than TTL as stale; otherwise respect it conservatively.
						}
					}
				}
				if (expired) {
					expiredLocks.push(lockMeta.key);
				} else {
					liveLockIds.add(lockMeta.key.slice(GC_LOCK_PREFIX.length, -".json".length));
					if (lockMeta.key < ownLockKey) competingLock = lockMeta.key;
				}
			}

			// Probe objects an interrupted collection left behind expire like locks, unless the collector that owns
			// them still holds a live lock (never when the store clock is unknown).
			const { objects: probes } = await listAllWithStoreClock(store, DELETE_FENCE_PROBE_PREFIX, options.signal);
			for (const probe of probes) {
				const owner = DELETE_FENCE_PROBE_OBJECT_KEY.exec(probe.key)?.[1];
				if (
					storeNowMs !== undefined &&
					owner !== undefined &&
					!liveLockIds.has(owner) &&
					probe.lastModified.getTime() <= storeNowMs - lockTtlSeconds * 1000
				) {
					expiredLocks.push(probe.key);
				}
			}

			if (expiredLocks.length > 0) {
				await store.deleteMany(expiredLocks, { signal: options.signal }).catch(() => {});
			}
			if (competingLock !== undefined) {
				return {
					status: "skipped",
					skipReason: "another-cleanup-running",
					dryRun: false,
					manifestsScanned: 0,
					headsScanned: 0,
					dataObjectsScanned: 0,
					liveObjects: 0,
					candidateObjects: [],
					deleted: [],
					skippedPrecondition: [],
					failed: [],
					bytesReclaimed: 0,
					storeNow,
				};
			}
		}

		// Step 1b: Check that conditional deletes see a re-stamp before marking or deleting anything (skipped in dry-run).
		// The verdict is the one value the delete step reads, for data deletes and manifest prunes alike.
		let probeVerdict: DeleteFenceVerdict | undefined;
		if (!dryRun && gcId !== undefined) {
			let verdict = await probeDeleteFence(store, gcId, 1, lockDeadlineMs, options.signal);
			if (verdict.outcome === "interrupted") {
				verdict = await probeDeleteFence(store, gcId, 2, lockDeadlineMs, options.signal);
			}
			if (verdict.outcome === "interrupted") {
				throw new SnapshotStoreError({
					code: "gc-active",
					storageUrl: store.url,
					operation: "collectGarbage",
					summary:
						verdict.cause === "lock-expired"
							? "Garbage collection stopped: its check of this storage took longer than its lock, so another collector may have taken over"
							: "Garbage collection stopped: its check of this storage was interrupted twice because the check object disappeared",
					hint: "Nothing was deleted. Another collector may be cleaning up at the same time; run garbage collection again.",
					retryable: true,
				});
			}
			probeVerdict = verdict;
			if (verdict.outcome === "not-enforced" && options.noActiveWriters !== true) {
				throw new SnapshotStoreError({
					code: "conditional-delete-unsupported",
					storageUrl: store.url,
					operation: "collectGarbage",
					summary: `Nothing was deleted: this ${storeKindLabel(store.url)} can't refuse a delete while a save reuses the same object, so garbage collection won't delete while saves might run`,
					hint: "When nothing is saving snapshots to this storage, run `atomic snapshots cleanup --no-active-writers` (SDK: `noActiveWriters: true`).",
					retryable: false,
					// What the check observed, for diagnosis; the summary stays in plain words.
					cause: new Error(`Delete check on ${store.url}: ${verdict.reason}`),
				});
			}
		}

		// Live objects by the names they are stored under, as the candidate scan lists them.
		const liveKeys = new Set<string>();
		const storedName = (key: string): string => store.storedObjectKey?.(key) ?? key;
		for (const pinned of options.extraPinnedKeys ?? []) {
			if (SHA256_HEX.test(pinned)) liveKeys.add(storedName(dataObjectKey(pinned)));
			else liveKeys.add(storedName(pinned));
		}
		const processedManifests = new Set<string>();
		const manifestPayloadCache = new Map<
			string,
			{
				readonly raw: Uint8Array;
				readonly sha256: string;
				readonly version?: number;
				readonly chain?: string;
				readonly generation?: number;
			}
		>();
		const reachableChainManifests = new Set<string>();
		const excludedManifests = new Set<string>();
		let headsScanned = 0;

		const corruptMark = (key: string, summary: string, cause?: unknown): SnapshotStoreError =>
			new SnapshotStoreError({
				code: "corrupt",
				storageUrl: store.url,
				key,
				operation: "collectGarbage",
				summary,
				hint: "Aborting garbage collection so blobs reachable from this chain head are preserved.",
				retryable: false,
				cause,
			});

		/** Reads a chain head's manifest key from its snapshot id, failing closed on anything malformed. */
		const parseHead = (
			headKey: string,
			raw: Uint8Array,
		): { readonly manifestKey: string; readonly manifestSha256: string; readonly generation: number } => {
			let parsed: unknown;
			try {
				parsed = JSON.parse(new TextDecoder().decode(raw));
			} catch (error) {
				throw corruptMark(headKey, `Chain head "${headKey}" is unreadable during garbage collection`, error);
			}
			const head = (typeof parsed === "object" && parsed !== null ? parsed : {}) as {
				readonly [K in keyof SnapshotChainHead]?: unknown;
			};
			const manifestKey = canonicalManifestKey(head.snapshotId);
			if (
				manifestKey === undefined ||
				head.manifestKey !== manifestKey ||
				typeof head.manifestSha256 !== "string" ||
				!SHA256_HEX.test(head.manifestSha256) ||
				typeof head.generation !== "number" ||
				!Number.isSafeInteger(head.generation) ||
				head.generation < 1
			) {
				throw corruptMark(headKey, `Chain head "${headKey}" does not name a valid snapshot manifest`);
			}
			return { manifestKey, manifestSha256: head.manifestSha256, generation: head.generation };
		};

		const readManifestCached = async (
			manifestKey: string,
		): Promise<
			| {
					readonly raw: Uint8Array;
					readonly sha256: string;
					readonly version?: number;
					readonly chain?: string;
					readonly generation?: number;
			  }
			| undefined
		> => {
			const cached = manifestPayloadCache.get(manifestKey);
			if (cached !== undefined) return cached;
			const raw = await store.get(manifestKey, { signal: options.signal });
			if (raw === undefined) return undefined;
			let version: number | undefined;
			let chain: string | undefined;
			let generation: number | undefined;
			try {
				const parsed = JSON.parse(new TextDecoder().decode(raw)) as {
					readonly version?: unknown;
					readonly chain?: unknown;
					readonly generation?: unknown;
				};
				if (typeof parsed?.version === "number") version = parsed.version;
				if (typeof parsed?.chain === "string" && parsed.chain.length > 0) chain = parsed.chain;
				if (typeof parsed?.generation === "number" && Number.isSafeInteger(parsed.generation)) {
					generation = parsed.generation;
				}
			} catch {
				// Let extractManifestDataKeys raise the fail-closed corrupt SnapshotStoreError.
			}
			const entry = { raw, sha256: sha256Bytes(raw), version, chain, generation };
			manifestPayloadCache.set(manifestKey, entry);
			return entry;
		};

		/**
		 * Reads a manifest a live head or its history names and checks it against the SHA-256,
		 * chain, and generation recorded for it. Without it the collector cannot tell which objects
		 * that snapshot still needs, so a missing or mismatched manifest stops the collection before
		 * anything is deleted.
		 */
		const readReachableManifest = async (
			manifestKey: string,
			expectedSha256: string,
			namedBy: string,
			expected?: { readonly chain?: string; readonly generation?: number },
		) => {
			const entry = await readManifestCached(manifestKey);
			let problem: string | undefined;
			if (entry === undefined) {
				problem = "is missing";
			} else if (entry.sha256 !== expectedSha256) {
				problem = "does not match the SHA-256 recorded for it";
			} else if (expected?.chain !== undefined && entry.chain !== undefined && entry.chain !== expected.chain) {
				problem = `belongs to chain "${entry.chain}" instead of "${expected.chain}"`;
			} else if (
				expected?.generation !== undefined &&
				isChainManifestVersion(entry.version) &&
				entry.generation !== expected.generation
			) {
				problem = `has generation ${String(entry.generation)} instead of ${expected.generation}`;
			}
			if (entry === undefined || problem !== undefined) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: store.url,
					key: manifestKey,
					operation: "collectGarbage",
					summary: `Snapshot manifest "${manifestKey}", named by ${namedBy}, ${problem}`,
					hint:
						"Nothing was deleted, because the collector can't tell which objects that snapshot still needs. " +
						"Restore the manifest, or remove the chain head that names it if that snapshot is lost.",
					retryable: false,
				});
			}
			return entry;
		};

		/** Manifests a v3 or v4 head manifest's history names, failing closed on any malformed record. */
		const historyManifests = (
			manifestKey: string,
			raw: Uint8Array,
		): { readonly key: string; readonly sha256: string; readonly generation?: number }[] => {
			let parsed: { readonly version?: unknown; readonly history?: unknown };
			try {
				parsed = JSON.parse(new TextDecoder().decode(raw)) as typeof parsed;
			} catch {
				// extractManifestDataKeys raises the fail-closed corrupt error when this manifest is marked.
				return [];
			}
			if (!isChainManifestVersion(parsed?.version) || parsed.history === undefined) return [];
			if (!Array.isArray(parsed.history)) {
				throw corruptMark(manifestKey, `Snapshot manifest "${manifestKey}" has a history that is not a list`);
			}
			return parsed.history.map((record: unknown) => {
				const entry = (typeof record === "object" && record !== null ? record : {}) as {
					readonly generation?: unknown;
					readonly snapshotId?: unknown;
					readonly manifestKey?: unknown;
					readonly manifestSha256?: unknown;
				};
				const key = canonicalManifestKey(entry.snapshotId);
				if (
					key === undefined ||
					entry.manifestKey !== key ||
					typeof entry.manifestSha256 !== "string" ||
					!SHA256_HEX.test(entry.manifestSha256) ||
					(entry.generation !== undefined &&
						(typeof entry.generation !== "number" ||
							!Number.isSafeInteger(entry.generation) ||
							entry.generation < 1))
				) {
					throw corruptMark(
						manifestKey,
						`Snapshot manifest "${manifestKey}" has a history record that does not name a valid manifest`,
					);
				}
				return {
					key,
					sha256: entry.manifestSha256,
					...(typeof entry.generation === "number" ? { generation: entry.generation } : {}),
				};
			});
		};

		const markManifestsAndHeads = async (
			prunableManifestCandidates: Map<string, SnapshotObjectMeta>,
			recordPrunable: boolean,
		): Promise<{ readonly storeNow?: Date }> => {
			const [manifestList, headList, baseList] = await Promise.all([
				listAllWithStoreClock(store, "manifests/", options.signal),
				listAllWithStoreClock(store, "heads/", options.signal),
				listAllWithStoreClock(store, "bases/", options.signal),
			]);
			const manifestMetas = manifestList.objects.filter((meta) => MANIFEST_OBJECT_KEY.test(meta.key));
			const headMetas = headList.objects.filter((meta) => HEAD_OBJECT_KEY.test(meta.key));
			const baseMetas = baseList.objects.filter((meta) => BASE_OBJECT_KEY.test(meta.key));
			const storeNow = latestDate(manifestList.storeNow, headList.storeNow, baseList.storeNow);
			headsScanned = Math.max(headsScanned, headMetas.length);
			// Each pass judges supersession only from the heads it lists itself.
			const liveHeadGenByChain = new Map<string, number>();
			const manifestGraceCutoffMs =
				storeNow === undefined ? Number.NEGATIVE_INFINITY : storeNow.getTime() - graceSeconds * 1000;

			// 0. Every prepared base keeps its compact object, with or without snapshots that use it.
			for (const baseMeta of baseMetas) {
				options.signal?.throwIfAborted();
				const rawBase = await store.get(baseMeta.key, { signal: options.signal });
				if (rawBase === undefined) {
					throw corruptMark(
						baseMeta.key,
						`Prepared base record "${baseMeta.key}" vanished during garbage collection`,
					);
				}
				liveKeys.add(storedName(extractBaseCompactKey(rawBase, store.url, baseMeta.key)));
			}

			// 1. Walk EVERY live chain head across the entire prefix (including fork chains!)
			//    and collect EVERY manifest key reachable from head + head.history[].
			for (const headMeta of headMetas) {
				options.signal?.throwIfAborted();
				if (options.excludeChains?.has(HEAD_OBJECT_KEY.exec(headMeta.key)![1]!)) continue;
				const rawHead = await store.get(headMeta.key, { signal: options.signal });
				if (rawHead === undefined) {
					throw corruptMark(headMeta.key, `Chain head "${headMeta.key}" vanished during garbage collection`);
				}
				const head = parseHead(headMeta.key, rawHead);
				const chainId = HEAD_OBJECT_KEY.exec(headMeta.key)![1]!;
				liveHeadGenByChain.set(chainId, head.generation);
				reachableChainManifests.add(head.manifestKey);
				prunableManifestCandidates.delete(head.manifestKey);
				const headManifestEntry = await readReachableManifest(
					head.manifestKey,
					head.manifestSha256,
					`chain head "${headMeta.key}"`,
					{ chain: chainId, generation: head.generation },
				);
				for (const record of historyManifests(head.manifestKey, headManifestEntry.raw)) {
					await readReachableManifest(record.key, record.sha256, `the history in "${head.manifestKey}"`, {
						chain: chainId,
						...(record.generation !== undefined ? { generation: record.generation } : {}),
					});
					reachableChainManifests.add(record.key);
					prunableManifestCandidates.delete(record.key);
				}
			}

			// 2. Mark EVERY data key from EVERY reachable chain manifest (head + history[] of all chains).
			for (const manifestKey of reachableChainManifests) {
				if (processedManifests.has(manifestKey)) continue;
				options.signal?.throwIfAborted();
				const entry = await readManifestCached(manifestKey);
				if (entry === undefined) {
					throw corruptMark(manifestKey, `Reachable manifest "${manifestKey}" vanished during garbage collection`);
				}
				const refs = extractManifestDataKeys(entry.raw, store.url, manifestKey);
				for (const ref of refs) liveKeys.add(storedName(ref));
				processedManifests.add(manifestKey);
			}

			// 3. Inspect remaining manifests in `manifests/`:
			//    - A v3 or v4 manifest is prunable ONLY when its own chain has a live head strictly past its
			//      generation (`head.generation > manifest.generation`) AND it is older than `graceSeconds`,
			//      in BOTH passes. This prevents pruning an in-flight save whose manifest landed before a
			//      stalled head CAS, a manifest left behind after head loss (even between the two passes),
			//      or a concurrent write at the current generation.
			//    - Every other manifest is preserved and all of its referenced data keys are marked live.
			for (const meta of manifestMetas) {
				if (reachableChainManifests.has(meta.key) || processedManifests.has(meta.key)) continue;
				options.signal?.throwIfAborted();
				const entry = await readManifestCached(meta.key);
				if (entry === undefined) continue;
				// A dry run for removing a chain: the removal deletes that chain's manifests with its head.
				if (entry.chain !== undefined && options.excludeChains?.has(entry.chain)) {
					excludedManifests.add(meta.key);
					continue;
				}
				const pastGrace = graceSeconds === 0 || meta.lastModified.getTime() <= manifestGraceCutoffMs;
				const liveChainHeadGen = entry.chain !== undefined ? liveHeadGenByChain.get(entry.chain) : undefined;
				const supersededByLiveHead =
					isChainManifestVersion(entry.version) &&
					liveChainHeadGen !== undefined &&
					entry.generation !== undefined &&
					liveChainHeadGen > entry.generation;
				if (supersededByLiveHead && pastGrace && (recordPrunable || prunableManifestCandidates.has(meta.key))) {
					if (recordPrunable) {
						prunableManifestCandidates.set(meta.key, meta);
					}
					continue;
				}
				prunableManifestCandidates.delete(meta.key);
				const refs = extractManifestDataKeys(entry.raw, store.url, meta.key);
				for (const ref of refs) liveKeys.add(storedName(ref));
				processedManifests.add(meta.key);
			}
			return { storeNow };
		};

		const prunableManifestCandidates = new Map<string, SnapshotObjectMeta>();

		// Step 2: Mark pass 1 (roots = every live chain head + history[] + in-grace/other-version manifests).
		const pass1 = await markManifestsAndHeads(prunableManifestCandidates, true);

		// Step 3: Candidate scan of the data objects (`data/sha256/`, or `data/keyed/` under client-side encryption)
		// using store clock `t_list`.
		const { objects: dataObjects, storeNow: tList } = await listAllWithStoreClock(
			store,
			store.dataObjectPrefix ?? "data/sha256/",
			options.signal,
		);
		const graceCutoffMs = tList === undefined ? Number.NEGATIVE_INFINITY : tList.getTime() - graceSeconds * 1000;
		const candidates = new Map<string, SnapshotObjectMeta>();
		for (const obj of dataObjects) {
			if (liveKeys.has(obj.key) || !isDataObjectKey(obj.key)) continue;
			// graceSeconds === 0 explicitly disables grace protection (avoids sub-second HTTP Date header truncation).
			if (graceSeconds === 0 || obj.lastModified.getTime() <= graceCutoffMs) {
				candidates.set(obj.key, obj);
			}
		}

		// Step 4 (Rule 4): Mark pass 2 — re-list manifests and heads, sparing any newly referenced
		// manifests or blobs (including newly published heads or forks).
		const pass2 = await markManifestsAndHeads(prunableManifestCandidates, false);
		for (const key of liveKeys) {
			candidates.delete(key);
		}
		for (const key of reachableChainManifests) {
			prunableManifestCandidates.delete(key);
		}

		const candidateList = [...candidates.values()];
		const candidateKeys = candidateList.map((c) => c.key);
		const prunableManifestList = [...prunableManifestCandidates.values()];
		const allCandidateDropManifests = [...prunableManifestList.map((m) => m.key), ...excludedManifests];
		const droppedCandidateLayerIds = new Set<string>();
		for (const key of allCandidateDropManifests) {
			const raw = manifestPayloadCache.get(key)?.raw;
			if (raw === undefined) continue;
			for (const layer of manifestLayerRefs(raw, key)?.layers ?? []) {
				droppedCandidateLayerIds.add(layer.rawBdiffSha256);
			}
		}

		// Index reachable kept layers only for layers named by dropped/excluded manifests (no work when nothing drops).
		const keptBy = new Map<string, Map<string, SnapshotGenerationRef>>();
		const keptStoredKeys = new Map<string, Set<string>>();
		const neededCanonicalByStored = new Map<string, string>();
		if (droppedCandidateLayerIds.size > 0) {
			for (const key of reachableChainManifests) {
				const raw = manifestPayloadCache.get(key)?.raw;
				const refs = raw === undefined ? undefined : manifestLayerRefs(raw, key);
				if (refs?.generation === undefined) continue;
				const gen = refs.generation;
				const genKey = `${gen.chain}\0${gen.generation}\0${gen.snapshotId}`;
				for (const layer of refs.layers) {
					if (!droppedCandidateLayerIds.has(layer.rawBdiffSha256)) continue;
					let named = keptBy.get(layer.rawBdiffSha256);
					if (named === undefined) {
						named = new Map();
						keptBy.set(layer.rawBdiffSha256, named);
					}
					named.set(genKey, gen);
					let keys = keptStoredKeys.get(layer.rawBdiffSha256);
					if (keys === undefined) {
						keys = new Set();
						keptStoredKeys.set(layer.rawBdiffSha256, keys);
					}
					for (const dataKey of layer.dataKeys) {
						const storedKey = storedName(dataKey);
						if (!liveKeys.has(storedKey)) continue;
						keys.add(storedKey);
						neededCanonicalByStored.set(storedKey, dataKey);
					}
				}
			}
		}

		const chunkSizeByKey = new Map<string, number>();
		if (neededCanonicalByStored.size > 0) {
			for (const obj of dataObjects) {
				if (neededCanonicalByStored.has(obj.key)) chunkSizeByKey.set(obj.key, obj.size);
			}
			// Chunks uploaded after Step 3's data scan and discovered in Mark Pass 2 aren't in dataObjects;
			// resolve their exact stored sizes via store.head before any destructive delete runs.
			// Surface lookup errors and missing chunks before deletion rather than silently reporting 0 bytes.
			const missing = [...neededCanonicalByStored.entries()].filter(([storedKey]) => !chunkSizeByKey.has(storedKey));
			if (missing.length > 0) {
				await runBoundedPool(
					missing,
					DEFAULT_PUBLISH_CONCURRENCY,
					options.signal,
					async ([storedKey, canonicalKey], _, signal) => {
						const meta = await store.head(canonicalKey, { signal });
						if (meta === undefined) {
							throw new SnapshotStoreError({
								code: "corrupt",
								storageUrl: store.url,
								key: canonicalKey,
								operation: "collectGarbage",
								summary: `Chunk "${canonicalKey}", referenced by a kept snapshot generation, is missing from storage`,
								hint: "Nothing was deleted, because a kept generation references a chunk whose stored object could not be found.",
								retryable: false,
							});
						}
						chunkSizeByKey.set(storedKey, meta.size);
					},
				);
			}
		}

		const keptLayersOf = (droppedManifestKeys: Iterable<string>): SnapshotKeptLayer[] => {
			if (keptBy.size === 0) return [];
			const droppedIds = new Set<string>();
			for (const key of droppedManifestKeys) {
				const raw = manifestPayloadCache.get(key)?.raw;
				if (raw === undefined) continue;
				for (const layer of manifestLayerRefs(raw, key)?.layers ?? []) {
					if (keptBy.has(layer.rawBdiffSha256)) droppedIds.add(layer.rawBdiffSha256);
				}
			}
			const kept: SnapshotKeptLayer[] = [];
			for (const rawBdiffSha256 of droppedIds) {
				const named = keptBy.get(rawBdiffSha256)!;
				const storedKeys = keptStoredKeys.get(rawBdiffSha256) ?? new Set<string>();
				const chunkSizes = new Map<string, number>();
				let storedBytes = 0;
				for (const storedKey of storedKeys) {
					const size = chunkSizeByKey.get(storedKey);
					if (size === undefined) {
						throw new SnapshotStoreError({
							code: "corrupt",
							storageUrl: store.url,
							key: storedKey,
							operation: "collectGarbage",
							summary: `Stored size for chunk "${storedKey}" could not be determined`,
							hint: "Nothing was deleted.",
							retryable: false,
						});
					}
					chunkSizes.set(storedKey, size);
					storedBytes += size;
				}
				const entry: SnapshotKeptLayer = {
					rawBdiffSha256,
					storedBytes,
					keptBy: [...named.values()].sort(
						(a, b) =>
							a.chain.localeCompare(b.chain) ||
							a.generation - b.generation ||
							a.snapshotId.localeCompare(b.snapshotId),
					),
				};
				keptLayerChunkSizes.set(entry, chunkSizes);
				kept.push(entry);
			}
			return kept.sort((a, b) => a.rawBdiffSha256.localeCompare(b.rawBdiffSha256));
		};

		if (dryRun) {
			return {
				status: "dry-run",
				dryRun: true,
				manifestsScanned: processedManifests.size,
				headsScanned,
				dataObjectsScanned: dataObjects.length,
				liveObjects: liveKeys.size,
				candidateObjects: candidateKeys,
				deleted: [],
				prunedManifests: prunableManifestList.map((m) => m.key),
				skippedPrecondition: [],
				failed: [],
				bytesReclaimed:
					candidateList.reduce((sum, c) => sum + c.size, 0) +
					prunableManifestList.reduce((sum, m) => sum + m.size, 0),
				keptLayers: keptLayersOf([...prunableManifestList.map((m) => m.key), ...excludedManifests]),
				storeNow: latestDate(pass1.storeNow, tList, pass2.storeNow),
			};
		}

		// Step 5 (Rule 2): Conditional delete using the precondition tokens captured during scan.
		const { deleteRes, manifestDeleteRes } = await deleteCollectedObjects(store, {
			candidates: candidateList,
			manifests: prunableManifestList,
			probeVerdict,
			noActiveWriters: options.noActiveWriters === true,
			signal: options.signal,
		});

		const deletedSet = new Set(deleteRes.deleted);
		const deletedManifestSet = new Set(manifestDeleteRes.deleted);
		const bytesReclaimed =
			candidateList.filter((c) => deletedSet.has(c.key)).reduce((sum, c) => sum + c.size, 0) +
			prunableManifestList.filter((m) => deletedManifestSet.has(m.key)).reduce((sum, m) => sum + m.size, 0);

		return {
			status: "collected",
			dryRun: false,
			manifestsScanned: processedManifests.size,
			headsScanned,
			dataObjectsScanned: dataObjects.length,
			liveObjects: liveKeys.size,
			candidateObjects: candidateKeys,
			deleted: deleteRes.deleted,
			...(manifestDeleteRes.deleted.length > 0 ? { prunedManifests: manifestDeleteRes.deleted } : {}),
			skippedPrecondition: [...deleteRes.skippedPrecondition, ...manifestDeleteRes.skippedPrecondition],
			failed: [...deleteRes.failed, ...manifestDeleteRes.failed],
			bytesReclaimed,
			keptLayers: keptLayersOf(manifestDeleteRes.deleted),
			storeNow: latestDate(pass1.storeNow, tList, pass2.storeNow),
		};
	} finally {
		if (ownLockKey !== undefined) {
			await store.deleteMany([ownLockKey]).catch(() => {});
		}
	}
}
