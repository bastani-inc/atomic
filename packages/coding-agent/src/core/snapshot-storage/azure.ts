/**
 * Zero-SDK plain-HTTP Azure Blob Storage & ADLS Gen2 (Hierarchical Namespace) adapter
 * for SnapshotObjectStore.
 *
 * Authentication:
 * - Host credential (`credentialFile` / `credential` with `type: "azure-sas"`): appends the
 *   prefix-scoped SAS token per request via plain HTTP with ZERO cloud SDK packages installed,
 *   and disables ambient credentials completely.
 * - Explicit SharedKey connection string (`AZURE_STORAGE_CONNECTION_STRING`): only accepted when
 *   its `AccountName` matches the configured URL's storage account (never silently redirects);
 *   signs requests natively with HMAC-SHA256 SharedKey (ZERO cloud SDK packages required).
 * - Ambient Entra ID (Managed Identity, AKS Workload Identity, `AZURE_*` env vars, `az login`):
 *   lazily loads optional `@azure/identity` (`DefaultAzureCredential`) from `node_modules` or
 *   `<agentDir>/npm` (`atomic install npm:@azure/identity@4.14.1`) and sends `Authorization: Bearer`.
 *
 * Hot-path least privilege (`sp=rcw`):
 * - `putIfAbsent`, `head`, `get`, `getToFile`, `touch`, `getHead`, `compareAndSwapHead`,
 *   `putConditional`, and `writeProbe` perform zero `list`, zero `delete`, zero `getBlockList`,
 *   and zero container/account calls.
 *
 * Multipart integrity:
 * - Uses content-bound fixed-length block IDs (`at-<part8>-<md5hex32>`) and never reuses
 *   uncommitted blocks across sessions.
 * - Every `Put Block` sends transactional `Content-MD5` validated server-side.
 * - Because Azure does not validate `x-ms-blob-content-md5` on `Put Block List`, pre-existing
 *   blobs on HEAD-first dedupe or conflict are ALWAYS verified by streaming SHA-256 read-back
 *   (never trusting declared `Content-MD5` alone). Corrupt CAS objects are repaired via
 *   conditional `If-Match` overwrite (zero deletes).
 */

import { createHash, createHmac } from "node:crypto";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { formatDurationText } from "@bastani/atomic-ai/utils/durations/text";
import { type AmbientTokenFailure, AmbientTokenSource, transientTokenFailure } from "./ambient-token.js";
import { HostCredentialManager } from "./credentials.js";
import {
	clockSkewError,
	describeSnapshotStorageOperation,
	isClockSkewError,
	knownRejectionCode,
	refusalCause,
	SNAPSHOT_CLOUD_STORAGE_DOCS_URL,
	SnapshotConfigError,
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
	boundedTransferConcurrency,
	checkRangedResponse,
	collectStreamVerified,
	computeAdaptivePartBytes,
	consumeBody,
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
import type { ParsedAzureStorageUrl } from "./url.js";
import { SnapshotVerifiedMemo } from "./verified-memo.js";

const AZURE_API_VERSION = "2023-11-03";
const AZURE_STORAGE_SCOPE = "https://storage.azure.com/.default";
const AZURE_TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const AZURE_DELETE_CONCURRENCY = 16;
/** Azure Blob REST API (2019-12-12+) single-shot Put Blob maximum size: 5000 MiB. */
const AZURE_SINGLE_PUT_MAX_BYTES = 5000 * 1024 * 1024;
const AZURE_MAX_BLOCK_BYTES = 4000 * 1024 * 1024;
const AZURE_MAX_BLOCK_COUNT = 50_000;
const DEFAULT_PAGE_SIZE = 1000;
const PROBE_KEY = ".atomic-probe";

interface AzureHttpError extends Error {
	readonly statusCode?: number;
	readonly errorCode?: string;
	readonly retryAfter?: string;
}

/**
 * Azure's `AuthenticationErrorDetail` for an answer, kept beside the error rather than on it: it is read only to
 * classify the answer, and the error can become a public cause.
 */
const azureAuthDetails = new WeakMap<object, string>();

interface AzureRawObjectMeta {
	readonly size: number;
	/** The size exactly as the service reported it: NaN when it reported none, or something that isn't a byte count. */
	readonly reportedSize: number;
	readonly lastModified: Date;
	readonly etag?: string;
	readonly metadataSha256?: string;
	readonly contentMd5Base64?: string;
	readonly storeNow?: Date;
}

interface ParsedConnectionString {
	readonly accountName?: string;
	readonly accountKey?: string;
	readonly blobEndpoint?: string;
	readonly sharedAccessSignature?: string;
}

interface AzureAuthState {
	readonly endpoint: string;
	readonly proxy?: ResolvedProxyConfig;
	readonly sharedKey?: { readonly accountName: string; readonly accountKeyBytes: Buffer };
	readonly connectionSas?: string;
	readonly useEntra: boolean;
}

interface AzureIdentityModule {
	readonly DefaultAzureCredential: new () => {
		getToken(
			scope: string,
			options?: { readonly abortSignal?: AbortSignal },
		): Promise<{ readonly token: string; readonly expiresOnTimestamp: number } | null>;
	};
}

/**
 * Fixed-length (44-byte UTF-8 -> 60-byte base64, <= 64-byte Azure limit) content-bound block ID.
 * Including the chunk's MD5 prevents reusing a stale uncommitted block from a different part size
 * or an aborted/edited capture.
 */
function encodeContentBoundBlockId(partNumber: number, chunkMd5Hex: string): string {
	const label = `at-${String(partNumber).padStart(8, "0")}-${chunkMd5Hex}`;
	return Buffer.from(label, "utf8").toString("base64");
}

function parseConnectionString(raw: string): ParsedConnectionString {
	const map = new Map<string, string>();
	for (const segment of raw.split(";")) {
		const trimmed = segment.trim();
		if (!trimmed) continue;
		const eq = trimmed.indexOf("=");
		if (eq <= 0) continue;
		const key = trimmed.slice(0, eq).trim().toLowerCase();
		const value = trimmed.slice(eq + 1).trim();
		map.set(key, value);
	}
	return {
		accountName: map.get("accountname"),
		accountKey: map.get("accountkey"),
		blobEndpoint: map.get("blobendpoint"),
		sharedAccessSignature: map.get("sharedaccesssignature"),
	};
}

function applySasToUrl(rawUrl: string, sas: string): string {
	const cleanSas = sas.trim().replace(/^\?/u, "");
	if (!cleanSas) return rawUrl;
	const url = new URL(rawUrl);
	const sasParams = new URLSearchParams(cleanSas);
	for (const [k, v] of sasParams.entries()) {
		if (!url.searchParams.has(k)) {
			url.searchParams.set(k, v);
		}
	}
	return url.toString();
}

const XML_NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Decodes XML character references once, including numeric ones such as `&#34;` in MinIO listings. */
function unescapeXml(text: string): string {
	return text.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/gu, (match, dec, hex, named) => {
		if (named !== undefined) return XML_NAMED_ENTITIES[named] ?? match;
		const codePoint = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
		return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
	});
}

function extractXmlTag(xml: string, tag: string): string | undefined {
	const match = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "u").exec(xml);
	return match ? unescapeXml(match[1]!) : undefined;
}

function parseAzureErrorBody(text: string): {
	readonly code?: string;
	readonly message?: string;
	readonly detail?: string;
} {
	// Azure explains a refused SAS in AuthenticationErrorDetail, not in Message.
	return {
		code: extractXmlTag(text, "Code"),
		message: extractXmlTag(text, "Message"),
		detail: extractXmlTag(text, "AuthenticationErrorDetail"),
	};
}

/** The text an Azure answer is classified by: its message and its authentication detail. */
function azureAnswerText(err: AzureHttpError): string {
	return `${err.message ?? ""} ${azureAuthDetails.get(err) ?? ""}`.toLowerCase();
}

/**
 * Codes a body-carrying answer can name more precisely than a HEAD answer, which has no body, and the caller's own
 * cancellation, which always stands.
 */
const HEAD_REFUSAL_EXPLAINED_CODES: ReadonlySet<string> = new Set([
	"aborted",
	"credentials-expired",
	"credentials-invalid",
	"storage-not-found",
]);

/** Signs an Azure Blob REST request with SharedKey (HMAC-SHA256) per Azure REST spec. */
function signAzureSharedKey(
	method: string,
	rawUrl: string,
	headers: Record<string, string>,
	accountName: string,
	accountKeyBytes: Buffer,
): string {
	const url = new URL(rawUrl);
	const lower: Record<string, string> = {};
	for (const [k, v] of Object.entries(headers)) {
		lower[k.toLowerCase()] = v;
	}
	const rawLen = lower["content-length"] ?? "";
	const contentLength = rawLen === "0" ? "" : rawLen;

	const xMsLines = Object.entries(lower)
		.filter(([k]) => k.startsWith("x-ms-"))
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([k, v]) => `${k}:${v.replace(/\s+/gu, " ").trim()}`)
		.join("\n");

	const canonicalPath = `/${accountName}${url.pathname}`;

	const groupedParams = new Map<string, string[]>();
	for (const [k, v] of url.searchParams.entries()) {
		const lk = k.toLowerCase();
		const list = groupedParams.get(lk) ?? [];
		list.push(v);
		groupedParams.set(lk, list);
	}
	const queryLines = [...groupedParams.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([k, vals]) => `${k}:${vals.sort().join(",")}`);
	const canonicalResource = [canonicalPath, ...queryLines].join("\n");

	const stringToSign = [
		method.toUpperCase(),
		lower["content-encoding"] ?? "",
		lower["content-language"] ?? "",
		contentLength,
		lower["content-md5"] ?? "",
		lower["content-type"] ?? "",
		"", // Date is carried in x-ms-date
		lower["if-modified-since"] ?? "",
		lower["if-match"] ?? "",
		lower["if-none-match"] ?? "",
		lower["if-unmodified-since"] ?? "",
		lower.range ?? "",
		xMsLines,
		canonicalResource,
	].join("\n");

	const sig = createHmac("sha256", accountKeyBytes).update(stringToSign, "utf8").digest("base64");
	return `SharedKey ${accountName}:${sig}`;
}

function isExplicitlyExpiredAzureError(error: unknown): boolean {
	const err = error as AzureHttpError | undefined;
	const status = err?.statusCode;
	if (status !== 401 && status !== 403) return false;
	const msg = azureAnswerText(err as AzureHttpError);
	return (
		msg.includes("expired") ||
		msg.includes("lifetime validation failed") ||
		msg.includes("signed expiry time") ||
		msg.includes("not valid before") ||
		msg.includes("not valid in the specified time frame")
	);
}

/**
 * Azure's answer to a request whose date is too far from the server's clock: a 403 `AuthenticationFailed` whose
 * AuthenticationErrorDetail starts with "Request date header too old". The phrase elsewhere, such as in the string to
 * sign that a signature refusal echoes, doesn't count.
 */
function isClockSkewAzureError(error: unknown): boolean {
	const err = error as AzureHttpError | undefined;
	if (err?.statusCode !== 403 || err.errorCode !== "AuthenticationFailed") return false;
	return /^request date header too old(?::|$)/iu.test((azureAuthDetails.get(err) ?? "").trim());
}

/** Azure's answer to a SAS whose signature or fields are wrong, as opposed to an expired one. */
function isInvalidSasAzureError(error: unknown): boolean {
	const err = error as AzureHttpError | undefined;
	if (err?.statusCode !== 403 || err.errorCode !== "AuthenticationFailed") return false;
	const msg = azureAnswerText(err);
	return msg.includes("signature did not match") || msg.includes("not well formed") || msg.includes("is mandatory");
}

function isExpiredAuthAzureError(error: unknown, credManager?: HostCredentialManager): boolean {
	const err = error as AzureHttpError | undefined;
	const status = err?.statusCode;
	if (status !== 401 && status !== 403) return false;
	// A refusal for this machine's clock is not the credential's: reading the credential again can't help.
	if (isClockSkewAzureError(error)) return false;
	if (status === 401) return true;
	if (isInvalidSasAzureError(error)) return false;
	if (isExplicitlyExpiredAzureError(error)) return true;
	if (credManager?.isCurrentlyExpired()) return true;
	if (credManager?.isKnownUnexpired()) return false;
	const code = (err?.errorCode ?? "").toLowerCase();
	return code.includes("invalidauthenticationinfo");
}

/**
 * `DefaultAzureCredential` reports a failed chain as one AggregateAuthenticationError listing every
 * credential it tried. Only the managed identity entry says whether the identity endpoint was busy
 * (throttled, timed out) or did not answer its availability probe, which a busy endpoint and a machine
 * without a managed identity both cause.
 */
function classifyAzureTokenFailure(error: unknown): AmbientTokenFailure {
	const aggregate = error as { readonly name?: unknown; readonly errors?: unknown } | undefined;
	const managedIdentity =
		aggregate?.name === "AggregateAuthenticationError" && Array.isArray(aggregate.errors)
			? aggregate.errors.find((entry: { readonly message?: unknown } | undefined) =>
					String(entry?.message ?? "").startsWith("ManagedIdentityCredential"),
				)
			: error;
	if (managedIdentity === undefined) return "final";
	const transient = transientTokenFailure(managedIdentity);
	if (transient !== undefined) return transient;
	return /IMDS endpoint, but it is not available/iu.test(
		String((managedIdentity as { readonly message?: unknown } | null)?.message ?? ""),
	)
		? "unavailable"
		: "final";
}

function isAzureIncompatibleBlockListError(error: unknown): boolean {
	if (!(error instanceof SnapshotStoreError) || error.statusCode !== 400) return false;
	const cause = (error as { cause?: AzureHttpError }).cause;
	const code = cause?.errorCode ?? "";
	return code === "InvalidBlobOrBlock" || code === "InvalidBlockId";
}

function trimTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 0x2f) end -= 1;
	return end === value.length ? value : value.slice(0, end);
}

export class AzureSnapshotObjectStore implements SnapshotObjectStore {
	readonly storageType = "azure" as const;
	readonly url: string;
	readonly cacheNamespace: string;
	readonly usesHostCredential: boolean;
	private readonly parsed: ParsedAzureStorageUrl;
	private readonly options: OpenSnapshotObjectStoreOptions;
	private readonly tuning: SnapshotStorageTuning;
	private readonly hasExplicitPartBytes: boolean;
	private readonly hostCredentials?: HostCredentialManager;
	private readonly authState: AzureAuthState;
	private readonly verifiedMemo: SnapshotVerifiedMemo;
	private entraCredentialPromise?: Promise<InstanceType<AzureIdentityModule["DefaultAzureCredential"]>>;
	private entraTokens?: AmbientTokenSource<string>;
	private lastResponseDate?: Date;

	constructor(parsed: ParsedAzureStorageUrl, options: OpenSnapshotObjectStoreOptions) {
		this.parsed = parsed;
		this.options = options;
		this.url = parsed.canonicalUrl;
		this.tuning = { ...DEFAULT_SNAPSHOT_STORAGE_TUNING, ...options.tuning };
		this.hasExplicitPartBytes = options.tuning?.multipartPartBytes !== undefined;
		const hasHostCred = options.credential !== undefined || options.credentialFile !== undefined;
		this.usesHostCredential = hasHostCred;
		if (hasHostCred) {
			this.hostCredentials = new HostCredentialManager({
				storageType: "azure",
				storageUrl: this.url,
				credentialFile: options.credentialFile,
				credential: options.credential,
			});
		}

		const env = options.env ?? process.env;
		const explicitEndpoint = options.azure?.endpoint?.trim();
		const connRaw = !hasHostCred ? env.AZURE_STORAGE_CONNECTION_STRING?.trim() : undefined;
		let sharedKey: AzureAuthState["sharedKey"];
		let connectionSas: string | undefined;
		let connEndpoint: string | undefined;

		if (connRaw) {
			const conn = parseConnectionString(connRaw);
			// Never silently redirect storage to a different account from AZURE_STORAGE_CONNECTION_STRING.
			if (!conn.accountName || conn.accountName.toLowerCase() !== parsed.account.toLowerCase()) {
				throw new SnapshotConfigError({
					code: "invalid-setting",
					source: "env",
					field: "AZURE_STORAGE_CONNECTION_STRING",
					summary: `AZURE_STORAGE_CONNECTION_STRING targets account "${conn.accountName ?? "(missing)"}", which does not match snapshots.storage account "${parsed.account}"`,
					hint: "Update snapshots.storage to match the connection string's AccountName, or unset AZURE_STORAGE_CONNECTION_STRING.",
				});
			}
			if (conn.accountKey) {
				sharedKey = {
					accountName: conn.accountName,
					accountKeyBytes: Buffer.from(conn.accountKey, "base64"),
				};
			} else if (conn.sharedAccessSignature) {
				connectionSas = conn.sharedAccessSignature;
			}
			connEndpoint = conn.blobEndpoint;
		}

		// Only explicit options.azure.endpoint (or matching connection-string BlobEndpoint) overrides the URL endpoint.
		const resolvedEndpoint = trimTrailingSlashes(explicitEndpoint || connEndpoint || parsed.endpoint);
		const proxy = resolveSnapshotProxy(resolvedEndpoint, { proxyUrl: options.proxyUrl, env });

		this.authState = {
			endpoint: resolvedEndpoint,
			proxy,
			sharedKey,
			connectionSas,
			useEntra: !hasHostCred && sharedKey === undefined && connectionSas === undefined,
		};
		this.cacheNamespace = resolvedEndpoint;
		this.verifiedMemo = new SnapshotVerifiedMemo(snapshotCacheNamespace(this), options.cacheDir);
	}

	credentialSummary() {
		return this.hostCredentials?.summary();
	}

	private fullBlobName(relativeKey: string): string {
		validateRelativeKey(relativeKey, this.url);
		return this.parsed.prefix ? `${this.parsed.prefix}/${relativeKey}` : relativeKey;
	}

	private fullPrefix(relativePrefix: string): string {
		const clean = validateRelativePrefix(relativePrefix, this.url);
		if (!this.parsed.prefix) return clean;
		if (!clean) return `${this.parsed.prefix}/`;
		return `${this.parsed.prefix}/${clean}`;
	}

	private stripPrefix(blobName: string): string | undefined {
		if (!this.parsed.prefix) return blobName;
		const head = `${this.parsed.prefix}/`;
		if (!blobName.startsWith(head)) return undefined;
		return blobName.slice(head.length);
	}

	private blobUrl(blobName: string, query?: Readonly<Record<string, string>>): string {
		const encodedBlob = blobName.split("/").map(encodeURIComponent).join("/");
		const url = new URL(`${this.authState.endpoint}/${encodeURIComponent(this.parsed.container)}/${encodedBlob}`);
		if (query) {
			for (const [k, v] of Object.entries(query)) {
				url.searchParams.set(k, v);
			}
		}
		return url.toString();
	}

	private containerUrl(query?: Readonly<Record<string, string>>): string {
		const url = new URL(`${this.authState.endpoint}/${encodeURIComponent(this.parsed.container)}`);
		if (query) {
			for (const [k, v] of Object.entries(query)) {
				url.searchParams.set(k, v);
			}
		}
		return url.toString();
	}

	private imdsNoProxySuffix(): string {
		const env = this.options.env ?? process.env;
		const hasProxy = Boolean(
			this.options.proxyUrl?.trim() ||
				env.HTTPS_PROXY?.trim() ||
				env.https_proxy?.trim() ||
				env.HTTP_PROXY?.trim() ||
				env.http_proxy?.trim(),
		);
		if (!hasProxy) return "";
		const noProxy = `${env.NO_PROXY ?? ""},${env.no_proxy ?? ""}`;
		if (noProxy.includes("169.254.169.254")) return "";
		return " (HTTPS_PROXY is set without NO_PROXY=169.254.169.254 — add 169.254.169.254 to NO_PROXY so Azure Managed Identity IMDS bypasses the proxy)";
	}

	private getEntraBearerToken(signal?: AbortSignal): Promise<string> {
		this.entraTokens ??= new AmbientTokenSource<string>({
			storageUrl: this.url,
			cloud: "Azure",
			refreshMarginMs: AZURE_TOKEN_REFRESH_MARGIN_MS,
			timeoutMs: this.tuning.requestTimeoutMs,
			retryDelayMs: this.tuning.retryBaseDelayMs,
			reachHint: this.imdsNoProxySuffix(),
			classifyFailure: classifyAzureTokenFailure,
			fetchToken: async (fetchSignal) => {
				this.entraCredentialPromise ??= (async () => {
					const searchPaths = defaultOptionalSdkSearchPaths(this.options, this.options.env ?? process.env);
					const mod = await loadOptionalCloudAuthPackage<AzureIdentityModule>("azure", this.url, searchPaths);
					return new mod.DefaultAzureCredential();
				})().catch((error) => {
					this.entraCredentialPromise = undefined;
					throw error;
				});
				const credential = await this.entraCredentialPromise;
				const issued = await credential.getToken(AZURE_STORAGE_SCOPE, { abortSignal: fetchSignal });
				if (!issued?.token) {
					throw new SnapshotStoreError({
						code: "credentials-missing",
						storageUrl: this.url,
						summary: `No usable Azure credentials found for ${this.url}`,
						hint: `Run \`az login\`, verify Managed Identity / AZURE_CLIENT_ID / Workload Identity, or set AZURE_TENANT_ID + AZURE_CLIENT_ID + AZURE_CLIENT_SECRET${this.imdsNoProxySuffix()}. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
						retryable: false,
					});
				}
				return { value: issued.token, expiresAtMs: issued.expiresOnTimestamp };
			},
		});
		return this.entraTokens.get(signal);
	}

	private async sendAzureRequestWithBody<T>(
		operation: string,
		key: string | undefined,
		method: string,
		rawUrl: string,
		consume: (res: Response, reqSignal: AbortSignal) => Promise<T>,
		options?: {
			readonly headers?: Readonly<Record<string, string>>;
			readonly body?: Uint8Array | string;
			readonly bodyFactory?: () => RequestInit["body"] | undefined;
			readonly contentLength?: number;
			readonly signal?: AbortSignal;
			/** Send the request once: no retry, and no credential refresh and resend. */
			readonly singleAttempt?: boolean;
		},
	): Promise<T> {
		return withSnapshotRetry(
			async () => {
				let refreshedHostCred = false;
				for (;;) {
					const scope = createRequestAbortScope(this.tuning.requestTimeoutMs, options?.signal);
					try {
						const headers: Record<string, string> = {
							"x-ms-version": AZURE_API_VERSION,
							"x-ms-date": new Date().toUTCString(),
							...(options?.headers ?? {}),
						};
						const encryptionScope = this.options.azure?.encryptionScope?.trim();
						if (
							encryptionScope &&
							method.toUpperCase() === "PUT" &&
							headers["x-ms-encryption-scope"] === undefined
						) {
							headers["x-ms-encryption-scope"] = encryptionScope;
						}
						if (options?.contentLength !== undefined && headers["content-length"] === undefined) {
							headers["content-length"] = String(options.contentLength);
						} else if (options?.body !== undefined && headers["content-length"] === undefined) {
							const len =
								typeof options.body === "string"
									? Buffer.byteLength(options.body, "utf8")
									: options.body.byteLength;
							headers["content-length"] = String(len);
						}

						let requestUrl = rawUrl;
						let entraToken: string | undefined;
						if (this.hostCredentials !== undefined) {
							const cred = await this.hostCredentials.get(scope.signal);
							if (cred.type === "azure-sas") {
								requestUrl = applySasToUrl(requestUrl, cred.sas);
							}
						} else if (this.authState.sharedKey !== undefined) {
							headers.authorization = signAzureSharedKey(
								method,
								requestUrl,
								headers,
								this.authState.sharedKey.accountName,
								this.authState.sharedKey.accountKeyBytes,
							);
						} else if (this.authState.connectionSas !== undefined) {
							requestUrl = applySasToUrl(requestUrl, this.authState.connectionSas);
						} else if (this.authState.useEntra) {
							entraToken = await this.getEntraBearerToken(scope.signal);
							headers.authorization = `Bearer ${entraToken}`;
						}

						const resolvedBody =
							options?.bodyFactory !== undefined
								? options.bodyFactory()
								: (options?.body as unknown as RequestInit["body"] | undefined);
						const fetchInit: Record<string, unknown> = {
							method,
							headers,
							signal: scope.signal,
						};
						if (resolvedBody !== undefined) {
							fetchInit.body = resolvedBody;
							if (!(resolvedBody instanceof Uint8Array) && typeof resolvedBody !== "string") {
								fetchInit.duplex = "half";
							}
						}

						const res = await snapshotHttpFetch(
							requestUrl,
							fetchInit as RequestInit,
							this.authState.proxy,
							this.tuning.idleTimeoutMs,
						);

						const parsedDate = parseHttpDate(res.headers.get("date") ?? undefined);
						if (parsedDate !== undefined) this.lastResponseDate = parsedDate;

						if (res.ok) {
							return await consume(res, scope.signal);
						}

						const bodyText = await readErrorResponseText(res, scope.signal);
						const parsedErr = parseAzureErrorBody(bodyText);
						const errorCode = res.headers.get("x-ms-error-code") ?? parsedErr.code ?? "";
						// An error document without a Message never becomes the message: its other fields are service text.
						const isErrorDocument = parsedErr.code !== undefined || parsedErr.detail !== undefined;
						const err = new Error(
							parsedErr.message ||
								(isErrorDocument ? "" : bodyText.trim()) ||
								`Azure Blob Storage returned HTTP ${res.status}`,
						) as AzureHttpError;
						(err as { statusCode?: number }).statusCode = res.status;
						(err as { errorCode?: string }).errorCode = errorCode;
						(err as { retryAfter?: string }).retryAfter = res.headers.get("retry-after") ?? undefined;
						if (parsedErr.detail !== undefined) azureAuthDetails.set(err, parsedErr.detail);

						if (
							this.hostCredentials !== undefined &&
							!refreshedHostCred &&
							options?.singleAttempt !== true &&
							isExpiredAuthAzureError(err, this.hostCredentials)
						) {
							refreshedHostCred = true;
							await this.hostCredentials.refreshOnce(options?.signal);
							continue;
						}
						if (entraToken !== undefined && res.status === 401) {
							this.entraTokens?.invalidate(entraToken);
						}
						throw err;
					} catch (error) {
						if (
							this.hostCredentials !== undefined &&
							!refreshedHostCred &&
							options?.singleAttempt !== true &&
							isExpiredAuthAzureError(error, this.hostCredentials)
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
				tuning: options?.singleAttempt === true ? { ...this.tuning, maxRetries: 0 } : this.tuning,
				storageUrl: this.url,
				operation,
				key,
				signal: options?.signal,
			},
		);
	}

	private async sendAzureRequest(
		operation: string,
		key: string | undefined,
		method: string,
		rawUrl: string,
		options?: {
			readonly headers?: Readonly<Record<string, string>>;
			readonly body?: Uint8Array | string;
			readonly bodyFactory?: () => RequestInit["body"] | undefined;
			readonly contentLength?: number;
			readonly signal?: AbortSignal;
		},
	): Promise<Response> {
		return this.sendAzureRequestWithBody(operation, key, method, rawUrl, async (res) => res, options);
	}

	private async sendAzureTextRequest(
		operation: string,
		key: string | undefined,
		method: string,
		rawUrl: string,
		options?: {
			readonly headers?: Readonly<Record<string, string>>;
			readonly body?: Uint8Array | string;
			readonly signal?: AbortSignal;
		},
	): Promise<{ readonly headers: Headers; readonly text: string }> {
		return this.sendAzureRequestWithBody(
			operation,
			key,
			method,
			rawUrl,
			async (res) => ({ headers: res.headers, text: await res.text() }),
			options,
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
				summary: `Azure snapshot storage ${operation} was aborted`,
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
				summary: `${snapshotEndpointOrigin(this.authState.endpoint)} took longer than ${formatDurationText(this.tuning.requestTimeoutMs)} ${doing}`,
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
				summary: `${snapshotEndpointOrigin(this.authState.endpoint)} sent and received nothing for ${formatDurationText(this.tuning.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS)} while ${doing}`,
				hint: "Check network connectivity or raise snapshots.tuning.idleTimeoutMs.",
				retryable: true,
				cause: error,
			});
		}
		const httpErr = error as AzureHttpError | undefined;
		const status = httpErr?.statusCode;
		const code = httpErr?.errorCode ?? "";
		const rawMsg = error instanceof Error ? error.message : String(error);

		// Azure refuses a request whose x-ms-date is too far from its own clock, whatever the credentials allow.
		if (isClockSkewAzureError(error)) {
			return clockSkewError({
				service: "Azure Blob Storage",
				storageUrl: this.url,
				key,
				operation,
				statusCode: status,
				errorCode: code,
				doing,
			});
		}
		if (this.hostCredentials !== undefined && isInvalidSasAzureError(error)) {
			return new SnapshotStoreError({
				code: "credentials-invalid",
				storageUrl: this.url,
				key,
				operation,
				statusCode: status,
				summary: `Azure rejected the host-supplied SAS as invalid while ${describeSnapshotStorageOperation(operation)} ${targetDesc}`,
				hint: "The SAS signature or fields are wrong, so refreshing the same SAS won't help; mint a new SAS for this prefix.",
				retryable: false,
				cause: refusalCause("Azure Blob Storage", status, code),
			});
		}
		const hostExpired = this.hostCredentials !== undefined && isExpiredAuthAzureError(error, this.hostCredentials);
		if (status === 401 || hostExpired) {
			return new SnapshotStoreError({
				code: this.hostCredentials !== undefined ? "credentials-expired" : "credentials-missing",
				storageUrl: this.url,
				key,
				operation,
				statusCode: status,
				summary: `Azure authentication failed while ${doing}`,
				hint:
					this.hostCredentials !== undefined
						? "The host-supplied SAS credential expired or was rejected; refresh the credential file and retry."
						: `Sign in with \`az login\`, configure DefaultAzureCredential (managed identity, workload identity, or AZURE_* env vars), or check ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
				retryable: this.hostCredentials !== undefined,
				cause: error,
			});
		}
		if (status === 507) {
			return storageFullError({
				service: "Azure Blob Storage",
				storageUrl: this.url,
				key,
				operation,
				statusCode: status,
				errorCode: code,
			});
		}
		if (status === 403 && code === "AuthorizationFailure") {
			return new SnapshotStoreError({
				code: "access-denied",
				storageUrl: this.url,
				key,
				operation,
				statusCode: 403,
				summary: `Azure storage account "${this.parsed.account}" refused this machine's network (AuthorizationFailure) while ${describeSnapshotStorageOperation(operation)} ${targetDesc}`,
				hint: "Check the account's firewall and virtual network rules and its private endpoints. A VM in the same region as the account reaches it over Azure's network, where IP rules don't apply: allow the VM's subnet instead, for example `az storage account network-rule add --subnet SUBNET_ID`.",
				retryable: false,
				cause: refusalCause("Azure Blob Storage", status, code),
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
					: `Azure access denied while ${doing} (${code || "AuthorizationFailure"})`,
				hint: unexpiredHostRefusal
					? "The credential is not expired, so check that its prefix scope and permissions match snapshots.storage."
					: this.hostCredentials !== undefined
						? "Verify the prefix-scoped credential grants the required permission for this operation on this prefix."
						: `Grant the identity the "Storage Blob Data Contributor" role scoped to container "${this.parsed.container}". See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
				retryable: false,
				cause: error,
			});
		}
		if (code === "ContainerNotFound") {
			return new SnapshotStoreError({
				code: "storage-not-found",
				storageUrl: this.url,
				key,
				operation,
				statusCode: 404,
				summary: `Azure container "${this.parsed.container}" does not exist (or is not visible to these credentials)`,
				hint: `Check the account and container names in the storage URL, or create container "${this.parsed.container}" in storage account "${this.parsed.account}".`,
				retryable: false,
				cause: refusalCause("Azure Blob Storage", status, code),
			});
		}
		if (status === 404 || code === "BlobNotFound") {
			return new SnapshotStoreError({
				code: "not-found",
				storageUrl: this.url,
				key,
				operation,
				statusCode: 404,
				summary: `Azure snapshot object not found while ${doing}`,
				hint: `Ensure container "${this.parsed.container}" exists in account "${this.parsed.account}".`,
				retryable: false,
				cause: error,
			});
		}
		if (status === 409 || status === 412 || code === "BlobAlreadyExists" || code === "ConditionNotMet") {
			return new SnapshotStoreError({
				code: "precondition-failed",
				storageUrl: this.url,
				key,
				operation,
				statusCode: status ?? 412,
				summary: `Precondition failed while ${doing}`,
				hint: "The target object already exists or its ETag changed concurrently.",
				retryable: false,
				cause: error,
			});
		}
		if (status === 400 && code === "Md5Mismatch") {
			return new SnapshotStoreError({
				code: "corrupt",
				storageUrl: this.url,
				key,
				operation,
				statusCode: 400,
				summary: `Azure rejected a request while ${doing} due to Content-MD5 mismatch`,
				hint: "Payload corrupted in transit; retry the upload.",
				retryable: true,
				cause: error,
			});
		}
		if (
			status === 400 &&
			(code === "InvalidBlobOrBlock" || code === "InvalidBlockId" || code === "InvalidBlockList")
		) {
			return new SnapshotStoreError({
				code: "corrupt",
				storageUrl: this.url,
				key,
				operation,
				statusCode: 400,
				summary: `Azure rejected a request while ${doing} (${code}: incompatible uncommitted block list)`,
				hint: "Leftover uncommitted blocks with a different block ID length expire automatically after 7 days, or can be cleared with a single Put Blob (up to 5000 MiB) or delete permission.",
				retryable: false,
				cause: error,
			});
		}
		if (status === 429 || status === 503 || code === "ServerBusy") {
			const retryAfter = parseRetryAfterMs(httpErr?.retryAfter);
			return attachRetryAfterMs(
				new SnapshotStoreError({
					code: "throttled",
					storageUrl: this.url,
					key,
					operation,
					statusCode: status ?? 503,
					summary: `Azure Blob Storage throttled requests while ${doing} (HTTP ${status ?? 503})`,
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
				summary: `Azure Blob Storage timed out waiting for the request while ${describeSnapshotStorageOperation(operation)} ${targetDesc}`,
				hint: "Check the network if this keeps happening.",
				retryable: true,
				cause: refusalCause("Azure Blob Storage", status, code),
			});
		}
		if (status === 501 || (status !== undefined && status >= 400 && status < 500)) {
			const shownCode = knownRejectionCode(code);
			return new SnapshotStoreError({
				code: "request-rejected",
				storageUrl: this.url,
				key,
				operation,
				statusCode: status,
				summary: `Azure Blob Storage refused the request with HTTP ${status}${shownCode === undefined ? "" : ` ${shownCode}`} while ${describeSnapshotStorageOperation(operation)} ${targetDesc}`,
				hint:
					status === 501
						? "The service does not implement this request; retrying won't help."
						: "Retrying the same request won't help. Check the storage URL and settings, or report this answer if they are correct.",
				retryable: false,
				cause: refusalCause("Azure Blob Storage", status, code),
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
					summary: `${snapshotEndpointOrigin(this.authState.endpoint)} answered HTTP ${status} while ${doing}`,
					hint: "This is usually a temporary Azure Storage error.",
					retryable: true,
					cause: error,
				}),
				retryAfter,
			);
		}
		const errName = (error as Error | undefined)?.name ?? "";
		if (
			errName.includes("Credential") ||
			errName.includes("Authentication") ||
			rawMsg.includes("DefaultAzureCredential") ||
			rawMsg.includes("ChainedTokenCredential") ||
			rawMsg.includes("CredentialUnavailableError") ||
			rawMsg.includes("ManagedIdentityCredential") ||
			rawMsg.includes("EnvironmentCredential")
		) {
			return new SnapshotStoreError({
				code: "credentials-missing",
				storageUrl: this.url,
				key,
				operation,
				summary: `No usable Azure credentials found for ${this.url}`,
				hint: `Run \`az login\`, verify Managed Identity / AZURE_CLIENT_ID / Workload Identity, or set AZURE_TENANT_ID + AZURE_CLIENT_ID + AZURE_CLIENT_SECRET${this.imdsNoProxySuffix()}. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
				retryable: false,
				cause: error,
			});
		}
		const networkTransient = isTransientNetworkError(error);
		return new SnapshotStoreError({
			code: "unreachable",
			storageUrl: this.url,
			key,
			operation,
			statusCode: status,
			summary: `Couldn't reach ${snapshotEndpointOrigin(this.authState.endpoint)} while ${describeSnapshotStorageOperation(operation)} ${targetDesc}: ${rawMsg}`,
			hint: "Check that the endpoint is right and reachable from this machine, including proxy settings and the storage account's network rules.",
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
		const blobName = this.fullBlobName(key);
		const contentType = options.contentType ?? "application/octet-stream";

		// HEAD first on content-addressed keys so existing valid objects are deduped
		// without re-uploading large payloads.
		if (sha256FromDataObjectKey(key) === expectedSha256) {
			const existing = await this.headRaw(key, options.signal);
			if (existing !== undefined) {
				return this.verifyOrRepairExistingAfterConflict(
					key,
					blobName,
					source,
					expectedSha256,
					options.size,
					contentType,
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
			try {
				return await this.putSingleShotVerified(
					key,
					blobName,
					bytes,
					expectedSha256,
					expectedMd5Base64,
					contentType,
					{ ifNoneMatch: "*" },
					true,
					options.signal,
				);
			} catch (error) {
				if (error instanceof SnapshotStoreError && error.code === "precondition-failed") {
					return this.verifyOrRepairExistingAfterConflict(
						key,
						blobName,
						bytes,
						expectedSha256,
						options.size,
						contentType,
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
				blobName,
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
					blobName,
					source,
					expectedSha256,
					options.size,
					contentType,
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
		const blobName = this.fullBlobName(key);
		const contentType = options.contentType ?? "application/octet-stream";
		const condition = options.ifMatchEtag !== undefined ? { ifMatch: options.ifMatchEtag } : { ifNoneMatch: "*" };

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
				blobName,
				bytes,
				expectedSha256,
				md5Base64Bytes(bytes),
				contentType,
				condition,
				false,
				options.signal,
			);
		}
		return this.putMultipartVerified(
			key,
			blobName,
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
		blobName: string,
		bytes: Uint8Array,
		expectedSha256: string,
		expectedMd5Base64: string,
		contentType: string,
		conditions: { readonly ifNoneMatch?: string; readonly ifMatch?: string },
		allowRepair: boolean,
		signal?: AbortSignal,
	): Promise<SnapshotPutIfAbsentResult> {
		const headers: Record<string, string> = {
			"x-ms-blob-type": "BlockBlob",
			"content-type": contentType,
			"content-md5": expectedMd5Base64,
			"x-ms-meta-sha256": expectedSha256,
			...(conditions.ifNoneMatch !== undefined ? { "if-none-match": conditions.ifNoneMatch } : {}),
			...(conditions.ifMatch !== undefined ? { "if-match": conditions.ifMatch } : {}),
		};
		const res = await this.sendAzureRequest("putIfAbsent", key, "PUT", this.blobUrl(blobName), {
			headers,
			body: bytes,
			signal,
		});
		const putEtag = res.headers.get("etag") ?? undefined;
		const putLastModified = parseHttpDate(res.headers.get("last-modified") ?? undefined);
		const putDate = parseHttpDate(res.headers.get("date") ?? undefined) ?? this.lastResponseDate;

		const raw = await this.headRaw(key, signal);
		const verified = await this.verifyPostFinalize(
			key,
			raw,
			bytes.byteLength,
			expectedSha256,
			expectedMd5Base64,
			putEtag,
			true, // Single-shot Put Blob validates Content-MD5 server-side!
			signal,
		);
		if (!verified.ok) {
			if (allowRepair && raw?.etag !== undefined && sha256FromDataObjectKey(key) === expectedSha256) {
				try {
					return await this.putSingleShotVerified(
						key,
						blobName,
						bytes,
						expectedSha256,
						expectedMd5Base64,
						contentType,
						{ ifMatch: raw.etag },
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
				summary: `Post-finalize verification failed for Azure object "${key}": ${verified.reason}`,
				hint: "The stored object size or checksum did not match the uploaded payload.",
				retryable: false,
			});
		}

		const finalEtag = raw?.etag ?? putEtag;
		await this.verifiedMemo.record(key, expectedSha256, bytes.byteLength, finalEtag);
		return {
			created: true,
			bytes: bytes.byteLength,
			etag: finalEtag,
			lastModified: raw?.lastModified ?? putLastModified,
			storeNow: raw?.storeNow ?? putDate,
		};
	}

	/**
	 * Single-shot Put Blob fallback that supports both Uint8Array and streaming `{ filePath }`
	 * sources up to Azure's 5000 MiB single Put Blob limit without buffering gigabytes in RAM.
	 * A single Put Blob atomically clears any leftover uncommitted block list on the blob path
	 * even under `sp=rcw` SAS credentials with zero delete permission.
	 */
	private async putSingleShotFromSourceVerified(
		key: string,
		blobName: string,
		source: SnapshotByteSource,
		expectedSha256: string,
		expectedSize: number,
		contentType: string,
		conditions: { readonly ifNoneMatch?: string; readonly ifMatch?: string },
		allowRepair: boolean,
		signal?: AbortSignal,
	): Promise<SnapshotPutIfAbsentResult> {
		if (source instanceof Uint8Array || !("filePath" in source)) {
			const bytes =
				source instanceof Uint8Array
					? source
					: await readByteSourceToBuffer(source, expectedSize, this.url, key, signal);
			const actualSha = sha256Bytes(bytes);
			if (bytes.byteLength !== expectedSize || actualSha !== expectedSha256) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "putIfAbsent",
					summary: `SHA-256 mismatch uploading "${key}": expected ${expectedSize} bytes (${expectedSha256}), got ${bytes.byteLength} bytes (${actualSha})`,
					hint: "The payload changed before upload; aborting write.",
					retryable: false,
				});
			}
			return this.putSingleShotVerified(
				key,
				blobName,
				bytes,
				expectedSha256,
				md5Base64Bytes(bytes),
				contentType,
				conditions,
				allowRepair,
				signal,
			);
		}

		// Stream file once to verify size + SHA-256 + MD5 before opening streaming Put Blob.
		const sha = createHash("sha256");
		const md5 = createHash("md5");
		let total = 0;
		for await (const chunk of iterateSourceChunks(source, 1024 * 1024, signal)) {
			sha.update(chunk.data);
			md5.update(chunk.data);
			total += chunk.data.byteLength;
		}
		const actualSha = sha.digest("hex");
		if (total !== expectedSize || actualSha !== expectedSha256) {
			throw new SnapshotStoreError({
				code: "corrupt",
				storageUrl: this.url,
				key,
				operation: "putIfAbsent",
				summary: `Integrity mismatch uploading "${key}": expected ${expectedSize} bytes (${expectedSha256}), got ${total} bytes (${actualSha})`,
				hint: "The source file changed before single Put Blob fallback.",
				retryable: false,
			});
		}
		const expectedMd5Base64 = md5.digest("base64");
		const headers: Record<string, string> = {
			"x-ms-blob-type": "BlockBlob",
			"content-type": contentType,
			"content-md5": expectedMd5Base64,
			"x-ms-meta-sha256": expectedSha256,
			...(conditions.ifNoneMatch !== undefined ? { "if-none-match": conditions.ifNoneMatch } : {}),
			...(conditions.ifMatch !== undefined ? { "if-match": conditions.ifMatch } : {}),
		};
		const res = await this.sendAzureRequest("putIfAbsent", key, "PUT", this.blobUrl(blobName), {
			headers,
			contentLength: expectedSize,
			bodyFactory: () => Readable.toWeb(createReadStream(source.filePath)) as unknown as RequestInit["body"],
			signal,
		});
		const putEtag = res.headers.get("etag") ?? undefined;
		const putLastModified = parseHttpDate(res.headers.get("last-modified") ?? undefined);
		const putDate = parseHttpDate(res.headers.get("date") ?? undefined) ?? this.lastResponseDate;

		const raw = await this.headRaw(key, signal);
		const verified = await this.verifyPostFinalize(
			key,
			raw,
			expectedSize,
			expectedSha256,
			expectedMd5Base64,
			putEtag,
			true,
			signal,
		);
		if (!verified.ok) {
			if (allowRepair && raw?.etag !== undefined && sha256FromDataObjectKey(key) === expectedSha256) {
				try {
					return await this.putSingleShotFromSourceVerified(
						key,
						blobName,
						source,
						expectedSha256,
						expectedSize,
						contentType,
						{ ifMatch: raw.etag },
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
				summary: `Post-finalize verification failed for Azure object "${key}": ${verified.reason}`,
				hint: "The stored object size or checksum did not match the uploaded payload.",
				retryable: false,
			});
		}

		const finalEtag = raw?.etag ?? putEtag;
		await this.verifiedMemo.record(key, expectedSha256, expectedSize, finalEtag);
		return {
			created: true,
			bytes: expectedSize,
			etag: finalEtag,
			lastModified: raw?.lastModified ?? putLastModified,
			storeNow: raw?.storeNow ?? putDate,
		};
	}

	private effectivePartBytes(totalSize: number): number {
		return computeAdaptivePartBytes(totalSize, this.tuning.multipartPartBytes, this.hasExplicitPartBytes, {
			minPartBytes: 1,
			maxPartBytes: AZURE_MAX_BLOCK_BYTES,
			maxPartCount: AZURE_MAX_BLOCK_COUNT,
		});
	}

	private async putMultipartVerified(
		key: string,
		blobName: string,
		source: SnapshotByteSource,
		expectedSha256: string,
		expectedSize: number,
		contentType: string,
		conditions: { readonly ifNoneMatch?: string; readonly ifMatch?: string },
		allowRepair: boolean,
		signal?: AbortSignal,
	): Promise<SnapshotPutIfAbsentResult> {
		// Never reuse uncommitted blocks from other sessions (no getBlockList call).
		// Every block uses a fixed-length content-bound ID (`at-<part8>-<md5hex32>`) and
		// server-validated transactional Content-MD5 on Put Block, staged with bounded parallelism.
		const stagedThisSession = new Set<string>();
		const blockIds: string[] = [];
		const shaHash = createHash("sha256");
		const wholeMd5 = createHash("md5");
		let totalBytes = 0;

		const partBytes = this.effectivePartBytes(expectedSize);
		const maxInFlight = boundedTransferConcurrency(
			this.tuning.multipartConcurrency ?? DEFAULT_MULTIPART_CONCURRENCY,
			partBytes,
		);
		const uploadAbort = new AbortController();
		const onCallerAbort = () => uploadAbort.abort(signal?.reason ?? new Error("Operation aborted"));
		signal?.addEventListener("abort", onCallerAbort, { once: true });
		const inFlight = new Set<Promise<void>>();
		let firstStageError: unknown;
		let hasStageError = false;

		try {
			for await (const chunk of iterateSourceChunks(source, partBytes, uploadAbort.signal)) {
				if (hasStageError) break;
				shaHash.update(chunk.data);
				wholeMd5.update(chunk.data);
				totalBytes += chunk.data.byteLength;
				const chunkMd5Hex = Buffer.from(chunk.md5Bytes).toString("hex");
				const blockId = encodeContentBoundBlockId(chunk.partNumber, chunkMd5Hex);
				blockIds.push(blockId);

				if (stagedThisSession.has(blockId)) {
					continue;
				}
				stagedThisSession.add(blockId);

				while (inFlight.size >= maxInFlight && !hasStageError) {
					await Promise.race(inFlight);
				}
				if (hasStageError) break;

				const chunkData = chunk.data;
				const chunkMd5Base64 = chunk.md5Base64;
				const task = (async () => {
					try {
						await this.sendAzureRequest(
							"stageBlock",
							key,
							"PUT",
							this.blobUrl(blobName, { comp: "block", blockid: blockId }),
							{
								headers: {
									"content-md5": chunkMd5Base64,
									"content-type": "application/octet-stream",
								},
								body: chunkData,
								signal: uploadAbort.signal,
							},
						);
					} catch (err) {
						stagedThisSession.delete(blockId);
						if (!hasStageError) {
							hasStageError = true;
							firstStageError = err;
							uploadAbort.abort(err);
						}
					}
				})();
				inFlight.add(task);
				void task.finally(() => {
					inFlight.delete(task);
				});
			}
			await Promise.allSettled([...inFlight]);
		} finally {
			signal?.removeEventListener("abort", onCallerAbort);
		}

		if (hasStageError) {
			if (isAzureIncompatibleBlockListError(firstStageError)) {
				// Leftover uncommitted blocks with a different block ID length reject Put Block
				// with HTTP 400 InvalidBlobOrBlock. Fall back to a single Put Blob up to Azure's
				// 5000 MiB limit (atomically clearing the uncommitted list without DELETE); above
				// that limit or for non-replayable streams, report an accurate error and hint.
				if (expectedSize <= AZURE_SINGLE_PUT_MAX_BYTES && isReplayableByteSource(source)) {
					// Azure returns 409 BlobAlreadyExists for `Put Blob` with `If-None-Match: *` when
					// an uncommitted-only blob placeholder exists (even though HEAD returns 404). For
					// content-addressed CAS keys, verify no committed blob exists yet and issue a
					// single Put Blob without `If-None-Match: *` so Azure atomically clears the stale
					// uncommitted block list under `sp=rcw` SAS (zero DELETE calls).
					let fallbackConditions = conditions;
					if (conditions.ifNoneMatch === "*" && sha256FromDataObjectKey(key) === expectedSha256) {
						const committed = await this.headRaw(key, signal);
						if (committed !== undefined) {
							throw new SnapshotStoreError({
								code: "precondition-failed",
								storageUrl: this.url,
								key,
								operation: "putIfAbsent",
								statusCode: 409,
								summary: `Azure blob "${key}" was committed concurrently during uncommitted-block fallback`,
								hint: "Verifying existing committed blob.",
								retryable: false,
							});
						}
						fallbackConditions = {};
					}
					return await this.putSingleShotFromSourceVerified(
						key,
						blobName,
						source,
						expectedSha256,
						expectedSize,
						contentType,
						fallbackConditions,
						allowRepair,
						signal,
					);
				}
				const reason =
					expectedSize > AZURE_SINGLE_PUT_MAX_BYTES
						? `object size (${expectedSize} bytes) exceeds Azure's 5000 MiB single Put Blob fallback limit`
						: "source stream is not replayable for single Put Blob fallback";
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "stageBlock",
					statusCode: 400,
					summary: `Azure blob "${key}" has leftover uncommitted blocks with an incompatible block ID length and cannot fall back to single Put Blob (${reason})`,
					hint: "Wait for Azure to expire uncommitted blocks (up to 7 days), or delete the uncommitted blob with a credential that grants delete permission.",
					retryable: false,
					cause: firstStageError,
				});
			}
			throw firstStageError;
		}

		const actualSha = shaHash.digest("hex");
		if (totalBytes !== expectedSize || actualSha !== expectedSha256) {
			// Uncommitted Azure blocks expire automatically in 7 days with zero delete call required.
			throw new SnapshotStoreError({
				code: "corrupt",
				storageUrl: this.url,
				key,
				operation: "putIfAbsent",
				summary: `Integrity mismatch after staging blocks for "${key}": expected ${expectedSize} bytes (${expectedSha256}), read ${totalBytes} bytes (${actualSha})`,
				hint: "The source changed while staging blocks; uncommitted blocks were not committed.",
				retryable: false,
			});
		}

		const expectedMd5Base64 = wholeMd5.digest("base64");
		const xmlBody = `<?xml version="1.0" encoding="utf-8"?><BlockList>${blockIds.map((id) => `<Latest>${id}</Latest>`).join("")}</BlockList>`;
		const commitRes = await this.sendAzureRequest(
			"commitBlockList",
			key,
			"PUT",
			this.blobUrl(blobName, { comp: "blocklist" }),
			{
				headers: {
					"content-type": "application/xml",
					"x-ms-blob-content-type": contentType,
					"x-ms-blob-content-md5": expectedMd5Base64,
					"x-ms-meta-sha256": expectedSha256,
					...(conditions.ifNoneMatch !== undefined ? { "if-none-match": conditions.ifNoneMatch } : {}),
					...(conditions.ifMatch !== undefined ? { "if-match": conditions.ifMatch } : {}),
				},
				body: xmlBody,
				signal,
			},
		);
		const commitEtag = commitRes.headers.get("etag") ?? undefined;
		const commitLastModified = parseHttpDate(commitRes.headers.get("last-modified") ?? undefined);
		const commitDate = parseHttpDate(commitRes.headers.get("date") ?? undefined) ?? this.lastResponseDate;

		const raw = await this.headRaw(key, signal);
		// Every committed block was staged & server-MD5-validated in THIS session with content-bound IDs;
		// if HEAD matches our commit ETag + size + sha256 metadata, the blob is proven intact; otherwise
		// fall back to full streaming SHA-256 read-back verification.
		const allBlocksProvenThisSession = blockIds.every((id) => stagedThisSession.has(id));
		const verified = await this.verifyPostFinalize(
			key,
			raw,
			totalBytes,
			expectedSha256,
			expectedMd5Base64,
			commitEtag,
			allBlocksProvenThisSession,
			signal,
		);
		if (!verified.ok) {
			if (
				allowRepair &&
				raw?.etag !== undefined &&
				isReplayableByteSource(source) &&
				sha256FromDataObjectKey(key) === expectedSha256
			) {
				try {
					return await this.putMultipartVerified(
						key,
						blobName,
						source,
						expectedSha256,
						expectedSize,
						contentType,
						{ ifMatch: raw.etag },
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
				summary: `Post-finalize verification failed for Azure object "${key}": ${verified.reason}`,
				hint: "The committed block blob size or content did not match the uploaded payload.",
				retryable: false,
			});
		}

		const finalEtag = raw?.etag ?? commitEtag;
		await this.verifiedMemo.record(key, expectedSha256, totalBytes, finalEtag);
		return {
			created: true,
			bytes: totalBytes,
			etag: finalEtag,
			lastModified: raw?.lastModified ?? commitLastModified,
			storeNow: raw?.storeNow ?? commitDate,
		};
	}

	private async verifyPostFinalize(
		key: string,
		raw: AzureRawObjectMeta | undefined,
		expectedSize: number,
		expectedSha256: string,
		expectedMd5Base64: string,
		expectedCommittedEtag: string | undefined,
		provenByServerMd5ThisSession: boolean,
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
		if (raw.contentMd5Base64 !== undefined && raw.contentMd5Base64 !== expectedMd5Base64) {
			return {
				ok: false,
				reason: `Content-MD5 mismatch (stored ${raw.contentMd5Base64}, expected ${expectedMd5Base64})`,
			};
		}
		// If we staged & server-MD5-validated every byte in this session AND HEAD confirms the exact
		// ETag returned by our commit + exact size + metadata, we don't need a redundant download.
		// Otherwise perform full streaming SHA-256 read-back verification!
		if (
			provenByServerMd5ThisSession &&
			expectedCommittedEtag !== undefined &&
			raw.etag === expectedCommittedEtag &&
			raw.metadataSha256 === expectedSha256
		) {
			return { ok: true };
		}
		return this.verifyExistingBytesStreaming(key, expectedSize, expectedSha256, signal);
	}

	/** Streams the blob through SHA-256 without buffering multi-GB payloads in memory. */
	private async verifyExistingBytesStreaming(
		key: string,
		expectedSize: number,
		expectedSha256: string,
		signal?: AbortSignal,
	): Promise<{ readonly ok: true; readonly etag?: string } | { readonly ok: false; readonly reason: string }> {
		const blobName = this.fullBlobName(key);
		try {
			const { etag, result } = await this.sendAzureRequestWithBody(
				"get",
				key,
				"GET",
				this.blobUrl(blobName),
				async (res, reqSignal) => ({
					etag: res.headers.get("etag") ?? undefined,
					result: await verifyWebStreamSha256(res.body, expectedSize, expectedSha256, this.url, key, reqSignal),
				}),
				{ signal },
			);
			if (result.ok) {
				await this.verifiedMemo.record(key, expectedSha256, expectedSize, etag);
				return { ok: true, etag };
			}
			return result;
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "not-found") {
				return { ok: false, reason: "object disappeared before read-back verification" };
			}
			throw error;
		}
	}

	private async verifyOrRepairExistingAfterConflict(
		key: string,
		blobName: string,
		source: SnapshotByteSource,
		expectedSha256: string,
		expectedSize: number,
		contentType: string,
		knownRaw: AzureRawObjectMeta | undefined,
		signal?: AbortSignal,
	): Promise<SnapshotPutIfAbsentResult> {
		const raw = knownRaw ?? (await this.headRaw(key, signal));
		if (raw === undefined) {
			throw new SnapshotStoreError({
				code: "precondition-failed",
				storageUrl: this.url,
				key,
				operation: "putIfAbsent",
				summary: `Object "${key}" conflicted on create but disappeared before verification`,
				hint: "Retry the upload.",
				retryable: true,
			});
		}

		// Never trust Azure's declared Content-MD5 header alone on a pre-existing blob.
		// Check the local verified-object memo keyed by (key, sha256, size, ETag) first; any
		// overwrite changes ETag, so a mismatch or missing memo falls back to full streaming
		// SHA-256 read-back verification.
		let verified: { readonly ok: true } | { readonly ok: false; readonly reason: string };
		if (raw.size !== expectedSize) {
			verified = { ok: false, reason: `size mismatch (stored ${raw.size}, expected ${expectedSize})` };
		} else if (raw.metadataSha256 !== undefined && raw.metadataSha256 !== expectedSha256) {
			verified = {
				ok: false,
				reason: `metadata sha256 mismatch (stored ${raw.metadataSha256}, expected ${expectedSha256})`,
			};
		} else if (await this.verifiedMemo.has(key, expectedSha256, expectedSize, raw.etag)) {
			verified = { ok: true };
		} else {
			verified = await this.verifyExistingBytesStreaming(key, expectedSize, expectedSha256, signal);
		}

		if (verified.ok) {
			return {
				created: false,
				bytes: raw.size,
				etag: raw.etag,
				lastModified: raw.lastModified,
				storeNow: raw.storeNow,
			};
		}

		// Never trust a corrupt existing CAS object! Repair via conditional If-Match overwrite
		// (works under sp=rcw SAS with ZERO DELETE calls!).
		if (sha256FromDataObjectKey(key) === expectedSha256 && raw.etag !== undefined && isReplayableByteSource(source)) {
			try {
				if (expectedSize <= this.tuning.multipartThresholdBytes) {
					const bytes =
						source instanceof Uint8Array
							? source
							: await readByteSourceToBuffer(source, expectedSize, this.url, key, signal);
					return await this.putSingleShotVerified(
						key,
						blobName,
						bytes,
						expectedSha256,
						md5Base64Bytes(bytes),
						contentType,
						{ ifMatch: raw.etag },
						false,
						signal,
					);
				}
				return await this.putMultipartVerified(
					key,
					blobName,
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
					if (reRaw !== undefined && reRaw.size === expectedSize) {
						const reCheck = await this.verifyExistingBytesStreaming(key, expectedSize, expectedSha256, signal);
						if (reCheck.ok) {
							return {
								created: false,
								bytes: reRaw.size,
								etag: reRaw.etag,
								lastModified: reRaw.lastModified,
								storeNow: reRaw.storeNow,
							};
						}
					}
				}
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "putIfAbsent",
					summary: `Existing Azure object "${key}" is corrupt (${verified.reason}) and conditional overwrite repair failed`,
					hint: "Ensure the credential grants write (w) permission on this prefix or run garbage collection.",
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
			summary: `Existing Azure object "${key}" failed integrity verification (${verified.reason})`,
			hint: "Refusing to dedupe or overwrite a mismatched immutable snapshot object.",
			retryable: false,
		});
	}

	private async headRaw(key: string, signal?: AbortSignal): Promise<AzureRawObjectMeta | undefined> {
		const blobName = this.fullBlobName(key);
		try {
			const res = await this.sendAzureRequest("head", key, "HEAD", this.blobUrl(blobName), { signal }).catch(
				(error: unknown) => this.explainHeadRefusal(key, blobName, error, signal),
			);
			return {
				size: Number(res.headers.get("content-length") ?? 0),
				reportedSize: reportedByteCount(res.headers.get("content-length")),
				lastModified: parseHttpDate(res.headers.get("last-modified") ?? undefined) ?? new Date(0),
				etag: res.headers.get("etag") ?? undefined,
				metadataSha256: res.headers.get("x-ms-meta-sha256") ?? undefined,
				contentMd5Base64: res.headers.get("content-md5") ?? undefined,
				storeNow: parseHttpDate(res.headers.get("date") ?? undefined) ?? this.lastResponseDate,
			};
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "not-found") return undefined;
			throw error;
		}
	}

	/**
	 * A refused HEAD answer has no body, so an `AuthenticationFailed` refusal, or one with no code, can't say whether a
	 * SAS was tampered with, expired, or lacks a permission. One ranged GET of the same blob, sent once and with its body
	 * released, gets the answer with its body; its error replaces the HEAD's only when it names a credential or storage
	 * cause or this machine's clock, and the caller's cancellation stands. A refusal Azure already named, such as the firewall's
	 * `AuthorizationFailure`, is never probed.
	 */
	private async explainHeadRefusal(
		key: string,
		blobName: string,
		error: unknown,
		signal?: AbortSignal,
	): Promise<never> {
		if (!(error instanceof SnapshotStoreError) || error.statusCode !== 403 || error.code !== "access-denied")
			throw error;
		const headCode = (error.cause as { readonly errorCode?: unknown } | undefined)?.errorCode;
		if (headCode !== undefined && headCode !== "" && headCode !== "AuthenticationFailed") throw error;
		try {
			await this.sendAzureRequestWithBody(
				"head",
				key,
				"GET",
				this.blobUrl(blobName),
				async (res) => {
					await res.body?.cancel().catch(() => {});
				},
				{ headers: { "x-ms-range": "bytes=0-0" }, signal, singleAttempt: true },
			);
		} catch (explained) {
			if (
				explained instanceof SnapshotStoreError &&
				(HEAD_REFUSAL_EXPLAINED_CODES.has(explained.code) || isClockSkewError(explained))
			)
				throw explained;
		}
		throw error;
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
			storeNow: raw.storeNow,
		};
	}

	async get(key: string, options?: SnapshotGetOptions): Promise<Uint8Array | undefined> {
		assertObjectSize(options?.sizeBytes, this.url, key);
		const blobName = this.fullBlobName(key);
		const expectedSha256 =
			options?.range !== undefined
				? undefined
				: options?.expectedSha256 === null
					? undefined
					: (options?.expectedSha256 ?? sha256FromDataObjectKey(key));
		const rangeHeader =
			options?.range === undefined ? undefined : `bytes=${options.range.start}-${options.range.endInclusive}`;

		try {
			const { bytes, etag } = await this.sendAzureRequestWithBody(
				"get",
				key,
				"GET",
				this.blobUrl(blobName),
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
					return { bytes, etag: res.headers.get("etag") ?? undefined };
				},
				{
					headers: rangeHeader ? { "x-ms-range": rangeHeader, range: rangeHeader } : undefined,
					signal: options?.signal,
				},
			);
			if (expectedSha256 !== undefined) {
				await this.verifiedMemo.record(key, expectedSha256, bytes.byteLength, etag);
			}
			if (options?.range === undefined) options?.onVersion?.({ etag });
			return bytes;
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "not-found") return undefined;
			throw error;
		}
	}

	async getToFile(key: string, destPath: string, options?: SnapshotGetToFileOptions): Promise<boolean> {
		assertObjectSize(options?.sizeBytes, this.url, key);
		const blobName = this.fullBlobName(key);
		const expectedSha256 =
			options?.expectedSha256 === null ? undefined : (options?.expectedSha256 ?? sha256FromDataObjectKey(key));
		const concurrency = this.tuning.multipartConcurrency ?? DEFAULT_MULTIPART_CONCURRENCY;
		// An object whose size the caller knows and that one GET reads whole skips the HEAD: the GET's own size check
		// holds it to that size, and every HEAD costs a request and, since undici closes the connection after one, a
		// new connection for the next request.
		let raw: AzureRawObjectMeta | undefined;
		if (!readsWholeInOneGet(options?.sizeBytes, this.tuning.multipartThresholdBytes, concurrency)) {
			raw = await this.headRaw(key, options?.signal);
			if (raw === undefined) return false;
			assertReportedSize(raw.reportedSize, this.url, key);
			if (options?.sizeBytes !== undefined && raw.size !== options.sizeBytes) {
				throw objectSizeMismatch(this.url, key, options.sizeBytes, raw.size);
			}
		}

		if (raw !== undefined && raw.size > this.tuning.multipartThresholdBytes && concurrency > 1) {
			const rangeBytes = this.effectivePartBytes(raw.size);
			if (raw.size > rangeBytes) {
				// Unpinned ranges can come from a newer version than the HEAD saw (a re-stamp, or a repair of a bad copy):
				// the downloaded file is verified either way, but the HEAD's ETag is remembered as verified only when every
				// range came from that same version.
				let rangesFromHeadVersion = raw.etag !== undefined;
				const noteRangeEtag = (etag: string | null): void => {
					if (etag !== raw.etag) rangesFromHeadVersion = false;
				};
				try {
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
						fetchRange: (start, endInclusive, reqSignal) => {
							const rangeHeader = `bytes=${start}-${endInclusive}`;
							// With an expected SHA-256 the finished file is checked byte for byte, so the ranges need not
							// pin the ETag: a save re-stamping this object's metadata changes it while the bytes stay.
							return this.sendAzureRequestWithBody(
								"getToFile",
								key,
								"GET",
								this.blobUrl(blobName),
								async (res, bodySignal) => {
									noteRangeEtag(res.headers.get("etag"));
									return readRangePart(res, { start, endInclusive }, raw.size, this.url, key, bodySignal);
								},
								{
									headers: {
										"x-ms-range": rangeHeader,
										range: rangeHeader,
										...(raw.etag !== undefined && expectedSha256 === undefined
											? { "if-match": raw.etag }
											: {}),
									},
									signal: reqSignal,
								},
							);
						},
					});
					if (expectedSha256 !== undefined && rangesFromHeadVersion) {
						await this.verifiedMemo.record(key, expectedSha256, bytes, raw.etag);
					}
					return true;
				} catch (error) {
					if (error instanceof SnapshotStoreError && error.code === "not-found") return false;
					if (!(error instanceof RangeDownloadUnsupportedError)) throw error;
				}
			}
		}

		try {
			const { written, etag } = await this.sendAzureRequestWithBody(
				"getToFile",
				key,
				"GET",
				this.blobUrl(blobName),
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
						etag: res.headers.get("etag") ?? undefined,
					};
				},
				{ signal: options?.signal },
			);
			if (expectedSha256 !== undefined) {
				await this.verifiedMemo.record(key, expectedSha256, written.bytes, etag);
			}
			return true;
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "not-found") return false;
			throw error;
		}
	}

	async listPage(prefix: string, options?: SnapshotListOptions): Promise<SnapshotListPage> {
		const fullPref = this.fullPrefix(prefix);
		const pageSize = Math.max(1, Math.min(options?.pageSize ?? DEFAULT_PAGE_SIZE, 5000));
		const query: Record<string, string> = {
			restype: "container",
			comp: "list",
			include: "metadata",
			maxresults: String(pageSize),
			...(fullPref ? { prefix: fullPref } : {}),
			...(options?.cursor ? { marker: options.cursor } : {}),
		};
		const res = await this.sendAzureTextRequest("list", undefined, "GET", this.containerUrl(query), {
			signal: options?.signal,
		});
		const storeNow = parseHttpDate(res.headers.get("date") ?? undefined) ?? this.lastResponseDate;
		const xml = res.text;
		const objects: SnapshotObjectMeta[] = [];

		for (const match of xml.matchAll(/<Blob>([\s\S]*?)<\/Blob>/gu)) {
			const block = match[1]!;
			const name = extractXmlTag(block, "Name");
			if (!name) continue;
			const relKey = this.stripPrefix(name);
			if (relKey === undefined || relKey === PROBE_KEY) continue;
			const propsBlock = extractXmlTag(block, "Properties") ?? block;
			const metaBlock = extractXmlTag(block, "Metadata") ?? "";
			const size = Number(extractXmlTag(propsBlock, "Content-Length") ?? 0);
			const lmRaw = extractXmlTag(propsBlock, "Last-Modified");
			const etag = extractXmlTag(propsBlock, "Etag");
			const metaSha = extractXmlTag(metaBlock, "sha256");
			objects.push({
				key: relKey,
				size,
				lastModified: parseHttpDate(lmRaw) ?? new Date(0),
				etag,
				sha256: metaSha ?? sha256FromDataObjectKey(relKey),
				storeNow,
			});
		}

		const nextMarker = extractXmlTag(xml, "NextMarker");
		return {
			objects,
			nextCursor: nextMarker && nextMarker.length > 0 ? nextMarker : undefined,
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
				const blobName = this.fullBlobName(current.key);
				const headers: Record<string, string> = {
					...(current.ifMatchEtag !== undefined ? { "if-match": current.ifMatchEtag } : {}),
					...(current.ifUnmodifiedSince !== undefined
						? { "if-unmodified-since": current.ifUnmodifiedSince.toUTCString() }
						: {}),
				};
				try {
					await this.sendAzureRequest("delete", current.key, "DELETE", this.blobUrl(blobName), {
						headers,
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

		await Promise.all(Array.from({ length: Math.min(AZURE_DELETE_CONCURRENCY, items.length) }, () => worker()));
		return { deleted, skippedPrecondition, failed };
	}

	async touch(key: string, options?: SnapshotTouchOptions): Promise<boolean> {
		const blobName = this.fullBlobName(key);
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
		const headers: Record<string, string> = {
			...(raw.metadataSha256 !== undefined ? { "x-ms-meta-sha256": raw.metadataSha256 } : {}),
			...(options?.expectedSha256 !== undefined ? { "x-ms-meta-sha256": options.expectedSha256 } : {}),
			"x-ms-meta-touched_at": new Date().toISOString(),
			...(raw.etag !== undefined ? { "if-match": raw.etag } : {}),
		};
		const shaForMemo = options?.expectedSha256 ?? raw.metadataSha256 ?? sha256FromDataObjectKey(key);
		try {
			const touchRes = await this.sendAzureRequest(
				"touch",
				key,
				"PUT",
				this.blobUrl(blobName, { comp: "metadata" }),
				{
					headers,
					signal: options?.signal,
				},
			);
			if (shaForMemo !== undefined && raw.etag !== undefined) {
				await this.verifiedMemo.rotateToken(
					key,
					shaForMemo,
					raw.size,
					raw.etag,
					touchRes.headers.get("etag") ?? undefined,
				);
			}
			return true;
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "not-found") return false;
			if (error instanceof SnapshotStoreError && error.code === "precondition-failed" && raw.etag !== undefined) {
				// Concurrent writer/touch rotated the ETag; retry metadata update unconditionally without rotating memo.
				const retryHeaders: Record<string, string> = { ...headers };
				delete retryHeaders["if-match"];
				try {
					await this.sendAzureRequest("touch", key, "PUT", this.blobUrl(blobName, { comp: "metadata" }), {
						headers: retryHeaders,
						signal: options?.signal,
					});
					return true;
				} catch (retryErr) {
					if (retryErr instanceof SnapshotStoreError && retryErr.code === "not-found") return false;
					throw retryErr;
				}
			}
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
		const blobName = this.fullBlobName(key);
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
					summary: "Azure compareAndSwapHead requires expectedEtag when advancing an existing chain head",
					hint: "Pass the ETag returned by getHead().",
					retryable: false,
				});
			}
		}

		const payload = new TextEncoder().encode(`${JSON.stringify(nextHead)}\n`);
		const headers: Record<string, string> = {
			"x-ms-blob-type": "BlockBlob",
			"content-type": "application/json",
			"content-md5": md5Base64Bytes(payload),
			...(options.expectedHeadGeneration === 0 ? { "if-none-match": "*" } : { "if-match": options.expectedEtag! }),
		};

		try {
			const res = await this.sendAzureRequest("compareAndSwapHead", key, "PUT", this.blobUrl(blobName), {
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

	/** Overwrites one fixed probe object under the prefix using only write (`w`) permission (`sp=rcw` safe). */
	async writeProbe(payload: Uint8Array, signal?: AbortSignal): Promise<void> {
		const blobName = this.fullBlobName(PROBE_KEY);
		await this.sendAzureRequest("writeProbe", PROBE_KEY, "PUT", this.blobUrl(blobName), {
			headers: {
				"x-ms-blob-type": "BlockBlob",
				"content-type": "application/octet-stream",
				"content-md5": md5Base64Bytes(payload),
			},
			body: payload,
			signal,
		});
	}

	async close(): Promise<void> {
		// Plain HTTP client holds no persistent resources requiring teardown.
	}
}
