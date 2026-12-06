import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { gptCrc32, vhdxCrc32c, writeGuid } from "../../packages/coding-agent/src/core/snapshots/vhdx-identity.js";

export const KiB = 1024;
export const MiB = 1024 * KiB;
export const SECTOR = 512;
export const VIRTUAL_SIZE = 64 * MiB;
export const BLOCK_SIZE = MiB;
export const LAST_LBA = VIRTUAL_SIZE / SECTOR - 1;
export const ENTRIES = 128;
export const ENTRY_SIZE = 128;
export const ENTRY_SECTORS = (ENTRIES * ENTRY_SIZE) / SECTOR;
export const MSR_TYPE = "e3c9e316-0b5c-4db8-817d-f92df00215ae";
export const BASIC_DATA_TYPE = "ebd0a0a2-b9e5-4433-87c0-68b6b72699c7";
export const BASE = {
	disk: "11111111-2222-4333-8444-555555555555",
	virtualDiskId: "66666666-7777-4888-9999-aaaaaaaaaaaa",
	msr: "0a0a0a0a-0b0b-4c0c-8d0d-0e0e0e0e0e0e",
	data: "1a1a1a1a-1b1b-4c1c-9d1d-1e1e1e1e1e1e",
};

export interface Layout {
	/** File offsets of the GPT pieces, for checking which bytes a rewrite touched. */
	readonly primaryHeader: number;
	readonly primaryEntries: number;
	readonly backupHeader: number;
	readonly backupEntries: number;
	readonly virtualDiskId: number;
	readonly headerSlots: readonly [number, number];
}

/** Where the fixture keeps the VHDX structures in its file. */
export const FIXTURE_OFFSETS = {
	headers: [64 * KiB, 128 * KiB],
	regionTables: [192 * KiB, 256 * KiB],
	metadata: 2 * MiB,
	/** The metadata items' data: file parameters (8 bytes), then the virtual disk ID (16 bytes), and so on. */
	metadataItems: 2 * MiB + 64 * KiB,
	bat: 3 * MiB,
	payload: 4 * MiB,
} as const;

/**
 * Payload blocks sit 2 MiB apart in the file, with an unallocated megabyte between them, so that reading past the end of
 * one block never finds the next block's bytes.
 */
const PAYLOAD_STRIDE = 2 * MiB;

/** A Windows recovery partition, the fixture's entry in the last slot of the entry array when asked for. */
export const RECOVERY_TYPE = "de94bba4-06d1-4d40-a16a-bfd50179d6ac";
export const LAST_ENTRY_GUID = "7f7f7f7f-1111-4222-8333-444444444444";

/** The shape of the virtual disk a fixture holds. */
export interface VhdxFixtureShape {
	/** Bytes of the virtual disk: 64 MiB unless given. */
	readonly virtualSize?: number;
	/** 512 unless given. */
	readonly logicalSectorSize?: 512 | 4096;
	/** Whether the last slot of the GPT entry array holds a partition too (a recovery partition). */
	readonly lastEntryUsed?: boolean;
}

/**
 * Where the fixture puts the virtual disk's blocks: each block that holds a piece of the partition table gets a payload
 * block in the file, in the order of the blocks, from 4 MiB on. A payload block's BAT entry is at `block +
 * floor(block / chunkRatio)`, `chunkRatio` being `2^23 * logicalSectorSize / blockSize`: the BAT keeps one sector
 * bitmap entry after every `chunkRatio` payload entries (VHDX specification, section 2.5).
 */
function fixtureGeometry(shape: VhdxFixtureShape = {}) {
	const virtualSize = shape.virtualSize ?? VIRTUAL_SIZE;
	const sector = shape.logicalSectorSize ?? SECTOR;
	const lastLba = virtualSize / sector - 1;
	const entrySectors = (ENTRIES * ENTRY_SIZE) / sector;
	const chunkRatio = (2 ** 23 * sector) / BLOCK_SIZE;
	const blockOf = (lba: number) => Math.floor((lba * sector) / BLOCK_SIZE);
	const primaryBlocks = [blockOf(0), blockOf(2 + entrySectors - 1)];
	const backupBlocks = [blockOf(lastLba - entrySectors), blockOf(lastLba)];
	const allocated = [...new Set([...primaryBlocks, ...backupBlocks])].sort((a, b) => a - b);
	const fileOffsetOfLba = (lba: number): number => {
		const virtualOffset = lba * sector;
		const index = allocated.indexOf(Math.floor(virtualOffset / BLOCK_SIZE));
		return FIXTURE_OFFSETS.payload + index * PAYLOAD_STRIDE + (virtualOffset % BLOCK_SIZE);
	};
	const batIndex = (block: number) => block + Math.floor(block / chunkRatio);
	return {
		virtualSize,
		sector,
		lastLba,
		entrySectors,
		primaryBlocks,
		backupBlocks,
		allocated,
		fileOffsetOfLba,
		batIndex,
		lastEntryUsed: shape.lastEntryUsed ?? false,
	};
}

/** The file offsets of the GPT pieces of a fixture of this shape. */
export function vhdxFixtureLayout(shape: VhdxFixtureShape = {}): Layout {
	const g = fixtureGeometry(shape);
	return {
		primaryHeader: g.fileOffsetOfLba(1),
		primaryEntries: g.fileOffsetOfLba(2),
		backupHeader: g.fileOffsetOfLba(g.lastLba),
		backupEntries: g.fileOffsetOfLba(g.lastLba - g.entrySectors),
		virtualDiskId: FIXTURE_OFFSETS.metadataItems + 8,
		headerSlots: [FIXTURE_OFFSETS.headers[0], FIXTURE_OFFSETS.headers[1]],
	};
}

export const LAYOUT: Layout = vhdxFixtureLayout();

/** The file offset of virtual sector `lba` of a fixture of this shape, read from where the fixture put it. */
export function vhdxFixtureSectorOffset(shape: VhdxFixtureShape, lba: number): number {
	return fixtureGeometry(shape).fileOffsetOfLba(lba);
}

function gptHeader(
	g: ReturnType<typeof fixtureGeometry>,
	myLba: number,
	alternateLba: number,
	entriesLba: number,
	entriesCrc: number,
): Buffer {
	const h = Buffer.alloc(g.sector);
	h.write("EFI PART", 0, "latin1");
	h.writeUInt32LE(0x00010000, 8);
	h.writeUInt32LE(92, 12);
	h.writeBigUInt64LE(BigInt(myLba), 24);
	h.writeBigUInt64LE(BigInt(alternateLba), 32);
	h.writeBigUInt64LE(BigInt(2 + g.entrySectors), 40);
	h.writeBigUInt64LE(BigInt(g.lastLba - 1 - g.entrySectors), 48);
	writeGuid(h, 56, BASE.disk);
	h.writeBigUInt64LE(BigInt(entriesLba), 72);
	h.writeUInt32LE(ENTRIES, 80);
	h.writeUInt32LE(ENTRY_SIZE, 84);
	h.writeUInt32LE(entriesCrc, 88);
	h.writeUInt32LE(gptCrc32(h.subarray(0, 92)), 16);
	return h;
}

function gptEntries(g: ReturnType<typeof fixtureGeometry>): Buffer {
	const e = Buffer.alloc(ENTRIES * ENTRY_SIZE);
	const first = BigInt(2 + g.entrySectors);
	const msrSectors = BigInt((16 * MiB) / g.sector);
	writeGuid(e, 0, MSR_TYPE);
	writeGuid(e, 16, BASE.msr);
	e.writeBigUInt64LE(first, 32);
	e.writeBigUInt64LE(first + msrSectors - 1n, 40);
	e.write("Microsoft reserved partition", 56, "utf16le");
	writeGuid(e, ENTRY_SIZE, BASIC_DATA_TYPE);
	writeGuid(e, ENTRY_SIZE + 16, BASE.data);
	e.writeBigUInt64LE(first + msrSectors, ENTRY_SIZE + 32);
	e.writeBigUInt64LE(BigInt(g.lastLba - 1 - g.entrySectors), ENTRY_SIZE + 40);
	e.write("Basic data partition", ENTRY_SIZE + 56, "utf16le");
	if (g.lastEntryUsed) {
		const at = (ENTRIES - 1) * ENTRY_SIZE;
		writeGuid(e, at, RECOVERY_TYPE);
		writeGuid(e, at + 16, LAST_ENTRY_GUID);
		e.writeBigUInt64LE(BigInt(g.lastLba - 1 - g.entrySectors), at + 32);
		e.writeBigUInt64LE(BigInt(g.lastLba - 1 - g.entrySectors), at + 40);
		e.write("Recovery", at + 56, "utf16le");
	}
	return e;
}

function vhdxHeader(sequence: bigint, logGuid: string | undefined): Buffer {
	const h = Buffer.alloc(4 * KiB);
	h.write("head", 0, "latin1");
	h.writeBigUInt64LE(sequence, 8);
	writeGuid(h, 16, randomUUID());
	writeGuid(h, 32, randomUUID());
	if (logGuid) writeGuid(h, 48, logGuid);
	h.writeUInt16LE(1, 66);
	h.writeUInt32LE(MiB, 68);
	h.writeBigUInt64LE(BigInt(MiB), 72);
	h.writeUInt32LE(vhdxCrc32c(h), 4);
	return h;
}

function regionTable(): Buffer {
	const t = Buffer.alloc(64 * KiB);
	t.write("regi", 0, "latin1");
	t.writeUInt32LE(2, 8);
	writeGuid(t, 16, "2dc27766-f623-4200-9d64-115e9bfd4a08");
	t.writeBigUInt64LE(BigInt(3 * MiB), 32);
	t.writeUInt32LE(MiB, 40);
	t.writeUInt32LE(1, 44);
	writeGuid(t, 48, "8b7ca206-4790-4b9a-b8fe-575f050f886e");
	t.writeBigUInt64LE(BigInt(2 * MiB), 64);
	t.writeUInt32LE(MiB, 72);
	t.writeUInt32LE(1, 76);
	t.writeUInt32LE(vhdxCrc32c(t), 4);
	return t;
}

function metadataRegion(hasParent: boolean, g: ReturnType<typeof fixtureGeometry>): Buffer {
	const m = Buffer.alloc(MiB);
	m.write("metadata", 0, "latin1");
	const items: [string, Buffer][] = [];
	const params = Buffer.alloc(8);
	params.writeUInt32LE(BLOCK_SIZE, 0);
	params.writeUInt32LE(hasParent ? 2 : 0, 4);
	items.push(["caa16737-fa36-4d43-b3b6-33f0aa44e76b", params]);
	const id = Buffer.alloc(16);
	writeGuid(id, 0, BASE.virtualDiskId);
	items.push(["beca12ab-b2e6-4523-93ef-c309e000c746", id]);
	const size = Buffer.alloc(8);
	size.writeBigUInt64LE(BigInt(g.virtualSize), 0);
	items.push(["2fa54224-cd1b-4876-b211-5dbed83bf4b8", size]);
	const logical = Buffer.alloc(4);
	logical.writeUInt32LE(g.sector, 0);
	items.push(["8141bf1d-a96f-4709-ba47-f233a8faab5f", logical]);
	const physical = Buffer.alloc(4);
	physical.writeUInt32LE(4096, 0);
	items.push(["cda348c7-445d-4471-9cc9-e9885251c556", physical]);
	m.writeUInt16LE(items.length, 10);
	let dataAt = FIXTURE_OFFSETS.metadataItems - FIXTURE_OFFSETS.metadata;
	items.forEach(([guid, data], i) => {
		const at = 32 + i * 32;
		writeGuid(m, at, guid);
		m.writeUInt32LE(dataAt, at + 16);
		m.writeUInt32LE(data.length, at + 20);
		m.writeUInt32LE(4, at + 24);
		data.copy(m, dataAt);
		dataAt += data.length;
	});
	return m;
}

/**
 * A dynamic VHDX with a GPT disk (Microsoft reserved + basic data partition), shaped as Windows' diskpart makes them,
 * written to `path`.
 */
export function writeVhdxFixture(
	path: string,
	options: VhdxFixtureShape & {
		readonly logGuid?: string;
		readonly hasParent?: boolean;
		readonly backupAllocated?: boolean;
	} = {},
): string {
	const g = fixtureGeometry(options);
	const layout = vhdxFixtureLayout(options);
	const file = Buffer.alloc(FIXTURE_OFFSETS.payload + g.allocated.length * PAYLOAD_STRIDE);
	file.write("vhdxfile", 0, "latin1");
	file.write("atomic test", 8, "utf16le");
	vhdxHeader(2n, options.logGuid).copy(file, FIXTURE_OFFSETS.headers[0]);
	vhdxHeader(1n, options.logGuid).copy(file, FIXTURE_OFFSETS.headers[1]);
	regionTable().copy(file, FIXTURE_OFFSETS.regionTables[0]);
	regionTable().copy(file, FIXTURE_OFFSETS.regionTables[1]);
	metadataRegion(options.hasParent ?? false, g).copy(file, FIXTURE_OFFSETS.metadata);
	const backupOnly = g.backupBlocks.filter((block) => !g.primaryBlocks.includes(block));
	g.allocated.forEach((block, i) => {
		if (options.backupAllocated === false && backupOnly.includes(block)) return;
		const payloadMiB = BigInt((FIXTURE_OFFSETS.payload + i * PAYLOAD_STRIDE) / MiB);
		file.writeBigUInt64LE(6n | (payloadMiB << 20n), FIXTURE_OFFSETS.bat + g.batIndex(block) * 8);
	});
	const mbr = Buffer.alloc(g.sector);
	mbr[450] = 0xee;
	mbr.writeUInt16LE(0xaa55, 510);
	mbr.copy(file, g.fileOffsetOfLba(0));
	const entries = gptEntries(g);
	const entriesCrc = gptCrc32(entries);
	gptHeader(g, 1, g.lastLba, 2, entriesCrc).copy(file, layout.primaryHeader);
	writeAcross(file, g, 2, entries);
	if (options.backupAllocated !== false) {
		writeAcross(file, g, g.lastLba - g.entrySectors, entries);
		gptHeader(g, g.lastLba, 1, g.lastLba - g.entrySectors, entriesCrc).copy(file, layout.backupHeader);
	}
	writeFileSync(path, file);
	return path;
}

/** Writes `bytes` at virtual sector `lba` on, sector by sector, so that a range across two blocks lands in both. */
function writeAcross(file: Buffer, g: ReturnType<typeof fixtureGeometry>, lba: number, bytes: Buffer): void {
	for (let at = 0; at < bytes.length; at += g.sector) {
		bytes.copy(file, g.fileOffsetOfLba(lba + at / g.sector), at, at + g.sector);
	}
}
