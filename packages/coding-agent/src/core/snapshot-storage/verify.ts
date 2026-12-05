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

/**
 * Overwrites and reads back one fixed probe object (`.atomic-probe`) under the configured prefix.
 * Needs ONLY read and write on the prefix (zero list, zero delete, zero container calls) so it
 * succeeds under least-privilege `sp=rcw` host credentials.
 */
export async function probeSnapshotStorage(
	store: SnapshotObjectStore,
	options?: { readonly signal?: AbortSignal },
): Promise<SnapshotStorageProbeResult> {
	const started = performance.now();
	const token = `atomic-probe-${randomUUID()}`;
	const payload = new TextEncoder().encode(`${token}\n`);
	const expectedSha = sha256Bytes(payload);

	let canWrite = false;
	let writeError: unknown;
	const probeWriter = store as unknown as ProbeWritableStore;

	// Every read-back passes `expectedSha256: null` and compares locally, so no content-addressed cache layer
	// can answer for the store: only bytes the store returns count as a successful read.
	try {
		if (typeof probeWriter.writeProbe === "function") {
			await probeWriter.writeProbe(payload, options?.signal);
		} else {
			// Fallback for wrapped or custom stores: create one unique probe object under `.probe/`.
			const fallbackKey = `.probe/${randomUUID()}`;
			await store.putIfAbsent(fallbackKey, payload, {
				sha256: expectedSha,
				size: payload.byteLength,
				contentType: "application/octet-stream",
				signal: options?.signal,
			});
			let readBack: Uint8Array | undefined;
			let fallbackReadError: unknown;
			try {
				readBack = await store.get(fallbackKey, { expectedSha256: null, signal: options?.signal });
			} catch (error) {
				fallbackReadError = error;
			}
			await store.deleteMany([fallbackKey], { signal: options?.signal }).catch(() => {});
			const latencyMs = Math.round(performance.now() - started);
			if (fallbackReadError !== undefined) return cannotReadResult(store, fallbackReadError, latencyMs);
			const ok = readBack !== undefined && sha256Bytes(readBack) === expectedSha;
			return {
				ok,
				canRead: true,
				canWrite: true,
				storageUrl: store.url,
				storageType: store.storageType,
				message: ok
					? `Storage ${store.url} is reachable (read and write verified).`
					: `Storage ${store.url} accepted the probe object, but reading it back returned ${readBack === undefined ? "nothing" : "different bytes"}.`,
				latencyMs,
			};
		}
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
			return {
				ok: false,
				canRead: false,
				canWrite: false,
				storageUrl: store.url,
				storageType: store.storageType,
				message:
					writeError.code === "not-found"
						? `Bucket or container for ${store.url} does not exist (or is not visible to these credentials).`
						: writeError.message,
				errorCode: writeError.code,
				latencyMs: Math.round(performance.now() - started),
			};
		}
	}

	let canRead = false;
	let readError: unknown;
	let matched = false;
	try {
		const readBack = await store.get(SNAPSHOT_PROBE_KEY, { expectedSha256: null, signal: options?.signal });
		canRead = true;
		matched = canWrite && readBack !== undefined && sha256Bytes(readBack) === expectedSha;
		if (canWrite && !matched && typeof probeWriter.writeProbe === "function") {
			// Another machine checking the same prefix can overwrite the fixed probe object between the write and
			// the read. Write and read once more before reporting it.
			const retryPayload = new TextEncoder().encode(`atomic-probe-${randomUUID()}\n`);
			await probeWriter.writeProbe(retryPayload, options?.signal);
			const retryRead = await store.get(SNAPSHOT_PROBE_KEY, { expectedSha256: null, signal: options?.signal });
			matched = retryRead !== undefined && sha256Bytes(retryRead) === sha256Bytes(retryPayload);
		}
	} catch (error) {
		readError = error;
	}

	const latencyMs = Math.round(performance.now() - started);

	if (canWrite && canRead && matched) {
		return {
			ok: true,
			canRead: true,
			canWrite: true,
			storageUrl: store.url,
			storageType: store.storageType,
			message: `Storage ${store.url} is reachable (read and write verified).`,
			latencyMs,
		};
	}

	if (canWrite && canRead) {
		return {
			ok: false,
			canRead: true,
			canWrite: true,
			storageUrl: store.url,
			storageType: store.storageType,
			message:
				`Storage ${store.url} accepted the probe object, but twice read back different bytes: another machine may be ` +
				"checking the same storage at the same time, or a proxy may be serving stale data. Run the check again.",
			latencyMs,
		};
	}

	if (canRead && !canWrite) {
		const code = writeError instanceof SnapshotStoreError ? writeError.code : "unreachable";
		const detail =
			code === "access-denied"
				? store.storageType === "local"
					? `can read, can't write: directory ${store.url} is not writable (access-denied). Check filesystem permissions.`
					: `can read, can't write: the credential lacks write (w) permission on ${store.url}`
				: `can read, can't write: ${writeError instanceof Error ? writeError.message : String(writeError)}`;
		return {
			ok: false,
			canRead: true,
			canWrite: false,
			storageUrl: store.url,
			storageType: store.storageType,
			message: detail,
			errorCode: code,
			latencyMs,
		};
	}

	if (canWrite && !canRead) {
		return cannotReadResult(store, readError, latencyMs);
	}

	const primary = writeError ?? readError;
	const code = primary instanceof SnapshotStoreError ? primary.code : "unreachable";
	return {
		ok: false,
		canRead: false,
		canWrite: false,
		storageUrl: store.url,
		storageType: store.storageType,
		message:
			primary instanceof Error ? primary.message : `Storage ${store.url} could not be checked: ${String(primary)}`,
		errorCode: code,
		latencyMs,
	};
}

function cannotReadResult(
	store: SnapshotObjectStore,
	readError: unknown,
	latencyMs: number,
): SnapshotStorageProbeResult {
	const code = readError instanceof SnapshotStoreError ? readError.code : "unreachable";
	const detail =
		code === "access-denied"
			? `can write, can't read: the credential lacks read (r) permission on ${store.url}`
			: `can write, can't read: ${readError instanceof Error ? readError.message : String(readError)}`;
	return {
		ok: false,
		canRead: false,
		canWrite: true,
		storageUrl: store.url,
		storageType: store.storageType,
		message: detail,
		errorCode: code,
		latencyMs,
	};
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
