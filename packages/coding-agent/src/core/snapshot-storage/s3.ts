/**
 * Zero-SDK plain-HTTP Amazon S3 and S3-compatible (MinIO, Cloudflare R2, Backblaze B2) adapter
 * for SnapshotObjectStore, using native `node:crypto` AWS SigV4 signing.
 *
 * Authentication:
 * - Host `aws-session` credential: signs with STS session credentials via native SigV4 (ZERO SDKs).
 * - Host `aws-presigned` credential: executes presigned PUT/GET/HEAD via plain HTTP (object uploads,
 *   reads, conditional chain head writes, and same-key copies for `touch`) with streaming
 *   `{ filePath }` uploads, `x-amz-checksum-sha256`, post-finalize verification, retry + expiry
 *   refresh, and an explicit 5 GiB single-PUT limit check. Listing and deleting need SigV4 credentials.
 * - Direct env credentials (`AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY`): signs natively with
 *   SigV4 (ZERO SDKs — works out of the box for MinIO, R2, B2, and AWS env vars).
 * - Ambient AWS credential chain (profiles, SSO, IRSA, ECS, EC2 IMDSv2): lazily loads optional
 *   `@aws-sdk/credential-providers` (`fromNodeProviderChain`) from `node_modules` or
 *   `<agentDir>/npm` (`atomic install npm:@aws-sdk/credential-providers@3.1184.0`).
 *
 * Integrity guarantees:
 * - Detects SSE-KMS / DSSE-KMS / SSE-C from response headers (`x-amz-server-side-encryption`,
 *   `x-amz-server-side-encryption-customer-algorithm`), never solely from config `kmsKeyId`. Sends
 *   `x-amz-checksum-sha256` where supported and falls back to streaming SHA-256 read-back whenever
 *   the ETag is opaque/non-MD5.
 * - HEAD-first on content-addressed keys avoids re-uploading existing valid large blobs.
 * - Supports `putConditional` (`If-Match`) for zero-delete corrupt key repair.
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
	isS3StorageFullAnswer,
	knownRejectionCode,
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
	boundedTransferConcurrency,
	checkRangedResponse,
	collectStreamVerified,
	computeAdaptivePartBytes,
	consumeBody,
	downloadRangesToFileAtomic,
	isReplayableByteSource,
	iterateSourceChunks,
	md5Base64Bytes,
	md5HexBytes,
	objectSizeMismatch,
	parseHttpDate,
	RangeDownloadUnsupportedError,
	readByteSourceToBuffer,
	readRangedBody,
	readRangePart,
	readsWholeInOneGet,
	reportedByteCount,
	type SourceChunk,
	sha256Bytes,
	storedByFirstByte,
	stripEtagQuotes,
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
	S3_MIN_MULTIPART_PART_BYTES,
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
	snapshotCacheNamespace,
	validateRelativeKey,
	validateRelativePrefix,
} from "./types.js";
import type { ParsedS3StorageUrl } from "./url.js";
import { SnapshotVerifiedMemo } from "./verified-memo.js";

const S3_DELETE_BATCH_MAX = 1000;
const S3_DELETE_CONCURRENCY = 16;
const S3_SINGLE_PUT_MAX_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB AWS S3 single PUT limit
const S3_SINGLE_COPY_MAX_BYTES = 5 * 1024 * 1024 * 1024 - 1;
const S3_MAX_PART_BYTES = 5 * 1024 * 1024 * 1024;
const S3_MAX_PART_COUNT = 10_000;
const S3_COPY_PART_BYTES = 512 * 1024 * 1024;
const DEFAULT_PAGE_SIZE = 1000;
const PROBE_KEY = ".atomic-probe";
const EMPTY_SHA256_HEX = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const S3_MD5_HEX_PATTERN = /^[0-9a-f]{32}$/u;
const S3_MULTIPART_ETAG_PATTERN = /^[0-9a-f]{32}-\d+$/u;
const S3_COMPOSITE_SHA256_PATTERN = /^[A-Za-z0-9+/=]+-\d+$/u;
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
	/** The size exactly as the service reported it: NaN when it reported none, or something that isn't a byte count. */
	readonly reportedSize: number;
	readonly lastModified: Date;
	readonly etag?: string;
	readonly metadataSha256?: string;
	readonly checksumSha256Base64?: string;
	readonly sseAlgorithm?: string;
	readonly sseCustomerAlgorithm?: string;
	readonly storeNow?: Date;
}

/**
 * The AWS node provider chain reports a metadata-service failure as the generic "Could not load
 * credentials from any providers" error, so a busy endpoint and a machine without credentials look
 * the same. Those failures get one retry; a throttle or server error the chain does surface is retryable.
 */
function classifyAwsCredentialFailure(error: unknown): AmbientTokenFailure {
	const transient = transientTokenFailure(error);
	if (transient !== undefined) return transient;
	return (error as { readonly name?: unknown } | null)?.name === "CredentialsProviderError" ? "unavailable" : "final";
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

const XML_NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Decodes XML character references once, including numeric ones such as `&#34;` in MinIO listings. */
function unescapeXml(text: string): string {
	return text.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/gu, (match, dec, hex, named) => {
		if (named !== undefined) return XML_NAMED_ENTITIES[named] ?? match;
		const codePoint = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
		return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
	});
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
	const open = `<${tag}>`;
	const start = xml.indexOf(open);
	if (start === -1) return undefined;
	const contentStart = start + open.length;
	const end = xml.indexOf(`</${tag}>`, contentStart);
	if (end === -1) return undefined;
	return unescapeXml(xml.slice(contentStart, end));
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
	// A refusal for this machine's clock is not the credential's: reading the credential again can't help.
	if (err?.errorCode === "RequestTimeTooSkewed") return false;
	if (status === 401) return true;
	const code = (err?.errorCode ?? "").toLowerCase();
	const msg = String(err?.message ?? "").toLowerCase();
	if (code.includes("expiredtoken") || msg.includes("expired") || msg.includes("request has expired")) return true;
	if (credManager?.isCurrentlyExpired()) return true;
	if (credManager?.isKnownUnexpired()) return false;
	return false;
}

/** True only when the server says it does not support a checksum header; any other answer keeps checksums on. */
function isChecksumUnsupportedError(error: unknown): boolean {
	const fact = (error as { checksumUnsupported?: unknown } | undefined)?.checksumUnsupported;
	if (typeof fact === "boolean") return fact;
	const err = error as S3HttpError | undefined;
	const status = err?.statusCode;
	const code = (err?.errorCode ?? "").toLowerCase();
	const msg = String(err?.message ?? "").toLowerCase();
	if (code === "baddigest" || code === "invaliddigest" || code === "xamzcontentchecksummismatch") return false;
	if (msg.includes("mismatch") || msg.includes("does not match") || msg.includes("incorrect")) return false;
	if (status === 501 || code === "notimplemented") return true;
	if (status !== 400) return false;
	return (
		msg.includes("checksum") &&
		(msg.includes("not supported") || msg.includes("unsupported") || msg.includes("not implemented"))
	);
}

/** An UploadPart rejected the checksum header after CreateMultipartUpload accepted the checksum algorithm. */
class PartChecksumRejectedError extends Error {}

/**
 * Carries the error of a presign callback that threw. It is not a `SnapshotStoreError`, so no retry and no branch that
 * reads an S3 answer (a 412, a 404) acts on it; each public method rethrows `failure` as its last step.
 */
class PresignCallbackFailure extends Error {
	readonly failure: SnapshotStoreError;

	constructor(failure: SnapshotStoreError) {
		super(failure.message);
		this.failure = failure;
	}
}

/** Settles a public operation, rethrowing a presign callback's own error in place of its carrier. */
async function surfacePresignFailure<T>(operation: Promise<T>): Promise<T> {
	try {
		return await operation;
	} catch (error) {
		throw error instanceof PresignCallbackFailure ? error.failure : error;
	}
}

/** The CompleteMultipartUpload error codes S3 documents; any other code is treated as InternalError. */
const COMPLETE_ERROR_CODES: ReadonlySet<string> = new Set([
	"ConditionalRequestConflict",
	"EntityTooSmall",
	"InternalError",
	"InvalidPart",
	"InvalidPartOrder",
	"InvalidRequest",
	"MalformedXML",
	"NoSuchUpload",
	"PreconditionFailed",
	"SlowDown",
]);

/** The opaque text of a strong ETag, compared case-sensitively; undefined for a missing or weak (`W/`) ETag. */
function strongEtag(etag: string | undefined): string | undefined {
	const trimmed = etag?.trim();
	if (trimmed === undefined || trimmed.startsWith("W/")) return undefined;
	const opaque = trimmed.replace(/^"(.*)"$/u, "$1");
	return opaque.length > 0 ? opaque : undefined;
}

/** True when two strong ETags name the same object version. */
function sameS3Version(a: string | undefined, b: string | undefined): boolean {
	const left = strongEtag(a);
	return left !== undefined && left === strongEtag(b);
}

function isXmlWhitespace(text: string, index: number): boolean {
	if (index >= text.length) return false;
	const code = text.charCodeAt(index);
	if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) return true;
	if (code < 0x80) return false;
	return /\s/u.test(text[index]!);
}

function skipXmlWhitespace(text: string, index: number): number {
	let pos = index;
	while (pos < text.length && isXmlWhitespace(text, pos)) pos += 1;
	return pos;
}

function isXmlNameStart(code: number): boolean {
	return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
}

function isXmlNameChar(code: number): boolean {
	return isXmlNameStart(code) || (code >= 0x30 && code <= 0x39) || code === 0x2e || code === 0x2d;
}

function readXmlQualifiedName(
	text: string,
	start: number,
): { readonly localName: string; readonly end: number } | undefined {
	if (start >= text.length || !isXmlNameStart(text.charCodeAt(start))) return undefined;
	let pos = start + 1;
	while (pos < text.length && isXmlNameChar(text.charCodeAt(pos))) pos += 1;
	if (pos < text.length && text.charCodeAt(pos) === 0x3a) {
		const localStart = pos + 1;
		if (localStart >= text.length || !isXmlNameStart(text.charCodeAt(localStart))) return undefined;
		pos = localStart + 1;
		while (pos < text.length && isXmlNameChar(text.charCodeAt(pos))) pos += 1;
		return { localName: text.slice(localStart, pos), end: pos };
	}
	return { localName: text.slice(start, pos), end: pos };
}

function trimTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 0x2f) end -= 1;
	return end === value.length ? value : value.slice(0, end);
}

/** The text of the first element with this local name, whatever its namespace prefix. */
function extractXmlLocalTag(xml: string, localName: string): string | undefined {
	let pos = 0;
	let contentStart = -1;
	while (pos < xml.length) {
		const lt = xml.indexOf("<", pos);
		if (lt === -1) return undefined;
		const parsed = readXmlQualifiedName(xml, lt + 1);
		if (parsed === undefined || parsed.localName !== localName) {
			pos = lt + 1;
			continue;
		}
		if (parsed.end < xml.length && xml.charCodeAt(parsed.end) === 0x3e) {
			contentStart = parsed.end + 1;
			break;
		}
		if (parsed.end < xml.length && isXmlWhitespace(xml, parsed.end)) {
			const gt = xml.indexOf(">", parsed.end + 1);
			if (gt === -1) return undefined;
			contentStart = gt + 1;
			break;
		}
		pos = lt + 1;
	}
	if (contentStart === -1) return undefined;
	let closeSearch = contentStart;
	while (closeSearch < xml.length) {
		const closeLt = xml.indexOf("</", closeSearch);
		if (closeLt === -1) return undefined;
		const parsed = readXmlQualifiedName(xml, closeLt + 2);
		if (
			parsed !== undefined &&
			parsed.localName === localName &&
			parsed.end < xml.length &&
			xml.charCodeAt(parsed.end) === 0x3e
		) {
			return unescapeXml(xml.slice(contentStart, closeLt));
		}
		closeSearch = closeLt + 2;
	}
	return undefined;
}

/** The local name of an XML document's root element, or undefined when the text starts with no element. */
function xmlRootLocalName(text: string): string | undefined {
	let pos = skipXmlWhitespace(text, 0);
	if (text.startsWith("<?xml", pos)) {
		const gt = text.indexOf(">", pos + 5);
		if (gt < pos + 6 || text.charCodeAt(gt - 1) !== 0x3f) return undefined;
		pos = skipXmlWhitespace(text, gt + 1);
	}
	while (text.startsWith("<!--", pos)) {
		const end = text.indexOf("-->", pos + 4);
		if (end === -1) return undefined;
		pos = skipXmlWhitespace(text, end + 3);
	}
	if (pos >= text.length || text.charCodeAt(pos) !== 0x3c) return undefined;
	const name = readXmlQualifiedName(text, pos + 1);
	if (name === undefined || name.end >= text.length) return undefined;
	const next = text.charCodeAt(name.end);
	if (next !== 0x2f && next !== 0x3e && !isXmlWhitespace(text, name.end)) return undefined;
	return name.localName;
}

/**
 * S3 can answer CompleteMultipartUpload with HTTP 200 and an `<Error>` document. Anything but a
 * `<CompleteMultipartUploadResult>` is raised like the HTTP error it stands for: a lost conditional create is a
 * precondition failure, a missing upload is a 404 so the caller checks whether an earlier attempt already completed it,
 * and a server error or an unrecognized answer is retried.
 */
function throwUnlessCompleteResult(text: string): void {
	const root = xmlRootLocalName(text);
	if (root === "CompleteMultipartUploadResult") return;
	const listedCode = root === "Error" ? extractXmlLocalTag(text, "Code") : undefined;
	const errorCode = listedCode !== undefined && COMPLETE_ERROR_CODES.has(listedCode) ? listedCode : "InternalError";
	// The service's own message text stays out of the error: it isn't needed to classify the answer.
	const err = new Error(
		root === "Error"
			? `CompleteMultipartUpload answered HTTP 200 with error ${errorCode}`
			: "CompleteMultipartUpload answered HTTP 200 without a CompleteMultipartUploadResult",
	) as S3HttpError;
	(err as { statusCode?: number }).statusCode =
		errorCode === "PreconditionFailed"
			? 412
			: errorCode === "NoSuchUpload"
				? 404
				: errorCode === "SlowDown"
					? 503
					: errorCode === "InternalError"
						? 500
						: 400;
	(err as { errorCode?: string }).errorCode = errorCode;
	throw err;
}

/**
 * S3 answers a copy that fails after it starts with HTTP 200 and an `<Error>` document. Anything but the copy's
 * result document is raised like the HTTP error it stands for, so a failed copy never counts as done.
 */
function throwUnlessCopyResult(text: string, resultRoot: "CopyObjectResult" | "CopyPartResult"): void {
	const root = xmlRootLocalName(text);
	if (root === resultRoot) return;
	const listedCode = root === "Error" ? extractXmlLocalTag(text, "Code") : undefined;
	const statusByCode: Readonly<Record<string, number>> = {
		AccessDenied: 403,
		NoSuchKey: 404,
		PreconditionFailed: 412,
		SlowDown: 503,
	};
	const status = (listedCode !== undefined ? statusByCode[listedCode] : undefined) ?? 500;
	const errorCode = status === 500 ? "InternalError" : listedCode!;
	// The service's own message text stays out of the error: it isn't needed to classify the answer.
	const err = new Error(
		root === "Error"
			? `Copy answered HTTP 200 with error ${errorCode}`
			: `Copy answered HTTP 200 without a ${resultRoot}`,
	) as S3HttpError;
	(err as { statusCode?: number }).statusCode = status;
	(err as { errorCode?: string }).errorCode = errorCode;
	throw err;
}

function hasValidSubdomainPrefix(host: string, dotSuffix: string): boolean {
	const prefix = host.slice(0, -dotSuffix.length);
	return prefix.length > 0 && !prefix.startsWith(".") && !prefix.endsWith(".") && !prefix.includes("..");
}

function isAwsS3Endpoint(endpoint: string): boolean {
	let parsed: URL;
	try {
		parsed = new URL(endpoint);
	} catch {
		return false;
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
	if (parsed.username !== "" || parsed.password !== "") return false;
	const host = parsed.hostname.toLowerCase().replace(/\.$/u, "");
	if (host === "amazonaws.com" || host === "amazonaws.com.cn") return true;
	if (host.endsWith(".amazonaws.com")) return hasValidSubdomainPrefix(host, ".amazonaws.com");
	if (host.endsWith(".amazonaws.com.cn")) return hasValidSubdomainPrefix(host, ".amazonaws.com.cn");
	return false;
}

export class S3SnapshotObjectStore implements SnapshotObjectStore {
	readonly storageType = "s3" as const;
	readonly url: string;
	readonly cacheNamespace: string;
	readonly usesHostCredential: boolean;
	private readonly parsed: ParsedS3StorageUrl;
	private readonly options: OpenSnapshotObjectStoreOptions;
	private readonly tuning: SnapshotStorageTuning;
	private readonly hostCredentials?: HostCredentialManager;
	private readonly region: string;
	private readonly endpoint?: string;
	private readonly endpointSource?: string;
	private readonly forcePathStyle: boolean;
	private readonly proxy?: ResolvedProxyConfig;
	private readonly hasExplicitPartBytes: boolean;
	private readonly verifiedMemo: SnapshotVerifiedMemo;
	private ambientProviderPromise?: Promise<ReturnType<AwsCredentialProvidersModule["fromNodeProviderChain"]>>;
	private ambientCredentials?: AmbientTokenSource<AwsResolvedCredentials>;
	private lastResponseDate?: Date;
	private bulkDeleteUnsupported = false;
	private checksumHeaderUnsupported = false;

	constructor(parsed: ParsedS3StorageUrl, options: OpenSnapshotObjectStoreOptions) {
		this.parsed = parsed;
		this.options = options;
		this.url = parsed.canonicalUrl;
		this.tuning = { ...DEFAULT_SNAPSHOT_STORAGE_TUNING, ...options.tuning };
		this.hasExplicitPartBytes = options.tuning?.multipartPartBytes !== undefined;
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
		this.endpointSource = options.s3?.endpoint?.trim()
			? "s3.endpoint"
			: env.AWS_ENDPOINT_URL_S3?.trim()
				? "AWS_ENDPOINT_URL_S3"
				: env.AWS_ENDPOINT_URL?.trim()
					? "AWS_ENDPOINT_URL"
					: undefined;
		this.region =
			options.s3?.region?.trim() || env.AWS_REGION?.trim() || env.AWS_DEFAULT_REGION?.trim() || "us-east-1";
		this.forcePathStyle =
			options.s3?.forcePathStyle ?? (this.endpoint !== undefined && !isAwsS3Endpoint(this.endpoint));

		const targetUrl = this.endpoint ?? `https://s3.${this.region}.amazonaws.com`;
		this.proxy = resolveSnapshotProxy(targetUrl, { proxyUrl: options.proxyUrl, env });
		// Path-style and virtual-hosted requests to one endpoint can reach different buckets on a custom gateway.
		this.cacheNamespace = `${targetUrl} ${this.forcePathStyle ? "path-style" : "virtual-hosted"}`;
		this.verifiedMemo = new SnapshotVerifiedMemo(snapshotCacheNamespace(this), options.cacheDir);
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
			const cleanEp = trimTrailingSlashes(this.endpoint);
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
		if (this.endpoint === undefined || isAwsS3Endpoint(this.endpoint)) {
			return { "x-amz-server-side-encryption": "AES256" };
		}
		return {};
	}

	private async resolveAwsCredentials(operation: string, signal?: AbortSignal): Promise<AwsResolvedCredentials> {
		if (this.hostCredentials !== undefined) {
			const cred = await this.hostCredentials.get(signal);
			if (cred.type === "aws-presigned") {
				throw new SnapshotStoreError({
					code: "credentials-missing",
					storageUrl: this.url,
					operation,
					summary: `S3 ${operation} needs a request signed with an access key, which an aws-presigned credential can't provide`,
					hint: "aws-presigned covers object uploads, reads, chain head writes, and touches. Use aws-session credentials to list or delete objects, as garbage collection does.",
					retryable: false,
				});
			}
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

		// Ambient AWS profiles, SSO, IRSA, ECS, EC2 IMDSv2 lazily load optional @aws-sdk/credential-providers.
		this.ambientCredentials ??= new AmbientTokenSource<AwsResolvedCredentials>({
			storageUrl: this.url,
			cloud: "AWS",
			refreshMarginMs: AWS_CRED_REFRESH_MARGIN_MS,
			timeoutMs: this.tuning.requestTimeoutMs,
			retryDelayMs: this.tuning.retryBaseDelayMs,
			classifyFailure: classifyAwsCredentialFailure,
			fetchToken: async () => {
				this.ambientProviderPromise ??= (async () => {
					const searchPaths = defaultOptionalSdkSearchPaths(this.options, env);
					const mod = await loadOptionalCloudAuthPackage<AwsCredentialProvidersModule>(
						"aws",
						this.url,
						searchPaths,
					);
					return mod.fromNodeProviderChain();
				})().catch((error) => {
					this.ambientProviderPromise = undefined;
					throw error;
				});
				const provider = await this.ambientProviderPromise;
				const resolved = await provider();
				const expirationMs = resolved.expiration?.getTime();
				return {
					value: {
						accessKeyId: resolved.accessKeyId,
						secretAccessKey: resolved.secretAccessKey,
						sessionToken: resolved.sessionToken,
						expirationMs,
					},
					expiresAtMs: expirationMs ?? Number.POSITIVE_INFINITY,
				};
			},
		});
		return this.ambientCredentials.get(signal);
	}

	private async isPresignedMode(
		signal?: AbortSignal,
	): Promise<((req: S3PresignRequest) => Promise<string>) | undefined> {
		if (this.hostCredentials === undefined) return undefined;
		const cred = await this.hostCredentials.get(signal);
		return cred.type === "aws-presigned" ? cred.presign : undefined;
	}

	private async sendS3RequestWithBody<T>(
		operation: string,
		key: string | undefined,
		method: string,
		rawUrl: string,
		consume: (res: Response, reqSignal: AbortSignal) => Promise<T>,
		options?: {
			readonly headers?: Readonly<Record<string, string>>;
			readonly body?: Uint8Array | string;
			readonly maxRetries?: number;
			readonly signal?: AbortSignal;
			/** Send the request once: no retry, and no credential refresh and resend. */
			readonly singleAttempt?: boolean;
		},
	): Promise<T> {
		const retryTuning =
			options?.singleAttempt === true
				? { ...this.tuning, maxRetries: 0 }
				: options?.maxRetries !== undefined
					? { ...this.tuning, maxRetries: options.maxRetries }
					: this.tuning;
		return withSnapshotRetry(
			async () => {
				let refreshedHostCred = false;
				for (;;) {
					const scope = createRequestAbortScope(this.tuning.requestTimeoutMs, options?.signal);
					try {
						const creds = await this.resolveAwsCredentials(operation, scope.signal);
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

						if (res.ok) {
							return await consume(res, scope.signal);
						}

						const bodyText = await readErrorResponseText(res, scope.signal);
						const errorCode = extractXmlTag(bodyText, "Code") ?? "";
						const errorMessage = extractXmlTag(bodyText, "Message") ?? (bodyText.trim() || `HTTP ${res.status}`);
						const err = new Error(errorMessage) as S3HttpError;
						(err as { statusCode?: number }).statusCode = res.status;
						(err as { errorCode?: string }).errorCode = errorCode;
						(err as { retryAfter?: string }).retryAfter = res.headers.get("retry-after") ?? undefined;

						if (
							this.hostCredentials !== undefined &&
							!refreshedHostCred &&
							options?.singleAttempt !== true &&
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
							options?.singleAttempt !== true &&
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
				tuning: retryTuning,
				storageUrl: this.url,
				operation,
				key,
				signal: options?.signal,
			},
		);
	}

	private async sendS3Request(
		operation: string,
		key: string | undefined,
		method: string,
		rawUrl: string,
		options?: {
			readonly headers?: Readonly<Record<string, string>>;
			readonly body?: Uint8Array | string;
			readonly maxRetries?: number;
			readonly signal?: AbortSignal;
		},
	): Promise<Response> {
		return this.sendS3RequestWithBody(operation, key, method, rawUrl, async (res) => res, options);
	}

	private async sendS3TextRequest(
		operation: string,
		key: string | undefined,
		method: string,
		rawUrl: string,
		options?: {
			readonly headers?: Readonly<Record<string, string>>;
			readonly body?: Uint8Array | string;
			readonly maxRetries?: number;
			readonly signal?: AbortSignal;
		},
	): Promise<{ readonly headers: Headers; readonly text: string }> {
		return this.sendS3RequestWithBody(
			operation,
			key,
			method,
			rawUrl,
			async (res) => ({ headers: res.headers, text: await res.text() }),
			options,
		);
	}

	/**
	 * Calls the host's presign callback. A callback that throws ends the operation: a `SnapshotStoreError` it throws
	 * reaches the caller as it is, and any other error becomes `access-denied` without the callback's text, which can
	 * hold host secrets.
	 */
	private async presignOrRefuse(
		presign: (req: S3PresignRequest) => Promise<string>,
		requestSpec: S3PresignRequest,
		operation: string,
		key: string | undefined,
	): Promise<string> {
		try {
			return await presign(requestSpec);
		} catch (error) {
			throw new PresignCallbackFailure(
				error instanceof SnapshotStoreError
					? error
					: new SnapshotStoreError({
							code: "access-denied",
							storageUrl: this.url,
							key,
							operation,
							summary: `The aws-presigned callback threw instead of signing ${requestSpec.method} "${requestSpec.key}" in bucket "${requestSpec.bucket}"`,
							hint: "Make the host's presign callback sign PUT, GET and HEAD requests, with the headers it is given, for every key under this storage URL. Atomic does not retry a request whose presign callback throws.",
							retryable: false,
						}),
			);
		}
	}

	/** Executes a presigned S3 HTTP request + response-body consumption with full retry, timeout, credential rotation, and error mapping. */
	private async sendPresignedRequestWithBody<T>(
		operation: string,
		key: string | undefined,
		requestSpec: S3PresignRequest,
		consume: (res: Response, reqSignal: AbortSignal) => Promise<T>,
		options?: {
			readonly bodyFactory?: () => RequestInit["body"] | undefined;
			readonly contentLength?: number;
			readonly maxRetries?: number;
			readonly signal?: AbortSignal;
		},
	): Promise<T> {
		const retryTuning =
			options?.maxRetries !== undefined ? { ...this.tuning, maxRetries: options.maxRetries } : this.tuning;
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
						// The callback gets its own copy, so editing it can't change the headers sent, such as a write's condition.
						const headers: Record<string, string> = {
							...(requestSpec.headers ?? {}),
							...(options?.contentLength !== undefined
								? { "content-length": String(options.contentLength) }
								: {}),
						};
						const signedUrl = await this.presignOrRefuse(
							presign,
							{ ...requestSpec, ...(requestSpec.headers ? { headers: { ...requestSpec.headers } } : {}) },
							operation,
							key,
						);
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
						if (res.ok) {
							return await consume(res, scope.signal);
						}

						const bodyText = await readErrorResponseText(res, scope.signal);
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
						if (error instanceof PresignCallbackFailure) throw error;
						const nestedCause = (error as { cause?: unknown } | undefined)?.cause;
						if (nestedCause instanceof SnapshotStoreError) {
							throw nestedCause;
						}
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
				tuning: retryTuning,
				storageUrl: this.url,
				operation,
				key,
				signal: options?.signal,
			},
		);
	}

	/** Executes a presigned S3 HTTP request with full retry, timeout, credential rotation, and error mapping. */
	private async sendPresignedRequest(
		operation: string,
		key: string | undefined,
		requestSpec: S3PresignRequest,
		options?: {
			readonly bodyFactory?: () => RequestInit["body"] | undefined;
			readonly contentLength?: number;
			readonly maxRetries?: number;
			readonly signal?: AbortSignal;
		},
	): Promise<Response> {
		return this.sendPresignedRequestWithBody(operation, key, requestSpec, async (res) => res, options);
	}

	/** The endpoint requests go to, as an error names it: a custom endpoint and where it was set, or S3's region. */
	private s3EndpointDesc(): string {
		return this.endpoint === undefined
			? `S3 in region ${this.region}`
			: `${snapshotEndpointOrigin(this.endpoint)} (from ${this.endpointSource})`;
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
		const targetDesc = key ? `"${key}" under ${this.url}` : this.url;
		const doing = `${describeSnapshotStorageOperation(operation)} ${targetDesc}`;
		if (timedOut) {
			return new SnapshotStoreError({
				code: "unreachable",
				storageUrl: this.url,
				key,
				operation,
				summary: `${this.s3EndpointDesc()} took longer than ${formatDurationText(this.tuning.requestTimeoutMs)} ${doing}`,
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
				summary: `${this.s3EndpointDesc()} sent and received nothing for ${formatDurationText(this.tuning.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS)} while ${doing}`,
				hint: "Check network connectivity or raise snapshots.tuning.idleTimeoutMs.",
				retryable: true,
				cause: error,
			});
		}
		const httpErr = error as S3HttpError | undefined;
		const status = httpErr?.statusCode;
		const code = httpErr?.errorCode ?? "";
		const rawMsg = error instanceof Error ? error.message : String(error);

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
		// S3 refuses a request signed more than 15 minutes off its own clock, whatever the credentials allow.
		if (code === "RequestTimeTooSkewed") {
			return clockSkewError({
				service: "S3",
				storageUrl: this.url,
				key,
				operation,
				statusCode: status,
				errorCode: code,
				doing,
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
				summary: `S3 host credentials expired while ${doing} (${code || "Unauthorized"})`,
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
				summary: `S3 rejected the credentials while ${doing} (${code || "InvalidCredentials"})`,
				hint: `Verify your AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN, or AWS_PROFILE credentials. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
				retryable: false,
				cause: error,
			});
		}
		if (isS3StorageFullAnswer(status, code)) {
			return storageFullError({
				service: "S3",
				storageUrl: this.url,
				key,
				operation,
				statusCode: status,
				errorCode: code,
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
				summary: `S3 access denied while ${doing} (${code || "AccessDenied"})`,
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
				code: "storage-not-found",
				storageUrl: this.url,
				key,
				operation,
				statusCode: 404,
				summary: `S3 bucket "${this.parsed.bucket}" does not exist (or is not visible to these credentials)`,
				hint: `Check the bucket name, region, and endpoint in the storage URL, or create bucket "${this.parsed.bucket}".`,
				retryable: false,
				cause: refusalCause("S3", status, code),
			});
		}
		if (status === 404 || code === "NoSuchKey" || code === "NotFound") {
			return new SnapshotStoreError({
				code: "not-found",
				storageUrl: this.url,
				key,
				operation,
				statusCode: 404,
				summary: `S3 snapshot object not found while ${doing}`,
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
				summary: `Precondition failed while ${doing}`,
				hint: "The object already exists or its ETag/LastModified changed concurrently.",
				retryable: false,
				cause: error,
			});
		}
		if (
			status === 400 &&
			(code === "BadDigest" || code === "InvalidDigest" || code === "XAmzContentChecksumMismatch")
		) {
			return new SnapshotStoreError({
				code: "corrupt",
				storageUrl: this.url,
				key,
				operation,
				statusCode: 400,
				summary: `S3 rejected a request while ${doing} due to checksum mismatch (${code})`,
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
					summary: `S3 throttled requests while ${doing} (${code || status})`,
					hint: "The storage service is limiting how many requests it takes.",
					retryable: true,
					cause: error,
				}),
				retryAfter,
			);
		}
		if (status === 408 || code === "RequestTimeout") {
			return new SnapshotStoreError({
				code: "unreachable",
				storageUrl: this.url,
				key,
				operation,
				statusCode: status,
				summary: `S3 timed out waiting for the request body while ${describeSnapshotStorageOperation(operation)} ${targetDesc}`,
				hint: "Check the network if this keeps happening.",
				retryable: true,
				cause: refusalCause("S3", status, code),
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
				summary: `S3 refused the request with HTTP ${status}${shownCode === undefined ? "" : ` ${shownCode}`} while ${describeSnapshotStorageOperation(operation)} ${targetDesc}`,
				hint:
					status === 501
						? "The service or S3-compatible server does not implement this request; retrying won't help."
						: "Retrying the same request won't help. Check the storage URL and settings, or report this answer if they are correct.",
				retryable: false,
				cause: refusalCause("S3", status, code, { checksumUnsupported: isChecksumUnsupportedError(error) }),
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
					summary: `${this.s3EndpointDesc()} answered HTTP ${status} while ${doing}`,
					hint: "This is usually a temporary S3 server error.",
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
			summary: `Couldn't reach ${this.s3EndpointDesc()} while ${doing}: ${rawMsg}`,
			hint: "Check that the endpoint and region are right and reachable from this machine, including proxy settings and network rules.",
			retryable: networkTransient,
			cause: error,
		});
	}

	async putIfAbsent(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions,
	): Promise<SnapshotPutIfAbsentResult> {
		return surfacePresignFailure(this.putIfAbsentOperation(key, source, options));
	}

	private async putIfAbsentOperation(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions,
	): Promise<SnapshotPutIfAbsentResult> {
		const expectedSha256 = assertSha256Hex(options.sha256, this.url);
		const fullKey = this.fullKey(key);
		const contentType = options.contentType ?? "application/octet-stream";

		// HEAD first on content-addressed keys so valid existing objects are deduped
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
		return surfacePresignFailure(this.putConditionalOperation(key, source, options));
	}

	private async putConditionalOperation(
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
						checksumSha256Base64:
							raw.checksumSha256Base64 ?? (sameS3Version(raw.etag, putEtag) ? putChecksumSha256 : undefined),
					};

		const verified = await this.checkRawIntegrity(
			key,
			mergedRaw,
			bytes.byteLength,
			expectedSha256,
			expectedMd5Hex,
			undefined,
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

		const finalEtag = verified.etag;
		await this.verifiedMemo.record(key, expectedSha256, bytes.byteLength, verified.etag);
		return {
			created: true,
			bytes: bytes.byteLength,
			etag: finalEtag,
			lastModified: mergedRaw?.lastModified,
			storeNow: mergedRaw?.storeNow ?? this.lastResponseDate,
		};
	}

	private effectivePartBytes(totalSize: number): number {
		return computeAdaptivePartBytes(totalSize, this.tuning.multipartPartBytes, this.hasExplicitPartBytes, {
			minPartBytes: S3_MIN_MULTIPART_PART_BYTES,
			maxPartBytes: S3_MAX_PART_BYTES,
			maxPartCount: S3_MAX_PART_COUNT,
		});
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
		let useMultipartSha256 = !this.checksumHeaderUnsupported;
		const initiateMultipart = (withSha256Algorithm: boolean) =>
			this.sendS3TextRequest("createMultipartUpload", key, "POST", this.buildObjectUrl(fullKey, { uploads: "" }), {
				headers: {
					"content-type": contentType,
					"x-amz-meta-sha256": expectedSha256,
					...(withSha256Algorithm ? { "x-amz-checksum-algorithm": "SHA256" } : {}),
					...this.sseHeaders(),
				},
				signal,
			});

		let initRes: { readonly headers: Headers; readonly text: string };
		if (useMultipartSha256) {
			try {
				initRes = await initiateMultipart(true);
			} catch (error) {
				if (isChecksumUnsupportedError((error as { cause?: unknown } | undefined)?.cause ?? error)) {
					this.checksumHeaderUnsupported = true;
					useMultipartSha256 = false;
					initRes = await initiateMultipart(false);
				} else {
					throw error;
				}
			}
		} else {
			initRes = await initiateMultipart(false);
		}
		const initXml = initRes.text;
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

		const completedParts = new Map<
			number,
			{ readonly partNumber: number; readonly etag: string; readonly checksumSha256?: string }
		>();
		const partMd5s: Uint8Array[] = [];
		const partSha256s: Uint8Array[] = [];
		const hash = createHash("sha256");
		let totalBytes = 0;
		let anyPartOpaqueEtag = isOpaqueS3EtagHeaders(
			initRes.headers.get("x-amz-server-side-encryption") ?? undefined,
			initRes.headers.get("x-amz-server-side-encryption-customer-algorithm") ?? undefined,
			this.options.s3?.kmsKeyId,
		);

		try {
			const partBytes = this.effectivePartBytes(expectedSize);
			const maxInFlight = boundedTransferConcurrency(
				this.tuning.multipartConcurrency ?? DEFAULT_MULTIPART_CONCURRENCY,
				partBytes,
			);
			const uploadAbort = new AbortController();
			const onCallerAbort = () => uploadAbort.abort(signal?.reason ?? new Error("Operation aborted"));
			signal?.addEventListener("abort", onCallerAbort, { once: true });
			const inFlight = new Set<Promise<void>>();
			let firstPartError: unknown;
			let hasPartError = false;

			try {
				for await (const chunk of iterateSourceChunks(source, partBytes, uploadAbort.signal)) {
					if (hasPartError) break;
					hash.update(chunk.data);
					partMd5s.push(chunk.md5Bytes);
					const partShaRaw = useMultipartSha256 ? createHash("sha256").update(chunk.data).digest() : undefined;
					if (partShaRaw !== undefined) partSha256s.push(partShaRaw);
					totalBytes += chunk.data.byteLength;

					if (completedParts.has(chunk.partNumber)) continue;

					while (inFlight.size >= maxInFlight && !hasPartError) {
						await Promise.race(inFlight);
					}
					if (hasPartError) break;

					const capturedChunk = chunk;
					const partShaBase64 = partShaRaw?.toString("base64");
					const task = (async () => {
						try {
							const uploaded = await this.uploadPartWithAmbiguousResume(
								key,
								fullKey,
								uploadId,
								capturedChunk,
								partShaBase64,
								uploadAbort.signal,
							);
							if (uploaded.opaque) anyPartOpaqueEtag = true;
							completedParts.set(capturedChunk.partNumber, {
								partNumber: capturedChunk.partNumber,
								etag: uploaded.etag,
								checksumSha256: uploaded.checksumSha256,
							});
						} catch (err) {
							if (!hasPartError) {
								hasPartError = true;
								firstPartError = err;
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
			if (hasPartError) throw firstPartError;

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
			const allPartsHaveSha256 =
				useMultipartSha256 && sortedParts.length > 0 && sortedParts.every((p) => p.checksumSha256 !== undefined);
			let expectedCompositeChecksumSha256: string | undefined;
			if (allPartsHaveSha256) {
				const compositeShaHash = createHash("sha256");
				for (const digest of partSha256s) compositeShaHash.update(digest);
				expectedCompositeChecksumSha256 = `${compositeShaHash.digest("base64")}-${partSha256s.length}`;
			}
			const completeXml =
				`<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>` +
				sortedParts
					.map(
						(p) =>
							`<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag>` +
							(allPartsHaveSha256 && p.checksumSha256 !== undefined
								? `<ChecksumSHA256>${escapeXml(p.checksumSha256)}</ChecksumSHA256>`
								: "") +
							`</Part>`,
					)
					.join("") +
				`</CompleteMultipartUpload>`;

			let doneEtag: string | undefined;
			let doneSseAlgo: string | undefined;
			let doneSseCust: string | undefined;
			let doneChecksumSha256: string | undefined;
			let completeAnswered = false;
			try {
				const doneRes = await this.sendS3RequestWithBody(
					"completeMultipartUpload",
					key,
					"POST",
					this.buildObjectUrl(fullKey, { uploadId }),
					async (res) => {
						const text = await res.text();
						throwUnlessCompleteResult(text);
						return { headers: res.headers, text };
					},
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
				doneEtag = extractXmlTag(doneRes.text, "ETag") ?? doneRes.headers.get("etag") ?? undefined;
				doneSseAlgo = doneRes.headers.get("x-amz-server-side-encryption") ?? undefined;
				doneSseCust = doneRes.headers.get("x-amz-server-side-encryption-customer-algorithm") ?? undefined;
				doneChecksumSha256 =
					extractXmlTag(doneRes.text, "ChecksumSHA256") ??
					doneRes.headers.get("x-amz-checksum-sha256") ??
					undefined;
				completeAnswered = true;
			} catch (completeErr) {
				// If attempt 0 finalized the upload and then dropped mid-XML response, the retry sees
				// 404 NoSuchUpload. Fall through to headRaw + checkRawIntegrity to confirm commit!
				if (!(completeErr instanceof SnapshotStoreError && completeErr.code === "not-found")) {
					throw completeErr;
				}
			}

			const raw = await this.headRaw(key, signal);
			const mergedRaw: S3RawObjectMeta | undefined =
				raw === undefined
					? undefined
					: {
							...raw,
							sseAlgorithm: raw.sseAlgorithm ?? doneSseAlgo ?? (anyPartOpaqueEtag ? "aws:kms" : undefined),
							sseCustomerAlgorithm: raw.sseCustomerAlgorithm ?? doneSseCust,
							checksumSha256Base64:
								raw.checksumSha256Base64 ??
								(sameS3Version(raw.etag, doneEtag) ? doneChecksumSha256 : undefined),
						};

			const verified = await this.checkRawIntegrity(
				key,
				mergedRaw,
				totalBytes,
				expectedSha256,
				undefined,
				expectedCompositeEtag,
				expectedCompositeChecksumSha256 === undefined
					? undefined
					: {
							value: expectedCompositeChecksumSha256,
							ownLayout: completeAnswered && sameS3Version(mergedRaw?.etag, doneEtag),
						},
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

			const finalEtag = verified.etag;
			await this.verifiedMemo.record(key, expectedSha256, totalBytes, verified.etag);
			return {
				created: true,
				bytes: totalBytes,
				etag: finalEtag,
				lastModified: mergedRaw?.lastModified,
				storeNow: mergedRaw?.storeNow ?? this.lastResponseDate,
			};
		} catch (error) {
			await this.abortMultipartBestEffort(fullKey, uploadId);
			if (error instanceof PartChecksumRejectedError) {
				this.checksumHeaderUnsupported = true;
				if (isReplayableByteSource(source)) {
					return this.putMultipartVerified(
						key,
						fullKey,
						source,
						expectedSha256,
						expectedSize,
						contentType,
						condition,
						allowRepair,
						signal,
					);
				}
				throw new SnapshotStoreError({
					code: "request-rejected",
					storageUrl: this.url,
					key,
					operation: "uploadPart",
					summary: `S3 accepted SHA-256 checksums when the multipart upload of "${key}" started, then rejected them on a part`,
					hint: "The upload was cancelled. Retry the save: later uploads to this endpoint are sent without checksums.",
					retryable: true,
					cause: error.cause,
				});
			}
			throw error;
		}
	}

	/**
	 * Uploads a single S3 multipart part directly on the happy path with zero ListParts calls.
	 * Only if an UploadPart attempt fails ambiguously (`unreachable` / `throttled`) does the retry
	 * loop issue a single O(1) best-effort `ListParts` (`part-number-marker` + `max-parts=1`) to
	 * adopt an already-persisted part without re-uploading. Minimal capture IAM policies without
	 * `s3:ListMultipartUploadParts` see zero 403s on healthy uploads and fall back seamlessly on retry.
	 */
	private async uploadPartWithAmbiguousResume(
		key: string,
		fullKey: string,
		uploadId: string,
		chunk: SourceChunk,
		partSha256Base64: string | undefined,
		signal?: AbortSignal,
	): Promise<{ readonly etag: string; readonly opaque: boolean; readonly checksumSha256?: string }> {
		const expectedPartMd5Hex = Buffer.from(chunk.md5Bytes).toString("hex");
		let lastFailureWasAmbiguous = false;

		return withSnapshotRetry(
			async (attempt) => {
				if (attempt > 0 && lastFailureWasAmbiguous) {
					try {
						const listedRes = await this.sendS3TextRequest(
							"listParts",
							key,
							"GET",
							this.buildObjectUrl(fullKey, {
								uploadId,
								"part-number-marker": String(chunk.partNumber - 1),
								"max-parts": "1",
							}),
							{ maxRetries: 0, signal },
						);
						const listedXml = listedRes.text;
						for (const match of listedXml.matchAll(/<Part>([\s\S]*?)<\/Part>/gu)) {
							const pBlock = match[1]!;
							const pNum = Number(extractXmlTag(pBlock, "PartNumber") ?? 0);
							const pSize = Number(extractXmlTag(pBlock, "Size") ?? -1);
							const pEtag = extractXmlTag(pBlock, "ETag");
							const pChecksum = extractXmlTag(pBlock, "ChecksumSHA256");
							if (pNum === chunk.partNumber && pSize === chunk.data.byteLength && pEtag) {
								if (
									partSha256Base64 !== undefined &&
									pChecksum !== undefined &&
									pChecksum !== partSha256Base64
								) {
									continue;
								}
								const stripped = stripEtagQuotes(pEtag);
								const looksLikeMd5 = stripped !== undefined && S3_MD5_HEX_PATTERN.test(stripped);
								const opaque = this.options.s3?.kmsKeyId !== undefined || !looksLikeMd5;
								if (opaque || stripped === expectedPartMd5Hex) {
									return { etag: pEtag, opaque, checksumSha256: pChecksum ?? partSha256Base64 };
								}
							}
						}
					} catch {
						// Best-effort only: minimal capture/resume policies may not permit s3:ListMultipartUploadParts.
					}
				}

				try {
					const sendPart = (includeSha256Header: boolean) =>
						this.sendS3Request(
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
									...(includeSha256Header && partSha256Base64 !== undefined
										? { "x-amz-checksum-sha256": partSha256Base64 }
										: {}),
								},
								body: chunk.data,
								maxRetries: 0,
								signal,
							},
						);

					let partRes: Response;
					try {
						partRes = await sendPart(partSha256Base64 !== undefined);
					} catch (partErr) {
						if (
							partSha256Base64 !== undefined &&
							isChecksumUnsupportedError((partErr as { cause?: unknown } | undefined)?.cause ?? partErr)
						) {
							throw new PartChecksumRejectedError("UploadPart rejected the SHA-256 checksum header", {
								cause: partErr,
							});
						}
						throw partErr;
					}

					const partEtag = partRes.headers.get("etag") ?? undefined;
					const partSse = partRes.headers.get("x-amz-server-side-encryption") ?? undefined;
					const partSseCust = partRes.headers.get("x-amz-server-side-encryption-customer-algorithm") ?? undefined;
					const returnedPartSha256 = partRes.headers.get("x-amz-checksum-sha256") ?? undefined;
					// Decide ETag opacity from response SSE headers, not solely from config kmsKeyId.
					const partOpaque = isOpaqueS3EtagHeaders(partSse, partSseCust, this.options.s3?.kmsKeyId);

					if (
						partSha256Base64 !== undefined &&
						returnedPartSha256 !== undefined &&
						returnedPartSha256 !== partSha256Base64
					) {
						throw new SnapshotStoreError({
							code: "corrupt",
							storageUrl: this.url,
							key,
							operation: "uploadPart",
							summary: `S3 part ${chunk.partNumber} of "${key}" came back with a different SHA-256 checksum than the one sent (${partSha256Base64})`,
							hint: "Part upload corrupted in transit; aborting multipart upload.",
							retryable: false,
						});
					}

					const strippedPartEtag = stripEtagQuotes(partEtag);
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
					return { etag: partEtag, opaque: partOpaque, checksumSha256: partSha256Base64 };
				} catch (error) {
					if (
						error instanceof SnapshotStoreError &&
						error.retryable &&
						(error.code === "unreachable" || error.code === "throttled")
					) {
						lastFailureWasAmbiguous = true;
					}
					throw error;
				}
			},
			{
				tuning: this.tuning,
				storageUrl: this.url,
				operation: "uploadPart",
				key,
				signal,
			},
		);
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
	 * Presigned S3 PUT with bounded-memory streaming for `{ filePath }` and non-file stream sources
	 * (never buffering large streams whole in memory), 5 GiB single-PUT
	 * limit check, `x-amz-checksum-sha256` (+ `Content-MD5` when replayable), retry + error mapping,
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
				code: "size-limit-exceeded",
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
		let streamingNonFile = false;

		if (source instanceof Uint8Array) {
			if (source.byteLength !== size) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "putIfAbsent",
					summary: `Size mismatch uploading "${key}": expected ${size} bytes, got ${source.byteLength} bytes`,
					hint: "The payload size did not match options.size; aborting write.",
					retryable: false,
				});
			}
			const actualSha = sha256Bytes(source);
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
			bufferedBytes = source;
			md5Base64 = md5Base64Bytes(source);
			md5Hex = md5HexBytes(source);
		} else if (size <= this.tuning.multipartThresholdBytes) {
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
		} else if ("filePath" in source) {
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
		} else {
			// Large non-file stream (> multipartThresholdBytes): stream chunk-by-chunk directly into
			// the presigned PUT with bounded O(1 chunk) memory and server-verified x-amz-checksum-sha256!
			streamingNonFile = true;
		}

		const headers: Record<string, string> = {
			"content-type": contentType,
			...(md5Base64 !== undefined ? { "content-md5": md5Base64 } : {}),
			"x-amz-checksum-sha256": sha256HexToBase64(expectedSha256),
			"x-amz-meta-sha256": expectedSha256,
			...(condition.ifNoneMatch !== undefined ? { "if-none-match": condition.ifNoneMatch } : {}),
			...(condition.ifMatch !== undefined ? { "if-match": condition.ifMatch } : {}),
		};

		let streamBytesRead = 0;
		let streamShaActual: string | undefined;
		let streamMd5Actual: string | undefined;

		const createVerifiedPassthroughStream = (iterable: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> => {
			const sha = createHash("sha256");
			const md5 = createHash("md5");
			const storageUrl = this.url;
			let iterator: AsyncIterator<Uint8Array> | undefined;
			let heldFinalByte: Uint8Array | undefined;
			return new ReadableStream<Uint8Array>({
				async pull(controller) {
					try {
						iterator ??= iterable[Symbol.asyncIterator]();
						for (;;) {
							if (signal?.aborted) {
								await iterator.return?.().catch(() => {});
								controller.error(
									new SnapshotStoreError({
										code: "aborted",
										storageUrl,
										key,
										operation: "putIfAbsent",
										summary: `Presigned S3 upload of "${key}" was aborted`,
										hint: "Retry when ready.",
										retryable: false,
										cause: signal.reason,
									}),
								);
								return;
							}
							const step = await iterator.next();
							if (step.done) {
								streamShaActual = sha.digest("hex");
								streamMd5Actual = md5.digest("hex");
								if (streamBytesRead !== size || streamShaActual !== expectedSha256) {
									controller.error(
										new SnapshotStoreError({
											code: "corrupt",
											storageUrl,
											key,
											operation: "putIfAbsent",
											summary: `Integrity mismatch streaming "${key}": expected ${size} bytes (${expectedSha256}), read ${streamBytesRead} bytes (${streamShaActual})`,
											hint: "The non-file stream did not match its declared size or SHA-256; upload aborted.",
											retryable: false,
										}),
									);
									return;
								}
								if (heldFinalByte !== undefined) {
									controller.enqueue(heldFinalByte);
									heldFinalByte = undefined;
								}
								controller.close();
								return;
							}
							const chunk = step.value;
							if (chunk.byteLength === 0) continue;
							streamBytesRead += chunk.byteLength;
							if (streamBytesRead > size) {
								await iterator.return?.().catch(() => {});
								controller.error(
									new SnapshotStoreError({
										code: "corrupt",
										storageUrl,
										key,
										operation: "putIfAbsent",
										summary: `Stream exceeded declared size uploading "${key}": read > ${size} bytes`,
										hint: "The stream yielded more bytes than options.size; upload aborted.",
										retryable: false,
									}),
								);
								return;
							}
							sha.update(chunk);
							md5.update(chunk);
							if (streamBytesRead === size) {
								// Hold back the final single byte until EOF + SHA-256 match are confirmed so
								// no HTTP server can ever commit a mismatched stream even if it ignores
								// x-amz-checksum-sha256.
								heldFinalByte = new Uint8Array([chunk[chunk.byteLength - 1]!]);
								if (chunk.byteLength > 1) {
									controller.enqueue(chunk.subarray(0, chunk.byteLength - 1));
								}
								continue;
							}
							controller.enqueue(chunk);
							return;
						}
					} catch (err) {
						controller.error(err);
					}
				},
				async cancel() {
					await iterator?.return?.().catch(() => {});
				},
			});
		};

		try {
			const res = await this.sendPresignedRequest(
				"putIfAbsent",
				key,
				{ method: "PUT", bucket: this.parsed.bucket, key: fullKey, headers },
				{
					contentLength: size,
					...(streamingNonFile ? { maxRetries: 0 } : {}),
					bodyFactory: () => {
						if (bufferedBytes !== undefined) {
							return bufferedBytes as unknown as RequestInit["body"];
						}
						if ("filePath" in source) {
							return Readable.toWeb(createReadStream(source.filePath)) as unknown as RequestInit["body"];
						}
						if ("stream" in source) {
							return createVerifiedPassthroughStream(source.stream) as unknown as RequestInit["body"];
						}
						return undefined;
					},
					signal,
				},
			);
			if (streamingNonFile && (streamBytesRead !== size || streamShaActual !== expectedSha256)) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "putIfAbsent",
					summary: `Stream integrity mismatch uploading "${key}": expected ${size} bytes (${expectedSha256}), read ${streamBytesRead} bytes (${streamShaActual ?? "incomplete"})`,
					hint: "The non-file stream did not match its declared size or SHA-256.",
					retryable: false,
				});
			}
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
							checksumSha256Base64:
								raw.checksumSha256Base64 ?? (sameS3Version(raw.etag, putEtag) ? putChecksumSha256 : undefined),
						};
			const verified = await this.checkRawIntegrity(
				key,
				mergedRaw,
				size,
				expectedSha256,
				md5Hex ?? streamMd5Actual,
				undefined,
				undefined,
				signal,
			);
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
			const finalEtag = verified.etag;
			await this.verifiedMemo.record(key, expectedSha256, size, verified.etag);
			return {
				created: true,
				bytes: size,
				etag: finalEtag,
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
					md5Hex ?? streamMd5Actual,
					undefined,
					undefined,
					signal,
				);
			}
			throw error;
		}
	}

	/** Composite MD5 ETag of the source with this part size, or undefined unless the source is exactly the expected bytes. */
	private async computeSourceCompositeEtag(
		source: SnapshotByteSource,
		expectedSize: number,
		expectedSha256: string,
		partBytes: number,
		signal?: AbortSignal,
	): Promise<string | undefined> {
		if (!isReplayableByteSource(source)) return undefined;
		const composite = createHash("md5");
		const whole = createHash("sha256");
		let partCount = 0;
		let total = 0;
		for await (const chunk of iterateSourceChunks(source, partBytes, signal)) {
			composite.update(chunk.md5Bytes);
			whole.update(chunk.data);
			partCount += 1;
			total += chunk.data.byteLength;
		}
		if (total !== expectedSize || partCount === 0 || whole.digest("hex") !== expectedSha256) return undefined;
		return `${composite.digest("hex")}-${partCount}`;
	}

	/** Composite SHA-256 checksum of the source with this part size, or undefined unless the source is exactly the expected bytes. */
	private async computeSourceCompositeChecksumSha256(
		source: SnapshotByteSource,
		expectedSize: number,
		expectedSha256: string,
		partBytes: number,
		signal?: AbortSignal,
	): Promise<string | undefined> {
		if (!isReplayableByteSource(source)) return undefined;
		const composite = createHash("sha256");
		const whole = createHash("sha256");
		let partCount = 0;
		let total = 0;
		for await (const chunk of iterateSourceChunks(source, partBytes, signal)) {
			composite.update(createHash("sha256").update(chunk.data).digest());
			whole.update(chunk.data);
			partCount += 1;
			total += chunk.data.byteLength;
		}
		if (total !== expectedSize || partCount === 0 || whole.digest("hex") !== expectedSha256) return undefined;
		return `${composite.digest("base64")}-${partCount}`;
	}

	/** MD5 of the source, or undefined unless the source is exactly the expected bytes. */
	private async computeSourceMd5Hex(
		source: SnapshotByteSource,
		expectedSize: number,
		expectedSha256: string,
		signal?: AbortSignal,
	): Promise<string | undefined> {
		if (!isReplayableByteSource(source)) return undefined;
		const md5 = createHash("md5");
		const whole = createHash("sha256");
		let total = 0;
		for await (const chunk of iterateSourceChunks(source, 1024 * 1024, signal)) {
			md5.update(chunk.data);
			whole.update(chunk.data);
			total += chunk.data.byteLength;
		}
		if (total !== expectedSize || whole.digest("hex") !== expectedSha256) return undefined;
		return md5.digest("hex");
	}

	/** Streams the object through SHA-256 without buffering multi-GB payloads in memory (retrying mid-body drops). */
	private async verifyExistingBytesStreaming(
		key: string,
		expectedSize: number,
		expectedSha256: string,
		signal?: AbortSignal,
	): Promise<{ readonly ok: true; readonly etag?: string } | { readonly ok: false; readonly reason: string }> {
		const fullKey = this.fullKey(key);
		try {
			const presign = await this.isPresignedMode(signal);
			const consume = async (res: Response, reqSignal: AbortSignal) => {
				const etag = res.headers.get("etag") ?? undefined;
				const result = await verifyWebStreamSha256(
					res.body,
					expectedSize,
					expectedSha256,
					this.url,
					key,
					reqSignal,
				);
				return { etag, result };
			};
			const { etag, result } =
				presign !== undefined
					? await this.sendPresignedRequestWithBody(
							"get",
							key,
							{ method: "GET", bucket: this.parsed.bucket, key: fullKey },
							consume,
							{ signal },
						)
					: await this.sendS3RequestWithBody("get", key, "GET", this.buildObjectUrl(fullKey), consume, { signal });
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

	private async checkRawIntegrity(
		key: string,
		raw: S3RawObjectMeta | undefined,
		expectedSize: number,
		expectedSha256: string,
		expectedMd5Hex: string | undefined,
		expectedCompositeEtag: string | undefined,
		expectedCompositeChecksum: { readonly value: string; readonly ownLayout: boolean } | undefined,
		signal?: AbortSignal,
	): Promise<{ readonly ok: true; readonly etag?: string } | { readonly ok: false; readonly reason: string }> {
		if (raw === undefined) {
			return { ok: false, reason: "object missing after upload" };
		}
		if (raw.size !== expectedSize) {
			return { ok: false, reason: `size mismatch (stored ${raw.size}, expected ${expectedSize})` };
		}
		if (raw.metadataSha256 !== undefined && raw.metadataSha256 !== expectedSha256) {
			return {
				ok: false,
				reason: `the stored sha256 metadata differs from the expected ${expectedSha256}`,
			};
		}

		// A server-validated SHA-256 checksum (full-object, or multipart composite `<base64>-<parts>`) verifies the
		// object without a read-back, including on SSE-KMS, DSSE-KMS and SSE-C buckets.
		const expectedSha256Base64 = sha256HexToBase64(expectedSha256);
		if (raw.checksumSha256Base64 !== undefined) {
			const isCompositeReturned = S3_COMPOSITE_SHA256_PATTERN.test(raw.checksumSha256Base64);
			if (isCompositeReturned) {
				if (expectedCompositeChecksum !== undefined) {
					if (raw.checksumSha256Base64 === expectedCompositeChecksum.value) {
						if (raw.metadataSha256 === expectedSha256) {
							return { ok: true, etag: raw.etag };
						}
					} else if (expectedCompositeChecksum.ownLayout) {
						return {
							ok: false,
							reason: `the stored composite x-amz-checksum-sha256 differs from the expected ${expectedCompositeChecksum.value}`,
						};
					}
					// An object uploaded with another part size has another composite for the same bytes; read back below.
				}
			} else {
				if (raw.checksumSha256Base64 !== expectedSha256Base64) {
					return {
						ok: false,
						reason: `the stored x-amz-checksum-sha256 differs from the expected ${expectedSha256Base64}`,
					};
				}
				if (raw.metadataSha256 === expectedSha256) {
					return { ok: true, etag: raw.etag };
				}
			}
		}

		const isOpaque = isOpaqueS3EtagHeaders(raw.sseAlgorithm, raw.sseCustomerAlgorithm, this.options.s3?.kmsKeyId);
		const cleanEtag = stripEtagQuotes(raw.etag);
		let confirmedByEtag = false;
		if (!isOpaque && cleanEtag !== undefined) {
			if (S3_MD5_HEX_PATTERN.test(cleanEtag) && expectedMd5Hex !== undefined) {
				if (cleanEtag !== expectedMd5Hex) {
					return {
						ok: false,
						reason: `the stored ETag differs from the expected MD5 ${expectedMd5Hex}`,
					};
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
		return { ok: true, etag: raw.etag };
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

		// Check local verified-object memo keyed by (key, sha256, size, ETag) first; any write
		// to the object changes ETag, so a mismatch or missing memo falls back to full verification.
		if (
			raw.size === expectedSize &&
			(raw.metadataSha256 === undefined || raw.metadataSha256 === expectedSha256) &&
			(await this.verifiedMemo.has(key, expectedSha256, expectedSize, raw.etag))
		) {
			return {
				created: false,
				bytes: raw.size,
				etag: raw.etag,
				lastModified: raw.lastModified,
				storeNow: raw.storeNow,
			};
		}

		const isOpaque = isOpaqueS3EtagHeaders(raw.sseAlgorithm, raw.sseCustomerAlgorithm, this.options.s3?.kmsKeyId);
		const cleanEtag = stripEtagQuotes(raw.etag);
		const md5HexExpected =
			expectedMd5Hex ??
			(!isOpaque && cleanEtag !== undefined && S3_MD5_HEX_PATTERN.test(cleanEtag)
				? await this.computeSourceMd5Hex(source, expectedSize, expectedSha256, signal)
				: undefined);

		let compositeExpected = expectedCompositeEtag;
		const expectedPartBytes = this.effectivePartBytes(expectedSize);
		if (
			compositeExpected === undefined &&
			!isOpaque &&
			cleanEtag !== undefined &&
			S3_MULTIPART_ETAG_PATTERN.test(cleanEtag) &&
			raw.size === expectedSize
		) {
			const dash = cleanEtag.lastIndexOf("-");
			const partCount = Number(cleanEtag.slice(dash + 1));
			if (
				Number.isSafeInteger(partCount) &&
				partCount > 0 &&
				Math.ceil(expectedSize / expectedPartBytes) === partCount
			) {
				compositeExpected = await this.computeSourceCompositeEtag(
					source,
					expectedSize,
					expectedSha256,
					expectedPartBytes,
					signal,
				);
			}
		}

		let compositeChecksumExpected: { readonly value: string; readonly ownLayout: false } | undefined;
		if (
			raw.checksumSha256Base64 !== undefined &&
			S3_COMPOSITE_SHA256_PATTERN.test(raw.checksumSha256Base64) &&
			raw.size === expectedSize
		) {
			const dash = raw.checksumSha256Base64.lastIndexOf("-");
			const partCount = Number(raw.checksumSha256Base64.slice(dash + 1));
			if (
				Number.isSafeInteger(partCount) &&
				partCount > 0 &&
				Math.ceil(expectedSize / expectedPartBytes) === partCount
			) {
				const value = await this.computeSourceCompositeChecksumSha256(
					source,
					expectedSize,
					expectedSha256,
					expectedPartBytes,
					signal,
				);
				if (value !== undefined) compositeChecksumExpected = { value, ownLayout: false };
			}
		}

		const verified = await this.checkRawIntegrity(
			key,
			raw,
			expectedSize,
			expectedSha256,
			md5HexExpected,
			compositeExpected,
			compositeChecksumExpected,
			signal,
		);
		if (verified.ok) {
			await this.verifiedMemo.record(key, expectedSha256, expectedSize, verified.etag);
			return {
				created: false,
				bytes: raw.size,
				etag: verified.etag,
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
						compositeChecksumExpected,
						signal,
					);
					if (reCheck.ok && reRaw !== undefined) {
						return {
							created: false,
							bytes: reRaw.size,
							etag: reCheck.etag,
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
						}).catch((error: unknown) => this.explainHeadRefusal(key, fullKey, error, signal));
			return {
				size: Number(res.headers.get("content-length") ?? 0),
				reportedSize: reportedByteCount(res.headers.get("content-length")),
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

	/**
	 * A refused HEAD answer has no body, so it can't say whether the signature or a permission is wrong. One ranged GET
	 * of the same object, sent once and with its body released, gets the answer with its code; its error replaces the
	 * HEAD's only when it names a credential or storage cause or this machine's clock, and the caller's cancellation stands. Presigned requests
	 * aren't probed: each URL is signed for one method.
	 */
	private async explainHeadRefusal(
		key: string,
		fullKey: string,
		error: unknown,
		signal?: AbortSignal,
	): Promise<never> {
		if (!(error instanceof SnapshotStoreError) || error.statusCode !== 403 || error.code !== "access-denied")
			throw error;
		try {
			await this.sendS3RequestWithBody(
				"head",
				key,
				"GET",
				this.buildObjectUrl(fullKey),
				async (res) => {
					await res.body?.cancel().catch(() => {});
				},
				{ headers: { range: "bytes=0-0" }, signal, singleAttempt: true },
			);
		} catch (explained) {
			if (
				explained instanceof SnapshotStoreError &&
				(explained.code === "aborted" ||
					explained.code === "credentials-invalid" ||
					explained.code === "credentials-expired" ||
					explained.code === "storage-not-found" ||
					isClockSkewError(explained))
			) {
				throw explained;
			}
		}
		throw error;
	}

	async head(key: string, options?: { readonly signal?: AbortSignal }): Promise<SnapshotObjectMeta | undefined> {
		return surfacePresignFailure(this.headOperation(key, options));
	}

	async exists(key: string, options?: { readonly signal?: AbortSignal }): Promise<boolean> {
		return await storedByFirstByte(this, key, options?.signal);
	}

	private async headOperation(
		key: string,
		options?: { readonly signal?: AbortSignal },
	): Promise<SnapshotObjectMeta | undefined> {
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
		return surfacePresignFailure(this.getOperation(key, options));
	}

	private async getOperation(key: string, options?: SnapshotGetOptions): Promise<Uint8Array | undefined> {
		assertObjectSize(options?.sizeBytes, this.url, key);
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
			const consume = async (res: Response, reqSignal: AbortSignal) => {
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
			};
			const { bytes, etag } =
				presign !== undefined
					? await this.sendPresignedRequestWithBody(
							"get",
							key,
							{
								method: "GET",
								bucket: this.parsed.bucket,
								key: fullKey,
								headers: rangeHeader ? { range: rangeHeader } : undefined,
							},
							consume,
							{ signal: options?.signal },
						)
					: await this.sendS3RequestWithBody("get", key, "GET", this.buildObjectUrl(fullKey), consume, {
							headers: rangeHeader ? { range: rangeHeader } : undefined,
							signal: options?.signal,
						});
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
		return surfacePresignFailure(this.getToFileOperation(key, destPath, options));
	}

	private async getToFileOperation(
		key: string,
		destPath: string,
		options?: SnapshotGetToFileOptions,
	): Promise<boolean> {
		assertObjectSize(options?.sizeBytes, this.url, key);
		const fullKey = this.fullKey(key);
		const expectedSha256 =
			options?.expectedSha256 === null ? undefined : (options?.expectedSha256 ?? sha256FromDataObjectKey(key));
		const presign = await this.isPresignedMode(options?.signal);
		const concurrency = this.tuning.multipartConcurrency ?? DEFAULT_MULTIPART_CONCURRENCY;
		// An object whose size the caller knows and that one GET reads whole skips the HEAD: the GET's own size check
		// holds it to that size, and every HEAD costs a request and, since undici closes the connection after one, a
		// new connection for the next request.
		let raw: S3RawObjectMeta | undefined;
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
							// pin the ETag: a save re-stamping this object (a self-copy) can change it while the bytes stay.
							const headers: Record<string, string> = {
								range: rangeHeader,
								...(raw.etag !== undefined && expectedSha256 === undefined ? { "if-match": raw.etag } : {}),
							};
							const consume = async (res: Response, bodySignal: AbortSignal) => {
								if (res.headers.get("etag") !== raw.etag) rangesFromHeadVersion = false;
								return readRangePart(res, { start, endInclusive }, raw.size, this.url, key, bodySignal);
							};
							return presign !== undefined
								? this.sendPresignedRequestWithBody(
										"getToFile",
										key,
										{ method: "GET", bucket: this.parsed.bucket, key: fullKey, headers },
										consume,
										{ signal: reqSignal },
									)
								: this.sendS3RequestWithBody("getToFile", key, "GET", this.buildObjectUrl(fullKey), consume, {
										headers,
										signal: reqSignal,
									});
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
			const consume = async (res: Response, reqSignal: AbortSignal) => {
				assertResponseSize(res, options?.sizeBytes, this.url, key);
				const written = await consumeBody(res.body, (chunks) =>
					writeStreamToFileAtomic(chunks, destPath, {
						expectedSha256,
						expectedSize: options?.sizeBytes,
						storageUrl: this.url,
						key,
						sync: options?.sync,
						signal: reqSignal,
					}),
				);
				return { written, etag: res.headers.get("etag") ?? undefined };
			};
			const { written, etag } =
				presign !== undefined
					? await this.sendPresignedRequestWithBody(
							"getToFile",
							key,
							{ method: "GET", bucket: this.parsed.bucket, key: fullKey },
							consume,
							{ signal: options?.signal },
						)
					: await this.sendS3RequestWithBody("getToFile", key, "GET", this.buildObjectUrl(fullKey), consume, {
							signal: options?.signal,
						});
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
		const pageSize = Math.max(1, Math.min(options?.pageSize ?? DEFAULT_PAGE_SIZE, 1000));
		const query: Record<string, string> = {
			"list-type": "2",
			"max-keys": String(pageSize),
			...(fullPref ? { prefix: fullPref } : {}),
			...(options?.cursor ? { "continuation-token": options.cursor } : {}),
		};
		const res = await this.sendS3TextRequest("list", undefined, "GET", this.buildObjectUrl(undefined, query), {
			signal: options?.signal,
		});
		const storeNow = parseHttpDate(res.headers.get("date") ?? undefined) ?? this.lastResponseDate;
		const xml = res.text;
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
					const res = await this.sendS3TextRequest(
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
					const resXml = res.text;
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
		return surfacePresignFailure(this.touchOperation(key, options));
	}

	private async touchOperation(key: string, options?: SnapshotTouchOptions): Promise<boolean> {
		const fullKey = this.fullKey(key);
		const encodedSource = `/${encodeRfc3986(this.parsed.bucket)}/${fullKey
			.split("/")
			.map((seg) => encodeRfc3986(seg))
			.join("/")}`;
		const presign = await this.isPresignedMode(options?.signal);
		const consumeCopy = async (res: Response) => {
			const text = await res.text();
			throwUnlessCopyResult(text, "CopyObjectResult");
			return { headers: res.headers, text };
		};
		const sendCopy = (headers: Record<string, string>) =>
			presign !== undefined
				? this.sendPresignedRequestWithBody(
						"touch",
						key,
						{ method: "PUT", bucket: this.parsed.bucket, key: fullKey, headers },
						consumeCopy,
						{ signal: options?.signal },
					)
				: this.sendS3RequestWithBody("touch", key, "PUT", this.buildObjectUrl(fullKey), consumeCopy, {
						headers: { ...headers, ...this.sseHeaders() },
						signal: options?.signal,
					});
		try {
			// Every copy names the version that was checked (x-amz-copy-source-if-match), so the stamp never lands on
			// bytes that weren't checked. A copy that finds another version re-reads and re-checks it once.
			for (let attempt = 0; ; attempt++) {
				const raw = await this.headRaw(key, options?.signal);
				if (raw === undefined) return false;
				if (raw.size > S3_SINGLE_COPY_MAX_BYTES && presign !== undefined) {
					throw new SnapshotStoreError({
						code: "size-limit-exceeded",
						storageUrl: this.url,
						key,
						operation: "touch",
						summary: `Touching "${key}" (${raw.size} bytes) needs a multipart copy, which aws-presigned mode can't sign`,
						hint: "S3 copies less than 5 GiB in one request. Use aws-session credentials to touch larger objects.",
						retryable: false,
					});
				}
				const checkedEtag = await this.checkTouchSource(key, raw, options);
				const shaMeta = options?.expectedSha256 ?? raw.metadataSha256;
				const metaHeaders: Record<string, string> = {
					...(shaMeta !== undefined ? { "x-amz-meta-sha256": shaMeta } : {}),
					"x-amz-meta-touched_at": new Date().toISOString(),
				};
				try {
					if (raw.size > S3_SINGLE_COPY_MAX_BYTES) {
						return await this.touchByMultipartCopy(
							key,
							fullKey,
							encodedSource,
							raw.size,
							checkedEtag,
							metaHeaders,
							options?.signal,
						);
					}
					const copyRes = await sendCopy({
						"x-amz-copy-source": encodedSource,
						"x-amz-metadata-directive": "REPLACE",
						"x-amz-copy-source-if-match": checkedEtag,
						...metaHeaders,
					});
					const newEtag = extractXmlTag(copyRes.text, "ETag") ?? copyRes.headers.get("etag") ?? undefined;
					const shaForMemo = shaMeta ?? sha256FromDataObjectKey(key);
					if (shaForMemo !== undefined) {
						await this.verifiedMemo.rotateToken(key, shaForMemo, raw.size, checkedEtag, newEtag);
					}
					return true;
				} catch (copyErr) {
					if (attempt === 0 && copyErr instanceof SnapshotStoreError && copyErr.code === "precondition-failed") {
						continue;
					}
					throw copyErr;
				}
			}
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "not-found") return false;
			throw error;
		}
	}

	/**
	 * Returns the ETag of a version whose bytes `touch` may stamp. With `options.expectedSha256`, that is the HEAD's
	 * version when the verified memo or the server's SHA-256 checksum vouches for it, or else the version a GET
	 * streamed and hashed. Matching `x-amz-meta-sha256` alone proves nothing: a replacement can keep the metadata.
	 */
	private async checkTouchSource(key: string, raw: S3RawObjectMeta, options?: SnapshotTouchOptions): Promise<string> {
		const expectedSha256 = options?.expectedSha256;
		let checkedEtag = raw.etag;
		if (expectedSha256 !== undefined) {
			if (raw.metadataSha256 !== undefined && raw.metadataSha256 !== expectedSha256) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "touch",
					summary: `Checksum mismatch touching "${key}": expected SHA-256 ${expectedSha256}, metadata has ${raw.metadataSha256}`,
					hint: "Refusing to re-stamp an object whose recorded checksum does not match.",
					retryable: false,
				});
			}
			const vouched =
				raw.etag !== undefined &&
				(raw.checksumSha256Base64 === sha256HexToBase64(expectedSha256) ||
					(await this.verifiedMemo.has(key, expectedSha256, raw.size, raw.etag)));
			if (!vouched) {
				const check = await this.verifyExistingBytesStreaming(key, raw.size, expectedSha256, options?.signal);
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
				checkedEtag = check.etag;
			}
		}
		if (checkedEtag === undefined) {
			throw new SnapshotStoreError({
				code: "request-rejected",
				storageUrl: this.url,
				key,
				operation: "touch",
				summary: `S3 answered for "${key}" without an ETag, so touch can't name the version it checked`,
				hint: "Use an S3-compatible service that returns ETag headers on HEAD and GET.",
				retryable: false,
			});
		}
		return checkedEtag;
	}

	/**
	 * Re-stamps an object over S3's single CopyObject limit with a multipart UploadPartCopy. Every part and the
	 * completion are conditioned on `checkedEtag`, so a change to the object mid-copy aborts the upload instead of
	 * mixing versions or replacing a newer one.
	 */
	private async touchByMultipartCopy(
		key: string,
		fullKey: string,
		encodedSource: string,
		size: number,
		checkedEtag: string,
		metaHeaders: Readonly<Record<string, string>>,
		signal?: AbortSignal,
	): Promise<boolean> {
		const initRes = await this.sendS3TextRequest(
			"touch",
			key,
			"POST",
			this.buildObjectUrl(fullKey, { uploads: "" }),
			{
				headers: { ...metaHeaders, ...this.sseHeaders() },
				signal,
			},
		);
		const uploadId = extractXmlTag(initRes.text, "UploadId");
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
			for (let start = 0; start < size; start += S3_COPY_PART_BYTES) {
				const end = Math.min(start + S3_COPY_PART_BYTES - 1, size - 1);
				const copyRes = await this.sendS3RequestWithBody(
					"touch",
					key,
					"PUT",
					this.buildObjectUrl(fullKey, { partNumber: String(partNumber), uploadId }),
					async (res) => {
						const text = await res.text();
						throwUnlessCopyResult(text, "CopyPartResult");
						return { headers: res.headers, text };
					},
					{
						headers: {
							"x-amz-copy-source": encodedSource,
							"x-amz-copy-source-if-match": checkedEtag,
							"x-amz-copy-source-range": `bytes=${start}-${end}`,
						},
						signal,
					},
				);
				const copyEtag = extractXmlTag(copyRes.text, "ETag") ?? copyRes.headers.get("etag") ?? "";
				copiedParts.push({ partNumber, etag: copyEtag });
				partNumber += 1;
			}
			const completeXml =
				`<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>` +
				copiedParts
					.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`)
					.join("") +
				`</CompleteMultipartUpload>`;
			await this.sendS3RequestWithBody(
				"touch",
				key,
				"POST",
				this.buildObjectUrl(fullKey, { uploadId }),
				async (res) => throwUnlessCompleteResult(await res.text()),
				{
					headers: { "content-type": "application/xml", "if-match": checkedEtag },
					body: completeXml,
					signal,
				},
			);
			return true;
		} catch (error) {
			await this.abortMultipartBestEffort(fullKey, uploadId);
			throw error;
		}
	}

	async getHead(
		chainId: string,
		options?: { readonly signal?: AbortSignal },
	): Promise<SnapshotChainHeadState | undefined> {
		const key = chainHeadObjectKey(chainId);
		const meta = await this.head(key, { signal: options?.signal });
		if (meta === undefined) {
			// A HEAD answer has no body, so a missing bucket and a missing head both read 404 there. A GET names the
			// difference: it throws storage-not-found for a missing bucket.
			await this.get(key, { signal: options?.signal });
			return undefined;
		}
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
		return surfacePresignFailure(this.compareAndSwapHeadOperation(chainId, nextHead, options));
	}

	private async compareAndSwapHeadOperation(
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
		};

		try {
			const presign = await this.isPresignedMode(options.signal);
			const res =
				presign !== undefined
					? await this.sendPresignedRequest(
							"compareAndSwapHead",
							key,
							{ method: "PUT", bucket: this.parsed.bucket, key: fullKey, headers },
							{
								contentLength: payload.byteLength,
								bodyFactory: () => payload as unknown as RequestInit["body"],
								signal: options.signal,
							},
						)
					: await this.sendS3Request("compareAndSwapHead", key, "PUT", this.buildObjectUrl(fullKey), {
							headers: { ...headers, ...this.sseHeaders() },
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
		return surfacePresignFailure(this.writeProbeOperation(payload, signal));
	}

	private async writeProbeOperation(payload: Uint8Array, signal?: AbortSignal): Promise<void> {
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
