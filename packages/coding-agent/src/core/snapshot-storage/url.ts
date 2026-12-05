/**
 * URL parser and validator for snapshot object storage.
 *
 * Supported schemes:
 * - Local filesystem (explicit only): `file:///abs/path` (or `file:///C:/path`)
 * - Azure Blob / ADLS Gen2:
 *   - `az://<account>/<container>[/<prefix>]`
 *   - `abfss://<container>@<account>.dfs.core.windows.net[/<prefix>]` (and `abfs://`)
 *   - `https://<account>.blob.core.windows.net/<container>[/<prefix>]`
 *   - `https://<account>.dfs.core.windows.net/<container>[/<prefix>]`
 * - Amazon S3 and S3-compatible stores: `s3://<bucket>[/<prefix>]`
 * - Google Cloud Storage: `gs://<bucket>[/<prefix>]`
 *
 * Credentials embedded in URLs (userinfo passwords, SAS query strings, AWS/GCS signed query
 * parameters) are always rejected so secrets never reach settings.json, logs, or session pointers.
 */

import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	SNAPSHOT_CLOUD_STORAGE_DOCS_URL,
	SnapshotConfigError,
	type SnapshotConfigSource,
	storageNotConfiguredError,
} from "./errors.js";
import type { SnapshotStorageKind } from "./types.js";

export interface ParsedLocalStorageUrl {
	readonly storageType: "local";
	readonly rootDir: string;
	readonly canonicalUrl: string;
}

export interface ParsedAzureStorageUrl {
	readonly storageType: "azure";
	readonly account: string;
	readonly container: string;
	readonly prefix: string;
	/** Endpoint base URL without container/prefix (normalized to blob.core.windows.net unless custom). */
	readonly endpoint: string;
	/** True when configured with ADLS Gen2 / HNS scheme or dfs.core.windows.net host. */
	readonly isAdlsGen2: boolean;
	readonly canonicalUrl: string;
}

export interface ParsedS3StorageUrl {
	readonly storageType: "s3";
	readonly bucket: string;
	readonly prefix: string;
	readonly canonicalUrl: string;
}

export interface ParsedGcsStorageUrl {
	readonly storageType: "gcs";
	readonly bucket: string;
	readonly prefix: string;
	readonly canonicalUrl: string;
}

export type ParsedSnapshotStorageUrl =
	| ParsedLocalStorageUrl
	| ParsedAzureStorageUrl
	| ParsedS3StorageUrl
	| ParsedGcsStorageUrl;

const SUPPORTED_URL_EXAMPLES =
	"Use an az://<account>/<container>[/<prefix>], abfss://<container>@<account>.dfs.core.windows.net[/<prefix>], " +
	"https://<account>.blob.core.windows.net/<container>[/<prefix>], s3://<bucket>[/<prefix>], gs://<bucket>[/<prefix>], " +
	`or file:///path/to/snapshots URL. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`;

const FORBIDDEN_QUERY_PARAMS = new Set([
	"sig",
	"sv",
	"se",
	"st",
	"sp",
	"spr",
	"srt",
	"ss",
	"skoid",
	"sktid",
	"x-amz-signature",
	"x-amz-credential",
	"x-amz-security-token",
	"x-goog-signature",
	"x-goog-credential",
	"access_token",
	"token",
	"password",
	"secret",
	"key",
	"access_key",
	"secret_key",
	"accountkey",
]);

function invalidUrl(
	source: SnapshotConfigSource,
	field: string,
	summary: string,
	hint = SUPPORTED_URL_EXAMPLES,
): never {
	throw new SnapshotConfigError({
		code: "bad-storage-url",
		source,
		field,
		summary,
		hint,
	});
}

function credentialInUrl(source: SnapshotConfigSource, field: string, detail: string): never {
	throw new SnapshotConfigError({
		code: "credential-in-config",
		source,
		field,
		summary: `The snapshot storage URL contains a credential (${detail})`,
		hint:
			"Put the credential-free URL in snapshots.storage and supply credentials through your cloud's standard credential chain " +
			`(DefaultAzureCredential, AWS credentials/profile/IMDS, or Google ADC), or via ATOMIC_SNAPSHOTS_CREDENTIAL_FILE / --snapshots-credential-file. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
	});
}

function assertNoEmbeddedCredentials(parsed: URL, source: SnapshotConfigSource, field: string): void {
	if (parsed.password !== "") {
		credentialInUrl(source, field, "URL password");
	}
	if (parsed.protocol !== "abfs:" && parsed.protocol !== "abfss:" && parsed.username !== "") {
		credentialInUrl(source, field, "URL userinfo");
	}
	for (const key of parsed.searchParams.keys()) {
		if (FORBIDDEN_QUERY_PARAMS.has(key.toLowerCase())) {
			credentialInUrl(source, field, `query parameter "${key}"`);
		}
	}
	if (parsed.search !== "") {
		invalidUrl(
			source,
			field,
			`Snapshot storage URL must not include query parameters ("${parsed.search}")`,
			"Pass only the storage location in snapshots.storage; put tuning options under snapshots.* and credentials in your cloud credential chain or ATOMIC_SNAPSHOTS_CREDENTIAL_FILE.",
		);
	}
	if (parsed.hash !== "") {
		invalidUrl(source, field, "Snapshot storage URL must not include a URL fragment (#...)");
	}
}

function normalizePrefix(rawPath: string, source: SnapshotConfigSource, field: string): string {
	const stripped = rawPath.replace(/^\/+|\/+$/gu, "");
	if (stripped === "") return "";
	if (stripped.includes("\\") || stripped.includes("\0") || stripped.includes("//")) {
		invalidUrl(source, field, `Snapshot storage prefix "${stripped}" contains invalid path characters`);
	}
	const segments = stripped.split("/");
	for (const segment of segments) {
		if (segment === "" || segment === "." || segment === "..") {
			invalidUrl(source, field, `Snapshot storage prefix "${stripped}" must not contain "." or ".." segments`);
		}
	}
	return segments.join("/");
}

function safeDecodeComponent(raw: string, source: SnapshotConfigSource, field: string): string {
	try {
		return decodeURIComponent(raw);
	} catch (error) {
		throw new SnapshotConfigError({
			code: "bad-storage-url",
			source,
			field,
			summary: `Invalid percent-encoding "${raw}" in snapshot storage URL`,
			hint: "Ensure URL path segments use valid %XX hexadecimal escape sequences.",
			cause: error,
		});
	}
}

function validateBucketOrContainerName(
	name: string,
	label: string,
	source: SnapshotConfigSource,
	field: string,
): string {
	if (name.length < 3 || name.length > 63 || !/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/u.test(name)) {
		const article = /^[aeiou]|^s3\b/iu.test(label) ? "An" : "A";
		invalidUrl(
			source,
			field,
			`Invalid ${label} name "${name}" in snapshot storage URL`,
			`${article} ${label} name must be 3-63 lowercase letters, digits, dots, or hyphens.`,
		);
	}
	return name;
}

function validateAzureAccountName(account: string, source: SnapshotConfigSource, field: string): string {
	if (account.length < 3 || account.length > 24 || !/^[a-z0-9]+$/u.test(account)) {
		invalidUrl(
			source,
			field,
			`Invalid Azure storage account name "${account}"`,
			"An Azure storage account name must be 3-24 lowercase letters and digits.",
		);
	}
	return account;
}

/**
 * Parses and strictly validates a `snapshots.storage` URL.
 */
export function parseSnapshotStorageUrl(
	rawUrl: string | undefined,
	source: SnapshotConfigSource = "settings",
	field = "snapshots.storage",
): ParsedSnapshotStorageUrl {
	if (rawUrl === undefined || rawUrl.trim() === "") {
		throw storageNotConfiguredError(source);
	}
	const trimmed = rawUrl.trim();
	if (trimmed.includes("\0")) {
		invalidUrl(source, field, "Snapshot storage URL contains a NUL byte");
	}
	const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//u.exec(trimmed);
	if (schemeMatch !== null) {
		const rawScheme = schemeMatch[1]!.toLowerCase();
		if (rawScheme === "postgres" || rawScheme === "postgresql" || rawScheme === "sqlite" || rawScheme === "sql") {
			invalidUrl(
				source,
				field,
				`Database URLs (${rawScheme}://) are not supported for snapshot storage`,
				`Snapshot data is stored in object storage or a local directory, never in SQLite or PostgreSQL. ${SUPPORTED_URL_EXAMPLES}`,
			);
		}
	}
	// Check raw path segments before `new URL()` collapses `.` and `..` segments.
	const rawWithoutQuery = trimmed.split(/[?#]/u, 1)[0] ?? trimmed;
	const afterAuthority = rawWithoutQuery.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*/u, "");
	if (afterAuthority.includes("\\") || /(?:^|\/)\.\.?(?:\/|$)/u.test(afterAuthority)) {
		invalidUrl(
			source,
			field,
			`Snapshot storage URL "${trimmed}" must not contain ".", "..", or backslash path segments`,
		);
	}

	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch (error) {
		throw new SnapshotConfigError({
			code: "bad-storage-url",
			source,
			field,
			summary: `Invalid snapshot storage URL "${trimmed}"`,
			hint: SUPPORTED_URL_EXAMPLES,
			cause: error,
		});
	}

	assertNoEmbeddedCredentials(parsed, source, field);

	const scheme = parsed.protocol.slice(0, -1).toLowerCase();

	if (scheme === "file") {
		if (parsed.hostname !== "" && parsed.hostname !== "localhost" && !/^[a-zA-Z]:$/u.test(parsed.hostname)) {
			invalidUrl(
				source,
				field,
				`Local snapshot storage URL must point to a local path, not remote host "${parsed.hostname}"`,
			);
		}
		let fsPath: string;
		try {
			fsPath = fileURLToPath(parsed);
		} catch (error) {
			throw new SnapshotConfigError({
				code: "bad-storage-url",
				source,
				field,
				summary: `Invalid local file:// snapshot storage URL "${trimmed}"`,
				hint: "Use an absolute local path such as file:///var/lib/atomic/snapshots (or file:///C:/atomic/snapshots on Windows).",
				cause: error,
			});
		}
		if (!isAbsolute(fsPath)) {
			invalidUrl(source, field, `Local snapshot storage path "${fsPath}" must be absolute`);
		}
		const rootDir = resolve(fsPath);
		const normalizedForUrl = rootDir.replaceAll("\\", "/");
		const canonicalUrl = normalizedForUrl.startsWith("/")
			? `file://${normalizedForUrl}`
			: `file:///${normalizedForUrl}`;
		return {
			storageType: "local",
			rootDir,
			canonicalUrl,
		};
	}

	if (scheme === "s3") {
		const bucket = validateBucketOrContainerName(parsed.hostname.toLowerCase(), "S3 bucket", source, field);
		const prefix = normalizePrefix(safeDecodeComponent(parsed.pathname, source, field), source, field);
		return {
			storageType: "s3",
			bucket,
			prefix,
			canonicalUrl: prefix ? `s3://${bucket}/${prefix}` : `s3://${bucket}`,
		};
	}

	if (scheme === "gs") {
		const bucket = validateBucketOrContainerName(parsed.hostname.toLowerCase(), "GCS bucket", source, field);
		const prefix = normalizePrefix(safeDecodeComponent(parsed.pathname, source, field), source, field);
		return {
			storageType: "gcs",
			bucket,
			prefix,
			canonicalUrl: prefix ? `gs://${bucket}/${prefix}` : `gs://${bucket}`,
		};
	}

	if (scheme === "az") {
		const account = validateAzureAccountName(parsed.hostname.toLowerCase(), source, field);
		const pathParts = safeDecodeComponent(parsed.pathname, source, field)
			.replace(/^\/+|\/+$/gu, "")
			.split("/")
			.filter((part) => part.length > 0);
		const containerName = pathParts[0];
		if (containerName === undefined) {
			invalidUrl(
				source,
				field,
				`Azure snapshot storage URL "${trimmed}" is missing a container name`,
				"Use az://<account>/<container>[/<prefix>], for example az://myaccount/atomic-snapshots.",
			);
		}
		const container = validateBucketOrContainerName(containerName.toLowerCase(), "Azure container", source, field);
		const prefix = normalizePrefix(pathParts.slice(1).join("/"), source, field);
		const endpoint = `https://${account}.blob.core.windows.net`;
		return {
			storageType: "azure",
			account,
			container,
			prefix,
			endpoint,
			isAdlsGen2: false,
			canonicalUrl: prefix ? `az://${account}/${container}/${prefix}` : `az://${account}/${container}`,
		};
	}

	if (scheme === "abfss" || scheme === "abfs") {
		const containerRaw = safeDecodeComponent(parsed.username, source, field);
		const host = parsed.hostname.toLowerCase();
		const adlsMatch = /^([a-z0-9]{3,24})\.(dfs|blob)\.core\.windows\.net$/u.exec(host);
		if (!containerRaw || !adlsMatch) {
			invalidUrl(
				source,
				field,
				`Invalid ADLS Gen2 snapshot storage URL "${trimmed}"`,
				"Use abfss://<container>@<account>.dfs.core.windows.net[/<prefix>].",
			);
		}
		const account = validateAzureAccountName(adlsMatch[1]!, source, field);
		const container = validateBucketOrContainerName(containerRaw.toLowerCase(), "Azure container", source, field);
		const prefix = normalizePrefix(safeDecodeComponent(parsed.pathname, source, field), source, field);
		const endpoint = `https://${account}.blob.core.windows.net`;
		return {
			storageType: "azure",
			account,
			container,
			prefix,
			endpoint,
			isAdlsGen2: true,
			canonicalUrl: prefix
				? `abfss://${container}@${account}.dfs.core.windows.net/${prefix}`
				: `abfss://${container}@${account}.dfs.core.windows.net`,
		};
	}

	if (scheme === "https") {
		const host = parsed.hostname.toLowerCase();
		const azureMatch = /^([a-z0-9]{3,24})\.(blob|dfs)\.core\.windows\.net$/u.exec(host);
		if (!azureMatch) {
			invalidUrl(
				source,
				field,
				`Unsupported HTTPS snapshot storage host "${parsed.hostname}"`,
				"HTTPS snapshot storage URLs are supported for Azure Blob and ADLS Gen2 " +
					"(https://<account>.blob.core.windows.net/<container>[/<prefix>] or https://<account>.dfs.core.windows.net/<container>[/<prefix>]). " +
					"For S3-compatible endpoints (MinIO, R2, B2), use s3://<bucket>[/<prefix>] with snapshots.s3.endpoint or AWS_ENDPOINT_URL_S3.",
			);
		}
		const account = validateAzureAccountName(azureMatch[1]!, source, field);
		const isAdlsGen2 = azureMatch[2] === "dfs";
		const pathParts = safeDecodeComponent(parsed.pathname, source, field)
			.replace(/^\/+|\/+$/gu, "")
			.split("/")
			.filter((part) => part.length > 0);
		const containerName = pathParts[0];
		if (containerName === undefined) {
			invalidUrl(
				source,
				field,
				`Azure snapshot storage URL "${trimmed}" is missing a container name`,
				`Use https://${account}.${azureMatch[2]}.core.windows.net/<container>[/<prefix>].`,
			);
		}
		const container = validateBucketOrContainerName(containerName.toLowerCase(), "Azure container", source, field);
		const prefix = normalizePrefix(pathParts.slice(1).join("/"), source, field);
		const endpoint = `https://${account}.blob.core.windows.net`;
		const hostLabel = isAdlsGen2 ? "dfs" : "blob";
		return {
			storageType: "azure",
			account,
			container,
			prefix,
			endpoint,
			isAdlsGen2,
			canonicalUrl: prefix
				? `https://${account}.${hostLabel}.core.windows.net/${container}/${prefix}`
				: `https://${account}.${hostLabel}.core.windows.net/${container}`,
		};
	}

	if (scheme === "postgres" || scheme === "postgresql" || scheme === "sqlite" || scheme === "sql") {
		invalidUrl(
			source,
			field,
			`Database URLs (${scheme}://) are not supported for snapshot storage`,
			`Snapshot data is stored in object storage or a local directory, never in SQLite or PostgreSQL. ${SUPPORTED_URL_EXAMPLES}`,
		);
	}

	invalidUrl(source, field, `Unsupported snapshot storage URL scheme "${scheme}://"`);
}

/** Returns the storage kind for a valid URL without opening any connections. */
export function snapshotStorageKindOf(url: string): SnapshotStorageKind {
	return parseSnapshotStorageUrl(url).storageType;
}
