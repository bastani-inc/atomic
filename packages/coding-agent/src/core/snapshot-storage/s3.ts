/**
 * Zero-SDK plain-HTTP Amazon S3 and S3-compatible (MinIO, Cloudflare R2, Backblaze B2) adapter
 * for SnapshotObjectStore, using native `node:crypto` AWS SigV4 signing.
 *
 * Authentication:
 * - Host `aws-session` credential: signs with STS session credentials via native SigV4 (ZERO SDKs).
 * - Host `aws-presigned` credential: executes presigned PUT/GET/HEAD/DELETE via plain HTTP with
 *   streaming `{ filePath }` uploads, `x-amz-checksum-sha256`, post-finalize verification,
 *   retry + expiry refresh, and an explicit 5 GiB single-PUT limit check (M3).
 * - Direct env credentials (`AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY`): signs natively with
 *   SigV4 (ZERO SDKs — works out of the box for MinIO, R2, B2, and AWS env vars).
 * - Ambient AWS credential chain (profiles, SSO, IRSA, ECS, EC2 IMDSv2): lazily loads optional
 *   `@aws-sdk/credential-providers` (`fromNodeProviderChain`) from `node_modules` or
 *   `<agentDir>/npm` (`atomic install npm:@aws-sdk/credential-providers@3.1184.0`) (M6).
 *
 * Integrity guarantees:
 * - H1: Detects SSE-KMS / DSSE-KMS / SSE-C from response headers (`x-amz-server-side-encryption`,
 *   `x-amz-server-side-encryption-customer-algorithm`), never solely from config `kmsKeyId`. Sends
 *   `x-amz-checksum-sha256` where supported and falls back to streaming SHA-256 read-back whenever
 *   the ETag is opaque/non-MD5.
 * - M1: HEAD-first on CAS keys avoids re-uploading existing valid large blobs.
 * - M2: Supports `putConditional` (`If-Match`) for zero-delete corrupt CAS key repair.
 */

import { createHash, createHmac } from "node:crypto";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { HostCredentialManager } from "./credentials.js";
import { SNAPSHOT_CLOUD_STORAGE_DOCS_URL, SnapshotStoreError } from "./errors.js";
import { chainConflictError, isSameChainHeadWrite } from "./local.js";
import {
	defaultOptionalSdkSearchPaths,
	loadOptionalCloudAuthPackage,
	snapshotHttpFetch,
	verifyWebStreamSha256,
} from "./optional-sdk.js";
import { type ResolvedProxyConfig, resolveSnapshotProxy } from "./proxy.js";
import { attachRetryAfterMs, createRequestAbortScope, parseRetryAfterMs, withSnapshotRetry } from "./retry.js";
import {
	collectStreamVerified,
	isReplayableByteSource,
	iterateSourceChunks,
	md5Base64Bytes,
	md5HexBytes,
	parseHttpDate,
	readByteSourceToBuffer,
	sha256Bytes,
	stripEtagQuotes,
	writeStreamToFileAtomic,
} from "./stream-utils.js";
import {
	assertSha256Hex,
	type CompareAndSwapHeadOptions,
	type CompareAndSwapHeadResult,
	chainHeadObjectKey,
	DEFAULT_SNAPSHOT_STORAGE_TUNING,
	type OpenSnapshotObjectStoreOptions,
	type S3PresignRequest,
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
	validateRelativeKey,
	validateRelativePrefix,
} from "./types.js";
import type { ParsedS3StorageUrl } from "./url.js";

const S3_DELETE_BATCH_MAX = 1000;
const S3_DELETE_CONCURRENCY = 16;
const S3_SINGLE_PUT_MAX_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB AWS S3 single PUT limit
const S3_SINGLE_COPY_MAX_BYTES = 5 * 1024 * 1024 * 1024 - 1;
const S3_COPY_PART_BYTES = 512 * 1024 * 1024;
const DEFAULT_PAGE_SIZE = 1000;
const PROBE_KEY = ".atomic-probe";
const EMPTY_SHA256_HEX = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const S3_MD5_HEX_PATTERN = /^[0-9a-f]{32}$/u;
const S3_MULTIPART_ETAG_PATTERN = /^[0-9a-f]{32}-\d+$/u;
const AWS_CRED_REFRESH_MARGIN_MS = 5 * 60_000;

interface AwsResolvedCredentials {
	readonly accessKeyId: string;
	readonly secretAccessKey: string;
	readonly sessionToken?: string;
	readonly expirationMs?: number;
}

interface AwsCredentialProvidersModule {
	readonly fromNodeProviderChain: () => () => Promise<{
		readonly accessKeyId: string;
		readonly secretAccessKey: string;
		readonly sessionToken?: string;
		readonly expiration?: Date;
	}>;
}

interface S3HttpError extends Error {
	readonly statusCode?: number;
	readonly errorCode?: string;
	readonly retryAfter?: string;
}

interface S3RawObjectMeta {
	readonly size: number;
	readonly lastModified: Date;
	readonly etag?: string;
	readonly metadataSha256?: string;
	readonly checksumSha256Base64?: string;
	readonly sseAlgorithm?: string;
	readonly sseCustomerAlgorithm?: string;
	readonly storeNow?: Date;
}

function encodeRfc3986(value: string): string {
	return encodeURIComponent(value).replace(/[!'()*]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Path(rawPath: string): string {
	return rawPath
		.split("/")
		.map((seg) => encodeRfc3986(decodePathSegmentSafe(seg)))
		.join("/");
}

function decodePathSegmentSafe(seg: string): string {
	try {
		return decodeURIComponent(seg);
	} catch {
		return seg;
	}
}

function unescapeXml(text: string): string {
	return text
		.replaceAll("&amp;", "&")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&quot;", '"')
		.replaceAll("&apos;", "'");
}

function escapeXml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

function extractXmlTag(xml: string, tag: string): string | undefined {
	const match = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "u").exec(xml);
	return match ? unescapeXml(match[1]!) : undefined;
}

function sha256HexToBase64(sha256Hex: string): string {
	return Buffer.from(sha256Hex, "hex").toString("base64");
}

function isOpaqueS3EtagHeaders(
	sseAlgorithm: string | undefined,
	sseCustomerAlgorithm: string | undefined,
	configuredKmsKeyId: string | undefined,
): boolean {
	if (sseCustomerAlgorithm !== undefined && sseCustomerAlgorithm !== "") return true;
	if (sseAlgorithm !== undefined) {
		const lower = sseAlgorithm.toLowerCase();
		if (lower === "aws:kms" || lower === "aws:kms:dsse") return true;
	}
	return Boolean(configuredKmsKeyId);
}

/** Signs an S3 HTTP request with AWS Signature Version 4 (`AWS4-HMAC-SHA256`). */
function signAwsV4Headers(
	method: string,
	rawUrl: string,
	headers: Record<string, string>,
	payloadHashHex: string,
	region: string,
	creds: AwsResolvedCredentials,
	now = new Date(),
): Record<string, string> {
	const url = new URL(rawUrl);
	const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/gu, "");
	const dateStamp = amzDate.slice(0, 8);

	const lowerHeaders: Record<string, string> = {};
	for (const [k, v] of Object.entries(headers)) {
		lowerHeaders[k.toLowerCase()] = v.trim();
	}
	lowerHeaders.host = url.host;
	lowerHeaders["x-amz-date"] = amzDate;
	lowerHeaders["x-amz-content-sha256"] = payloadHashHex;
	if (creds.sessionToken) {
		lowerHeaders["x-amz-security-token"] = creds.sessionToken;
	}

	const sortedHeaderKeys = Object.keys(lowerHeaders).sort();
	const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${lowerHeaders[k]!.replace(/\s+/gu, " ")}`).join("\n");
	const signedHeaders = sortedHeaderKeys.join(";");

	const queryEntries: [string, string][] = [];
	for (const [k, v] of url.searchParams.entries()) {
		queryEntries.push([encodeRfc3986(k), encodeRfc3986(v)]);
	}
	queryEntries.sort(([ak, av], [bk, bv]) => (ak !== bk ? (ak < bk ? -1 : 1) : av < bv ? -1 : av > bv ? 1 : 0));
	const canonicalQuery = queryEntries.map(([k, v]) => `${k}=${v}`).join("&");

	const canonicalUri = encodeS3Path(url.pathname || "/");
	const canonicalRequest = [
		method.toUpperCase(),
		canonicalUri,
		canonicalQuery,
		`${canonicalHeaders}\n`,
		signedHeaders,
		payloadHashHex,
	].join("\n");

	const scope = `${dateStamp}/${region}/s3/aws4_request`;
	const stringToSign = [
		"AWS4-HMAC-SHA256",
		amzDate,
		scope,
		createHash("sha256").update(canonicalRequest, "utf8").digest("hex"),
	].join("\n");

	const kDate = createHmac("sha256", `AWS4${creds.secretAccessKey}`).update(dateStamp, "utf8").digest();
	const kRegion = createHmac("sha256", kDate).update(region, "utf8").digest();
	const kService = createHmac("sha256", kRegion).update("s3", "utf8").digest();
	const kSigning = createHmac("sha256", kService).update("aws4_request", "utf8").digest();
	const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

	return {
		...headers,
		"x-amz-date": amzDate,
		"x-amz-content-sha256": payloadHashHex,
		...(creds.sessionToken ? { "x-amz-security-token": creds.sessionToken } : {}),
		authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
	};
}

function requiredS3ActionForOperation(operation: string): string {
	switch (operation) {
		case "putIfAbsent":
		case "putConditional":
		case "createMultipartUpload":
		case "uploadPart":
		case "completeMultipartUpload":
		case "compareAndSwapHead":
		case "writeProbe":
		case "touch":
			return "s3:PutObject";
		case "head":
		case "get":
		case "getToFile":
		case "getHead":
			return "s3:GetObject";
		case "list":
			return "s3:ListBucket";
		case "delete":
		case "deleteMany":
			return "s3:DeleteObject";
		default:
			return "the required S3 permission";
	}
}

function isS3BadCredentialCode(code: string): boolean {
	const lower = code.toLowerCase();
	return (
		lower === "signaturedoesnotmatch" ||
		lower === "invalidaccesskeyid" ||
		lower === "invalidclienttokenid" ||
		lower === "invalidtoken" ||
		lower === "invalidsignatureexception"
	);
}

function isExpiredAuthS3Error(error: unknown, credManager?: HostCredentialManager): boolean {
	const err = error as S3HttpError | undefined;
	const status = err?.statusCode;
	if (status !== 401 && status !== 403) return false;
	if (status === 401) return true;
	const code = (err?.errorCode ?? "").toLowerCase();
	const msg = String(err?.message ?? "").toLowerCase();
	if (code.includes("expiredtoken") || msg.includes("expired") || msg.includes("request has expired")) return true;
	if (credManager?.isCurrentlyExpired()) return true;
	if (credManager?.isKnownUnexpired()) return false;
	return false;
}

function isChecksumUnsupportedError(error: unknown): boolean {
	const err = error as S3HttpError | undefined;
	const status = err?.statusCode;
	if (status !== 400 && status !== 501) return false;
	const code = (err?.errorCode ?? "").toLowerCase();
	const msg = String(err?.message ?? "").toLowerCase();
	return code === "notimplemented" || msg.includes("checksum") || msg.includes("x-amz-checksum-sha256");
}

async function* webStreamToAsyncIterable(stream: ReadableStream<Uint8Array> | null): AsyncIterable<Uint8Array> {
	if (stream === null) return;
	const reader = stream.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value !== undefined && value.byteLength > 0) {
				yield value;
			}
		}
	} finally {
		reader.releaseLock();
	}
}

export class S3SnapshotObjectStore implements SnapshotObjectStore {
	readonly storageType = "s3" as const;
	readonly url: string;
	readonly usesHostCredential: boolean;
	private readonly parsed: ParsedS3StorageUrl;
	private readonly options: OpenSnapshotObjectStoreOptions;
	private readonly tuning: SnapshotStorageTuning;
	private readonly hostCredentials?: HostCredentialManager;
	private readonly region: string;
	private readonly endpoint?: string;
	private readonly forcePathStyle: boolean;
	private readonly proxy?: ResolvedProxyConfig;
	private ambientProviderPromise?: Promise<() => Promise<AwsResolvedCredentials>>;
	private cachedAmbientCreds?: AwsResolvedCredentials;
	private lastResponseDate?: Date;
	private bulkDeleteUnsupported = false;
	private checksumHeaderUnsupported = false;

	constructor(parsed: ParsedS3StorageUrl, options: OpenSnapshotObjectStoreOptions) {
		this.parsed = parsed;
		this.options = options;
		this.url = parsed.canonicalUrl;
		this.tuning = { ...DEFAULT_SNAPSHOT_STORAGE_TUNING, ...options.tuning };
		const hasHostCred = options.credential !== undefined || options.credentialFile !== undefined;
		this.usesHostCredential = hasHostCred;
		if (hasHostCred) {
			this.hostCredentials = new HostCredentialManager({
				storageType: "s3",
				storageUrl: this.url,
				credentialFile: options.credentialFile,
				credential: options.credential,
			});
		}

		const env = options.env ?? process.env;
		this.endpoint =
			options.s3?.endpoint?.trim() || env.AWS_ENDPOINT_URL_S3?.trim() || env.AWS_ENDPOINT_URL?.trim() || undefined;
		this.region =
			options.s3?.region?.trim() || env.AWS_REGION?.trim() || env.AWS_DEFAULT_REGION?.trim() || "us-east-1";
		this.forcePathStyle =
			options.s3?.forcePathStyle ??
			(this.endpoint !== undefined &&
				(this.endpoint.includes("127.0.0.1") ||
					this.endpoint.includes("localhost") ||
					!this.endpoint.includes("amazonaws.com")));

		const targetUrl = this.endpoint ?? `https://s3.${this.region}.amazonaws.com`;
		this.proxy = resolveSnapshotProxy(targetUrl, { proxyUrl: options.proxyUrl, env });
	}

	credentialSummary() {
		return this.hostCredentials?.summary();
	}

	private fullKey(relativeKey: string): string {
		validateRelativeKey(relativeKey, this.url);
		return this.parsed.prefix ? `${this.parsed.prefix}/${relativeKey}` : relativeKey;
	}

	private fullPrefix(relativePrefix: string): string {
		const clean = validateRelativePrefix(relativePrefix, this.url);
		if (!this.parsed.prefix) return clean;
		if (!clean) return `${this.parsed.prefix}/`;
		return `${this.parsed.prefix}/${clean}`;
	}

	private stripPrefix(fullKey: string): string | undefined {
		if (!this.parsed.prefix) return fullKey;
		const head = `${this.parsed.prefix}/`;
		if (!fullKey.startsWith(head)) return undefined;
		return fullKey.slice(head.length);
	}

	private buildObjectUrl(fullKey: string | undefined, query?: Readonly<Record<string, string>>): string {
		const encodedKey = fullKey
			? fullKey
					.split("/")
					.map((seg) => encodeRfc3986(seg))
					.join("/")
			: "";
		let base: string;
		if (this.endpoint !== undefined) {
			const cleanEp = this.endpoint.replace(/\/+$/u, "");
			if (this.forcePathStyle) {
				base = encodedKey
					? `${cleanEp}/${encodeRfc3986(this.parsed.bucket)}/${encodedKey}`
					: `${cleanEp}/${encodeRfc3986(this.parsed.bucket)}`;
			} else {
				const u = new URL(cleanEp);
				u.hostname = `${this.parsed.bucket}.${u.hostname}`;
				base = encodedKey ? `${u.origin}/${encodedKey}` : u.origin;
			}
		} else if (this.forcePathStyle) {
			base = encodedKey
				? `https://s3.${this.region}.amazonaws.com/${encodeRfc3986(this.parsed.bucket)}/${encodedKey}`
				: `https://s3.${this.region}.amazonaws.com/${encodeRfc3986(this.parsed.bucket)}`;
		} else {
			base = encodedKey
				? `https://${this.parsed.bucket}.s3.${this.region}.amazonaws.com/${encodedKey}`
				: `https://${this.parsed.bucket}.s3.${this.region}.amazonaws.com/`;
		}
		const url = new URL(base);
		if (query) {
			for (const [k, v] of Object.entries(query)) {
				url.searchParams.set(k, v);
			}
		}
		return url.toString();
	}

	private sseHeaders(): Record<string, string> {
		if (this.options.s3?.kmsKeyId) {
			return {
				"x-amz-server-side-encryption": "aws:kms",
				"x-amz-server-side-encryption-aws-kms-key-id": this.options.s3.kmsKeyId,
			};
		}
		if (this.endpoint === undefined || this.endpoint.includes("amazonaws.com")) {
			return { "x-amz-server-side-encryption": "AES256" };
		}
		return {};
	}

	private async resolveAwsCredentials(signal?: AbortSignal): Promise<AwsResolvedCredentials> {
		if (this.hostCredentials !== undefined) {
			const cred = await this.hostCredentials.get(signal);
			if (cred.type !== "aws-session") {
				throw new SnapshotStoreError({
					code: "credentials-missing",
					storageUrl: this.url,
					summary: `S3 SigV4 client received unsupported credential type "${cred.type}"`,
					hint: "Use aws-session or aws-presigned credentials for S3 snapshot storage.",
					retryable: false,
				});
			}
			return {
				accessKeyId: cred.accessKeyId,
				secretAccessKey: cred.secretAccessKey,
				sessionToken: cred.sessionToken,
				expirationMs: cred.expiresAt ? Date.parse(cred.expiresAt) : undefined,
			};
		}

		// Zero-SDK fast path: direct AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY env vars (MinIO, R2, B2, CI).
		const env = this.options.env ?? process.env;
		if (env.AWS_ACCESS_KEY_ID?.trim() && env.AWS_SECRET_ACCESS_KEY?.trim()) {
			return {
				accessKeyId: env.AWS_ACCESS_KEY_ID.trim(),
				secretAccessKey: env.AWS_SECRET_ACCESS_KEY.trim(),
				sessionToken: env.AWS_SESSION_TOKEN?.trim() || undefined,
			};
		}

		const now = Date.now();
		if (
			this.cachedAmbientCreds !== undefined &&
			(this.cachedAmbientCreds.expirationMs === undefined ||
				now + AWS_CRED_REFRESH_MARGIN_MS < this.cachedAmbientCreds.expirationMs)
		) {
			return this.cachedAmbientCreds;
		}

		// M6: Ambient AWS profiles, SSO, IRSA, ECS, EC2 IMDSv2 lazily load optional @aws-sdk/credential-providers.
		this.ambientProviderPromise ??= (async () => {
			const searchPaths = defaultOptionalSdkSearchPaths(this.options, env);
			const mod = await loadOptionalCloudAuthPackage<AwsCredentialProvidersModule>("aws", this.url, searchPaths);
			const provider = mod.fromNodeProviderChain();
			return async (): Promise<AwsResolvedCredentials> => {
				const resolved = await provider();
				return {
					accessKeyId: resolved.accessKeyId,
					secretAccessKey: resolved.secretAccessKey,
					sessionToken: resolved.sessionToken,
					expirationMs: resolved.expiration?.getTime(),
				};
			};
		})().catch((error) => {
			this.ambientProviderPromise = undefined;
			throw error;
		});

		const resolveChain = await this.ambientProviderPromise;
		const resolved = await resolveChain();
		this.cachedAmbientCreds = resolved;
		return resolved;
	}

	private async isPresignedMode(
		signal?: AbortSignal,
	): Promise<((req: S3PresignRequest) => Promise<string>) | undefined> {
		if (this.hostCredentials === undefined) return undefined;
		const cred = await this.hostCredentials.get(signal);
		return cred.type === "aws-presigned" ? cred.presign : undefined;
	}

	private async sendS3Request(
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
		return withSnapshotRetry(
			async () => {
				let refreshedHostCred = false;
				for (;;) {
					const scope = createRequestAbortScope(this.tuning.requestTimeoutMs, options?.signal);
					try {
						const creds = await this.resolveAwsCredentials(scope.signal);
						const bodyBytes =
							options?.body === undefined
								? undefined
								: typeof options.body === "string"
									? new TextEncoder().encode(options.body)
									: options.body;
						const payloadHashHex = bodyBytes !== undefined ? sha256Bytes(bodyBytes) : EMPTY_SHA256_HEX;
						const baseHeaders: Record<string, string> = {
							...(options?.headers ?? {}),
							...(bodyBytes !== undefined ? { "content-length": String(bodyBytes.byteLength) } : {}),
						};
						const signedHeaders = signAwsV4Headers(
							method,
							rawUrl,
							baseHeaders,
							payloadHashHex,
							this.region,
							creds,
						);

						const res = await snapshotHttpFetch(
							rawUrl,
							{
								method,
								headers: signedHeaders,
								...(bodyBytes !== undefined ? { body: bodyBytes as unknown as RequestInit["body"] } : {}),
								signal: scope.signal,
							},
							this.proxy,
							this.tuning.idleTimeoutMs,
						);

						const parsedDate = parseHttpDate(res.headers.get("date") ?? undefined);
						if (parsedDate !== undefined) this.lastResponseDate = parsedDate;

						if (res.ok) return res;

						const bodyText = await res.text().catch(() => "");
						const errorCode = extractXmlTag(bodyText, "Code") ?? "";
						const errorMessage = extractXmlTag(bodyText, "Message") ?? (bodyText.trim() || `HTTP ${res.status}`);
						const err = new Error(errorMessage) as S3HttpError;
						(err as { statusCode?: number }).statusCode = res.status;
						(err as { errorCode?: string }).errorCode = errorCode;
						(err as { retryAfter?: string }).retryAfter = res.headers.get("retry-after") ?? undefined;

						if (
							this.hostCredentials !== undefined &&
							!refreshedHostCred &&
							isExpiredAuthS3Error(err, this.hostCredentials)
						) {
							refreshedHostCred = true;
							await this.hostCredentials.refreshOnce(options?.signal);
							continue;
						}
						throw err;
					} catch (error) {
						if (
							this.hostCredentials !== undefined &&
							!refreshedHostCred &&
							isExpiredAuthS3Error(error, this.hostCredentials)
						) {
							refreshedHostCred = true;
							await this.hostCredentials.refreshOnce(options?.signal);
							continue;
						}
						throw this.mapError(operation, key, error, scope.timedOut(), options?.signal?.aborted === true);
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
				signal: options?.signal,
			},
		);
	}

	/** Executes a presigned S3 HTTP request with full retry, timeout, credential rotation, and error mapping (M3). */
	private async sendPresignedRequest(
		operation: string,
		key: string | undefined,
		requestSpec: S3PresignRequest,
		options?: {
			readonly bodyFactory?: () => RequestInit["body"] | undefined;
			readonly contentLength?: number;
			readonly signal?: AbortSignal;
		},
	): Promise<Response> {
		return withSnapshotRetry(
			async () => {
				let refreshedHostCred = false;
				for (;;) {
					const scope = createRequestAbortScope(this.tuning.requestTimeoutMs, options?.signal);
					try {
						const presign = await this.isPresignedMode(scope.signal);
						if (presign === undefined) {
							throw new SnapshotStoreError({
								code: "credentials-missing",
								storageUrl: this.url,
								key,
								operation,
								summary: "S3 presigned credential provider is no longer available",
								hint: "Supply an aws-presigned credential callback.",
								retryable: false,
							});
						}
						const signedUrl = await presign(requestSpec);
						const headers: Record<string, string> = {
							...(requestSpec.headers ?? {}),
							...(options?.contentLength !== undefined
								? { "content-length": String(options.contentLength) }
								: {}),
						};
						const body = options?.bodyFactory?.();
						const init: Record<string, unknown> = {
							method: requestSpec.method,
							headers,
							signal: scope.signal,
						};
						if (body !== undefined) {
							init.body = body;
							if (!(body instanceof Uint8Array) && typeof body !== "string") {
								init.duplex = "half";
							}
						}
						const res = await snapshotHttpFetch(
							signedUrl,
							init as RequestInit,
							this.proxy,
							this.tuning.idleTimeoutMs,
						);
						const parsedDate = parseHttpDate(res.headers.get("date") ?? undefined);
						if (parsedDate !== undefined) this.lastResponseDate = parsedDate;
						if (res.ok) return res;

						const bodyText = await res.text().catch(() => "");
						const errorCode = extractXmlTag(bodyText, "Code") ?? "";
						const errorMessage = extractXmlTag(bodyText, "Message") ?? (bodyText.trim() || `HTTP ${res.status}`);
						const err = new Error(errorMessage) as S3HttpError;
						(err as { statusCode?: number }).statusCode = res.status;
						(err as { errorCode?: string }).errorCode = errorCode;
						(err as { retryAfter?: string }).retryAfter = res.headers.get("retry-after") ?? undefined;

						if (
							this.hostCredentials !== undefined &&
							!refreshedHostCred &&
							isExpiredAuthS3Error(err, this.hostCredentials)
						) {
							refreshedHostCred = true;
							await this.hostCredentials.refreshOnce(options?.signal);
							continue;
						}
						throw err;
					} catch (error) {
						if (
							this.hostCredentials !== undefined &&
							!refreshedHostCred &&
							isExpiredAuthS3Error(error, this.hostCredentials)
						) {
							refreshedHostCred = true;
							await this.hostCredentials.refreshOnce(options?.signal);
							continue;
						}
						throw this.mapError(operation, key, error, scope.timedOut(), options?.signal?.aborted === true);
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
				signal: options?.signal,
			},
		);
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
				summary: `S3 snapshot storage ${operation} was aborted`,
				hint: "Retry when ready.",
				retryable: false,
				cause: error,
			});
		}
		if (timedOut) {
			return new SnapshotStoreError({
				code: "unreachable",
				storageUrl: this.url,
				key,
				operation,
				summary: `S3 snapshot storage ${operation} timed out after ${this.tuning.requestTimeoutMs} ms`,
				hint: "Check network connectivity or raise snapshots.tuning.requestTimeoutMs.",
				retryable: true,
				cause: error,
			});
		}
		const httpErr = error as S3HttpError | undefined;
		const status = httpErr?.statusCode;
		const code = httpErr?.errorCode ?? "";
		const rawMsg = error instanceof Error ? error.message : String(error);
		const targetDesc = key ? `"${key}" under ${this.url}` : this.url;

		if (
			(error as Error | undefined)?.name === "CredentialsProviderError" ||
			rawMsg.includes("Could not load credentials") ||
			rawMsg.includes("Missing credentials")
		) {
			return new SnapshotStoreError({
				code: "credentials-missing",
				storageUrl: this.url,
				key,
				operation,
				summary: `No AWS/S3 credentials found for ${this.url}`,
				hint: `Configure AWS credentials (AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY, AWS_PROFILE in ~/.aws/credentials, IAM role, or IMDS). See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
				retryable: false,
				cause: error,
			});
		}
		const hostExpired = this.hostCredentials !== undefined && isExpiredAuthS3Error(error, this.hostCredentials);
		if (hostExpired) {
			return new SnapshotStoreError({
				code: "credentials-expired",
				storageUrl: this.url,
				key,
				operation,
				statusCode: status,
				summary: `S3 host credentials expired during ${operation} on ${targetDesc} (${code || "Unauthorized"})`,
				hint: "Refresh the host credential file or presigner and retry.",
				retryable: true,
				cause: error,
			});
		}
		if (isS3BadCredentialCode(code) || status === 401) {
			return new SnapshotStoreError({
				code: "credentials-invalid",
				storageUrl: this.url,
				key,
				operation,
				statusCode: status,
				summary: `S3 rejected the credentials during ${operation} on ${targetDesc} (${code || "InvalidCredentials"})`,
				hint: `Verify your AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN, or AWS_PROFILE credentials. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
				retryable: false,
				cause: error,
			});
		}
		if (status === 403 || code === "AccessDenied") {
			const neededAction = requiredS3ActionForOperation(operation);
			const scopeTarget = this.parsed.prefix
				? `arn:aws:s3:::${this.parsed.bucket}/${this.parsed.prefix}/*`
				: `arn:aws:s3:::${this.parsed.bucket}/*`;
			return new SnapshotStoreError({
				code: "access-denied",
				storageUrl: this.url,
				key,
				operation,
				statusCode: 403,
				summary: `S3 access denied during ${operation} on ${targetDesc} (${code || "AccessDenied"})`,
				hint:
					this.hostCredentials !== undefined
						? `The snapshot credential is not expired, so check that its session policy allows ${neededAction} on ${scopeTarget}.`
						: `Grant ${neededAction} scoped to "${scopeTarget}". See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
				retryable: false,
				cause: error,
			});
		}
		if (code === "NoSuchBucket") {
			return new SnapshotStoreError({
				code: "not-found",
				storageUrl: this.url,
				key,
				operation,
				statusCode: 404,
				summary: `S3 bucket "${this.parsed.bucket}" does not exist (or is not visible to these credentials)`,
				hint: `Create bucket "${this.parsed.bucket}" and verify snapshots.s3.region / endpoint settings.`,
				retryable: false,
				cause: error,
			});
		}
		if (status === 404 || code === "NoSuchKey" || code === "NotFound") {
			return new SnapshotStoreError({
				code: "not-found",
				storageUrl: this.url,
				key,
				operation,
				statusCode: 404,
				summary: `S3 snapshot object not found during ${operation} on ${targetDesc}`,
				hint: `Ensure bucket "${this.parsed.bucket}" exists and is reachable in the configured region.`,
				retryable: false,
				cause: error,
			});
		}
		if (status === 412 || status === 409 || code === "PreconditionFailed" || code === "ConditionalRequestConflict") {
			return new SnapshotStoreError({
				code: "precondition-failed",
				storageUrl: this.url,
				key,
				operation,
				statusCode: status ?? 412,
				summary: `Precondition failed during ${operation} on ${targetDesc}`,
				hint: "The object already exists or its ETag/LastModified changed concurrently.",
				retryable: false,
				cause: error,
			});
		}
		if (status === 400 && (code === "BadDigest" || code === "InvalidDigest")) {
			return new SnapshotStoreError({
				code: "corrupt",
				storageUrl: this.url,
				key,
				operation,
				statusCode: 400,
				summary: `S3 rejected ${operation} on ${targetDesc} due to checksum mismatch (${code})`,
				hint: "Payload corrupted in transit; retry the upload.",
				retryable: true,
				cause: error,
			});
		}
		if (
			status === 429 ||
			status === 503 ||
			code === "SlowDown" ||
			code === "ServiceUnavailable" ||
			code === "Throttling" ||
			code === "ThrottlingException"
		) {
			const retryAfter = parseRetryAfterMs(httpErr?.retryAfter);
			return attachRetryAfterMs(
				new SnapshotStoreError({
					code: "throttled",
					storageUrl: this.url,
					key,
					operation,
					statusCode: status ?? 503,
					summary: `S3 throttled ${operation} on ${targetDesc} (${code || status})`,
					hint: "Atomic retries throttled requests automatically with jittered backoff.",
					retryable: true,
					cause: error,
				}),
				retryAfter,
			);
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
					summary: `S3 returned HTTP ${status} during ${operation} on ${targetDesc}`,
					hint: "Transient S3 server error; Atomic retries automatically.",
					retryable: true,
					cause: error,
				}),
				retryAfter,
			);
		}
		const causeCode = String(
			(error as { cause?: { code?: string }; code?: string } | undefined)?.cause?.code ??
				(error as NodeJS.ErrnoException | undefined)?.code ??
				"",
		);
		const networkTransient =
			causeCode === "ECONNRESET" ||
			causeCode === "ECONNREFUSED" ||
			causeCode === "ETIMEDOUT" ||
			causeCode === "EPIPE" ||
			causeCode === "ENOTFOUND" ||
			causeCode === "EAI_AGAIN" ||
			causeCode === "UND_ERR_SOCKET" ||
			causeCode === "UND_ERR_CONNECT_TIMEOUT" ||
			causeCode === "UND_ERR_HEADERS_TIMEOUT" ||
			causeCode === "UND_ERR_BODY_TIMEOUT" ||
			rawMsg.toLowerCase().includes("socket") ||
			rawMsg.toLowerCase().includes("econnreset") ||
			rawMsg.toLowerCase().includes("other side closed") ||
			rawMsg.toLowerCase().includes("premature close") ||
			rawMsg.toLowerCase().includes("timeout") ||
			rawMsg.toLowerCase().includes("network") ||
			rawMsg.toLowerCase().includes("fetch failed");
		return new SnapshotStoreError({
			code: "unreachable",
			storageUrl: this.url,
			key,
			operation,
			statusCode: status,
			summary: `S3 snapshot storage ${operation} failed on ${targetDesc}: ${rawMsg}`,
			hint: "Check endpoint URL, region, proxy settings, and network connectivity.",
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
		const fullKey = this.fullKey(key);
		const contentType = options.contentType ?? "application/octet-stream";

		// M1: HEAD first on content-addressed CAS keys so valid existing objects are deduped
		// without re-uploading large blobs.
		if (sha256FromDataObjectKey(key) === expectedSha256) {
			const existing = await this.headRaw(key, options.signal);
			if (existing !== undefined) {
				return this.verifyOrRepairExistingAfterConflict(
					key,
					fullKey,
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

		const presign = await this.isPresignedMode(options.signal);
		if (presign !== undefined) {
			return this.putIfAbsentPresigned(
				key,
				fullKey,
				source,
				expectedSha256,
				options.size,
				contentType,
				{ ifNoneMatch: "*" },
				options.signal,
			);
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
			const md5Base64 = md5Base64Bytes(bytes);
			const md5Hex = md5HexBytes(bytes);
			try {
				return await this.putSingleShotVerified(
					key,
					fullKey,
					bytes,
					expectedSha256,
					md5Base64,
					md5Hex,
					contentType,
					{ ifNoneMatch: "*" },
					true,
					options.signal,
				);
			} catch (error) {
				if (error instanceof SnapshotStoreError && error.code === "precondition-failed") {
					return this.verifyOrRepairExistingAfterConflict(
						key,
						fullKey,
						bytes,
						expectedSha256,
						options.size,
						contentType,
						md5Hex,
						undefined,
						undefined,
						options.signal,
					);
				}
				throw error;
			}
		}

		try {
			return await this.putMultipartVerified(
				key,
				fullKey,
				source,
				expectedSha256,
				options.size,
				contentType,
				{ ifNoneMatch: "*" },
				true,
				options.signal,
			);
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "precondition-failed") {
				return this.verifyOrRepairExistingAfterConflict(
					key,
					fullKey,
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

	/** Conditional overwrite matching an existing ETag (used by EncryptedSnapshotObjectStore for corrupt CAS repair). */
	async putConditional(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions & { readonly ifMatchEtag?: string; readonly ifGenerationMatch?: string },
	): Promise<SnapshotPutIfAbsentResult> {
		const expectedSha256 = assertSha256Hex(options.sha256, this.url);
		const fullKey = this.fullKey(key);
		const contentType = options.contentType ?? "application/octet-stream";
		const condition = options.ifMatchEtag !== undefined ? { ifMatch: options.ifMatchEtag } : { ifNoneMatch: "*" };

		const presign = await this.isPresignedMode(options.signal);
		if (presign !== undefined) {
			return this.putIfAbsentPresigned(
				key,
				fullKey,
				source,
				expectedSha256,
				options.size,
				contentType,
				condition,
				options.signal,
			);
		}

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
				fullKey,
				bytes,
				expectedSha256,
				md5Base64Bytes(bytes),
				md5HexBytes(bytes),
				contentType,
				condition,
				false,
				options.signal,
			);
		}
		return this.putMultipartVerified(
			key,
			fullKey,
			source,
			expectedSha256,
			options.size,
			contentType,
			condition,
			false,
			options.signal,
		);
	}

	private async putSingleShotVerified(
		key: string,
		fullKey: string,
		bytes: Uint8Array,
		expectedSha256: string,
		md5Base64: string,
		expectedMd5Hex: string,
		contentType: string,
		condition: { readonly ifNoneMatch?: string; readonly ifMatch?: string },
		allowRepair: boolean,
		signal?: AbortSignal,
	): Promise<SnapshotPutIfAbsentResult> {
		const expectedSha256Base64 = sha256HexToBase64(expectedSha256);
		const doPut = async (includeSha256Checksum: boolean): Promise<Response> => {
			const headers: Record<string, string> = {
				"content-type": contentType,
				"content-md5": md5Base64,
				"x-amz-meta-sha256": expectedSha256,
				...(includeSha256Checksum ? { "x-amz-checksum-sha256": expectedSha256Base64 } : {}),
				...(condition.ifNoneMatch !== undefined ? { "if-none-match": condition.ifNoneMatch } : {}),
				...(condition.ifMatch !== undefined ? { "if-match": condition.ifMatch } : {}),
				...this.sseHeaders(),
			};
			return this.sendS3Request("putIfAbsent", key, "PUT", this.buildObjectUrl(fullKey), {
				headers,
				body: bytes,
				signal,
			});
		};

		let res: Response;
		if (!this.checksumHeaderUnsupported) {
			try {
				res = await doPut(true);
			} catch (error) {
				if (isChecksumUnsupportedError((error as { cause?: unknown } | undefined)?.cause ?? error)) {
					this.checksumHeaderUnsupported = true;
					res = await doPut(false);
				} else {
					throw error;
				}
			}
		} else {
			res = await doPut(false);
		}

		const putEtag = res.headers.get("etag") ?? undefined;
		const putSseAlgo = res.headers.get("x-amz-server-side-encryption") ?? undefined;
		const putSseCust = res.headers.get("x-amz-server-side-encryption-customer-algorithm") ?? undefined;
		const putChecksumSha256 = res.headers.get("x-amz-checksum-sha256") ?? undefined;

		const raw = await this.headRaw(key, signal);
		const mergedRaw: S3RawObjectMeta | undefined =
			raw === undefined
				? undefined
				: {
						...raw,
						sseAlgorithm: raw.sseAlgorithm ?? putSseAlgo,
						sseCustomerAlgorithm: raw.sseCustomerAlgorithm ?? putSseCust,
						checksumSha256Base64: raw.checksumSha256Base64 ?? putChecksumSha256,
					};

		const verified = await this.checkRawIntegrity(
			key,
			mergedRaw,
			bytes.byteLength,
			expectedSha256,
			expectedMd5Hex,
			undefined,
			signal,
		);
		if (!verified.ok) {
			if (allowRepair && mergedRaw?.etag !== undefined && sha256FromDataObjectKey(key) === expectedSha256) {
				try {
					return await this.putSingleShotVerified(
						key,
						fullKey,
						bytes,
						expectedSha256,
						md5Base64,
						expectedMd5Hex,
						contentType,
						{ ifMatch: mergedRaw.etag },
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
				summary: `Post-finalize verification failed for S3 object "${key}": ${verified.reason}`,
				hint: "The stored object size or checksum did not match the uploaded payload.",
				retryable: false,
			});
		}

		return {
			created: true,
			bytes: bytes.byteLength,
			etag: mergedRaw?.etag ?? putEtag,
			lastModified: mergedRaw?.lastModified,
			storeNow: mergedRaw?.storeNow ?? this.lastResponseDate,
		};
	}

	private async putMultipartVerified(
		key: string,
		fullKey: string,
		source: SnapshotByteSource,
		expectedSha256: string,
		expectedSize: number,
		contentType: string,
		condition: { readonly ifNoneMatch?: string; readonly ifMatch?: string },
		allowRepair: boolean,
		signal?: AbortSignal,
	): Promise<SnapshotPutIfAbsentResult> {
		const initRes = await this.sendS3Request(
			"createMultipartUpload",
			key,
			"POST",
			this.buildObjectUrl(fullKey, { uploads: "" }),
			{
				headers: {
					"content-type": contentType,
					"x-amz-meta-sha256": expectedSha256,
					...this.sseHeaders(),
				},
				signal,
			},
		);
		const initXml = await initRes.text();
		const uploadId = extractXmlTag(initXml, "UploadId");
		if (!uploadId) {
			throw new SnapshotStoreError({
				code: "unreachable",
				storageUrl: this.url,
				key,
				operation: "createMultipartUpload",
				summary: `S3 CreateMultipartUpload returned no UploadId for "${key}"`,
				hint: "Check S3-compatible endpoint multipart support.",
				retryable: false,
			});
		}

		const completedParts = new Map<number, { readonly partNumber: number; readonly etag: string }>();
		const partMd5s: Uint8Array[] = [];
		const hash = createHash("sha256");
		let totalBytes = 0;
		let anyPartOpaqueEtag = isOpaqueS3EtagHeaders(
			initRes.headers.get("x-amz-server-side-encryption") ?? undefined,
			initRes.headers.get("x-amz-server-side-encryption-customer-algorithm") ?? undefined,
			this.options.s3?.kmsKeyId,
		);

		try {
			for await (const chunk of iterateSourceChunks(source, this.tuning.multipartPartBytes, signal)) {
				hash.update(chunk.data);
				partMd5s.push(chunk.md5Bytes);
				totalBytes += chunk.data.byteLength;

				if (completedParts.has(chunk.partNumber)) continue;

				// Best-effort ListParts discovery when resuming after prior committed parts
				let partEtag: string | undefined;
				if (completedParts.size > 0) {
					try {
						const listedRes = await this.sendS3Request(
							"listParts",
							key,
							"GET",
							this.buildObjectUrl(fullKey, { uploadId }),
							{ signal },
						);
						const listedXml = await listedRes.text();
						for (const match of listedXml.matchAll(/<Part>([\s\S]*?)<\/Part>/gu)) {
							const pBlock = match[1]!;
							const pNum = Number(extractXmlTag(pBlock, "PartNumber") ?? 0);
							const pSize = Number(extractXmlTag(pBlock, "Size") ?? -1);
							const pEtag = extractXmlTag(pBlock, "ETag");
							if (pNum === chunk.partNumber && pSize === chunk.data.byteLength && pEtag) {
								partEtag = pEtag;
								break;
							}
						}
					} catch {
						// Best-effort only: minimal capture/resume policies may not permit s3:ListMultipartUploadParts.
					}
				}

				if (partEtag === undefined) {
					const partRes = await this.sendS3Request(
						"uploadPart",
						key,
						"PUT",
						this.buildObjectUrl(fullKey, {
							partNumber: String(chunk.partNumber),
							uploadId,
						}),
						{
							headers: {
								"content-md5": chunk.md5Base64,
								"content-type": "application/octet-stream",
							},
							body: chunk.data,
							signal,
						},
					);
					partEtag = partRes.headers.get("etag") ?? undefined;
					const partSse = partRes.headers.get("x-amz-server-side-encryption") ?? undefined;
					const partSseCust = partRes.headers.get("x-amz-server-side-encryption-customer-algorithm") ?? undefined;
					// H1: Decide ETag opacity from response SSE headers, NOT solely from config kmsKeyId!
					const partOpaque = isOpaqueS3EtagHeaders(partSse, partSseCust, this.options.s3?.kmsKeyId);
					if (partOpaque) anyPartOpaqueEtag = true;

					const strippedPartEtag = stripEtagQuotes(partEtag);
					const expectedPartMd5Hex = Buffer.from(chunk.md5Bytes).toString("hex");
					if (
						!partOpaque &&
						strippedPartEtag !== undefined &&
						S3_MD5_HEX_PATTERN.test(strippedPartEtag) &&
						strippedPartEtag !== expectedPartMd5Hex
					) {
						throw new SnapshotStoreError({
							code: "corrupt",
							storageUrl: this.url,
							key,
							operation: "uploadPart",
							summary: `S3 part ${chunk.partNumber} ETag mismatch for "${key}": expected ${expectedPartMd5Hex}, got ${strippedPartEtag}`,
							hint: "Part upload corrupted in transit; aborting multipart upload.",
							retryable: false,
						});
					}
				}

				if (!partEtag) {
					throw new SnapshotStoreError({
						code: "unreachable",
						storageUrl: this.url,
						key,
						operation: "uploadPart",
						summary: `S3 UploadPart ${chunk.partNumber} returned no ETag for "${key}"`,
						hint: "Check S3-compatible endpoint multipart support.",
						retryable: false,
					});
				}
				completedParts.set(chunk.partNumber, { partNumber: chunk.partNumber, etag: partEtag });
			}

			const actualSha = hash.digest("hex");
			if (totalBytes !== expectedSize || actualSha !== expectedSha256) {
				await this.abortMultipartBestEffort(fullKey, uploadId);
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "putIfAbsent",
					summary: `Integrity mismatch after uploading parts for "${key}": expected ${expectedSize} bytes (${expectedSha256}), read ${totalBytes} bytes (${actualSha})`,
					hint: "The source changed during multipart upload; the upload was not completed.",
					retryable: false,
				});
			}

			const compositeHash = createHash("md5");
			for (const digest of partMd5s) compositeHash.update(digest);
			const expectedCompositeEtag = anyPartOpaqueEtag
				? undefined
				: `${compositeHash.digest("hex")}-${partMd5s.length}`;

			const sortedParts = [...completedParts.values()].sort((a, b) => a.partNumber - b.partNumber);
			const completeXml =
				`<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>` +
				sortedParts
					.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`)
					.join("") +
				`</CompleteMultipartUpload>`;

			const doneRes = await this.sendS3Request(
				"completeMultipartUpload",
				key,
				"POST",
				this.buildObjectUrl(fullKey, { uploadId }),
				{
					headers: {
						"content-type": "application/xml",
						...(condition.ifNoneMatch !== undefined ? { "if-none-match": condition.ifNoneMatch } : {}),
						...(condition.ifMatch !== undefined ? { "if-match": condition.ifMatch } : {}),
					},
					body: completeXml,
					signal,
				},
			);
			const doneXml = await doneRes.text();
			const doneEtag = extractXmlTag(doneXml, "ETag") ?? doneRes.headers.get("etag") ?? undefined;
			const doneSseAlgo = doneRes.headers.get("x-amz-server-side-encryption") ?? undefined;
			const doneSseCust = doneRes.headers.get("x-amz-server-side-encryption-customer-algorithm") ?? undefined;
			const doneChecksumSha256 = doneRes.headers.get("x-amz-checksum-sha256") ?? undefined;

			const raw = await this.headRaw(key, signal);
			const mergedRaw: S3RawObjectMeta | undefined =
				raw === undefined
					? undefined
					: {
							...raw,
							sseAlgorithm: raw.sseAlgorithm ?? doneSseAlgo ?? (anyPartOpaqueEtag ? "aws:kms" : undefined),
							sseCustomerAlgorithm: raw.sseCustomerAlgorithm ?? doneSseCust,
							checksumSha256Base64: raw.checksumSha256Base64 ?? doneChecksumSha256,
						};

			const verified = await this.checkRawIntegrity(
				key,
				mergedRaw,
				totalBytes,
				expectedSha256,
				undefined,
				expectedCompositeEtag,
				signal,
			);
			if (!verified.ok) {
				if (
					allowRepair &&
					mergedRaw?.etag !== undefined &&
					isReplayableByteSource(source) &&
					sha256FromDataObjectKey(key) === expectedSha256
				) {
					try {
						return await this.putMultipartVerified(
							key,
							fullKey,
							source,
							expectedSha256,
							expectedSize,
							contentType,
							{ ifMatch: mergedRaw.etag },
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
					summary: `Post-finalize verification failed for S3 multipart object "${key}": ${verified.reason}`,
					hint: "The finalized multipart object size or checksum did not match the uploaded payload.",
					retryable: false,
				});
			}

			return {
				created: true,
				bytes: totalBytes,
				etag: mergedRaw?.etag ?? doneEtag,
				lastModified: mergedRaw?.lastModified,
				storeNow: mergedRaw?.storeNow ?? this.lastResponseDate,
			};
		} catch (error) {
			await this.abortMultipartBestEffort(fullKey, uploadId);
			throw error;
		}
	}

	/** Best-effort AbortMultipartUpload: never fails or masks the primary error on minimal IAM policies. */
	private async abortMultipartBestEffort(fullKey: string, uploadId: string): Promise<void> {
		try {
			await this.sendS3Request(
				"abortMultipartUpload",
				undefined,
				"DELETE",
				this.buildObjectUrl(fullKey, { uploadId }),
			);
		} catch {
			// Intentionally ignored so least-privilege policies without s3:AbortMultipartUpload keep working.
		}
	}

	/**
	 * M3: Upgraded presigned S3 PUT with streaming `{ filePath }` support (no full-file heap buffering),
	 * 5 GiB single-PUT limit check, `x-amz-checksum-sha256` + `Content-MD5`, retry + error mapping,
	 * and post-finalize verification.
	 */
	private async putIfAbsentPresigned(
		key: string,
		fullKey: string,
		source: SnapshotByteSource,
		expectedSha256: string,
		size: number,
		contentType: string,
		condition: { readonly ifNoneMatch?: string; readonly ifMatch?: string },
		signal?: AbortSignal,
	): Promise<SnapshotPutIfAbsentResult> {
		if (size > S3_SINGLE_PUT_MAX_BYTES) {
			throw new SnapshotStoreError({
				code: "invalid-key",
				storageUrl: this.url,
				key,
				operation: "putIfAbsent",
				summary: `Object "${key}" (${size} bytes) exceeds S3's 5 GiB single-PUT limit for aws-presigned mode`,
				hint: "Use aws-session credentials for objects larger than 5 GiB so multipart uploads can run.",
				retryable: false,
			});
		}

		let bufferedBytes: Uint8Array | undefined;
		let md5Base64: string | undefined;
		let md5Hex: string | undefined;
		if (size <= this.tuning.multipartThresholdBytes || !("filePath" in source)) {
			bufferedBytes = await readByteSourceToBuffer(source, size, this.url, key, signal);
			const actualSha = sha256Bytes(bufferedBytes);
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
			md5Base64 = md5Base64Bytes(bufferedBytes);
			md5Hex = md5HexBytes(bufferedBytes);
		} else {
			// Stream file once to verify size + SHA-256 + MD5 before opening streaming presigned upload.
			const sha = createHash("sha256");
			const md5 = createHash("md5");
			let total = 0;
			for await (const chunk of iterateSourceChunks(source, 1024 * 1024, signal)) {
				sha.update(chunk.data);
				md5.update(chunk.data);
				total += chunk.data.byteLength;
			}
			const actualSha = sha.digest("hex");
			if (total !== size || actualSha !== expectedSha256) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "putIfAbsent",
					summary: `Integrity mismatch uploading "${key}": expected ${size} bytes (${expectedSha256}), got ${total} bytes (${actualSha})`,
					hint: "The source file changed before presigned upload.",
					retryable: false,
				});
			}
			const md5Buf = md5.digest();
			md5Base64 = md5Buf.toString("base64");
			md5Hex = md5Buf.toString("hex");
		}

		const headers: Record<string, string> = {
			"content-type": contentType,
			...(md5Base64 !== undefined ? { "content-md5": md5Base64 } : {}),
			"x-amz-checksum-sha256": sha256HexToBase64(expectedSha256),
			"x-amz-meta-sha256": expectedSha256,
			...(condition.ifNoneMatch !== undefined ? { "if-none-match": condition.ifNoneMatch } : {}),
			...(condition.ifMatch !== undefined ? { "if-match": condition.ifMatch } : {}),
		};

		try {
			const res = await this.sendPresignedRequest(
				"putIfAbsent",
				key,
				{ method: "PUT", bucket: this.parsed.bucket, key: fullKey, headers },
				{
					contentLength: size,
					bodyFactory: () => {
						if (bufferedBytes !== undefined) {
							return bufferedBytes as unknown as RequestInit["body"];
						}
						if ("filePath" in source) {
							return Readable.toWeb(createReadStream(source.filePath)) as unknown as RequestInit["body"];
						}
						return undefined;
					},
					signal,
				},
			);
			const putEtag = res.headers.get("etag") ?? undefined;
			const putDate = parseHttpDate(res.headers.get("date") ?? undefined) ?? this.lastResponseDate;
			const putSseAlgo = res.headers.get("x-amz-server-side-encryption") ?? undefined;
			const putSseCust = res.headers.get("x-amz-server-side-encryption-customer-algorithm") ?? undefined;
			const putChecksumSha256 = res.headers.get("x-amz-checksum-sha256") ?? undefined;

			const raw = await this.headRaw(key, signal);
			const mergedRaw: S3RawObjectMeta | undefined =
				raw === undefined
					? undefined
					: {
							...raw,
							sseAlgorithm: raw.sseAlgorithm ?? putSseAlgo,
							sseCustomerAlgorithm: raw.sseCustomerAlgorithm ?? putSseCust,
							checksumSha256Base64: raw.checksumSha256Base64 ?? putChecksumSha256,
						};
			const verified = await this.checkRawIntegrity(key, mergedRaw, size, expectedSha256, md5Hex, undefined, signal);
			if (!verified.ok) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "putIfAbsent",
					summary: `Post-finalize verification failed for presigned S3 object "${key}": ${verified.reason}`,
					hint: "The stored object size or checksum did not match the uploaded payload.",
					retryable: false,
				});
			}
			return {
				created: true,
				bytes: size,
				etag: mergedRaw?.etag ?? putEtag,
				lastModified: mergedRaw?.lastModified,
				storeNow: mergedRaw?.storeNow ?? putDate,
			};
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "precondition-failed") {
				return this.verifyOrRepairExistingAfterConflict(
					key,
					fullKey,
					bufferedBytes ?? source,
					expectedSha256,
					size,
					contentType,
					md5Hex,
					undefined,
					undefined,
					signal,
				);
			}
			throw error;
		}
	}

	private async computeSourceMd5Hex(
		source: SnapshotByteSource,
		expectedSize: number,
		signal?: AbortSignal,
	): Promise<string | undefined> {
		if (!isReplayableByteSource(source)) return undefined;
		const md5 = createHash("md5");
		let total = 0;
		for await (const chunk of iterateSourceChunks(source, 1024 * 1024, signal)) {
			md5.update(chunk.data);
			total += chunk.data.byteLength;
		}
		if (total !== expectedSize) return undefined;
		return md5.digest("hex");
	}

	/** Streams the object through SHA-256 without buffering multi-GB payloads in memory. */
	private async verifyExistingBytesStreaming(
		key: string,
		expectedSize: number,
		expectedSha256: string,
		signal?: AbortSignal,
	): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
		const fullKey = this.fullKey(key);
		try {
			const presign = await this.isPresignedMode(signal);
			const res =
				presign !== undefined
					? await this.sendPresignedRequest(
							"get",
							key,
							{ method: "GET", bucket: this.parsed.bucket, key: fullKey },
							{ signal },
						)
					: await this.sendS3Request("get", key, "GET", this.buildObjectUrl(fullKey), { signal });
			return await verifyWebStreamSha256(res.body, expectedSize, expectedSha256, this.url, key, signal);
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "not-found") {
				return { ok: false, reason: "object disappeared before read-back verification" };
			}
			throw error;
		}
	}

	private async checkRawIntegrity(
		key: string,
		raw: S3RawObjectMeta | undefined,
		expectedSize: number,
		expectedSha256: string,
		expectedMd5Hex: string | undefined,
		expectedCompositeEtag: string | undefined,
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

		// H1: Decide whether ETag is MD5 from response SSE headers, never solely from config kmsKeyId!
		const expectedSha256Base64 = sha256HexToBase64(expectedSha256);
		if (raw.checksumSha256Base64 !== undefined) {
			if (raw.checksumSha256Base64 !== expectedSha256Base64) {
				return {
					ok: false,
					reason: `x-amz-checksum-sha256 mismatch (stored ${raw.checksumSha256Base64}, expected ${expectedSha256Base64})`,
				};
			}
			if (raw.metadataSha256 === expectedSha256) {
				return { ok: true };
			}
		}

		const isOpaque = isOpaqueS3EtagHeaders(raw.sseAlgorithm, raw.sseCustomerAlgorithm, this.options.s3?.kmsKeyId);
		const cleanEtag = stripEtagQuotes(raw.etag);
		let confirmedByEtag = false;
		if (!isOpaque && cleanEtag !== undefined) {
			if (S3_MD5_HEX_PATTERN.test(cleanEtag) && expectedMd5Hex !== undefined) {
				if (cleanEtag !== expectedMd5Hex) {
					return { ok: false, reason: `ETag MD5 mismatch (stored ${cleanEtag}, expected ${expectedMd5Hex})` };
				}
				confirmedByEtag = true;
			} else if (S3_MULTIPART_ETAG_PATTERN.test(cleanEtag) && expectedCompositeEtag !== undefined) {
				if (cleanEtag === expectedCompositeEtag) {
					confirmedByEtag = true;
				}
			}
		}

		if (!confirmedByEtag || raw.metadataSha256 === undefined) {
			return this.verifyExistingBytesStreaming(key, expectedSize, expectedSha256, signal);
		}
		return { ok: true };
	}

	private async verifyOrRepairExistingAfterConflict(
		key: string,
		fullKey: string,
		source: SnapshotByteSource,
		expectedSha256: string,
		expectedSize: number,
		contentType: string,
		expectedMd5Hex: string | undefined,
		expectedCompositeEtag: string | undefined,
		knownRaw: S3RawObjectMeta | undefined,
		signal?: AbortSignal,
	): Promise<SnapshotPutIfAbsentResult> {
		const raw = knownRaw ?? (await this.headRaw(key, signal));
		if (raw === undefined) {
			throw new SnapshotStoreError({
				code: "precondition-failed",
				storageUrl: this.url,
				key,
				operation: "putIfAbsent",
				summary: `S3 object "${key}" conflicted on create but disappeared before verification`,
				hint: "Retry the upload.",
				retryable: true,
			});
		}

		const isOpaque = isOpaqueS3EtagHeaders(raw.sseAlgorithm, raw.sseCustomerAlgorithm, this.options.s3?.kmsKeyId);
		const cleanEtag = stripEtagQuotes(raw.etag);
		const md5HexExpected =
			expectedMd5Hex ??
			(!isOpaque && cleanEtag !== undefined && S3_MD5_HEX_PATTERN.test(cleanEtag)
				? await this.computeSourceMd5Hex(source, expectedSize, signal)
				: undefined);

		const verified = await this.checkRawIntegrity(
			key,
			raw,
			expectedSize,
			expectedSha256,
			md5HexExpected,
			expectedCompositeEtag,
			signal,
		);
		if (verified.ok) {
			return {
				created: false,
				bytes: raw.size,
				etag: raw.etag,
				lastModified: raw.lastModified,
				storeNow: raw.storeNow,
			};
		}

		// Never trust a corrupt existing CAS object! Repair conditionally via If-Match overwrite (ZERO DELETE calls!).
		if (
			sha256FromDataObjectKey(key) === expectedSha256 &&
			raw.etag !== undefined &&
			isReplayableByteSource(source) &&
			(await this.isPresignedMode(signal)) === undefined
		) {
			try {
				if (expectedSize <= this.tuning.multipartThresholdBytes) {
					const bytes =
						source instanceof Uint8Array
							? source
							: await readByteSourceToBuffer(source, expectedSize, this.url, key, signal);
					return await this.putSingleShotVerified(
						key,
						fullKey,
						bytes,
						expectedSha256,
						md5Base64Bytes(bytes),
						md5HexExpected ?? md5HexBytes(bytes),
						contentType,
						{ ifMatch: raw.etag },
						false,
						signal,
					);
				}
				return await this.putMultipartVerified(
					key,
					fullKey,
					source,
					expectedSha256,
					expectedSize,
					contentType,
					{ ifMatch: raw.etag },
					false,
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
						md5HexExpected,
						expectedCompositeEtag,
						signal,
					);
					if (reCheck.ok && reRaw !== undefined) {
						return {
							created: false,
							bytes: reRaw.size,
							etag: reRaw.etag,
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
					summary: `Existing S3 object "${key}" is corrupt (${verified.reason}) and conditional overwrite repair failed`,
					hint: "Ensure the credential allows conditional PutObject (If-Match) or run garbage collection.",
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
			summary: `Existing S3 object "${key}" failed integrity verification (${verified.reason})`,
			hint: "Refusing to dedupe or overwrite a mismatched immutable snapshot object.",
			retryable: false,
		});
	}

	private async headRaw(key: string, signal?: AbortSignal): Promise<S3RawObjectMeta | undefined> {
		const fullKey = this.fullKey(key);
		const presign = await this.isPresignedMode(signal);
		try {
			const res =
				presign !== undefined
					? await this.sendPresignedRequest(
							"head",
							key,
							{ method: "HEAD", bucket: this.parsed.bucket, key: fullKey },
							{ signal },
						)
					: await this.sendS3Request("head", key, "HEAD", this.buildObjectUrl(fullKey), {
							headers: { "x-amz-checksum-mode": "ENABLED" },
							signal,
						});
			return {
				size: Number(res.headers.get("content-length") ?? 0),
				lastModified: parseHttpDate(res.headers.get("last-modified") ?? undefined) ?? new Date(0),
				etag: res.headers.get("etag") ?? undefined,
				metadataSha256: res.headers.get("x-amz-meta-sha256") ?? undefined,
				checksumSha256Base64: res.headers.get("x-amz-checksum-sha256") ?? undefined,
				sseAlgorithm: res.headers.get("x-amz-server-side-encryption") ?? undefined,
				sseCustomerAlgorithm: res.headers.get("x-amz-server-side-encryption-customer-algorithm") ?? undefined,
				storeNow: parseHttpDate(res.headers.get("date") ?? undefined) ?? this.lastResponseDate,
			};
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "not-found") return undefined;
			throw error;
		}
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
			storeNow: raw.storeNow,
		};
	}

	async get(key: string, options?: SnapshotGetOptions): Promise<Uint8Array | undefined> {
		const fullKey = this.fullKey(key);
		const rangeHeader =
			options?.range === undefined ? undefined : `bytes=${options.range.start}-${options.range.endInclusive}`;
		const expectedSha256 =
			options?.range !== undefined
				? undefined
				: options?.expectedSha256 === null
					? undefined
					: (options?.expectedSha256 ?? sha256FromDataObjectKey(key));

		const presign = await this.isPresignedMode(options?.signal);
		try {
			const res =
				presign !== undefined
					? await this.sendPresignedRequest(
							"get",
							key,
							{
								method: "GET",
								bucket: this.parsed.bucket,
								key: fullKey,
								headers: rangeHeader ? { range: rangeHeader } : undefined,
							},
							{ signal: options?.signal },
						)
					: await this.sendS3Request("get", key, "GET", this.buildObjectUrl(fullKey), {
							headers: rangeHeader ? { range: rangeHeader } : undefined,
							signal: options?.signal,
						});
			return await collectStreamVerified(webStreamToAsyncIterable(res.body), {
				expectedSha256,
				storageUrl: this.url,
				key,
				signal: options?.signal,
			});
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "not-found") return undefined;
			throw error;
		}
	}

	async getToFile(key: string, destPath: string, options?: SnapshotGetToFileOptions): Promise<boolean> {
		const fullKey = this.fullKey(key);
		const expectedSha256 =
			options?.expectedSha256 === null ? undefined : (options?.expectedSha256 ?? sha256FromDataObjectKey(key));
		const presign = await this.isPresignedMode(options?.signal);
		try {
			const res =
				presign !== undefined
					? await this.sendPresignedRequest(
							"getToFile",
							key,
							{ method: "GET", bucket: this.parsed.bucket, key: fullKey },
							{ signal: options?.signal },
						)
					: await this.sendS3Request("getToFile", key, "GET", this.buildObjectUrl(fullKey), {
							signal: options?.signal,
						});
			await writeStreamToFileAtomic(webStreamToAsyncIterable(res.body), destPath, {
				expectedSha256,
				storageUrl: this.url,
				key,
				signal: options?.signal,
			});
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
			"list-type": "2",
			"max-keys": String(pageSize),
			...(fullPref ? { prefix: fullPref } : {}),
			...(options?.cursor ? { "continuation-token": options.cursor } : {}),
		};
		const res = await this.sendS3Request("list", undefined, "GET", this.buildObjectUrl(undefined, query), {
			signal: options?.signal,
		});
		const storeNow = parseHttpDate(res.headers.get("date") ?? undefined) ?? this.lastResponseDate;
		const xml = await res.text();
		const objects: SnapshotObjectMeta[] = [];

		for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/gu)) {
			const block = match[1]!;
			const rawKey = extractXmlTag(block, "Key");
			if (!rawKey) continue;
			const relKey = this.stripPrefix(rawKey);
			if (relKey === undefined || relKey === PROBE_KEY) continue;
			objects.push({
				key: relKey,
				size: Number(extractXmlTag(block, "Size") ?? 0),
				lastModified: parseHttpDate(extractXmlTag(block, "LastModified")) ?? new Date(0),
				etag: extractXmlTag(block, "ETag"),
				sha256: sha256FromDataObjectKey(relKey),
				storeNow,
			});
		}

		const isTruncated = extractXmlTag(xml, "IsTruncated") === "true";
		const nextToken = isTruncated ? extractXmlTag(xml, "NextContinuationToken") : undefined;
		return {
			objects,
			nextCursor: nextToken && nextToken.length > 0 ? nextToken : undefined,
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

		const conditional: {
			readonly key: string;
			readonly ifMatchEtag?: string;
			readonly ifUnmodifiedSince?: Date;
		}[] = [];
		const unconditional: string[] = [];

		for (const item of keys) {
			if (typeof item === "string") {
				unconditional.push(item);
			} else if (item.ifMatchEtag !== undefined || item.ifUnmodifiedSince !== undefined) {
				conditional.push(item);
			} else {
				unconditional.push(item.key);
			}
		}

		// Conditional deletes use per-object DeleteObject with If-Match / x-amz-if-match-last-modified-time.
		if (conditional.length > 0) {
			let idx = 0;
			const worker = async (): Promise<void> => {
				while (idx < conditional.length) {
					const cur = conditional[idx++]!;
					const fullKey = this.fullKey(cur.key);
					const headers: Record<string, string> = {
						...(cur.ifMatchEtag !== undefined ? { "if-match": cur.ifMatchEtag } : {}),
						...(cur.ifUnmodifiedSince !== undefined
							? { "x-amz-if-match-last-modified-time": cur.ifUnmodifiedSince.toUTCString() }
							: {}),
					};
					try {
						await this.sendS3Request("delete", cur.key, "DELETE", this.buildObjectUrl(fullKey), {
							headers,
							signal: options?.signal,
						});
						deleted.push(cur.key);
					} catch (error) {
						if (error instanceof SnapshotStoreError && error.code === "not-found") {
							deleted.push(cur.key);
						} else if (error instanceof SnapshotStoreError && error.code === "precondition-failed") {
							skippedPrecondition.push(cur.key);
						} else {
							failed.push({
								key: cur.key,
								code: error instanceof SnapshotStoreError ? error.code : "unreachable",
								message: error instanceof Error ? error.message : String(error),
							});
						}
					}
				}
			};
			await Promise.all(Array.from({ length: Math.min(S3_DELETE_CONCURRENCY, conditional.length) }, () => worker()));
		}

		// Unconditional deletes use S3 batch DeleteObjects (up to 1000 keys/call) with fallback.
		for (let offset = 0; offset < unconditional.length; offset += S3_DELETE_BATCH_MAX) {
			const batch = unconditional.slice(offset, offset + S3_DELETE_BATCH_MAX);
			const keyMap = new Map<string, string>();
			for (const rel of batch) keyMap.set(this.fullKey(rel), rel);

			if (!this.bulkDeleteUnsupported) {
				try {
					const xmlBody =
						`<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>` +
						[...keyMap.keys()].map((fk) => `<Object><Key>${escapeXml(fk)}</Key></Object>`).join("") +
						`</Delete>`;
					const bodyBytes = new TextEncoder().encode(xmlBody);
					const res = await this.sendS3Request(
						"deleteMany",
						undefined,
						"POST",
						this.buildObjectUrl(undefined, { delete: "" }),
						{
							headers: {
								"content-type": "application/xml",
								"content-md5": md5Base64Bytes(bodyBytes),
							},
							body: bodyBytes,
							signal: options?.signal,
						},
					);
					const resXml = await res.text();
					const failedFull = new Set<string>();
					for (const match of resXml.matchAll(/<Error>([\s\S]*?)<\/Error>/gu)) {
						const errBlock = match[1]!;
						const fk = extractXmlTag(errBlock, "Key");
						if (!fk) continue;
						const rel = keyMap.get(fk) ?? fk;
						failedFull.add(fk);
						failed.push({
							key: rel,
							code: extractXmlTag(errBlock, "Code") === "AccessDenied" ? "access-denied" : "unreachable",
							message: extractXmlTag(errBlock, "Message") ?? "S3 DeleteObjects failed",
						});
					}
					for (const [fk, rel] of keyMap.entries()) {
						if (!failedFull.has(fk)) deleted.push(rel);
					}
					continue;
				} catch (error) {
					if (error instanceof SnapshotStoreError && (error.statusCode === 501 || error.statusCode === 405)) {
						this.bulkDeleteUnsupported = true;
					} else {
						throw error;
					}
				}
			}

			let idx = 0;
			const worker = async (): Promise<void> => {
				while (idx < batch.length) {
					const rel = batch[idx++]!;
					try {
						await this.sendS3Request("delete", rel, "DELETE", this.buildObjectUrl(this.fullKey(rel)), {
							signal: options?.signal,
						});
						deleted.push(rel);
					} catch (error) {
						if (error instanceof SnapshotStoreError && error.code === "not-found") {
							deleted.push(rel);
						} else {
							failed.push({
								key: rel,
								code: error instanceof SnapshotStoreError ? error.code : "unreachable",
								message: error instanceof Error ? error.message : String(error),
							});
						}
					}
				}
			};
			await Promise.all(Array.from({ length: Math.min(S3_DELETE_CONCURRENCY, batch.length) }, () => worker()));
		}

		return { deleted, skippedPrecondition, failed };
	}

	async touch(key: string, options?: SnapshotTouchOptions): Promise<boolean> {
		const fullKey = this.fullKey(key);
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

		const encodedSource = `/${encodeRfc3986(this.parsed.bucket)}/${fullKey
			.split("/")
			.map((seg) => encodeRfc3986(seg))
			.join("/")}`;
		const shaMeta = options?.expectedSha256 ?? raw.metadataSha256;
		const metaHeaders: Record<string, string> = {
			...(shaMeta !== undefined ? { "x-amz-meta-sha256": shaMeta } : {}),
			"x-amz-meta-touched_at": new Date().toISOString(),
		};

		try {
			if (raw.size <= S3_SINGLE_COPY_MAX_BYTES) {
				await this.sendS3Request("touch", key, "PUT", this.buildObjectUrl(fullKey), {
					headers: {
						"x-amz-copy-source": encodedSource,
						"x-amz-metadata-directive": "REPLACE",
						...metaHeaders,
						...this.sseHeaders(),
					},
					signal: options?.signal,
				});
				return true;
			}
			// Objects > 5 GiB exceed S3's single CopyObject limit; re-stamp via multipart UploadPartCopy.
			const initRes = await this.sendS3Request("touch", key, "POST", this.buildObjectUrl(fullKey, { uploads: "" }), {
				headers: { ...metaHeaders, ...this.sseHeaders() },
				signal: options?.signal,
			});
			const uploadId = extractXmlTag(await initRes.text(), "UploadId");
			if (!uploadId) {
				throw new SnapshotStoreError({
					code: "unreachable",
					storageUrl: this.url,
					key,
					operation: "touch",
					summary: `S3 multipart touch returned no UploadId for "${key}"`,
					hint: "Check S3 multipart copy support.",
					retryable: false,
				});
			}
			const copiedParts: { readonly partNumber: number; readonly etag: string }[] = [];
			try {
				let partNumber = 1;
				for (let start = 0; start < raw.size; start += S3_COPY_PART_BYTES) {
					const end = Math.min(start + S3_COPY_PART_BYTES - 1, raw.size - 1);
					const copyRes = await this.sendS3Request(
						"touch",
						key,
						"PUT",
						this.buildObjectUrl(fullKey, { partNumber: String(partNumber), uploadId }),
						{
							headers: {
								"x-amz-copy-source": encodedSource,
								"x-amz-copy-source-range": `bytes=${start}-${end}`,
							},
							signal: options?.signal,
						},
					);
					const copyEtag = extractXmlTag(await copyRes.text(), "ETag") ?? copyRes.headers.get("etag") ?? "";
					copiedParts.push({ partNumber, etag: copyEtag });
					partNumber += 1;
				}
				const completeXml =
					`<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>` +
					copiedParts
						.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`)
						.join("") +
					`</CompleteMultipartUpload>`;
				await this.sendS3Request("touch", key, "POST", this.buildObjectUrl(fullKey, { uploadId }), {
					headers: { "content-type": "application/xml" },
					body: completeXml,
					signal: options?.signal,
				});
				return true;
			} catch (error) {
				await this.abortMultipartBestEffort(fullKey, uploadId);
				throw error;
			}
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
			storeNow: meta.storeNow,
		};
	}

	async compareAndSwapHead(
		chainId: string,
		nextHead: SnapshotChainHead,
		options: CompareAndSwapHeadOptions,
	): Promise<CompareAndSwapHeadResult> {
		const key = chainHeadObjectKey(chainId);
		const fullKey = this.fullKey(key);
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
			if (!options.expectedEtag) {
				throw new SnapshotStoreError({
					code: "chain-conflict",
					storageUrl: this.url,
					key,
					operation: "compareAndSwapHead",
					summary: "S3 compareAndSwapHead requires expectedEtag when advancing an existing chain head",
					hint: "Pass the ETag returned by getHead().",
					retryable: false,
				});
			}
		}

		const payload = new TextEncoder().encode(`${JSON.stringify(nextHead)}\n`);
		const headers: Record<string, string> = {
			"content-type": "application/json",
			"content-md5": md5Base64Bytes(payload),
			...(options.expectedHeadGeneration === 0 ? { "if-none-match": "*" } : { "if-match": options.expectedEtag! }),
			...this.sseHeaders(),
		};

		try {
			const res = await this.sendS3Request("compareAndSwapHead", key, "PUT", this.buildObjectUrl(fullKey), {
				headers,
				body: payload,
				signal: options.signal,
			});
			return {
				etag: res.headers.get("etag") ?? undefined,
				storeNow: parseHttpDate(res.headers.get("date") ?? undefined) ?? this.lastResponseDate,
			};
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "precondition-failed") {
				const current = await this.getHead(chainId, { signal: options.signal });
				if (current !== undefined && isSameChainHeadWrite(current.head, nextHead)) {
					return { etag: current.etag, storeNow: current.storeNow };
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

	/** Overwrites one fixed probe object under the prefix using only s3:PutObject (no list/delete). */
	async writeProbe(payload: Uint8Array, signal?: AbortSignal): Promise<void> {
		const fullKey = this.fullKey(PROBE_KEY);
		const presign = await this.isPresignedMode(signal);
		if (presign !== undefined) {
			await this.sendPresignedRequest(
				"writeProbe",
				PROBE_KEY,
				{
					method: "PUT",
					bucket: this.parsed.bucket,
					key: fullKey,
					headers: { "content-type": "application/octet-stream", "content-md5": md5Base64Bytes(payload) },
				},
				{ contentLength: payload.byteLength, bodyFactory: () => payload as unknown as RequestInit["body"], signal },
			);
			return;
		}
		await this.sendS3Request("writeProbe", PROBE_KEY, "PUT", this.buildObjectUrl(fullKey), {
			headers: {
				"content-type": "application/octet-stream",
				"content-md5": md5Base64Bytes(payload),
				...this.sseHeaders(),
			},
			body: payload,
			signal,
		});
	}

	async close(): Promise<void> {
		// Plain HTTP client holds no persistent resources requiring teardown.
	}
}
