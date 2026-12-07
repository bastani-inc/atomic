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
import { sleepAbortable } from "./retry.js";
import { sha256Bytes } from "./stream-utils.js";
import { type SnapshotObjectStore, snapshotCacheNamespace } from "./types.js";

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
/** Write-and-read attempts before the probe reports that it never read its own record back. */
const PROBE_ATTEMPTS = 3;
interface InFlightProbe {
	readonly done: Promise<void>;
}

/** Probes of one storage location in this process run one at a time, so they never overwrite each other. */
const probesInFlight = new Map<string, InFlightProbe>();

function probeRecord(nonce: string, writtenAt: Date): Uint8Array {
	return new TextEncoder().encode(
		`${JSON.stringify({ format: PROBE_RECORD_FORMAT, version: 1, nonce, writtenAt: writtenAt.toISOString() })}\n`,
	);
}

/** Reads the nonce of a well-formed probe record (any run's), or undefined for anything else. */
function parseProbeRecord(bytes: Uint8Array | undefined): { readonly nonce: string } | undefined {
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
	return Number.isFinite(Date.parse(record.writtenAt)) ? { nonce: record.nonce } : undefined;
}

/** Waits for another probe to finish, but rejects as soon as this caller's own `signal` aborts. */
function waitUnlessAborted(done: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
	if (signal === undefined) return done;
	signal.throwIfAborted();
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		void done.then(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		});
	});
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
 * The object holds a probe record (format tag, per-run nonce, write time). Only this run's exact record read back
 * shows the store took the write and served it: anything else is retried twice after a short random pause, which
 * lets two machines checking one prefix at once both pass, and then reported with both rights and the likely cause.
 * Every read-back passes `expectedSha256: null`, so no content-addressed cache layer can answer for the store.
 */
export async function probeSnapshotStorage(
	store: SnapshotObjectStore,
	options?: { readonly signal?: AbortSignal },
): Promise<SnapshotStorageProbeResult> {
	const location = snapshotCacheNamespace(store);
	for (;;) {
		const running = probesInFlight.get(location);
		if (running === undefined) break;
		await waitUnlessAborted(running.done, options?.signal);
	}
	let finish!: () => void;
	const done = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const entry: InFlightProbe = { done };
	probesInFlight.set(location, entry);
	try {
		return await probeStorageOnce(store, options?.signal);
	} finally {
		if (probesInFlight.get(location) === entry) probesInFlight.delete(location);
		finish();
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
	const reachable = () =>
		result({
			ok: true,
			canRead: true,
			canWrite: true,
			message: `Storage ${store.url} is reachable (read and write verified).`,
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
				writeError.code === "storage-not-found" ||
				writeError.code === "no-space" ||
				writeError.code === "request-rejected" ||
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
							? `Bucket or container for ${store.url} does not exist (or is not visible to these credentials) (not-found). Create it, or check its name in snapshots.storage.`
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
			const otherProbes = new Set<string>();
			for (let attempt = 1; ; attempt += 1) {
				if (isOwn(readBack, nonce)) return reachable();
				const other = parseProbeRecord(readBack);
				if (other !== undefined && !writtenSha.has(other.nonce)) otherProbes.add(other.nonce);
				if (attempt === PROBE_ATTEMPTS) break;
				// Another machine's write can land between this write and read: pause briefly, then write and read again.
				try {
					await sleepAbortable(50 + Math.floor(Math.random() * 200), signal);
				} catch (error) {
					return recheckFailed(result, store, "waiting to write", error);
				}
				nonce = randomUUID();
				try {
					await write(nonce, new Date());
				} catch (error) {
					return recheckFailed(result, store, "writing", error);
				}
				try {
					readBack = await read(nonce);
				} catch (error) {
					return recheckFailed(result, store, "reading", error);
				}
			}
			return result({
				ok: false,
				canRead: true,
				canWrite: true,
				// Several different records from other checks mean the object keeps changing under other writers.
				message:
					otherProbes.size > 1
						? `Storage ${store.url} accepted every probe write, but other machines' probe records kept replacing it: ` +
							"another machine is probably checking the same storage at the same time. Run the check again."
						: `Storage ${store.url} accepted every probe write, but never read one back: a proxy or cache in front of the ` +
							"storage might be serving stale data, or dropping writes. Run the check again.",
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
	stage: "waiting to write" | "writing" | "reading",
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
		} catch (error) {
			// Storage read without its key, or with another, is a setting to change, not damaged manifests.
			if (error instanceof SnapshotStoreError && error.code === "invalid-setting") throw error;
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
