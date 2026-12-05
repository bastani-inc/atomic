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
 * collector checks this on a probe object; where the store does not refuse it, the collector deletes only when the
 * caller confirms that no save runs during the collection (`noActiveWriters`).
 */

import { randomUUID } from "node:crypto";
import { SnapshotStoreError } from "./errors.js";
import { sleepAbortable } from "./retry.js";
import { sha256Bytes } from "./stream-utils.js";
import {
	assertSha256Hex,
	dataObjectKey,
	gcLockObjectKey,
	manifestObjectKey,
	type SnapshotByteSource,
	type SnapshotChainHead,
	type SnapshotDeleteFailure,
	type SnapshotDeleteTarget,
	type SnapshotObjectMeta,
	type SnapshotObjectStore,
	sha256FromDataObjectKey,
} from "./types.js";

export const DEFAULT_SNAPSHOT_GRACE_SECONDS = 3600;
export const DEFAULT_PUBLISH_CONCURRENCY = 32;
/**
 * The shortest grace a collector may use while saves run: a save re-stamps a reused object only once it is half the
 * default grace old, so a shorter collector grace could delete an object a save uploaded before naming it.
 */
const MIN_CONCURRENT_GRACE_SECONDS = DEFAULT_SNAPSHOT_GRACE_SECONDS / 2;
const DEFAULT_GC_LOCK_TTL_SECONDS = 900;
const GC_LOCK_PREFIX = "locks/gc-";
const GC_LOCK_KEY = /^locks\/gc-[A-Za-z0-9._-]+\.json$/u;
const DELETE_FENCE_PROBE_PREFIX = "locks/probe-";
const DELETE_FENCE_PROBE_KEY = /^locks\/probe-([A-Za-z0-9._-]+)-[12]\.json$/u;
/** Last-Modified has one-second resolution, so the probe re-stamps its object in a later second than the put. */
const DELETE_FENCE_PROBE_WAIT_MS = 1100;
const SHA256_HEX = /^[0-9a-f]{64}$/u;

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
 * Extracts every referenced `data/sha256/<2-hex>/<64-hex>` key from a snapshot manifest JSON.
 * Walks known manifest reference fields defensively so every schema version's live blobs are marked.
 */
export function extractManifestDataKeys(manifestBytes: Uint8Array, storageUrl = "", key = ""): Set<string> {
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
			summary: `Invalid publishSnapshot graceSeconds value ${String(graceSeconds)}`,
			hint: "graceSeconds must be a non-negative integer.",
			retryable: false,
		});
	}
	const halfGraceMs = Math.floor((Math.min(Math.max(0, graceSeconds), DEFAULT_SNAPSHOT_GRACE_SECONDS) * 1000) / 2);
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
	const manifestStoreTimeMs = manifestRes.storeNow?.getTime() ?? Date.now();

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
			updatedAt: options.chain.updatedAt ?? new Date(manifestStoreTimeMs).toISOString(),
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
	/** Additional data keys (or sha256 hashes) that must be preserved regardless of manifests. */
	readonly extraPinnedKeys?: ReadonlySet<string>;
	/** Operator GC lock TTL in seconds. Default 900 s. */
	readonly lockTtlSeconds?: number;
	/**
	 * Confirms that no snapshot save runs or starts during this collection. Required on stores that do not refuse a
	 * delete whose precondition a re-stamp made stale, such as Amazon S3 general-purpose buckets and MinIO; without it
	 * collection on those stores fails with `conditional-delete-unsupported` and deletes nothing.
	 */
	readonly noActiveWriters?: boolean;
	readonly signal?: AbortSignal;
}

export interface CollectSnapshotStoreGarbageResult {
	readonly status: "collected" | "dry-run" | "skipped";
	readonly skipReason?: "active-gc";
	readonly dryRun: boolean;
	readonly manifestsScanned: number;
	readonly headsScanned: number;
	readonly dataObjectsScanned: number;
	readonly liveObjects: number;
	readonly candidateObjects: readonly string[];
	readonly deleted: readonly string[];
	readonly skippedPrecondition: readonly string[];
	readonly failed: readonly SnapshotDeleteFailure[];
	readonly bytesReclaimed: number;
	readonly storeNow: Date;
}

function storeKindLabel(url: string): string {
	const scheme = url.slice(0, Math.max(0, url.indexOf(":"))).toLowerCase();
	if (scheme === "s3") return "S3 storage";
	if (scheme === "gs") return "Google Cloud Storage bucket";
	if (scheme === "az") return "Azure storage";
	if (scheme === "file") return "local folder";
	return "storage";
}

/** Which version conditions the probe's verified delete carried, so every data delete carries them too. */
interface FenceShape {
	readonly generation: boolean;
	readonly metageneration: boolean;
}

type DeleteFenceVerdict =
	| { readonly outcome: "enforced"; readonly fence: FenceShape }
	| { readonly outcome: "not-enforced"; readonly reason: string }
	| { readonly outcome: "interrupted"; readonly lockExpired: boolean };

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
		if (before === undefined || !(await store.touch(probeKey, { signal })))
			return { outcome: "interrupted", lockExpired: false };
		if ((await store.head(probeKey, { signal })) === undefined) return { outcome: "interrupted", lockExpired: false };
		const res = await store.deleteMany([fencedDeleteTarget(before)], { signal });
		if (performance.now() > lockDeadlineMs) return { outcome: "interrupted", lockExpired: true };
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
		return {
			outcome: "not-enforced",
			reason: "it rejected a delete conditioned on the object's last-modified time",
		};
	} finally {
		// Not tied to the caller's signal, so an aborted collection still removes its probe.
		await store.deleteMany([probeKey]).catch(() => {});
	}
}

/** Fails closed when a listing returns a key outside the prefix it was asked for. */
function assertListedUnderPrefix(
	store: SnapshotObjectStore,
	prefix: string,
	objects: readonly SnapshotObjectMeta[],
): void {
	const stray = objects.find((o) => !o.key.startsWith(prefix));
	if (stray === undefined) return;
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

async function listAllWithStoreClock(
	store: SnapshotObjectStore,
	prefix: string,
	signal?: AbortSignal,
): Promise<{ readonly objects: SnapshotObjectMeta[]; readonly storeNow: Date }> {
	const objects: SnapshotObjectMeta[] = [];
	let cursor: string | undefined;
	let storeNow: Date | undefined;
	for (;;) {
		const page = await store.listPage(prefix, { cursor, signal });
		storeNow ??= page.storeNow;
		objects.push(...page.objects);
		if (page.nextCursor === undefined) break;
		cursor = page.nextCursor;
	}
	return { objects, storeNow: storeNow ?? new Date() };
}

/**
 * Operator mark-and-sweep garbage collector over a SnapshotObjectStore prefix.
 *
 * Marks live blobs from every manifest under `manifests/` (and verifies every chain head under
 * `heads/`), selects unmarked objects older than `graceSeconds` on the store clock, re-lists
 * manifests in Mark Pass 2, and deletes remaining candidates conditionally using the precondition
 * tokens observed during scan.
 */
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
	if (graceSeconds < MIN_CONCURRENT_GRACE_SECONDS && !dryRun && options.noActiveWriters !== true) {
		throw new SnapshotStoreError({
			code: "invalid-setting",
			storageUrl: store.url,
			operation: "collectGarbage",
			summary: `graceSeconds ${graceSeconds} can delete data that a running save uploaded but hasn't named in a snapshot yet`,
			hint: `Saves re-stamp only objects at least ${MIN_CONCURRENT_GRACE_SECONDS} seconds old. Use graceSeconds of at least ${MIN_CONCURRENT_GRACE_SECONDS}, or pass noActiveWriters: true while nothing is saving snapshots to this storage.`,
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
			assertListedUnderPrefix(store, GC_LOCK_PREFIX, locks);
			const expiredLocks: string[] = [];
			const liveLockIds = new Set<string>();
			let competingLock: string | undefined;

			for (const lockMeta of locks) {
				if (lockMeta.key === ownLockKey || !GC_LOCK_KEY.test(lockMeta.key)) continue;
				let expired = lockMeta.lastModified.getTime() <= storeNow.getTime() - lockTtlSeconds * 1000;
				if (!expired) {
					const raw = await store.get(lockMeta.key, { signal: options.signal }).catch(() => undefined);
					if (raw !== undefined) {
						try {
							const parsed = JSON.parse(new TextDecoder().decode(raw)) as Partial<GcLockPayload>;
							const expMs = typeof parsed.expiresAt === "string" ? Date.parse(parsed.expiresAt) : Number.NaN;
							if (!Number.isNaN(expMs) && expMs <= storeNow.getTime()) {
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

			const { objects: probes } = await listAllWithStoreClock(store, DELETE_FENCE_PROBE_PREFIX, options.signal);
			assertListedUnderPrefix(store, DELETE_FENCE_PROBE_PREFIX, probes);
			for (const probe of probes) {
				const owner = DELETE_FENCE_PROBE_KEY.exec(probe.key)?.[1];
				const stale = probe.lastModified.getTime() <= storeNow.getTime() - lockTtlSeconds * 1000;
				if (owner !== undefined && stale && !liveLockIds.has(owner)) expiredLocks.push(probe.key);
			}

			if (expiredLocks.length > 0) {
				await store.deleteMany(expiredLocks, { signal: options.signal }).catch(() => {});
			}
			if (competingLock !== undefined) {
				return {
					status: "skipped",
					skipReason: "active-gc",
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

		// Step 1b: Check that conditional deletes see a re-stamp before deleting anything (skipped in dry-run).
		let deleteFenceEnforced = true;
		let fence: FenceShape = { generation: false, metageneration: false };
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
					summary: verdict.lockExpired
						? "Garbage collection stopped: it took longer than its lock, so another collector may have taken over"
						: "Garbage collection stopped: its check of this storage was interrupted twice because the check object disappeared",
					hint: "Nothing was deleted. Run garbage collection again.",
					retryable: true,
				});
			}
			deleteFenceEnforced = verdict.outcome === "enforced";
			if (verdict.outcome === "enforced") fence = verdict.fence;
			if (verdict.outcome === "not-enforced" && options.noActiveWriters !== true) {
				throw new SnapshotStoreError({
					code: "conditional-delete-unsupported",
					storageUrl: store.url,
					operation: "collectGarbage",
					summary: `Nothing was deleted: this ${storeKindLabel(store.url)} can't refuse a delete while a save reuses the same object, so garbage collection won't delete while saves might run`,
					hint: "When nothing is saving snapshots to this storage, collect again with noActiveWriters: true.",
					retryable: false,
					// What the check observed, for diagnosis; the summary stays in plain words.
					cause: new Error(`Delete check on ${store.url}: ${verdict.reason}`),
				});
			}
		}

		const liveKeys = new Set<string>();
		for (const pinned of options.extraPinnedKeys ?? []) {
			if (SHA256_HEX.test(pinned)) liveKeys.add(dataObjectKey(pinned));
			else liveKeys.add(pinned);
		}
		const processedManifests = new Set<string>();
		let headsScanned = 0;

		const markManifestsAndHeads = async (): Promise<{ readonly storeNow: Date }> => {
			const [{ objects: manifestMetas, storeNow }, { objects: headMetas }] = await Promise.all([
				listAllWithStoreClock(store, "manifests/", options.signal),
				listAllWithStoreClock(store, "heads/", options.signal),
			]);
			assertListedUnderPrefix(store, "manifests/", manifestMetas);
			assertListedUnderPrefix(store, "heads/", headMetas);
			headsScanned = Math.max(headsScanned, headMetas.length);

			const manifestKeysToRead = new Set<string>();
			for (const meta of manifestMetas) {
				if (!processedManifests.has(meta.key)) manifestKeysToRead.add(meta.key);
			}
			for (const headMeta of headMetas) {
				const rawHead = await store.get(headMeta.key, { signal: options.signal });
				if (rawHead === undefined) continue;
				let parsedHead: Partial<SnapshotChainHead>;
				try {
					parsedHead = JSON.parse(new TextDecoder().decode(rawHead)) as Partial<SnapshotChainHead>;
				} catch (error) {
					throw new SnapshotStoreError({
						code: "corrupt",
						storageUrl: store.url,
						key: headMeta.key,
						operation: "collectGarbage",
						summary: `Chain head "${headMeta.key}" is unreadable during garbage collection`,
						hint: "Aborting garbage collection so blobs reachable from this chain head are preserved.",
						retryable: false,
						cause: error,
					});
				}
				if (typeof parsedHead.manifestKey === "string" && !processedManifests.has(parsedHead.manifestKey)) {
					manifestKeysToRead.add(parsedHead.manifestKey);
				}
			}

			for (const manifestKey of manifestKeysToRead) {
				options.signal?.throwIfAborted();
				const raw = await store.get(manifestKey, { signal: options.signal });
				if (raw === undefined) continue;
				const refs = extractManifestDataKeys(raw, store.url, manifestKey);
				for (const ref of refs) liveKeys.add(ref);
				processedManifests.add(manifestKey);
			}
			return { storeNow };
		};

		// Step 2: Mark pass 1 (roots = every manifest + chain head under prefix).
		const pass1 = await markManifestsAndHeads();

		// Step 3: Candidate scan of data/sha256/ using store clock `t_list`.
		const { objects: dataObjects, storeNow: tList } = await listAllWithStoreClock(
			store,
			"data/sha256/",
			options.signal,
		);
		const graceCutoffMs = tList.getTime() - graceSeconds * 1000;
		const candidates = new Map<string, SnapshotObjectMeta>();
		assertListedUnderPrefix(store, "data/sha256/", dataObjects);
		for (const obj of dataObjects) {
			if (liveKeys.has(obj.key) || sha256FromDataObjectKey(obj.key) === undefined) continue;
			// graceSeconds === 0 explicitly disables grace protection (avoids sub-second HTTP Date header truncation).
			if (graceSeconds === 0 || obj.lastModified.getTime() <= graceCutoffMs) {
				candidates.set(obj.key, obj);
			}
		}

		// Step 4 (Rule 4): Mark pass 2 — re-list manifests and heads, sparing any newly referenced blobs.
		const pass2 = await markManifestsAndHeads();
		for (const key of liveKeys) {
			candidates.delete(key);
		}

		const candidateList = [...candidates.values()];
		const candidateKeys = candidateList.map((c) => c.key);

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
				skippedPrecondition: [],
				failed: [],
				bytesReclaimed: candidateList.reduce((sum, c) => sum + c.size, 0),
				storeNow: pass2.storeNow ?? pass1.storeNow,
			};
		}

		// Step 5 (Rule 2): Conditional delete using the precondition tokens captured during candidate scan.
		// Without the fence (noActiveWriters), deletes keep only the version conditions every store accepts; Amazon S3
		// general-purpose buckets reject the last-modified condition.
		// A fenced delete needs every condition the probe verified; a candidate listed without one is never deleted.
		const unfencedCandidates: SnapshotObjectMeta[] = [];
		const deletable: SnapshotObjectMeta[] = [];
		for (const c of candidateList) {
			const missingVersion =
				deleteFenceEnforced && ((fence.generation && !c.generation) || (fence.metageneration && !c.metageneration));
			(missingVersion ? unfencedCandidates : deletable).push(c);
		}
		const deleteTargets: SnapshotDeleteTarget[] = deletable.map((c) =>
			deleteFenceEnforced
				? fencedDeleteTarget(c)
				: {
						key: c.key,
						...(c.etag === undefined ? {} : { ifMatchEtag: c.etag }),
						...(c.generation === undefined ? {} : { ifGenerationMatch: c.generation }),
						...(c.metageneration === undefined ? {} : { ifMetagenerationMatch: c.metageneration }),
					},
		);
		const deleteRes =
			deleteTargets.length === 0
				? { deleted: [], skippedPrecondition: [], failed: [] }
				: await store.deleteMany(deleteTargets, { signal: options.signal });

		const deletedSet = new Set(deleteRes.deleted);
		const bytesReclaimed = candidateList.filter((c) => deletedSet.has(c.key)).reduce((sum, c) => sum + c.size, 0);

		return {
			status: "collected",
			dryRun: false,
			manifestsScanned: processedManifests.size,
			headsScanned,
			dataObjectsScanned: dataObjects.length,
			liveObjects: liveKeys.size,
			candidateObjects: candidateKeys,
			deleted: deleteRes.deleted,
			skippedPrecondition: [...deleteRes.skippedPrecondition, ...unfencedCandidates.map((c) => c.key)],
			failed: deleteRes.failed,
			bytesReclaimed,
			storeNow: pass2.storeNow ?? pass1.storeNow,
		};
	} finally {
		if (ownLockKey !== undefined) {
			await store.deleteMany([ownLockKey]).catch(() => {});
		}
	}
}
