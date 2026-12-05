/**
 * The identity Windows sees in a worktree's VHDX image: the GPT disk GUID, each partition's unique GUID and the VHDX
 * virtual disk ID. Windows' mount manager keys a GPT volume on its partition GUID, so two images that share one show
 * up as the same volume: a folder mount point left by one (after a crash or power cut) shows the other's files. A
 * worktree image is a copy of its base, so each image gets an identity of its own chain before it is first attached.
 *
 * The identity is rewritten in the VHDX file itself, without attaching it, following the VHDX and GPT formats: both
 * GPT copies and their checksums stay valid, and the VHDX header is updated the way the format requires before its
 * data changes. A chain's identity is derived from its chain id, so every image of one chain carries the same one and
 * a wake of the same chain writes nothing.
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

function identityError(imagePath: string, detail: string): SnapshotError {
	return new SnapshotError({
		code: "io",
		message: `Can't set the disk identity of the worktree image "${imagePath}": ${detail}`,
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

async function readLayout(handle: FileHandle, imagePath: string): Promise<VhdxLayout> {
	const id = await readAt(handle, 0, 8);
	if (id.toString("latin1") !== "vhdxfile") throw identityError(imagePath, "it is not a VHDX file.");

	const headers: VhdxHeader[] = [];
	for (const [slot, offset] of HEADER_OFFSETS.entries()) {
		const header = parseHeader(slot, await readAt(handle, offset, HEADER_SIZE));
		if (header) headers.push(header);
	}
	if (headers.length === 0) throw identityError(imagePath, "neither VHDX header is valid.");
	const current = headers.reduce((a, b) => (b.sequence > a.sequence ? b : a));
	if (!isZeroGuid(current.bytes, 48)) {
		throw identityError(
			imagePath,
			"its VHDX log holds changes that weren't written back (it was not detached cleanly). Attach and detach it once, then try again.",
		);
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
	if ((parameters.readUInt32LE(4) & 2) !== 0) throw identityError(imagePath, "it is a differencing VHDX.");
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

async function readVirtual(
	handle: FileHandle,
	layout: VhdxLayout,
	imagePath: string,
	virtualOffset: number,
	length: number,
): Promise<{ bytes: Buffer; pieces: { fileOffset: number; length: number }[] }> {
	const pieces = await mapRange(handle, layout, virtualOffset, length);
	if (!pieces) throw identityError(imagePath, "its partition table lies in a part of the VHDX that isn't allocated.");
	const parts: Buffer[] = [];
	for (const piece of pieces) parts.push(await readAt(handle, piece.fileOffset, piece.length));
	return { bytes: Buffer.concat(parts), pieces };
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

async function readGptCopy(
	handle: FileHandle,
	layout: VhdxLayout,
	imagePath: string,
	lba: bigint,
	which: string,
): Promise<GptCopy> {
	const sector = layout.logicalSectorSize;
	const { bytes: header, pieces: headerPieces } = await readVirtual(
		handle,
		layout,
		imagePath,
		Number(lba) * sector,
		sector,
	);
	if (header.toString("latin1", 0, 8) !== "EFI PART") {
		throw identityError(imagePath, `its ${which} GPT header is missing (the disk is not GPT).`);
	}
	const headerSize = header.readUInt32LE(12);
	if (headerSize < 92 || headerSize > sector) throw identityError(imagePath, `its ${which} GPT header is damaged.`);
	const check = Buffer.from(header.subarray(0, headerSize));
	const expected = check.readUInt32LE(16);
	check.writeUInt32LE(0, 16);
	if (gptCrc32(check) !== expected) throw identityError(imagePath, `its ${which} GPT header checksum is wrong.`);
	const entryCount = header.readUInt32LE(80);
	const entrySize = header.readUInt32LE(84);
	if (entrySize < 128 || entrySize % 8 !== 0 || entryCount > 4096) {
		throw identityError(imagePath, `its ${which} GPT entry array is damaged.`);
	}
	const { bytes: entries, pieces: entriesPieces } = await readVirtual(
		handle,
		layout,
		imagePath,
		Number(header.readBigUInt64LE(72)) * sector,
		entryCount * entrySize,
	);
	if (gptCrc32(entries) !== header.readUInt32LE(88)) {
		throw identityError(imagePath, `its ${which} GPT entry array checksum is wrong.`);
	}
	return { header, headerPieces, entries, entriesPieces, headerSize, entrySize, entryCount };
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

function withIdentity(copy: GptCopy, target: VhdxIdentityTarget): { header: Buffer; entries: Buffer } {
	const entries = Buffer.from(copy.entries);
	for (const partition of partitionsOf(copy)) {
		writeGuid(entries, partition.index * copy.entrySize + 16, target.partitionGuid(partition.index));
	}
	const header = Buffer.from(copy.header);
	writeGuid(header, 56, target.diskGuid);
	header.writeUInt32LE(gptCrc32(entries), 88);
	header.writeUInt32LE(0, 16);
	header.writeUInt32LE(gptCrc32(header.subarray(0, copy.headerSize)), 16);
	return { header, entries };
}

async function readGpt(
	handle: FileHandle,
	layout: VhdxLayout,
	imagePath: string,
): Promise<{ primary: GptCopy; backup: GptCopy }> {
	const primary = await readGptCopy(handle, layout, imagePath, 1n, "primary");
	const backupLba = primary.header.readBigUInt64LE(32);
	if (backupLba * BigInt(layout.logicalSectorSize) >= layout.virtualDiskSize) {
		throw identityError(imagePath, "its backup GPT header lies past the end of the disk.");
	}
	const backup = await readGptCopy(handle, layout, imagePath, backupLba, "backup");
	if (!primary.entries.equals(backup.entries)) {
		throw identityError(imagePath, "its primary and backup GPT entry arrays differ.");
	}
	return { primary, backup };
}

// --- public operations --------------------------------------------------------------------------------------------

/** Reads the identity Windows will see in a VHDX image, without attaching it. */
export async function readVhdxIdentity(imagePath: string): Promise<VhdxIdentity> {
	const handle = await open(imagePath, "r");
	try {
		const layout = await readLayout(handle, imagePath);
		const { primary } = await readGpt(handle, layout, imagePath);
		return {
			diskGuid: readGuid(primary.header, 56),
			virtualDiskId: readGuid(await readAt(handle, layout.virtualDiskIdOffset, 16), 0),
			partitions: partitionsOf(primary),
		};
	} finally {
		await handle.close();
	}
}

/**
 * Gives a VHDX image `target`'s identity, in place and without attaching it. Writes nothing when the image already
 * carries it. Refuses, writing nothing, when the image's log isn't clean, it is a differencing disk, or its partition
 * table can't be rewritten in place.
 */
export async function setVhdxIdentity(
	imagePath: string,
	target: VhdxIdentityTarget,
): Promise<{ readonly changed: boolean }> {
	const handle = await open(imagePath, "r+");
	try {
		const layout = await readLayout(handle, imagePath);
		const { primary, backup } = await readGpt(handle, layout, imagePath);
		const virtualDiskId = readGuid(await readAt(handle, layout.virtualDiskIdOffset, 16), 0);
		const same =
			readGuid(primary.header, 56) === target.diskGuid &&
			readGuid(backup.header, 56) === target.diskGuid &&
			virtualDiskId === target.virtualDiskId &&
			partitionsOf(primary).every((p) => p.uniqueGuid === target.partitionGuid(p.index));
		if (same) return { changed: false };

		// The VHDX format requires new write GUIDs in a newer header before the file's data changes.
		const header = Buffer.from(layout.current.bytes);
		header.writeBigUInt64LE(layout.current.sequence + 1n, 8);
		writeGuid(header, 16, guidFromBytes(randomBytes(16)));
		writeGuid(header, 32, guidFromBytes(randomBytes(16)));
		header.writeUInt32LE(0, 4);
		header.writeUInt32LE(vhdxCrc32c(header), 4);
		await writeAt(handle, HEADER_OFFSETS[1 - layout.current.slot]!, header);
		await handle.datasync();

		// Backup copy first: if this stops part way, the primary copy is still whole and consistent.
		const newBackup = withIdentity(backup, target);
		await writePieces(handle, backup.entriesPieces, newBackup.entries);
		await writePieces(handle, backup.headerPieces, newBackup.header);
		await handle.datasync();
		const newPrimary = withIdentity(primary, target);
		await writePieces(handle, primary.entriesPieces, newPrimary.entries);
		await writePieces(handle, primary.headerPieces, newPrimary.header);
		const id = Buffer.alloc(16);
		writeGuid(id, 0, target.virtualDiskId);
		await writeAt(handle, layout.virtualDiskIdOffset, id);
		await handle.datasync();
		return { changed: true };
	} finally {
		await handle.close();
	}
}
