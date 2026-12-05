/**
 * Host-supplied, prefix-scoped rotating credential manager for snapshot storage.
 *
 * Supports two host-controlled delivery channels:
 * - A JSON credential file rewritten atomically by the host (`ATOMIC_SNAPSHOTS_CREDENTIAL_FILE`
 *   or `--snapshots-credential-file`), re-read proactively within 5 minutes of `expiresAt` and
 *   once after an expired/invalid 401/403 response.
 *   - Missing file (`ENOENT`) -> `credentials-missing` (non-retryable; host withdrew access).
 *   - Empty, unreadable, malformed JSON, wrong `type`, or invalid fields -> `credentials-invalid`
 *     (non-retryable; names the file and exact problem, never its secret contents).
 * - An SDK/RPC credential callback or pushed credential object.
 *
 * Canonical shapes (one exact format, ISO-8601 UTC `expiresAt`):
 * - Azure: `{ "type": "azure-sas", "sas": "sv=...&sig=...", "expiresAt": "2026-12-05T13:00:00Z" }`
 * - S3:    `{ "type": "aws-session", "accessKeyId": "...", "secretAccessKey": "...", "sessionToken": "...", "expiresAt": "..." }`
 * - GCS:   `{ "type": "gcs-token", "accessToken": "...", "expiresAt": "..." }`
 *
 * When a host credential is configured, the cloud's ambient default credential chain is disabled
 * completely so a VM never silently widens to a broader machine identity.
 */

import { readFile } from "node:fs/promises";
import { SNAPSHOT_CLOUD_STORAGE_DOCS_URL, SnapshotStoreError } from "./errors.js";
import type {
	AzureHostCredential,
	GcsHostCredential,
	S3HostCredential,
	SnapshotCredential,
	SnapshotCredentialProvider,
	SnapshotCredentialSummary,
	SnapshotStorageKind,
} from "./types.js";

/** Proactively refresh host-rotated credentials when within 5 minutes of expiry. */
export const HOST_CREDENTIAL_REFRESH_MARGIN_MS = 5 * 60_000;

/** Strict ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:mm:ss(.sss)?Z`). */
const ISO_8601_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;

function parseIsoUtcExpiresAt(value: unknown, storageUrl: string, originLabel: string): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !ISO_8601_UTC_PATTERN.test(value)) {
		throw new SnapshotStoreError({
			code: "credentials-invalid",
			storageUrl,
			summary: `${originLabel} has an invalid "expiresAt" field`,
			hint: 'Use an ISO-8601 UTC timestamp string such as "2026-12-05T13:00:00Z".',
			retryable: false,
		});
	}
	const ms = Date.parse(value);
	if (Number.isNaN(ms)) {
		throw new SnapshotStoreError({
			code: "credentials-invalid",
			storageUrl,
			summary: `${originLabel} has an unparseable "expiresAt" timestamp`,
			hint: 'Use a valid ISO-8601 UTC timestamp such as "2026-12-05T13:00:00Z".',
			retryable: false,
		});
	}
	return ms;
}

/** Validates and normalizes a raw parsed credential object without leaking any secret value. */
export function validateHostCredential(
	raw: unknown,
	expectedStorageType: SnapshotStorageKind,
	storageUrl: string,
	originLabel = "Host snapshot credential",
): { readonly credential: SnapshotCredential; readonly expiresAtMs?: number } {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new SnapshotStoreError({
			code: "credentials-invalid",
			storageUrl,
			summary: `${originLabel} must be a JSON object`,
			hint: `Provide a valid azure-sas, aws-session, or gcs-token JSON object. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
			retryable: false,
		});
	}
	const record = raw as Record<string, unknown>;
	const type = record.type;
	const expiresAtMs = parseIsoUtcExpiresAt(record.expiresAt, storageUrl, originLabel);
	const expiresAtIso = expiresAtMs === undefined ? undefined : new Date(expiresAtMs).toISOString();

	if (type === "azure-sas") {
		if (expectedStorageType !== "azure") {
			throw new SnapshotStoreError({
				code: "credentials-invalid",
				storageUrl,
				summary: `${originLabel} has type "azure-sas", which does not match ${expectedStorageType} snapshot storage`,
				hint: "Match the host credential type to the configured snapshots.storage URL.",
				retryable: false,
			});
		}
		if (typeof record.sas !== "string" || record.sas.trim() === "") {
			throw new SnapshotStoreError({
				code: "credentials-invalid",
				storageUrl,
				summary: `${originLabel} (azure-sas) is missing a non-empty string "sas" field`,
				hint: 'Expected shape: {"type":"azure-sas","sas":"sv=...&sig=...","expiresAt":"2026-12-05T13:00:00Z"}.',
				retryable: false,
			});
		}
		const cleanSas = record.sas.trim().replace(/^\?/u, "");
		let effectiveExpiresAtMs = expiresAtMs;
		if (effectiveExpiresAtMs === undefined) {
			const se = new URLSearchParams(cleanSas).get("se");
			if (se) {
				const parsedSe = Date.parse(se);
				if (!Number.isNaN(parsedSe)) effectiveExpiresAtMs = parsedSe;
			}
		}
		const effectiveExpiresAtIso =
			effectiveExpiresAtMs === undefined ? undefined : new Date(effectiveExpiresAtMs).toISOString();
		const credential: AzureHostCredential = {
			type: "azure-sas",
			sas: cleanSas,
			...(effectiveExpiresAtIso === undefined ? {} : { expiresAt: effectiveExpiresAtIso }),
		};
		return { credential, expiresAtMs: effectiveExpiresAtMs };
	}

	if (type === "aws-session") {
		if (expectedStorageType !== "s3") {
			throw new SnapshotStoreError({
				code: "credentials-invalid",
				storageUrl,
				summary: `${originLabel} has type "aws-session", which does not match ${expectedStorageType} snapshot storage`,
				hint: "Match the host credential type to the configured snapshots.storage URL.",
				retryable: false,
			});
		}
		if (
			typeof record.accessKeyId !== "string" ||
			record.accessKeyId.trim() === "" ||
			typeof record.secretAccessKey !== "string" ||
			record.secretAccessKey.trim() === ""
		) {
			throw new SnapshotStoreError({
				code: "credentials-invalid",
				storageUrl,
				summary: `${originLabel} (aws-session) is missing non-empty "accessKeyId" or "secretAccessKey" fields`,
				hint: 'Expected shape: {"type":"aws-session","accessKeyId":"...","secretAccessKey":"...","sessionToken":"...","expiresAt":"2026-12-05T13:00:00Z"}.',
				retryable: false,
			});
		}
		const sessionToken =
			typeof record.sessionToken === "string" && record.sessionToken.trim() !== ""
				? record.sessionToken.trim()
				: undefined;
		const credential: S3HostCredential = {
			type: "aws-session",
			accessKeyId: record.accessKeyId.trim(),
			secretAccessKey: record.secretAccessKey.trim(),
			...(sessionToken === undefined ? {} : { sessionToken }),
			...(expiresAtIso === undefined ? {} : { expiresAt: expiresAtIso }),
		};
		return { credential, expiresAtMs };
	}

	if (type === "aws-presigned") {
		if (expectedStorageType !== "s3") {
			throw new SnapshotStoreError({
				code: "credentials-invalid",
				storageUrl,
				summary: `${originLabel} has type "aws-presigned", which does not match ${expectedStorageType} snapshot storage`,
				hint: "Match the host credential type to the configured snapshots.storage URL.",
				retryable: false,
			});
		}
		if (typeof record.presign !== "function") {
			throw new SnapshotStoreError({
				code: "credentials-invalid",
				storageUrl,
				summary: `${originLabel} (aws-presigned) is missing a "presign" callback function`,
				hint: "Pass an async presign(request) callback when using aws-presigned credentials via the SDK.",
				retryable: false,
			});
		}
		const credential: S3HostCredential = {
			type: "aws-presigned",
			presign: record.presign as Extract<S3HostCredential, { type: "aws-presigned" }>["presign"],
			...(expiresAtIso === undefined ? {} : { expiresAt: expiresAtIso }),
		};
		return { credential, expiresAtMs };
	}

	if (type === "gcs-token") {
		if (expectedStorageType !== "gcs") {
			throw new SnapshotStoreError({
				code: "credentials-invalid",
				storageUrl,
				summary: `${originLabel} has type "gcs-token", which does not match ${expectedStorageType} snapshot storage`,
				hint: "Match the host credential type to the configured snapshots.storage URL.",
				retryable: false,
			});
		}
		if (typeof record.accessToken !== "string" || record.accessToken.trim() === "") {
			throw new SnapshotStoreError({
				code: "credentials-invalid",
				storageUrl,
				summary: `${originLabel} (gcs-token) is missing a non-empty string "accessToken" field`,
				hint: 'Expected shape: {"type":"gcs-token","accessToken":"...","expiresAt":"2026-12-05T13:00:00Z"}.',
				retryable: false,
			});
		}
		const credential: GcsHostCredential = {
			type: "gcs-token",
			accessToken: record.accessToken.trim(),
			...(expiresAtIso === undefined ? {} : { expiresAt: expiresAtIso }),
		};
		return { credential, expiresAtMs };
	}

	throw new SnapshotStoreError({
		code: "credentials-invalid",
		storageUrl,
		summary: `${originLabel} has unsupported type "${String(type)}"`,
		hint: 'Expected type "azure-sas", "aws-session", "aws-presigned", or "gcs-token".',
		retryable: false,
	});
}

export interface HostCredentialManagerOptions {
	readonly storageType: SnapshotStorageKind;
	readonly storageUrl: string;
	readonly credentialFile?: string;
	readonly credential?: SnapshotCredential | SnapshotCredentialProvider;
	readonly source?: "file" | "sdk" | "rpc";
	readonly refreshMarginMs?: number;
	readonly now?: () => number;
}

interface CachedCredential {
	readonly credential: SnapshotCredential;
	readonly expiresAtMs?: number;
}

/**
 * Manages proactive and reactive rotation for host-supplied snapshot storage credentials.
 */
export class HostCredentialManager {
	private readonly storageType: SnapshotStorageKind;
	private readonly storageUrl: string;
	private readonly credentialFile?: string;
	private readonly provider?: SnapshotCredentialProvider;
	private staticCredential?: SnapshotCredential;
	private readonly source: "file" | "sdk" | "rpc";
	private readonly refreshMarginMs: number;
	private readonly now: () => number;
	private cached?: CachedCredential;
	private inFlight?: Promise<CachedCredential>;
	private inFlightForced = false;

	constructor(options: HostCredentialManagerOptions) {
		this.storageType = options.storageType;
		this.storageUrl = options.storageUrl;
		this.credentialFile = options.credentialFile;
		this.refreshMarginMs = options.refreshMarginMs ?? HOST_CREDENTIAL_REFRESH_MARGIN_MS;
		this.now = options.now ?? Date.now;
		if (typeof options.credential === "function") {
			this.provider = options.credential;
			this.source = options.source ?? "sdk";
		} else if (options.credential !== undefined) {
			this.staticCredential = options.credential;
			this.source = options.source ?? "rpc";
		} else {
			this.source = options.source ?? "file";
		}
	}

	/** Replaces an in-memory pushed credential (e.g. from RPC `set_snapshots { credential }`). */
	updateStaticCredential(credential: SnapshotCredential): void {
		const validated = validateHostCredential(credential, this.storageType, this.storageUrl);
		this.staticCredential = validated.credential;
		this.cached = validated;
	}

	/** Invalidates the cached credential so the next request re-reads the file or invokes the callback. */
	invalidate(): void {
		this.cached = undefined;
	}

	/** Non-secret metadata suitable for `status` and RPC `get_state`. */
	summary(): SnapshotCredentialSummary | undefined {
		if (this.cached === undefined) return undefined;
		return {
			type: this.cached.credential.type,
			...(this.cached.expiresAtMs === undefined
				? {}
				: { expiresAt: new Date(this.cached.expiresAtMs).toISOString() }),
			source: this.source,
		};
	}

	/** True when the last loaded credential has a known `expiresAt` at or before the current clock. */
	isCurrentlyExpired(): boolean {
		const exp = this.cached?.expiresAtMs;
		return exp !== undefined && this.now() >= exp;
	}

	/** True when the last loaded credential has a known `expiresAt` strictly in the future. */
	isKnownUnexpired(): boolean {
		const exp = this.cached?.expiresAtMs;
		return exp !== undefined && this.now() < exp;
	}

	/** Returns the current valid credential, proactively refreshing when within refreshMarginMs of expiry. */
	async get(signal?: AbortSignal): Promise<SnapshotCredential> {
		signal?.throwIfAborted();
		const current = this.cached;
		const nowMs = this.now();
		if (current !== undefined) {
			if (current.expiresAtMs === undefined || nowMs + this.refreshMarginMs < current.expiresAtMs) {
				return current.credential;
			}
		}
		const refreshed = await this.load(false, signal);
		if (refreshed.expiresAtMs !== undefined && nowMs >= refreshed.expiresAtMs) {
			throw new SnapshotStoreError({
				code: "credentials-expired",
				storageUrl: this.storageUrl,
				summary: `Host snapshot credential expired at ${new Date(refreshed.expiresAtMs).toISOString()}`,
				hint: "Refresh the host credential file or push a fresh credential before retrying.",
				retryable: true,
			});
		}
		return refreshed.credential;
	}

	/**
	 * Forces one immediate re-read after a 401/403 expired/invalid response.
	 * Throws `credentials-expired` (retryable) if the re-read credential is already expired.
	 */
	async refreshOnce(signal?: AbortSignal): Promise<SnapshotCredential> {
		this.cached = undefined;
		const refreshed = await this.load(true, signal);
		const nowMs = this.now();
		if (refreshed.expiresAtMs !== undefined && nowMs >= refreshed.expiresAtMs) {
			throw new SnapshotStoreError({
				code: "credentials-expired",
				storageUrl: this.storageUrl,
				summary: `Refreshed host snapshot credential is still expired (${new Date(refreshed.expiresAtMs).toISOString()})`,
				hint: "Wait for the host to rotate the credential file, then retry.",
				retryable: true,
			});
		}
		return refreshed.credential;
	}

	private async load(forceRefresh: boolean, signal?: AbortSignal): Promise<CachedCredential> {
		// A forced refresh must not settle for a normal read that may return the credential just rejected.
		while (this.inFlight !== undefined) {
			if (!forceRefresh || this.inFlightForced) return this.inFlight;
			await this.inFlight.catch(() => undefined);
		}
		const work = this.loadUncached(forceRefresh, signal)
			.then((loaded) => {
				this.cached = loaded;
				return loaded;
			})
			.finally(() => {
				if (this.inFlight === work) this.inFlight = undefined;
			});
		this.inFlight = work;
		this.inFlightForced = forceRefresh;
		return work;
	}

	private async loadUncached(forceRefresh: boolean, signal?: AbortSignal): Promise<CachedCredential> {
		if (this.provider !== undefined) {
			const raw = await this.provider({ forceRefresh, signal });
			return validateHostCredential(raw, this.storageType, this.storageUrl, "Host snapshot credential callback");
		}
		if (this.staticCredential !== undefined) {
			return validateHostCredential(this.staticCredential, this.storageType, this.storageUrl);
		}
		if (this.credentialFile === undefined) {
			throw new SnapshotStoreError({
				code: "credentials-missing",
				storageUrl: this.storageUrl,
				summary: "No host snapshot credential source is configured",
				hint: "Set ATOMIC_SNAPSHOTS_CREDENTIAL_FILE / --snapshots-credential-file or provide a credential callback.",
				retryable: false,
			});
		}
		const originLabel = `Host snapshot credential file "${this.credentialFile}"`;
		let rawText: string;
		try {
			rawText = await readFile(this.credentialFile, "utf8");
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") {
				throw new SnapshotStoreError({
					code: "credentials-missing",
					storageUrl: this.storageUrl,
					summary: `${originLabel} does not exist`,
					hint: "The host has not provisioned or has withdrawn the credential file.",
					retryable: false,
					cause: error,
				});
			}
			throw new SnapshotStoreError({
				code: "credentials-invalid",
				storageUrl: this.storageUrl,
				summary: `Could not read ${originLabel} (${code ?? "I/O error"})`,
				hint: "Verify that this process has read permission on the host credential file.",
				retryable: false,
				cause: error,
			});
		}
		if (rawText.trim() === "") {
			throw new SnapshotStoreError({
				code: "credentials-invalid",
				storageUrl: this.storageUrl,
				summary: `${originLabel} is empty`,
				hint: "Ensure the host writes a complete JSON credential object atomically (write, fsync, rename).",
				retryable: false,
			});
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(rawText);
		} catch (error) {
			throw new SnapshotStoreError({
				code: "credentials-invalid",
				storageUrl: this.storageUrl,
				summary: `${originLabel} contains invalid JSON`,
				hint: "Ensure the host writes the credential file atomically via write, fsync, and rename.",
				retryable: false,
				cause: error,
			});
		}
		return validateHostCredential(parsed, this.storageType, this.storageUrl, originLabel);
	}
}
