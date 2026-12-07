/**
 * URL parser and validator for snapshot object storage.
 *
 * Supported schemes:
 * - Local filesystem (explicit only): `file:///abs/path` or `file://localhost/abs/path` (or `file:///C:/path`)
 * - Azure Blob / ADLS Gen2:
 *   - `az://<account>/<container>[/<prefix>]`
 *   - `abfss://<container>@<account>.dfs.core.windows.net[/<prefix>]` (and `abfs://`)
 *   - `https://<account>.blob.core.windows.net/<container>[/<prefix>]`
 *   - `https://<account>.dfs.core.windows.net/<container>[/<prefix>]`
 * - Amazon S3 and S3-compatible stores: `s3://<bucket>[/<prefix>]`
 * - Google Cloud Storage: `gs://<bucket>[/<prefix>]`
 *
 * The parser splits the URL once and percent-decodes each path segment once. The canonical URL
 * percent-encodes each segment again, so parsing a canonical URL returns the same location.
 *
 * Credentials embedded in URLs (userinfo passwords, SAS query strings, AWS/GCS signed query
 * parameters) are always rejected so secrets never reach settings.json, logs, or session pointers.
 * Parse errors never quote the URL or any part of it.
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

const LOCAL_PATH_HINT =
	"Use file:// followed by an absolute folder path, such as file:///var/lib/atomic/snapshots " +
	"(or file:///C:/atomic/snapshots on Windows).";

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

const DATABASE_SCHEMES = new Set(["postgres", "postgresql", "sqlite", "sql"]);
const CLOUD_SCHEMES = new Set(["s3", "gs", "az", "abfs", "abfss", "https"]);

const SCHEME_PREFIX = /^([A-Za-z][A-Za-z0-9+.-]*):/u;
/** RFC 3986 appendix B, limited to URLs with an authority: scheme, authority, path, query, fragment. */
const URL_PARTS = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/su;
const BACKSLASH_OR_CONTROL = /[\\\p{Cc}]/u;
const CONTROL_CHARACTER = /\p{Cc}/u;
const WINDOWS_DRIVE = /^[A-Za-z]:$/u;
const WINDOWS_RESERVED_CHARACTER = /[<>:"|?*]/u;
const WINDOWS_DEVICE_STEM = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/iu;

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
			`(DefaultAzureCredential, AWS credentials/profile/IMDS, or Google ADC), or via ATOMIC_SNAPSHOTS_CREDENTIAL_FILE (or --credential-file on an atomic snapshots command). See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
	});
}

function assertNoEmbeddedCredentials(
	scheme: string,
	userinfo: string | undefined,
	query: string | undefined,
	fragment: string | undefined,
	source: SnapshotConfigSource,
	field: string,
): void {
	if (userinfo !== undefined) {
		if (userinfo.includes(":")) {
			credentialInUrl(source, field, "URL password");
		}
		if (scheme !== "abfs" && scheme !== "abfss") {
			credentialInUrl(source, field, "URL userinfo");
		}
	}
	if (query !== undefined) {
		for (const name of new URLSearchParams(query).keys()) {
			const lowerName = name.toLowerCase();
			if (FORBIDDEN_QUERY_PARAMS.has(lowerName)) {
				credentialInUrl(source, field, `query parameter "${lowerName}"`);
			}
		}
		invalidUrl(
			source,
			field,
			"Snapshot storage URL must not include query parameters",
			"Pass only the storage location in snapshots.storage; put tuning options under snapshots.* and credentials in your cloud credential chain or ATOMIC_SNAPSHOTS_CREDENTIAL_FILE.",
		);
	}
	if (fragment !== undefined) {
		invalidUrl(source, field, "Snapshot storage URL must not include a URL fragment (#...)");
	}
}

/** Lowercases ASCII letters only, so a letter such as U+212A KELVIN SIGN never becomes a valid ASCII name. */
function asciiLowerCase(text: string): string {
	return text.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());
}

/** Percent-encodes every character outside RFC 3986 `pchar`, so one decode returns the segment. */
function encodePathSegment(segment: string): string {
	return encodeURIComponent(segment).replace(/%(?:24|26|2B|2C|3A|3B|3D|40)/gu, (pchar) => decodeURIComponent(pchar));
}

function encodePath(segments: readonly string[]): string {
	return segments.map((segment) => `/${encodePathSegment(segment)}`).join("");
}

/**
 * Splits a raw URL path on its literal "/" separators and decodes each segment exactly once.
 * Leading and trailing slashes are ignored; every other segment must stay a single, non-empty name.
 */
function decodePathSegments(rawPath: string, source: SnapshotConfigSource, field: string, hint: string): string[] {
	const parts = rawPath.split("/");
	let start = 0;
	let end = parts.length;
	while (start < end && parts[start] === "") start++;
	while (end > start && parts[end - 1] === "") end--;
	return parts.slice(start, end).map((raw) => {
		if (raw === "") {
			invalidUrl(source, field, 'Snapshot storage URL path must not contain empty segments ("//")', hint);
		}
		let segment: string;
		try {
			segment = decodeURIComponent(raw);
		} catch {
			invalidUrl(
				source,
				field,
				"Snapshot storage URL path has an invalid percent-encoding; write each escape as % and two hexadecimal digits of UTF-8 text",
				hint,
			);
		}
		if (segment === "." || segment === "..") {
			invalidUrl(
				source,
				field,
				'Snapshot storage URL path must not contain "." or ".." segments, including encoded ones such as %2e%2e',
				hint,
			);
		}
		if (segment.includes("/") || segment.includes("\\")) {
			invalidUrl(
				source,
				field,
				'Snapshot storage URL path segments must not contain an encoded "/" or "\\" (%2F or %5C)',
				hint,
			);
		}
		if (CONTROL_CHARACTER.test(segment) || !segment.isWellFormed()) {
			invalidUrl(
				source,
				field,
				"Snapshot storage URL path must not contain control characters or unpaired surrogates, including encoded ones such as %00",
				hint,
			);
		}
		return segment;
	});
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
			`Invalid ${label} name in snapshot storage URL`,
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
			"Invalid Azure storage account name in snapshot storage URL",
			"An Azure storage account name must be 3-24 lowercase letters and digits.",
		);
	}
	return account;
}

/** Windows opens a device for its name before the first "." or ":", ignoring trailing spaces (`nul .txt`, `CONIN$`). */
function isWindowsDeviceName(segment: string): boolean {
	const stem = segment.split(/[.:]/u, 1)[0]!.replace(/ +$/u, "");
	return WINDOWS_DEVICE_STEM.test(stem);
}

function assertWindowsFolderNames(segments: readonly string[], source: SnapshotConfigSource, field: string): void {
	for (const [index, segment] of segments.entries()) {
		if (index === 0 && WINDOWS_DRIVE.test(segment)) continue;
		if (
			WINDOWS_RESERVED_CHARACTER.test(segment) ||
			segment.endsWith(".") ||
			segment.endsWith(" ") ||
			isWindowsDeviceName(segment)
		) {
			invalidUrl(
				source,
				field,
				'Local snapshot storage path has a folder name that Windows changes or reserves (a trailing "." or space, one of < > : " | ? *, or a device name such as CON or NUL)',
				LOCAL_PATH_HINT,
			);
		}
	}
}

function localCanonicalUrl(rootDir: string): string {
	const slashed = process.platform === "win32" ? rootDir.replaceAll("\\", "/") : rootDir;
	const encoded = slashed.split("/").map(encodePathSegment).join("/");
	return encoded.startsWith("/") ? `file://${encoded}` : `file:///${encoded}`;
}

function parseLocalStorageUrl(
	host: string,
	rawPath: string,
	source: SnapshotConfigSource,
	field: string,
): ParsedLocalStorageUrl {
	const lowerHost = asciiLowerCase(host);
	if (lowerHost !== "" && lowerHost !== "localhost") {
		invalidUrl(
			source,
			field,
			"Local snapshot storage URL must point to a folder on this machine, not a remote host",
			LOCAL_PATH_HINT,
		);
	}
	if (rawPath.startsWith("//")) {
		invalidUrl(
			source,
			field,
			"Local snapshot storage URL must have exactly three slashes before the path; UNC paths are not supported",
			LOCAL_PATH_HINT,
		);
	}
	const segments = decodePathSegments(rawPath, source, field, LOCAL_PATH_HINT);
	if (process.platform === "win32") {
		assertWindowsFolderNames(segments, source, field);
	}
	if (segments.length === 0) {
		invalidUrl(
			source,
			field,
			"Local snapshot storage URL must name a folder below the filesystem root, not an empty path or the root itself",
			LOCAL_PATH_HINT,
		);
	}
	let fsPath: string;
	try {
		fsPath = fileURLToPath(`file:///${segments.map(encodePathSegment).join("/")}/`);
	} catch {
		fsPath = "";
	}
	if (fsPath === "" || !isAbsolute(fsPath)) {
		invalidUrl(source, field, "Local snapshot storage URL must name an absolute folder path", LOCAL_PATH_HINT);
	}
	const rootDir = resolve(fsPath);
	if (resolve(rootDir, "..") === rootDir) {
		invalidUrl(
			source,
			field,
			"Local snapshot storage URL must name a folder below the filesystem root, not an empty path or the root itself",
			LOCAL_PATH_HINT,
		);
	}
	return { storageType: "local", rootDir, canonicalUrl: localCanonicalUrl(rootDir) };
}

/**
 * Where a store's objects are, the same for every URL spelling of one store: an Azure container and prefix on one
 * endpoint (`az://`, `abfss://` and `https://` alike), a bucket and prefix, or a local folder.
 */
export function snapshotStoreLocation(parsed: ParsedSnapshotStorageUrl): string {
	switch (parsed.storageType) {
		case "azure":
			return `azure\0${parsed.endpoint}\0${parsed.container}\0${parsed.prefix}`;
		case "s3":
		case "gcs":
			return `${parsed.storageType}\0${parsed.bucket}\0${parsed.prefix}`;
		case "local":
			return parsed.canonicalUrl;
	}
}

/**
 * Parses and strictly validates a `snapshots.storage` URL. Whitespace around the whole URL is ignored; a name that ends
 * with a space must spell it `%20`.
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
	const rawScheme = SCHEME_PREFIX.exec(trimmed)?.[1]?.toLowerCase();
	if (rawScheme !== undefined && DATABASE_SCHEMES.has(rawScheme)) {
		invalidUrl(
			source,
			field,
			`Database URLs (${rawScheme}://) are not supported for snapshot storage`,
			`Snapshot data is stored in object storage or a local directory, never in SQLite or PostgreSQL. ${SUPPORTED_URL_EXAMPLES}`,
		);
	}
	const parts = URL_PARTS.exec(trimmed);
	if (parts === null) {
		invalidUrl(
			source,
			field,
			"Snapshot storage URL must have the form <scheme>://<location>",
			rawScheme === "file" ? LOCAL_PATH_HINT : SUPPORTED_URL_EXAMPLES,
		);
	}
	const scheme = parts[1]!.toLowerCase();
	const authority = parts[2]!;
	const rawPath = parts[3]!;
	const at = authority.lastIndexOf("@");
	const userinfo = at === -1 ? undefined : authority.slice(0, at);
	const host = authority.slice(at + 1);
	const hint = scheme === "file" ? LOCAL_PATH_HINT : SUPPORTED_URL_EXAMPLES;

	assertNoEmbeddedCredentials(scheme, userinfo, parts[4], parts[5], source, field);
	if (BACKSLASH_OR_CONTROL.test(trimmed)) {
		invalidUrl(source, field, "Snapshot storage URL must not contain backslashes or control characters", hint);
	}

	if (scheme === "file") {
		return parseLocalStorageUrl(host, rawPath, source, field);
	}
	if (!CLOUD_SCHEMES.has(scheme)) {
		invalidUrl(source, field, "Unsupported snapshot storage URL scheme");
	}
	if (host.includes(":")) {
		invalidUrl(
			source,
			field,
			"Snapshot storage URL must not include a port",
			"Remove the port. For an S3-compatible endpoint (MinIO, R2, B2), set snapshots.s3.endpoint or AWS_ENDPOINT_URL_S3.",
		);
	}
	const segments = decodePathSegments(rawPath, source, field, hint);

	if (scheme === "s3" || scheme === "gs") {
		const bucket = validateBucketOrContainerName(
			asciiLowerCase(host),
			scheme === "s3" ? "S3 bucket" : "GCS bucket",
			source,
			field,
		);
		const prefix = segments.join("/");
		const canonicalUrl = `${scheme}://${bucket}${encodePath(segments)}`;
		return scheme === "s3"
			? { storageType: "s3", bucket, prefix, canonicalUrl }
			: { storageType: "gcs", bucket, prefix, canonicalUrl };
	}

	if (scheme === "abfss" || scheme === "abfs") {
		const adlsMatch = /^([a-z0-9]{3,24})\.(dfs|blob)\.core\.windows\.net$/u.exec(asciiLowerCase(host));
		if (!userinfo || !adlsMatch) {
			invalidUrl(
				source,
				field,
				"Invalid ADLS Gen2 snapshot storage URL",
				"Use abfss://<container>@<account>.dfs.core.windows.net[/<prefix>].",
			);
		}
		let containerName: string;
		try {
			containerName = decodeURIComponent(userinfo);
		} catch {
			invalidUrl(
				source,
				field,
				"Invalid percent-encoding in the ADLS Gen2 container name",
				"Use abfss://<container>@<account>.dfs.core.windows.net[/<prefix>].",
			);
		}
		const account = validateAzureAccountName(adlsMatch[1]!, source, field);
		const container = validateBucketOrContainerName(asciiLowerCase(containerName), "Azure container", source, field);
		return {
			storageType: "azure",
			account,
			container,
			prefix: segments.join("/"),
			endpoint: `https://${account}.blob.core.windows.net`,
			isAdlsGen2: true,
			canonicalUrl: `abfss://${container}@${account}.dfs.core.windows.net${encodePath(segments)}`,
		};
	}

	let account: string;
	let authorityForUrl: string;
	let isAdlsGen2 = false;
	let missingContainerHint: string;
	if (scheme === "az") {
		account = validateAzureAccountName(asciiLowerCase(host), source, field);
		authorityForUrl = `az://${account}`;
		missingContainerHint = "Use az://<account>/<container>[/<prefix>], for example az://myaccount/atomic-snapshots.";
	} else {
		const azureMatch = /^([a-z0-9]{3,24})\.(blob|dfs)\.core\.windows\.net$/u.exec(asciiLowerCase(host));
		if (!azureMatch) {
			invalidUrl(
				source,
				field,
				"Unsupported HTTPS snapshot storage host",
				"HTTPS snapshot storage URLs are supported for Azure Blob and ADLS Gen2 " +
					"(https://<account>.blob.core.windows.net/<container>[/<prefix>] or https://<account>.dfs.core.windows.net/<container>[/<prefix>]). " +
					"For S3-compatible endpoints (MinIO, R2, B2), use s3://<bucket>[/<prefix>] with snapshots.s3.endpoint or AWS_ENDPOINT_URL_S3.",
			);
		}
		account = validateAzureAccountName(azureMatch[1]!, source, field);
		isAdlsGen2 = azureMatch[2] === "dfs";
		authorityForUrl = `https://${account}.${azureMatch[2]}.core.windows.net`;
		missingContainerHint = `Use https://<account>.${azureMatch[2]}.core.windows.net/<container>[/<prefix>].`;
	}
	const [containerName, ...prefixSegments] = segments;
	if (containerName === undefined) {
		invalidUrl(source, field, "Azure snapshot storage URL is missing a container name", missingContainerHint);
	}
	const container = validateBucketOrContainerName(asciiLowerCase(containerName), "Azure container", source, field);
	return {
		storageType: "azure",
		account,
		container,
		prefix: prefixSegments.join("/"),
		endpoint: `https://${account}.blob.core.windows.net`,
		isAdlsGen2,
		canonicalUrl: `${authorityForUrl}/${container}${encodePath(prefixSegments)}`,
	};
}

/** Returns the storage kind for a valid URL without opening any connections. */
export function snapshotStorageKindOf(url: string): SnapshotStorageKind {
	return parseSnapshotStorageUrl(url).storageType;
}
