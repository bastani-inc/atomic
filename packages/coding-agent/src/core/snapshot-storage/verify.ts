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
import { type SnapshotObjectMeta, type SnapshotObjectStore, snapshotCacheNamespace } from "./types.js";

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
/** Probes of one storage location in this process run one at a time, so they never overwrite each other. */
const probesInFlight = new Map<string, Promise<unknown>>();

function probeRecord(nonce: string, writtenAt: Date): Uint8Array {
	return new TextEncoder().encode(
		`${JSON.stringify({ format: PROBE_RECORD_FORMAT, version: 1, nonce, writtenAt: writtenAt.toISOString() })}\n`,
	);
}

/** Reads a well-formed probe record (any run's), or undefined for anything else. */
function parseProbeRecord(
	bytes: Uint8Array | undefined,
): { readonly nonce: string; readonly writtenAtMs: number } | undefined {
	if (bytes === undefined || bytes.byteLength > PROBE_RECORD_MAX_BYTES) return undefined;
	let record: { format?: unknown; version?: unknown; nonce?: unknown; writtenAt?: unknown };
	try {
		record = JSON.parse(new TextDecoder().decode(bytes)) as typeof record;
	} catch {
		return undefined;
	}
	if (
		record === null ||
		typeof record !== "object" ||
		record.format !== PROBE_RECORD_FORMAT ||
		record.version !== 1 ||
		typeof record.nonce !== "string" ||
		typeof record.writtenAt !== "string"
	) {
		return undefined;
	}
	const writtenAtMs = Date.parse(record.writtenAt);
	return Number.isFinite(writtenAtMs) ? { nonce: record.nonce, writtenAtMs } : undefined;
}

function versionToken(meta: SnapshotObjectMeta | undefined): string | undefined {
	return meta?.etag ?? meta?.generation;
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
 * The object holds a probe record (format tag, per-run nonce, write time). When the read-back isn't this run's exact
 * record, the probe writes and reads once more. Another machine's record then counts only when it was written after
 * that second write started and the object's ETag or generation changed across it: proof that the store took a write
 * and served a fresh read. Every read-back passes `expectedSha256: null`, so no content-addressed cache layer can
 * answer for the store.
 */
export async function probeSnapshotStorage(
	store: SnapshotObjectStore,
	options?: { readonly signal?: AbortSignal },
): Promise<SnapshotStorageProbeResult> {
	const location = snapshotCacheNamespace(store);
	for (;;) {
		const running = probesInFlight.get(location);
		if (running === undefined) break;
		await running.catch(() => {});
	}
	const probe = probeStorageOnce(store, options?.signal);
	probesInFlight.set(location, probe);
	try {
		return await probe;
	} finally {
		if (probesInFlight.get(location) === probe) probesInFlight.delete(location);
	}
}

async function probeStorageOnce(
	store: SnapshotObjectStore,
	signal: AbortSignal | undefined,
): Promise<SnapshotStorageProbeResult> {
	const started = performance.now();
	const result: ProbeResultBuilder = (fields) => ({
		...fields,
		storageUrl: store.url,
		storageType: store.storageType,
		latencyMs: Math.round(performance.now() - started),
	});
	const probeWriter = store as unknown as ProbeWritableStore;
	const usesFixedKey = typeof probeWriter.writeProbe === "function";
	const uniqueKeys: string[] = [];
	/** The exact bytes of each record this check wrote, by nonce. */
	const writtenSha = new Map<string, string>();
	const keyFor = (nonce: string) => (usesFixedKey ? SNAPSHOT_PROBE_KEY : `.probe/${nonce}`);
	const write = async (nonce: string, writtenAt: Date): Promise<void> => {
		const payload = probeRecord(nonce, writtenAt);
		writtenSha.set(nonce, sha256Bytes(payload));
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
	const isOwn = (bytes: Uint8Array | undefined, nonce: string) =>
		bytes !== undefined && sha256Bytes(bytes) === writtenSha.get(nonce);
	const reachable = (otherMachine: boolean) =>
		result({
			ok: true,
			canRead: true,
			canWrite: true,
			message: otherMachine
				? `Storage ${store.url} is reachable (read and write verified). Another machine checked the same storage at the same time.`
				: `Storage ${store.url} is reachable (read and write verified).`,
		});

	try {
		let nonce = randomUUID();
		let canWrite = false;
		let writeError: unknown;
		try {
			await write(nonce, new Date());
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
			if (isOwn(readBack, nonce)) return reachable(false);
			// Another machine's write can land between this write and read: write and read once more.
			let before: SnapshotObjectMeta | undefined;
			let secondRead: Uint8Array | undefined;
			let after: SnapshotObjectMeta | undefined;
			const secondWriteAt = new Date();
			nonce = randomUUID();
			try {
				if (usesFixedKey) before = await store.head(SNAPSHOT_PROBE_KEY, { signal });
			} catch (error) {
				return recheckFailed(result, store, "checking", error);
			}
			try {
				await write(nonce, secondWriteAt);
			} catch (error) {
				return recheckFailed(result, store, "writing", error);
			}
			try {
				secondRead = await read(nonce);
			} catch (error) {
				return recheckFailed(result, store, "reading", error);
			}
			if (isOwn(secondRead, nonce)) return reachable(parseProbeRecord(readBack) !== undefined);
			const other = usesFixedKey ? parseProbeRecord(secondRead) : undefined;
			if (other !== undefined && !writtenSha.has(other.nonce) && other.writtenAtMs > secondWriteAt.getTime()) {
				try {
					after = await store.head(SNAPSHOT_PROBE_KEY, { signal });
				} catch (error) {
					return recheckFailed(result, store, "checking", error);
				}
				const beforeToken = versionToken(before);
				const afterToken = versionToken(after);
				// A record written after this write started, on an object whose version changed across it.
				if (beforeToken !== undefined && afterToken !== undefined && beforeToken !== afterToken)
					return reachable(true);
			}
			return result({
				ok: false,
				canRead: true,
				canWrite: true,
				message:
					`Storage ${store.url} accepted the probe object, but twice read back something other than a newer probe ` +
					"record: a proxy or cache in front of the storage may be serving stale data, or dropping writes. Run the check again.",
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
		if (uniqueKeys.length > 0) await store.deleteMany(uniqueKeys, { signal }).catch(() => {});
	}
}

type ProbeResultBuilder = (
	fields: Omit<SnapshotStorageProbeResult, "storageUrl" | "storageType" | "latencyMs">,
) => SnapshotStorageProbeResult;

function recheckFailed(
	result: ProbeResultBuilder,
	store: SnapshotObjectStore,
	stage: "checking" | "writing" | "reading",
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
