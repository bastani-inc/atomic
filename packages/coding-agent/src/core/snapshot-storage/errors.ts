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

/**
 * Standard actionable error when snapshots are enabled without an explicit `snapshots.storage` URL.
 */
export function storageNotConfiguredError(source: SnapshotConfigSource): SnapshotConfigError {
	return new SnapshotConfigError({
		code: "no-storage",
		source,
		field: "snapshots.storage",
		summary: "Snapshots are enabled, but no snapshot storage is set",
		hint:
			'Set snapshots.storage to an az://, s3://, gs://, or file:// URL (in settings.json under "snapshots.storage", ' +
			"with --snapshots-storage <url>, with ATOMIC_SNAPSHOTS_STORAGE, via SDK snapshots.storage, or via RPC set_snapshots), " +
			`or set snapshots.enabled to false. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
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

export function isSnapshotStoreError(error: unknown): error is SnapshotStoreError {
	return error instanceof SnapshotStoreError;
}

export function isRetryableSnapshotStoreError(error: unknown): boolean {
	return error instanceof SnapshotStoreError && error.retryable;
}
