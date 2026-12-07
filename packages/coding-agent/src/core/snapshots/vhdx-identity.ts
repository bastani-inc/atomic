/**
 * The identity Windows sees in a worktree's VHDX image: the GPT disk GUID, each partition's unique GUID and the VHDX
 * virtual disk ID. Windows' mount manager keys a GPT volume on its partition GUID, so two images that share one show
 * up as the same volume: a folder mount point left by one (after a crash or power cut) shows the other's files. A
 * worktree image is a copy of its base, so each image gets an identity of its own chain before it is first attached.
 *
 * The identity is rewritten in the VHDX file itself, without attaching it: both GPT copies and their checksums stay
 * valid, the backup copy is written first so an interrupted rewrite leaves one whole copy (the next rewrite completes
 * it, as Windows repairs a GPT), and the VHDX header gets new write GUIDs before the data changes, as the format
 * requires. The virtual disk ID, a 16-byte metadata item, is written in place rather than through the VHDX log: no
 * checksum covers metadata items and any 16 bytes are a valid ID, so a torn write can't make the file unreadable.
 * A chain's identity is derived from its chain id, so every image of one chain carries the same one and a wake of the
 * same chain writes nothing.
 */

import { createHash, randomBytes } from "node:crypto";
import { type FileHandle, open } from "node:fs/promises";
import { SnapshotError } from "./types.js";

const KiB = 1024;
const MiB = 1024 * KiB;

const HEADER_OFFSETS = [64 * KiB, 128 * KiB] as const;
const HEADER_SIZE = 4 * KiB;
const REGION_TABLE_OFFSETS = [192 * KiB, 256 * KiB] as const;
const REGION_TABLE_SIZE = 64 * KiB;

const BAT_REGION = "2dc27766-f623-4200-9d64-115e9bfd4a08";
const METADATA_REGION = "8b7ca206-4790-4b9a-b8fe-575f050f886e";
const FILE_PARAMETERS_ITEM = "caa16737-fa36-4d43-b3b6-33f0aa44e76b";
const VIRTUAL_DISK_SIZE_ITEM = "2fa54224-cd1b-4876-b211-5dbed83bf4b8";
const VIRTUAL_DISK_ID_ITEM = "beca12ab-b2e6-4523-93ef-c309e000c746";
const LOGICAL_SECTOR_SIZE_ITEM = "8141bf1d-a96f-4709-ba47-f233a8faab5f";

const PAYLOAD_BLOCK_FULLY_PRESENT = 6n;

/** A GUID in its usual text form (lowercase, no braces), as Windows prints it. */
export type GuidText = string;

export interface VhdxPartitionIdentity {
	/** Position of the partition's entry in the GPT entry array. */
	readonly index: number;
	readonly typeGuid: GuidText;
	readonly uniqueGuid: GuidText;
}

export interface VhdxIdentity {
	readonly diskGuid: GuidText;
	readonly virtualDiskId: GuidText;
	readonly partitions: readonly VhdxPartitionIdentity[];
}

/** The identity to give an image: a disk GUID, a virtual disk ID, and a unique GUID per partition entry index. */
export interface VhdxIdentityTarget {
	readonly diskGuid: GuidText;
	readonly virtualDiskId: GuidText;
	readonly partitionGuid: (index: number) => GuidText;
}

const RECREATE =
	"Re-create the worktree from its base with `atomic snapshots init --base BASE_ID --worktree DIR`, or restore its chain into a new folder with `atomic snapshots restore --chain CHAIN_ID --into DIR`.";

function identityError(imagePath: string, detail: string, fix: string = RECREATE): SnapshotError {
	return new SnapshotError({
		code: "corrupt",
		message: `Can't set the disk identity of the worktree image "${imagePath}": ${detail} ${fix}`,
		retryable: false,
	});
}

// --- checksums --------------------------------------------------------------------------------------------------

function crcTable(polynomial: number): Uint32Array {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ polynomial : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
}

const CRC32_TABLE = crcTable(0xedb88320);
const CRC32C_TABLE = crcTable(0x82f63b78);

function crc(table: Uint32Array, bytes: Uint8Array): number {
	let c = 0xffffffff;
	for (const byte of bytes) c = table[(c ^ byte) & 0xff]! ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

/** CRC-32 as GPT uses it (the zlib polynomial). */
export function gptCrc32(bytes: Uint8Array): number {
	return crc(CRC32_TABLE, bytes);
}

/** CRC-32C (Castagnoli) as VHDX uses it. */
export function vhdxCrc32c(bytes: Uint8Array): number {
	return crc(CRC32C_TABLE, bytes);
}

// --- GUIDs ------------------------------------------------------------------------------------------------------

/** Reads a GUID stored in Microsoft's mixed-endian layout (the layout of both GPT and VHDX). */
export function readGuid(buf: Uint8Array, offset: number): GuidText {
	const b = buf.subarray(offset, offset + 16);
	const hex = (from: number, to: number, reverse: boolean): string => {
		const part = Array.from(b.subarray(from, to));
		if (reverse) part.reverse();
		return part.map((x) => x.toString(16).padStart(2, "0")).join("");
	};
	return `${hex(0, 4, true)}-${hex(4, 6, true)}-${hex(6, 8, true)}-${hex(8, 10, false)}-${hex(10, 16, false)}`;
}

/** Writes a GUID in Microsoft's mixed-endian layout. */
export function writeGuid(buf: Uint8Array, offset: number, guid: GuidText): void {
	const hex = guid.replace(/[{}-]/gu, "").toLowerCase();
	if (!/^[0-9a-f]{32}$/u.test(hex)) throw new Error(`Not a GUID: ${guid}`);
	const bytes = Buffer.from(hex, "hex");
	const out = Buffer.concat([
		Buffer.from(bytes.subarray(0, 4)).reverse(),
		Buffer.from(bytes.subarray(4, 6)).reverse(),
		Buffer.from(bytes.subarray(6, 8)).reverse(),
		bytes.subarray(8, 16),
	]);
	buf.set(out, offset);
}

function guidFromBytes(bytes: Uint8Array): GuidText {
	const b = Buffer.from(bytes.subarray(0, 16));
	// A random-form (version 4, RFC 4122 variant) GUID in its text form.
	b[6] = (b[6]! & 0x0f) | 0x40;
	b[8] = (b[8]! & 0x3f) | 0x80;
	const h = b.toString("hex");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function isZeroGuid(buf: Uint8Array, offset: number): boolean {
	for (let i = 0; i < 16; i++) if (buf[offset + i] !== 0) return false;
	return true;
}

/** The identity of a chain's images: stable for one chain id, different between chain ids. */
export function chainVhdxIdentity(chain: string): VhdxIdentityTarget {
	const derive = (purpose: string): GuidText =>
		guidFromBytes(createHash("sha256").update(`atomic-vhdx-identity\0${purpose}\0${chain}`).digest());
	return {
		diskGuid: derive("disk"),
		virtualDiskId: derive("virtual-disk-id"),
		partitionGuid: (index) => derive(`partition-${index}`),
	};
}

/** A fresh random identity, for images that belong to no chain (a base while it is built). */
export function randomVhdxIdentity(): VhdxIdentityTarget {
	const partitions = new Map<number, GuidText>();
	return {
		diskGuid: guidFromBytes(randomBytes(16)),
		virtualDiskId: guidFromBytes(randomBytes(16)),
		partitionGuid: (index) => {
			let guid = partitions.get(index);
			if (guid === undefined) {
				guid = guidFromBytes(randomBytes(16));
				partitions.set(index, guid);
			}
			return guid;
		},
	};
}

// --- VHDX layout --------------------------------------------------------------------------------------------------

interface VhdxHeader {
	readonly slot: number;
	readonly bytes: Buffer;
	readonly sequence: bigint;
}

interface VhdxLayout {
	readonly current: VhdxHeader;
	readonly blockSize: number;
	readonly logicalSectorSize: number;
	readonly virtualDiskSize: bigint;
	readonly chunkRatio: number;
	readonly batOffset: number;
	readonly virtualDiskIdOffset: number;
}

async function readAt(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
	const buf = Buffer.alloc(length);
	let done = 0;
	while (done < length) {
		const { bytesRead } = await handle.read(buf, done, length - done, offset + done);
		if (bytesRead === 0) break;
		done += bytesRead;
	}
	if (done !== length) throw new Error(`short read at ${offset}`);
	return buf;
}

async function writeAt(handle: FileHandle, offset: number, bytes: Uint8Array): Promise<void> {
	let done = 0;
	while (done < bytes.length) {
		const { bytesWritten } = await handle.write(bytes, done, bytes.length - done, offset + done);
		done += bytesWritten;
	}
}

function parseHeader(slot: number, bytes: Buffer): VhdxHeader | undefined {
	if (bytes.toString("latin1", 0, 4) !== "head") return undefined;
	const copy = Buffer.from(bytes);
	const checksum = copy.readUInt32LE(4);
	copy.writeUInt32LE(0, 4);
	if (vhdxCrc32c(copy) !== checksum) return undefined;
	if (bytes.readUInt16LE(66) !== 1) return undefined;
	return { slot, bytes, sequence: bytes.readBigUInt64LE(8) };
}

async function readLayout(
	handle: FileHandle,
	imagePath: string,
	options: { readonly pendingLog?: "refuse" | "read" } = {},
): Promise<VhdxLayout> {
	const id = await readAt(handle, 0, 8);
	if (id.toString("latin1") !== "vhdxfile") throw identityError(imagePath, "it is not a VHDX file.");

	const headers: VhdxHeader[] = [];
	for (const [slot, offset] of HEADER_OFFSETS.entries()) {
		const header = parseHeader(slot, await readAt(handle, offset, HEADER_SIZE));
		if (header) headers.push(header);
	}
	if (headers.length === 0) throw identityError(imagePath, "neither VHDX header is valid.");
	// MS-VHDX names no current header when both carry the same sequence number. Disk2VHD writes two identical headers,
	// which are read as one.
	const [first, second] = headers;
	if (second !== undefined && second.sequence === first!.sequence && !second.bytes.equals(first!.bytes)) {
		throw identityError(
			imagePath,
			"its two VHDX headers have the same sequence number but differ, so Atomic can't tell which is current.",
		);
	}
	const current = headers.reduce((a, b) => (b.sequence > a.sequence ? b : a));
	if (options.pendingLog !== "read" && !isZeroGuid(current.bytes, 48)) {
		throw new SnapshotError({
			code: "io",
			message:
				`Can't set the disk identity of the worktree image "${imagePath}": its VHDX log holds changes that weren't written back (it was not detached cleanly). ` +
				"Attach and detach it once in an administrator shell (Mount-DiskImage, then Dismount-DiskImage), then run the command again.",
			retryable: false,
		});
	}

	let regions: Map<string, { offset: number; length: number }> | undefined;
	for (const offset of REGION_TABLE_OFFSETS) {
		const table = await readAt(handle, offset, REGION_TABLE_SIZE);
		if (table.toString("latin1", 0, 4) !== "regi") continue;
		const checksum = table.readUInt32LE(4);
		const copy = Buffer.from(table);
		copy.writeUInt32LE(0, 4);
		if (vhdxCrc32c(copy) !== checksum) continue;
		const count = table.readUInt32LE(8);
		if (count > 2047) continue;
		regions = new Map();
		for (let i = 0; i < count; i++) {
			const at = 16 + i * 32;
			regions.set(readGuid(table, at), {
				offset: Number(table.readBigUInt64LE(at + 16)),
				length: table.readUInt32LE(at + 24),
			});
		}
		break;
	}
	const bat = regions?.get(BAT_REGION);
	const metadata = regions?.get(METADATA_REGION);
	if (!bat || !metadata) throw identityError(imagePath, "its VHDX region table is missing or damaged.");

	const meta = await readAt(handle, metadata.offset, Math.min(metadata.length, 64 * KiB));
	if (meta.toString("latin1", 0, 8) !== "metadata") throw identityError(imagePath, "its VHDX metadata is damaged.");
	const items = new Map<string, { offset: number; length: number }>();
	const entryCount = meta.readUInt16LE(10);
	for (let i = 0; i < entryCount && 32 + (i + 1) * 32 <= meta.length; i++) {
		const at = 32 + i * 32;
		items.set(readGuid(meta, at), { offset: meta.readUInt32LE(at + 16), length: meta.readUInt32LE(at + 20) });
	}
	const item = async (guid: string, length: number): Promise<{ bytes: Buffer; fileOffset: number }> => {
		const found = items.get(guid);
		if (!found || found.length < length) throw identityError(imagePath, "its VHDX metadata is incomplete.");
		const fileOffset = metadata.offset + found.offset;
		return { bytes: await readAt(handle, fileOffset, length), fileOffset };
	};
	const parameters = (await item(FILE_PARAMETERS_ITEM, 8)).bytes;
	const blockSize = parameters.readUInt32LE(0);
	if ((parameters.readUInt32LE(4) & 2) !== 0) {
		throw identityError(
			imagePath,
			"it is a differencing VHDX, which worktree images never are.",
			"Point the worktree at a dynamic or fixed VHDX, or re-create it from its base with `atomic snapshots init --base BASE_ID --worktree DIR`.",
		);
	}
	const virtualDiskSize = (await item(VIRTUAL_DISK_SIZE_ITEM, 8)).bytes.readBigUInt64LE(0);
	const logicalSectorSize = (await item(LOGICAL_SECTOR_SIZE_ITEM, 4)).bytes.readUInt32LE(0);
	const virtualDiskIdOffset = (await item(VIRTUAL_DISK_ID_ITEM, 16)).fileOffset;
	if (
		blockSize < MiB ||
		blockSize > 256 * MiB ||
		(blockSize & (blockSize - 1)) !== 0 ||
		(logicalSectorSize !== 512 && logicalSectorSize !== 4096)
	) {
		throw identityError(imagePath, "its VHDX block or sector size is not valid.");
	}
	return {
		current,
		blockSize,
		logicalSectorSize,
		virtualDiskSize,
		chunkRatio: (2 ** 23 * logicalSectorSize) / blockSize,
		batOffset: bat.offset,
		virtualDiskIdOffset,
	};
}

/** The file offset of each piece of a virtual-disk range, or undefined when a block of it isn't fully present. */
async function mapRange(
	handle: FileHandle,
	layout: VhdxLayout,
	virtualOffset: number,
	length: number,
): Promise<{ fileOffset: number; length: number }[] | undefined> {
	const pieces: { fileOffset: number; length: number }[] = [];
	let at = virtualOffset;
	const end = virtualOffset + length;
	while (at < end) {
		const block = Math.floor(at / layout.blockSize);
		const index = block + Math.floor(block / layout.chunkRatio);
		const entry = (await readAt(handle, layout.batOffset + index * 8, 8)).readBigUInt64LE(0);
		if ((entry & 7n) !== PAYLOAD_BLOCK_FULLY_PRESENT) return undefined;
		const within = at % layout.blockSize;
		const take = Math.min(end - at, layout.blockSize - within);
		pieces.push({ fileOffset: Number((entry >> 20n) * BigInt(MiB)) + within, length: take });
		at += take;
	}
	return pieces;
}

async function writePieces(
	handle: FileHandle,
	pieces: readonly { fileOffset: number; length: number }[],
	bytes: Uint8Array,
): Promise<void> {
	let at = 0;
	for (const piece of pieces) {
		await writeAt(handle, piece.fileOffset, bytes.subarray(at, at + piece.length));
		at += piece.length;
	}
}

// --- GPT ----------------------------------------------------------------------------------------------------------

interface GptCopy {
	readonly header: Buffer;
	readonly headerPieces: { fileOffset: number; length: number }[];
	readonly entries: Buffer;
	readonly entriesPieces: { fileOffset: number; length: number }[];
	readonly headerSize: number;
	readonly entrySize: number;
	readonly entryCount: number;
}

/** A GPT header and entry array as read, and whether their checksums hold. */
interface GptRead {
	readonly copy?: GptCopy;
	readonly valid: boolean;
}

async function readGptHeader(
	handle: FileHandle,
	layout: VhdxLayout,
	lba: bigint,
): Promise<{ header: Buffer; pieces: { fileOffset: number; length: number }[]; valid: boolean } | undefined> {
	const sector = layout.logicalSectorSize;
	const pieces = await mapRange(handle, layout, Number(lba) * sector, sector);
	if (!pieces) return undefined;
	const header = Buffer.concat(await Promise.all(pieces.map((p) => readAt(handle, p.fileOffset, p.length))));
	if (header.toString("latin1", 0, 8) !== "EFI PART") return { header, pieces, valid: false };
	const headerSize = header.readUInt32LE(12);
	const entryCount = header.readUInt32LE(80);
	const entrySize = header.readUInt32LE(84);
	if (headerSize < 92 || headerSize > sector || entrySize < 128 || entrySize % 8 !== 0 || entryCount > 4096) {
		return { header, pieces, valid: false };
	}
	const check = Buffer.from(header.subarray(0, headerSize));
	const expected = check.readUInt32LE(16);
	check.writeUInt32LE(0, 16);
	return { header, pieces, valid: gptCrc32(check) === expected };
}

/** Reads one GPT copy whose header names its own entry array; `entriesLba` overrides where the array is. */
async function readGptCopy(
	handle: FileHandle,
	layout: VhdxLayout,
	lba: bigint,
	shape?: { readonly entriesLba: bigint; readonly entryCount: number; readonly entrySize: number },
): Promise<GptRead> {
	const read = await readGptHeader(handle, layout, lba);
	if (!read) return { valid: false };
	const { header, pieces: headerPieces } = read;
	const entryCount = shape?.entryCount ?? header.readUInt32LE(80);
	const entrySize = shape?.entrySize ?? header.readUInt32LE(84);
	const entriesLba = shape?.entriesLba ?? header.readBigUInt64LE(72);
	if (!read.valid && !shape) return { valid: false };
	const entriesPieces = await mapRange(
		handle,
		layout,
		Number(entriesLba) * layout.logicalSectorSize,
		entryCount * entrySize,
	);
	if (!entriesPieces) return { valid: false };
	const entries = Buffer.concat(await Promise.all(entriesPieces.map((p) => readAt(handle, p.fileOffset, p.length))));
	const copy: GptCopy = {
		header,
		headerPieces,
		entries,
		entriesPieces,
		headerSize: read.valid ? header.readUInt32LE(12) : 92,
		entrySize,
		entryCount,
	};
	return { copy, valid: read.valid && gptCrc32(entries) === header.readUInt32LE(88) };
}

function partitionsOf(copy: GptCopy): VhdxPartitionIdentity[] {
	const out: VhdxPartitionIdentity[] = [];
	for (let i = 0; i < copy.entryCount; i++) {
		const at = i * copy.entrySize;
		if (isZeroGuid(copy.entries, at)) continue;
		out.push({ index: i, typeGuid: readGuid(copy.entries, at), uniqueGuid: readGuid(copy.entries, at + 16) });
	}
	return out;
}

/** The bytes of a copy with its identity fields cleared, so two copies of one table compare equal. */
function withoutIdentity(copy: GptCopy): { header: Buffer; entries: Buffer } {
	const header = Buffer.from(copy.header.subarray(0, copy.headerSize));
	for (const [from, to] of [
		[16, 20],
		[24, 40],
		[56, 80],
		[88, 92],
	] as const) {
		header.fill(0, from, to);
	}
	const entries = Buffer.from(copy.entries);
	for (let i = 0; i < copy.entryCount; i++) entries.fill(0, i * copy.entrySize + 16, i * copy.entrySize + 32);
	return { header, entries };
}

/**
 * The copy written over `into`: `from`'s table (types, ranges, attributes, names) at `into`'s place on the disk, with
 * `target`'s identity and fresh checksums.
 */
function rewritten(
	from: GptCopy,
	into: { readonly myLba: bigint; readonly alternateLba: bigint; readonly entriesLba: bigint },
	target: VhdxIdentityTarget,
): { header: Buffer; entries: Buffer } {
	const entries = Buffer.from(from.entries);
	for (const partition of partitionsOf(from)) {
		writeGuid(entries, partition.index * from.entrySize + 16, target.partitionGuid(partition.index));
	}
	const header = Buffer.alloc(from.header.length);
	from.header.copy(header, 0, 0, from.headerSize);
	header.writeBigUInt64LE(into.myLba, 24);
	header.writeBigUInt64LE(into.alternateLba, 32);
	writeGuid(header, 56, target.diskGuid);
	header.writeBigUInt64LE(into.entriesLba, 72);
	header.writeUInt32LE(gptCrc32(entries), 88);
	header.writeUInt32LE(0, 16);
	header.writeUInt32LE(gptCrc32(header.subarray(0, from.headerSize)), 16);
	return { header, entries };
}

interface Gpt {
	readonly primary: GptRead & { readonly lba: bigint; readonly entriesLba: bigint };
	readonly backup: GptRead & { readonly lba: bigint; readonly entriesLba: bigint };
	/** A valid copy whose table both copies are written from. */
	readonly source: GptCopy;
}

/**
 * Reads both GPT copies. When one of them is torn (a rewrite interrupted part way, or damaged), the other valid copy is
 * the source both are written from, as Windows itself repairs a GPT. Two valid copies must hold the same table, apart
 * from their identity fields.
 */
async function readGpt(handle: FileHandle, layout: VhdxLayout, imagePath: string): Promise<Gpt> {
	const sector = BigInt(layout.logicalSectorSize);
	const lastLba = layout.virtualDiskSize / sector - 1n;
	const primary = await readGptCopy(handle, layout, 1n);
	const backupLba = primary.valid ? primary.copy!.header.readBigUInt64LE(32) : lastLba;
	if (backupLba <= 1n || backupLba > lastLba) {
		throw identityError(imagePath, "its backup GPT header lies past the end of the disk.");
	}
	let backup = await readGptCopy(handle, layout, backupLba);
	const source = primary.valid ? primary.copy : backup.valid ? backup.copy : undefined;
	if (!source) {
		const why = primary.copy || backup.copy ? "both GPT copies are damaged" : "the disk has no GPT partition table";
		throw identityError(imagePath, `${why}.`);
	}
	const entrySectors = BigInt(Math.ceil((source.entryCount * source.entrySize) / layout.logicalSectorSize));
	const backupEntriesLba = backup.valid ? backup.copy!.header.readBigUInt64LE(72) : backupLba - entrySectors;
	if (!backup.valid) {
		backup = await readGptCopy(handle, layout, backupLba, {
			entriesLba: backupEntriesLba,
			entryCount: source.entryCount,
			entrySize: source.entrySize,
		});
	}
	const primaryEntriesLba = primary.valid ? primary.copy!.header.readBigUInt64LE(72) : 2n;
	const primaryRead = primary.valid
		? primary
		: await readGptCopy(handle, layout, 1n, {
				entriesLba: primaryEntriesLba,
				entryCount: source.entryCount,
				entrySize: source.entrySize,
			});
	if (!primaryRead.copy || !backup.copy) {
		throw identityError(imagePath, "its partition table lies in a part of the VHDX that isn't allocated.");
	}
	if (primaryRead.valid && backup.valid) {
		const a = withoutIdentity(primaryRead.copy);
		const b = withoutIdentity(backup.copy);
		if (!a.header.equals(b.header) || !a.entries.equals(b.entries)) {
			throw identityError(imagePath, "its primary and backup GPT copies hold different partition tables.");
		}
	}
	return {
		primary: { ...primaryRead, lba: 1n, entriesLba: primaryEntriesLba },
		backup: { ...backup, lba: backupLba, entriesLba: backupEntriesLba },
		source,
	};
}

// --- public operations --------------------------------------------------------------------------------------------

/** Reads the identity Windows will see in a VHDX image, without attaching it. */
export async function readVhdxIdentity(imagePath: string): Promise<VhdxIdentity> {
	const handle = await open(imagePath, "r");
	try {
		const layout = await readLayout(handle, imagePath);
		const { source } = await readGpt(handle, layout, imagePath);
		return {
			diskGuid: readGuid(source.header, 56),
			virtualDiskId: readGuid(await readAt(handle, layout.virtualDiskIdOffset, 16), 0),
			partitions: partitionsOf(source),
		};
	} finally {
		await handle.close();
	}
}

/** Whether a VHDX image's log holds changes not yet written back into it, and the identity the file holds. */
export interface VhdxLogState {
	/** The current header names a log: a shutdown left it attached, and Windows plays the log back on a writable attach. */
	readonly pending: boolean;
	readonly virtualDiskId: GuidText;
	/**
	 * The disk and partition identity in the file as it is, without what a pending log would change; `undefined` when
	 * the file's partition table can't be read that way.
	 */
	readonly identity: VhdxIdentity | undefined;
}

/** Reads, without attaching it, whether `imagePath`'s current VHDX header names a log still to be played back. */
export async function readVhdxLogState(imagePath: string): Promise<VhdxLogState> {
	const handle = await open(imagePath, "r");
	try {
		const layout = await readLayout(handle, imagePath, { pendingLog: "read" });
		const virtualDiskId = readGuid(await readAt(handle, layout.virtualDiskIdOffset, 16), 0);
		const identity = await readGpt(handle, layout, imagePath).then(
			({ source }): VhdxIdentity => ({
				diskGuid: readGuid(source.header, 56),
				virtualDiskId,
				partitions: partitionsOf(source),
			}),
			() => undefined,
		);
		return { pending: !isZeroGuid(layout.current.bytes, 48), virtualDiskId, identity };
	} finally {
		await handle.close();
	}
}

/**
 * The order the two GPT copies are written in, so that an interruption at any point leaves one whole copy: a torn
 * primary is repaired first while the backup is the only whole copy; otherwise the backup goes first, as the primary
 * is the copy Windows reads.
 */
export function gptWriteOrder(primaryWhole: boolean): readonly ("primary" | "backup")[] {
	return primaryWhole ? ["backup", "primary"] : ["primary", "backup"];
}

function carries(read: GptRead, target: VhdxIdentityTarget): boolean {
	return (
		read.valid &&
		read.copy !== undefined &&
		readGuid(read.copy.header, 56) === target.diskGuid &&
		partitionsOf(read.copy).every((p) => p.uniqueGuid === target.partitionGuid(p.index))
	);
}

/**
 * Gives a VHDX image `target`'s identity, in place and without attaching it. Writes nothing when the image already
 * carries it. Refuses, writing nothing, when the image's log isn't clean, it is a differencing disk, or its partition
 * table can't be rewritten in place. A rewrite that was interrupted part way is completed by the next call.
 */
export async function setVhdxIdentity(
	imagePath: string,
	target: VhdxIdentityTarget,
): Promise<{ readonly changed: boolean }> {
	const handle = await open(imagePath, "r+");
	try {
		const layout = await readLayout(handle, imagePath);
		const { primary, backup, source } = await readGpt(handle, layout, imagePath);
		const virtualDiskId = readGuid(await readAt(handle, layout.virtualDiskIdOffset, 16), 0);
		if (carries(primary, target) && carries(backup, target) && virtualDiskId === target.virtualDiskId) {
			return { changed: false };
		}

		// The VHDX format requires new write GUIDs in a newer header before the file's data changes.
		const header = Buffer.from(layout.current.bytes);
		header.writeBigUInt64LE(layout.current.sequence + 1n, 8);
		writeGuid(header, 16, guidFromBytes(randomBytes(16)));
		writeGuid(header, 32, guidFromBytes(randomBytes(16)));
		header.writeUInt32LE(0, 4);
		header.writeUInt32LE(vhdxCrc32c(header), 4);
		await writeAt(handle, HEADER_OFFSETS[1 - layout.current.slot]!, header);
		await handle.datasync();

		for (const which of gptWriteOrder(primary.valid)) {
			const copy = which === "primary" ? primary : backup;
			const other = which === "primary" ? backup : primary;
			const next = rewritten(
				source,
				{ myLba: copy.lba, alternateLba: other.lba, entriesLba: copy.entriesLba },
				target,
			);
			await writePieces(handle, copy.copy!.entriesPieces, next.entries);
			await writePieces(handle, copy.copy!.headerPieces, next.header);
			await handle.datasync();
		}
		const id = Buffer.alloc(16);
		writeGuid(id, 0, target.virtualDiskId);
		await writeAt(handle, layout.virtualDiskIdOffset, id);
		await handle.datasync();
		return { changed: true };
	} finally {
		await handle.close();
	}
}
