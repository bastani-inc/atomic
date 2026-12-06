/**
 * Optional client-side AES-256-GCM encryption wrapper for SnapshotObjectStore.
 *
 * Server-side encryption (SSE) is on by default on every cloud provider. Teams that want
 * zero-knowledge encryption at rest can opt in to `snapshots.encryption.mode = "aes-256-gcm"`,
 * supplying a 32-byte key exclusively via `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY` or
 * `snapshots.encryption.keyFile` (never inline in settings.json).
 *
 * Envelope format (fixed 36-byte header + ciphertext):
 *   magic (8 bytes: "ATENC1\0\0") || iv (12 bytes) || authTag (16 bytes) || ciphertext
 *
 * AAD binds the object key and plaintext SHA-256 so ciphertext cannot be swapped across keys.
 * Because AES-256-GCM uses a fresh random 96-bit nonce per upload, `putIfAbsent` handles
 * idempotent dedup by decrypting the existing object on conflict and verifying its plaintext
 * SHA-256 matches the caller's expected hash before returning `{ created: false }`.
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import {
	SNAPSHOT_CLOUD_STORAGE_DOCS_URL,
	SnapshotConfigError,
	type SnapshotConfigSource,
	SnapshotStoreError,
} from "./errors.js";
import { readByteSourceToBuffer, sha256Bytes, writeStreamToFileAtomic } from "./stream-utils.js";
import {
	assertSha256Hex,
	type CompareAndSwapHeadOptions,
	type CompareAndSwapHeadResult,
	type SnapshotByteSource,
	type SnapshotChainHead,
	type SnapshotChainHeadState,
	type SnapshotDeleteManyResult,
	type SnapshotDeleteTarget,
	type SnapshotEncryptionOptions,
	type SnapshotGetOptions,
	type SnapshotGetToFileOptions,
	type SnapshotKeySettingNames,
	type SnapshotListOptions,
	type SnapshotListPage,
	type SnapshotObjectMeta,
	type SnapshotObjectStore,
	type SnapshotPutIfAbsentOptions,
	type SnapshotPutIfAbsentResult,
	type SnapshotStorageKind,
	type SnapshotTouchOptions,
	sha256FromDataObjectKey,
	snapshotCacheNamespace,
} from "./types.js";
import { SnapshotVerifiedMemo, strongVersionToken } from "./verified-memo.js";

export const SNAPSHOT_ENCRYPTION_KEY_ENV = "ATOMIC_SNAPSHOTS_ENCRYPTION_KEY";
const ENVELOPE_MAGIC = new Uint8Array([0x41, 0x54, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x00]); // "ATENC1\0\0"
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = ENVELOPE_MAGIC.byteLength + IV_BYTES + TAG_BYTES;

function parseKeyBytes(raw: Uint8Array | string, source: SnapshotConfigSource, field: string): Uint8Array {
	if (raw instanceof Uint8Array) {
		if (raw.byteLength === 32) return new Uint8Array(raw);
		const text = new TextDecoder().decode(raw).trim();
		return parseKeyBytes(text, source, field);
	}
	const trimmed = raw.trim();
	if (/^[0-9a-fA-F]{64}$/u.test(trimmed)) {
		return new Uint8Array(Buffer.from(trimmed, "hex"));
	}
	const decoded = Buffer.from(trimmed, "base64");
	if (decoded.byteLength === 32 && decoded.toString("base64").replace(/=+$/u, "") === trimmed.replace(/=+$/u, "")) {
		return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
	}
	throw new SnapshotConfigError({
		code: "invalid-setting",
		source,
		field,
		summary: "Snapshot client-side encryption key must decode to exactly 32 bytes (256 bits)",
		hint:
			"Generate a key with `openssl rand -base64 32` and " +
			(field === SNAPSHOT_ENCRYPTION_KEY_ENV || field === DEFAULT_KEY_NAMES.keyFile
				? `store it in ${SNAPSHOT_ENCRYPTION_KEY_ENV} or a mode-0600 file referenced by ${DEFAULT_KEY_NAMES.keyFile}`
				: `pass it as ${field}`) +
			`. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
	});
}

/**
 * Checks a key given as SDK bytes or as `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY` text without reading any file, so a key that
 * can't be used is refused before a store is opened.
 */
export function assertSnapshotEncryptionKey(
	raw: Uint8Array | string,
	source: SnapshotConfigSource,
	field: string,
): void {
	parseKeyBytes(raw, source, field);
}

/**
 * Refuses encryption options that would open a store without the encryption they ask for: a missing or unknown mode,
 * or a key next to server-side mode. Client-side mode's key is checked when it is loaded.
 */
export function assertSnapshotEncryptionOptions(encryption: SnapshotEncryptionOptions | undefined): void {
	if (encryption === undefined) return;
	const refuse = (field: string, summary: string, hint: string): never => {
		throw new SnapshotConfigError({ code: "invalid-setting", source: "sdk", field, summary, hint });
	};
	if (typeof encryption !== "object" || encryption === null) {
		refuse(
			"snapshots.encryption",
			"snapshots.encryption must be an object",
			'Pass { mode: "aes-256-gcm", key } or { mode: "sse" }, or leave snapshots.encryption out.',
		);
	}
	const mode: unknown = encryption.mode;
	if (mode !== "aes-256-gcm" && mode !== "sse") {
		refuse(
			"snapshots.encryption.mode",
			mode === undefined
				? "snapshots.encryption is set without a mode"
				: `Invalid snapshots.encryption.mode "${String(mode)}"`,
			'Set snapshots.encryption.mode to "aes-256-gcm" for client-side encryption, or "sse" for the store\'s own.',
		);
	}
	if (mode === "sse" && (encryption.key !== undefined || encryption.keyFile !== undefined)) {
		refuse(
			"snapshots.encryption.mode",
			'An encryption key is set, but snapshots.encryption.mode is "sse", so it would not be used',
			'Set snapshots.encryption.mode to "aes-256-gcm" to encrypt with that key, or remove the key.',
		);
	}
}

/** Atomic's own settings for a store's client-side key, as messages name them. */
const DEFAULT_KEY_NAMES: SnapshotKeySettingNames = {
	source: "settings",
	keyFile: "snapshots.encryption.keyFile",
	key: "snapshots.encryption.key",
};

/**
 * Loads a 32-byte client-side encryption key from SDK bytes, env var, or keyFile (never settings.json). `names` are
 * the settings the key came from, as a refusal names them.
 */
export async function loadSnapshotEncryptionKey(
	options: SnapshotEncryptionOptions,
	env: NodeJS.ProcessEnv = process.env,
	source: SnapshotConfigSource = "settings",
	names: SnapshotKeySettingNames = DEFAULT_KEY_NAMES,
): Promise<Uint8Array> {
	if (options.key !== undefined) {
		return parseKeyBytes(options.key, "sdk", names.key);
	}
	const envKey = env[SNAPSHOT_ENCRYPTION_KEY_ENV];
	if (envKey !== undefined && envKey.trim() !== "") {
		return parseKeyBytes(envKey, "env", SNAPSHOT_ENCRYPTION_KEY_ENV);
	}
	if (options.keyFile !== undefined && options.keyFile.trim() !== "") {
		const fileBytes = await readKeyFile(options.keyFile, source, names.keyFile);
		return parseKeyBytes(
			new Uint8Array(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength),
			source,
			names.keyFile,
		);
	}
	throw new SnapshotConfigError({
		code: "invalid-setting",
		source,
		field: "snapshots.encryption",
		summary: 'Client-side snapshot encryption ("aes-256-gcm") is enabled, but no encryption key is configured',
		hint:
			`Set ${SNAPSHOT_ENCRYPTION_KEY_ENV} or snapshots.encryption.keyFile to a 32-byte key, ` +
			`or set snapshots.encryption.mode to "sse". See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
	});
}

/** `path` as one word of a POSIX shell command. */
function shellWord(path: string): string {
	return /^[\w@%+=:,./-]+$/u.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
}

/**
 * Reads a key file as a host's secrets file is read: only a regular file, and on Linux and macOS never through a link,
 * never waiting on a named pipe, and only one with mode 0600 that this user owns. Windows has neither open flag, so
 * there a link to a regular file is followed. A refusal names the file and the command that fixes it. Only the mode
 * and owner are checked: an ACL that grants others access, as macOS allows next to mode 0600, is not read.
 */
async function readKeyFile(path: string, source: SnapshotConfigSource, field: string): Promise<Buffer> {
	const refuse = (summary: string, hint: string, cause?: unknown): SnapshotConfigError =>
		new SnapshotConfigError({
			code: "invalid-setting",
			source,
			field,
			summary: `Snapshot encryption key file "${path}" ${summary}`,
			hint,
			...(cause !== undefined ? { cause } : {}),
		});
	const unreadable = (error: unknown): SnapshotConfigError =>
		refuse("could not be read", "Verify the key file exists and is readable by this user, with mode 0600.", error);
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ELOOP") {
			const target = await realpath(path).catch(() => undefined);
			throw refuse(
				"is a symbolic link",
				target !== undefined
					? `Set ${field} to the file itself: ${target}`
					: `Set ${field} to the key file itself, not a link to it.`,
				error,
			);
		}
		throw unreadable(error);
	}
	try {
		const stat = await handle.stat().catch((error: unknown) => {
			throw unreadable(error);
		});
		if (!stat.isFile()) throw refuse("is not a regular file", `Point ${field} at the key file.`);
		if (process.platform !== "win32") {
			const mode = stat.mode & 0o777;
			if (mode !== 0o600) {
				throw refuse(`has mode ${mode.toString(8)}; it must be 600`, `Run \`chmod 600 ${shellWord(path)}\`.`);
			}
			if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
				throw refuse(
					"is owned by another user",
					`Run \`sudo chown ${userInfo().username} ${shellWord(path)}\` so that it is yours.`,
				);
			}
		}
		return await handle.readFile().catch((error: unknown) => {
			throw unreadable(error);
		});
	} finally {
		await handle.close().catch(() => {});
	}
}

function shouldEncryptKey(key: string): boolean {
	return (
		key.startsWith("data/sha256/") ||
		key.startsWith("manifests/") ||
		(key.startsWith("bases/") && key.endsWith(".json"))
	);
}

function buildAad(key: string, plaintextSha256: string): Uint8Array {
	return new TextEncoder().encode(`${key}\0${plaintextSha256}`);
}

export function encryptSnapshotPayload(
	key: string,
	plaintext: Uint8Array,
	plaintextSha256: string,
	encryptionKey: Uint8Array,
): Uint8Array {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv("aes-256-gcm", encryptionKey, iv);
	cipher.setAAD(buildAad(key, plaintextSha256));
	const encrypted = cipher.update(plaintext);
	const final = cipher.final();
	const tag = cipher.getAuthTag();

	const out = new Uint8Array(HEADER_BYTES + encrypted.byteLength + final.byteLength);
	out.set(ENVELOPE_MAGIC, 0);
	out.set(iv, ENVELOPE_MAGIC.byteLength);
	out.set(tag, ENVELOPE_MAGIC.byteLength + IV_BYTES);
	out.set(encrypted, HEADER_BYTES);
	out.set(final, HEADER_BYTES + encrypted.byteLength);
	return out;
}

export function decryptSnapshotPayload(
	key: string,
	envelope: Uint8Array,
	expectedPlaintextSha256: string | undefined,
	encryptionKey: Uint8Array,
	storageUrl: string,
	/** The setting the store's key came from, as a refusal names it. */
	keySetting = `${SNAPSHOT_ENCRYPTION_KEY_ENV} / ${DEFAULT_KEY_NAMES.keyFile}`,
): Uint8Array {
	if (envelope.byteLength < HEADER_BYTES) {
		throw new SnapshotStoreError({
			code: "corrupt",
			storageUrl,
			key,
			operation: "decrypt",
			summary: `Encrypted snapshot object "${key}" is truncated (${envelope.byteLength} bytes)`,
			hint: "Verify that client-side encryption settings match how this snapshot storage was written.",
			retryable: false,
		});
	}
	for (let i = 0; i < ENVELOPE_MAGIC.byteLength; i++) {
		if (envelope[i] !== ENVELOPE_MAGIC[i]) {
			throw new SnapshotStoreError({
				code: "corrupt",
				storageUrl,
				key,
				operation: "decrypt",
				summary: `Snapshot object "${key}" is not in ATENC1 encrypted format`,
				hint: 'If this storage contains unencrypted snapshots, set snapshots.encryption.mode to "sse".',
				retryable: false,
			});
		}
	}
	const iv = envelope.subarray(ENVELOPE_MAGIC.byteLength, ENVELOPE_MAGIC.byteLength + IV_BYTES);
	const tag = envelope.subarray(ENVELOPE_MAGIC.byteLength + IV_BYTES, HEADER_BYTES);
	const ciphertext = envelope.subarray(HEADER_BYTES);
	const aadSha = sha256FromDataObjectKey(key) ?? "";

	try {
		const decipher = createDecipheriv("aes-256-gcm", encryptionKey, iv);
		decipher.setAAD(buildAad(key, aadSha));
		decipher.setAuthTag(tag);
		const first = decipher.update(ciphertext);
		const rest = decipher.final();
		const plaintext = new Uint8Array(first.byteLength + rest.byteLength);
		plaintext.set(first, 0);
		plaintext.set(rest, first.byteLength);
		if (expectedPlaintextSha256 !== undefined) {
			const actualSha = sha256Bytes(plaintext);
			if (actualSha !== expectedPlaintextSha256) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl,
					key,
					operation: "decrypt",
					summary: `Decrypted checksum mismatch for "${key}": expected ${expectedPlaintextSha256}, got ${actualSha}`,
					hint: "The object failed integrity verification after decryption.",
					retryable: false,
				});
			}
		}
		return plaintext;
	} catch (error) {
		if (error instanceof SnapshotStoreError) throw error;
		throw new SnapshotStoreError({
			code: "corrupt",
			storageUrl,
			key,
			operation: "decrypt",
			summary: `Failed to authenticate or decrypt snapshot object "${key}"`,
			hint: `Check that ${keySetting} matches the key used to write this storage.`,
			retryable: false,
			cause: error,
		});
	}
}

export class EncryptedSnapshotObjectStore implements SnapshotObjectStore {
	readonly storageType: SnapshotStorageKind;
	readonly url: string;
	readonly cacheNamespace: string;
	readonly usesHostCredential?: boolean;
	/** Present only when the wrapped store has one, so probes fall back to put/get/delete otherwise. */
	readonly writeProbe?: (payload: Uint8Array, signal?: AbortSignal) => Promise<void>;
	private readonly inner: SnapshotObjectStore;
	private readonly encryptionKey: Uint8Array;
	private readonly verifiedMemo: SnapshotVerifiedMemo;

	/** The setting this store's key came from, as a refusal names it. */
	private readonly keySetting: string | undefined;

	constructor(inner: SnapshotObjectStore, encryptionKey: Uint8Array, cacheDir?: string, keySetting?: string) {
		this.keySetting = keySetting;
		if (encryptionKey.byteLength !== 32) {
			throw new Error("EncryptedSnapshotObjectStore requires a 32-byte AES-256 key");
		}
		this.inner = inner;
		this.storageType = inner.storageType;
		this.url = inner.url;
		this.usesHostCredential = inner.usesHostCredential;
		const innerWriteProbe = inner.writeProbe;
		if (typeof innerWriteProbe === "function") {
			this.writeProbe = (payload, signal) => innerWriteProbe.call(inner, payload, signal);
		}
		this.encryptionKey = new Uint8Array(encryptionKey);
		// Plaintext cached under one key must never answer a store opened with another key or none.
		const keyFingerprint = createHmac("sha256", this.encryptionKey)
			.update("atomic snapshot cache namespace")
			.digest("hex");
		this.cacheNamespace = `${inner.cacheNamespace ?? ""}\0aes-256-gcm:${keyFingerprint}`;
		this.verifiedMemo = new SnapshotVerifiedMemo(snapshotCacheNamespace(this), cacheDir);
	}

	private encryptedToken(meta: {
		readonly generation?: string;
		readonly etag?: string;
		readonly size?: number;
	}): string | undefined {
		const ver = meta.generation ?? strongVersionToken(meta.etag);
		if (!ver) return undefined;
		return meta.size !== undefined ? `${ver}:${meta.size}` : ver;
	}

	async putIfAbsent(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions,
	): Promise<SnapshotPutIfAbsentResult> {
		if (!shouldEncryptKey(key)) {
			return this.inner.putIfAbsent(key, source, options);
		}
		const plaintextSha256 = assertSha256Hex(options.sha256, this.url);
		const plaintext = await readByteSourceToBuffer(source, options.size, this.url, key, options.signal);
		const actualPlaintextSha = sha256Bytes(plaintext);
		if (actualPlaintextSha !== plaintextSha256) {
			throw new SnapshotStoreError({
				code: "corrupt",
				storageUrl: this.url,
				key,
				operation: "putIfAbsent",
				summary: `Plaintext SHA-256 mismatch before encrypting "${key}": expected ${plaintextSha256}, got ${actualPlaintextSha}`,
				hint: "The source bytes changed before encryption; aborting upload.",
				retryable: false,
			});
		}
		const isCasKey = sha256FromDataObjectKey(key) === plaintextSha256;
		// HEAD first on content-addressed keys so valid existing encrypted blobs are verified without re-uploading.
		if (isCasKey) {
			const existingMeta = await this.inner.head(key, { signal: options.signal });
			if (existingMeta !== undefined) {
				return this.verifyOrRepairEncryptedConflict(key, plaintext, plaintextSha256, existingMeta, options.signal);
			}
		}

		// For manifests where the key does not embed the hash, bind AAD to key + "" so decryption works with or without expectedSha256.
		const aadSha = sha256FromDataObjectKey(key) ?? "";
		const envelope = encryptSnapshotPayload(key, plaintext, aadSha, this.encryptionKey);
		const ciphertextSha256 = sha256Bytes(envelope);

		try {
			const res = await this.inner.putIfAbsent(key, envelope, {
				sha256: ciphertextSha256,
				size: envelope.byteLength,
				contentType: "application/octet-stream",
				signal: options.signal,
			});
			await this.verifiedMemo.record(
				key,
				plaintextSha256,
				plaintext.byteLength,
				this.encryptedToken({ generation: res.generation, etag: res.etag, size: envelope.byteLength }),
			);
			return { ...res, bytes: plaintext.byteLength };
		} catch (error) {
			// Concurrent writer or dedup with a different random IV causes inner hash mismatch on 412,
			// or existing object is corrupt ciphertext: verify plaintext or conditionally repair.
			if (
				error instanceof SnapshotStoreError &&
				(error.code === "corrupt" || error.code === "precondition-failed")
			) {
				const meta = await this.inner.head(key, { signal: options.signal });
				if (meta !== undefined) {
					return this.verifyOrRepairEncryptedConflict(
						key,
						plaintext,
						plaintextSha256,
						meta,
						options.signal,
						envelope,
						ciphertextSha256,
					);
				}
			}
			throw error;
		}
	}

	private async verifyOrRepairEncryptedConflict(
		key: string,
		plaintext: Uint8Array,
		plaintextSha256: string,
		existingMeta: SnapshotObjectMeta,
		signal?: AbortSignal,
		precomputedEnvelope?: Uint8Array,
		precomputedCipherSha?: string,
	): Promise<SnapshotPutIfAbsentResult> {
		const expectedCipherSize = plaintext.byteLength + HEADER_BYTES;
		const existingToken = this.encryptedToken(existingMeta);
		if (
			existingMeta.size === expectedCipherSize &&
			(await this.verifiedMemo.has(key, plaintextSha256, plaintext.byteLength, existingToken))
		) {
			return {
				created: false,
				bytes: plaintext.byteLength,
				etag: existingMeta.etag,
				generation: existingMeta.generation,
				metageneration: existingMeta.metageneration,
				lastModified: existingMeta.lastModified,
				storeNow: existingMeta.storeNow,
			};
		}

		try {
			// The memo vouches only for the version whose bytes this read checked, never for the one the head saw:
			// the object can change in between and, with an ETag that is a digest of its bytes, even change back.
			let delivered: { readonly etag?: string; readonly generation?: string } | undefined;
			const existingPlaintext = await this.get(key, {
				expectedSha256: plaintextSha256,
				signal,
				onVersion: (version) => {
					delivered = version;
				},
			});
			if (existingPlaintext !== undefined && existingPlaintext.byteLength === plaintext.byteLength) {
				const deliveredToken =
					delivered !== undefined ? this.encryptedToken({ ...delivered, size: expectedCipherSize }) : undefined;
				if (deliveredToken !== undefined) {
					await this.verifiedMemo.record(key, plaintextSha256, plaintext.byteLength, deliveredToken);
				}
				return {
					created: false,
					bytes: plaintext.byteLength,
					etag: existingMeta.etag,
					generation: existingMeta.generation,
					metageneration: existingMeta.metageneration,
					lastModified: existingMeta.lastModified,
					storeNow: existingMeta.storeNow,
				};
			}
		} catch (error) {
			if (!(error instanceof SnapshotStoreError && error.code === "corrupt")) {
				throw error;
			}
		}

		// For content-addressed keys holding corrupt ciphertext, conditionally overwrite on the bad
		// ETag/generation with freshly encrypted verified ciphertext (ZERO DELETE calls on hot path!).
		if (
			sha256FromDataObjectKey(key) === plaintextSha256 &&
			typeof this.inner.putConditional === "function" &&
			(existingMeta.etag !== undefined || existingMeta.generation !== undefined)
		) {
			const aadSha = sha256FromDataObjectKey(key) ?? "";
			const envelope = precomputedEnvelope ?? encryptSnapshotPayload(key, plaintext, aadSha, this.encryptionKey);
			const cipherSha = precomputedCipherSha ?? sha256Bytes(envelope);
			try {
				const repaired = await this.inner.putConditional(key, envelope, {
					sha256: cipherSha,
					size: envelope.byteLength,
					contentType: "application/octet-stream",
					ifMatchEtag: existingMeta.etag,
					ifGenerationMatch: existingMeta.generation,
					signal,
				});
				let delivered: { readonly etag?: string; readonly generation?: string } | undefined;
				const checkPlain = await this.get(key, {
					expectedSha256: plaintextSha256,
					signal,
					onVersion: (version) => {
						delivered = version;
					},
				});
				if (checkPlain === undefined || checkPlain.byteLength !== plaintext.byteLength) {
					throw new SnapshotStoreError({
						code: "corrupt",
						storageUrl: this.url,
						key,
						operation: "putIfAbsent",
						summary: `Repaired encrypted snapshot object "${key}" failed post-write decryption verification`,
						hint: "Verify encryption key and storage integrity.",
						retryable: false,
					});
				}
				const deliveredToken =
					delivered !== undefined ? this.encryptedToken({ ...delivered, size: envelope.byteLength }) : undefined;
				if (deliveredToken !== undefined) {
					await this.verifiedMemo.record(key, plaintextSha256, plaintext.byteLength, deliveredToken);
				}
				return { ...repaired, created: true, bytes: plaintext.byteLength };
			} catch (repairError) {
				if (repairError instanceof SnapshotStoreError && repairError.code === "precondition-failed") {
					const rePlain = await this.get(key, { expectedSha256: plaintextSha256, signal });
					if (rePlain !== undefined && rePlain.byteLength === plaintext.byteLength) {
						const meta = await this.inner.head(key, { signal });
						return {
							created: false,
							bytes: plaintext.byteLength,
							etag: meta?.etag,
							generation: meta?.generation,
							metageneration: meta?.metageneration,
							lastModified: meta?.lastModified,
							storeNow: meta?.storeNow,
						};
					}
				}
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "putIfAbsent",
					summary: `Existing encrypted snapshot object "${key}" is corrupt and conditional overwrite repair failed`,
					hint: "Check encryption key and write permissions on this prefix.",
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
			summary: `Existing encrypted snapshot object "${key}" does not match expected plaintext content`,
			hint: "Refusing to dedupe or overwrite a mismatched immutable encrypted snapshot object.",
			retryable: false,
		});
	}

	head(key: string, options?: { readonly signal?: AbortSignal }): Promise<SnapshotObjectMeta | undefined> {
		return this.inner.head(key, options);
	}

	async get(key: string, options?: SnapshotGetOptions): Promise<Uint8Array | undefined> {
		if (!shouldEncryptKey(key)) {
			return this.inner.get(key, options);
		}
		// The version is announced only for a whole plaintext that decrypted and checked; a failed read or a range
		// announces none, so a caller never vouches for bytes it didn't get whole.
		let delivered: { readonly etag?: string; readonly generation?: string } | undefined;
		const envelope = await this.inner.get(key, {
			expectedSha256: null,
			signal: options?.signal,
			...(options?.onVersion !== undefined
				? {
						onVersion: (version: { readonly etag?: string; readonly generation?: string }) => {
							delivered = version;
						},
					}
				: {}),
		});
		if (envelope === undefined) return undefined;
		const expectedPlaintextSha =
			options?.expectedSha256 === null ? undefined : (options?.expectedSha256 ?? sha256FromDataObjectKey(key));
		const plaintext = decryptSnapshotPayload(
			key,
			envelope,
			expectedPlaintextSha,
			this.encryptionKey,
			this.url,
			...(this.keySetting === undefined ? [] : [this.keySetting]),
		);
		if (options?.range !== undefined) {
			const { start, endInclusive } = options.range;
			if (start >= plaintext.byteLength) return new Uint8Array(0);
			return plaintext.subarray(start, Math.min(endInclusive + 1, plaintext.byteLength));
		}
		if (delivered !== undefined) options?.onVersion?.(delivered);
		return plaintext;
	}

	async getToFile(key: string, destPath: string, options?: SnapshotGetToFileOptions): Promise<boolean> {
		if (!shouldEncryptKey(key)) {
			return this.inner.getToFile(key, destPath, options);
		}
		const plaintext = await this.get(key, {
			expectedSha256: options?.expectedSha256,
			signal: options?.signal,
		});
		if (plaintext === undefined) return false;
		await writeStreamToFileAtomic(
			(async function* () {
				yield plaintext;
			})(),
			destPath,
			{
				expectedSha256:
					options?.expectedSha256 === null ? undefined : (options?.expectedSha256 ?? sha256FromDataObjectKey(key)),
				storageUrl: this.url,
				key,
				sync: options?.sync,
				signal: options?.signal,
			},
		);
		return true;
	}

	listPage(prefix: string, options?: SnapshotListOptions): Promise<SnapshotListPage> {
		return this.inner.listPage(prefix, options);
	}

	list(
		prefix: string,
		options?: { readonly pageSize?: number; readonly signal?: AbortSignal },
	): AsyncIterable<SnapshotObjectMeta> {
		return this.inner.list(prefix, options);
	}

	deleteMany(
		keys: readonly SnapshotDeleteTarget[],
		options?: { readonly signal?: AbortSignal },
	): Promise<SnapshotDeleteManyResult> {
		return this.inner.deleteMany(keys, options);
	}

	async touch(key: string, options?: SnapshotTouchOptions): Promise<boolean> {
		// Inner store holds ciphertext, so omit plaintext expectedSha256 when delegating touch.
		return this.inner.touch(key, { signal: options?.signal });
	}

	getHead(chainId: string, options?: { readonly signal?: AbortSignal }): Promise<SnapshotChainHeadState | undefined> {
		return this.inner.getHead(chainId, options);
	}

	compareAndSwapHead(
		chainId: string,
		nextHead: SnapshotChainHead,
		options: CompareAndSwapHeadOptions,
	): Promise<CompareAndSwapHeadResult> {
		return this.inner.compareAndSwapHead(chainId, nextHead, options);
	}

	close(): Promise<void> {
		return this.inner.close();
	}
}
