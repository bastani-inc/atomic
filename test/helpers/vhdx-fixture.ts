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

export const PAYLOAD_FIRST = 4 * MiB;
export const PAYLOAD_LAST = 5 * MiB;

function fileOffsetOfLba(lba: number): number {
	const virtualOffset = lba * SECTOR;
	const block = Math.floor(virtualOffset / BLOCK_SIZE);
	const base = block === 0 ? PAYLOAD_FIRST : PAYLOAD_LAST;
	return base + (virtualOffset % BLOCK_SIZE);
}

export const LAYOUT: Layout = {
	primaryHeader: fileOffsetOfLba(1),
	primaryEntries: fileOffsetOfLba(2),
	backupHeader: fileOffsetOfLba(LAST_LBA),
	backupEntries: fileOffsetOfLba(LAST_LBA - ENTRY_SECTORS),
	virtualDiskId: 2 * MiB + 64 * KiB + 8,
	headerSlots: [64 * KiB, 128 * KiB],
};

function gptHeader(myLba: number, alternateLba: number, entriesLba: number, entriesCrc: number): Buffer {
	const h = Buffer.alloc(SECTOR);
	h.write("EFI PART", 0, "latin1");
	h.writeUInt32LE(0x00010000, 8);
	h.writeUInt32LE(92, 12);
	h.writeBigUInt64LE(BigInt(myLba), 24);
	h.writeBigUInt64LE(BigInt(alternateLba), 32);
	h.writeBigUInt64LE(34n, 40);
	h.writeBigUInt64LE(BigInt(LAST_LBA - 33), 48);
	writeGuid(h, 56, BASE.disk);
	h.writeBigUInt64LE(BigInt(entriesLba), 72);
	h.writeUInt32LE(ENTRIES, 80);
	h.writeUInt32LE(ENTRY_SIZE, 84);
	h.writeUInt32LE(entriesCrc, 88);
	h.writeUInt32LE(gptCrc32(h.subarray(0, 92)), 16);
	return h;
}

function gptEntries(): Buffer {
	const e = Buffer.alloc(ENTRIES * ENTRY_SIZE);
	writeGuid(e, 0, MSR_TYPE);
	writeGuid(e, 16, BASE.msr);
	e.writeBigUInt64LE(34n, 32);
	e.writeBigUInt64LE(34n + 32767n, 40);
	e.write("Microsoft reserved partition", 56, "utf16le");
	writeGuid(e, ENTRY_SIZE, BASIC_DATA_TYPE);
	writeGuid(e, ENTRY_SIZE + 16, BASE.data);
	e.writeBigUInt64LE(34n + 32768n, ENTRY_SIZE + 32);
	e.writeBigUInt64LE(BigInt(LAST_LBA - 33), ENTRY_SIZE + 40);
	e.write("Basic data partition", ENTRY_SIZE + 56, "utf16le");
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

function metadataRegion(hasParent: boolean): Buffer {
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
	size.writeBigUInt64LE(BigInt(VIRTUAL_SIZE), 0);
	items.push(["2fa54224-cd1b-4876-b211-5dbed83bf4b8", size]);
	const logical = Buffer.alloc(4);
	logical.writeUInt32LE(SECTOR, 0);
	items.push(["8141bf1d-a96f-4709-ba47-f233a8faab5f", logical]);
	const physical = Buffer.alloc(4);
	physical.writeUInt32LE(4096, 0);
	items.push(["cda348c7-445d-4471-9cc9-e9885251c556", physical]);
	m.writeUInt16LE(items.length, 10);
	let dataAt = 64 * KiB;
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

/** A dynamic VHDX with a GPT disk (Microsoft reserved + basic data partition), shaped as Windows' diskpart makes them, written to `path`. */
export function writeVhdxFixture(
	path: string,
	options: { readonly logGuid?: string; readonly hasParent?: boolean; readonly backupAllocated?: boolean } = {},
): string {
	const file = Buffer.alloc(6 * MiB);
	file.write("vhdxfile", 0, "latin1");
	file.write("atomic test", 8, "utf16le");
	vhdxHeader(2n, options.logGuid).copy(file, 64 * KiB);
	vhdxHeader(1n, options.logGuid).copy(file, 128 * KiB);
	regionTable().copy(file, 192 * KiB);
	regionTable().copy(file, 256 * KiB);
	metadataRegion(options.hasParent ?? false).copy(file, 2 * MiB);
	const blocks = VIRTUAL_SIZE / BLOCK_SIZE;
	file.writeBigUInt64LE(6n | (4n << 20n), 3 * MiB);
	if (options.backupAllocated !== false) file.writeBigUInt64LE(6n | (5n << 20n), 3 * MiB + (blocks - 1) * 8);
	const mbr = Buffer.alloc(SECTOR);
	mbr[450] = 0xee;
	mbr.writeUInt16LE(0xaa55, 510);
	mbr.copy(file, PAYLOAD_FIRST);
	const entries = gptEntries();
	const entriesCrc = gptCrc32(entries);
	gptHeader(1, LAST_LBA, 2, entriesCrc).copy(file, LAYOUT.primaryHeader);
	entries.copy(file, LAYOUT.primaryEntries);
	if (options.backupAllocated !== false) {
		entries.copy(file, LAYOUT.backupEntries);
		gptHeader(LAST_LBA, 1, LAST_LBA - ENTRY_SECTORS, entriesCrc).copy(file, LAYOUT.backupHeader);
	}
	writeFileSync(path, file);
	return path;
}
