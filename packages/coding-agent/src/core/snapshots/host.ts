/**
 * Base operations for a host whose privileged mount helper keeps worktree images (`snapshots.mountHelper`):
 * - `checkpointSnapshotBase`: the helper clones a builder's created image and keeps the clone under a handle;
 * - `publishSnapshotBaseFromHandle`: the helper hands that clone over again as a read-only descriptor, and Atomic
 *   publishes it as a prepared base read only through the descriptor;
 * - `releaseSnapshotBaseCheckpoint`: the helper deletes the clone;
 * - `fetchSnapshotBase`: downloads a prepared base only when it is exactly the base the host expects, and writes the
 *   verified image read-only where the host's helper adopts it.
 */

import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
	chmod,
	copyFile,
	type FileHandle,
	link,
	lstat,
	mkdir,
	mkdtemp,
	open,
	realpath,
	rm,
	stat,
	statfs,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	openSnapshotObjectStore,
	type ResolvedSnapshotStorageConfig,
	type SnapshotObjectStore,
	snapshotStorageError,
	toOpenSnapshotBaseStoreOptions,
	toOpenSnapshotObjectStoreOptions,
} from "../snapshot-storage/index.js";
import {
	ensureLocalBaseImage,
	loadBaseRefFromStore,
	type PublishedSnapshotBase,
	publishSnapshotBaseFromDescriptor,
	storeBaseCacheDir,
} from "./base-image.js";
import { reassembleBdiffFromChunks } from "./bdiff-chunks.js";
import {
	assertHeadMatchesManifest,
	assertHistoryRecordMatchesManifest,
	assertMountPointEmptyBeforeFreshMount,
	assertValidChainHead,
	assertWorktreeImagePathOption,
	extractChainHistory,
	loadImageManifest,
	manifestLayers,
	resolveChainKey,
	resolveEffectiveSnapshotConfig,
} from "./capture.js";
import { sha256FdStreaming } from "./compression.js";
import { assertExpectedSnapshotBase, assertGenerationOption, assertMountHelperRecord } from "./host-guards.js";
import { readListingBeforeMount, recordsListing } from "./image-listing.js";
import {
	assertImageHostRoom,
	assertMountHelperTarget,
	assignWorktreeImageIdentity,
	checkpointMountHelperImage,
	closeMountHelperDescriptor,
	completeWindowsMountCwdRestore,
	defaultMountHelperImagePath,
	deferWindowsMountCwdRestore,
	detachMountHelperImage,
	getWindowsMountReceipt,
	imageExtensionForFormat,
	isBuiltInWindowsController,
	isMountHelperRefusal,
	type MountHelperCheckpoint,
	mountHelperFoldersOf,
	mountHelperImageId,
	openMountHelperCheckpoint,
	platformImageFormat,
	prepareMountFolder,
	readBackingFileStamp,
	releaseMountHelperCheckpoint,
	resolveMountController,
} from "./image-platform.js";
import {
	clearPendingSaveMarker,
	diskStateDir,
	listingMarkerFields,
	mountHelperSocketAsReached,
	readChainMarker,
	readDiskAttachment,
	readRestoreMarker,
	registerMountBinding,
	removeCheckpointBinding,
	removeDiskAttachment,
	resolveWorktreeStateDir,
	tempOwnerName,
	writeChainMarker,
} from "./markers.js";
import { ensurePrivateStateFolder, shellWord } from "./private-state.js";
import { applyLayersToStagedImage, findGenerationRecord, notFoundOnEmptyChain } from "./restore.js";
import {
	lockRestoreSlot,
	lockWorktree,
	lockWorktreeIfSetUp,
	publishNewFile,
	type RestoreSlotLock,
} from "./restore-slot.js";
import { readSecretScanValues } from "./secret-scan.js";
import {
	type BlockdiffImageBaseRef,
	type ExpectedSnapshotBase,
	SnapshotError,
	type SnapshotMountController,
	type SnapshotSdkOptions,
	toSnapshotError,
} from "./types.js";
import {
	reclaimOrRefuseWindowsAttachedChainImage,
	verifyAndCleanWindowsAttachedAccessPaths,
	type WindowsMountRollbackOutcome,
} from "./windows-leftover-reclaim.js";
import { type RecordedListing, readClock, readListingToRecord } from "./worktree-changes.js";

/** Options every host base operation takes: the snapshot settings layers it resolves its configuration from. */
export interface SnapshotHostOptions {
	readonly snapshots?: SnapshotSdkOptions;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}

/** As `SnapshotHostOptions`, with the command-line flags `atomic snapshots` passes as their own settings layer. */
export interface InternalSnapshotHostOptions extends SnapshotHostOptions {
	/** Settings from command-line flags, read even when `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` leaves out the SDK layer. */
	readonly cli?: SnapshotSdkOptions;
}

async function hostConfig(options: InternalSnapshotHostOptions): Promise<ResolvedSnapshotStorageConfig> {
	return resolveEffectiveSnapshotConfig({
		cwd: process.cwd(),
		agentDir: options.agentDir,
		env: options.env,
		cli: options.cli,
		sdk: options.snapshots,
		requireStorageWhenEnabled: false,
	});
}

function requireMountHelper(config: ResolvedSnapshotStorageConfig): string {
	if (!config.mountHelper) {
		throw new SnapshotError({
			code: "invalid-setting",
			message:
				"This needs the host's mount helper. Pass --mount-helper <socket> or set snapshots.mountHelper (ATOMIC_SNAPSHOTS_MOUNT_HELPER).",
			retryable: false,
		});
	}
	return config.mountHelper;
}

/** Opens the store prepared bases live in: `snapshots.baseStorage` when set, else `snapshots.storage`. */
async function openBaseStore(
	config: ResolvedSnapshotStorageConfig,
	env: NodeJS.ProcessEnv | undefined,
): Promise<SnapshotObjectStore> {
	const baseStoreOpts = toOpenSnapshotBaseStoreOptions(config, env);
	if (!baseStoreOpts && !config.storage) throw toSnapshotError(snapshotStorageError(config));
	return openSnapshotObjectStore(baseStoreOpts ?? toOpenSnapshotObjectStoreOptions(config, env));
}

/** What the helper said about a clone it keeps; the descriptor it came with is already closed. */
export type SnapshotBaseCheckpoint = Omit<MountHelperCheckpoint, "fd" | "clonePath">;

/**
 * Asks the mount helper to clone the builder's created image `imagePath` (`<mountHelperImageDir>/<imageId>.img`) and
 * keep the clone. Closes the descriptor that comes with the answer at once and returns the helper's handle and
 * attestation; the clone stays with the helper until `releaseSnapshotBaseCheckpoint`.
 *
 * @example
 * ```ts
 * const snapshots = { mountHelper: "/run/pool/helper.sock", mountHelperImageDir: "/srv/pool/images" };
 * const { handle, attestation } = await checkpointSnapshotBase({ imagePath: "/srv/pool/images/base-1.img", snapshots });
 * ```
 */
export async function checkpointSnapshotBase(
	options: InternalSnapshotHostOptions & { readonly imagePath: string },
): Promise<SnapshotBaseCheckpoint> {
	const config = await hostConfig(options);
	const socketPath = requireMountHelper(config);
	const ckpt = await checkpointMountHelperImage(
		socketPath,
		mountHelperFoldersOf(config),
		options.imagePath,
		options.signal,
	);
	closeMountHelperDescriptor(ckpt.fd);
	return {
		...(ckpt.handle !== undefined ? { handle: ckpt.handle } : {}),
		...(ckpt.attestation !== undefined ? { attestation: ckpt.attestation } : {}),
		...(ckpt.position !== undefined ? { position: ckpt.position } : {}),
	};
}

/**
 * Publishes, as a prepared base, the clone the mount helper keeps under `handle`. The helper sends the clone's
 * read-only descriptor again (`open`); Atomic reads the image only through it, closes it, and leaves the clone with
 * the helper (release it with `releaseSnapshotBaseCheckpoint`). Returns the content-derived base ID and its integrity
 * evidence once the compact object and `bases/<baseId>.json` are stored.
 *
 * With `scanSecretsFile` (JSON `{"values": ["..."]}`, mode 0600, owned by the caller), the file is read before anything
 * else, and every byte of the image is read through the descriptor before anything is stored: a listed value refuses
 * with `secret-in-diff`, and nothing is published or recorded. A file that can't be used refuses with
 * `invalid-setting` before the store or the helper is asked anything.
 *
 * @example
 * ```ts
 * const { base, reused } = await publishSnapshotBaseFromHandle({
 *   handle,
 *   repoUrl: "https://github.com/OWNER/REPO.git",
 *   snapshots: { mountHelper: "/run/pool/helper.sock", storage: "az://ACCOUNT/bases", credentialFile: "/run/sas.json" },
 * });
 * console.log(base.baseId, base.rawSha256, base.compactSha256, reused);
 * ```
 */
export async function publishSnapshotBaseFromHandle(
	options: InternalSnapshotHostOptions & {
		readonly handle: unknown;
		readonly envHash?: string;
		readonly repoUrl?: string;
		readonly head?: string;
		readonly blueprintHash?: string;
		/** Folder for scratch files while the compact object is built (default: the base cache folder). */
		readonly tempDir?: string;
		/** A file listing values that must never be published: JSON `{"values": ["..."]}`, mode 0600, owned by you. */
		readonly scanSecretsFile?: string;
	},
): Promise<PublishedSnapshotBase> {
	const secretValues =
		options.scanSecretsFile !== undefined
			? await readSecretScanValues(options.scanSecretsFile, "publish")
			: undefined;
	const config = await hostConfig(options);
	const socketPath = requireMountHelper(config);
	const store = await openBaseStore(config, options.env);
	try {
		await store.head("bases/.atomic-preflight", { signal: options.signal });
		const opened = await openMountHelperCheckpoint(socketPath, options.handle, options.signal).catch(
			(error: unknown) => {
				if (!(error instanceof SnapshotError) || error.code !== "not-mounted") throw error;
				throw new SnapshotError({
					code: "not-mounted",
					message:
						`The mount helper no longer keeps a copy under handle ${JSON.stringify(options.handle)}: it was released, or the helper let it go. ` +
						"Keep a new copy with `atomic snapshots host checkpoint --image IMAGE_PATH`, then publish the handle it prints. " +
						`The helper said: ${error.message}`,
					retryable: false,
					...(error.helperCode !== undefined ? { helperCode: error.helperCode } : {}),
					cause: error,
				});
			},
		);
		try {
			if (opened.fd === undefined) {
				throw new SnapshotError({
					code: "io",
					message: `Mount helper "${socketPath}" answered open without a file descriptor, so the base can't be read without reopening a path.`,
					retryable: false,
				});
			}
			return await publishSnapshotBaseFromDescriptor(store, {
				fd: opened.fd,
				tempDir: options.tempDir ?? join(config.baseCacheDir, ".tmp"),
				compression: config.compression,
				format: platformImageFormat(),
				...(options.envHash !== undefined ? { envHash: options.envHash } : {}),
				...(options.repoUrl !== undefined ? { repoUrl: options.repoUrl } : {}),
				...(options.head !== undefined ? { head: options.head } : {}),
				...(options.blueprintHash !== undefined ? { blueprintHash: options.blueprintHash } : {}),
				...(secretValues !== undefined ? { secretValues } : {}),
				...(options.signal !== undefined ? { signal: options.signal } : {}),
			});
		} finally {
			closeMountHelperDescriptor(opened.fd);
		}
	} finally {
		await store.close();
	}
}

/**
 * Asks the mount helper to delete the clone it keeps under `handle`. A handle it no longer knows counts as released.
 *
 * @example
 * ```ts
 * const { alreadyReleased } = await releaseSnapshotBaseCheckpoint({ handle, snapshots: { mountHelper: "/run/pool/helper.sock" } });
 * ```
 */
export async function releaseSnapshotBaseCheckpoint(
	options: InternalSnapshotHostOptions & { readonly handle: unknown },
): Promise<{ readonly released: true; readonly alreadyReleased: boolean }> {
	const config = await hostConfig(options);
	const socketPath = requireMountHelper(config);
	const { alreadyReleased } = await releaseMountHelperCheckpoint(socketPath, options.handle, options.signal);
	return { released: true, alreadyReleased };
}

/**
 * Asks the mount helper to detach the image `imagePath` (`<mountHelperImageDir>/<imageId>.img`), for example to clean
 * up after a host run that was killed. A virtual machine's disk that a restore here attached (`--attach-disk`) is
 * detached with the token the helper gave for that attach, kept in Atomic's record of the disk, and only through the
 * helper that gave it; the record goes once the helper has let the disk go. `alreadyDetached` is true when the helper
 * had nothing attached for it, so running it again is safe.
 */
export async function detachSnapshotImage(
	options: InternalSnapshotHostOptions & { readonly imagePath: string },
): Promise<{ readonly detached: true; readonly alreadyDetached: boolean }> {
	const config = await hostConfig(options);
	const socketPath = requireMountHelper(config);
	const folders = mountHelperFoldersOf(config);
	const imageId = mountHelperImageId(options.imagePath, folders);
	const stateDir = diskStateDir(config.imageDir, imageId);
	// The disk's lock, which a restore holds while it attaches the disk and keeps its token: the record read here is the
	// one deleted after the detach, never a later restore's.
	const lock = await lockWorktreeIfSetUp(options.imagePath, stateDir, "detach");
	try {
		// The socket as Atomic's records spell it, so the helper checked against the record is the one asked. Without the
		// lock (no restore has set the disk up here), no record is read, even one a first restore writes meanwhile.
		return await detachDisk(
			mountHelperSocketAsReached(socketPath),
			folders,
			imageId,
			lock !== undefined ? stateDir : undefined,
			options,
		);
	} finally {
		await lock?.release();
	}
}

async function detachDisk(
	socketPath: string,
	folders: ReturnType<typeof mountHelperFoldersOf>,
	imageId: string,
	lockedStateDir: string | undefined,
	options: InternalSnapshotHostOptions & { readonly imagePath: string },
): Promise<{ readonly detached: true; readonly alreadyDetached: boolean }> {
	const record = lockedStateDir !== undefined ? await readDiskAttachment(lockedStateDir) : undefined;
	if (record !== undefined && record.imageId !== imageId) {
		// A record copied or moved from another disk's folder holds that disk's token: it is never sent for this one.
		throw new SnapshotError({
			code: "corrupt",
			message: `Atomic's record of the disk "${options.imagePath}" names the image ID "${record.imageId}", not "${imageId}", so Atomic sends no token for it.`,
			retryable: false,
		});
	}
	if (record !== undefined && record.mountHelper.socket !== socketPath) {
		// The token is the helper's that gave it: it is never sent to another one.
		throw new SnapshotError({
			code: "invalid-setting",
			message:
				`Atomic attached "${options.imagePath}" as a virtual machine's disk through the mount helper at "${record.mountHelper.socket}", ` +
				`and only that helper can detach it. Run the detach with --mount-helper ${shellWord(record.mountHelper.socket)}.`,
			retryable: false,
		});
	}
	let alreadyDetached: boolean;
	try {
		({ alreadyDetached } = await detachMountHelperImage(
			socketPath,
			folders,
			options.imagePath,
			options.signal,
			record?.attachment,
		));
	} catch (error) {
		if (record === undefined && error instanceof SnapshotError && error.helperCode === "other-owner") {
			throw new SnapshotError({
				code: error.code,
				helperCode: error.helperCode,
				message:
					`The mount helper detaches "${options.imagePath}" only with the token of the attach that holds it (other-owner), and ` +
					`Atomic holds no record of attaching it here, so it has no token to send. The helper keeps the disk until it is ` +
					`detached with that token, or released on the helper itself.`,
				retryable: false,
				cause: error,
			});
		}
		throw error;
	}
	if (record !== undefined && lockedStateDir !== undefined) await removeDiskAttachment(lockedStateDir);
	return { detached: true, alreadyDetached };
}

/**
 * Downloads the prepared base `expected.baseId` from base storage only when `bases/<baseId>.json` names exactly the
 * expected evidence, verifies the compact object and then the whole image against `rawSha256`, and writes the image
 * read-only (`0444`) at `output`, never over an existing file. Linux only: `output`'s folder and every folder above it
 * must be ones only this user or root can change, on ext4, XFS, btrfs or tmpfs (else `invalid-setting`).
 *
 * @example
 * ```ts
 * const fetched = await fetchSnapshotBase({
 *   expected: { baseId: "base-0123456789abcdef0123456789abcdef", rawSha256: RAW_SHA256, compactSha256: COMPACT_SHA256 },
 *   output: "/srv/pool/images/base-1.img",
 *   snapshots: { storage: "az://ACCOUNT/bases", credentialFile: "/run/sas.json" },
 * });
 * console.log(fetched.path, fetched.alreadyPresent);
 * ```
 */
export async function fetchSnapshotBase(
	options: InternalSnapshotHostOptions & { readonly expected: ExpectedSnapshotBase; readonly output: string },
): Promise<{
	readonly base: BlockdiffImageBaseRef;
	readonly path: string;
	readonly cacheHit: boolean;
	/**
	 * True when `output` already held exactly this base, read-only, and was left untouched: found at the start, or placed
	 * there by another fetch of this base while this one ran.
	 */
	readonly alreadyPresent: boolean;
}> {
	const config = await hostConfig(options);
	const output = resolve(options.output);
	refuseOutputInBaseCache(output, resolve(config.baseCacheDir));
	const store = await openBaseStore(config, options.env);
	try {
		const base = await loadBaseRefFromStore(store, options.expected.baseId, options.signal);
		assertExpectedSnapshotBase(base, options.expected, `bases/${options.expected.baseId}.json`);
		const localFormat = platformImageFormat();
		if (base.os !== process.platform || base.imageFormat !== localFormat) {
			throw new SnapshotError({
				code: "os-mismatch",
				message: `Prepared base "${base.baseId}" is for ${base.os} (${base.imageFormat}) and cannot be used on ${process.platform} (${localFormat}).`,
				retryable: false,
			});
		}
		const uid = linuxUserOrRefuse(output);
		const cacheDir = await resolveBaseCacheDir(config.baseCacheDir);
		// Nothing is made before the output is known not to lead into the cache; then the cache's own folders are made
		// and checked before the output's, so the cache never follows a folder someone else made in its place.
		const plan = await planOutputPath(output, cacheDir.path, uid);
		// An exact copy already in place needs no cache: it is checked, and kept, before the cache is touched.
		if (plan.missing.length === 0) {
			const there = join(plan.real, plan.name);
			if (await holdsExactReadOnlyBase(there, base, options.signal)) {
				return { base, path: there, cacheHit: true, alreadyPresent: true };
			}
		}
		refuseBaseCacheInOutput(join(plan.real, ...plan.missing, plan.name), cacheDir.path);
		await makeOwnerOnlyBaseCache(cacheDir, store, uid);
		const placed = await makeOutputFolders(plan, uid);
		const ensured = await ensureLocalBaseImage(store, base, {
			baseCacheDir: cacheDir.path,
			verifyBase: true,
			fromBaseRecord: true,
			...(options.signal !== undefined ? { signal: options.signal } : {}),
		});
		const written = await writeVerifiedReadOnlyCopy(ensured.filePath, placed, base, options.signal);
		return { base, path: placed, cacheHit: ensured.cacheHit, alreadyPresent: written === "found" };
	} finally {
		await store.close();
	}
}

/** The base cache folder as it really is: the part that exists, with its links resolved, and the rest of its path. */
interface ResolvedBaseCacheDir {
	readonly path: string;
	readonly existing: string;
	readonly missing: readonly string[];
}

/** Resolves the base cache folder as far as it exists, refusing a link on the way to something that doesn't exist. */
async function resolveBaseCacheDir(baseCacheDir: string): Promise<ResolvedBaseCacheDir> {
	const missing: string[] = [];
	for (let at = resolve(baseCacheDir); ; at = dirname(at)) {
		try {
			const existing = await realpath(at);
			return { path: join(existing, ...missing), existing, missing };
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if ((code !== "ENOENT" && code !== "ENOTDIR") || dirname(at) === at) throw error;
			if (await isLink(at)) {
				throw new SnapshotError({
					code: "invalid-setting",
					message:
						`The base cache folder "${baseCacheDir}" leads through "${at}", a link that doesn't lead to an existing ` +
						`folder, so Atomic can't tell whether an output is in the base cache. Point "${at}" at an existing ` +
						"folder, or set snapshots.baseCacheDir to a folder that exists.",
					retryable: false,
				});
			}
			missing.unshift(basename(at));
		}
	}
}

/**
 * Makes sure everything the base cache writes stays inside its folder and that no one but this user or root can change
 * where that is. The part of the folder that exists and each folder above it must let no one else rename entries in
 * them, on a file system whose modes show every grant. Each missing folder of its path, and the folders Atomic makes in
 * the cache itself (one per storage, and `.tmp`), are then made here one at a time and checked once they're there: not
 * a link, and changeable by no one else. A folder someone else made at one of those names first is refused, not used.
 */
async function makeOwnerOnlyBaseCache(
	cacheDir: ResolvedBaseCacheDir,
	store: SnapshotObjectStore,
	uid: number,
): Promise<void> {
	const refuse = cachingIn(cacheDir.path);
	for (let current = cacheDir.existing; ; current = dirname(current)) {
		assertOnlyOwnerRenamesIn(current, await lstat(current), uid, refuse);
		await assertModeOnlyFileSystem(current, refuse);
		if (dirname(current) === current) break;
	}
	const folders: string[] = [];
	let folder = cacheDir.existing;
	for (const name of cacheDir.missing) {
		folder = join(folder, name);
		folders.push(folder);
	}
	// These two hold the cache's files themselves, which are then opened by name: no one else may even add a name to
	// them, sticky bit or not.
	const holdingFiles = [storeBaseCacheDir(cacheDir.path, store), join(cacheDir.path, ".tmp")];
	folders.push(...holdingFiles);
	for (const made of folders) {
		await mkdir(made, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "EEXIST") throw error;
		});
		const st = await lstat(made);
		if (st.isSymbolicLink()) {
			throw new SnapshotError({
				code: "invalid-setting",
				message:
					`"${made}" in the base cache folder "${cacheDir.path}" is a link. Atomic makes the folders in the base ` +
					"cache itself and doesn't follow a link among them, so it can't tell where the cache would write. " +
					"Remove the link; Atomic makes the folder again when it needs it.",
				retryable: false,
			});
		}
		assertOnlyOwnerRenamesIn(made, st, uid, refuse);
		if (holdingFiles.includes(made) && (st.mode & 0o022) !== 0) {
			throw refuse(`Other users can add files to "${made}" (its group or others can write to it)`, made);
		}
		await assertModeOnlyFileSystem(made, refuse);
	}
}

/** Refuses a base cache folder on a file system whose permissions a folder's mode may not show. */
async function assertModeOnlyFileSystem(folder: string, refuse: FolderRefusal): Promise<void> {
	const fileSystem = (await statfs(folder)).type;
	if (!MODE_ONLY_FILE_SYSTEMS.has(fileSystem)) {
		throw refuse(
			`"${folder}" is on a file system (type 0x${fileSystem.toString(16)}) whose permissions its mode may not show; ` +
				`Atomic keeps a base cache it vouches for only on ${[...MODE_ONLY_FILE_SYSTEMS.values()].join(", ")}`,
		);
	}
}

/** Whether `path` is a link. Only a path that can't be there (`ENOENT`, `ENOTDIR`) counts as no link; any other error is thrown. */
async function isLink(path: string): Promise<boolean> {
	return lstat(path).then(
		(st) => st.isSymbolicLink(),
		(error: NodeJS.ErrnoException) =>
			error.code === "ENOENT" || error.code === "ENOTDIR" ? false : Promise.reject(error),
	);
}

/**
 * Refuses an output in the base cache folder. Atomic writes and replaces its own copies of bases there, so it couldn't
 * vouch that a base it placed there is the file it checked, or that it wrote over nothing.
 */
function refuseOutputInBaseCache(output: string, baseCacheDir: string): void {
	if (!isInFolder(output, baseCacheDir)) return;
	throw new SnapshotError({
		code: "invalid-setting",
		message:
			`"${output}" is in the base cache folder "${baseCacheDir}", where Atomic keeps and replaces its own copies of ` +
			"bases, so Atomic won't place a fetched base there. Choose an output outside it.",
		retryable: false,
	});
}

/**
 * Refuses a base cache folder inside the output. Making the cache would make the output a folder, so the fetch would
 * then refuse its own folder at the output as something it never overwrites.
 */
function refuseBaseCacheInOutput(output: string, baseCacheDir: string): void {
	if (!isInFolder(baseCacheDir, output)) return;
	throw new SnapshotError({
		code: "invalid-setting",
		message:
			`The base cache folder "${baseCacheDir}" is in "${output}", where Atomic would place the fetched base, so Atomic ` +
			`won't make the base cache there. Set snapshots.baseCacheDir to a folder outside "${output}", or choose an ` +
			"output that doesn't hold the base cache folder.",
		retryable: false,
	});
}

/** Whether `path` is `folder` or inside it, by their spelling. */
function isInFolder(path: string, folder: string): boolean {
	const inside = relative(folder, path);
	return !(inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside));
}

function notThisBase(output: string, base: Pick<BlockdiffImageBaseRef, "baseId">): SnapshotError {
	return new SnapshotError({
		code: "path-collision",
		message: `"${output}" already exists and is not a read-only copy of base "${base.baseId}"; Atomic never overwrites it.`,
		retryable: false,
	});
}

/** The refusal for something at `output` that Atomic can't open to check: a file it may not read, or a link. */
function unreadableOutput(output: string, base: Pick<BlockdiffImageBaseRef, "baseId">): SnapshotError {
	return new SnapshotError({
		code: "path-collision",
		message:
			`"${output}" already exists, and Atomic can't read it to check whether it's a read-only copy of base ` +
			`"${base.baseId}"; Atomic never overwrites it. Move it away, or choose another output path.`,
		retryable: false,
	});
}

function unsafeFetchFolder(
	folder: string,
	reason: string,
	fix = "Use a folder that only you (or root) can change",
): SnapshotError {
	return new SnapshotError({
		code: "invalid-setting",
		message: `${reason}, so Atomic can't place a fetched base in "${folder}" and vouch for it. ${fix}.`,
		retryable: false,
	});
}

/**
 * Linux file systems, by `statfs` type, on which a folder's mode shows every right to change it. A network file system
 * such as NFSv4 or SMB can grant rights its ACLs hold and the mode doesn't show, and overlayfs can serve a folder from a
 * lower file system this check doesn't see, so a folder elsewhere can't be vouched for.
 */
const MODE_ONLY_FILE_SYSTEMS: ReadonlyMap<number, string> = new Map([
	[0xef53, "ext2, ext3 or ext4"],
	[0x58465342, "XFS"],
	[0x9123683e, "btrfs"],
	[0x01021994, "tmpfs"],
]);

/**
 * Refuses a folder whose entries a principal other than this user or root could rename, naming the fix: a folder of
 * another user, or one its group or others can write without the sticky bit (anyone in its group may be another user;
 * the sticky bit stops renames of entries others don't own).
 */
function assertOnlyOwnerRenamesIn(
	folder: string,
	st: { readonly uid: number; readonly mode: number; isDirectory(): boolean },
	uid: number,
	refuse: FolderRefusal,
): void {
	if (!st.isDirectory()) throw refuse(`"${folder}" is not a folder`);
	if (st.uid !== uid && st.uid !== 0) throw refuse(`"${folder}" belongs to another user, who can rename files in it`);
	if ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0) {
		throw refuse(`Other users can rename files in "${folder}" (its group or others can write to it)`, folder);
	}
}

/** Builds the refusal for a folder Atomic can't vouch for; `writable` names a folder `chmod go-w` would fix. */
type FolderRefusal = (reason: string, writable?: string) => SnapshotError;

/** The refusals for a folder on the way to the output. */
function placingIn(placedIn: string): FolderRefusal {
	return (reason, writable) =>
		writable === undefined
			? unsafeFetchFolder(placedIn, reason)
			: unsafeFetchFolder(
					placedIn,
					reason,
					`Run \`chmod go-w -- ${shellWord(writable)}\` or use a folder that only you (or root) can change`,
				);
}

/** The refusals for a folder of the base cache, or one above it. */
function cachingIn(baseCacheDir: string): FolderRefusal {
	return (reason, writable) =>
		new SnapshotError({
			code: "invalid-setting",
			message:
				`${reason}, so Atomic can't vouch for what it writes in the base cache folder "${baseCacheDir}". ` +
				(writable === undefined
					? "Use a base cache folder that only you (or root) can change."
					: `Run \`chmod go-w -- ${shellWord(writable)}\` or use a base cache folder that only you (or root) can change.`),
			retryable: false,
		});
}

/**
 * This user's ID, on Linux. Elsewhere refuses: macOS ACLs and Windows ACLs can grant renames that a folder's mode
 * doesn't show, so Atomic can't vouch for a folder there.
 */
function linuxUserOrRefuse(output: string): number {
	const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
	// On Linux a folder's mode shows every grant (a POSIX ACL's mask shows in the group bits).
	if (process.platform !== "linux" || uid === undefined) {
		throw unsafeFetchFolder(
			dirname(output),
			"Atomic checks who may change a folder only on Linux, where its mode shows every grant",
		);
	}
	return uid;
}

/** Where a fetched base goes: the real folder that exists, the folders still to make in it, and the file's name. */
interface OutputPlan {
	readonly real: string;
	readonly missing: readonly string[];
	readonly name: string;
}

/**
 * Plans where a fetched base is placed: `output`'s folder as it really is, with links resolved, once that folder and
 * each folder above it are known to let no one but this user or root rename entries in them. Refuses, before anything
 * is made, an output that leads into the base cache at `baseCacheDir` (as `resolveBaseCacheDir` resolved it).
 */
async function planOutputPath(output: string, baseCacheDir: string, uid: number): Promise<OutputPlan> {
	const missing: string[] = [];
	let existing = dirname(output);
	let real: string | undefined;
	while (real === undefined) {
		try {
			real = await realpath(existing);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			// A file where a folder of the path should be is refused the way an output inside that file is.
			if (code === "ENOTDIR") throw (await notAFolderOnTheWay(existing, dirname(output))) ?? error;
			if (code !== "ENOENT" || dirname(existing) === existing) throw error;
			missing.unshift(basename(existing));
			existing = dirname(existing);
		}
	}
	refuseOutputInBaseCache(join(real, ...missing, basename(output)), baseCacheDir);
	for (let current = real; ; current = dirname(current)) {
		assertOnlyOwnerRenamesIn(current, await lstat(current), uid, placingIn(real));
		const fileSystem = (await statfs(current)).type;
		if (!MODE_ONLY_FILE_SYSTEMS.has(fileSystem)) {
			throw unsafeFetchFolder(
				real,
				`"${current}" is on a file system (type 0x${fileSystem.toString(16)}) whose permissions its mode may not show; ` +
					`Atomic places a fetched base only on ${[...MODE_ONLY_FILE_SYSTEMS.values()].join(", ")}`,
			);
		}
		if (dirname(current) === current) break;
	}
	return { real, missing, name: basename(output) };
}

/**
 * Makes the planned output's missing folders one at a time, each inside a folder that passed the check, and checks each
 * in turn. Every later step uses the path returned here, so no link along the given spelling can redirect it.
 */
async function makeOutputFolders(plan: OutputPlan, uid: number): Promise<string> {
	let folder = plan.real;
	for (const name of plan.missing) {
		folder = join(folder, name);
		await mkdir(folder, { mode: 0o755 }).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "EEXIST") throw error;
		});
		assertOnlyOwnerRenamesIn(folder, await lstat(folder), uid, placingIn(folder));
		const fileSystem = (await statfs(folder)).type;
		if (!MODE_ONLY_FILE_SYSTEMS.has(fileSystem)) {
			throw unsafeFetchFolder(
				folder,
				`"${folder}" is on a file system (type 0x${fileSystem.toString(16)}) whose permissions its mode may not show; ` +
					`Atomic places a fetched base only on ${[...MODE_ONLY_FILE_SYSTEMS.values()].join(", ")}`,
			);
		}
	}
	return join(folder, plan.name);
}

/**
 * The refusal for a path one of whose parts is a file, not a folder: names the nearest such part above `path`, or
 * `undefined` when there is none to name (then the error that led here is the one to report).
 */
async function notAFolderOnTheWay(path: string, placedIn: string): Promise<SnapshotError | undefined> {
	for (let above = dirname(path); ; above = dirname(above)) {
		const st = await stat(above).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOTDIR" || error.code === "ENOENT") return undefined;
			throw error;
		});
		if (st !== undefined)
			return st.isDirectory() ? undefined : unsafeFetchFolder(placedIn, `"${above}" is not a folder`);
		if (dirname(above) === above) return undefined;
	}
}

/** Refuses unless `path` still names the file Atomic checked: the same device and inode, not a link to it. */
async function assertStillNames(
	path: string,
	checked: { readonly dev: bigint; readonly ino: bigint },
	base: Pick<BlockdiffImageBaseRef, "baseId">,
): Promise<void> {
	const named = await lstat(path, { bigint: true }).catch(() => undefined);
	if (named === undefined || named.dev !== checked.dev || named.ino !== checked.ino) throw replacedOutput(path, base);
}

function replacedOutput(path: string, base: Pick<BlockdiffImageBaseRef, "baseId">): SnapshotError {
	return new SnapshotError({
		code: "path-collision",
		message: `"${path}" was replaced while base "${base.baseId}" was checked or written there, so Atomic doesn't vouch for it.`,
		retryable: false,
	});
}

/**
 * Whether `output` already is this base: a regular file of this user or root that nobody can write, of the base's size
 * and SHA-256, checked
 * through one descriptor opened without following a link, and still the file `output` names afterwards. Anything
 * else at that path is refused, never replaced.
 */
async function holdsExactReadOnlyBase(
	output: string,
	base: Pick<BlockdiffImageBaseRef, "baseId" | "rawSha256" | "imageBytes">,
	signal: AbortSignal | undefined,
): Promise<boolean> {
	let handle: FileHandle | undefined;
	try {
		handle = await open(output, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return false;
		// A link Atomic doesn't follow, or a socket (or a device with no driver) it can't open: something is there, and
		// it stays.
		if (code === "ELOOP" || code === "ENXIO") throw unreadableOutput(output, base);
		if (code === "EACCES" || code === "EPERM") {
			// Refused to open: either a file is there that Atomic may not read, or the folder doesn't let Atomic look in it,
			// and then nothing says whether anything is there at all.
			const there = await lstat(output).then(
				() => true,
				(lookError: NodeJS.ErrnoException) =>
					lookError.code === "EACCES" || lookError.code === "EPERM" ? undefined : Promise.reject(error),
			);
			if (there) throw unreadableOutput(output, base);
			throw unsafeFetchFolder(
				dirname(output),
				`Atomic may not look inside "${dirname(output)}" to see whether "${basename(output)}" is there`,
				`If you own it, give yourself search permission on it (\`chmod u+x -- ${shellWord(dirname(output))}\`); otherwise use a folder you can search`,
			);
		}
		throw error;
	}
	try {
		const st = await handle.stat({ bigint: true });
		const uid = typeof process.getuid === "function" ? BigInt(process.getuid()) : undefined;
		const exact =
			st.isFile() &&
			// Its owner could make it writable again, so only this user's or root's copy counts.
			(st.uid === uid || st.uid === 0n) &&
			(st.mode & 0o222n) === 0n &&
			Number.isSafeInteger(base.imageBytes) &&
			st.size === BigInt(base.imageBytes) &&
			(await sha256FdStreaming(handle.fd, signal)).sha256 === base.rawSha256;
		if (!exact) throw notThisBase(output, base);
		await assertStillNames(output, st, base);
		return true;
	} finally {
		await handle.close();
	}
}

/**
 * Copies `source` into a private folder beside `output` (in a folder only this user or root can change, see
 * `planOutputPath`), checks the copy's size and SHA-256 and makes it read-only through one descriptor, and
 * links that file into place without replacing anything. Returns `"placed"` once `output` names exactly the verified
 * file. When something was linked at `output` first (another fetch of the same base, most often), returns `"found"`
 * only if that is an exact read-only copy of the base, checked the way `holdsExactReadOnlyBase` checks it up front;
 * anything else there is refused and left as it is.
 */
async function writeVerifiedReadOnlyCopy(
	source: string,
	output: string,
	base: Pick<BlockdiffImageBaseRef, "baseId" | "rawSha256" | "imageBytes">,
	signal: AbortSignal | undefined,
): Promise<"placed" | "found"> {
	const staging = await mkdtemp(join(dirname(output), `.atomic-base-fetch-${process.pid}-`));
	const staged = join(staging, "base.img");
	try {
		await copyFile(source, staged, fsConstants.COPYFILE_FICLONE | fsConstants.COPYFILE_EXCL);
		const handle = await open(staged, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
		try {
			const st = await handle.stat({ bigint: true });
			const copied = await sha256FdStreaming(handle.fd, signal);
			if (!st.isFile() || copied.size !== base.imageBytes || copied.sha256 !== base.rawSha256) {
				throw new SnapshotError({
					code: "corrupt",
					message: `The copy of base "${base.baseId}" does not match its recorded SHA-256, so it was not written.`,
					retryable: true,
				});
			}
			await handle.chmod(0o444);
			try {
				await link(staged, output);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				// Linked there since the check up front: keep it if it is this base, and refuse anything else.
				if (await holdsExactReadOnlyBase(output, base, signal)) return "found";
				throw replacedOutput(output, base);
			}
			await assertStillNames(output, st, base);
			return "placed";
		} finally {
			await handle.close();
		}
	} finally {
		await rm(staging, { recursive: true, force: true }).catch(() => {});
	}
}

/** The options of the host fork command: a generation of another chain, as a new worktree at generation 0. */
export interface HostForkOptions extends InternalSnapshotHostOptions {
	/** The worktree folder to fork into: a helper slot `<slotDir>/<slot>.root`, or a folder Atomic mounts. */
	readonly into: string;
	readonly fromChain: string;
	readonly generation?: number;
	readonly snapshotId?: string;
	/**
	 * The store the source chain is read from, and nothing else: `--from-storage`, `--from-credential-file` and
	 * `--from-encryption-key-file`. None of the worktree's own settings reach it.
	 */
	readonly from: {
		readonly storage: string;
		readonly credentialFile?: string;
		readonly encryptionKeyFile?: string;
	};
	readonly imagePath?: string;
	readonly expect?: unknown;
	readonly expectGeneration?: number;
	readonly expectBase?: ExpectedSnapshotBase;
	readonly verifyBase?: boolean;
	readonly mountController?: SnapshotMountController;
}

export interface HostForkReport {
	/** The chain the worktree's next save publishes to, unless it names another. */
	readonly chain: string;
	/** Always 0: nothing was published, and the worktree's next save publishes generation 1. */
	readonly generation: 0;
	readonly baseId: string;
	readonly forkedFrom: { readonly chain: string; readonly generation: number; readonly snapshotId: string };
	readonly imagePath: string;
	readonly mountPoint: string;
	readonly ms: number;
}

/**
 * Forks generation `generation` (the head without it) of the chain `fromChain` in the store `from` into the worktree
 * `into`, as a new worktree at generation 0, without publishing or writing to any store. The worktree must be new:
 * nothing at its image path, nothing mounted at its folder, and no record of it here, so nothing a fork replaces is
 * ever lost. Its image is that generation's base with its layers applied, put at the image path only once whole and
 * checked, and attached against the host's record of generation 0 (`expect`). Atomic's record of the worktree, written
 * only once it is attached, is the one `host init` writes on that base: generation 0 of `chain`, nothing to stack on.
 * So the worktree's next save publishes generation 1 of the chain it names, holding the forked generation's files with
 * any edits since, diffed against the base.
 */
export async function hostForkSnapshot(options: HostForkOptions): Promise<HostForkReport> {
	const started = performance.now();
	const mountPoint = resolve(options.into);
	assertGenerationOption("expectGeneration", options.expectGeneration);
	if (options.expectGeneration !== undefined && options.expectGeneration !== 0) {
		throw new SnapshotError({
			code: "invalid-setting",
			message:
				"expectGeneration on a fork must be 0: the forked worktree starts at generation 0, before its chain has a head.",
			retryable: false,
		});
	}
	const config = await resolveEffectiveSnapshotConfig({
		cwd: mountPoint,
		agentDir: options.agentDir,
		env: options.env,
		cli: options.cli,
		sdk: options.snapshots,
		requireStorageWhenEnabled: false,
	});
	const explicitController = options.mountController ?? options.snapshots?.mountController;
	// The host's mount helper owns its slot folder: Atomic never makes, lists or resolves it.
	const usesMountHelper = explicitController === undefined && config.mountHelper !== undefined;
	// Atomic's own controller: only its images get the chain's disk identity and, on macOS and Windows, a listing read
	// from the image before the mount.
	const builtInController = explicitController === undefined && !config.mountHelper;
	if (options.imagePath !== undefined && !usesMountHelper) {
		await assertWorktreeImagePathOption(config.imageDir, options.imagePath, explicitController === undefined);
	}
	assertMountHelperRecord(options.expect, config.mountHelper);
	const baseStoreOpts = toOpenSnapshotBaseStoreOptions(config, options.env);
	if (!baseStoreOpts && !config.storage) throw toSnapshotError(snapshotStorageError(config));
	const chain = resolveChainKey({ config, mintIfMissing: true, surface: "cli" });
	const namedImagePath =
		options.imagePath ??
		(usesMountHelper ? defaultMountHelperImagePath(mountHelperFoldersOf(config), mountPoint) : undefined);
	if (usesMountHelper) {
		assertMountHelperTarget(mountHelperFoldersOf(config), {
			imagePath: namedImagePath,
			mountPoint,
			...(options.expect !== undefined ? { chain } : {}),
		});
	}
	const format = platformImageFormat();
	const controller = resolveMountController({
		mountController: explicitController,
		mountHelper: config.mountHelper,
		mountHelperImageDir: config.mountHelperImageDir,
		mountHelperSlotDir: config.mountHelperSlotDir,
	});
	// A fork writes to no store: a local folder store is bound only where its folder is already there.
	const baseStoreOptions = {
		...(baseStoreOpts ?? toOpenSnapshotObjectStoreOptions(config, options.env)),
		existingRootOnly: true,
	};

	// The source store is opened with exactly the options that name it.
	const sourceStore = await openSnapshotObjectStore({
		url: options.from.storage,
		existingRootOnly: true,
		...(options.from.credentialFile !== undefined
			? { credentialFile: resolve(process.cwd(), options.from.credentialFile) }
			: {}),
		...(options.from.encryptionKeyFile !== undefined
			? { encryption: { mode: "aes-256-gcm", keyFile: resolve(process.cwd(), options.from.encryptionKeyFile) } }
			: {}),
		...(options.env !== undefined ? { env: options.env } : {}),
	});
	let baseStore: SnapshotObjectStore | undefined;
	let worktreeLock: RestoreSlotLock | undefined;
	let slotLock: RestoreSlotLock | undefined;
	let tempDir: string | undefined;
	let stagedImagePath: string | undefined;
	try {
		// 1. The generation to fork, read and checked as `snapshots fork` reads it.
		const sourceHead = await sourceStore.getHead(options.fromChain, { signal: options.signal });
		if (!sourceHead) {
			if (options.generation !== undefined || options.snapshotId !== undefined) {
				throw notFoundOnEmptyChain(
					{ generation: options.generation, snapshotId: options.snapshotId },
					options.fromChain,
				);
			}
			throw new SnapshotError({
				code: "no-chain",
				message: `Chain "${options.fromChain}" has no snapshots in ${options.from.storage}, so there is nothing to fork. Check --from-chain and --from-storage.`,
				retryable: false,
			});
		}
		assertValidChainHead(sourceHead.head, options.fromChain);
		const headManifest = await loadImageManifest(
			sourceStore,
			sourceHead.head.snapshotId,
			sourceHead.head.manifestSha256,
			options.signal,
			{ chain: options.fromChain, generation: sourceHead.head.generation, isHead: true },
		);
		assertHeadMatchesManifest(options.fromChain, sourceHead.head, headManifest);
		const history = extractChainHistory(headManifest, sourceHead.head.generation, sourceHead.head.manifestSha256);
		const record =
			options.generation !== undefined || options.snapshotId !== undefined
				? findGenerationRecord(
						history,
						{ generation: options.generation, snapshotId: options.snapshotId },
						options.fromChain,
					)
				: history[history.length - 1]!;
		const manifest =
			record.snapshotId === headManifest.snapshotId
				? headManifest
				: await loadImageManifest(sourceStore, record.snapshotId, record.manifestSha256, options.signal, {
						chain: options.fromChain,
						generation: record.generation,
					});
		assertHistoryRecordMatchesManifest(options.fromChain, record, manifest);
		if (manifest.os !== process.platform || manifest.imageFormat !== format) {
			throw new SnapshotError({
				code: "os-mismatch",
				message: `Generation ${record.generation} of chain "${options.fromChain}" was saved on ${manifest.os} (${manifest.imageFormat}) and can't be forked on ${process.platform} (${format}).`,
				retryable: false,
			});
		}
		if (options.expectBase !== undefined) {
			assertExpectedSnapshotBase(
				manifest.base,
				options.expectBase,
				`the manifest of generation ${record.generation}`,
			);
		}
		// The whole stack, held to snapshots.maxDiffBytes before anything is downloaded or staged, as a restore holds it.
		const layers = manifestLayers(manifest);
		const layersDiffBytes = layers.reduce((sum, layer) => sum + layer.diffDataBytes, 0);
		const layersStoredBytes = layers.reduce((sum, layer) => sum + layer.storedBytes, 0);
		if (layersDiffBytes > config.maxDiffBytes || layersStoredBytes > config.maxDiffBytes) {
			throw new SnapshotError({
				code: "image-too-large",
				message: `Generation ${record.generation} of chain "${options.fromChain}" needs ${layersDiffBytes} diff bytes (${layersStoredBytes} stored), exceeding snapshots.maxDiffBytes (${config.maxDiffBytes} bytes, ${config.maxDiffBytesSource}); nothing was forked. Raise snapshots.maxDiffBytes to fork it.`,
				retryable: false,
			});
		}

		// 2. The worktree, under its lock from here to the end. It must be new: a fork never replaces anything.
		const { worktreeId, stateDir } = await resolveWorktreeStateDir(config.imageDir, mountPoint, config);
		worktreeLock = await lockWorktree(mountPoint, stateDir, "init");
		const imagePath = namedImagePath
			? resolve(namedImagePath)
			: join(stateDir, `worktree${imageExtensionForFormat(format)}`);
		// The image path too, as a restore locks it: another worktree may name the same --image.
		slotLock = await lockRestoreSlot(mountPoint, stateDir, imagePath, worktreeLock);
		const taken = (why: string) =>
			new SnapshotError({
				code: "chain-conflict",
				message: `${why}, so the fork changed nothing. Fork into a new worktree, or remove this one first.`,
				retryable: false,
			});
		if ((await readRestoreMarker(stateDir)) !== undefined) {
			throw taken(`An earlier restore into the worktree at ${mountPoint} isn't settled`);
		}
		if ((await readChainMarker(stateDir)) !== undefined) {
			throw taken(`Atomic already has a worktree at ${mountPoint}`);
		}
		if ((await lstat(imagePath).catch(() => undefined)) !== undefined) {
			throw taken(`"${imagePath}" already exists`);
		}
		if (typeof controller.isMounted === "function" && (await controller.isMounted(mountPoint))) {
			throw taken(`Something is mounted at ${mountPoint}`);
		}
		if (!usesMountHelper) {
			await assertMountPointEmptyBeforeFreshMount(mountPoint, { surface: "cli", withoutForce: true });
		}
		const isWindowsBuiltIn = isBuiltInWindowsController(controller) && format === "vhdx-ntfs";
		await ensurePrivateStateFolder(stateDir);
		await assertImageHostRoom(dirname(imagePath), manifest.imageBytes);

		// 3. The base, from the worktree's own base store, as its saves will read it: its record there must be the very
		// base the forked generation names, since the worktree's first save reads that record.
		baseStore = await openSnapshotObjectStore(baseStoreOptions);
		const storedBase = await loadBaseRefFromStore(baseStore, manifest.base.baseId, options.signal);
		// The same base image: its ID, format, size and raw bytes. Its stored compact copy may be encoded otherwise.
		if (
			storedBase.baseId !== manifest.base.baseId ||
			storedBase.imageFormat !== manifest.imageFormat ||
			storedBase.imageBytes !== manifest.base.imageBytes ||
			storedBase.rawSha256 !== manifest.base.rawSha256
		) {
			throw new SnapshotError({
				code: "wrong-base",
				message: `The worktree's base store holds another base under "${manifest.base.baseId}" than generation ${record.generation} of chain "${options.fromChain}" was saved on; nothing was forked.`,
				retryable: false,
			});
		}
		const ensuredBase = await ensureLocalBaseImage(baseStore, storedBase, {
			baseCacheDir: config.baseCacheDir,
			verifyBase: options.verifyBase,
			signal: options.signal,
			fromBaseRecord: true,
		});

		// 4. The forked generation's image: its layers, fetched and checked, applied to the base in a staged file.
		const tmpRoot = join(dirname(imagePath), ".atomic-restore-tmp");
		await mkdir(tmpRoot, { recursive: true, mode: 0o700 });
		tempDir = await mkdtemp(join(tmpRoot, `wake-${await tempOwnerName()}-`));
		const layerBdiffPaths: string[] = [];
		for (const [index, layer] of layers.entries()) {
			const outBdiffPath = join(tempDir, `layer-${index + 1}.bdiff`);
			await reassembleBdiffFromChunks(sourceStore, {
				targetSize: layer.imageBytes,
				baseSize: index === 0 ? manifest.base.imageBytes : layers[index - 1]!.imageBytes,
				chunkSizeBytes: layer.chunkSizeBytes,
				chunks: layer.chunks,
				outBdiffPath,
				maxDiffBytes: config.maxDiffBytes,
				signal: options.signal,
			});
			layerBdiffPaths.push(outBdiffPath);
		}
		stagedImagePath = join(
			dirname(imagePath),
			`.atomic-restore-stage-${await tempOwnerName()}-${randomUUID()}${imageExtensionForFormat(format)}`,
		);
		const applied = await applyLayersToStagedImage({
			baseFile: ensuredBase.filePath,
			layerBdiffPaths,
			stagedImagePath,
			scratchDir: tempDir,
			inPlace: !usesMountHelper && resolve(dirname(stagedImagePath)) === resolve(stateDir),
			verify: Boolean(manifest.diff.targetRawSha256),
			onLayerApplied: () => {},
			signal: options.signal,
		});
		if (manifest.diff.targetRawSha256 && applied.targetSha256 !== manifest.diff.targetRawSha256) {
			throw new SnapshotError({
				code: "corrupt",
				message: `The image of generation ${record.generation} of chain "${options.fromChain}" didn't come out as saved (expected ${manifest.diff.targetRawSha256}, got ${applied.targetSha256 ?? "none"}); nothing was changed.`,
				retryable: false,
			});
		}
		// Cached bases are stored read-only (0444): the worktree's image is written.
		await chmod(stagedImagePath, process.platform === "win32" ? 0o666 : 0o600);
		// Only images Atomic's own controller attaches get the chain's disk identity: a host's controller or mount helper
		// owns its image bytes.
		if (builtInController) {
			await assignWorktreeImageIdentity({ imagePath: stagedImagePath, format, chain, signal: options.signal });
		}
		// The fork's image has the chain's disk identity, which another image of the chain still attached would share:
		// as init does, such a leftover is reclaimed, or the fork refuses before it places its image. Only now, once the
		// base and the generation checked out and the image is staged, so a fork that fails at any of those never detaches
		// anything. Later steps (the folder's recheck and preparation, the placing, the mount) can still fail after it.
		if (isWindowsBuiltIn) {
			await reclaimOrRefuseWindowsAttachedChainImage({
				imageDir: config.imageDir,
				chain,
				targetImagePath: imagePath,
				targetMountPoint: mountPoint,
				signal: options.signal,
				platform: "win32",
			});
		}
		// The folder Atomic mounts itself, checked again now that the downloads are done: nothing mounted on it and no
		// files written into it meanwhile, before anything is placed.
		if (!usesMountHelper) {
			if (typeof controller.isMounted === "function" && (await controller.isMounted(mountPoint))) {
				throw taken(`Something was mounted at ${mountPoint} while the fork built its image`);
			}
			await assertMountPointEmptyBeforeFreshMount(mountPoint, { surface: "cli", withoutForce: true });
		}
		if (!usesMountHelper) await prepareMountFolder(controller, mountPoint);
		// Put at the image path only while nothing is there.
		if (!(await publishNewFile(stagedImagePath, imagePath, options.signal))) {
			throw taken(`"${imagePath}" appeared while the fork built its image`);
		}
		stagedImagePath = undefined;

		// 5. Attached as a new worktree at generation 0, against the record the host names for it. With Atomic's own mount
		// on macOS and Windows, the listing recorded is the image's as it is before the mount, which nothing writes (see
		// image-listing.ts). Otherwise (Linux, or a host's controller) it is read from the worktree once the mount has fixed
		// its content; a helper's slot is the helper's, so the host never walks it and keeps no listing of it.
		const readsImage = builtInController && recordsListing(format);
		let listingBeforeMount: RecordedListing | undefined;
		if (readsImage) {
			try {
				listingBeforeMount = await readListingBeforeMount(imagePath, format, options.signal);
			} catch (readError) {
				// The read-only check of the image may still hold it.
				throw unattachedForkError(readError, imagePath, "unknown", false);
			}
			// The read can take a while: the folder is checked again, so the mount still hides nothing.
			try {
				if (typeof controller.isMounted === "function" && (await controller.isMounted(mountPoint))) {
					throw new SnapshotError({
						code: "chain-conflict",
						message: `Something was mounted at "${mountPoint}" while the fork read its image: unmount it, or fork into another folder.`,
						retryable: false,
					});
				}
				await assertMountPointEmptyBeforeFreshMount(mountPoint, { surface: "cli", withoutForce: true });
			} catch (changed) {
				const cause = toSnapshotError(changed);
				throw new SnapshotError({
					code: cause.code,
					message:
						`${cause.message} This fork didn't mount its image: Atomic left it at "${imagePath}" and wrote no record ` +
						"of the worktree. Check that nothing else holds it before you delete it and fork again, or fork to " +
						"another image path.",
					retryable: false,
					cause: changed,
				});
			}
		}
		const mountedAt = readsImage || usesMountHelper ? undefined : await readClock();
		const mountContext: Parameters<typeof controller.mount>[0] = {
			imagePath,
			mountPoint,
			format,
			...(options.expect !== undefined ? { expect: options.expect, generation: 0, chain } : {}),
			signal: options.signal,
		};
		if (isWindowsBuiltIn) deferWindowsMountCwdRestore(mountContext);
		try {
			await controller.mount(mountContext);
		} catch (mountError) {
			// Only a mount helper's refusal says this fork didn't attach the image: a mount that failed partway may have
			// attached it anywhere, which a look at the folder can't rule out.
			throw unattachedForkError(
				mountError,
				imagePath,
				usesMountHelper && isMountHelperRefusal(mountError) ? "helper-refused" : "unknown",
				usesMountHelper,
			);
		}
		if (isWindowsBuiltIn) {
			// As after init's mount: Windows may have bound another folder to the volume too (a dangling mount point of
			// another worktree of the chain, which shares its disk identity). Ours are removed; anything else refuses, and
			// the check tries to undo only what this mount added.
			const receipt = getWindowsMountReceipt(mountContext);
			let rollback: WindowsMountRollbackOutcome | undefined;
			try {
				await verifyAndCleanWindowsAttachedAccessPaths({
					imageDir: config.imageDir,
					chain,
					targetImagePath: imagePath,
					targetMountPoint: mountPoint,
					signal: options.signal,
					platform: "win32",
					mountDelta: receipt,
					onRollbackOutcome: (outcome) => {
						rollback = outcome;
					},
				});
			} catch (checkError) {
				const detached = receipt?.attachedNow === true && rollback?.ok === true && rollback.detached;
				throw unattachedForkError(checkError, imagePath, detached ? "detached" : "unknown", false);
			}
			completeWindowsMountCwdRestore(mountContext);
		}
		const imageStamp = await readBackingFileStamp(imagePath).catch(() => undefined);
		const recordedListing =
			mountedAt === undefined
				? listingBeforeMount
				: await readListingToRecord(mountPoint, mountedAt, { signal: options.signal }).catch(() => undefined);
		// `host init`'s record on the forked generation's base: generation 0, with no copy of a save to stack on and no
		// save of another image still pending.
		await removeCheckpointBinding(stateDir);
		await clearPendingSaveMarker(stateDir);
		await writeChainMarker(stateDir, {
			version: 2,
			worktreeId,
			chain,
			...(config.storage ? { storageUrl: config.storage } : {}),
			generation: 0,
			snapshotId: "",
			manifestSha256: "",
			baseId: manifest.base.baseId,
			baseRawSha256: manifest.base.rawSha256,
			imagePath,
			mountPoint,
			imageFormat: format,
			imageBytes: manifest.imageBytes,
			...(imageStamp ? { imageStamp } : {}),
			...listingMarkerFields(recordedListing),
			imageGeneration: 0,
			updatedAt: new Date().toISOString(),
		});
		await registerMountBinding(config.imageDir, mountPoint, worktreeId, config);
		return {
			chain,
			generation: 0,
			baseId: manifest.base.baseId,
			forkedFrom: { chain: options.fromChain, generation: record.generation, snapshotId: record.snapshotId },
			imagePath,
			mountPoint,
			ms: Math.round(performance.now() - started),
		};
	} finally {
		if (stagedImagePath !== undefined) await rm(stagedImagePath, { force: true }).catch(() => {});
		if (tempDir !== undefined) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
		await slotLock?.release();
		await worktreeLock?.release();
		await baseStore?.close();
		await sourceStore.close();
	}
}

/**
 * The error of a fork whose attach failed, after the fork put its image at `imagePath`. The image always stays: Atomic
 * can't tie a later delete to the very file it placed in a folder others write. Its record of the worktree isn't
 * written, and the error says how to go on. `attach` is what is known of the fork's own attach: the helper refused it,
 * or Windows confirmed the image detached when the fork rolled back what it attached; either shows only that this fork
 * doesn't hold the image. Any other failure leaves even that open. Nothing holding the image comes first either way.
 * `viaHelper`: the fork attached through a mount helper, which may be the one that holds it.
 */
function unattachedForkError(
	failure: unknown,
	imagePath: string,
	attach: "helper-refused" | "detached" | "unknown",
	viaHelper: boolean,
): SnapshotError {
	const cause = toSnapshotError(failure);
	const notHeldHere =
		`Atomic left it at "${imagePath}" and wrote no record of the worktree. Check that nothing else holds it before ` +
		"you delete it and fork again, or fork to another image path.";
	return new SnapshotError({
		code: cause.code,
		message:
			attach === "unknown"
				? `${cause.message} The fork's image may be attached all the same, so Atomic left it at "${imagePath}" and wrote no record ` +
					`of the worktree. Make sure nothing holds that image (${viaHelper ? "ask the mount helper, or detach it where it is attached" : "detach it where it is attached"}), then delete it and fork again.`
				: attach === "helper-refused"
					? `${cause.message} The mount helper refused the image, which shows only that this fork didn't attach it: ${notHeldHere}`
					: `${cause.message} Windows confirmed that the image was detached when the fork rolled back its attach, which shows only that this fork doesn't hold it: ${notHeldHere}`,
		retryable: false,
		...(cause.helperCode !== undefined ? { helperCode: cause.helperCode } : {}),
		cause: failure,
	});
}
