/**
 * Optional client-side AES-256-GCM encryption wrapper for SnapshotObjectStore.
 *
 * Server-side encryption (SSE) is on by default on every cloud provider. Teams that want
 * zero-knowledge encryption at rest can opt in to `snapshots.encryption.mode = "aes-256-gcm"`,
 * supplying a 32-byte key exclusively via `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY` or
 * `snapshots.encryption.keyFile` (never inline in settings.json).
 *
 * The configured key is never used directly. HKDF-SHA256 (no salt) derives one key per purpose:
 * - the AES-256-GCM key for object contents (`info` "atomic snapshot object contents v2");
 * - the HMAC-SHA256 key for the names data objects are stored under (`info` "atomic snapshot object names v1");
 * - an 8-byte key ID written into every envelope (`info` "atomic snapshot key id v1"), so an object written with
 *   another key is refused naming both key IDs.
 *
 * Data objects keep their content address (`data/sha256/<2>/<sha256>`) everywhere Atomic names them, including in
 * manifests, but are stored as `data/keyed/<2>/<hmac>`, where `hmac` is the lowercase hex HMAC-SHA256 of the object's
 * 32-byte SHA-256 under the names key and `<2>` its first two characters. Without the key, a storage reader can't tell
 * which content an object holds or confirm a guess. Manifests, base records and chain heads keep their names.
 *
 * Envelope format (fixed 44-byte header + ciphertext):
 *   magic (8 bytes: "ATENC2\0\0") || key ID (8 bytes) || iv (12 bytes) || authTag (16 bytes) || ciphertext
 *
 * AAD is "atomic-snapshot-object/v2", the key ID in hex, the object's key (its content address for a data object)
 * and its plaintext SHA-256 for a data object ("" otherwise), each followed by a zero byte except the last, so
 * ciphertext can't be moved to another name or read under another key. Objects in the earlier "ATENC1" format are
 * refused with a message to create a new storage location.
 * Because AES-256-GCM uses a fresh random 96-bit nonce per upload, `putIfAbsent` handles
 * idempotent dedup by decrypting the existing object on conflict and verifying its plaintext
 * SHA-256 matches the caller's expected hash before returning `{ created: false }`.
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import { quoteShellWord } from "../../utils/shell-word.ts";
import {
	SNAPSHOT_CLOUD_STORAGE_DOCS_URL,
	SnapshotConfigError,
	type SnapshotConfigSource,
	SnapshotStoreError,
} from "./errors.js";
import { LocalSnapshotObjectStore } from "./local.js";
import {
	assertObjectSize,
	objectStored,
	readByteSourceToBuffer,
	sha256Bytes,
	writeStreamToFileAtomic,
} from "./stream-utils.js";
import {
	assertSha256Hex,
	type CompareAndSwapHeadOptions,
	type CompareAndSwapHeadResult,
	isDataObjectKey,
	KEYED_DATA_OBJECT_PREFIX,
	type SnapshotByteSource,
	type SnapshotChainHead,
	type SnapshotChainHeadState,
	type SnapshotDeleteManyResult,
	type SnapshotDeleteTarget,
	type SnapshotEncryptionOptions,
	type SnapshotFolderId,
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
const ENVELOPE_MAGIC = new Uint8Array([0x41, 0x54, 0x45, 0x4e, 0x43, 0x32, 0x00, 0x00]); // "ATENC2\0\0"
/** The format earlier builds wrote, with the object's plaintext digest in its stored name. */
const EARLIER_ENVELOPE_MAGIC = new Uint8Array([0x41, 0x54, 0x45, 0x4e, 0x43, 0x31, 0x00, 0x00]); // "ATENC1\0\0"
const KEY_ID_BYTES = 8;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = ENVELOPE_MAGIC.byteLength + KEY_ID_BYTES + IV_BYTES + TAG_BYTES;

/** The keys one configured 32-byte snapshot key yields, one per purpose. */
export interface SnapshotEncryptionKeys {
	/** AES-256-GCM key for object contents. */
	readonly contentKey: Uint8Array;
	/** HMAC-SHA256 key for the names data objects are stored under. */
	readonly nameKey: Uint8Array;
	/** Identifies the configured key in every envelope without revealing it. */
	readonly keyId: Uint8Array;
}

/**
 * HKDF-SHA256 (RFC 5869) with an empty salt, built on HMAC so that deriving keys never blocks the event loop the way
 * `crypto.hkdfSync` would.
 */
export function hkdfSha256(ikm: Uint8Array, info: string, length: number): Uint8Array {
	const prk = createHmac("sha256", new Uint8Array(32)).update(ikm).digest();
	const out = new Uint8Array(length);
	let previous = new Uint8Array(0);
	for (let block = 1, at = 0; at < length; block++) {
		previous = new Uint8Array(
			createHmac("sha256", prk)
				.update(previous)
				.update(info)
				.update(new Uint8Array([block]))
				.digest(),
		);
		out.set(previous.subarray(0, Math.min(previous.byteLength, length - at)), at);
		at += previous.byteLength;
	}
	return out;
}

function derive(key: Uint8Array, info: string, length: number): Uint8Array {
	return hkdfSha256(key, info, length);
}

/** Derives the content key, the names key and the key ID from a configured 32-byte snapshot key (HKDF-SHA256). */
export function deriveSnapshotEncryptionKeys(key: Uint8Array): SnapshotEncryptionKeys {
	if (key.byteLength !== 32) {
		throw new Error("Snapshot encryption requires a 32-byte key");
	}
	return {
		contentKey: derive(key, "atomic snapshot object contents v2", 32),
		nameKey: derive(key, "atomic snapshot object names v1", 32),
		keyId: derive(key, "atomic snapshot key id v1", KEY_ID_BYTES),
	};
}

/** The name a data object with SHA-256 `sha256` is stored under in storage encrypted with `nameKey`. */
export function keyedDataObjectKey(nameKey: Uint8Array, sha256: string): string {
	const digest = Buffer.from(assertSha256Hex(sha256), "hex");
	const name = createHmac("sha256", nameKey).update(digest).digest("hex");
	return `${KEYED_DATA_OBJECT_PREFIX}${name.slice(0, 2)}/${name}`;
}

function startsWithBytes(bytes: Uint8Array, prefix: Uint8Array): boolean {
	if (bytes.byteLength < prefix.byteLength) return false;
	for (let i = 0; i < prefix.byteLength; i++) {
		if (bytes[i] !== prefix[i]) return false;
	}
	return true;
}

function trimTrailingEquals(value: string): string {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 0x3d) end -= 1;
	return end === value.length ? value : value.slice(0, end);
}

/**
 * The 32-byte key in `raw`: the bytes themselves, or 64 hex digits or base64. `inFile` says `field` names a file
 * holding the key, so a refusal asks for that file's path, never the key.
 */
function parseKeyBytes(
	raw: Uint8Array | string,
	source: SnapshotConfigSource,
	field: string,
	inFile = false,
): Uint8Array {
	if (raw instanceof Uint8Array) {
		if (raw.byteLength === 32) return new Uint8Array(raw);
		const text = new TextDecoder().decode(raw).trim();
		return parseKeyBytes(text, source, field, inFile);
	}
	const trimmed = raw.trim();
	if (/^[0-9a-fA-F]{64}$/u.test(trimmed)) {
		return new Uint8Array(Buffer.from(trimmed, "hex"));
	}
	const decoded = Buffer.from(trimmed, "base64");
	if (decoded.byteLength === 32 && trimTrailingEquals(decoded.toString("base64")) === trimTrailingEquals(trimmed)) {
		return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
	}
	throw new SnapshotConfigError({
		code: "invalid-setting",
		source,
		field,
		summary: "Snapshot client-side encryption key must decode to exactly 32 bytes (256 bits)",
		hint:
			"Use the key this storage was encrypted with, as 32 bytes, 64 hex digits or base64 (for new storage, make " +
			"one with `openssl rand -base64 32`): " +
			(field === SNAPSHOT_ENCRYPTION_KEY_ENV || field === DEFAULT_KEY_NAMES.keyFile
				? `set it in ${SNAPSHOT_ENCRYPTION_KEY_ENV}, or put it in a file only you can read (mode 0600) and set ${DEFAULT_KEY_NAMES.keyFile} to that file's path`
				: inFile
					? `put it in a file only you can read (mode 0600) and pass that file's path as ${field}`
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
			true,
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
			summary: `Snapshot encryption key file "${path}", given as ${field}, ${summary}`,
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

/** How to open encrypted storage with the key it was written with, whichever way keys are set. */
const SUPPLY_THE_KEY =
	'in ATOMIC_SNAPSHOTS_ENCRYPTION_KEY, or set snapshots.encryption.mode to "aes-256-gcm" with ' +
	"snapshots.encryption.keyFile (from the SDK, pass it as snapshots.encryption.key)";

/**
 * How to supply the key storage was written with, through `keySetting`, the setting the store's key came from: a key
 * file setting takes a file's path, never the key. Without one, the storage key's own settings. A base store opened
 * with the storage's key, as none of its own was given, takes its own key through `ownKeySetting`.
 */
function supplyTheKey(keySetting: string | undefined, ownKeySetting?: string): string {
	if (keySetting === undefined) return `Set the key it was written with ${SUPPLY_THE_KEY}`;
	if (ownKeySetting !== undefined) {
		return `This base store was opened with the storage's key (${keySetting}), as no key of its own was given. ${supplyTheKey(ownKeySetting)}`;
	}
	return /key-?file$/iu.test(keySetting)
		? `Put the key it was written with in a file only you can read (mode 0600) and pass its path as ${keySetting}`
		: `Set ${keySetting} to the key it was written with`;
}

/**
 * What to say when bytes that client-side encryption wrote are read from a store opened without it: a setting to
 * change, not damage. Names the key ID they were written with, when they say one. A separate base store names
 * `ownKeySetting`, the setting that gives it its own key: the storage's settings would encrypt the storage too. None
 * when the bytes aren't encrypted.
 */
export function readWithoutKeyRefusal(
	raw: Uint8Array,
	storageUrl: string,
	ownKeySetting?: string,
): { readonly summary: string; readonly hint: string } | undefined {
	const current = startsWithBytes(raw, ENVELOPE_MAGIC);
	if (!current && !startsWithBytes(raw, EARLIER_ENVELOPE_MAGIC)) return undefined;
	const idStart = ENVELOPE_MAGIC.byteLength;
	const keyId =
		current && raw.byteLength >= idStart + KEY_ID_BYTES
			? Buffer.from(raw.subarray(idStart, idStart + KEY_ID_BYTES)).toString("hex")
			: undefined;
	if (ownKeySetting !== undefined) {
		return {
			summary:
				`Base store ${storageUrl} is encrypted with client-side encryption` +
				`${keyId === undefined ? "" : ` (key ID ${keyId})`}, but no key was given for it`,
			hint: `${supplyTheKey(ownKeySetting)}.`,
		};
	}
	return {
		summary:
			`Snapshot storage ${storageUrl} is encrypted with client-side encryption` +
			`${keyId === undefined ? "" : ` (key ID ${keyId})`}, but snapshot encryption isn't on here`,
		hint: `Set the key it was written with ${SUPPLY_THE_KEY}.`,
	};
}

function shouldEncryptKey(key: string): boolean {
	return (
		key.startsWith("data/sha256/") ||
		key.startsWith("manifests/") ||
		(key.startsWith("bases/") && key.endsWith(".json"))
	);
}

function buildAad(keyId: Uint8Array, key: string, plaintextSha256: string): Uint8Array {
	return new TextEncoder().encode(
		`atomic-snapshot-object/v2\0${Buffer.from(keyId).toString("hex")}\0${key}\0${plaintextSha256}`,
	);
}

/**
 * Encrypts `plaintext` for the object `key` (a data object's content address, not its stored name). Pass the
 * plaintext SHA-256 for a data object and "" for any other object.
 */
export function encryptSnapshotPayload(
	key: string,
	plaintext: Uint8Array,
	plaintextSha256: string,
	keys: SnapshotEncryptionKeys,
): Uint8Array {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv("aes-256-gcm", keys.contentKey, iv);
	cipher.setAAD(buildAad(keys.keyId, key, plaintextSha256));
	const encrypted = cipher.update(plaintext);
	const final = cipher.final();
	const tag = cipher.getAuthTag();

	const out = new Uint8Array(HEADER_BYTES + encrypted.byteLength + final.byteLength);
	let at = 0;
	out.set(ENVELOPE_MAGIC, at);
	at += ENVELOPE_MAGIC.byteLength;
	out.set(keys.keyId, at);
	at += KEY_ID_BYTES;
	out.set(iv, at);
	at += IV_BYTES;
	out.set(tag, at);
	out.set(encrypted, HEADER_BYTES);
	out.set(final, HEADER_BYTES + encrypted.byteLength);
	return out;
}

export function decryptSnapshotPayload(
	key: string,
	envelope: Uint8Array,
	expectedPlaintextSha256: string | undefined,
	keys: SnapshotEncryptionKeys,
	storageUrl: string,
	/** The setting the store's key came from, as a refusal names it; absent, the storage key's own settings. */
	keySetting?: string,
	/** For a base store opened with the storage's key: the setting that gives it its own. */
	ownKeySetting?: string,
): Uint8Array {
	const refuse = (summary: string, hint: string, code: "corrupt" | "invalid-setting" = "corrupt"): never => {
		throw new SnapshotStoreError({
			code,
			storageUrl,
			key,
			operation: "decrypt",
			summary,
			hint,
			retryable: false,
		});
	};
	// Encryption settings that don't match how the storage was written are a setting to change, not damage.
	const mismatch = (summary: string, hint: string): never => refuse(summary, hint, "invalid-setting");
	if (startsWithBytes(envelope, EARLIER_ENVELOPE_MAGIC)) {
		mismatch(
			`Snapshot object "${key}" was encrypted by an earlier version of Atomic, which stored encrypted objects under names this version doesn't read`,
			"Start over on a new, empty snapshots.storage location (`atomic snapshots on --storage NEW_URL` keeps your encryption settings): prepare the base there with `atomic snapshots base create`, start a worktree from it with `atomic snapshots init`, make its files match your old worktree's (everything but .git, deletions included), and save it with `atomic snapshots save`. Stop using the old worktree: its chain and base are in the old storage. Steps: " +
				`${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}#encryption-that-cant-be-applied-stops-the-save-or-restore`,
		);
	}
	if (envelope.byteLength < HEADER_BYTES) {
		refuse(
			`Encrypted snapshot object "${key}" is truncated (${envelope.byteLength} bytes)`,
			"Verify that client-side encryption settings match how this snapshot storage was written.",
		);
	}
	if (!startsWithBytes(envelope, ENVELOPE_MAGIC)) {
		refuse(
			`Snapshot object "${key}" is not in ATENC2 encrypted format`,
			'If this storage contains unencrypted snapshots, set snapshots.encryption.mode to "sse".',
		);
	}
	const ourKeyId = Buffer.from(keys.keyId).toString("hex");
	const writtenKeyId = Buffer.from(
		envelope.subarray(ENVELOPE_MAGIC.byteLength, ENVELOPE_MAGIC.byteLength + KEY_ID_BYTES),
	).toString("hex");
	if (writtenKeyId !== ourKeyId) {
		mismatch(
			`Snapshot object "${key}" was encrypted with the key whose key ID is ${writtenKeyId}, but ${storageUrl} was opened with the key whose key ID is ${ourKeyId}`,
			`${supplyTheKey(keySetting, ownKeySetting)}. A key ID names a key without revealing it.`,
		);
	}
	const ivStart = ENVELOPE_MAGIC.byteLength + KEY_ID_BYTES;
	const iv = envelope.subarray(ivStart, ivStart + IV_BYTES);
	const tag = envelope.subarray(ivStart + IV_BYTES, HEADER_BYTES);
	const ciphertext = envelope.subarray(HEADER_BYTES);
	const aadSha = sha256FromDataObjectKey(key) ?? "";

	try {
		const decipher = createDecipheriv("aes-256-gcm", keys.contentKey, iv);
		decipher.setAAD(buildAad(keys.keyId, key, aadSha));
		decipher.setAuthTag(tag);
		const first = decipher.update(ciphertext);
		const rest = decipher.final();
		// GCM hands back every byte from `update`: joining an empty `final` onto it would hold a third copy.
		let plaintext = new Uint8Array(first.buffer, first.byteOffset, first.byteLength);
		if (rest.byteLength > 0) {
			plaintext = new Uint8Array(first.byteLength + rest.byteLength);
			plaintext.set(first, 0);
			plaintext.set(rest, first.byteLength);
		}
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
		const failed = new SnapshotStoreError({
			code: "corrupt",
			storageUrl,
			key,
			operation: "decrypt",
			summary: `Failed to authenticate or decrypt snapshot object "${key}"`,
			hint: `Check that ${keySetting ?? `${SNAPSHOT_ENCRYPTION_KEY_ENV} / ${DEFAULT_KEY_NAMES.keyFile}`} matches the key used to write this storage.`,
			retryable: false,
			cause: error,
		});
		damagedUnderThisKey.add(failed);
		throw failed;
	}
}

/**
 * Refusals of an object whose header names the reading store's key ID and whose ciphertext then fails authentication:
 * damage under that key, the one kind a write may repair. An object another key ID wrote, or one whose key can't be
 * told (truncated, or no envelope), is never overwritten.
 */
const damagedUnderThisKey = new WeakSet<SnapshotStoreError>();

export class EncryptedSnapshotObjectStore implements SnapshotObjectStore {
	readonly storageType: SnapshotStorageKind;
	readonly url: string;
	readonly cacheNamespace: string;
	readonly usesHostCredential?: boolean;
	/** A read holds the envelope and the plaintext. */
	readonly materializesReads = true;
	/** Present only when the wrapped store has one, so probes fall back to put/get/delete otherwise. */
	readonly writeProbe?: (payload: Uint8Array, signal?: AbortSignal) => Promise<void>;
	/** Data objects are stored under keyed names that reveal nothing about their content. */
	readonly dataObjectPrefix = KEYED_DATA_OBJECT_PREFIX;
	/** The key ID of the configured key, as 16 hex characters: what error messages name instead of the key. */
	readonly keyFingerprint: string;
	/** Present only when the wrapped store has one: the folder of a local store. */
	readonly rootFolderId?: () => Promise<SnapshotFolderId>;
	private readonly inner: SnapshotObjectStore;
	private readonly encryptionKey: Uint8Array;
	private readonly keys: SnapshotEncryptionKeys;
	/**
	 * Undefined over local storage, whose version of a file (its file ID, size and modification time) isn't a version
	 * every write changes: a rewrite of the same size can keep its time, as one right after a save does on Windows. So,
	 * as local storage itself does, every save there reads and checks the object it finds.
	 */
	private readonly verifiedMemo: SnapshotVerifiedMemo | undefined;

	/** The setting this store's key came from, as a refusal names it. */
	private readonly keySetting: string | undefined;
	readonly ownKeySetting: string | undefined;

	constructor(
		inner: SnapshotObjectStore,
		encryptionKey: Uint8Array,
		cacheDir?: string,
		keySetting?: string,
		ownKeySetting?: string,
	) {
		this.keySetting = keySetting;
		this.ownKeySetting = ownKeySetting;
		if (encryptionKey.byteLength !== 32) {
			throw new Error("EncryptedSnapshotObjectStore requires a 32-byte AES-256 key");
		}
		this.keys = deriveSnapshotEncryptionKeys(encryptionKey);
		this.keyFingerprint = Buffer.from(this.keys.keyId).toString("hex");
		this.inner = inner;
		this.storageType = inner.storageType;
		this.url = inner.url;
		this.usesHostCredential = inner.usesHostCredential;
		const innerWriteProbe = inner.writeProbe;
		if (typeof innerWriteProbe === "function") {
			this.writeProbe = (payload, signal) => innerWriteProbe.call(inner, payload, signal);
		}
		const innerRootFolderId = inner.rootFolderId;
		if (typeof innerRootFolderId === "function") {
			this.rootFolderId = () => innerRootFolderId.call(inner);
		}
		this.encryptionKey = new Uint8Array(encryptionKey);
		// Plaintext cached under one key must never answer a store opened with another key or none.
		const keyFingerprint = createHmac("sha256", this.encryptionKey)
			.update("atomic snapshot cache namespace")
			.digest("hex");
		this.cacheNamespace = `${inner.cacheNamespace ?? ""}\0aes-256-gcm:${keyFingerprint}`;
		this.verifiedMemo =
			inner.storageType === "local" ? undefined : new SnapshotVerifiedMemo(snapshotCacheNamespace(this), cacheDir);
	}

	/**
	 * Refuses reading or writing an object by its stored name, `data/keyed/...`: only listing, deleting and reading
	 * its metadata may name it so, as collection does. Through that name an object would be read or written without
	 * encryption. Also refuses any spelling of Atomic's namespaces, and of a record's `.json` suffix, other than
	 * lowercase ASCII.
	 */
	private refuseStoredName(key: string, operation: string): void {
		// A store whose file system ignores case (macOS, Windows) or folds Unicode would resolve `DATA/Keyed/...`,
		// `Manifests/...` or `data/SHA256/...` to a protected object while the routing below didn't see it as one:
		// Atomic's own namespaces are lowercase ASCII, so any other spelling of them is refused outright.
		const [namespace = "", kind] = key.split("/");
		if (
			!/^[a-z0-9._-]*$/u.test(namespace) ||
			(namespace === "data" && kind !== undefined && !/^[a-z0-9._-]*$/u.test(kind))
		) {
			throw new SnapshotStoreError({
				code: "invalid-key",
				storageUrl: this.url,
				key,
				operation,
				summary: `"${key}" spells a snapshot storage namespace in other than lowercase ASCII`,
				hint: "Name objects as Atomic does: data/sha256/..., manifests/..., bases/..., heads/... and locks/..., in lowercase.",
				retryable: false,
			});
		}
		// A base record is encrypted by its `.json` suffix, so the suffix is spelled exactly too: such a store would
		// resolve `bases/<id>.JSON` to the record while the routing sent it unencrypted. Manifests are held to the same.
		if ((namespace === "bases" || namespace === "manifests") && /\.json$/iu.test(key) && !key.endsWith(".json")) {
			throw new SnapshotStoreError({
				code: "invalid-key",
				storageUrl: this.url,
				key,
				operation,
				summary: `"${key}" spells the .json suffix of a snapshot record in other than lowercase ASCII`,
				hint: "Name base records bases/<id>.json and manifests manifests/<id>.json, with the suffix in lowercase.",
				retryable: false,
			});
		}
		// Under data/ only a well-formed content address or keyed name is a name: a malformed one would be routed
		// as an ordinary object and stored under a name holding its plaintext digest.
		if (namespace === "data" && !isDataObjectKey(key)) {
			throw new SnapshotStoreError({
				code: "invalid-key",
				storageUrl: this.url,
				key,
				operation,
				summary: `"${key}" is not a well-formed data object address`,
				hint: "Name a data object data/sha256/XX/SHA256, with SHA256 its 64 lowercase hex digits and XX their first two.",
				retryable: false,
			});
		}
		if (!key.startsWith(KEYED_DATA_OBJECT_PREFIX)) return;
		throw new SnapshotStoreError({
			code: "invalid-key",
			storageUrl: this.url,
			key,
			operation,
			summary: `"${key}" is the stored name of an encrypted data object, which is read and written only by its content address`,
			hint: "Pass the object's content address (data/sha256/XX/SHA256); the encrypted store maps it to its stored name.",
			retryable: false,
		});
	}

	/**
	 * The name `key` is stored under: a data object's content address becomes its keyed name; every other key, and a
	 * keyed name itself (as collection lists them), stays as it is.
	 */
	storedObjectKey(key: string): string {
		const sha256 = sha256FromDataObjectKey(key);
		return sha256 === undefined ? key : keyedDataObjectKey(this.keys.nameKey, sha256);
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
		this.refuseStoredName(key, "putIfAbsent");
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
			const existingMeta = await this.inner.head(this.storedObjectKey(key), { signal: options.signal });
			if (existingMeta !== undefined) {
				return this.verifyOrRepairEncryptedConflict(key, plaintext, plaintextSha256, existingMeta, options.signal);
			}
		}

		// For manifests where the key does not embed the hash, bind AAD to key + "" so decryption works with or without expectedSha256.
		const aadSha = sha256FromDataObjectKey(key) ?? "";
		const envelope = encryptSnapshotPayload(key, plaintext, aadSha, this.keys);
		const ciphertextSha256 = sha256Bytes(envelope);

		try {
			const res = await this.inner.putIfAbsent(this.storedObjectKey(key), envelope, {
				sha256: ciphertextSha256,
				size: envelope.byteLength,
				contentType: "application/octet-stream",
				signal: options.signal,
			});
			await this.verifiedMemo?.record(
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
				const meta = await this.inner.head(this.storedObjectKey(key), { signal: options.signal });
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
			this.verifiedMemo !== undefined &&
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

		// The version of the bytes this read got, as the wrapped store announces it with them. Both the memo and a repair
		// go by it, never by the version the head saw: the object can change in between and, with an ETag that is a
		// digest of its bytes, even change back.
		let read: { readonly etag?: string; readonly generation?: string } | undefined;
		let damaged = false;
		try {
			const envelope = await this.inner.get(this.storedObjectKey(key), {
				expectedSha256: null,
				signal,
				onVersion: (version) => {
					read = version;
				},
			});
			const existingPlaintext =
				envelope === undefined
					? undefined
					: decryptSnapshotPayload(
							key,
							envelope,
							plaintextSha256,
							this.keys,
							this.url,
							this.keySetting,
							this.ownKeySetting,
						);
			if (existingPlaintext !== undefined && existingPlaintext.byteLength === plaintext.byteLength) {
				const deliveredToken =
					read !== undefined ? this.encryptedToken({ ...read, size: expectedCipherSize }) : undefined;
				if (deliveredToken !== undefined) {
					await this.verifiedMemo?.record(key, plaintextSha256, plaintext.byteLength, deliveredToken);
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
			// Only damage under this store's key is repaired. An object another key ID wrote refuses as a setting to
			// change, naming both key IDs; one whose key can't be told, or that this key authenticates with other
			// content, is left as it is.
			if (!(error instanceof SnapshotStoreError)) throw error;
			if (!damagedUnderThisKey.has(error)) {
				if (error.code !== "corrupt") throw error;
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "putIfAbsent",
					summary: `Snapshot object "${key}" is already stored, but Atomic can't show it was damaged under this store's key (key ID ${this.keyFingerprint}), so it doesn't overwrite it`,
					hint: `If it is damaged, delete "${this.storedObjectKey(key)}" from the storage and save again.`,
					retryable: false,
					cause: error,
				});
			}
			damaged = true;
		}
		// A repair replaces exactly the version whose bytes were found damaged, through the store's conditional write.
		// Local storage repairs nothing, and neither does a store without a conditional write or that can't name the
		// version it read.
		const damagedVersion: { readonly etag?: string; readonly generation?: string } | undefined = read;
		if (
			damaged &&
			(this.inner.storageType === "local" ||
				this.inner.putConditional === undefined ||
				(damagedVersion?.etag === undefined && damagedVersion?.generation === undefined))
		) {
			throw this.unrepairedDamage(key);
		}

		// For content-addressed keys damaged under this key, conditionally overwrite that version (its ETag or
		// generation) with freshly encrypted verified ciphertext (ZERO DELETE calls on hot path!).
		if (damaged && sha256FromDataObjectKey(key) === plaintextSha256 && this.inner.putConditional !== undefined) {
			const aadSha = sha256FromDataObjectKey(key) ?? "";
			const envelope = precomputedEnvelope ?? encryptSnapshotPayload(key, plaintext, aadSha, this.keys);
			const cipherSha = precomputedCipherSha ?? sha256Bytes(envelope);
			try {
				const repaired = await this.inner.putConditional(this.storedObjectKey(key), envelope, {
					sha256: cipherSha,
					size: envelope.byteLength,
					contentType: "application/octet-stream",
					ifMatchEtag: damagedVersion?.etag,
					ifGenerationMatch: damagedVersion?.generation,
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
					await this.verifiedMemo?.record(key, plaintextSha256, plaintext.byteLength, deliveredToken);
				}
				return { ...repaired, created: true, bytes: plaintext.byteLength };
			} catch (repairError) {
				if (repairError instanceof SnapshotStoreError && repairError.code === "precondition-failed") {
					const rePlain = await this.get(key, { expectedSha256: plaintextSha256, signal });
					if (rePlain !== undefined && rePlain.byteLength === plaintext.byteLength) {
						const meta = await this.inner.head(this.storedObjectKey(key), { signal });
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

	/**
	 * The refusal of an object damaged under this store's key that it doesn't replace. Local storage replaces nothing:
	 * replacing a file only while it is still the damaged version would need one lock over every write and collection
	 * in the folder, not only over conditional overwrites. The message names the file and the command that removes it.
	 */
	private unrepairedDamage(key: string): SnapshotStoreError {
		const stored = this.storedObjectKey(key);
		// The file's path in the folder the local store bound and read it from: never decoded from a URL, which may spell
		// the folder in a way a URL reads differently, nor taken from a link that may point elsewhere since.
		const path = this.inner instanceof LocalSnapshotObjectStore ? this.inner.boundFilePath(stored) : undefined;
		if (path !== undefined) {
			const remove = `${process.platform === "win32" ? "Remove-Item -LiteralPath" : "rm --"} ${quoteShellWord(path)}`;
			return new SnapshotStoreError({
				code: "corrupt",
				storageUrl: this.url,
				key,
				operation: "putIfAbsent",
				summary: `Snapshot object "${key}" is damaged under this store's key, in ${path}. Local snapshot storage doesn't repair stored objects, so nothing was overwritten`,
				hint: `Remove it with \`${remove}\`, then run the save again (such as \`atomic snapshots save\`).`,
				retryable: false,
			});
		}
		return new SnapshotStoreError({
			code: "corrupt",
			storageUrl: this.url,
			key,
			operation: "putIfAbsent",
			summary:
				this.inner.storageType === "local"
					? `Snapshot object "${key}" is damaged under this store's key. Local snapshot storage doesn't repair stored objects, so nothing was overwritten`
					: `Snapshot object "${key}" is damaged under this store's key, but the store didn't say which version of it was read, so Atomic doesn't overwrite it`,
			hint: `Delete "${stored}" from ${this.url}, then run the save again.`,
			retryable: false,
		});
	}

	async head(key: string, options?: { readonly signal?: AbortSignal }): Promise<SnapshotObjectMeta | undefined> {
		// Collection reads a well-formed keyed name's metadata; every other name is checked as for a read.
		if (!(key.startsWith(KEYED_DATA_OBJECT_PREFIX) && isDataObjectKey(key))) this.refuseStoredName(key, "head");
		return this.inner.head(this.storedObjectKey(key), options);
	}

	async exists(key: string, options?: { readonly signal?: AbortSignal }): Promise<boolean> {
		// Whether the object is stored under its name here: one byte of an envelope says nothing it could be wrong about.
		if (!(key.startsWith(KEYED_DATA_OBJECT_PREFIX) && isDataObjectKey(key))) this.refuseStoredName(key, "exists");
		return await objectStored(this.inner, this.storedObjectKey(key), options);
	}

	async get(key: string, options?: SnapshotGetOptions): Promise<Uint8Array | undefined> {
		this.refuseStoredName(key, "get");
		assertObjectSize(options?.sizeBytes, this.url, key);
		if (!shouldEncryptKey(key)) {
			return this.inner.get(key, options);
		}
		// The version is announced only for a whole plaintext that decrypted and checked against its SHA-256; a failed
		// read, a range or an unchecked read announces none, so a caller never vouches for bytes it didn't check whole.
		let delivered: { readonly etag?: string; readonly generation?: string } | undefined;
		const envelope = await this.inner.get(this.storedObjectKey(key), {
			expectedSha256: null,
			// The envelope is the plaintext and a header of fixed size, so a known plaintext size bounds the read.
			...(options?.sizeBytes !== undefined ? { sizeBytes: options.sizeBytes + HEADER_BYTES } : {}),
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
			this.keys,
			this.url,
			this.keySetting,
			this.ownKeySetting,
		);
		if (options?.range !== undefined) {
			const { start, endInclusive } = options.range;
			if (start >= plaintext.byteLength) return new Uint8Array(0);
			return plaintext.subarray(start, Math.min(endInclusive + 1, plaintext.byteLength));
		}
		// Only plaintext checked against its SHA-256 vouches for the version it came from.
		if (delivered !== undefined && expectedPlaintextSha !== undefined) options?.onVersion?.(delivered);
		return plaintext;
	}

	async getToFile(key: string, destPath: string, options?: SnapshotGetToFileOptions): Promise<boolean> {
		this.refuseStoredName(key, "getToFile");
		assertObjectSize(options?.sizeBytes, this.url, key);
		if (!shouldEncryptKey(key)) {
			return this.inner.getToFile(key, destPath, options);
		}
		const plaintext = await this.get(key, {
			expectedSha256: options?.expectedSha256,
			sizeBytes: options?.sizeBytes,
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
		return this.inner.deleteMany(
			keys.map((target) =>
				typeof target === "string"
					? this.storedObjectKey(target)
					: { ...target, key: this.storedObjectKey(target.key) },
			),
			options,
		);
	}

	async touch(key: string, options?: SnapshotTouchOptions): Promise<boolean> {
		this.refuseStoredName(key, "touch");
		// Inner store holds ciphertext, so omit plaintext expectedSha256 when delegating touch.
		return this.inner.touch(this.storedObjectKey(key), { signal: options?.signal });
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
