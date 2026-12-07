/**
 * Per-repository prepared disk-image base lifecycle (`prepareSnapshotBase`, `ensureLocalBaseImage`,
 * `seedLocalBaseImage`, `initSnapshotWorktree`):
 *
 * - Content-addressed `baseId = base-<sha256(imageFormat + "\0" + rawSha256).slice(0, 32)>`.
 * - Base image is stored in object storage as a compact no-base `.bdiff` (`base_size = 0`, skipping
 *   all sparse zero holes, zstd-compressed by default) at `data/sha256/<2>/<64>`, with metadata
 *   published LAST at `bases/<baseId>.json`.
 * - Local base cache (`<baseCacheDir>/<store scope>/<rawSha256>.<ext>`, one folder per store URL so a
 *   base cached from one store is never served to another) admits a downloaded base only after the stored
 *   compact object's SHA-256 and size match `compactSha256` and `compactBytes`, its `.bdiff` header and
 *   range table fit the image, and SHA-256 of every byte of the built image equals `rawSha256`. It sets
 *   `0444` read-only permissions and records a full stat stamp `(dev, ino, size, mtimeNs, ctimeNs, mode)`
 *   to detect local modifications. Any stat mismatch or explicit `verifyBase: true` re-hashes against
 *   `rawSha256` and re-fetches cleanly.
 * - Every id, hash, key, format and size read from a base record or manifest is checked before it
 *   becomes a storage key or a cache path.
 */

import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sleepFor } from "@bastani/atomic-timers";
import type { SnapshotCallerSurface } from "../snapshot-storage/errors.js";
import {
	dataObjectKey,
	isSnapshotStoreError,
	readWithoutKeyRefusal,
	type SnapshotObjectMeta,
	type SnapshotObjectStore,
	sha256Bytes,
} from "../snapshot-storage/index.js";
import { writeImageFromCompactBase } from "./compact-base.js";
import { compressFileZstd, sha256FdStreaming, sha256FileStreaming } from "./compression.js";
import {
	assertImageHostRoom,
	type BackingFileStatStamp,
	backingFileUnchanged,
	cloneImageReflinkOrCopy,
	createDefaultMountController,
	fdatasyncFile,
	holdsKeptNewImage,
	imageExtensionForFormat,
	platformImageFormat,
	prepareMountFolder,
	readBackingFileStamp,
	readFdStatStamp,
} from "./image-platform.js";
import { sweepStalePidTempEntries, tempOwnerName } from "./markers.js";
import { loadNativeBlockdiff } from "./native-blockdiff.js";
import { checkoutBaseRepository, displayedRepoUrl } from "./repo-checkout.js";
import { assertNoSecretsInChangedRanges } from "./secret-scan.js";
import {
	type BlockdiffImageBaseRef,
	baseMetadataObjectKey,
	type PreparedSnapshotBase,
	type SnapshotBaseProgress,
	type SnapshotBlobEncoding,
	type SnapshotCompressionMode,
	SnapshotError,
	type SnapshotMountController,
	type SnapshotRestoreProgress,
	type WorktreeImageFormat,
} from "./types.js";

/**
 * How many times, and how far apart, a base build tries to detach the image it just built while the new volume is
 * busy. The mount is Atomic's own private folder, where no person's program works; what holds a fresh volume for a
 * moment is the system itself (an antivirus scan of the files just written, or the volume's own bookkeeping), and it
 * lets go. A volume still held after that is reported busy as before.
 */
const BASE_DETACH_ATTEMPTS = 8;
const BASE_DETACH_RETRY_MS = 1_000;

/** Detaches the image a base build mounted, trying again while the new volume is briefly busy. */
async function detachBuiltBase(
	controller: SnapshotMountController,
	context: Parameters<SnapshotMountController["unmount"]>[0],
): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		try {
			await controller.unmount(context);
			return;
		} catch (error) {
			if (!(error instanceof SnapshotError && error.code === "busy") || attempt >= BASE_DETACH_ATTEMPTS) throw error;
			await sleepFor(BASE_DETACH_RETRY_MS);
		}
	}
}

const BASE_STAMP_VERSION = 1;
const BASE_IDLE_REVERIFY_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const BASE_ID = /^base-[0-9a-f]{32}$/u;
const STORE_SCOPE_DIR = /^[0-9a-f]{16}$/u;
const STAMP_FILE = /^([0-9a-f]{64})\.stamp\.json$/u;
const IMAGE_FORMATS: readonly string[] = ["xfs-raw", "vhdx-ntfs", "apfs-sparseimage"];
const BLOB_ENCODINGS: readonly string[] = ["bdiff", "bdiff+zstd"];
/** Largest prepared base image accepted: 1 TiB. */
export const MAX_BASE_IMAGE_BYTES = 2 ** 40;
/** A prepared base records SHA-256's running state at every whole GiB of its image, so a check runs a GiB per thread. */
export const BASE_RAW_SEGMENT_BYTES = 2 ** 30;
/** Most threads one base check uses, each reading through its own 1 MiB buffer. */
const BASE_CHECK_THREADS = 16;

/** Largest no-base `.bdiff` of an `imageBytes` image: its header and range table, plus every data block. */
function maxCompactRawBytes(imageBytes: number): number {
	const alignUp4096 = (n: number) => Math.ceil(n / 4096) * 4096;
	return alignUp4096(32 + 16 * Math.ceil(imageBytes / 4096)) + alignUp4096(imageBytes);
}

/** The fields of a prepared base that become storage keys, cache paths or sizes. */
type BaseImageFields = Pick<
	BlockdiffImageBaseRef,
	| "baseId"
	| "imageFormat"
	| "imageBytes"
	| "rawSha256"
	| "rawSha256SegmentStates"
	| "compactKey"
	| "compactSha256"
	| "compactBytes"
	| "compactEncoding"
	| "compactRawSha256"
	| "compactRawBytes"
>;

interface CachedBaseStamp extends BackingFileStatStamp {
	readonly version: 1;
	readonly rawSha256: string;
	readonly imageBytes: number;
	readonly imageFormat: WorktreeImageFormat;
	readonly verifiedAtMs?: number;
}

export function computeBaseId(imageFormat: WorktreeImageFormat, rawSha256: string): string {
	return `base-${createHash("sha256").update(`${imageFormat}\0${rawSha256}`).digest("hex").slice(0, 32)}`;
}

export function computeDefaultEnvHash(blueprintHash?: string): string {
	return `sha256:${createHash("sha256")
		.update(`atomic-img-env-v3\0${process.platform}\0${process.arch}\0${process.version}\0${blueprintHash ?? ""}`)
		.digest("hex")}`;
}

function corruptBase(message: string): SnapshotError {
	return new SnapshotError({ code: "corrupt", message, retryable: false });
}

/** How many segment states an `imageBytes` image has: one per whole GiB before its end, so 19 for 20 GiB. */
function rawSha256SegmentStateCount(imageBytes: number): number {
	return imageBytes === 0 ? 0 : Math.ceil(imageBytes / BASE_RAW_SEGMENT_BYTES) - 1;
}

/**
 * Names what is wrong with a base's recorded segment states, or returns `undefined` when there are none or they are
 * well formed: exactly one per whole GiB before the image's end, each 64 lowercase hex characters.
 */
export function invalidRawSha256SegmentStates(states: unknown, imageBytes: number): string | undefined {
	if (states === undefined) return undefined;
	if (!Array.isArray(states)) return "rawSha256SegmentStates is not a list";
	const expected = rawSha256SegmentStateCount(imageBytes);
	if (states.length !== expected) {
		return `rawSha256SegmentStates has ${states.length} states, but a ${imageBytes}-byte image has ${expected}`;
	}
	if (!states.every((state) => typeof state === "string" && SHA256_HEX.test(state))) {
		return "rawSha256SegmentStates holds a value that is not 64 lowercase hex characters";
	}
	return undefined;
}

/**
 * Whether the image at `path` is `imageBytes` long and SHA-256 of every byte of it is `rawSha256`. With recorded
 * segment states each GiB is hashed on its own thread from the state at its start and must end on the next one; the
 * first starts from SHA-256's initial state and the last is padded with the true length, so a wrong state only fails
 * the check. Without them the image is hashed in one pass.
 */
async function baseImageMatches(
	path: string,
	base: Pick<BlockdiffImageBaseRef, "imageBytes" | "rawSha256" | "rawSha256SegmentStates">,
	signal: AbortSignal | undefined,
): Promise<boolean> {
	signal?.throwIfAborted();
	const states = base.rawSha256SegmentStates;
	const segmentBytes =
		states === undefined ? Math.max(64, Math.ceil(base.imageBytes / 64) * 64) : BASE_RAW_SEGMENT_BYTES;
	const checked = await loadNativeBlockdiff().blockdiffVerifySegmentHashes(
		path,
		base.rawSha256,
		segmentBytes,
		[...(states ?? [])],
		BASE_CHECK_THREADS,
	);
	signal?.throwIfAborted();
	return checked.size === base.imageBytes && checked.matches;
}

/** Names the first malformed field of a prepared base, or returns `undefined` when every field is well formed. */
export function invalidBaseRefField(base: BaseImageFields): string | undefined {
	if (typeof base.baseId !== "string" || !BASE_ID.test(base.baseId)) return "baseId is not base-<32 hex characters>";
	if (!IMAGE_FORMATS.includes(base.imageFormat)) return "imageFormat is not a known disk-image format";
	for (const field of ["rawSha256", "compactSha256", "compactRawSha256"] as const) {
		const value: unknown = base[field];
		if (typeof value !== "string" || !SHA256_HEX.test(value)) return `${field} is not a SHA-256`;
	}
	if (base.compactKey !== dataObjectKey(base.compactSha256)) return "compactKey is not data/sha256/<compactSha256>";
	if (!BLOB_ENCODINGS.includes(base.compactEncoding)) return "compactEncoding is not bdiff or bdiff+zstd";
	for (const field of ["imageBytes", "compactBytes", "compactRawBytes"] as const) {
		const value: unknown = base[field];
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return `${field} is not a byte count`;
	}
	if (base.imageBytes > MAX_BASE_IMAGE_BYTES) return "imageBytes is larger than 1 TiB";
	if (base.compactRawBytes > maxCompactRawBytes(base.imageBytes)) {
		return "compactRawBytes is larger than any .bdiff of the image can be";
	}
	const statesProblem = invalidRawSha256SegmentStates(base.rawSha256SegmentStates, base.imageBytes);
	if (statesProblem !== undefined) return statesProblem;
	if (base.baseId !== computeBaseId(base.imageFormat, base.rawSha256)) {
		return "baseId does not match its imageFormat and rawSha256";
	}
	return undefined;
}

/**
 * Rejects a prepared base, read from `bases/<baseId>.json` or from a snapshot manifest, whose ids, hashes,
 * keys, formats or sizes are not well formed, before any of them becomes a storage key or a cache path.
 */
function assertValidBase(base: BaseImageFields, source: string): void {
	const problem = invalidBaseRefField(base);
	if (problem !== undefined) {
		throw corruptBase(
			`Prepared base in ${source} is invalid: ${problem}. Prepare the base again with ` +
				"`atomic snapshots base create --repo <url>` and use the base ID it prints.",
		);
	}
}

/** A cache file name stem: the base's raw SHA-256, which can never hold a path separator. */
function cacheFileStem(rawSha256: string): string {
	if (!SHA256_HEX.test(rawSha256)) {
		throw corruptBase(
			`Base image SHA-256 "${rawSha256}" is not 64 lowercase hex characters, so it cannot name a cache file.`,
		);
	}
	return rawSha256;
}

/**
 * The cache folder for bases read from one store: `<baseCacheDir>/<first 16 hex of sha256(store URL)>`. A base
 * cached for one store is never served to a session that uses another store.
 */
export function baseCacheDirForStore(baseCacheDir: string, storeUrl: string): string {
	return join(baseCacheDir, createHash("sha256").update(storeUrl).digest("hex").slice(0, 16));
}

/** The cache folder `ensureLocalBaseImage` keeps the bases it reads from `store` in. */
export function storeBaseCacheDir(baseCacheDir: string, store: SnapshotObjectStore): string {
	return baseCacheDirForStore(
		baseCacheDir,
		(store as { readonly cacheNamespace?: string }).cacheNamespace ?? store.url,
	);
}

/**
 * Removes what a killed process left in the base cache: a half-written base image or stamp in the store's folder, and
 * its download or build folder under `.tmp` (a full image copy). Only entries whose process ID is no longer running.
 */
async function sweepDeadBaseCacheTemps(baseCacheDir: string, cacheDir: string): Promise<void> {
	for (const dir of [baseCacheDir, cacheDir]) {
		for (const prefix of [".atomic-base-", ".atomic-stamp-", ".atomic-clone-"]) {
			await sweepStalePidTempEntries(dir, prefix);
		}
	}
	for (const prefix of ["base-dl-", "base-build-"]) {
		// A build folder holding a new image a stopped creation kept is left for the person the error named it to.
		await sweepStalePidTempEntries(join(baseCacheDir, ".tmp"), prefix, { keep: holdsKeptNewImage });
	}
}

export function cachedBaseImagePath(baseCacheDir: string, rawSha256: string, format: WorktreeImageFormat): string {
	if (!IMAGE_FORMATS.includes(format))
		throw corruptBase(`Base image format "${format}" is not a known disk-image format.`);
	return join(baseCacheDir, `${cacheFileStem(rawSha256)}${imageExtensionForFormat(format)}`);
}

function cachedBaseStampPath(baseCacheDir: string, rawSha256: string): string {
	return join(baseCacheDir, `${cacheFileStem(rawSha256)}.stamp.json`);
}

interface VerifiedRemoteBase {
	readonly version: 1;
	readonly scope: string;
	readonly compactKey: string;
	readonly compactSha256: string;
	readonly compactBytes: number;
	readonly token: string;
	readonly verifiedAtMs: number;
}

type RemoteBaseIdentity = Pick<
	BlockdiffImageBaseRef,
	"baseId" | "rawSha256" | "compactKey" | "compactSha256" | "compactBytes"
>;

/** Where verified-read records live for one base store as read with one set of credentials and encryption. */
function verifiedRemoteBaseDir(baseCacheDir: string, scope: string): string {
	return join(baseCacheDir, ".verified-reads", createHash("sha256").update(scope).digest("hex").slice(0, 32));
}

/**
 * A version the store changes on every write to an object's bytes: a GCS generation, or a strong ETag. A weak ETag
 * (`W/`) may stay the same across writes, so it never counts.
 */
function strongVersion(meta: SnapshotObjectMeta | undefined): string | undefined {
	if (meta?.generation !== undefined && meta.generation !== "") return `generation:${meta.generation}`;
	const etag = meta?.etag?.trim();
	if (etag === undefined || etag === "" || etag.startsWith("W/")) return undefined;
	return `etag:${etag}`;
}

async function readVerifiedRemoteBase(
	dir: string,
	scope: string,
	base: RemoteBaseIdentity,
): Promise<string | undefined> {
	try {
		const parsed = JSON.parse(
			await readFile(join(dir, `${cacheFileStem(base.rawSha256)}.json`), "utf8"),
		) as Partial<VerifiedRemoteBase>;
		return parsed.version === 1 &&
			parsed.scope === scope &&
			parsed.compactKey === base.compactKey &&
			parsed.compactSha256 === base.compactSha256 &&
			parsed.compactBytes === base.compactBytes &&
			typeof parsed.token === "string"
			? parsed.token
			: undefined;
	} catch {
		return undefined;
	}
}

async function recordVerifiedRemoteBase(
	dir: string,
	scope: string,
	base: RemoteBaseIdentity,
	token: string,
): Promise<void> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const target = join(dir, `${cacheFileStem(base.rawSha256)}.json`);
	const tmp = join(dir, `.atomic-stamp-${process.pid}-${randomUUID()}.tmp`);
	const record: VerifiedRemoteBase = {
		version: 1,
		scope,
		compactKey: base.compactKey,
		compactSha256: base.compactSha256,
		compactBytes: base.compactBytes,
		token,
		verifiedAtMs: Date.now(),
	};
	try {
		await writeFile(tmp, JSON.stringify(record), { mode: 0o600 });
		// Its bytes reach the disk before its name does, so a power cut never leaves an empty or zero-filled record.
		await fdatasyncFile(tmp).catch(() => {});
		await rename(tmp, target);
	} catch {
		await unlink(tmp).catch(() => {});
	}
}

/**
 * Before a save publishes a head that names a base kept in separate, read-only base storage, the compact base object
 * must be shown to hold the base's recorded bytes. `originStore` reads that storage directly (no local read-through
 * cache), with the same credentials and encryption as restores use; `scope` names that combination.
 *
 * - A strong version (GCS generation or strong ETag) equal to one this machine recorded after reading every byte of
 *   the object from that storage, with the version unchanged across the read, is enough.
 * - Otherwise the object is read through once now, every byte checked against the recorded SHA-256, and its version
 *   must be the same before and after that read. A changed version refuses the save; a strong one is recorded.
 * Without encryption a size that differs from the recorded one refuses at once.
 */
export async function assertRemoteBaseIntact(
	originStore: SnapshotObjectStore,
	base: RemoteBaseIdentity,
	options: {
		readonly baseCacheDir: string;
		readonly scope: string;
		readonly encrypted: boolean;
		readonly workDir: string;
		readonly signal?: AbortSignal;
	},
): Promise<void> {
	const refuse = (detail: string, retryable = false): SnapshotError =>
		new SnapshotError({
			code: "corrupt",
			message: `Prepared base object "${base.compactKey}" for base "${base.baseId}" in base storage ${detail}; refusing to publish. Prepare the base again, or point snapshots.baseStorage at the storage that holds it.`,
			retryable,
		});
	const missing = (): SnapshotError =>
		new SnapshotError({
			code: "base-unavailable",
			message: `Prepared base object "${base.compactKey}" for base "${base.baseId}" is missing from base storage.`,
			retryable: false,
		});
	const before = await originStore.head(base.compactKey, { signal: options.signal });
	if (!before) throw missing();
	if (!options.encrypted && before.size !== base.compactBytes) {
		throw refuse(`has size ${before.size} bytes (expected ${base.compactBytes} bytes)`);
	}
	const dir = verifiedRemoteBaseDir(options.baseCacheDir, options.scope);
	const version = strongVersion(before);
	if (version !== undefined && version === (await readVerifiedRemoteBase(dir, options.scope, base))) return;

	const readBack = join(options.workDir, `base-verify-${randomUUID()}`);
	try {
		if (
			!(await originStore.getToFile(base.compactKey, readBack, {
				expectedSha256: base.compactSha256,
				sizeBytes: base.compactBytes,
				sync: false,
				signal: options.signal,
			}))
		) {
			throw missing();
		}
	} catch (error) {
		if ((error as { readonly code?: unknown })?.code === "corrupt") {
			throw refuse(`doesn't match its recorded SHA-256 ${base.compactSha256}`);
		}
		throw error;
	} finally {
		await unlink(readBack).catch(() => {});
	}
	const after = await originStore.head(base.compactKey, { signal: options.signal });
	if (!after) throw missing();
	if (
		strongVersion(after) !== version ||
		after.etag !== before.etag ||
		after.generation !== before.generation ||
		after.size !== before.size
	) {
		throw refuse("changed while it was being checked; retry the save", true);
	}
	if (version !== undefined) await recordVerifiedRemoteBase(dir, options.scope, base, version);
}

async function writeBaseStampAtomic(stampPath: string, stamp: CachedBaseStamp): Promise<void> {
	const tmp = join(baseCacheDirOf(stampPath), `.atomic-stamp-${await tempOwnerName()}-${randomUUID()}.tmp`);
	const handle = await open(tmp, "wx", 0o600);
	try {
		await handle.writeFile(new TextEncoder().encode(`${JSON.stringify(stamp, null, 2)}\n`));
		await handle.sync();
	} catch (error) {
		await handle.close().catch(() => {});
		await unlink(tmp).catch(() => {});
		throw error;
	}
	await handle.close();
	await rename(tmp, stampPath);
}

function baseCacheDirOf(filePath: string): string {
	return filePath.slice(0, Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\")));
}

async function readBaseStamp(stampPath: string): Promise<CachedBaseStamp | undefined> {
	try {
		const raw = await readFile(stampPath, "utf8");
		const parsed = JSON.parse(raw) as Partial<CachedBaseStamp>;
		if (
			parsed.version === BASE_STAMP_VERSION &&
			typeof parsed.rawSha256 === "string" &&
			typeof parsed.imageBytes === "number" &&
			typeof parsed.dev === "string" &&
			typeof parsed.ino === "string" &&
			typeof parsed.size === "string" &&
			typeof parsed.mtimeNs === "string" &&
			typeof parsed.ctimeNs === "string" &&
			typeof parsed.mode === "number"
		) {
			return parsed as CachedBaseStamp;
		}
	} catch {
		// Missing or unreadable stamp forces re-verification.
	}
	return undefined;
}

/**
 * Strips credentials from a Git remote before recording it in base metadata. Keeps a URL (http, https, ssh, git,
 * file) without its user, password or secret query parameters, an SCP-style remote (`user@host:path`) without
 * its password, or a local path. Anything else that could hold a credential is dropped (`undefined`), since the
 * remote is optional metadata in a record every machine sharing the store can read.
 */
export function sanitizeBaseRepoUrl(rawUrl: string | undefined): string | undefined {
	if (!rawUrl) return undefined;
	const trimmed = rawUrl.trim();
	if (!trimmed) return undefined;
	const scp = trimmed.match(/^([^/:@\s]+)(?::[^/@\s]*)?@([^/:@\s]+):(?!\/\/)(.*)$/u);
	if (scp) return `${scp[1]}@${scp[2]}:${scp[3]}`;
	if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) {
		let parsed: URL;
		try {
			parsed = new URL(trimmed);
		} catch {
			return undefined;
		}
		if (!["http:", "https:", "ssh:", "git:", "file:"].includes(parsed.protocol)) return undefined;
		parsed.username = "";
		parsed.password = "";
		for (const key of [...parsed.searchParams.keys()]) {
			if (/token|sig|secret|key|auth|password/iu.test(key)) {
				parsed.searchParams.delete(key);
			}
		}
		return parsed.toString().replace(/\/$/u, "");
	}
	return trimmed.includes("@") ? undefined : trimmed;
}

/** What a message may show of the base repository URL `rawUrl`: without credentials, query or fragment. */
export function displayedBaseRepoUrl(rawUrl: string | undefined): string | undefined {
	return displayedRepoUrl(sanitizeBaseRepoUrl(rawUrl));
}

/** Loads and validates a `BlockdiffImageBaseRef` from `bases/<baseId>.json` in storage. */
export async function loadBaseRefFromStore(
	store: SnapshotObjectStore,
	baseId: string,
	signal?: AbortSignal,
): Promise<BlockdiffImageBaseRef> {
	const base = await readBaseRefFromStore(store, baseId, signal);
	if (!base) {
		throw new SnapshotError({
			code: "base-unavailable",
			message: `Prepared base "${baseId}" (${baseMetadataObjectKey(baseId)}) was not found in snapshot storage.`,
			retryable: false,
		});
	}
	return base;
}

/**
 * Why a base's image object isn't in `store`. An encrypted store names data objects by its key, so under another key it
 * looks for another name. When that key can't read the base's record either, the refusal says so, naming the key the
 * base was written with and the setting to pass it in. Otherwise the object is missing from the store.
 */
async function missingBaseObject(
	store: SnapshotObjectStore,
	base: Pick<BlockdiffImageBaseRef, "baseId" | "compactKey">,
	signal: AbortSignal | undefined,
): Promise<Error> {
	try {
		await readBaseRefFromStore(store, base.baseId, signal);
	} catch (error) {
		if ((isSnapshotStoreError(error) || error instanceof SnapshotError) && error.code === "invalid-setting") {
			return error;
		}
	}
	return new SnapshotError({
		code: "base-unavailable",
		message: `Base image object "${base.compactKey}" for base "${base.baseId}" is missing from ${store.url}.`,
		retryable: false,
	});
}

/** Reads and validates `bases/<baseId>.json`, or returns `undefined` when the store has no such record. */
async function readBaseRefFromStore(
	store: SnapshotObjectStore,
	baseId: string,
	signal?: AbortSignal,
): Promise<BlockdiffImageBaseRef | undefined> {
	if (!BASE_ID.test(baseId)) {
		throw new SnapshotError({
			code: "base-unavailable",
			message: `"${baseId}" is not a prepared base id. Base ids look like base-<32 hex characters>; \`atomic snapshots base create\` prints one.`,
			retryable: false,
		});
	}
	const key = baseMetadataObjectKey(baseId);
	let raw: Uint8Array | undefined;
	try {
		raw = await store.get(key, { expectedSha256: null, signal });
	} catch (error) {
		if (isSnapshotStoreError(error) && error.code === "corrupt" && error.operation === "decrypt") {
			throw new SnapshotError({
				code: "corrupt",
				message: `Prepared base "${baseId}" can't be read with this snapshot encryption key: its record was written without client-side encryption, or is damaged. Prepare the base again with this key under a new storage prefix (\`atomic snapshots base create\` with a new snapshots.storage or snapshots.baseStorage path), or use a base store prepared with this key.`,
				retryable: false,
				cause: error,
			});
		}
		throw error;
	}
	if (!raw) return undefined;
	const withoutKey = readWithoutKeyRefusal(raw, store.url, store.ownKeySetting);
	if (withoutKey !== undefined) {
		throw new SnapshotError({
			code: "invalid-setting",
			message: `${withoutKey.summary}. ${withoutKey.hint}`,
			retryable: false,
		});
	}
	let parsed: Partial<BlockdiffImageBaseRef>;
	try {
		parsed = JSON.parse(new TextDecoder().decode(raw)) as Partial<BlockdiffImageBaseRef>;
	} catch (error) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Prepared base metadata "${key}" is not valid JSON.`,
			retryable: false,
			cause: error,
		});
	}
	if (
		parsed.version !== 1 ||
		parsed.baseId !== baseId ||
		typeof parsed.os !== "string" ||
		typeof parsed.imageFormat !== "string" ||
		typeof parsed.rawSha256 !== "string" ||
		typeof parsed.compactKey !== "string" ||
		typeof parsed.compactSha256 !== "string" ||
		typeof parsed.imageBytes !== "number"
	) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Prepared base metadata "${key}" is missing required fields.`,
			retryable: false,
		});
	}
	assertValidBase(parsed as BlockdiffImageBaseRef, `"${key}"`);
	return parsed as BlockdiffImageBaseRef;
}

/**
 * Installs a verified sparse base image into `<baseCacheDir>/<rawSha256>.<ext>` read-only (`0444`)
 * with a full stat stamp `(dev, ino, size, mtimeNs, ctimeNs, mode)`.
 */
export async function admitLocalBaseImage(
	sourceImagePath: string,
	baseCacheDir: string,
	format: WorktreeImageFormat,
	expected: { readonly rawSha256: string; readonly imageBytes: number },
): Promise<string> {
	await mkdir(baseCacheDir, { recursive: true, mode: 0o700 });
	const destPath = cachedBaseImagePath(baseCacheDir, expected.rawSha256, format);
	const stampPath = cachedBaseStampPath(baseCacheDir, expected.rawSha256);

	// The cache entry is named by its content, so one already there holds the same bytes and is replaced.
	await cloneImageReflinkOrCopy(sourceImagePath, destPath, { mode: 0o444, replace: true });
	if (process.platform !== "win32") {
		await chmod(destPath, 0o444);
	}
	const stamp = await readBackingFileStamp(destPath);
	await writeBaseStampAtomic(stampPath, {
		version: BASE_STAMP_VERSION,
		rawSha256: expected.rawSha256,
		imageBytes: expected.imageBytes,
		imageFormat: format,
		verifiedAtMs: Date.now(),
		...stamp,
	});
	return destPath;
}

/** Moves a private, already-hashed image into the cache read-only (`0444`) and records its stat stamp. */
async function installHashedBaseImage(
	privateImagePath: string,
	baseCacheDir: string,
	format: WorktreeImageFormat,
	expected: { readonly rawSha256: string; readonly imageBytes: number },
): Promise<string> {
	await mkdir(baseCacheDir, { recursive: true, mode: 0o700 });
	const destPath = cachedBaseImagePath(baseCacheDir, expected.rawSha256, format);
	if (process.platform !== "win32") {
		await chmod(privateImagePath, 0o444);
	}
	await rename(privateImagePath, destPath);
	const stamp = await readBackingFileStamp(destPath);
	await writeBaseStampAtomic(cachedBaseStampPath(baseCacheDir, expected.rawSha256), {
		version: BASE_STAMP_VERSION,
		rawSha256: expected.rawSha256,
		imageBytes: expected.imageBytes,
		imageFormat: format,
		verifiedAtMs: Date.now(),
		...stamp,
	});
	return destPath;
}

/**
 * Schedules a non-blocking, unref'd background SHA-256 re-verification of a cached base image at
 * most once per 24 hours (never blocking wake). Removes corrupt entries on mismatch.
 */
export function scheduleIdleBaseReverify(baseCacheDir: string, rawSha256: string, format: WorktreeImageFormat): void {
	const timer = setTimeout(() => {
		void reverifyCachedBaseIfDue(baseCacheDir, rawSha256, format).catch(() => {});
	}, 2000);
	timer.unref?.();
}

export async function reverifyCachedBaseIfDue(
	baseCacheDir: string,
	rawSha256: string,
	format: WorktreeImageFormat,
	nowMs = Date.now(),
): Promise<"skipped" | "ok" | "evicted"> {
	return reverifyCachedBase(baseCacheDir, rawSha256, format, { nowMs });
}

async function reverifyCachedBase(
	baseCacheDir: string,
	rawSha256: string,
	format: WorktreeImageFormat,
	options: { readonly nowMs: number; readonly all?: boolean; readonly signal?: AbortSignal },
): Promise<"skipped" | "ok" | "evicted"> {
	const nowMs = options.nowMs;
	const destPath = cachedBaseImagePath(baseCacheDir, rawSha256, format);
	const stampPath = cachedBaseStampPath(baseCacheDir, rawSha256);
	const savedStamp = await readBaseStamp(stampPath);
	if (!savedStamp) return "skipped";
	if (
		options.all !== true &&
		savedStamp.verifiedAtMs !== undefined &&
		nowMs - savedStamp.verifiedAtMs < BASE_IDLE_REVERIFY_INTERVAL_MS
	) {
		return "skipped";
	}
	try {
		const hashed = await sha256FileStreaming(destPath, options.signal);
		if (hashed.size === savedStamp.imageBytes && hashed.sha256 === rawSha256) {
			const liveStamp = await readBackingFileStamp(destPath);
			await writeBaseStampAtomic(stampPath, {
				...savedStamp,
				...liveStamp,
				verifiedAtMs: nowMs,
			});
			return "ok";
		}
		await unlink(destPath).catch(() => {});
		await unlink(stampPath).catch(() => {});
		return "evicted";
	} catch (error) {
		if (options.signal?.aborted) throw error;
		return "skipped";
	}
}

/**
 * Re-hashes every cached base whose daily check is due (every cached base with `all`) and evicts any whose bytes no
 * longer match its SHA-256. Short-lived processes and host idle jobs call this, because the background check that
 * `ensureLocalBaseImage` schedules only runs in a process that stays up.
 */
export async function verifyLocalBaseCache(
	baseCacheDir: string,
	options: { readonly all?: boolean; readonly signal?: AbortSignal } = {},
): Promise<{
	/** Base images in the cache, whether or not they were due for a check. */
	readonly cached: number;
	readonly checked: number;
	readonly valid: number;
	readonly evicted: number;
}> {
	const entries = await readdir(baseCacheDir, { withFileTypes: true }).catch(() => []);
	const folders = [
		baseCacheDir,
		...entries
			.filter((entry) => entry.isDirectory() && STORE_SCOPE_DIR.test(entry.name))
			.map((entry) => join(baseCacheDir, entry.name)),
	];
	let cached = 0;
	let checked = 0;
	let valid = 0;
	let evicted = 0;
	for (const folder of folders) {
		for (const name of await readdir(folder).catch(() => [] as string[])) {
			const rawSha256 = STAMP_FILE.exec(name)?.[1];
			if (rawSha256 === undefined) continue;
			options.signal?.throwIfAborted();
			const stamp = await readBaseStamp(join(folder, name));
			if (stamp === undefined || stamp.rawSha256 !== rawSha256 || !IMAGE_FORMATS.includes(stamp.imageFormat))
				continue;
			cached += 1;
			const outcome = await reverifyCachedBase(folder, rawSha256, stamp.imageFormat, {
				nowMs: Date.now(),
				all: options.all,
				signal: options.signal,
			});
			if (outcome === "skipped") continue;
			checked += 1;
			if (outcome === "ok") valid += 1;
			else evicted += 1;
		}
	}
	return { cached, checked, valid, evicted };
}

/**
 * Ensures the exact base image described by `base` is materialized and verified in `baseCacheDir`.
 *
 * Checks the full stat stamp `(dev, ino, size, mtimeNs, ctimeNs, mode)` on every cache
 * hit; any stat mismatch or `verifyBase: true` re-hashes the file against `base.rawSha256` and
 * re-downloads from `base.compactKey` on mismatch.
 */
export async function ensureLocalBaseImage(
	store: SnapshotObjectStore,
	base: Pick<
		BlockdiffImageBaseRef,
		| "baseId"
		| "imageFormat"
		| "imageBytes"
		| "rawSha256"
		| "rawSha256SegmentStates"
		| "compactKey"
		| "compactSha256"
		| "compactBytes"
		| "compactEncoding"
		| "compactRawSha256"
		| "compactRawBytes"
	>,
	options: {
		readonly baseCacheDir: string;
		readonly maxImageBytes?: number;
		readonly verifyBase?: boolean;
		readonly onProgress?: (progress: SnapshotRestoreProgress) => void;
		readonly signal?: AbortSignal;
		/**
		 * True when `base` was read from its stored record, `bases/<baseId>.json`. A base whose stored object doesn't build
		 * the image it names is then that record's fault, and the refusal says to delete it. A snapshot's copy of a base
		 * record leaves it unset: deleting the stored record can't fix the copy, and that record may be healthy.
		 */
		readonly fromBaseRecord?: boolean;
	},
): Promise<{ readonly filePath: string; readonly cacheHit: boolean }> {
	assertValidBase(base, "snapshot metadata");
	if (options.maxImageBytes !== undefined && base.imageBytes > options.maxImageBytes) {
		throw new SnapshotError({
			code: "image-too-large",
			message: `Base "${base.baseId}" is ${base.imageBytes} bytes, exceeding snapshots.imageSizeBytes (${options.maxImageBytes} bytes). Raise snapshots.imageSizeBytes to use it.`,
			retryable: false,
		});
	}
	const cacheDir = storeBaseCacheDir(options.baseCacheDir, store);
	await sweepDeadBaseCacheTemps(options.baseCacheDir, cacheDir);
	const destPath = cachedBaseImagePath(cacheDir, base.rawSha256, base.imageFormat);
	const stampPath = cachedBaseStampPath(cacheDir, base.rawSha256);

	// When using host-scoped credentials, verify this credential can access `base.compactKey` and that
	// the remote compact object matches expected length/checksum before serving a shared local cache hit.
	const authorizeCacheHit = async (): Promise<void> => {
		if (!store.usesHostCredential) return;
		const remoteMeta = await store.head(base.compactKey, { signal: options.signal });
		if (!remoteMeta) throw await missingBaseObject(store, base, options.signal);
		if (remoteMeta.size !== base.compactBytes || (remoteMeta.sha256 && remoteMeta.sha256 !== base.compactSha256)) {
			throw corruptBase(
				`Base image object "${base.compactKey}" for base "${base.baseId}" does not match its recorded size or checksum in storage.`,
			);
		}
	};

	// 1. Check read-only base cache with full stat stamp.
	try {
		const [liveStamp, savedStamp] = await Promise.all([readBackingFileStamp(destPath), readBaseStamp(stampPath)]);
		const stampMatches =
			savedStamp !== undefined &&
			savedStamp.rawSha256 === base.rawSha256 &&
			savedStamp.imageBytes === base.imageBytes &&
			savedStamp.imageFormat === base.imageFormat &&
			backingFileUnchanged(savedStamp, liveStamp);

		if (stampMatches && !options.verifyBase) {
			await authorizeCacheHit();
			if (
				savedStamp.verifiedAtMs === undefined ||
				Date.now() - savedStamp.verifiedAtMs >= BASE_IDLE_REVERIFY_INTERVAL_MS
			) {
				scheduleIdleBaseReverify(cacheDir, base.rawSha256, base.imageFormat);
			}
			return { filePath: destPath, cacheHit: true };
		}

		// Stat changed or explicit --verify-base: re-hash to verify integrity.
		if (await baseImageMatches(destPath, base, options.signal)) {
			await authorizeCacheHit();
			if (process.platform !== "win32") {
				await chmod(destPath, 0o444);
			}
			const freshStamp = await readBackingFileStamp(destPath);
			await writeBaseStampAtomic(stampPath, {
				version: BASE_STAMP_VERSION,
				rawSha256: base.rawSha256,
				imageBytes: base.imageBytes,
				imageFormat: base.imageFormat,
				verifiedAtMs: Date.now(),
				...freshStamp,
			});
			return { filePath: destPath, cacheHit: true };
		}
		// Corrupt cached base: remove before re-downloading.
		await unlink(destPath).catch(() => {});
		await unlink(stampPath).catch(() => {});
	} catch (error) {
		if (error instanceof SnapshotError || (error instanceof Error && error.name === "SnapshotStoreError")) {
			throw error;
		}
		// Cache miss: download and reconstruct below.
	}

	// 2. Cache miss: download the compact base object (verified by compactSha256), decompress it straight into a
	// sparse image after checking its header against `imageBytes`, and admit the image only once SHA-256 of every
	// byte of it is `rawSha256`: checked a GiB per thread from the recorded segment states.
	const tmpRoot = join(options.baseCacheDir, ".tmp");
	await mkdir(tmpRoot, { recursive: true, mode: 0o700 });
	const workDir = await mkdtemp(join(tmpRoot, `base-dl-${await tempOwnerName()}-`));
	try {
		options.onProgress?.({
			phase: "base-download",
			bytesDone: 0,
			bytesTotal: base.compactBytes,
			filesDone: 0,
			filesTotal: 1,
		});
		const downloadedPath = join(workDir, base.compactEncoding === "bdiff+zstd" ? "base.bdiff.zst" : "base.bdiff");
		// A scratch copy removed once the image is built: flushing it to disk would only slow the wake down. Giving the
		// store the object's SHA-256 lets a ranged download finish while a save elsewhere re-stamps the object: the bytes
		// are checked once the download ends (on a native thread), so the ranges needn't pin one version of it.
		let found: boolean;
		try {
			found = await store.getToFile(base.compactKey, downloadedPath, {
				expectedSha256: base.compactSha256,
				sizeBytes: base.compactBytes,
				sync: false,
				signal: options.signal,
			});
		} catch (error) {
			if (!isSnapshotStoreError(error) || error.code !== "corrupt") throw error;
			throw corruptBase(
				`Base image object "${base.compactKey}" for base "${base.baseId}" doesn't match the ${base.compactBytes} bytes ` +
					`with SHA-256 ${base.compactSha256} its record names: ${error.summary}`,
			);
		}
		if (!found) throw await missingBaseObject(store, base, options.signal);
		// The store checked the bytes against `compactSha256`; the record's length is checked here, before decoding.
		const downloadedBytes = (await stat(downloadedPath)).size;
		if (downloadedBytes !== base.compactBytes) {
			throw corruptBase(
				`Base image object "${base.compactKey}" for base "${base.baseId}" is ${downloadedBytes} bytes, not the ` +
					`${base.compactBytes} bytes its record names.`,
			);
		}
		options.onProgress?.({
			phase: "base-download",
			bytesDone: base.compactBytes,
			bytesTotal: base.compactBytes,
			filesDone: 1,
			filesTotal: 1,
		});

		const tempImgPath = join(cacheDir, `.atomic-base-${await tempOwnerName()}-${randomUUID()}.tmp`);
		try {
			// The compact object is decompressed straight into the image, so its data is still in the page cache when
			// SHA-256 of every byte of the image is checked below; that check is what admits the image.
			await writeImageFromCompactBase(downloadedPath, tempImgPath, {
				encoding: base.compactEncoding,
				imageBytes: base.imageBytes,
				maxRawBytes: base.compactRawBytes,
				source: `Base image object "${base.compactKey}" for base "${base.baseId}"`,
				prepare: async () => {
					await mkdir(cacheDir, { recursive: true, mode: 0o700 });
				},
				signal: options.signal,
			});
			await unlink(downloadedPath).catch(() => {});
			if (!(await baseImageMatches(tempImgPath, base, options.signal))) {
				throw corruptBase(
					options.fromBaseRecord === true
						? `Materialized base "${base.baseId}" is not the image its record names (${base.imageBytes} bytes with ` +
								`SHA-256 ${base.rawSha256}): the base object or its record is damaged. Delete ` +
								`"${baseMetadataObjectKey(base.baseId)}" from the storage that holds prepared bases (snapshots.baseStorage ` +
								"when set, else snapshots.storage), then prepare the base again and use the base ID it prints: as long as " +
								"that record is stored, preparing the same image again reuses it."
						: `Materialized base "${base.baseId}" is not the image this snapshot's copy of its base record names ` +
								`(${base.imageBytes} bytes with SHA-256 ${base.rawSha256}): the base object or that copy is damaged. ` +
								`The stored record "${baseMetadataObjectKey(base.baseId)}" isn't read here, so deleting it or preparing ` +
								"the base again doesn't change this.",
				);
			}
			if (process.platform !== "win32") {
				await chmod(tempImgPath, 0o444);
			}
			await rename(tempImgPath, destPath);
			const admittedStamp = await readBackingFileStamp(destPath);
			await writeBaseStampAtomic(stampPath, {
				version: BASE_STAMP_VERSION,
				rawSha256: base.rawSha256,
				imageBytes: base.imageBytes,
				imageFormat: base.imageFormat,
				verifiedAtMs: Date.now(),
				...admittedStamp,
			});
			return { filePath: destPath, cacheHit: false };
		} catch (error) {
			await unlink(tempImgPath).catch(() => {});
			throw error;
		}
	} finally {
		await rm(workDir, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * Re-creates a compact base object from an already-verified local base image (used both during
 * initial `prepareSnapshotBase` and during recovery if garbage collection removed `base.compactKey` after
 * head loss while a machine was still running on that base).
 */
export async function buildCompactBaseBlobFromLocalImage(
	localBaseImagePath: string,
	tempDir: string,
	compression: SnapshotCompressionMode,
	signal?: AbortSignal,
): Promise<CompactBaseBlob> {
	return buildCompactBaseBlob({ path: localBaseImagePath }, tempDir, compression, signal);
}

/** A compact no-base `.bdiff` of a base image, ready to upload, and what its base record says about it. */
export interface CompactBaseBlob {
	readonly uploadPath: string;
	readonly compactKey: string;
	readonly compactSha256: string;
	readonly compactBytes: number;
	readonly compactEncoding: SnapshotBlobEncoding;
	readonly compactRawSha256: string;
	readonly compactRawBytes: number;
}

/** Where a base image's bytes are read from: a file, or a read-only descriptor that is never reopened by path. */
type BaseImageSource = { readonly path: string } | { readonly fd: number };

async function buildCompactBaseBlob(
	source: BaseImageSource,
	tempDir: string,
	compression: SnapshotCompressionMode,
	signal?: AbortSignal,
): Promise<{
	readonly uploadPath: string;
	readonly compactKey: string;
	readonly compactSha256: string;
	readonly compactBytes: number;
	readonly compactEncoding: SnapshotBlobEncoding;
	readonly compactRawSha256: string;
	readonly compactRawBytes: number;
}> {
	const native = loadNativeBlockdiff();
	const rawBdiffPath = join(tempDir, `base-compact-${randomUUID()}.bdiff`);
	// A base is at most 1 TiB: an image that grew past that since it was hashed is refused before the pack reads it.
	const created = await native
		.blockdiffCreate({
			bdiffOutput: rawBdiffPath,
			...("fd" in source ? { targetFd: source.fd } : { targetFile: source.path }),
			engine: "auto",
			verify: true,
			maxTargetBytes: MAX_BASE_IMAGE_BYTES,
		})
		.catch((error: unknown) => {
			if ((error as { readonly code?: unknown } | undefined)?.code !== "TARGET_TOO_LARGE") throw error;
			throw new SnapshotError({
				code: "image-too-large",
				message: `The base image grew past 1 TiB (${MAX_BASE_IMAGE_BYTES} bytes) while it was packed, so no base was published.`,
				retryable: false,
				cause: error,
			});
		});
	const compactRawSha256 = created.bdiffSha256 ?? (await sha256FileStreaming(rawBdiffPath, signal)).sha256;
	const compactRawBytes = created.bdiffFileBytes;

	if (compression === "zstd") {
		const zstPath = `${rawBdiffPath}.zst`;
		const compressed = await compressFileZstd(rawBdiffPath, zstPath, { signal, expectedRawSha256: compactRawSha256 });
		await unlink(rawBdiffPath).catch(() => {});
		return {
			uploadPath: zstPath,
			compactKey: dataObjectKey(compressed.sha256),
			compactSha256: compressed.sha256,
			compactBytes: compressed.size,
			compactEncoding: "bdiff+zstd",
			compactRawSha256,
			compactRawBytes,
		};
	}

	return {
		uploadPath: rawBdiffPath,
		compactKey: dataObjectKey(compactRawSha256),
		compactSha256: compactRawSha256,
		compactBytes: compactRawBytes,
		compactEncoding: "bdiff",
		compactRawSha256,
		compactRawBytes,
	};
}

/**
 * Builds, uploads, and locally caches a prepared repository disk-image base:
 * 1. Creates a sparse image of `imageSizeBytes` (or takes a private copy of `sourceImagePath`), mounts it,
 *    clones `repoUrl` (if given), and runs `setup(mountPoint)` (if given), then unmounts cleanly.
 * 2. Computes `rawSha256` of that private image. When `bases/<baseId>.json` already exists (the same image
 *    was prepared before, here or on another machine), checks that it describes this image, makes sure its
 *    compact object is in storage, and returns it unchanged. Otherwise packs a compact no-base `.bdiff`
 *    (zstd-compressed by default), uploads `compactKey` first, then publishes `bases/<baseId>.json` LAST.
 * 3. Moves the same private image, read-only (`0444`), into the store's base cache with a full stat stamp,
 *    so the cached image is exactly the one hashed and uploaded.
 *
 * With `reuseSameSource`, a repository base is also looked up by its source (see `BaseSource`) right after the
 * checkout: when `bases/sources/<source digest>.json` names a stored base made from the same source, that base is
 * cached locally and returned without hashing or uploading this image. A new base records itself there. With
 * `rebuild`, the base found there isn't reused: the new base replaces the source's record, unless another create
 * changed the record meanwhile.
 */
export async function buildAndUploadSnapshotBase(
	store: SnapshotObjectStore,
	options: {
		readonly baseCacheDir: string;
		readonly imageSizeBytes: number;
		readonly maxImageBytes?: number;
		readonly compression: SnapshotCompressionMode;
		readonly repoUrl?: string;
		readonly ref?: string;
		/** The surface whose name for `ref` the checkout's advice uses; the SDK's when unset. */
		readonly surface?: SnapshotCallerSurface;
		readonly setup?: (mountPoint: string) => Promise<void> | void;
		readonly sourceImagePath?: string;
		readonly envHash?: string;
		readonly blueprintHash?: string;
		readonly mountController?: SnapshotMountController;
		readonly env?: NodeJS.ProcessEnv;
		/** Look up and record the base made from the same repository source (off under client-side encryption). */
		readonly reuseSameSource?: boolean;
		/** Don't reuse a base the source has: build a new one and record it for the source in its place. */
		readonly rebuild?: boolean;
		readonly onProgress?: (progress: SnapshotBaseProgress) => void;
		readonly signal?: AbortSignal;
	},
): Promise<PreparedSnapshotBase> {
	const format = platformImageFormat();
	const progress = (step: SnapshotBaseProgress) => options.onProgress?.(step);
	const effectiveMaxImageBytes = Math.min(options.maxImageBytes ?? MAX_BASE_IMAGE_BYTES, MAX_BASE_IMAGE_BYTES);
	if (!options.sourceImagePath && options.imageSizeBytes > effectiveMaxImageBytes) {
		throw new SnapshotError({
			code: "image-too-large",
			message: `Requested base image size ${options.imageSizeBytes} bytes exceeds snapshots.imageSizeBytes (${effectiveMaxImageBytes} bytes). Raise snapshots.imageSizeBytes (up to 1 TiB) to build a larger base.`,
			retryable: false,
		});
	}
	const controller = options.mountController ?? createDefaultMountController();
	await sweepDeadBaseCacheTemps(options.baseCacheDir, baseCacheDirForStore(options.baseCacheDir, store.url));
	const tmpRoot = join(options.baseCacheDir, ".tmp");
	await mkdir(tmpRoot, { recursive: true, mode: 0o700 });
	const workDir = await mkdtemp(join(tmpRoot, `base-build-${await tempOwnerName()}-`));

	let head: string | undefined;
	let branch: string | undefined;
	try {
		const imagePath = join(workDir, `base${imageExtensionForFormat(format)}`);
		if (options.sourceImagePath) {
			progress({ phase: "copying-image" });
			await cloneImageReflinkOrCopy(options.sourceImagePath, imagePath, { mode: 0o600 });
		} else {
			if (typeof controller.createImage !== "function") {
				throw new SnapshotError({
					code: "io",
					message: "Configured mountController does not implement createImage().",
					retryable: false,
				});
			}
			const mountPoint = join(workDir, "mnt");
			await assertImageHostRoom(workDir, options.imageSizeBytes);
			progress({ phase: "creating-image", bytes: options.imageSizeBytes });
			await controller.createImage({
				imagePath,
				sizeBytes: options.imageSizeBytes,
				format,
				signal: options.signal,
			});
			await prepareMountFolder(controller, mountPoint);
			await controller.mount({ imagePath, mountPoint, format, signal: options.signal });
			try {
				if (options.repoUrl) {
					progress({ phase: "checking-out" });
					const checkedOut = await checkoutBaseRepository({
						dir: mountPoint,
						repoUrl: options.repoUrl,
						originUrl: sanitizeBaseRepoUrl(options.repoUrl),
						ref: options.ref,
						surface: options.surface,
						env: options.env,
						signal: options.signal,
					});
					head = checkedOut.head;
					branch = checkedOut.branch;
				}
				if (options.setup) {
					progress({ phase: "running-setup" });
					await options.setup(mountPoint);
				}
			} finally {
				await detachBuiltBase(controller, { imagePath, mountPoint, format });
			}
		}

		const sanitizedRepoUrl = sanitizeBaseRepoUrl(options.repoUrl);
		const envHash = options.envHash ?? computeDefaultEnvHash(options.blueprintHash);
		const source: BaseSource | undefined =
			options.reuseSameSource === true &&
			!options.sourceImagePath &&
			sanitizedRepoUrl !== undefined &&
			head !== undefined &&
			(options.setup === undefined || options.blueprintHash !== undefined)
				? {
						os: process.platform,
						arch: process.arch,
						imageFormat: format,
						imageSizeBytes: options.imageSizeBytes,
						repoUrl: sanitizedRepoUrl,
						head,
						branch: branch ?? null,
						envHash,
						blueprintHash: options.blueprintHash ?? null,
					}
				: undefined;
		let staleSourceRecord: SnapshotObjectMeta | undefined;
		let replacedBaseId: string | undefined;
		if (source !== undefined && options.rebuild === true) {
			const found = await findBaseForSource(store, source, options.signal);
			replacedBaseId = found.base?.baseId;
			staleSourceRecord = found.base !== undefined ? found.meta : found.stale;
		} else if (source !== undefined) {
			const found = await findBaseForSource(store, source, options.signal);
			if (found.base !== undefined) {
				progress({ phase: "reusing", baseId: found.base.baseId });
				const cached = await ensureLocalBaseImage(store, found.base, {
					baseCacheDir: options.baseCacheDir,
					maxImageBytes: effectiveMaxImageBytes,
					signal: options.signal,
					fromBaseRecord: true,
				});
				return { base: found.base, localBasePath: cached.filePath, reused: true };
			}
			staleSourceRecord = found.stale;
		}

		await fdatasyncFile(imagePath);
		options.signal?.throwIfAborted();
		progress({ phase: "hashing" });
		const rawHash = await loadNativeBlockdiff().blockdiffHashSegments(imagePath, BASE_RAW_SEGMENT_BYTES);
		options.signal?.throwIfAborted();
		if (rawHash.size > effectiveMaxImageBytes) {
			throw new SnapshotError({
				code: "image-too-large",
				message: `The base image is ${rawHash.size} bytes, exceeding the configured maximum (${effectiveMaxImageBytes} bytes; hard cap 1 TiB).`,
				retryable: false,
			});
		}
		const baseId = computeBaseId(format, rawHash.sha256);
		const image = { source: { path: imagePath }, rawSha256: rawHash.sha256, imageBytes: rawHash.size, format };
		const reuse = (existing: BlockdiffImageBaseRef) =>
			reusePublishedBase(store, existing, image, workDir, options.signal);

		const existing = await readBaseRefFromStore(store, baseId, options.signal);
		let base: BlockdiffImageBaseRef;
		let reused = existing !== undefined;
		if (existing !== undefined) {
			progress({ phase: "reusing", baseId });
			base = await reuse(existing);
		} else {
			progress({ phase: "packing" });
			const compact = await buildCompactBaseBlobFromLocalImage(
				imagePath,
				workDir,
				options.compression,
				options.signal,
			);
			// Upload compact data object FIRST, then base metadata LAST, so a visible base always has its object.
			progress({ phase: "uploading", bytes: compact.compactBytes });
			await uploadCompactBaseObject(store, compact, options.signal);

			base = {
				version: 1,
				baseId,
				os: process.platform,
				arch: process.arch,
				imageFormat: format,
				imageBytes: rawHash.size,
				rawSha256: rawHash.sha256,
				...(rawHash.segmentStates.length > 0 ? { rawSha256SegmentStates: rawHash.segmentStates } : {}),
				compactKey: compact.compactKey,
				compactSha256: compact.compactSha256,
				compactBytes: compact.compactBytes,
				compactEncoding: compact.compactEncoding,
				compactRawSha256: compact.compactRawSha256,
				compactRawBytes: compact.compactRawBytes,
				envHash,
				...(sanitizedRepoUrl ? { repoUrl: sanitizedRepoUrl } : {}),
				...(head ? { head } : {}),
				...(options.blueprintHash ? { blueprintHash: options.blueprintHash } : {}),
				createdAt: new Date().toISOString(),
			};

			const metaBytes = new TextEncoder().encode(JSON.stringify(base));
			try {
				await store.putIfAbsent(baseMetadataObjectKey(baseId), metaBytes, {
					sha256: sha256Bytes(metaBytes),
					size: metaBytes.byteLength,
					contentType: "application/json",
					signal: options.signal,
				});
			} catch (error) {
				// Another machine published the same image first; its record differs only in createdAt and host fields.
				const winner = await readBaseRefFromStore(store, baseId, options.signal);
				if (winner === undefined) throw error;
				base = await reuse(winner);
				reused = true;
			}
		}
		// Name the replaced base only when this create's record took its place: one another create wrote meanwhile stays.
		const replaced =
			source !== undefined &&
			(await recordBaseForSource(store, source, base.baseId, staleSourceRecord, options.signal)) &&
			replacedBaseId !== undefined &&
			replacedBaseId !== base.baseId
				? replacedBaseId
				: undefined;

		progress({ phase: "caching" });
		const storeNamespace = (store as { readonly cacheNamespace?: string }).cacheNamespace ?? store.url;
		const localBasePath = await installHashedBaseImage(
			imagePath,
			baseCacheDirForStore(options.baseCacheDir, storeNamespace),
			format,
			{ rawSha256: base.rawSha256, imageBytes: base.imageBytes },
		);

		return {
			base,
			localBasePath,
			reused,
			...(replaced !== undefined ? { replacedBaseId: replaced } : {}),
		};
	} finally {
		if (!(await holdsKeptNewImage(workDir))) await rm(workDir, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * What a repository base is made from. Two bases with the same source hold the same checkout of the same commit on the
 * same branch (or detached), in an image of the same requested size and format for the same OS and architecture.
 */
interface BaseSource {
	readonly os: string;
	readonly arch: string;
	readonly imageFormat: WorktreeImageFormat;
	readonly imageSizeBytes: number;
	/** The repository URL as the base records it, without credentials. */
	readonly repoUrl: string;
	readonly head: string;
	readonly branch: string | null;
	readonly envHash: string;
	readonly blueprintHash: string | null;
}

/** Largest source record read back; a real one is a few hundred bytes. */
const MAX_SOURCE_RECORD_BYTES = 64 * 1024;
const SOURCE_FIELDS = [
	"os",
	"arch",
	"imageFormat",
	"imageSizeBytes",
	"repoUrl",
	"head",
	"branch",
	"envHash",
	"blueprintHash",
] as const satisfies readonly (keyof BaseSource)[];

/** `bases/sources/<sha256 of the source>.json`: the record naming the base made from `source`. */
function baseSourceRecordKey(source: BaseSource): string {
	const digest = createHash("sha256")
		.update(JSON.stringify(["atomic-base-source-v1", ...SOURCE_FIELDS.map((field) => source[field])]))
		.digest("hex");
	return `bases/sources/${digest}.json`;
}

/**
 * The stored base made from `source`, re-stamped so collection keeps it; or, when the source record names nothing
 * usable (a deleted base, a missing base object, a record for another source), that record's metadata as `stale`.
 */
async function findBaseForSource(
	store: SnapshotObjectStore,
	source: BaseSource,
	signal: AbortSignal | undefined,
): Promise<{
	readonly base?: BlockdiffImageBaseRef;
	/** The record naming `base`, as read. */
	readonly meta?: SnapshotObjectMeta;
	readonly stale?: SnapshotObjectMeta;
}> {
	const key = baseSourceRecordKey(source);
	const meta = await store.head(key, { signal });
	if (meta === undefined) return {};
	if (meta.size > MAX_SOURCE_RECORD_BYTES) return { stale: meta };
	let raw: Uint8Array | undefined;
	try {
		// One byte past the limit, so a record replaced by a larger one since the HEAD is still caught.
		raw = await store.get(key, {
			range: { start: 0, endInclusive: MAX_SOURCE_RECORD_BYTES },
			expectedSha256: null,
			signal,
		});
	} catch (error) {
		// A record that can't be read back intact is replaced like a malformed one; any other failure only means this
		// create can't reuse a base, and leaves the record as it is (a new record is written only where none exists).
		return isSnapshotStoreError(error) && error.code === "corrupt" ? { stale: meta } : {};
	}
	if (raw === undefined) return {};
	if (raw.byteLength > MAX_SOURCE_RECORD_BYTES) return { stale: meta };
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(raw));
	} catch {
		return { stale: meta };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { stale: meta };
	const record = parsed as Record<string, unknown>;
	const baseId = record.baseId;
	if (
		record.version !== 1 ||
		typeof baseId !== "string" ||
		!BASE_ID.test(baseId) ||
		SOURCE_FIELDS.some((field) => record[field] !== source[field])
	) {
		return { stale: meta };
	}
	const base = await readBaseRefFromStore(store, baseId, signal);
	if (
		base === undefined ||
		base.repoUrl !== source.repoUrl ||
		base.head !== source.head ||
		base.envHash !== source.envHash ||
		(base.blueprintHash ?? null) !== source.blueprintHash ||
		base.imageFormat !== source.imageFormat ||
		base.os !== source.os ||
		base.arch !== source.arch ||
		!(await store.touch(base.compactKey, { expectedSha256: base.compactSha256, signal }))
	) {
		return { stale: meta };
	}
	return { base, meta };
}

/**
 * Records `baseId` as the base made from `source`: only where no record exists yet, or in place of the `stale` one
 * read before, and only if that record is still unchanged. A record another create wrote meanwhile stays. Returns
 * whether this call wrote the record.
 */
async function recordBaseForSource(
	store: SnapshotObjectStore,
	source: BaseSource,
	baseId: string,
	stale: SnapshotObjectMeta | undefined,
	signal: AbortSignal | undefined,
): Promise<boolean> {
	const bytes = new TextEncoder().encode(
		JSON.stringify({ version: 1, ...source, baseId, createdAt: new Date().toISOString() }),
	);
	const put = { sha256: sha256Bytes(bytes), size: bytes.byteLength, contentType: "application/json", signal };
	const key = baseSourceRecordKey(source);
	try {
		if (stale === undefined) {
			try {
				return (await store.putIfAbsent(key, bytes, put)).created;
			} catch (error) {
				// A store refuses a second, different record under the key: another create recorded its base first.
				if ((await store.head(key, { signal })) === undefined) throw error;
				return false;
			}
		}
		if (store.putConditional !== undefined && (stale.etag !== undefined || stale.generation !== undefined)) {
			await store.putConditional(key, bytes, {
				...put,
				...(stale.etag !== undefined ? { ifMatchEtag: stale.etag } : {}),
				...(stale.generation !== undefined ? { ifGenerationMatch: stale.generation } : {}),
			});
			return true;
		}
		return false;
	} catch (error) {
		if (!isSnapshotStoreError(error) || error.code !== "precondition-failed") throw error;
		return false;
	}
}

/** What `publishSnapshotBaseFromDescriptor` reports: the base it published, or the one already in storage for the image. */
export interface PublishedSnapshotBase {
	readonly base: BlockdiffImageBaseRef;
	/** True when `bases/<baseId>.json` already described this exact image, so nothing new was published. */
	readonly reused: boolean;
}

/**
 * Publishes a prepared base from a read-only descriptor of its image, such as the clone a mount helper hands over
 * through `SCM_RIGHTS`. The image is read only through the descriptor (`fstat` and positioned reads), never through
 * a path, and the descriptor is left open: the caller closes it. The descriptor's stat stamp must not change while
 * it is read. The compact object is uploaded first and `bases/<baseId>.json` last, so a base is visible only with
 * its object, and the result is returned only after both are stored.
 */
export async function publishSnapshotBaseFromDescriptor(
	store: SnapshotObjectStore,
	options: {
		readonly fd: number;
		/** Where scratch files go while the compact object is built (a private folder is made and removed inside it). */
		readonly tempDir: string;
		readonly compression: SnapshotCompressionMode;
		readonly format?: WorktreeImageFormat;
		readonly envHash?: string;
		readonly repoUrl?: string;
		readonly head?: string;
		readonly blueprintHash?: string;
		/**
		 * Values that must never be published (from `readSecretScanValues`). The whole image is read through `fd`
		 * before anything is stored, and a value found refuses with `secret-in-diff`.
		 */
		readonly secretValues?: readonly Buffer[];
		readonly signal?: AbortSignal;
	},
): Promise<PublishedSnapshotBase> {
	const format = options.format ?? platformImageFormat();
	const before = await readFdStatStamp(options.fd);
	if ((before.mode & 0o170000) !== 0o100000) {
		throw corruptBase(`The descriptor fd:${options.fd} is not a regular file, so it cannot be a base image.`);
	}
	if (BigInt(before.size) > BigInt(MAX_BASE_IMAGE_BYTES)) {
		throw new SnapshotError({
			code: "image-too-large",
			message: `The base image is ${before.size} bytes; prepared bases can be at most 1 TiB (${MAX_BASE_IMAGE_BYTES} bytes).`,
			retryable: false,
		});
	}
	const changedWhileRead = () =>
		new SnapshotError({
			code: "changed-during-save",
			message: `The base image behind fd:${options.fd} changed while it was read, so no base was published.`,
			retryable: true,
		});
	const assertUnchanged = async () => {
		if (!backingFileUnchanged(before, await readFdStatStamp(options.fd))) throw changedWhileRead();
	};
	await mkdir(options.tempDir, { recursive: true });
	const workDir = await mkdtemp(join(options.tempDir, `base-publish-${process.pid}-`));
	try {
		// Reads at most one byte past the limit: an image that grew past it since its size was checked changed while it was
		// read, and is refused before it is packed or uploaded, as is one that changed in any other way.
		const rawHash = await sha256FdStreaming(options.fd, options.signal, { limitBytes: MAX_BASE_IMAGE_BYTES });
		if (rawHash.size > MAX_BASE_IMAGE_BYTES) throw changedWhileRead();
		await assertUnchanged();
		if (options.secretValues !== undefined && options.secretValues.length > 0) {
			// Every byte, so a published base or a base record answered for an earlier copy never holds a listed value.
			await assertNoSecretsInChangedRanges({
				source: { fd: options.fd },
				purpose: "publish",
				ranges: [{ offset: 0, length: rawHash.size }],
				size: rawHash.size,
				values: options.secretValues,
				...(options.signal !== undefined ? { signal: options.signal } : {}),
			});
		}
		const baseId = computeBaseId(format, rawHash.sha256);
		const image = { source: { fd: options.fd }, rawSha256: rawHash.sha256, imageBytes: rawHash.size, format };

		const existing = await readBaseRefFromStore(store, baseId, options.signal);
		// Checked again right before the image is packed, since the lookup above waited on storage.
		await assertUnchanged();
		if (existing !== undefined) {
			const base = await reusePublishedBase(store, existing, image, workDir, options.signal, assertUnchanged);
			await assertUnchanged();
			return { base, reused: true };
		}
		const compact = await buildCompactBaseBlob({ fd: options.fd }, workDir, options.compression, options.signal);
		await assertUnchanged();
		await uploadCompactBaseObject(store, compact, options.signal);

		const sanitizedRepoUrl = sanitizeBaseRepoUrl(options.repoUrl);
		const base: BlockdiffImageBaseRef = {
			version: 1,
			baseId,
			os: process.platform,
			arch: process.arch,
			imageFormat: format,
			imageBytes: rawHash.size,
			rawSha256: rawHash.sha256,
			compactKey: compact.compactKey,
			compactSha256: compact.compactSha256,
			compactBytes: compact.compactBytes,
			compactEncoding: compact.compactEncoding,
			compactRawSha256: compact.compactRawSha256,
			compactRawBytes: compact.compactRawBytes,
			envHash: options.envHash ?? computeDefaultEnvHash(options.blueprintHash),
			...(sanitizedRepoUrl ? { repoUrl: sanitizedRepoUrl } : {}),
			...(options.head ? { head: options.head } : {}),
			...(options.blueprintHash ? { blueprintHash: options.blueprintHash } : {}),
			createdAt: new Date().toISOString(),
		};
		assertValidBase(base, "the published base");
		const metaBytes = new TextEncoder().encode(JSON.stringify(base));
		try {
			await store.putIfAbsent(baseMetadataObjectKey(baseId), metaBytes, {
				sha256: sha256Bytes(metaBytes),
				size: metaBytes.byteLength,
				contentType: "application/json",
				signal: options.signal,
			});
		} catch (error) {
			// Another machine published the same image first; its record differs only in createdAt and host fields.
			const winner = await readBaseRefFromStore(store, baseId, options.signal);
			if (winner === undefined) throw error;
			return {
				base: await reusePublishedBase(store, winner, image, workDir, options.signal, assertUnchanged),
				reused: true,
			};
		}
		return { base, reused: false };
	} finally {
		await rm(workDir, { recursive: true, force: true }).catch(() => {});
	}
}

/** Uploads a compact base object, or re-stamps it when it is already stored (re-uploading it if it vanished). */
async function uploadCompactBaseObject(
	store: SnapshotObjectStore,
	compact: CompactBaseBlob,
	signal: AbortSignal | undefined,
): Promise<void> {
	const source = { filePath: compact.uploadPath, size: compact.compactBytes };
	const putOptions = {
		sha256: compact.compactSha256,
		size: compact.compactBytes,
		contentType: compact.compactEncoding === "bdiff+zstd" ? "application/zstd" : "application/octet-stream",
		signal,
	};
	const putRes = await store.putIfAbsent(compact.compactKey, source, putOptions);
	if (!putRes.created) {
		const touched = await store.touch(compact.compactKey, { expectedSha256: compact.compactSha256, signal });
		if (!touched) {
			await store.putIfAbsent(compact.compactKey, source, putOptions);
		}
	}
}

/**
 * Returns an already published base for this image after checking that it describes the image and that its
 * compact object is in storage: re-stamped when present, rebuilt and re-uploaded when it is missing.
 */
async function reusePublishedBase(
	store: SnapshotObjectStore,
	existing: BlockdiffImageBaseRef,
	image: {
		readonly source: BaseImageSource;
		readonly rawSha256: string;
		readonly imageBytes: number;
		readonly format: WorktreeImageFormat;
	},
	workDir: string,
	signal: AbortSignal | undefined,
	/** Checks the image is unchanged right before it is packed again and right before that pack is uploaded. */
	assertUnchanged?: () => Promise<void>,
): Promise<BlockdiffImageBaseRef> {
	const key = baseMetadataObjectKey(existing.baseId);
	if (
		existing.rawSha256 !== image.rawSha256 ||
		existing.imageFormat !== image.format ||
		existing.imageBytes !== image.imageBytes
	) {
		throw corruptBase(
			`Prepared base metadata "${key}" describes a ${existing.imageBytes}-byte ${existing.imageFormat} image ` +
				`${existing.rawSha256}, not this ${image.imageBytes}-byte ${image.format} image ${image.rawSha256}.`,
		);
	}
	if (await store.touch(existing.compactKey, { expectedSha256: existing.compactSha256, signal })) {
		return existing;
	}
	await assertUnchanged?.();
	const rebuilt = await buildCompactBaseBlob(
		image.source,
		workDir,
		existing.compactEncoding === "bdiff+zstd" ? "zstd" : "none",
		signal,
	);
	await assertUnchanged?.();
	if (rebuilt.compactKey !== existing.compactKey) {
		throw new SnapshotError({
			code: "base-unavailable",
			message:
				`Prepared base "${existing.baseId}" names base image object "${existing.compactKey}", which is missing from ` +
				`snapshot storage, and this machine rebuilds it as "${rebuilt.compactKey}". Delete "${key}" from snapshot ` +
				"storage and prepare the base again.",
			retryable: false,
		});
	}
	await uploadCompactBaseObject(store, rebuilt, signal);
	return existing;
}
