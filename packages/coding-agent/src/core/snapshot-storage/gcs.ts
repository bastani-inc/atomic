/**
 * Zero-SDK plain-HTTP Google Cloud Storage (and `fake-gcs-server` emulator) adapter
 * for SnapshotObjectStore using the GCS JSON API v1.
 *
 * Authentication:
 * - Host credential (`credentialFile` / `credential` with `type: "gcs-token"`): sends
 *   `Authorization: Bearer <accessToken>` via plain HTTP with ZERO cloud SDK packages installed,
 *   disabling ambient Google ADC completely.
 * - Emulator (`STORAGE_EMULATOR_HOST` or explicit `http://` `options.gcs.endpoint`): plain HTTP
 *   anonymous requests (ZERO cloud SDKs required).
 * - Ambient Google ADC (`GOOGLE_APPLICATION_CREDENTIALS`, `gcloud auth application-default login`,
 *   Workload Identity Federation, GCE/GKE metadata server): lazily loads optional
 *   `google-auth-library` from `node_modules` or `<agentDir>/npm`
 *   (`atomic install npm:google-auth-library@11.3.4`).
 *
 * Key guarantees:
 * - Conditional create (`ifGenerationMatch=0`) on both single-shot and resumable multipart uploads.
 * - Strict HTTP 308 Range handling — missing `Range` header means nothing persisted (never
 *   assumes `chunkEnd`), and partial `Range: bytes=0-K` (`K < chunkEnd`) resends from `K + 1`
 *   on the SAME chunk.
 * - Status probe uses `Content-Range: bytes *\/*` (with runtime detection of emulators that
 *   prematurely finalize on `bytes *\/*`), sends `x-goog-hash` (`crc32c`, `md5`) on the final chunk,
 *   and verifies post-finalize size + digest (repairing corrupt CAS keys via `ifGenerationMatch`
 *   overwrite with zero DELETE calls).
 * - HEAD-first on content-addressed keys avoids re-uploading existing valid large blobs.
 * - Supports `putConditional` (`ifGenerationMatch`) for zero-delete encrypted key repair.
 */

import { createHash, randomBytes } from "node:crypto";
import { formatDurationText } from "@bastani/atomic-ai/utils/durations/text";
import { AmbientTokenSource, transientTokenFailure } from "./ambient-token.js";
import { HostCredentialManager } from "./credentials.js";
import {
	describeSnapshotStorageOperation,
	refusalCause,
	SNAPSHOT_CLOUD_STORAGE_DOCS_URL,
	SnapshotStoreError,
	snapshotEndpointOrigin,
	storageFullError,
} from "./errors.js";
import { chainConflictError, isSameChainHeadWrite } from "./local.js";
import {
	DEFAULT_IDLE_TIMEOUT_MS,
	defaultOptionalSdkSearchPaths,
	loadOptionalCloudAuthPackage,
	snapshotHttpFetch,
	verifyWebStreamSha256,
} from "./optional-sdk.js";
import { type ResolvedProxyConfig, resolveSnapshotProxy } from "./proxy.js";
import {
	attachRetryAfterMs,
	createRequestAbortScope,
	isIdleTimeoutError,
	isTransientNetworkError,
	parseRetryAfterMs,
	readErrorResponseText,
	withSnapshotRetry,
} from "./retry.js";
import {
	assertObjectSize,
	assertReportedSize,
	assertResponseSize,
	Crc32cHasher,
	checkRangedResponse,
	collectStreamVerified,
	computeAdaptivePartBytes,
	consumeBody,
	crc32cBase64Bytes,
	downloadRangesToFileAtomic,
	isReplayableByteSource,
	iterateSourceChunks,
	md5Base64Bytes,
	objectSizeMismatch,
	parseHttpDate,
	RangeDownloadUnsupportedError,
	readByteSourceToBuffer,
	readRangedBody,
	readRangePart,
	readsWholeInOneGet,
	reportedByteCount,
	sha256Bytes,
	storedByFirstByte,
	writeStreamToFileAtomic,
} from "./stream-utils.js";
import {
	assertSha256Hex,
	type CompareAndSwapHeadOptions,
	type CompareAndSwapHeadResult,
	chainHeadObjectKey,
	DEFAULT_MULTIPART_CONCURRENCY,
	DEFAULT_SNAPSHOT_STORAGE_TUNING,
	type OpenSnapshotObjectStoreOptions,
	type SnapshotByteSource,
	type SnapshotChainHead,
	type SnapshotChainHeadState,
	type SnapshotDeleteFailure,
	type SnapshotDeleteManyResult,
	type SnapshotDeleteTarget,
	type SnapshotGetOptions,
	type SnapshotGetToFileOptions,
	type SnapshotListOptions,
	type SnapshotListPage,
	type SnapshotObjectMeta,
	type SnapshotObjectStore,
	type SnapshotPutIfAbsentOptions,
	type SnapshotPutIfAbsentResult,
	type SnapshotStorageTuning,
	type SnapshotTouchOptions,
	sha256FromDataObjectKey,
	snapshotCacheNamespace,
	validateRelativeKey,
	validateRelativePrefix,
} from "./types.js";
import type { ParsedGcsStorageUrl } from "./url.js";
import { SnapshotVerifiedMemo } from "./verified-memo.js";

const GCS_DEFAULT_ENDPOINT = "https://storage.googleapis.com";
const GCS_STORAGE_SCOPE = "https://www.googleapis.com/auth/devstorage.read_write";
const GCS_DELETE_CONCURRENCY = 16;
const GCS_RESUMABLE_QUANTUM = 256 * 1024;
const DEFAULT_PAGE_SIZE = 1000;
const PROBE_KEY = ".atomic-probe";

interface GcsHttpError extends Error {
	readonly statusCode?: number;
	readonly retryAfter?: string;
}

interface GcsJsonObject {
	readonly name?: string;
	readonly size?: string | number;
	readonly etag?: string;
	readonly generation?: string | number;
	readonly metageneration?: string | number;
	readonly md5Hash?: string;
	readonly crc32c?: string;
	readonly updated?: string;
	readonly timeCreated?: string;
	readonly metadata?: Readonly<Record<string, string | undefined>>;
}

/**
 * A metadata size as reads other than a download take it, through `Number()`; a value it can't convert, such as an
 * object without a usable `toString`, is NaN instead of an error.
 */
function lenientSize(value: unknown): number {
	try {
		return Number(value);
	} catch {
		return Number.NaN;
	}
}

interface GcsRawObjectMeta {
	readonly size: number;
	/** The size exactly as the service reported it: NaN when it reported none, or something that isn't a byte count. */
	readonly reportedSize: number;
	readonly lastModified: Date;
	readonly etag?: string;
	readonly metadataSha256?: string;
	readonly md5Hash?: string;
	readonly crc32c?: string;
	readonly generation?: string;
	readonly metageneration?: string;
	readonly storeNow?: Date;
}

interface GoogleAuthLibraryModule {
	readonly GoogleAuth: new (options: {
		readonly scopes: readonly string[];
	}) => {
		getAccessToken(): Promise<string | null | undefined>;
	};
}

function isExpiredAuthGcsError(error: unknown, credManager?: HostCredentialManager): boolean {
	const err = error as GcsHttpError | undefined;
	const status = err?.statusCode;
	if (status !== 401 && status !== 403) return false;
	const msg = String(err?.message ?? "").toLowerCase();
	if (status === 401 || msg.includes("invalid credentials") || msg.includes("expired")) return true;
	if (credManager?.isCurrentlyExpired()) return true;
	if (credManager?.isKnownUnexpired()) return false;
	return msg.includes("token");
}

function parseGcsRangeEnd(rangeHeader: string | null): number {
	if (!rangeHeader) return -1;
	const match = /bytes=0-(\d+)/u.exec(rangeHeader);
	return match ? Number(match[1]) : -1;
}

function buildMultipartRelatedBody(
	metadataJson: string,
	contentType: string,
	payload: Uint8Array,
): { readonly contentType: string; readonly body: Uint8Array } {
	const boundary = `atomic_${randomBytes(12).toString("hex")}`;
	const part1 = Buffer.from(
		`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataJson}\r\n` +
			`--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`,
		"utf8",
	);
	const closing = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
	const combined = new Uint8Array(part1.byteLength + payload.byteLength + closing.byteLength);
	combined.set(part1, 0);
	combined.set(payload, part1.byteLength);
	combined.set(closing, part1.byteLength + payload.byteLength);
	return {
		contentType: `multipart/related; boundary=${boundary}`,
		body: combined,
	};
}

function parseGcsErrorMessage(text: string, status: number): string {
	try {
		const parsed = JSON.parse(text) as { error?: { message?: string } };
		if (parsed?.error?.message) return parsed.error.message;
	} catch {
		// Fall back to plain body text
	}
	return text.trim() || `GCS returned HTTP ${status}`;
}

function trimTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 0x2f) end -= 1;
	return end === value.length ? value : value.slice(0, end);
}

export class GcsSnapshotObjectStore implements SnapshotObjectStore {
	readonly storageType = "gcs" as const;
	readonly url: string;
	readonly cacheNamespace: string;
	readonly usesHostCredential: boolean;
	private readonly parsed: ParsedGcsStorageUrl;
	private readonly options: OpenSnapshotObjectStoreOptions;
	private readonly tuning: SnapshotStorageTuning;
	private readonly hostCredentials?: HostCredentialManager;
	private readonly apiBaseUrl: string;
	private readonly isEmulator: boolean;
	private readonly proxy?: ResolvedProxyConfig;
	private readonly hasExplicitPartBytes: boolean;
	private readonly verifiedMemo: SnapshotVerifiedMemo;
	private googleAuthPromise?: Promise<{ getAccessToken(): Promise<string | null | undefined> }>;
	private googleTokens?: AmbientTokenSource<string>;
	private lastResponseDate?: Date;
	/**
	 * Learned at runtime if an emulator (e.g. fake-gcs-server) mistakenly responds HTTP 200 and
	 * finalizes partial bytes when queried with the standard GCS status probe `Content-Range: bytes *\/*`.
	 */
	private serverFinalizesOnStatusProbe = false;

	constructor(parsed: ParsedGcsStorageUrl, options: OpenSnapshotObjectStoreOptions) {
		this.parsed = parsed;
		this.options = options;
		this.url = parsed.canonicalUrl;
		this.tuning = { ...DEFAULT_SNAPSHOT_STORAGE_TUNING, ...options.tuning };
		this.hasExplicitPartBytes = options.tuning?.multipartPartBytes !== undefined;
		const hasHostCred = options.credential !== undefined || options.credentialFile !== undefined;
		this.usesHostCredential = hasHostCred;
		if (hasHostCred) {
			this.hostCredentials = new HostCredentialManager({
				storageType: "gcs",
				storageUrl: this.url,
				credentialFile: options.credentialFile,
				credential: options.credential,
			});
		}

		const env = options.env ?? process.env;
		const emulatorHost = env.STORAGE_EMULATOR_HOST?.trim();
		const explicitEndpoint = options.gcs?.endpoint?.trim();
		this.apiBaseUrl = trimTrailingSlashes(explicitEndpoint || emulatorHost || GCS_DEFAULT_ENDPOINT);
		this.isEmulator = Boolean(emulatorHost) || Boolean(explicitEndpoint?.startsWith("http://"));
		this.proxy = resolveSnapshotProxy(this.apiBaseUrl, { proxyUrl: options.proxyUrl, env });
		this.cacheNamespace = this.apiBaseUrl;
		this.verifiedMemo = new SnapshotVerifiedMemo(snapshotCacheNamespace(this), options.cacheDir);
	}

	credentialSummary() {
		return this.hostCredentials?.summary();
	}

	private fullName(relativeKey: string): string {
		validateRelativeKey(relativeKey, this.url);
		return this.parsed.prefix ? `${this.parsed.prefix}/${relativeKey}` : relativeKey;
	}

	private fullPrefix(relativePrefix: string): string {
		const clean = validateRelativePrefix(relativePrefix, this.url);
		if (!this.parsed.prefix) return clean;
		if (!clean) return `${this.parsed.prefix}/`;
		return `${this.parsed.prefix}/${clean}`;
	}

	private stripPrefix(fullName: string): string | undefined {
		if (!this.parsed.prefix) return fullName;
		const head = `${this.parsed.prefix}/`;
		if (!fullName.startsWith(head)) return undefined;
		return fullName.slice(head.length);
	}

	private objectJsonUrl(fullName: string, query?: Readonly<Record<string, string>>): string {
		const url = new URL(
			`${this.apiBaseUrl}/storage/v1/b/${encodeURIComponent(this.parsed.bucket)}/o/${encodeURIComponent(fullName)}`,
		);
		if (query) {
			for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
		}
		return url.toString();
	}

	private listUrl(query: Readonly<Record<string, string>>): string {
		const url = new URL(`${this.apiBaseUrl}/storage/v1/b/${encodeURIComponent(this.parsed.bucket)}/o`);
		for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
		return url.toString();
	}

	private uploadUrl(query: Readonly<Record<string, string>>): string {
		const url = new URL(`${this.apiBaseUrl}/upload/storage/v1/b/${encodeURIComponent(this.parsed.bucket)}/o`);
		for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
		return url.toString();
	}

	private async getBearerAuthHeader(signal?: AbortSignal): Promise<string | undefined> {
		if (this.hostCredentials !== undefined) {
			const cred = await this.hostCredentials.get(signal);
			if (cred.type === "gcs-token") return `Bearer ${cred.accessToken}`;
			throw new SnapshotStoreError({
				code: "credentials-missing",
				storageUrl: this.url,
				summary: `GCS client received unsupported credential type "${cred.type}"`,
				hint: "Use gcs-token credentials for GCS snapshot storage.",
				retryable: false,
			});
		}
		if (this.isEmulator) return undefined;

		// Ambient Google ADC lazily loads optional `google-auth-library`, which caches the token itself.
		this.googleTokens ??= new AmbientTokenSource<string>({
			storageUrl: this.url,
			cloud: "Google Cloud",
			refreshMarginMs: 0,
			timeoutMs: this.tuning.requestTimeoutMs,
			retryDelayMs: this.tuning.retryBaseDelayMs,
			classifyFailure: (error) => transientTokenFailure(error) ?? "final",
			fetchToken: async () => {
				this.googleAuthPromise ??= (async () => {
					const searchPaths = defaultOptionalSdkSearchPaths(this.options, this.options.env ?? process.env);
					const mod = await loadOptionalCloudAuthPackage<GoogleAuthLibraryModule>("gcp", this.url, searchPaths);
					return new mod.GoogleAuth({ scopes: [GCS_STORAGE_SCOPE] });
				})().catch((error) => {
					this.googleAuthPromise = undefined;
					throw error;
				});
				const auth = await this.googleAuthPromise;
				const token = await auth.getAccessToken();
				if (!token) {
					throw new SnapshotStoreError({
						code: "credentials-missing",
						storageUrl: this.url,
						summary: `No Google Cloud credentials found for ${this.url}`,
						hint: `Run \`gcloud auth application-default login\`, attach a GCP service account, or set GOOGLE_APPLICATION_CREDENTIALS. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
						retryable: false,
					});
				}
				return { value: `Bearer ${token}` };
			},
		});
		return this.googleTokens.get(signal);
	}

	private async runRequest<T>(
		operation: string,
		key: string | undefined,
		signal: AbortSignal | undefined,
		fn: (reqSignal: AbortSignal, attempt: number) => Promise<T>,
	): Promise<T> {
		return withSnapshotRetry(
			async (attempt) => {
				let refreshedHostCred = false;
				for (;;) {
					const scope = createRequestAbortScope(this.tuning.requestTimeoutMs, signal);
					try {
						return await fn(scope.signal, attempt);
					} catch (error) {
						if (
							this.hostCredentials !== undefined &&
							!refreshedHostCred &&
							isExpiredAuthGcsError(error, this.hostCredentials)
						) {
							refreshedHostCred = true;
							await this.hostCredentials.refreshOnce(signal);
							continue;
						}
						throw this.mapError(operation, key, error, scope.timedOut(), signal?.aborted === true);
					} finally {
						scope.dispose();
					}
				}
			},
			{
				tuning: this.tuning,
				storageUrl: this.url,
				operation,
				key,
				signal,
			},
		);
	}

	private async sendGcsRequestWithBody<T>(
		operation: string,
		key: string | undefined,
		method: string,
		rawUrl: string,
		consume: (res: Response, reqSignal: AbortSignal) => Promise<T>,
		options?: {
			readonly headers?: Readonly<Record<string, string>>;
			readonly body?: Uint8Array | string;
			readonly signal?: AbortSignal;
		},
	): Promise<T> {
		return this.runRequest(operation, key, options?.signal, async (reqSignal) => {
			const authHeader = await this.getBearerAuthHeader(reqSignal);
			const headers: Record<string, string> = {
				...(options?.headers ?? {}),
				...(authHeader ? { authorization: authHeader } : {}),
			};
			if (options?.body !== undefined && headers["content-length"] === undefined) {
				const len =
					typeof options.body === "string" ? Buffer.byteLength(options.body, "utf8") : options.body.byteLength;
				headers["content-length"] = String(len);
			}
			const res = await snapshotHttpFetch(
				rawUrl,
				{
					method,
					headers,
					...(options?.body !== undefined ? { body: options.body as unknown as RequestInit["body"] } : {}),
					signal: reqSignal,
				},
				this.proxy,
				this.tuning.idleTimeoutMs,
			);
			const parsedDate = parseHttpDate(res.headers.get("date") ?? undefined);
			if (parsedDate !== undefined) this.lastResponseDate = parsedDate;
			if (res.ok) {
				return await consume(res, reqSignal);
			}

			const bodyText = await readErrorResponseText(res, reqSignal);
			const err = new Error(parseGcsErrorMessage(bodyText, res.status)) as GcsHttpError;
			(err as { statusCode?: number }).statusCode = res.status;
			(err as { retryAfter?: string }).retryAfter = res.headers.get("retry-after") ?? undefined;
			throw err;
		});
	}

	private async sendGcsRequest(
		operation: string,
		key: string | undefined,
		method: string,
		rawUrl: string,
		options?: {
			readonly headers?: Readonly<Record<string, string>>;
			readonly body?: Uint8Array | string;
			readonly signal?: AbortSignal;
		},
	): Promise<Response> {
		return this.sendGcsRequestWithBody(operation, key, method, rawUrl, async (res) => res, options);
	}

	private mapError(
		operation: string,
		key: string | undefined,
		error: unknown,
		timedOut: boolean,
		callerAborted: boolean,
	): SnapshotStoreError {
		if (error instanceof SnapshotStoreError) return error;
		if (callerAborted) {
			return new SnapshotStoreError({
				code: "aborted",
				storageUrl: this.url,
				key,
				operation,
				summary: `GCS snapshot storage ${operation} was aborted`,
				hint: "Retry when ready.",
				retryable: false,
				cause: error,
			});
		}
		const targetDesc = key ? `"${key}" under ${this.url}` : this.url;
		const doing = `${describeSnapshotStorageOperation(operation)} ${targetDesc}`;
		if (timedOut) {
			return new SnapshotStoreError({
				code: "unreachable",
				storageUrl: this.url,
				key,
				operation,
				summary: `${snapshotEndpointOrigin(this.apiBaseUrl)} took longer than ${formatDurationText(this.tuning.requestTimeoutMs)} ${doing}`,
				hint: "Check network connectivity or raise snapshots.tuning.requestTimeoutMs.",
				retryable: true,
				cause: error,
			});
		}
		if (isIdleTimeoutError(error)) {
			return new SnapshotStoreError({
				code: "unreachable",
				storageUrl: this.url,
				key,
				operation,
				summary: `${snapshotEndpointOrigin(this.apiBaseUrl)} sent and received nothing for ${formatDurationText(this.tuning.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS)} while ${doing}`,
				hint: "Check network connectivity or raise snapshots.tuning.idleTimeoutMs.",
				retryable: true,
				cause: error,
			});
		}
		const httpErr = error as GcsHttpError | undefined;
		const status = httpErr?.statusCode;
		const rawMsg = error instanceof Error ? error.message : String(error);

		if (
			rawMsg.includes("Could not load the default credentials") ||
			rawMsg.includes("Unable to detect a Project Id") ||
			rawMsg.includes("GOOGLE_APPLICATION_CREDENTIALS")
		) {
			return new SnapshotStoreError({
				code: "credentials-missing",
				storageUrl: this.url,
				key,
				operation,
				summary: `No Google Cloud credentials found for ${this.url}`,
				hint: `Run \`gcloud auth application-default login\`, attach a GCP service account, or set GOOGLE_APPLICATION_CREDENTIALS. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
				retryable: false,
				cause: error,
			});
		}
		const hostExpired = this.hostCredentials !== undefined && isExpiredAuthGcsError(error, this.hostCredentials);
		if (status === 401 || hostExpired) {
			return new SnapshotStoreError({
				code: this.hostCredentials !== undefined ? "credentials-expired" : "credentials-missing",
				storageUrl: this.url,
				key,
				operation,
				statusCode: status,
				summary: `GCS authentication failed while ${doing}`,
				hint:
					this.hostCredentials !== undefined
						? "The host-supplied downscoped token expired or was rejected; refresh the credential file and retry."
						: `Check Google Application Default Credentials or run \`gcloud auth application-default login\`. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
				retryable: this.hostCredentials !== undefined,
				cause: error,
			});
		}
		if (status === 507) {
			return storageFullError({
				service: "GCS",
				storageUrl: this.url,
				key,
				operation,
				statusCode: status,
				errorCode: undefined,
			});
		}
		if (status === 403) {
			const unexpiredHostRefusal = this.hostCredentials?.isKnownUnexpired() === true;
			return new SnapshotStoreError({
				code: "access-denied",
				storageUrl: this.url,
				key,
				operation,
				statusCode: 403,
				summary: unexpiredHostRefusal
					? `The snapshot credential was refused while ${doing}`
					: `GCS access denied while ${doing}`,
				hint: unexpiredHostRefusal
					? "The credential is not expired, so check that its prefix boundary and permissions match snapshots.storage."
					: this.hostCredentials !== undefined
						? "Verify the downscoped credential boundary permits this operation on this prefix."
						: `Grant roles/storage.objectUser (or roles/storage.objectAdmin for GC) on bucket "${this.parsed.bucket}". See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
				retryable: false,
				cause: error,
			});
		}
		if (status === 404 && /^(?:the specified bucket does not exist\.?|bucket not found)$/iu.test(rawMsg.trim())) {
			return new SnapshotStoreError({
				code: "storage-not-found",
				storageUrl: this.url,
				key,
				operation,
				statusCode: 404,
				summary: `GCS bucket "${this.parsed.bucket}" does not exist (or is not visible to these credentials)`,
				hint: `Check the bucket name in the storage URL, or create bucket "${this.parsed.bucket}".`,
				retryable: false,
				cause: refusalCause("GCS", status, undefined),
			});
		}
		if (status === 404) {
			return new SnapshotStoreError({
				code: "not-found",
				storageUrl: this.url,
				key,
				operation,
				statusCode: 404,
				summary: `GCS snapshot object or bucket not found while ${doing}`,
				hint: `Ensure bucket "${this.parsed.bucket}" exists.`,
				retryable: false,
				cause: error,
			});
		}
		if (status === 412 || status === 409) {
			return new SnapshotStoreError({
				code: "precondition-failed",
				storageUrl: this.url,
				key,
				operation,
				statusCode: status,
				summary: `Precondition failed while ${doing}`,
				hint: "The object already exists or its generation/metageneration changed concurrently.",
				retryable: false,
				cause: error,
			});
		}
		if (status === 429 || status === 503) {
			const retryAfter = parseRetryAfterMs(httpErr?.retryAfter);
			return attachRetryAfterMs(
				new SnapshotStoreError({
					code: "throttled",
					storageUrl: this.url,
					key,
					operation,
					statusCode: status,
					summary: `GCS throttled requests while ${doing} (HTTP ${status})`,
					hint: "The storage service is limiting how many requests it takes.",
					retryable: true,
					cause: error,
				}),
				retryAfter,
			);
		}
		if (status === 408) {
			return new SnapshotStoreError({
				code: "unreachable",
				storageUrl: this.url,
				key,
				operation,
				statusCode: status,
				summary: `GCS timed out waiting for the request while ${describeSnapshotStorageOperation(operation)} ${targetDesc}`,
				hint: "Check the network if this keeps happening.",
				retryable: true,
				cause: refusalCause("GCS", status, undefined),
			});
		}
		if (status === 501 || (status !== undefined && status >= 400 && status < 500)) {
			return new SnapshotStoreError({
				code: "request-rejected",
				storageUrl: this.url,
				key,
				operation,
				statusCode: status,
				summary: `GCS refused the request with HTTP ${status} while ${describeSnapshotStorageOperation(operation)} ${targetDesc}`,
				hint:
					status === 501
						? "The service or emulator does not implement this request; retrying won't help."
						: "Retrying the same request won't help. Check the storage URL and settings, or report this answer if they are correct.",
				retryable: false,
				cause: refusalCause("GCS", status, undefined),
			});
		}
		if (status !== undefined && status >= 500) {
			const retryAfter = parseRetryAfterMs(httpErr?.retryAfter);
			return attachRetryAfterMs(
				new SnapshotStoreError({
					code: "unreachable",
					storageUrl: this.url,
					key,
					operation,
					statusCode: status,
					summary: `${snapshotEndpointOrigin(this.apiBaseUrl)} answered HTTP ${status} while ${doing}`,
					hint: "This is usually a temporary GCS error.",
					retryable: true,
					cause: error,
				}),
				retryAfter,
			);
		}
		const networkTransient = isTransientNetworkError(error);
		return new SnapshotStoreError({
			code: "unreachable",
			storageUrl: this.url,
			key,
			operation,
			statusCode: status,
			summary: `Couldn't reach ${snapshotEndpointOrigin(this.apiBaseUrl)} while ${describeSnapshotStorageOperation(operation)} ${targetDesc}: ${rawMsg}`,
			hint: "Check that the endpoint is right and reachable from this machine, including proxy settings and network rules.",
			retryable: networkTransient,
			cause: error,
		});
	}

	async putIfAbsent(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions,
	): Promise<SnapshotPutIfAbsentResult> {
		const expectedSha256 = assertSha256Hex(options.sha256, this.url);
		const fullName = this.fullName(key);
		const contentType = options.contentType ?? "application/octet-stream";

		// HEAD first on content-addressed keys so valid existing objects are deduped
		// without re-uploading large blobs.
		if (sha256FromDataObjectKey(key) === expectedSha256) {
			const existing = await this.headRaw(key, options.signal);
			if (existing !== undefined) {
				return this.verifyOrRepairExistingAfterConflict(
					key,
					fullName,
					source,
					expectedSha256,
					options.size,
					contentType,
					undefined,
					undefined,
					existing,
					options.signal,
				);
			}
		}

		if (options.size <= this.tuning.multipartThresholdBytes) {
			const bytes = await readByteSourceToBuffer(source, options.size, this.url, key, options.signal);
			const actualSha = sha256Bytes(bytes);
			if (actualSha !== expectedSha256) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "putIfAbsent",
					summary: `SHA-256 mismatch uploading "${key}": expected ${expectedSha256}, actual ${actualSha}`,
					hint: "The payload changed before upload; aborting write.",
					retryable: false,
				});
			}
			const expectedMd5Base64 = md5Base64Bytes(bytes);
			const expectedCrc32cBase64 = crc32cBase64Bytes(bytes);
			try {
				return await this.putSingleShotVerified(
					key,
					fullName,
					bytes,
					expectedSha256,
					expectedMd5Base64,
					expectedCrc32cBase64,
					contentType,
					"0",
					true,
					options.signal,
				);
			} catch (error) {
				if (error instanceof SnapshotStoreError && error.code === "precondition-failed") {
					return this.verifyOrRepairExistingAfterConflict(
						key,
						fullName,
						bytes,
						expectedSha256,
						options.size,
						contentType,
						expectedMd5Base64,
						expectedCrc32cBase64,
						undefined,
						options.signal,
					);
				}
				throw error;
			}
		}

		try {
			return await this.putResumableMultipart(
				key,
				fullName,
				source,
				expectedSha256,
				options.size,
				contentType,
				"0",
				3,
				options.signal,
			);
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "precondition-failed") {
				return this.verifyOrRepairExistingAfterConflict(
					key,
					fullName,
					source,
					expectedSha256,
					options.size,
					contentType,
					undefined,
					undefined,
					undefined,
					options.signal,
				);
			}
			throw error;
		}
	}

	/** Conditional overwrite matching an existing generation (used by EncryptedSnapshotObjectStore for corrupt CAS repair). */
	async putConditional(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions & { readonly ifMatchEtag?: string; readonly ifGenerationMatch?: string },
	): Promise<SnapshotPutIfAbsentResult> {
		const expectedSha256 = assertSha256Hex(options.sha256, this.url);
		const fullName = this.fullName(key);
		const contentType = options.contentType ?? "application/octet-stream";
		const ifGen = options.ifGenerationMatch ?? "0";

		if (options.size <= this.tuning.multipartThresholdBytes) {
			const bytes = await readByteSourceToBuffer(source, options.size, this.url, key, options.signal);
			const actualSha = sha256Bytes(bytes);
			if (actualSha !== expectedSha256) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "putConditional",
					summary: `SHA-256 mismatch uploading "${key}": expected ${expectedSha256}, actual ${actualSha}`,
					hint: "The payload changed before upload; aborting write.",
					retryable: false,
				});
			}
			return this.putSingleShotVerified(
				key,
				fullName,
				bytes,
				expectedSha256,
				md5Base64Bytes(bytes),
				crc32cBase64Bytes(bytes),
				contentType,
				ifGen,
				false,
				options.signal,
			);
		}
		return this.putResumableMultipart(
			key,
			fullName,
			source,
			expectedSha256,
			options.size,
			contentType,
			ifGen,
			1,
			options.signal,
		);
	}

	private async putSingleShotVerified(
		key: string,
		fullName: string,
		bytes: Uint8Array,
		expectedSha256: string,
		expectedMd5Base64: string,
		expectedCrc32cBase64: string,
		contentType: string,
		ifGenerationMatch: string,
		allowRepair: boolean,
		signal?: AbortSignal,
	): Promise<SnapshotPutIfAbsentResult> {
		const kmsKeyName = this.options.gcs?.kmsKeyName?.trim();
		const metadataJson = JSON.stringify({
			name: fullName,
			contentType,
			md5Hash: expectedMd5Base64,
			crc32c: expectedCrc32cBase64,
			metadata: { sha256: expectedSha256 },
		});
		const multipart = buildMultipartRelatedBody(metadataJson, contentType, bytes);
		const res = await this.sendGcsRequest(
			"putIfAbsent",
			key,
			"POST",
			this.uploadUrl({
				uploadType: "multipart",
				ifGenerationMatch,
				...(kmsKeyName ? { kmsKeyName } : {}),
			}),
			{
				headers: { "content-type": multipart.contentType },
				body: multipart.body,
				signal,
			},
		);
		const resDate = parseHttpDate(res.headers.get("date") ?? undefined) ?? this.lastResponseDate;
		const bodyObj = (await res.json().catch(() => ({}))) as GcsJsonObject;
		const raw = this.rawFromJsonOrHead(key, bodyObj, resDate, signal);
		const resolvedRaw = await raw;

		const verified = await this.checkRawIntegrity(
			key,
			resolvedRaw,
			bytes.byteLength,
			expectedSha256,
			expectedMd5Base64,
			expectedCrc32cBase64,
			signal,
		);
		if (!verified.ok) {
			if (allowRepair && resolvedRaw?.generation !== undefined && sha256FromDataObjectKey(key) === expectedSha256) {
				try {
					return await this.putSingleShotVerified(
						key,
						fullName,
						bytes,
						expectedSha256,
						expectedMd5Base64,
						expectedCrc32cBase64,
						contentType,
						resolvedRaw.generation,
						false,
						signal,
					);
				} catch {
					// Fall through and report corrupt; never delete on hot path.
				}
			}
			throw new SnapshotStoreError({
				code: "corrupt",
				storageUrl: this.url,
				key,
				operation: "putIfAbsent",
				summary: `Post-finalize verification failed for GCS object "${key}": ${verified.reason}`,
				hint: "The stored object size or checksum did not match the uploaded payload.",
				retryable: false,
			});
		}

		await this.verifiedMemo.record(key, expectedSha256, bytes.byteLength, resolvedRaw?.generation);
		return {
			created: true,
			bytes: bytes.byteLength,
			etag: resolvedRaw?.etag,
			generation: resolvedRaw?.generation,
			metageneration: resolvedRaw?.metageneration,
			lastModified: resolvedRaw?.lastModified,
			storeNow: resolvedRaw?.storeNow ?? resDate,
		};
	}

	private async rawFromJsonOrHead(
		key: string,
		bodyObj: GcsJsonObject,
		storeNow: Date | undefined,
		signal?: AbortSignal,
	): Promise<GcsRawObjectMeta | undefined> {
		if (bodyObj.size !== undefined && (bodyObj.md5Hash !== undefined || bodyObj.crc32c !== undefined)) {
			const updated = bodyObj.updated ?? bodyObj.timeCreated;
			return {
				size: lenientSize(bodyObj.size),
				reportedSize: reportedByteCount(bodyObj.size),
				lastModified: updated ? new Date(updated) : new Date(0),
				etag: bodyObj.etag,
				generation: bodyObj.generation !== undefined ? String(bodyObj.generation) : undefined,
				metageneration: bodyObj.metageneration !== undefined ? String(bodyObj.metageneration) : undefined,
				storeNow: storeNow ?? this.lastResponseDate,
				metadataSha256: bodyObj.metadata?.sha256,
				md5Hash: bodyObj.md5Hash,
				crc32c: bodyObj.crc32c,
			};
		}
		return this.headRaw(key, signal);
	}

	private effectiveChunkBytes(totalSize: number): number {
		return computeAdaptivePartBytes(totalSize, this.tuning.multipartPartBytes, this.hasExplicitPartBytes, {
			minPartBytes: GCS_RESUMABLE_QUANTUM,
			maxPartBytes: 64 * 1024 * 1024,
			maxPartCount: 100_000,
			alignBytes: GCS_RESUMABLE_QUANTUM,
		});
	}

	private async putResumableMultipart(
		key: string,
		fullName: string,
		source: SnapshotByteSource,
		expectedSha256: string,
		totalSize: number,
		contentType: string,
		ifGenerationMatch: string,
		repairBudget: number,
		signal?: AbortSignal,
	): Promise<SnapshotPutIfAbsentResult> {
		const maxSessionRestarts = isReplayableByteSource(source) ? Math.max(4, this.tuning.maxRetries) : 0;
		let sessionRestart = 0;

		for (;;) {
			const kmsKeyName = this.options.gcs?.kmsKeyName?.trim();
			const initRes = await this.sendGcsRequest(
				"createResumableUpload",
				key,
				"POST",
				this.uploadUrl({
					uploadType: "resumable",
					name: fullName,
					ifGenerationMatch,
					...(kmsKeyName ? { kmsKeyName } : {}),
				}),
				{
					headers: {
						"content-type": "application/json; charset=UTF-8",
						"x-upload-content-type": contentType,
						"x-upload-content-length": String(totalSize),
					},
					body: JSON.stringify({
						contentType,
						metadata: { sha256: expectedSha256 },
					}),
					signal,
				},
			);
			const sessionUri = initRes.headers.get("location");
			if (!sessionUri) {
				throw new SnapshotStoreError({
					code: "unreachable",
					storageUrl: this.url,
					key,
					operation: "createResumableUpload",
					summary: `GCS createResumableUpload returned no Location header for "${key}"`,
					hint: "Verify GCS resumable upload endpoint support.",
					retryable: false,
				});
			}

			const chunkSize = this.effectiveChunkBytes(totalSize);
			const shaHash = createHash("sha256");
			const md5Hash = createHash("md5");
			const crc32c = new Crc32cHasher();
			let bytesRead = 0;
			let committedOffset = 0;
			let finalResponseDate: Date | undefined;
			let finalized = false;
			let prematureFinalizeGeneration: string | undefined;
			let expectedMd5Base64: string | undefined;
			let expectedCrc32cBase64: string | undefined;
			let finalMeta: GcsJsonObject = {};
			let needsSessionRestart = false;

			for await (const chunk of iterateSourceChunks(source, chunkSize, signal)) {
				shaHash.update(chunk.data);
				md5Hash.update(chunk.data);
				crc32c.update(chunk.data);
				bytesRead += chunk.data.byteLength;

				const chunkStart = chunk.offset;
				const chunkEnd = chunkStart + chunk.data.byteLength - 1;
				const isFinalChunk = chunkEnd === totalSize - 1;

				let finalGoogHashHeader: string | undefined;
				if (isFinalChunk) {
					const actualSha = shaHash.digest("hex");
					if (bytesRead !== totalSize || actualSha !== expectedSha256) {
						throw new SnapshotStoreError({
							code: "corrupt",
							storageUrl: this.url,
							key,
							operation: "putIfAbsent",
							summary: `Integrity mismatch before finalizing GCS resumable upload for "${key}": expected ${totalSize} bytes (${expectedSha256}), read ${bytesRead} bytes (${actualSha})`,
							hint: "The source file changed during upload; final chunk was not sent.",
							retryable: false,
						});
					}
					expectedMd5Base64 = md5Hash.digest("base64");
					expectedCrc32cBase64 = crc32c.digestBase64();
					finalGoogHashHeader = `crc32c=${expectedCrc32cBase64},md5=${expectedMd5Base64}`;
				}

				if (chunkEnd < committedOffset) {
					continue;
				}

				// Loop on the same chunk until every byte up to `chunkEnd` is confirmed persisted
				// (handling 308 with partial `Range: bytes=0-K` where K < chunkEnd, and never treating
				// a missing `Range` header as committed!).
				let chunkCursor = Math.max(chunkStart, committedOffset);
				while (chunkCursor <= chunkEnd) {
					const sendStart = chunkCursor;
					const slice = chunk.data.subarray(sendStart - chunkStart);
					const rangeHeader = `bytes ${sendStart}-${chunkEnd}/${totalSize}`;

					type ChunkOutcome =
						| { readonly kind: "continue"; readonly committedEnd: number; readonly date?: Date }
						| { readonly kind: "partial"; readonly committedEnd: number; readonly date?: Date }
						| {
								readonly kind: "done";
								readonly committedEnd: number;
								readonly body: GcsJsonObject;
								readonly date?: Date;
						  }
						| { readonly kind: "premature"; readonly generation?: string }
						| { readonly kind: "restart" };

					let lastChunkFailureWasHttpStatus = false;
					const outcome: ChunkOutcome = await this.runRequest(
						"uploadResumableChunk",
						key,
						signal,
						async (reqSignal, attempt) => {
							let effectiveStart = sendStart;
							let effectiveSlice = slice;
							if (attempt > 0) {
								if (this.serverFinalizesOnStatusProbe) {
									if (!lastChunkFailureWasHttpStatus) {
										return { kind: "restart" as const };
									}
								} else {
									const authHeader = await this.getBearerAuthHeader(reqSignal);
									const probe = await snapshotHttpFetch(
										sessionUri,
										{
											method: "PUT",
											headers: {
												"content-length": "0",
												"content-range": "bytes */*",
												...(authHeader ? { authorization: authHeader } : {}),
											},
											signal: reqSignal,
										},
										this.proxy,
										this.tuning.idleTimeoutMs,
									);
									const probeDate = parseHttpDate(probe.headers.get("date") ?? undefined);
									if (probeDate !== undefined) this.lastResponseDate = probeDate;
									if (probe.status === 404 || probe.status === 410) {
										return { kind: "restart" as const };
									}
									if (probe.status === 200 || probe.status === 201) {
										const body = (await probe.json().catch(() => ({}))) as GcsJsonObject;
										const reportedSize = body.size !== undefined ? Number(body.size) : undefined;
										if (!isFinalChunk || (reportedSize !== undefined && reportedSize !== totalSize)) {
											this.serverFinalizesOnStatusProbe = true;
											return {
												kind: "premature" as const,
												generation: body.generation !== undefined ? String(body.generation) : undefined,
											};
										}
										return { kind: "done" as const, committedEnd: totalSize - 1, body, date: probeDate };
									}
									if (probe.status === 308) {
										const serverCommittedEnd = parseGcsRangeEnd(probe.headers.get("range"));
										if (serverCommittedEnd >= chunkEnd) {
											return {
												kind: "continue" as const,
												committedEnd: serverCommittedEnd,
												date: probeDate,
											};
										}
										if (serverCommittedEnd + 1 < chunkStart) {
											return { kind: "restart" as const };
										}
										if (serverCommittedEnd + 1 > effectiveStart) {
											effectiveStart = serverCommittedEnd + 1;
											effectiveSlice = chunk.data.subarray(effectiveStart - chunkStart);
										}
									} else {
										const err = new Error(
											`GCS resumable upload status probe failed with HTTP ${probe.status}`,
										) as GcsHttpError;
										(err as { statusCode?: number }).statusCode = probe.status;
										(err as { retryAfter?: string }).retryAfter =
											probe.headers.get("retry-after") ?? undefined;
										throw err;
									}
								}
							}

							const authHeader = await this.getBearerAuthHeader(reqSignal);
							const uploadHeaders: Record<string, string> = {
								"content-type": contentType,
								"content-length": String(effectiveSlice.byteLength),
								"content-range":
									effectiveStart === sendStart
										? rangeHeader
										: `bytes ${effectiveStart}-${chunkEnd}/${totalSize}`,
								...(finalGoogHashHeader ? { "x-goog-hash": finalGoogHashHeader } : {}),
								...(authHeader ? { authorization: authHeader } : {}),
							};
							let res: Response;
							try {
								res = await snapshotHttpFetch(
									sessionUri,
									{
										method: "PUT",
										headers: uploadHeaders,
										body: effectiveSlice as unknown as RequestInit["body"],
										signal: reqSignal,
									},
									this.proxy,
									this.tuning.idleTimeoutMs,
								);
							} catch (fetchErr) {
								lastChunkFailureWasHttpStatus = false;
								throw fetchErr;
							}
							const resDate = parseHttpDate(res.headers.get("date") ?? undefined);
							if (resDate !== undefined) this.lastResponseDate = resDate;

							if (res.status === 404 || res.status === 410) {
								return { kind: "restart" as const };
							}
							if (res.status === 308) {
								// Missing Range header means 0 bytes persisted (never assume chunkEnd).
								const persistedEnd = parseGcsRangeEnd(res.headers.get("range"));
								if (persistedEnd < effectiveStart) {
									lastChunkFailureWasHttpStatus = true;
									const err = new Error(
										"GCS resumable upload returned HTTP 308 without advancing Range",
									) as GcsHttpError;
									(err as { statusCode?: number }).statusCode = 503;
									throw err;
								}
								if (persistedEnd < chunkEnd) {
									return { kind: "partial" as const, committedEnd: persistedEnd, date: resDate };
								}
								return { kind: "continue" as const, committedEnd: persistedEnd, date: resDate };
							}
							if (res.status === 200 || res.status === 201) {
								const body = (await res.json().catch(() => ({}))) as GcsJsonObject;
								const reportedSize = body.size !== undefined ? Number(body.size) : undefined;
								if (!isFinalChunk || (reportedSize !== undefined && reportedSize !== totalSize)) {
									return {
										kind: "premature" as const,
										generation: body.generation !== undefined ? String(body.generation) : undefined,
									};
								}
								return { kind: "done" as const, committedEnd: chunkEnd, body, date: resDate };
							}
							lastChunkFailureWasHttpStatus = true;
							const errBody = await readErrorResponseText(res, reqSignal);
							const err = new Error(parseGcsErrorMessage(errBody, res.status)) as GcsHttpError;
							(err as { statusCode?: number }).statusCode = res.status;
							(err as { retryAfter?: string }).retryAfter = res.headers.get("retry-after") ?? undefined;
							throw err;
						},
					);

					if (outcome.kind === "restart") {
						needsSessionRestart = true;
						break;
					}
					if (outcome.kind === "premature") {
						prematureFinalizeGeneration = outcome.generation;
						break;
					}
					if (outcome.date !== undefined) finalResponseDate = outcome.date;
					if (outcome.kind === "partial") {
						committedOffset = outcome.committedEnd + 1;
						chunkCursor = committedOffset;
						continue;
					}
					committedOffset = outcome.committedEnd + 1;
					if (outcome.kind === "done") {
						finalized = true;
						finalMeta = outcome.body;
					}
					break;
				}

				if (needsSessionRestart || prematureFinalizeGeneration !== undefined) break;
			}

			if (needsSessionRestart) {
				if (sessionRestart < maxSessionRestarts) {
					sessionRestart += 1;
					continue;
				}
				throw new SnapshotStoreError({
					code: "unreachable",
					storageUrl: this.url,
					key,
					operation: "putIfAbsent",
					summary: `GCS resumable upload session for "${key}" expired or lost offset after ${sessionRestart} restarts`,
					hint: "Retry the snapshot save.",
					retryable: true,
				});
			}

			if (prematureFinalizeGeneration !== undefined || !finalized || bytesRead !== totalSize) {
				const rawAfter = await this.headRaw(key, signal);
				const badGen = prematureFinalizeGeneration ?? rawAfter?.generation;
				if (
					repairBudget > 0 &&
					badGen !== undefined &&
					isReplayableByteSource(source) &&
					sha256FromDataObjectKey(key) === expectedSha256
				) {
					return this.putResumableMultipart(
						key,
						fullName,
						source,
						expectedSha256,
						totalSize,
						contentType,
						badGen,
						repairBudget - 1,
						signal,
					);
				}
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "putIfAbsent",
					summary: `GCS resumable upload for "${key}" finalized prematurely or incompletely (${bytesRead}/${totalSize} bytes)`,
					hint: "The object was not confirmed complete by the server.",
					retryable: false,
				});
			}

			const rawFinal = await this.rawFromJsonOrHead(key, finalMeta, finalResponseDate, signal);
			const verified = await this.checkRawIntegrity(
				key,
				rawFinal,
				totalSize,
				expectedSha256,
				expectedMd5Base64,
				expectedCrc32cBase64,
				signal,
			);
			if (!verified.ok) {
				const badGen =
					rawFinal?.generation ?? (finalMeta.generation !== undefined ? String(finalMeta.generation) : undefined);
				if (
					repairBudget > 0 &&
					badGen !== undefined &&
					isReplayableByteSource(source) &&
					sha256FromDataObjectKey(key) === expectedSha256
				) {
					return this.putResumableMultipart(
						key,
						fullName,
						source,
						expectedSha256,
						totalSize,
						contentType,
						badGen,
						repairBudget - 1,
						signal,
					);
				}
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "putIfAbsent",
					summary: `Post-finalize verification failed for GCS object "${key}": ${verified.reason}`,
					hint: "The finalized object size or checksum did not match the uploaded payload.",
					retryable: false,
				});
			}

			const finalGeneration =
				rawFinal?.generation ?? (finalMeta.generation !== undefined ? String(finalMeta.generation) : undefined);
			await this.verifiedMemo.record(key, expectedSha256, totalSize, finalGeneration);
			return {
				created: true,
				bytes: totalSize,
				etag: rawFinal?.etag ?? finalMeta.etag,
				generation: finalGeneration,
				metageneration:
					rawFinal?.metageneration ??
					(finalMeta.metageneration !== undefined ? String(finalMeta.metageneration) : undefined),
				lastModified: rawFinal?.lastModified,
				storeNow: rawFinal?.storeNow ?? finalResponseDate ?? this.lastResponseDate,
			};
		}
	}

	private async computeSourceDigests(
		source: SnapshotByteSource,
		expectedSize: number,
		signal?: AbortSignal,
	): Promise<{ readonly md5Base64: string; readonly crc32cBase64: string } | undefined> {
		if (!isReplayableByteSource(source)) return undefined;
		const md5 = createHash("md5");
		const crc = new Crc32cHasher();
		let total = 0;
		for await (const chunk of iterateSourceChunks(source, 1024 * 1024, signal)) {
			md5.update(chunk.data);
			crc.update(chunk.data);
			total += chunk.data.byteLength;
		}
		if (total !== expectedSize) return undefined;
		return { md5Base64: md5.digest("base64"), crc32cBase64: crc.digestBase64() };
	}

	private async verifyExistingBytesStreaming(
		key: string,
		expectedSize: number,
		expectedSha256: string,
		signal?: AbortSignal,
	): Promise<{ readonly ok: true; readonly generation?: string } | { readonly ok: false; readonly reason: string }> {
		const fullName = this.fullName(key);
		try {
			const { generation, result } = await this.sendGcsRequestWithBody(
				"get",
				key,
				"GET",
				this.objectJsonUrl(fullName, { alt: "media" }),
				async (res, reqSignal) => ({
					generation: res.headers.get("x-goog-generation") ?? undefined,
					result: await verifyWebStreamSha256(res.body, expectedSize, expectedSha256, this.url, key, reqSignal),
				}),
				{ signal },
			);
			if (result.ok) {
				await this.verifiedMemo.record(key, expectedSha256, expectedSize, generation);
				return { ok: true, generation };
			}
			return result;
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "not-found") {
				return { ok: false, reason: "object disappeared before read-back verification" };
			}
			throw error;
		}
	}

	private async checkRawIntegrity(
		key: string,
		raw: GcsRawObjectMeta | undefined,
		expectedSize: number,
		expectedSha256: string,
		expectedMd5Base64: string | undefined,
		expectedCrc32cBase64: string | undefined,
		signal?: AbortSignal,
	): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
		if (raw === undefined) {
			return { ok: false, reason: "object missing after upload" };
		}
		if (raw.size !== expectedSize) {
			return { ok: false, reason: `size mismatch (stored ${raw.size}, expected ${expectedSize})` };
		}
		if (raw.metadataSha256 !== undefined && raw.metadataSha256 !== expectedSha256) {
			return {
				ok: false,
				reason: `metadata sha256 mismatch (stored ${raw.metadataSha256}, expected ${expectedSha256})`,
			};
		}
		let confirmedByServerDigest = false;
		if (raw.md5Hash !== undefined && expectedMd5Base64 !== undefined) {
			if (raw.md5Hash !== expectedMd5Base64) {
				return { ok: false, reason: `md5 mismatch (stored ${raw.md5Hash}, expected ${expectedMd5Base64})` };
			}
			confirmedByServerDigest = true;
		}
		if (raw.crc32c !== undefined && expectedCrc32cBase64 !== undefined) {
			if (raw.crc32c !== expectedCrc32cBase64) {
				return { ok: false, reason: `crc32c mismatch (stored ${raw.crc32c}, expected ${expectedCrc32cBase64})` };
			}
			confirmedByServerDigest = true;
		}
		if (!confirmedByServerDigest || raw.metadataSha256 === undefined) {
			return this.verifyExistingBytesStreaming(key, expectedSize, expectedSha256, signal);
		}
		return { ok: true };
	}

	private async verifyOrRepairExistingAfterConflict(
		key: string,
		fullName: string,
		source: SnapshotByteSource,
		expectedSha256: string,
		expectedSize: number,
		contentType: string,
		expectedMd5Base64: string | undefined,
		expectedCrc32cBase64: string | undefined,
		knownRaw: GcsRawObjectMeta | undefined,
		signal?: AbortSignal,
	): Promise<SnapshotPutIfAbsentResult> {
		const raw = knownRaw ?? (await this.headRaw(key, signal));
		if (raw === undefined) {
			throw new SnapshotStoreError({
				code: "precondition-failed",
				storageUrl: this.url,
				key,
				operation: "putIfAbsent",
				summary: `GCS object "${key}" conflicted on create but disappeared before verification`,
				hint: "Retry the upload.",
				retryable: true,
			});
		}

		// Check local verified-object memo keyed by (key, sha256, size, generation) first;
		// any write in GCS allocates a new generation, so a mismatch or missing memo falls back to full verification.
		if (
			raw.size === expectedSize &&
			(raw.metadataSha256 === undefined || raw.metadataSha256 === expectedSha256) &&
			(await this.verifiedMemo.has(key, expectedSha256, expectedSize, raw.generation))
		) {
			return {
				created: false,
				bytes: raw.size,
				etag: raw.etag,
				generation: raw.generation,
				metageneration: raw.metageneration,
				lastModified: raw.lastModified,
				storeNow: raw.storeNow,
			};
		}

		let md5Expected = expectedMd5Base64;
		let crcExpected = expectedCrc32cBase64;
		if (md5Expected === undefined && (raw.md5Hash !== undefined || raw.crc32c !== undefined)) {
			const digests = await this.computeSourceDigests(source, expectedSize, signal);
			md5Expected = digests?.md5Base64;
			crcExpected = digests?.crc32cBase64;
		}

		const verified = await this.checkRawIntegrity(
			key,
			raw,
			expectedSize,
			expectedSha256,
			md5Expected,
			crcExpected,
			signal,
		);
		if (verified.ok) {
			await this.verifiedMemo.record(key, expectedSha256, expectedSize, raw.generation);
			return {
				created: false,
				bytes: raw.size,
				etag: raw.etag,
				generation: raw.generation,
				metageneration: raw.metageneration,
				lastModified: raw.lastModified,
				storeNow: raw.storeNow,
			};
		}

		// Never trust a corrupt existing CAS object! Repair via conditional OVERWRITE on bad generation (ZERO DELETE!).
		if (
			sha256FromDataObjectKey(key) === expectedSha256 &&
			raw.generation !== undefined &&
			isReplayableByteSource(source)
		) {
			try {
				if (expectedSize <= this.tuning.multipartThresholdBytes) {
					const bytes =
						source instanceof Uint8Array
							? source
							: await readByteSourceToBuffer(source, expectedSize, this.url, key, signal);
					return await this.putSingleShotVerified(
						key,
						fullName,
						bytes,
						expectedSha256,
						md5Expected ?? md5Base64Bytes(bytes),
						crcExpected ?? crc32cBase64Bytes(bytes),
						contentType,
						raw.generation,
						false,
						signal,
					);
				}
				return await this.putResumableMultipart(
					key,
					fullName,
					source,
					expectedSha256,
					expectedSize,
					contentType,
					raw.generation,
					1,
					signal,
				);
			} catch (repairError) {
				if (repairError instanceof SnapshotStoreError && repairError.code === "precondition-failed") {
					const reRaw = await this.headRaw(key, signal);
					const reCheck = await this.checkRawIntegrity(
						key,
						reRaw,
						expectedSize,
						expectedSha256,
						md5Expected,
						crcExpected,
						signal,
					);
					if (reCheck.ok && reRaw !== undefined) {
						return {
							created: false,
							bytes: reRaw.size,
							etag: reRaw.etag,
							generation: reRaw.generation,
							metageneration: reRaw.metageneration,
							lastModified: reRaw.lastModified,
							storeNow: reRaw.storeNow,
						};
					}
				}
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "putIfAbsent",
					summary: `Existing GCS object "${key}" is corrupt (${verified.reason}) and conditional overwrite repair failed`,
					hint: "Ensure the credential grants object write permission on this prefix or run garbage collection.",
					retryable: false,
					cause: repairError,
				});
			}
		}

		throw new SnapshotStoreError({
			code: "corrupt",
			storageUrl: this.url,
			key,
			operation: "putIfAbsent",
			summary: `Existing GCS object "${key}" failed integrity verification (${verified.reason})`,
			hint: "Refusing to dedupe or overwrite a mismatched immutable snapshot object.",
			retryable: false,
		});
	}

	private async headRaw(key: string, signal?: AbortSignal): Promise<GcsRawObjectMeta | undefined> {
		const fullName = this.fullName(key);
		try {
			const { storeNow, meta } = await this.sendGcsRequestWithBody(
				"head",
				key,
				"GET",
				this.objectJsonUrl(fullName),
				async (res) => ({
					storeNow: parseHttpDate(res.headers.get("date") ?? undefined) ?? this.lastResponseDate,
					meta: (await res.json()) as GcsJsonObject,
				}),
				{ signal },
			);
			const updated = meta.updated ?? meta.timeCreated;
			return {
				size: lenientSize(meta.size ?? 0),
				reportedSize: reportedByteCount(meta.size),
				lastModified: updated ? new Date(updated) : new Date(0),
				etag: meta.etag,
				metadataSha256: meta.metadata?.sha256,
				md5Hash: typeof meta.md5Hash === "string" ? meta.md5Hash : undefined,
				crc32c: typeof meta.crc32c === "string" ? meta.crc32c : undefined,
				generation: meta.generation !== undefined ? String(meta.generation) : undefined,
				metageneration: meta.metageneration !== undefined ? String(meta.metageneration) : undefined,
				storeNow,
			};
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "not-found") return undefined;
			throw error;
		}
	}

	async exists(key: string, options?: { readonly signal?: AbortSignal }): Promise<boolean> {
		return await storedByFirstByte(this, key, options?.signal);
	}

	async head(key: string, options?: { readonly signal?: AbortSignal }): Promise<SnapshotObjectMeta | undefined> {
		const raw = await this.headRaw(key, options?.signal);
		if (raw === undefined) return undefined;
		return {
			key,
			size: raw.size,
			lastModified: raw.lastModified,
			etag: raw.etag,
			sha256: raw.metadataSha256 ?? sha256FromDataObjectKey(key),
			generation: raw.generation,
			metageneration: raw.metageneration,
			storeNow: raw.storeNow,
		};
	}

	async get(key: string, options?: SnapshotGetOptions): Promise<Uint8Array | undefined> {
		assertObjectSize(options?.sizeBytes, this.url, key);
		const fullName = this.fullName(key);
		const expectedSha256 =
			options?.range !== undefined
				? undefined
				: options?.expectedSha256 === null
					? undefined
					: (options?.expectedSha256 ?? sha256FromDataObjectKey(key));
		const rangeHeader =
			options?.range === undefined ? undefined : `bytes=${options.range.start}-${options.range.endInclusive}`;
		try {
			const { bytes, generation } = await this.sendGcsRequestWithBody(
				"get",
				key,
				"GET",
				this.objectJsonUrl(fullName, { alt: "media" }),
				async (res, reqSignal) => {
					const range = options?.range;
					if (range === undefined) assertResponseSize(res, options?.sizeBytes, this.url, key);
					const bytes =
						range === undefined
							? await consumeBody(res.body, (chunks) =>
									collectStreamVerified(chunks, {
										expectedSha256,
										expectedSize: options?.sizeBytes,
										storageUrl: this.url,
										key,
										signal: reqSignal,
									}),
								)
							: await readRangedBody(
									res.body,
									checkRangedResponse(res, range, this.url, key),
									range,
									this.url,
									key,
									reqSignal,
								);
					return { bytes, generation: res.headers.get("x-goog-generation") ?? undefined };
				},
				{
					headers: rangeHeader ? { range: rangeHeader } : undefined,
					signal: options?.signal,
				},
			);
			if (expectedSha256 !== undefined) {
				await this.verifiedMemo.record(key, expectedSha256, bytes.byteLength, generation);
			}
			if (options?.range === undefined) options?.onVersion?.({ generation });
			return bytes;
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "not-found") return undefined;
			throw error;
		}
	}

	async getToFile(key: string, destPath: string, options?: SnapshotGetToFileOptions): Promise<boolean> {
		assertObjectSize(options?.sizeBytes, this.url, key);
		const fullName = this.fullName(key);
		const expectedSha256 =
			options?.expectedSha256 === null ? undefined : (options?.expectedSha256 ?? sha256FromDataObjectKey(key));
		const concurrency = this.tuning.multipartConcurrency ?? DEFAULT_MULTIPART_CONCURRENCY;
		// An object whose size the caller knows and that one GET reads whole skips the HEAD: the GET's own size check
		// holds it to that size, and every HEAD costs a request and, since undici closes the connection after one, a
		// new connection for the next request.
		let raw: GcsRawObjectMeta | undefined;
		if (!readsWholeInOneGet(options?.sizeBytes, this.tuning.multipartThresholdBytes, concurrency)) {
			raw = await this.headRaw(key, options?.signal);
			if (raw === undefined) return false;
			assertReportedSize(raw.reportedSize, this.url, key);
			if (options?.sizeBytes !== undefined && raw.size !== options.sizeBytes) {
				throw objectSizeMismatch(this.url, key, options.sizeBytes, raw.size);
			}
		}

		if (raw !== undefined && raw.size > this.tuning.multipartThresholdBytes && concurrency > 1) {
			const rangeBytes = this.effectiveChunkBytes(raw.size);
			if (raw.size > rangeBytes) {
				try {
					const query: Record<string, string> = {
						alt: "media",
						...(raw.generation !== undefined ? { generation: raw.generation } : {}),
					};
					const { bytes } = await downloadRangesToFileAtomic({
						destPath,
						totalSize: raw.size,
						rangeBytes,
						concurrency,
						expectedSha256,
						storageUrl: this.url,
						key,
						sync: options?.sync,
						signal: options?.signal,
						fetchRange: (start, endInclusive, reqSignal) =>
							this.sendGcsRequestWithBody(
								"getToFile",
								key,
								"GET",
								this.objectJsonUrl(fullName, query),
								(res, bodySignal) =>
									readRangePart(res, { start, endInclusive }, raw.size, this.url, key, bodySignal),
								{
									headers: { range: `bytes=${start}-${endInclusive}` },
									signal: reqSignal,
								},
							),
					});
					if (expectedSha256 !== undefined) {
						await this.verifiedMemo.record(key, expectedSha256, bytes, raw.generation);
					}
					return true;
				} catch (error) {
					if (error instanceof SnapshotStoreError && error.code === "not-found") return false;
					if (!(error instanceof RangeDownloadUnsupportedError)) throw error;
				}
			}
		}

		try {
			const { written, generation } = await this.sendGcsRequestWithBody(
				"getToFile",
				key,
				"GET",
				this.objectJsonUrl(fullName, { alt: "media" }),
				async (res, reqSignal) => {
					assertResponseSize(res, options?.sizeBytes, this.url, key);
					return {
						written: await consumeBody(res.body, (chunks) =>
							writeStreamToFileAtomic(chunks, destPath, {
								expectedSha256,
								expectedSize: options?.sizeBytes,
								storageUrl: this.url,
								key,
								sync: options?.sync,
								signal: reqSignal,
							}),
						),
						generation: res.headers.get("x-goog-generation") ?? undefined,
					};
				},
				{
					signal: options?.signal,
				},
			);
			if (expectedSha256 !== undefined) {
				await this.verifiedMemo.record(key, expectedSha256, written.bytes, generation);
			}
			return true;
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "not-found") return false;
			throw error;
		}
	}

	async listPage(prefix: string, options?: SnapshotListOptions): Promise<SnapshotListPage> {
		const fullPref = this.fullPrefix(prefix);
		const pageSize = Math.max(1, Math.min(options?.pageSize ?? DEFAULT_PAGE_SIZE, 1000));
		const query: Record<string, string> = {
			maxResults: String(pageSize),
			...(fullPref ? { prefix: fullPref } : {}),
			...(options?.cursor ? { pageToken: options.cursor } : {}),
		};
		const { storeNow, body } = await this.sendGcsRequestWithBody(
			"list",
			undefined,
			"GET",
			this.listUrl(query),
			async (res) => ({
				storeNow: parseHttpDate(res.headers.get("date") ?? undefined) ?? this.lastResponseDate,
				body: (await res.json()) as { readonly items?: readonly GcsJsonObject[]; readonly nextPageToken?: string },
			}),
			{
				signal: options?.signal,
			},
		);
		const objects: SnapshotObjectMeta[] = [];

		for (const item of body.items ?? []) {
			if (!item.name) continue;
			const relKey = this.stripPrefix(item.name);
			if (relKey === undefined || relKey === PROBE_KEY) continue;
			const updated = item.updated ?? item.timeCreated;
			objects.push({
				key: relKey,
				size: Number(item.size ?? 0),
				lastModified: updated ? new Date(updated) : new Date(0),
				etag: item.etag,
				sha256: item.metadata?.sha256 ?? sha256FromDataObjectKey(relKey),
				generation: item.generation !== undefined ? String(item.generation) : undefined,
				metageneration: item.metageneration !== undefined ? String(item.metageneration) : undefined,
				storeNow,
			});
		}

		return {
			objects,
			nextCursor: body.nextPageToken,
			storeNow,
		};
	}

	async *list(
		prefix: string,
		options?: { readonly pageSize?: number; readonly signal?: AbortSignal },
	): AsyncIterable<SnapshotObjectMeta> {
		let cursor: string | undefined;
		for (;;) {
			const page = await this.listPage(prefix, {
				pageSize: options?.pageSize,
				cursor,
				signal: options?.signal,
			});
			for (const obj of page.objects) yield obj;
			if (page.nextCursor === undefined) break;
			cursor = page.nextCursor;
		}
	}

	async deleteMany(
		keys: readonly SnapshotDeleteTarget[],
		options?: { readonly signal?: AbortSignal },
	): Promise<SnapshotDeleteManyResult> {
		const deleted: string[] = [];
		const skippedPrecondition: string[] = [];
		const failed: SnapshotDeleteFailure[] = [];
		if (keys.length === 0) return { deleted, skippedPrecondition, failed };

		const items = keys.map((item) => (typeof item === "string" ? { key: item } : item));
		let index = 0;

		const worker = async (): Promise<void> => {
			while (index < items.length) {
				const current = items[index++]!;
				const fullName = this.fullName(current.key);
				const query: Record<string, string> = {
					...(current.ifGenerationMatch !== undefined ? { ifGenerationMatch: current.ifGenerationMatch } : {}),
					...(current.ifMetagenerationMatch !== undefined
						? { ifMetagenerationMatch: current.ifMetagenerationMatch }
						: {}),
				};
				try {
					await this.sendGcsRequest("delete", current.key, "DELETE", this.objectJsonUrl(fullName, query), {
						signal: options?.signal,
					});
					deleted.push(current.key);
				} catch (error) {
					if (error instanceof SnapshotStoreError && error.code === "not-found") {
						deleted.push(current.key);
					} else if (error instanceof SnapshotStoreError && error.code === "precondition-failed") {
						skippedPrecondition.push(current.key);
					} else {
						failed.push({
							key: current.key,
							code: error instanceof SnapshotStoreError ? error.code : "unreachable",
							message: error instanceof Error ? error.message : String(error),
						});
					}
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(GCS_DELETE_CONCURRENCY, items.length) }, () => worker()));
		return { deleted, skippedPrecondition, failed };
	}

	async touch(key: string, options?: SnapshotTouchOptions): Promise<boolean> {
		const fullName = this.fullName(key);
		const raw = await this.headRaw(key, options?.signal);
		if (raw === undefined) return false;
		if (options?.expectedSha256 !== undefined) {
			if (raw.metadataSha256 !== undefined && raw.metadataSha256 !== options.expectedSha256) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "touch",
					summary: `Checksum mismatch touching "${key}": expected SHA-256 ${options.expectedSha256}, metadata has ${raw.metadataSha256}`,
					hint: "Refusing to re-stamp an object whose recorded checksum does not match.",
					retryable: false,
				});
			}
			if (raw.metadataSha256 === undefined) {
				const check = await this.verifyExistingBytesStreaming(
					key,
					raw.size,
					options.expectedSha256,
					options.signal,
				);
				if (!check.ok) {
					throw new SnapshotStoreError({
						code: "corrupt",
						storageUrl: this.url,
						key,
						operation: "touch",
						summary: `Checksum mismatch touching "${key}": ${check.reason}`,
						hint: "Refusing to re-stamp a corrupt object.",
						retryable: false,
					});
				}
			}
		}
		try {
			await this.sendGcsRequest("touch", key, "PATCH", this.objectJsonUrl(fullName), {
				headers: { "content-type": "application/json; charset=UTF-8" },
				body: JSON.stringify({
					metadata: {
						...(raw.metadataSha256 !== undefined ? { sha256: raw.metadataSha256 } : {}),
						...(options?.expectedSha256 !== undefined ? { sha256: options.expectedSha256 } : {}),
						touched_at: new Date().toISOString(),
					},
				}),
				signal: options?.signal,
			});
			return true;
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "not-found") return false;
			throw error;
		}
	}

	async getHead(
		chainId: string,
		options?: { readonly signal?: AbortSignal },
	): Promise<SnapshotChainHeadState | undefined> {
		const key = chainHeadObjectKey(chainId);
		const meta = await this.head(key, { signal: options?.signal });
		if (meta === undefined) return undefined;
		const bytes = await this.get(key, { signal: options?.signal });
		if (bytes === undefined) return undefined;
		let head: SnapshotChainHead;
		try {
			head = JSON.parse(new TextDecoder().decode(bytes)) as SnapshotChainHead;
		} catch (parseError) {
			throw new SnapshotStoreError({
				code: "corrupt",
				storageUrl: this.url,
				key,
				operation: "getHead",
				summary: `Chain head "${key}" contains invalid JSON`,
				hint: "Inspect the chain head object before resuming.",
				retryable: false,
				cause: parseError,
			});
		}
		return {
			head,
			etag: meta.etag,
			generation: meta.generation,
			metageneration: meta.metageneration,
			storeNow: meta.storeNow,
		};
	}

	async compareAndSwapHead(
		chainId: string,
		nextHead: SnapshotChainHead,
		options: CompareAndSwapHeadOptions,
	): Promise<CompareAndSwapHeadResult> {
		const key = chainHeadObjectKey(chainId);
		const fullName = this.fullName(key);
		if (options.expectedHeadGeneration === 0 && nextHead.generation !== 1) {
			throw new SnapshotStoreError({
				code: "chain-conflict",
				storageUrl: this.url,
				key,
				operation: "compareAndSwapHead",
				summary: `Initial chain head must use generation 1 (got ${nextHead.generation})`,
				hint: "Create a new chain with generation 1.",
				retryable: false,
			});
		}
		if (options.expectedHeadGeneration > 0) {
			if (nextHead.generation !== options.expectedHeadGeneration + 1) {
				throw new SnapshotStoreError({
					code: "chain-conflict",
					storageUrl: this.url,
					key,
					operation: "compareAndSwapHead",
					summary: `Next chain generation must be ${options.expectedHeadGeneration + 1} (got ${nextHead.generation})`,
					hint: "Reload the chain head before advancing.",
					retryable: false,
				});
			}
			if (!options.expectedGeneration) {
				throw new SnapshotStoreError({
					code: "chain-conflict",
					storageUrl: this.url,
					key,
					operation: "compareAndSwapHead",
					summary: "GCS compareAndSwapHead requires expectedGeneration when advancing an existing chain head",
					hint: "Pass the generation returned by getHead().",
					retryable: false,
				});
			}
		}

		const payload = new TextEncoder().encode(`${JSON.stringify(nextHead)}\n`);
		const kmsKeyName = this.options.gcs?.kmsKeyName?.trim();
		const ifGenerationMatch = options.expectedHeadGeneration === 0 ? "0" : options.expectedGeneration!;
		const multipart = buildMultipartRelatedBody(
			JSON.stringify({ name: fullName, contentType: "application/json" }),
			"application/json",
			payload,
		);

		try {
			const res = await this.sendGcsRequest(
				"compareAndSwapHead",
				key,
				"POST",
				this.uploadUrl({
					uploadType: "multipart",
					ifGenerationMatch,
					...(kmsKeyName ? { kmsKeyName } : {}),
				}),
				{
					headers: { "content-type": multipart.contentType },
					body: multipart.body,
					signal: options.signal,
				},
			);
			const resDate = parseHttpDate(res.headers.get("date") ?? undefined) ?? this.lastResponseDate;
			const bodyObj = (await res.json().catch(() => ({}))) as GcsJsonObject;
			return {
				etag: bodyObj.etag,
				generation: bodyObj.generation !== undefined ? String(bodyObj.generation) : undefined,
				storeNow: resDate,
			};
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "precondition-failed") {
				const current = await this.getHead(chainId, { signal: options.signal });
				if (current !== undefined && isSameChainHeadWrite(current.head, nextHead)) {
					return {
						etag: current.etag,
						generation: current.generation,
						storeNow: current.storeNow,
					};
				}
				if (current !== undefined) {
					throw chainConflictError(this.url, key, current.head);
				}
				throw new SnapshotStoreError({
					code: "chain-conflict",
					storageUrl: this.url,
					key,
					operation: "compareAndSwapHead",
					summary: `Chain head "${key}" changed concurrently`,
					hint: "Reload the chain head from snapshot storage before saving again.",
					retryable: false,
					cause: error,
				});
			}
			throw error;
		}
	}

	/** Overwrites one fixed probe object under the prefix without listing or deleting. */
	async writeProbe(payload: Uint8Array, signal?: AbortSignal): Promise<void> {
		const fullName = this.fullName(PROBE_KEY);
		const kmsKeyName = this.options.gcs?.kmsKeyName?.trim();
		const multipart = buildMultipartRelatedBody(
			JSON.stringify({ name: fullName, contentType: "application/octet-stream" }),
			"application/octet-stream",
			payload,
		);
		await this.sendGcsRequest(
			"writeProbe",
			PROBE_KEY,
			"POST",
			this.uploadUrl({
				uploadType: "multipart",
				...(kmsKeyName ? { kmsKeyName } : {}),
			}),
			{
				headers: { "content-type": multipart.contentType },
				body: multipart.body,
				signal,
			},
		);
	}

	async close(): Promise<void> {
		// Plain HTTP client holds no persistent resources requiring teardown.
	}
}
