/**
 * Memory images: the files of a virtual machine's memory (its memory, device state and configuration) that a pool
 * host's mount helper hands over with the checkpoint of a sleep save (a host save with `--sleep`), and that a wake gets
 * back (a host restore with `--memory-into`).
 *
 * An image lives under its own prefix, `memory/<id>/`, next to the disk chain it was saved with: one encrypted
 * `manifest.json` and numbered encrypted chunks (`chunks/000000`, `chunks/000001`, ...). Each file is turned into a
 * block-diff with no base, which holds only its data runs (holes are skipped, so a mostly empty memory file isn't read in
 * full), cut into chunks, compressed with zstd and encrypted. A save reads each file only through the descriptor the
 * helper sent, with positioned reads, and never by path. An image shares nothing with another image or with the
 * disk chain, so deleting everything under `memory/<id>/` drops it whole and nothing else; the disk collector never
 * reads `memory/`.
 *
 * Every object is encrypted with AES-256-GCM under a key derived (HKDF-SHA256, empty salt) from the image's own memory
 * key, with a fresh random nonce. The envelope is `ATMEM1\0\0 || key ID (8) || nonce (12) || tag (16) || ciphertext`,
 * and its authenticated data binds the key ID, the object's full key (so its image ID) and, for a chunk, the SHA-256 of
 * its plaintext, which only the encrypted manifest records. An object written under another key is refused naming both
 * key IDs, before any plaintext is produced.
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { constants as fsConstants, fstat } from "node:fs";
import { type FileHandle, lstat, mkdir, open, rm, rmdir, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { constants as zlibConstants, zstdCompress, zstdDecompress } from "node:zlib";
import type { ResolvedSnapshotStorageConfig } from "../snapshot-storage/config.js";
import { loadSnapshotEncryptionKey, SNAPSHOT_ENCRYPTION_KEY_ENV } from "../snapshot-storage/encryption.js";
import { isSnapshotConfigError } from "../snapshot-storage/errors.js";
import { sha256Bytes } from "../snapshot-storage/stream-utils.js";
import type { SnapshotObjectStore } from "../snapshot-storage/types.js";
import { runBounded } from "./bdiff-chunks.js";
import { DEFAULT_ZSTD_LEVEL, sha256FileStreaming, ZSTD_DECOMPRESS_WINDOW_LOG_MAX } from "./compression.js";
import type { MountHelperMemoryFile } from "./image-platform.js";
import { loadNativeBlockdiff } from "./native-blockdiff.js";
import { assertPrivateStateFolder } from "./private-state.js";
import { SnapshotError, type SnapshotMemoryImageReport } from "./types.js";

const zstdCompressAsync = promisify(zstdCompress);
const zstdDecompressAsync = promisify(zstdDecompress);

/** A memory image's ID: `mem-` and 128 random bits in lowercase hex. */
export const MEMORY_SNAPSHOT_ID_PATTERN = /^mem-[0-9a-f]{32}$/u;
/** How much of a file's block-diff one chunk holds before compression. */
export const MEMORY_CHUNK_BYTES = 8 * 1024 * 1024;
/** Chunk names have six digits, so an image holds at most this many. */
const MAX_MEMORY_CHUNKS = 999_999;
/** The most files a memory folder may hold: a virtual machine's snapshot folder holds a handful. */
const MAX_MEMORY_FILES = 64;
const MEMORY_FILE_NAME = /^[A-Za-z0-9._-]+$/u;
const CHUNK_CONCURRENCY = 8;
const KEY_FLAG = "--memory-encryption-key-file";

/** HKDF labels: the content key, and the key ID that envelopes and reports carry instead of the key. */
const CONTENT_KEY_LABEL = "atomic memory image contents v1";
const KEY_ID_LABEL = "atomic memory image key id v1";
const ENVELOPE_MAGIC = Buffer.from("ATMEM1\0\0", "latin1");
const KEY_ID_BYTES = 8;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = ENVELOPE_MAGIC.byteLength + KEY_ID_BYTES + IV_BYTES + TAG_BYTES;

/**
 * Linux file systems, by `statfs` type, that report a file's data runs exactly (`SEEK_DATA`/`SEEK_HOLE`), so a memory
 * file is read only where it holds data. Anywhere else its holes would be read as zeros in full.
 */
const DATA_RUN_FILE_SYSTEMS: ReadonlyMap<number, string> = new Map([
	[0x01021994, "tmpfs"],
	[0xef53, "ext4"],
	[0x58465342, "XFS"],
]);

const BDIFF_MAGIC = Buffer.from("BDIFFv1\0", "latin1");
const BDIFF_PREFIX_BYTES = 32;
const BDIFF_RANGE_BYTES = 16;
const BDIFF_BLOCK_BYTES = 4096;

export function memoryImagePrefix(snapshotId: string): string {
	return `memory/${snapshotId}/`;
}

function manifestKeyOf(snapshotId: string): string {
	return `${memoryImagePrefix(snapshotId)}manifest.json`;
}

function chunkKeyOf(snapshotId: string, index: number): string {
	return `${memoryImagePrefix(snapshotId)}chunks/${String(index).padStart(6, "0")}`;
}

/** A new memory image ID. */
export function newMemorySnapshotId(): string {
	return `mem-${randomBytes(16).toString("hex")}`;
}

/** The keys an image is encrypted under, derived from its memory key. */
export interface MemoryImageKeys {
	readonly contentKey: Uint8Array;
	readonly keyId: string;
}

/** HKDF-SHA256 (RFC 5869) with an empty salt, for outputs of at most 32 bytes. */
function hkdfSha256(ikm: Uint8Array, info: string, length: number): Uint8Array {
	const prk = createHmac("sha256", Buffer.alloc(32)).update(ikm).digest();
	const okm = createHmac("sha256", prk)
		.update(Buffer.concat([Buffer.from(info, "utf8"), Buffer.from([1])]))
		.digest();
	return new Uint8Array(okm.subarray(0, length));
}

export function memoryImageKeys(key: Uint8Array): MemoryImageKeys {
	return {
		contentKey: hkdfSha256(key, CONTENT_KEY_LABEL, 32),
		keyId: Buffer.from(hkdfSha256(key, KEY_ID_LABEL, KEY_ID_BYTES)).toString("hex"),
	};
}

/** The storage's own encryption key, when its objects are encrypted client-side, so a memory key can't be the same. */
export async function diskEncryptionKeyOf(
	config: Pick<ResolvedSnapshotStorageConfig, "encryption" | "encryptionKeyNames">,
	env: NodeJS.ProcessEnv | undefined,
): Promise<Uint8Array | undefined> {
	if (config.encryption?.mode !== "aes-256-gcm") return undefined;
	return await loadSnapshotEncryptionKey(
		config.encryption,
		env ?? process.env,
		config.encryptionKeyNames?.source,
		config.encryptionKeyNames,
	);
}

/**
 * Reads the memory key from `keyFile` with the checks every snapshot key file gets, and refuses one equal to the disk
 * key (`diskKey`, when the storage is encrypted) or given next to `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`.
 */
export async function loadMemoryImageKeys(
	keyFile: string,
	options: { readonly diskKey?: Uint8Array; readonly env?: NodeJS.ProcessEnv },
): Promise<MemoryImageKeys> {
	if ((options.env ?? process.env)[SNAPSHOT_ENCRYPTION_KEY_ENV]?.trim()) {
		throw new SnapshotError({
			code: "invalid-setting",
			message:
				`Both ${KEY_FLAG} and ${SNAPSHOT_ENCRYPTION_KEY_ENV} are set, so it isn't clear which keys to use. ` +
				`Pass keys one way only: in files (--encryption-key-file, ${KEY_FLAG}), not in ${SNAPSHOT_ENCRYPTION_KEY_ENV}.`,
			retryable: false,
		});
	}
	const key = await loadSnapshotEncryptionKey({ mode: "aes-256-gcm", keyFile }, {}, "cli", {
		source: "cli",
		keyFile: KEY_FLAG,
		key: KEY_FLAG,
	}).catch((error: unknown) => {
		if (!isSnapshotConfigError(error)) throw error;
		throw new SnapshotError({
			code: "invalid-setting",
			message: `${KEY_FLAG}: ${error.message}`,
			retryable: false,
			cause: error,
		});
	});
	if (options.diskKey !== undefined && Buffer.from(key).equals(Buffer.from(options.diskKey))) {
		throw new SnapshotError({
			code: "invalid-setting",
			message: `${KEY_FLAG} holds the same key as the snapshot storage's encryption key; a memory image needs a key of its own. Nothing was changed.`,
			retryable: false,
		});
	}
	return memoryImageKeys(key);
}

function aadOf(keyId: string, objectKey: string, plaintextSha256: string): Buffer {
	return Buffer.from(`atomic-memory-image/v1\0${keyId}\0${objectKey}\0${plaintextSha256}`, "utf8");
}

/** Encrypts one object of an image. `plaintextSha256` is the chunk's SHA-256, or "" for the manifest. */
export function encryptMemoryObject(
	keys: MemoryImageKeys,
	objectKey: string,
	plaintext: Uint8Array,
	plaintextSha256: string,
): Buffer {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv("aes-256-gcm", keys.contentKey, iv);
	cipher.setAAD(aadOf(keys.keyId, objectKey, plaintextSha256));
	const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	return Buffer.concat([ENVELOPE_MAGIC, Buffer.from(keys.keyId, "hex"), iv, cipher.getAuthTag(), ciphertext]);
}

function memoryCorrupt(objectKey: string, why: string): SnapshotError {
	return new SnapshotError({
		code: "corrupt",
		message: `Memory image object "${objectKey}" ${why}; nothing was restored.`,
		retryable: false,
	});
}

/** Decrypts one object of an image, refusing one written under another key before producing any plaintext. */
export function decryptMemoryObject(
	keys: MemoryImageKeys,
	objectKey: string,
	envelope: Uint8Array,
	plaintextSha256: string,
): Buffer {
	const bytes = Buffer.from(envelope.buffer, envelope.byteOffset, envelope.byteLength);
	if (bytes.byteLength < HEADER_BYTES || !bytes.subarray(0, ENVELOPE_MAGIC.byteLength).equals(ENVELOPE_MAGIC)) {
		throw memoryCorrupt(objectKey, "is not an encrypted memory image object");
	}
	const keyIdEnd = ENVELOPE_MAGIC.byteLength + KEY_ID_BYTES;
	const writtenKeyId = bytes.subarray(ENVELOPE_MAGIC.byteLength, keyIdEnd).toString("hex");
	if (writtenKeyId !== keys.keyId) {
		throw new SnapshotError({
			code: "invalid-setting",
			message:
				`Memory image object "${objectKey}" was written under key ID ${writtenKeyId}, but ${KEY_FLAG} holds key ID ` +
				`${keys.keyId}; nothing was restored. Pass the key the image was saved with.`,
			retryable: false,
		});
	}
	const iv = bytes.subarray(keyIdEnd, keyIdEnd + IV_BYTES);
	const tag = bytes.subarray(keyIdEnd + IV_BYTES, HEADER_BYTES);
	const decipher = createDecipheriv("aes-256-gcm", keys.contentKey, iv);
	decipher.setAAD(aadOf(keys.keyId, objectKey, plaintextSha256));
	decipher.setAuthTag(tag);
	try {
		return Buffer.concat([decipher.update(bytes.subarray(HEADER_BYTES)), decipher.final()]);
	} catch {
		throw memoryCorrupt(objectKey, "failed authentication (it was changed, or moved from another name)");
	}
}

/** Which save an image was taken with: a restore writes it only for this generation. */
export interface MemoryImageBinding {
	readonly chain: string;
	readonly generation: number;
	readonly diskSnapshotId: string;
}

/** What a save or a restore reports about a memory image. `keyId` names the key, never its bytes. */
export type MemoryImageReport = SnapshotMemoryImageReport;

interface MemoryImageFileRecord {
	readonly name: string;
	/** The file's length, holes included. */
	readonly bytes: number;
	/** The bytes of its data runs. */
	readonly dataBytes: number;
	readonly bdiffBytes: number;
	readonly bdiffSha256: string;
	readonly firstChunk: number;
	readonly chunkCount: number;
}

interface MemoryImageChunkRecord {
	/** Stored (compressed) length and SHA-256: the SHA-256 is authenticated with the chunk, never shown in names. */
	readonly bytes: number;
	readonly sha256: string;
	readonly rawBytes: number;
}

interface MemoryImageManifest extends MemoryImageBinding {
	readonly version: 1;
	readonly kind: "atomic-memory-image";
	readonly snapshotId: string;
	readonly keyId: string;
	readonly createdAt: string;
	readonly chunkSizeBytes: number;
	readonly compression: "zstd";
	readonly files: readonly MemoryImageFileRecord[];
	readonly chunks: readonly MemoryImageChunkRecord[];
}

function memoryInvalid(message: string): SnapshotError {
	return new SnapshotError({ code: "invalid-setting", message, retryable: false });
}

/** Refuses an image ID that isn't `mem-` and 32 lowercase hex digits. */
export function assertMemorySnapshotId(snapshotId: string, flag = "--memory-snapshot"): void {
	if (!MEMORY_SNAPSHOT_ID_PATTERN.test(snapshotId)) {
		throw memoryInvalid(
			`${flag} "${snapshotId}" isn't a memory image ID: it must be "mem-" and 32 lowercase hexadecimal digits.`,
		);
	}
}

function memoryFileUnusable(name: string, why: string): SnapshotError {
	return new SnapshotError({
		code: "io",
		message: `The mount helper's memory file "${name}" ${why}, so no memory image was saved and nothing was published.`,
		retryable: false,
	});
}

const fstatAsync = promisify(fstat);

/**
 * Checks one memory file a sleep checkpoint handed over, before anything is read from it: a regular file, of the
 * length the helper's answer gives, on tmpfs, ext4 or XFS (which report data runs exactly, so its holes are never read).
 * Linux only. Returns its length.
 */
async function checkMemoryFile(
	file: MountHelperMemoryFile,
): Promise<{ readonly size: number; readonly mtimeMs: number }> {
	if (process.platform !== "linux") throw memoryInvalid("Memory images are saved only on Linux.");
	const st = await fstatAsync(file.fd);
	if (!st.isFile()) throw memoryFileUnusable(file.name, "is not a regular file");
	if (st.size !== file.bytes) {
		throw memoryFileUnusable(file.name, `is ${st.size} bytes long, but the helper's answer says ${file.bytes}`);
	}
	const fsType = loadNativeBlockdiff().fileSystemTypeOfFd(file.fd);
	if (!DATA_RUN_FILE_SYSTEMS.has(fsType)) {
		throw memoryFileUnusable(
			file.name,
			`is on a file system (type 0x${fsType.toString(16)}) that doesn't report which parts of a file hold data, so it ` +
				`would be read in full, holes included; the helper must keep memory files on ${[...DATA_RUN_FILE_SYSTEMS.values()].join(", ")}`,
		);
	}
	return { size: st.size, mtimeMs: st.mtimeMs };
}

async function readAt(handle: FileHandle, buf: Buffer, position: number): Promise<void> {
	let filled = 0;
	while (filled < buf.byteLength) {
		const { bytesRead } = await handle.read(buf, filled, buf.byteLength - filled, position + filled);
		if (bytesRead === 0) throw new Error(`the file ended at byte ${position + filled}`);
		filled += bytesRead;
	}
}

/**
 * Refuses an image ID that already has a manifest or a first chunk, so an image is never written over another. It reads
 * by name only, as a save may hold a credential that can't list; every object is then created only where none exists.
 */
async function assertMemoryImageAbsent(
	store: SnapshotObjectStore,
	snapshotId: string,
	signal?: AbortSignal,
): Promise<void> {
	for (const key of [manifestKeyOf(snapshotId), chunkKeyOf(snapshotId, 0)]) {
		if ((await store.head(key, signal ? { signal } : undefined)) !== undefined) {
			throw memoryInvalid(
				`Memory image "${snapshotId}" already has objects in snapshot storage; nothing was saved. Use a new --memory-snapshot ID.`,
			);
		}
	}
}

/**
 * Uploads the memory files a sleep checkpoint handed over as memory image `snapshotId`, bound to `binding`: each file's
 * data runs as a block-diff with no base, read through its descriptor, in compressed and encrypted chunks, then the
 * encrypted manifest. Nothing is written outside the image's prefix, each object is written once under its final name,
 * and the manifest is written last. The descriptors stay the caller's to close.
 */
export async function saveMemoryImage(options: {
	readonly store: SnapshotObjectStore;
	readonly files: readonly MountHelperMemoryFile[];
	readonly keys: MemoryImageKeys;
	readonly snapshotId: string;
	readonly binding: MemoryImageBinding;
	readonly tempDir: string;
	readonly signal?: AbortSignal;
}): Promise<MemoryImageReport> {
	const { store, keys, snapshotId, signal } = options;
	assertMemorySnapshotId(snapshotId);
	const checked = [];
	for (const file of options.files) checked.push({ file, ...(await checkMemoryFile(file)) });
	await assertMemoryImageAbsent(store, snapshotId, signal);
	const native = loadNativeBlockdiff();
	const files: MemoryImageFileRecord[] = [];
	const chunks: MemoryImageChunkRecord[] = [];
	for (const { file, size, mtimeMs } of checked) {
		signal?.throwIfAborted();
		const bdiffPath = join(options.tempDir, `memory-${snapshotId}-${files.length}.bdiff`);
		try {
			const created = await native.blockdiffCreate({ bdiffOutput: bdiffPath, targetFd: file.fd, engine: "auto" });
			const after = await fstatAsync(file.fd);
			if (after.size !== size || after.mtimeMs !== mtimeMs) {
				throw new SnapshotError({
					code: "changed-during-save",
					message: `The memory file "${file.name}" changed while it was saved; nothing was published.`,
					retryable: true,
				});
			}
			const bdiffSha256 = created.bdiffSha256 ?? (await sha256FileStreaming(bdiffPath, signal)).sha256;
			const bdiffBytes = created.bdiffFileBytes;
			const count = Math.max(1, Math.ceil(bdiffBytes / MEMORY_CHUNK_BYTES));
			const firstChunk = chunks.length;
			if (firstChunk + count > MAX_MEMORY_CHUNKS) {
				throw memoryInvalid(
					`The memory image would need more than ${MAX_MEMORY_CHUNKS} chunks; nothing was saved.`,
				);
			}
			const bdiff = await open(bdiffPath, "r");
			try {
				const written = await runBounded(
					Array.from({ length: count }, (_, i) => i),
					CHUNK_CONCURRENCY,
					async (i): Promise<MemoryImageChunkRecord> => {
						const start = i * MEMORY_CHUNK_BYTES;
						const raw = Buffer.alloc(Math.min(MEMORY_CHUNK_BYTES, bdiffBytes - start));
						await readAt(bdiff, raw, start);
						const stored = (await zstdCompressAsync(raw, {
							params: { [zlibConstants.ZSTD_c_compressionLevel]: DEFAULT_ZSTD_LEVEL },
						})) as Buffer;
						const sha256 = sha256Bytes(stored);
						const key = chunkKeyOf(snapshotId, firstChunk + i);
						const envelope = encryptMemoryObject(keys, key, stored, sha256);
						const put = await store.putIfAbsent(key, envelope, {
							sha256: sha256Bytes(envelope),
							size: envelope.byteLength,
							contentType: "application/octet-stream",
							...(signal ? { signal } : {}),
						});
						if (!put.created) {
							throw memoryInvalid(`Memory image object "${key}" already exists; nothing was saved.`);
						}
						return { bytes: stored.byteLength, sha256, rawBytes: raw.byteLength };
					},
					signal,
				);
				chunks.push(...written);
			} finally {
				await bdiff.close();
			}
			files.push({
				name: file.name,
				bytes: size,
				dataBytes: created.diffDataBytes,
				bdiffBytes,
				bdiffSha256,
				firstChunk,
				chunkCount: count,
			});
		} finally {
			await rm(bdiffPath, { force: true }).catch(() => {});
		}
	}
	const manifest: MemoryImageManifest = {
		version: 1,
		kind: "atomic-memory-image",
		snapshotId,
		keyId: keys.keyId,
		createdAt: new Date().toISOString(),
		chain: options.binding.chain,
		generation: options.binding.generation,
		diskSnapshotId: options.binding.diskSnapshotId,
		chunkSizeBytes: MEMORY_CHUNK_BYTES,
		compression: "zstd",
		files,
		chunks,
	};
	const manifestKey = manifestKeyOf(snapshotId);
	const envelope = encryptMemoryObject(keys, manifestKey, Buffer.from(JSON.stringify(manifest), "utf8"), "");
	const put = await store.putIfAbsent(manifestKey, envelope, {
		sha256: sha256Bytes(envelope),
		size: envelope.byteLength,
		contentType: "application/octet-stream",
		...(signal ? { signal } : {}),
	});
	if (!put.created) throw memoryInvalid(`Memory image "${snapshotId}" already has a manifest; nothing was saved.`);
	return reportOf(manifest);
}

function reportOf(manifest: MemoryImageManifest): MemoryImageReport {
	return {
		snapshotId: manifest.snapshotId,
		keyId: manifest.keyId,
		storedBytes: manifest.chunks.reduce((sum, chunk) => sum + chunk.bytes, 0),
		files: manifest.files.map((file) => ({ name: file.name, bytes: file.bytes })),
	};
}

function isNonNegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Parses a decrypted manifest, refusing one whose shape or chunk layout doesn't hold together. */
function parseMemoryManifest(bytes: Buffer, snapshotId: string, keyId: string): MemoryImageManifest {
	const key = manifestKeyOf(snapshotId);
	let parsed: Partial<MemoryImageManifest>;
	try {
		parsed = JSON.parse(bytes.toString("utf8")) as Partial<MemoryImageManifest>;
	} catch {
		throw memoryCorrupt(key, "is not JSON");
	}
	const files = parsed.files;
	const chunks = parsed.chunks;
	if (
		parsed.version !== 1 ||
		parsed.kind !== "atomic-memory-image" ||
		parsed.snapshotId !== snapshotId ||
		parsed.keyId !== keyId ||
		typeof parsed.chain !== "string" ||
		!isNonNegativeInteger(parsed.generation) ||
		typeof parsed.diskSnapshotId !== "string" ||
		parsed.compression !== "zstd" ||
		parsed.chunkSizeBytes !== MEMORY_CHUNK_BYTES ||
		!Array.isArray(files) ||
		files.length === 0 ||
		files.length > MAX_MEMORY_FILES ||
		!Array.isArray(chunks) ||
		chunks.length > MAX_MEMORY_CHUNKS
	) {
		throw memoryCorrupt(key, "is not a memory image manifest this build reads");
	}
	let nextChunk = 0;
	const seen = new Set<string>();
	for (const file of files) {
		if (
			typeof file?.name !== "string" ||
			!MEMORY_FILE_NAME.test(file.name) ||
			seen.has(file.name) ||
			!isNonNegativeInteger(file.bytes) ||
			!isNonNegativeInteger(file.dataBytes) ||
			!isNonNegativeInteger(file.bdiffBytes) ||
			typeof file.bdiffSha256 !== "string" ||
			file.firstChunk !== nextChunk ||
			!isNonNegativeInteger(file.chunkCount) ||
			file.chunkCount !== Math.max(1, Math.ceil(file.bdiffBytes / MEMORY_CHUNK_BYTES))
		) {
			throw memoryCorrupt(key, "lists a file it can't restore");
		}
		seen.add(file.name);
		nextChunk += file.chunkCount;
	}
	if (nextChunk !== chunks.length) throw memoryCorrupt(key, "lists chunks no file uses");
	for (const [index, chunk] of chunks.entries()) {
		const file = files.find((f) => index >= f.firstChunk && index < f.firstChunk + f.chunkCount)!;
		const expectedRaw = Math.min(
			MEMORY_CHUNK_BYTES,
			file.bdiffBytes - (index - file.firstChunk) * MEMORY_CHUNK_BYTES,
		);
		if (
			!isNonNegativeInteger(chunk?.bytes) ||
			typeof chunk.sha256 !== "string" ||
			!/^[0-9a-f]{64}$/u.test(chunk.sha256) ||
			chunk.rawBytes !== expectedRaw
		) {
			throw memoryCorrupt(key, "lists a chunk it can't restore");
		}
	}
	return parsed as MemoryImageManifest;
}

/** Reads and checks an image's manifest: refused under another key, when missing, or when bound to another save. */
async function readMemoryManifest(
	store: SnapshotObjectStore,
	keys: MemoryImageKeys,
	snapshotId: string,
	binding: MemoryImageBinding,
	signal?: AbortSignal,
): Promise<MemoryImageManifest> {
	const key = manifestKeyOf(snapshotId);
	const envelope = await store.get(key, signal ? { signal } : undefined);
	if (envelope === undefined) {
		throw new SnapshotError({
			code: "memory-missing",
			message: `Memory image "${snapshotId}", which generation ${binding.generation} of chain "${binding.chain}" names, is gone from snapshot storage; nothing was restored. Restore without the memory options to boot the disk.`,
			retryable: false,
		});
	}
	const manifest = parseMemoryManifest(decryptMemoryObject(keys, key, envelope, ""), snapshotId, keys.keyId);
	if (
		manifest.chain !== binding.chain ||
		manifest.generation !== binding.generation ||
		manifest.diskSnapshotId !== binding.diskSnapshotId
	) {
		throw memoryCorrupt(
			key,
			`was saved with generation ${manifest.generation} of chain "${manifest.chain}" (snapshot ${manifest.diskSnapshotId}), not the generation being restored`,
		);
	}
	return manifest;
}

/**
 * Writes the block-diff stream of one file, chunk by chunk, into `handle` at the offsets its ranges name: the one
 * writer of a sparse file already truncated to its length. Refuses a stream that doesn't describe exactly that file.
 */
class BdiffWriter {
	private readonly headerParts: Buffer[] = [];
	private headerFill = 0;
	/** The header's length with its padding, once its first 32 bytes are known. */
	private headerBytes: number | undefined;
	private ranges: { readonly offset: number; readonly length: number }[] | undefined;
	private range = 0;
	private written = 0;

	private readonly handle: FileHandle;
	private readonly fileBytes: number;
	private readonly name: string;

	constructor(handle: FileHandle, fileBytes: number, name: string) {
		this.handle = handle;
		this.fileBytes = fileBytes;
		this.name = name;
	}

	private corrupt(why: string): SnapshotError {
		return new SnapshotError({
			code: "corrupt",
			message: `The memory image's data for "${this.name}" ${why}; nothing was restored.`,
			retryable: false,
		});
	}

	/** Takes header bytes; returns what is left once the header is whole. */
	private takeHeader(bytes: Buffer): Buffer {
		let rest = bytes;
		while (this.ranges === undefined && rest.byteLength > 0) {
			const want = (this.headerBytes ?? BDIFF_PREFIX_BYTES) - this.headerFill;
			const take = Math.min(want, rest.byteLength);
			this.headerParts.push(rest.subarray(0, take));
			this.headerFill += take;
			rest = rest.subarray(take);
			if (this.headerFill < (this.headerBytes ?? BDIFF_PREFIX_BYTES)) continue;
			const header = Buffer.concat(this.headerParts);
			this.headerParts.length = 0;
			this.headerParts.push(header);
			if (this.headerBytes === undefined) this.readPrefix(header);
			else this.readRanges(header);
		}
		return rest;
	}

	private readPrefix(prefix: Buffer): void {
		if (!prefix.subarray(0, 8).equals(BDIFF_MAGIC)) throw this.corrupt("is not a block-diff");
		const targetSize = prefix.readBigUInt64LE(8);
		const baseSize = prefix.readBigUInt64LE(16);
		const count = prefix.readBigUInt64LE(24);
		if (targetSize !== BigInt(this.fileBytes) || baseSize !== 0n) throw this.corrupt("describes another file");
		if (count > BigInt(Math.ceil(this.fileBytes / BDIFF_BLOCK_BYTES))) throw this.corrupt("lists too many ranges");
		const unpadded = BDIFF_PREFIX_BYTES + BDIFF_RANGE_BYTES * Number(count);
		this.headerBytes = Math.ceil(unpadded / BDIFF_BLOCK_BYTES) * BDIFF_BLOCK_BYTES;
	}

	private readRanges(header: Buffer): void {
		const count = Number(header.readBigUInt64LE(24));
		const ranges: { offset: number; length: number }[] = [];
		let end = 0;
		for (let i = 0; i < count; i++) {
			const at = BDIFF_PREFIX_BYTES + i * BDIFF_RANGE_BYTES;
			const offset = Number(header.readBigUInt64LE(at));
			const length = Number(header.readBigUInt64LE(at + 8));
			if (length === 0 || offset < end || offset + length > this.fileBytes) throw this.corrupt("has a bad range");
			ranges.push({ offset, length });
			end = offset + length;
		}
		this.headerParts.length = 0;
		this.ranges = ranges;
	}

	/** Takes the next bytes of the stream, writing data bytes where their range says. */
	async push(bytes: Buffer): Promise<void> {
		let rest = this.takeHeader(bytes);
		while (rest.byteLength > 0) {
			const range = this.ranges?.[this.range];
			if (range === undefined) throw this.corrupt("has bytes past its last range");
			const take = Math.min(range.length - this.written, rest.byteLength);
			let done = 0;
			while (done < take) {
				const { bytesWritten } = await this.handle.write(
					rest,
					done,
					take - done,
					range.offset + this.written + done,
				);
				done += bytesWritten;
			}
			this.written += take;
			rest = rest.subarray(take);
			if (this.written === range.length) {
				this.range += 1;
				this.written = 0;
			}
		}
	}

	/** Refuses a stream that ended before its header or its last range did. */
	finish(): void {
		if (this.ranges === undefined || this.range !== this.ranges.length) throw this.corrupt("ends early");
	}
}

/**
 * The folder a memory restore made: its path, and the folder itself (`dev`, `ino`). Only that folder is ever written or
 * removed: `removeMemoryFolder` leaves whatever the path names once it names another.
 */
export interface MemoryFolder {
	readonly path: string;
	readonly dev: bigint;
	readonly ino: bigint;
	/** The files the restore writes in it. */
	readonly names: readonly string[];
}

/** A memory image a restore wrote: what it reports, and the folder it made. */
export interface RestoredMemoryImage {
	readonly report: MemoryImageReport;
	readonly folder: MemoryFolder;
}

/** `dir`, an open folder, as a path that names that very folder however its own path changes (Linux). */
function pathThrough(dir: FileHandle): string {
	return `/proc/self/fd/${dir.fd}`;
}

/** Removes `names` from the open folder `dir`, through the folder itself, never through its path. */
async function removeNamesIn(dir: FileHandle, names: readonly string[]): Promise<void> {
	for (const name of names) {
		await unlink(join(pathThrough(dir), name)).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
	}
}

/** Removes the (emptied) folder at `folder.path` only while that path still names `folder`. */
async function removeEmptiedFolder(folder: MemoryFolder): Promise<void> {
	const now = await lstat(folder.path, { bigint: true }).catch(() => undefined);
	if (now?.dev === folder.dev && now.ino === folder.ino) await rmdir(folder.path);
}

/**
 * Removes the folder a memory restore made, with the files it wrote there, only while `folder.path` still names that
 * folder: one swapped in at its path is left as it is.
 */
export async function removeMemoryFolder(folder: MemoryFolder): Promise<void> {
	let dir: FileHandle;
	try {
		dir = await open(folder.path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	try {
		const st = await dir.stat({ bigint: true });
		if (st.dev !== folder.dev || st.ino !== folder.ino) return;
		await removeNamesIn(dir, folder.names);
	} finally {
		await dir.close();
	}
	await removeEmptiedFolder(folder);
}

/**
 * Writes memory image `snapshotId`, bound to `binding`, into the new folder `into` (made here, mode 0700; refused if it
 * exists), in a folder no other account can change or swap out. Each file is created through the folder this call made,
 * never through its path, mode 0600 at its exact length, its data written at its offsets through one writer, holes left
 * as holes. Every object is checked before its bytes are used. If `into` no longer names that folder at the end, or
 * anything fails, the files are removed and the restore refuses. Linux only.
 */
export async function restoreMemoryImage(options: {
	readonly store: SnapshotObjectStore;
	readonly into: string;
	readonly keys: MemoryImageKeys;
	readonly snapshotId: string;
	readonly binding: MemoryImageBinding;
	readonly signal?: AbortSignal;
}): Promise<RestoredMemoryImage> {
	const { store, keys, snapshotId, signal } = options;
	if (process.platform !== "linux") throw memoryInvalid("Memory images are restored only on Linux.");
	assertMemorySnapshotId(snapshotId, "The generation's memory image ID");
	const manifest = await readMemoryManifest(store, keys, snapshotId, options.binding, signal);
	const into = resolve(options.into);
	if (!(await assertPrivateStateFolder(dirname(into)))) {
		throw memoryInvalid(`The folder --memory-into "${into}" goes in doesn't exist.`);
	}
	await mkdir(into, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
		throw memoryInvalid(
			error.code === "EEXIST"
				? `--memory-into "${into}" already exists; it must be a new folder.`
				: `--memory-into "${into}" can't be made (${error.code ?? "unknown error"}).`,
		);
	});
	let dir: FileHandle;
	try {
		dir = await open(into, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
	} catch (error) {
		await rmdir(into).catch(() => {});
		throw error;
	}
	let folder: MemoryFolder | undefined;
	try {
		const st = await dir.stat({ bigint: true });
		const uid = process.getuid?.();
		if (uid === undefined || st.uid !== BigInt(uid))
			throw memoryInvalid(`--memory-into "${into}" isn't the folder this restore made.`);
		folder = { path: into, dev: st.dev, ino: st.ino, names: manifest.files.map((file) => file.name) };
		await dir.chmod(0o700);
		for (const file of manifest.files) {
			await restoreMemoryFile(store, keys, manifest, file, pathThrough(dir), signal);
		}
		const now = await lstat(into, { bigint: true }).catch(() => undefined);
		if (now?.dev !== folder.dev || now.ino !== folder.ino) {
			throw new SnapshotError({
				code: "io",
				message: `--memory-into "${into}" was replaced while the restore wrote it; nothing was restored.`,
				retryable: false,
			});
		}
		return { report: reportOf(manifest), folder };
	} catch (error) {
		if (folder !== undefined) {
			await removeNamesIn(dir, folder.names).catch(() => {});
			await removeEmptiedFolder(folder).catch(() => {});
		}
		throw error;
	} finally {
		await dir.close().catch(() => {});
	}
}

async function restoreMemoryFile(
	store: SnapshotObjectStore,
	keys: MemoryImageKeys,
	manifest: MemoryImageManifest,
	file: MemoryImageFileRecord,
	into: string,
	signal?: AbortSignal,
): Promise<void> {
	const handle = await open(
		join(into, file.name),
		fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
		0o600,
	);
	try {
		await handle.chmod(0o600);
		await handle.truncate(file.bytes);
		const writer = new BdiffWriter(handle, file.bytes, file.name);
		const hash = createHash("sha256");
		const indices = Array.from({ length: file.chunkCount }, (_, i) => file.firstChunk + i);
		// Chunks are fetched and opened a few at a time ahead of the one writer, which takes them in order.
		const fetches = new Map<number, Promise<Buffer>>();
		const fetchChunk = (index: number): Promise<Buffer> => {
			const record = manifest.chunks[index]!;
			const key = chunkKeyOf(manifest.snapshotId, index);
			return (async () => {
				const envelope = await store.get(key, signal ? { signal } : undefined);
				if (envelope === undefined) throw memoryCorrupt(key, "is missing");
				const stored = decryptMemoryObject(keys, key, envelope, record.sha256);
				if (stored.byteLength !== record.bytes || sha256Bytes(stored) !== record.sha256) {
					throw memoryCorrupt(key, "doesn't match its manifest");
				}
				let raw: Buffer;
				try {
					raw = (await zstdDecompressAsync(stored, {
						maxOutputLength: Math.max(1, record.rawBytes),
						params: { [zlibConstants.ZSTD_d_windowLogMax]: ZSTD_DECOMPRESS_WINDOW_LOG_MAX },
					})) as Buffer;
				} catch {
					throw memoryCorrupt(key, "can't be decompressed");
				}
				if (raw.byteLength !== record.rawBytes) throw memoryCorrupt(key, "decompresses to the wrong length");
				return raw;
			})();
		};
		for (const [position, index] of indices.entries()) {
			for (let ahead = position; ahead < Math.min(indices.length, position + CHUNK_CONCURRENCY); ahead++) {
				const wanted = indices[ahead]!;
				if (!fetches.has(wanted)) {
					const pending = fetchChunk(wanted);
					pending.catch(() => {});
					fetches.set(wanted, pending);
				}
			}
			signal?.throwIfAborted();
			const raw = await fetches.get(index)!;
			fetches.delete(index);
			hash.update(raw);
			await writer.push(raw);
		}
		writer.finish();
		if (hash.digest("hex") !== file.bdiffSha256) {
			throw memoryCorrupt(manifestKeyOf(manifest.snapshotId), `holds data for "${file.name}" that doesn't match it`);
		}
		await handle.sync();
	} finally {
		await handle.close().catch(() => {});
	}
}
