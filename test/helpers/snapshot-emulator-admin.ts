/**
 * Zero-SDK test administration helpers for Azurite, MinIO, and fake-gcs-server emulators.
 * Allows the conformance and fault-injection suites to run with zero cloud SDK packages installed.
 */

import { createHash, createHmac } from "node:crypto";

export const AZURITE_ACCOUNT_NAME = "devstoreaccount1";
export const AZURITE_ACCOUNT_KEY =
	"Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";
const AZURE_API_VERSION = "2023-11-03";
const EMPTY_SHA256_HEX = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function signAzureSharedKeyForTest(
	method: string,
	rawUrl: string,
	headers: Record<string, string>,
	accountName = AZURITE_ACCOUNT_NAME,
	accountKeyBase64 = AZURITE_ACCOUNT_KEY,
): string {
	const url = new URL(rawUrl);
	const lower: Record<string, string> = {};
	for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
	const rawLen = lower["content-length"] ?? "";
	const contentLength = rawLen === "0" ? "" : rawLen;
	const xMsLines = Object.entries(lower)
		.filter(([k]) => k.startsWith("x-ms-"))
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([k, v]) => `${k}:${v.replace(/\s+/gu, " ").trim()}`)
		.join("\n");
	const grouped = new Map<string, string[]>();
	for (const [k, v] of url.searchParams.entries()) {
		const lk = k.toLowerCase();
		const vals = grouped.get(lk) ?? [];
		vals.push(v);
		grouped.set(lk, vals);
	}
	const queryLines = [...grouped.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([k, vals]) => `${k}:${vals.sort().join(",")}`);
	const canonicalResource = [`/${accountName}${url.pathname}`, ...queryLines].join("\n");
	const stringToSign = [
		method.toUpperCase(),
		lower["content-encoding"] ?? "",
		lower["content-language"] ?? "",
		contentLength,
		lower["content-md5"] ?? "",
		lower["content-type"] ?? "",
		"",
		lower["if-modified-since"] ?? "",
		lower["if-match"] ?? "",
		lower["if-none-match"] ?? "",
		lower["if-unmodified-since"] ?? "",
		lower.range ?? "",
		xMsLines,
		canonicalResource,
	].join("\n");
	const sig = createHmac("sha256", Buffer.from(accountKeyBase64, "base64"))
		.update(stringToSign, "utf8")
		.digest("base64");
	return `SharedKey ${accountName}:${sig}`;
}

async function azuriteAdminRequest(
	method: string,
	rawUrl: string,
	headers: Record<string, string> = {},
	body?: Uint8Array | string,
): Promise<Response> {
	const allHeaders: Record<string, string> = {
		"x-ms-version": AZURE_API_VERSION,
		"x-ms-date": new Date().toUTCString(),
		...headers,
	};
	if (body !== undefined) {
		allHeaders["content-length"] = String(
			typeof body === "string" ? Buffer.byteLength(body, "utf8") : body.byteLength,
		);
	}
	allHeaders.authorization = signAzureSharedKeyForTest(method, rawUrl, allHeaders);
	return fetch(rawUrl, {
		method,
		headers: allHeaders,
		...(body !== undefined ? { body: body as unknown as RequestInit["body"] } : {}),
	});
}

/** Creates a container on Azurite (idempotent on 409 ContainerAlreadyExists) using plain HTTP SharedKey. */
export async function ensureAzuriteContainer(azuriteBaseUrl: string, containerName: string): Promise<void> {
	const base = azuriteBaseUrl.replace(/\/+$/u, "");
	const url = `${base}/${AZURITE_ACCOUNT_NAME}/${encodeURIComponent(containerName)}?restype=container`;
	const res = await azuriteAdminRequest("PUT", url);
	if (!res.ok && res.status !== 409) {
		throw new Error(`Azurite createContainer failed (${res.status}): ${await res.text()}`);
	}
}

/** Uploads raw bytes directly to Azurite to seed corrupt blobs for conditional repair tests. */
export async function azuritePutRawBlob(
	azuriteBaseUrl: string,
	containerName: string,
	blobName: string,
	bytes: Uint8Array,
	extraHeaders: Record<string, string> = {},
): Promise<void> {
	const base = azuriteBaseUrl.replace(/\/+$/u, "");
	const encoded = blobName.split("/").map(encodeURIComponent).join("/");
	const url = `${base}/${AZURITE_ACCOUNT_NAME}/${encodeURIComponent(containerName)}/${encoded}`;
	const res = await azuriteAdminRequest(
		"PUT",
		url,
		{ "x-ms-blob-type": "BlockBlob", "content-type": "application/octet-stream", ...extraHeaders },
		bytes,
	);
	if (!res.ok) {
		throw new Error(`Azurite putRawBlob failed (${res.status}): ${await res.text()}`);
	}
}

/** Stages a raw uncommitted block on Azurite to reproduce stale-uncommitted-block scenarios. */
export async function azuriteStageRawBlock(
	azuriteBaseUrl: string,
	containerName: string,
	blobName: string,
	blockIdBase64: string,
	bytes: Uint8Array,
): Promise<void> {
	const base = azuriteBaseUrl.replace(/\/+$/u, "");
	const encoded = blobName.split("/").map(encodeURIComponent).join("/");
	const url = `${base}/${AZURITE_ACCOUNT_NAME}/${encodeURIComponent(containerName)}/${encoded}?comp=block&blockid=${encodeURIComponent(blockIdBase64)}`;
	const res = await azuriteAdminRequest("PUT", url, { "content-type": "application/octet-stream" }, bytes);
	if (!res.ok) {
		throw new Error(`Azurite stageRawBlock failed (${res.status}): ${await res.text()}`);
	}
}

/** Commits a block list with an arbitrary client-declared x-ms-blob-content-md5 header. */
export async function azuriteCommitRawBlockList(
	azuriteBaseUrl: string,
	containerName: string,
	blobName: string,
	blockIds: readonly string[],
	extraHeaders: Record<string, string> = {},
): Promise<void> {
	const base = azuriteBaseUrl.replace(/\/+$/u, "");
	const encoded = blobName.split("/").map(encodeURIComponent).join("/");
	const url = `${base}/${AZURITE_ACCOUNT_NAME}/${encodeURIComponent(containerName)}/${encoded}?comp=blocklist`;
	const xml = `<?xml version="1.0" encoding="utf-8"?><BlockList>${blockIds.map((id) => `<Latest>${id}</Latest>`).join("")}</BlockList>`;
	const res = await azuriteAdminRequest("PUT", url, { "content-type": "application/xml", ...extraHeaders }, xml);
	if (!res.ok) {
		throw new Error(`Azurite commitRawBlockList failed (${res.status}): ${await res.text()}`);
	}
}

/** Generates a real Azure Blob Service Container SAS query string (e.g. `sp=rcw`, zero delete/list!) natively. */
export function generateAzuriteContainerSas(options: {
	readonly containerName: string;
	readonly permissions: string;
	readonly expiresOn: Date;
	readonly accountName?: string;
	readonly accountKey?: string;
}): string {
	const accountName = options.accountName ?? AZURITE_ACCOUNT_NAME;
	const accountKey = options.accountKey ?? AZURITE_ACCOUNT_KEY;
	const sv = AZURE_API_VERSION;
	const sr = "c";
	const sp = options.permissions;
	const se = options.expiresOn.toISOString().replace(/\.\d{3}Z$/u, "Z");
	const canonicalizedResource = `/blob/${accountName}/${options.containerName}`;
	// Service SAS string-to-sign for API version >= 2020-12-06 (18 newline-separated fields).
	const stringToSign = [
		sp, // signedPermissions
		"", // signedStart
		se, // signedExpiry
		canonicalizedResource, // canonicalizedResource
		"", // signedIdentifier
		"", // signedIP
		"", // signedProtocol
		sv, // signedVersion
		sr, // signedResource
		"", // signedSnapshotTime
		"", // signedEncryptionScope
		"", // rscc
		"", // rscd
		"", // rsce
		"", // rscl
		"", // rsct
	].join("\n");
	const sig = createHmac("sha256", Buffer.from(accountKey, "base64")).update(stringToSign, "utf8").digest("base64");
	const params = new URLSearchParams({ sv, sr, sp, se, sig });
	return params.toString();
}

/** Creates a bucket on MinIO / S3-compatible endpoint (idempotent on 409) using native SigV4 (zero SDK). */
export async function ensureMinioBucket(
	minioBaseUrl: string,
	bucketName: string,
	creds: { readonly accessKeyId?: string; readonly secretAccessKey?: string; readonly region?: string } = {},
): Promise<void> {
	const accessKeyId = creds.accessKeyId ?? "minioadmin";
	const secretAccessKey = creds.secretAccessKey ?? "minioadmin";
	const region = creds.region ?? "us-east-1";
	const rawUrl = `${minioBaseUrl.replace(/\/+$/u, "")}/${encodeURIComponent(bucketName)}`;
	const url = new URL(rawUrl);
	const now = new Date();
	const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/gu, "");
	const dateStamp = amzDate.slice(0, 8);
	const canonicalHeaders = `host:${url.host}\nx-amz-content-sha256:${EMPTY_SHA256_HEX}\nx-amz-date:${amzDate}\n`;
	const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
	const canonicalRequest = ["PUT", url.pathname, "", canonicalHeaders, signedHeaders, EMPTY_SHA256_HEX].join("\n");
	const scope = `${dateStamp}/${region}/s3/aws4_request`;
	const stringToSign = [
		"AWS4-HMAC-SHA256",
		amzDate,
		scope,
		createHash("sha256").update(canonicalRequest, "utf8").digest("hex"),
	].join("\n");
	const kDate = createHmac("sha256", `AWS4${secretAccessKey}`).update(dateStamp, "utf8").digest();
	const kRegion = createHmac("sha256", kDate).update(region, "utf8").digest();
	const kService = createHmac("sha256", kRegion).update("s3", "utf8").digest();
	const kSigning = createHmac("sha256", kService).update("aws4_request", "utf8").digest();
	const sig = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

	const res = await fetch(rawUrl, {
		method: "PUT",
		headers: {
			"x-amz-date": amzDate,
			"x-amz-content-sha256": EMPTY_SHA256_HEX,
			authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`,
		},
	});
	if (!res.ok && res.status !== 409) {
		throw new Error(`MinIO createBucket failed (${res.status}): ${await res.text()}`);
	}
}

/** Enables default SSE-KMS (`aws:kms`) encryption on a MinIO bucket using native SigV4 (zero SDK). */
export async function enableMinioBucketKmsDefault(
	minioBaseUrl: string,
	bucketName: string,
	kmsMasterKeyId: string,
	creds: { readonly accessKeyId?: string; readonly secretAccessKey?: string; readonly region?: string } = {},
): Promise<void> {
	const accessKeyId = creds.accessKeyId ?? "minioadmin";
	const secretAccessKey = creds.secretAccessKey ?? "minioadmin";
	const region = creds.region ?? "us-east-1";
	const body =
		`<?xml version="1.0" encoding="UTF-8"?>` +
		`<ServerSideEncryptionConfiguration><Rule><ApplyServerSideEncryptionByDefault>` +
		`<SSEAlgorithm>aws:kms</SSEAlgorithm><KMSMasterKeyID>${kmsMasterKeyId}</KMSMasterKeyID>` +
		`</ApplyServerSideEncryptionByDefault></Rule></ServerSideEncryptionConfiguration>`;
	const payloadHash = createHash("sha256").update(body, "utf8").digest("hex");
	const rawUrl = `${minioBaseUrl.replace(/\/+$/u, "")}/${encodeURIComponent(bucketName)}?encryption=`;
	const url = new URL(rawUrl);
	const now = new Date();
	const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/gu, "");
	const dateStamp = amzDate.slice(0, 8);
	const canonicalHeaders = `content-type:application/xml\nhost:${url.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
	const signedHeaders = "content-type;host;x-amz-content-sha256;x-amz-date";
	const canonicalRequest = ["PUT", url.pathname, "encryption=", canonicalHeaders, signedHeaders, payloadHash].join(
		"\n",
	);
	const scope = `${dateStamp}/${region}/s3/aws4_request`;
	const stringToSign = [
		"AWS4-HMAC-SHA256",
		amzDate,
		scope,
		createHash("sha256").update(canonicalRequest, "utf8").digest("hex"),
	].join("\n");
	const kDate = createHmac("sha256", `AWS4${secretAccessKey}`).update(dateStamp, "utf8").digest();
	const kRegion = createHmac("sha256", kDate).update(region, "utf8").digest();
	const kService = createHmac("sha256", kRegion).update("s3", "utf8").digest();
	const kSigning = createHmac("sha256", kService).update("aws4_request", "utf8").digest();
	const sig = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

	const res = await fetch(rawUrl, {
		method: "PUT",
		headers: {
			"content-type": "application/xml",
			"x-amz-date": amzDate,
			"x-amz-content-sha256": payloadHash,
			authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`,
		},
		body,
	});
	if (!res.ok) {
		throw new Error(`MinIO putBucketEncryption failed (${res.status}): ${await res.text()}`);
	}
}

function encodeRfc3986ForTest(value: string): string {
	return encodeURIComponent(value).replace(/[!'()*]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Presigns one path-style request to a MinIO / S3-compatible endpoint with SigV4 query authentication (zero SDK),
 * the way a host's `aws-presigned` callback would. Every header in `request.headers` is signed, so the client must
 * send exactly those header values.
 */
export function presignMinioRequestForTest(
	minioBaseUrl: string,
	request: {
		readonly method: string;
		readonly bucket: string;
		readonly key: string;
		readonly headers?: Readonly<Record<string, string>>;
		readonly query?: Readonly<Record<string, string>>;
	},
	options: {
		readonly expiresInSeconds: number;
		readonly accessKeyId?: string;
		readonly secretAccessKey?: string;
		readonly region?: string;
	},
): string {
	const accessKeyId = options.accessKeyId ?? "minioadmin";
	const secretAccessKey = options.secretAccessKey ?? "minioadmin";
	const region = options.region ?? "us-east-1";
	const base = new URL(minioBaseUrl);
	const canonicalUri = `/${encodeRfc3986ForTest(request.bucket)}/${request.key.split("/").map(encodeRfc3986ForTest).join("/")}`;
	const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/gu, "");
	const dateStamp = amzDate.slice(0, 8);
	const scope = `${dateStamp}/${region}/s3/aws4_request`;
	const headers = new Map<string, string>([["host", base.host]]);
	for (const [name, value] of Object.entries(request.headers ?? {})) {
		headers.set(name.toLowerCase(), value.trim().replace(/\s+/gu, " "));
	}
	const signedNames = [...headers.keys()].sort();
	const signedHeaders = signedNames.join(";");
	const params: Record<string, string> = {
		...(request.query ?? {}),
		"X-Amz-Algorithm": "AWS4-HMAC-SHA256",
		"X-Amz-Credential": `${accessKeyId}/${scope}`,
		"X-Amz-Date": amzDate,
		"X-Amz-Expires": String(options.expiresInSeconds),
		"X-Amz-SignedHeaders": signedHeaders,
	};
	const canonicalQuery = Object.keys(params)
		.sort()
		.map((name) => `${encodeRfc3986ForTest(name)}=${encodeRfc3986ForTest(params[name]!)}`)
		.join("&");
	const canonicalHeaders = signedNames.map((name) => `${name}:${headers.get(name)}\n`).join("");
	const canonicalRequest = [
		request.method,
		canonicalUri,
		canonicalQuery,
		canonicalHeaders,
		signedHeaders,
		"UNSIGNED-PAYLOAD",
	].join("\n");
	const stringToSign = [
		"AWS4-HMAC-SHA256",
		amzDate,
		scope,
		createHash("sha256").update(canonicalRequest, "utf8").digest("hex"),
	].join("\n");
	const kDate = createHmac("sha256", `AWS4${secretAccessKey}`).update(dateStamp, "utf8").digest();
	const kRegion = createHmac("sha256", kDate).update(region, "utf8").digest();
	const kService = createHmac("sha256", kRegion).update("s3", "utf8").digest();
	const kSigning = createHmac("sha256", kService).update("aws4_request", "utf8").digest();
	const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
	return `${base.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}
