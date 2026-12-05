/**
 * Health probes and integrity verification for snapshot storage.
 *
 * - `probeSnapshotStorage`: `sp=rcw`-safe check used by `atomic snapshots status --check`
 *   and SDK/RPC `status({ check: true })`. Overwrites and reads back one fixed `.atomic-probe`
 *   key under the prefix without listing or deleting, diagnosing exact missing read/write rights.
 * - `verifySnapshotStorage`: operator full round-trip + manifest/blob integrity check.
 */

import { randomUUID } from "node:crypto";
import { SnapshotStoreError } from "./errors.js";
import { extractManifestDataKeys } from "./gc.js";
import { sha256Bytes } from "./stream-utils.js";
import type { SnapshotObjectStore } from "./types.js";

export const SNAPSHOT_PROBE_KEY = ".atomic-probe";

interface ProbeWritableStore {
	writeProbe?(payload: Uint8Array, signal?: AbortSignal): Promise<void>;
}

export interface SnapshotStorageProbeResult {
	readonly ok: boolean;
	readonly canRead: boolean;
	readonly canWrite: boolean;
	readonly storageUrl: string;
	readonly storageType: SnapshotObjectStore["storageType"];
	readonly message: string;
	readonly errorCode?: SnapshotStoreError["code"];
	readonly latencyMs: number;
}

const PROBE_RECORD_FORMAT = "atomic-storage-probe";
const PROBE_RECORD_MAX_BYTES = 1024;
/** A probe record another machine wrote this recently (either clock direction) still proves the store works. */
const CONCURRENT_PROBE_WINDOW_MS = 5 * 60 * 1000;
const FINISHED_NONCES_KEPT = 32;
/** Nonces of probes in this process that are still running: their records are a concurrent writer's. */
const activeProbeNonces = new Set<string>();
/** Nonces of probes in this process that already finished: reading one back means a stale copy. */
const finishedProbeNonces: string[] = [];

function probeRecord(nonce: string): Uint8Array {
	return new TextEncoder().encode(
		`${JSON.stringify({ format: PROBE_RECORD_FORMAT, version: 1, nonce, writtenAt: new Date().toISOString() })}\n`,
	);
}

function finishProbeNonces(nonces: readonly string[]): void {
	for (const nonce of nonces) {
		activeProbeNonces.delete(nonce);
		finishedProbeNonces.push(nonce);
	}
	finishedProbeNonces.splice(0, Math.max(0, finishedProbeNonces.length - FINISHED_NONCES_KEPT));
}

/**
 * Classifies the bytes read back from the fixed probe object: this run's record, a fresh record another run wrote
 * (two machines checking one prefix at once), or anything else (missing, malformed, or a stale copy).
 */
function classifyProbeReadBack(bytes: Uint8Array | undefined, nonce: string): "ours" | "concurrent" | "other" {
	if (bytes === undefined || bytes.byteLength > PROBE_RECORD_MAX_BYTES) return "other";
	let record: { format?: unknown; version?: unknown; nonce?: unknown; writtenAt?: unknown };
	try {
		record = JSON.parse(new TextDecoder().decode(bytes)) as typeof record;
	} catch {
		return "other";
	}
	if (
		record === null ||
		typeof record !== "object" ||
		record.format !== PROBE_RECORD_FORMAT ||
		record.version !== 1 ||
		typeof record.nonce !== "string" ||
		typeof record.writtenAt !== "string"
	) {
		return "other";
	}
	if (record.nonce === nonce) return "ours";
	if (!activeProbeNonces.has(record.nonce) && finishedProbeNonces.includes(record.nonce)) return "other";
	const writtenAtMs = Date.parse(record.writtenAt);
	return Number.isFinite(writtenAtMs) && Math.abs(Date.now() - writtenAtMs) <= CONCURRENT_PROBE_WINDOW_MS
		? "concurrent"
		: "other";
}

function errorDetail(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Overwrites and reads back one fixed probe object (`.atomic-probe`) under the configured prefix.
 * Needs ONLY read and write on the prefix (zero list, zero delete, zero container calls) so it
 * succeeds under least-privilege `sp=rcw` host credentials. A store without `writeProbe` gets a unique
 * `.probe/<nonce>` object instead, deleted afterwards.
 *
 * The object holds a probe record (format tag, per-run nonce, timestamp). Reading back a fresh record from another
 * run also counts as success, because two machines can check one prefix at once. Every read-back passes
 * `expectedSha256: null`, so no content-addressed cache layer can answer for the store.
 */
export async function probeSnapshotStorage(
	store: SnapshotObjectStore,
	options?: { readonly signal?: AbortSignal },
): Promise<SnapshotStorageProbeResult> {
	const started = performance.now();
	const signal = options?.signal;
	const result: ProbeResultBuilder = (fields) => ({
		...fields,
		storageUrl: store.url,
		storageType: store.storageType,
		latencyMs: Math.round(performance.now() - started),
	});
	const probeWriter = store as unknown as ProbeWritableStore;
	const usesFixedKey = typeof probeWriter.writeProbe === "function";
	const uniqueKeys: string[] = [];
	const nonces: string[] = [];
	const keyFor = (nonce: string) => (usesFixedKey ? SNAPSHOT_PROBE_KEY : `.probe/${nonce}`);
	const write = async (nonce: string): Promise<void> => {
		const payload = probeRecord(nonce);
		nonces.push(nonce);
		activeProbeNonces.add(nonce);
		if (usesFixedKey) {
			await probeWriter.writeProbe!(payload, signal);
			return;
		}
		uniqueKeys.push(keyFor(nonce));
		await store.putIfAbsent(keyFor(nonce), payload, {
			sha256: sha256Bytes(payload),
			size: payload.byteLength,
			contentType: "application/octet-stream",
			signal,
		});
	};
	const read = (nonce: string) => store.get(keyFor(nonce), { expectedSha256: null, signal });

	try {
		let nonce = randomUUID();
		let canWrite = false;
		let writeError: unknown;
		try {
			await write(nonce);
			canWrite = true;
		} catch (error) {
			writeError = error;
		}

		// Short-circuit clear container/bucket-missing, credential, or network errors rather than
		// running a second read that could misreport a missing bucket as "can read, can't write".
		if (!canWrite && writeError instanceof SnapshotStoreError) {
			if (
				writeError.code === "not-found" ||
				writeError.code === "credentials-missing" ||
				writeError.code === "credentials-invalid" ||
				writeError.code === "credentials-expired" ||
				writeError.code === "unreachable" ||
				writeError.code === "throttled"
			) {
				return result({
					ok: false,
					canRead: false,
					canWrite: false,
					message:
						writeError.code === "not-found"
							? `Bucket or container for ${store.url} does not exist (or is not visible to these credentials).`
							: writeError.message,
					errorCode: writeError.code,
				});
			}
		}

		let readBack: Uint8Array | undefined;
		let readError: unknown;
		let canRead = false;
		try {
			readBack = await read(nonce);
			canRead = true;
		} catch (error) {
			readError = error;
		}

		if (canWrite && canRead) {
			let outcome = classifyProbeReadBack(readBack, nonce);
			if (outcome === "other") {
				// The object may have changed in between, for example a slower machine's write: check once more.
				nonce = randomUUID();
				try {
					await write(nonce);
				} catch (error) {
					return recheckFailed(result, store, "writing", error);
				}
				try {
					outcome = classifyProbeReadBack(await read(nonce), nonce);
				} catch (error) {
					return recheckFailed(result, store, "reading", error);
				}
			}
			if (outcome !== "other") {
				return result({
					ok: true,
					canRead: true,
					canWrite: true,
					message:
						outcome === "concurrent"
							? `Storage ${store.url} is reachable (read and write verified). Another machine checked the same storage at the same time.`
							: `Storage ${store.url} is reachable (read and write verified).`,
				});
			}
			return result({
				ok: false,
				canRead: true,
				canWrite: true,
				message:
					`Storage ${store.url} accepted the probe object, but twice read back bytes that aren't a current probe ` +
					"record: a proxy or cache in front of the storage may be serving stale data. Run the check again.",
			});
		}

		if (canRead && !canWrite) {
			const code = writeError instanceof SnapshotStoreError ? writeError.code : "unreachable";
			const detail =
				code === "access-denied"
					? store.storageType === "local"
						? `can read, can't write: directory ${store.url} is not writable (access-denied). Check filesystem permissions.`
						: `can read, can't write: the credential lacks write (w) permission on ${store.url}`
					: `can read, can't write: ${errorDetail(writeError)}`;
			return result({ ok: false, canRead: true, canWrite: false, message: detail, errorCode: code });
		}

		if (canWrite && !canRead) {
			return cannotReadResult(result, store, readError);
		}

		const primary = writeError ?? readError;
		return result({
			ok: false,
			canRead: false,
			canWrite: false,
			message: errorDetail(primary),
			errorCode: primary instanceof SnapshotStoreError ? primary.code : "unreachable",
		});
	} finally {
		finishProbeNonces(nonces);
		if (uniqueKeys.length > 0) await store.deleteMany(uniqueKeys, { signal }).catch(() => {});
	}
}

type ProbeResultBuilder = (
	fields: Omit<SnapshotStorageProbeResult, "storageUrl" | "storageType" | "latencyMs">,
) => SnapshotStorageProbeResult;

function recheckFailed(
	result: ProbeResultBuilder,
	store: SnapshotObjectStore,
	stage: "writing" | "reading",
	error: unknown,
): SnapshotStorageProbeResult {
	return result({
		ok: false,
		canRead: true,
		canWrite: true,
		message: `Storage ${store.url} accepted a write and a read, but ${stage} the probe object again failed: ${errorDetail(error)}`,
		errorCode: error instanceof SnapshotStoreError ? error.code : "unreachable",
	});
}

function cannotReadResult(
	result: ProbeResultBuilder,
	store: SnapshotObjectStore,
	readError: unknown,
): SnapshotStorageProbeResult {
	const code = readError instanceof SnapshotStoreError ? readError.code : "unreachable";
	const detail =
		code === "access-denied"
			? `can write, can't read: the credential lacks read (r) permission on ${store.url}`
			: `can write, can't read: ${errorDetail(readError)}`;
	return result({ ok: false, canRead: false, canWrite: true, message: detail, errorCode: code });
}

export interface VerifySnapshotManifestsResult {
	readonly ok: boolean;
	readonly manifestsChecked: number;
	readonly blobsChecked: number;
	readonly missingBlobs: readonly string[];
	readonly corruptItems: readonly string[];
}

/**
 * Verifies every manifest under `manifests/` and checks that every referenced blob exists
 * (and, with `fullRead: true`, downloads and SHA-256 verifies every referenced blob).
 */
export async function verifySnapshotManifests(
	store: SnapshotObjectStore,
	options?: { readonly fullRead?: boolean; readonly signal?: AbortSignal },
): Promise<VerifySnapshotManifestsResult> {
	let manifestsChecked = 0;
	const referencedBlobs = new Set<string>();
	const corruptItems: string[] = [];

	for await (const manifestMeta of store.list("manifests/", { signal: options?.signal })) {
		manifestsChecked += 1;
		try {
			const bytes = await store.get(manifestMeta.key, { signal: options?.signal });
			if (bytes === undefined) continue;
			const refs = extractManifestDataKeys(bytes, store.url, manifestMeta.key);
			for (const ref of refs) referencedBlobs.add(ref);
		} catch {
			corruptItems.push(manifestMeta.key);
		}
	}

	const missingBlobs: string[] = [];
	for (const blobKey of referencedBlobs) {
		options?.signal?.throwIfAborted();
		if (options?.fullRead) {
			try {
				const bytes = await store.get(blobKey, { signal: options?.signal });
				if (bytes === undefined) missingBlobs.push(blobKey);
			} catch {
				corruptItems.push(blobKey);
			}
		} else {
			const meta = await store.head(blobKey, { signal: options?.signal });
			if (meta === undefined) missingBlobs.push(blobKey);
		}
	}

	return {
		ok: missingBlobs.length === 0 && corruptItems.length === 0,
		manifestsChecked,
		blobsChecked: referencedBlobs.size,
		missingBlobs,
		corruptItems,
	};
}
