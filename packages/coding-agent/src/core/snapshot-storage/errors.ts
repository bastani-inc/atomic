/**
 * Typed errors and credential redaction for snapshot object storage.
 *
 * Every user-facing error explains what happened, states the exact fix across Atomic's
 * configuration surfaces using the unified "snapshots" and "storage" vocabulary, and redacts
 * any tokens, signatures, or query credentials before formatting.
 */

export const SNAPSHOT_CLOUD_STORAGE_DOCS_URL = "https://docs.bastani.ai/worktree-snapshots/cloud-storage";

export type SnapshotConfigErrorCode = "no-storage" | "bad-storage-url" | "credential-in-config" | "invalid-setting";

export type SnapshotConfigSource = "sdk" | "rpc" | "cli" | "env" | "project" | "global" | "settings";

const OPERATION_DESCRIPTIONS: Readonly<Record<string, string>> = {
	writeProbe: "writing the test object",
	readProbe: "reading the test object",
	get: "reading",
	getRange: "reading",
	getToFile: "reading",
	head: "checking",
	putIfAbsent: "uploading",
	putConditional: "uploading",
	createMultipartUpload: "uploading",
	uploadPart: "uploading",
	completeMultipartUpload: "uploading",
	listParts: "uploading",
	stageBlock: "uploading",
	commitBlockList: "uploading",
	createResumableUpload: "uploading",
	list: "listing",
	listPage: "listing",
	delete: "deleting",
	deleteMany: "deleting",
	touch: "re-stamping",
	getHead: "reading the chain head",
	compareAndSwapHead: "updating the chain head",
	collectGarbage: "collecting garbage",
	publishSnapshot: "saving a snapshot",
};

/**
 * The codes S3-compatible servers send when their storage is full or over its quota: MinIO's `XMinioStorageFull`
 * (HTTP 507) and `XMinioAdminBucketQuotaExceeded` (HTTP 400), and Ceph's `InsufficientCapacity` (HTTP 507) and
 * `QuotaExceeded` (HTTP 403).
 */
const S3_STORAGE_FULL_CODES: ReadonlySet<string> = new Set([
	"XMinioStorageFull",
	"XMinioAdminBucketQuotaExceeded",
	"InsufficientCapacity",
	"QuotaExceeded",
]);

/**
 * Service error codes that name why a request was refused. Only these appear in a `request-rejected` message; any
 * other code a service sends stays out of it.
 */
const KNOWN_REJECTION_CODES: ReadonlySet<string> = new Set([
	"AuthenticationFailed",
	"RequestTimeTooSkewed",
	"AuthorizationFailure",
	"AuthorizationPermissionMismatch",
	"ContainerNotFound",
	"NoSuchBucket",
	"RequestTimeout",
	"BadRequest",
	"EntityTooLarge",
	"EntityTooSmall",
	"FeatureVersionMismatch",
	"InvalidArgument",
	"InvalidBlobTier",
	"InvalidBucketName",
	"InvalidHeaderValue",
	"InvalidInput",
	"InvalidObjectState",
	"InvalidPart",
	"InvalidPartOrder",
	"InvalidQueryParameterValue",
	"InvalidRange",
	"InvalidRequest",
	"InvalidResourceName",
	"InvalidUri",
	"KeyTooLongError",
	"MalformedXML",
	"MethodNotAllowed",
	"MissingContentLength",
	"MissingRequiredHeader",
	"NotImplemented",
	"OutOfRangeInput",
	"UnsupportedHeader",
	"UnsupportedHttpVerb",
	"UnsupportedQueryParameter",
	...S3_STORAGE_FULL_CODES,
]);

/** Whether an S3 answer says the storage is full or over its quota: HTTP 507 or a code that says so. */
export function isS3StorageFullAnswer(statusCode: number | undefined, errorCode: string | undefined): boolean {
	return statusCode === 507 || (errorCode !== undefined && S3_STORAGE_FULL_CODES.has(errorCode));
}

/** The service error code to show in a refusal message, or undefined when it isn't a known one. */
export function knownRejectionCode(code: string | undefined): string | undefined {
	return code !== undefined && KNOWN_REJECTION_CODES.has(code) ? code : undefined;
}

/**
 * The error for a request the storage refused because this machine's clock is too far from the storage server's, so
 * the request's signed time is outside what the server accepts. No retry helps until the clock is right.
 */
export function clockSkewError(init: {
	readonly service: string;
	readonly storageUrl: string;
	readonly key: string | undefined;
	readonly operation: string;
	readonly statusCode: number | undefined;
	readonly errorCode: string;
	readonly doing: string;
}): SnapshotStoreError {
	return new SnapshotStoreError({
		code: "request-rejected",
		storageUrl: init.storageUrl,
		key: init.key,
		operation: init.operation,
		statusCode: init.statusCode,
		summary:
			`${init.service} refused the request while ${init.doing} because this machine's clock is too far from the ` +
			`storage server's (${init.errorCode})`,
		hint: "Set this machine's clock right or turn on its time sync (NTP), then run the command again.",
		retryable: false,
		cause: refusalCause(init.service, init.statusCode, init.errorCode, { clockSkew: true }),
	});
}

/** Whether `error` is the refusal `clockSkewError` makes: the storage refused a request for this machine's clock. */
export function isClockSkewError(error: unknown): boolean {
	return (
		error instanceof SnapshotStoreError &&
		(error.cause as { readonly clockSkew?: unknown } | undefined)?.clockSkew === true
	);
}

/**
 * The cause attached to a refusal: the HTTP status and a known service code, without the service's own message.
 * `facts` carries conclusions drawn from the full answer for callers inside the library.
 */
export function refusalCause(
	service: string,
	statusCode: number | undefined,
	errorCode: string | undefined,
	facts: Readonly<Record<string, boolean>> = {},
): Error {
	const shownCode = knownRejectionCode(errorCode);
	return Object.assign(
		new Error(`${service} answered HTTP ${statusCode ?? "error"}${shownCode === undefined ? "" : ` ${shownCode}`}`),
		{ statusCode, errorCode: shownCode, ...facts },
	);
}

/** Describes a storage operation in plain words for messages, for example "writing the test object". */
export function describeSnapshotStorageOperation(operation: string): string {
	return OPERATION_DESCRIPTIONS[operation] ?? "accessing storage";
}

/** The scheme, host, and port of an endpoint URL, without any path, query, or user information. */
export function snapshotEndpointOrigin(endpoint: string): string {
	try {
		return new URL(endpoint).origin;
	} catch {
		return "the configured endpoint";
	}
}

/**
 * Typed runtime error codes returned by `SnapshotObjectStore`, `publishSnapshot`, and garbage collection:
 * - `not-found`: the target object does not exist.
 * - `corrupt`: checksum, size, encryption authentication, or manifest integrity verification failed.
 * - `credentials-missing`: no usable cloud or host credentials are available (or optional auth package is missing).
 * - `credentials-invalid`: credentials or signature were rejected as malformed or invalid.
 * - `credentials-expired`: host or cloud credentials expired and need refresh.
 * - `access-denied`: valid credentials lack the required permission or prefix scope.
 * - `throttled`: backend rate-limited or returned HTTP 429 / 503.
 * - `unreachable`: transient network, timeout, socket drop, or HTTP 5xx failure.
 * - `precondition-failed`: conditional create (`If-None-Match`) or conditional overwrite (`If-Match` / generation) lost a race.
 * - `chain-conflict`: compare-and-swap chain head advance lost a concurrent writer race.
 * - `invalid-key`: object key, prefix, hash, or identifier is malformed or escapes the configured prefix.
 * - `request-rejected`: the service refused the request as sent (an unclassified HTTP 4xx, or 501); sending it again won't help.
 * - `storage-not-found`: the bucket or container named by the storage URL does not exist or isn't visible.
 * - `no-space`: the disk that holds `file://` snapshot storage is full, or a cloud store answered that it is full or
 *   over its quota (HTTP 507, or an S3-compatible server's code for it).
 * - `invalid-setting`: invalid runtime option or tuning argument (such as non-positive `publishSnapshot` `concurrency` or negative `graceSeconds`).
 * - `size-limit-exceeded`: payload exceeds a backend or credential-mode size limit (such as S3 `aws-presigned` 5 GiB single-PUT limit).
 * - `gc-active`: another collector currently holds a non-expired garbage collection lock.
 * - `conditional-delete-unsupported`: the store can't refuse a delete of an object re-stamped since it was read (it deleted the probe or rejected the condition), so garbage collection deleted nothing.
 * - `writer-expired`: writer lease or session expired before commit.
 * - `aborted`: operation was cancelled via `AbortSignal`.
 */
export type SnapshotStoreErrorCode =
	| "not-found"
	| "corrupt"
	| "credentials-missing"
	| "credentials-invalid"
	| "credentials-expired"
	| "access-denied"
	| "throttled"
	| "unreachable"
	| "precondition-failed"
	| "chain-conflict"
	| "invalid-key"
	| "invalid-setting"
	| "size-limit-exceeded"
	| "request-rejected"
	| "storage-not-found"
	| "no-space"
	| "gc-active"
	| "conditional-delete-unsupported"
	| "writer-expired"
	| "aborted";

const SENSITIVE_QUERY_PARAM =
	/([?&])(sig|sv|se|st|sp|spr|srt|ss|skoid|sktid|skt|ske|sks|skv|sdd|sr|x-amz-signature|x-amz-security-token|x-amz-credential|x-goog-signature|x-goog-credential|access_token|token|password|key|secret|access_key|secret_key|accountkey)=(?!\.\.\.|\[redacted\]|<)([^&\s#"']*)/giu;
const BEARER_HEADER = /(Authorization:\s*Bearer\s+|Bearer\s+(?=eyJ|[A-Za-z0-9+/_-]{24,}))[^\s"';]+/giu;
const SHARED_KEY_HEADER = /(SharedKey(?:Lite)?\s+[^:\s]+:)[A-Za-z0-9+/=]{8,}/giu;
const ACCOUNT_KEY_SEGMENT = /(AccountKey=)(?!\.\.\.|\[redacted\]|<)[^;\s"']+/giu;
const SHARED_ACCESS_SIGNATURE_SEGMENT = /(SharedAccessSignature=)(?!\.\.\.|\[redacted\]|<)[^;\s"']+/giu;
const USERINFO_PASSWORD = /([a-z][a-z0-9+.-]*:\/\/[^/@:\s]+:)(?!\.\.\.|\[redacted\]|<)([^@\s"']+)(@)/giu;

/** Strips SAS signatures, bearer tokens, shared keys, and URL passwords from diagnostic text. */
export function redactStorageSecrets(text: string): string {
	return text
		.replace(SENSITIVE_QUERY_PARAM, "$1$2=[redacted]")
		.replace(BEARER_HEADER, "$1[redacted]")
		.replace(SHARED_KEY_HEADER, "$1[redacted]")
		.replace(ACCOUNT_KEY_SEGMENT, "$1[redacted]")
		.replace(SHARED_ACCESS_SIGNATURE_SEGMENT, "$1[redacted]")
		.replace(USERINFO_PASSWORD, "$1[redacted]$3");
}

export interface SnapshotConfigErrorInit {
	readonly code: SnapshotConfigErrorCode;
	readonly source: SnapshotConfigSource;
	readonly field: string;
	readonly summary: string;
	readonly hint: string;
	readonly cause?: unknown;
}

export class SnapshotConfigError extends Error {
	readonly code: SnapshotConfigErrorCode;
	readonly source: SnapshotConfigSource;
	readonly field: string;
	readonly summary: string;
	readonly hint: string;
	readonly retryable = false;

	constructor(init: SnapshotConfigErrorInit) {
		const summary = redactStorageSecrets(init.summary);
		const hint = redactStorageSecrets(init.hint);
		super(`${summary} (${init.code}). ${hint}`, init.cause === undefined ? undefined : { cause: init.cause });
		this.name = "SnapshotConfigError";
		this.code = init.code;
		this.source = init.source;
		this.field = init.field;
		this.summary = summary;
		this.hint = hint;
	}
}

export function isSnapshotConfigError(error: unknown): error is SnapshotConfigError {
	return error instanceof SnapshotConfigError;
}

/** The surfaces that call a snapshot operation, each with its own names for the operation's options. */
export type SnapshotCallerSurface = Extract<SnapshotConfigSource, "cli" | "sdk" | "rpc">;

/** How a surface spells the options a snapshot error tells its caller to pass. */
export interface SnapshotOptionWords {
	/** Mount over a folder that holds files, or replace a local image; unset where the surface has no such option. */
	readonly force?: string;
	/** Restore into another folder; unset where the surface restores only into its own. */
	readonly into?: string;
	/** Publish an older generation over a head the caller didn't name; unset where the surface can't. */
	readonly skipUnacknowledged?: string;
	/** Name the chain to use. */
	readonly chain: string;
	/** Fork a stored generation of another chain. */
	readonly fromChain: string;
	/** Start a new chain. */
	readonly newChain: string;
	/** Save against a prepared base that is already published. */
	readonly baseId: string;
	/** Where to name the storage that holds the worktree's base, after "set". */
	readonly baseStorage: string;
	/** Prepare a worktree from a base again, replacing its image. */
	readonly initAgain: string;
	/** The branch, tag or commit a new base checks out; unset where the surface can't prepare a base. */
	readonly ref?: string;
}

interface StorageSurface {
	/** Who turned snapshots on, as the person would recognize it. */
	readonly turnedOnBy: string;
	/** How to set storage on that same surface. */
	readonly setStorage: string;
	/** Where that surface keeps the URL, when it keeps it. */
	readonly savesIt?: string;
	/** How to turn snapshots off on that same surface. */
	readonly turnOff: string;
	/** Where a storage URL set on that surface came from, as the person would recognize it. */
	readonly storageFrom: string;
	/** The option names of a surface that calls snapshot operations. */
	readonly options?: SnapshotOptionWords;
}

/** The option names the SDK and the RPC commands share; only the SDK can force or name the folder. */
const SHARED_OPTION_WORDS = {
	chain: "`chain`",
	fromChain: "`fromChain`",
	newChain: "`newChain: true`",
} as const;

const SETTINGS_SURFACE: StorageSurface = {
	turnedOnBy: "in settings.json",
	setStorage: "`atomic snapshots on --storage <url>`",
	savesIt: "as snapshots.storage in settings.json",
	turnOff: "`atomic snapshots off`",
	storageFrom: "snapshots.storage in settings.json",
};

const STORAGE_SURFACES: Readonly<Record<SnapshotConfigSource, StorageSurface>> = {
	settings: SETTINGS_SURFACE,
	global: SETTINGS_SURFACE,
	project: {
		turnedOnBy: "in the project's .atomic/settings.json",
		setStorage: "`atomic snapshots on --project --storage <url>`",
		savesIt: "as snapshots.storage in the project's .atomic/settings.json",
		turnOff: "`atomic snapshots off --project`",
		storageFrom: "snapshots.storage in the project's .atomic/settings.json",
	},
	env: {
		turnedOnBy: "by ATOMIC_SNAPSHOTS",
		setStorage: "ATOMIC_SNAPSHOTS_STORAGE=<url>",
		turnOff: "unset ATOMIC_SNAPSHOTS",
		storageFrom: "ATOMIC_SNAPSHOTS_STORAGE",
	},
	cli: {
		turnedOnBy: "by --snapshots",
		setStorage: "ATOMIC_SNAPSHOTS_STORAGE=<url>",
		turnOff: "leave out --snapshots",
		storageFrom: "--storage",
		options: {
			force: "--force",
			into: "--into",
			skipUnacknowledged: "--skip-unacknowledged",
			chain: "--chain <id>",
			fromChain: "--from-chain <source>",
			newChain: "--new-chain",
			baseId: "--base <baseId>",
			baseStorage: "snapshots.baseStorage (or --base-storage)",
			initAgain: "run init again with --force",
			ref: "--ref",
		},
	},
	sdk: {
		turnedOnBy: "by the SDK option snapshots.on",
		setStorage: "the SDK option snapshots.storage",
		turnOff: "pass snapshots.on: false",
		storageFrom: "the SDK option snapshots.storage",
		options: {
			force: "`force: true`",
			into: "`into`",
			skipUnacknowledged: "`skipUnacknowledged: true`",
			baseId: "`baseId`",
			baseStorage: "the SDK option snapshots.baseStorage (or snapshots.baseStorage in settings.json)",
			initAgain: "call initSnapshotWorktree again with `force: true`",
			ref: "`ref`",
			...SHARED_OPTION_WORDS,
		},
	},
	rpc: {
		turnedOnBy: "by the RPC command set_snapshots",
		setStorage: "the RPC command set_snapshots",
		turnOff: "send set_snapshots with on: false",
		storageFrom: "the RPC command set_snapshots",
		options: {
			baseId: "`atomic snapshots save --base <baseId>`",
			baseStorage: "snapshots.baseStorage in settings.json (or ATOMIC_SNAPSHOTS_BASE_STORAGE)",
			initAgain: "run `atomic snapshots init --base <baseId> --force`",
			...SHARED_OPTION_WORDS,
		},
	},
};

/**
 * A storage setting that can't be used (an unsupported URL, or a credential in it) while snapshots are on: like the
 * missing-storage error, it says who turned snapshots on, where the URL came from, and how to turn snapshots off.
 */
export function storageUnusableError(error: SnapshotConfigError, onSource: SnapshotConfigSource): SnapshotConfigError {
	const on = STORAGE_SURFACES[onSource];
	return new SnapshotConfigError({
		code: error.code,
		source: error.source,
		field: error.field,
		summary: `Snapshots are turned on ${on.turnedOnBy}, but the snapshot storage from ${STORAGE_SURFACES[error.source].storageFrom} can't be used, so no snapshots are being saved: ${error.summary}`,
		// The hint can end with a link, so the turn-off sentence goes first.
		hint: `To turn snapshots off instead: ${on.turnOff}. ${error.hint}`,
		cause: error,
	});
}

/** Where snapshot storage set in `source` comes from, as the person would recognize it: a flag, a variable or a file. */
export function snapshotStorageFrom(source: SnapshotConfigSource): string {
	return STORAGE_SURFACES[source].storageFrom;
}

/** The option names a snapshot error gives a caller on `surface`, so it names only options that caller can pass. */
export function snapshotOptionWords(surface: SnapshotCallerSurface): SnapshotOptionWords {
	return STORAGE_SURFACES[surface].options!;
}

/** Every way to set storage, as the list after the lead fix names it. */
const EVERY_STORAGE_SURFACE: readonly { readonly setStorage: string; readonly listed: string }[] = [
	{
		setStorage: SETTINGS_SURFACE.setStorage,
		listed: `${SETTINGS_SURFACE.setStorage} (snapshots.storage in settings.json)`,
	},
	{ setStorage: "ATOMIC_SNAPSHOTS_STORAGE=<url>", listed: "ATOMIC_SNAPSHOTS_STORAGE=<url>" },
	{ setStorage: "the SDK option snapshots.storage", listed: "the SDK option snapshots.storage" },
	{ setStorage: "the RPC command set_snapshots", listed: "the RPC command set_snapshots" },
];

/**
 * The one error for missing snapshot storage. Every surface reports this text. It says who turned snapshots on, leads
 * with the fix on that same surface, still names every other way to set storage, and links the storage guide. When
 * snapshots are off (`requested` false) it only says that no storage is set.
 */
export function storageNotConfiguredError(source: SnapshotConfigSource, requested = true): SnapshotConfigError {
	const surface = STORAGE_SURFACES[source];
	const others = EVERY_STORAGE_SURFACE.filter((way) => way.setStorage !== surface.setStorage).map((way) => way.listed);
	return new SnapshotConfigError({
		code: "no-storage",
		source,
		field: "snapshots.storage",
		summary: requested
			? `Snapshots are turned on ${surface.turnedOnBy}, but no snapshot storage is set, so no snapshots are being saved`
			: "No snapshot storage is set",
		hint:
			`Set an az://, s3://, gs://, or file:// URL with ${surface.setStorage}` +
			`${surface.savesIt !== undefined ? `, which saves it ${surface.savesIt}` : ""}. ` +
			`Other ways to set it: ${others.slice(0, -1).join("; ")}; or ${others.at(-1)}.` +
			(requested ? ` To turn snapshots off instead: ${surface.turnOff}.` : "") +
			` See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
	});
}

export interface SnapshotStoreErrorInit {
	readonly code: SnapshotStoreErrorCode;
	readonly storageUrl: string;
	readonly summary: string;
	readonly hint: string;
	readonly retryable?: boolean;
	readonly statusCode?: number;
	readonly key?: string;
	readonly operation?: string;
	readonly cause?: unknown;
}

export class SnapshotStoreError extends Error {
	readonly code: SnapshotStoreErrorCode;
	readonly storageUrl: string;
	readonly summary: string;
	readonly hint: string;
	readonly retryable: boolean;
	readonly statusCode?: number;
	readonly key?: string;
	readonly operation?: string;

	constructor(init: SnapshotStoreErrorInit) {
		const storageUrl = redactStorageSecrets(init.storageUrl);
		const summary = redactStorageSecrets(init.summary);
		const hint = redactStorageSecrets(init.hint);
		super(`${summary} (${init.code}). ${hint}`, init.cause === undefined ? undefined : { cause: init.cause });
		this.name = "SnapshotStoreError";
		this.code = init.code;
		this.storageUrl = storageUrl;
		this.summary = summary;
		this.hint = hint;
		this.retryable =
			init.retryable ??
			(init.code === "throttled" || init.code === "unreachable" || init.code === "credentials-expired");
		this.statusCode = init.statusCode;
		this.key = init.key;
		this.operation = init.operation;
	}
}

/**
 * The error for a cloud store that answered that it is full or over its quota. Sending the request again won't help
 * until space is freed or the quota raised, so it is never retried. Like a refusal, it names the HTTP status and a
 * known code, and never repeats the service's own message.
 */
export function storageFullError(init: {
	readonly service: string;
	readonly storageUrl: string;
	readonly key: string | undefined;
	readonly operation: string;
	readonly statusCode: number | undefined;
	readonly errorCode: string | undefined;
}): SnapshotStoreError {
	const shownCode = knownRejectionCode(init.errorCode);
	return new SnapshotStoreError({
		code: "no-space",
		storageUrl: init.storageUrl,
		key: init.key,
		operation: init.operation,
		statusCode: init.statusCode,
		summary:
			`The ${init.service} storage ${init.storageUrl} is full or over its quota: it answered HTTP ${init.statusCode ?? "error"}` +
			`${shownCode === undefined ? "" : ` ${shownCode}`} while ${describeSnapshotStorageOperation(init.operation)}` +
			`${init.key === undefined ? "" : ` "${init.key}"`}`,
		hint:
			"Free space in that storage or raise its quota, then save again; until then, trying again fails the same way. " +
			"A save that stopped partway leaves the chunks it already stored; `atomic snapshots cleanup` deletes them once they " +
			"are older than its grace period (1 hour by default), or right away with " +
			"`atomic snapshots cleanup --grace 0 --no-active-writers` while nothing else saves to this storage.",
		retryable: false,
		cause: refusalCause(init.service, init.statusCode, init.errorCode),
	});
}

export function isSnapshotStoreError(error: unknown): error is SnapshotStoreError {
	return error instanceof SnapshotStoreError;
}

export function isRetryableSnapshotStoreError(error: unknown): boolean {
	return error instanceof SnapshotStoreError && error.retryable;
}
