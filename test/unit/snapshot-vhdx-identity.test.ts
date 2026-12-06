import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	chainVhdxIdentity,
	gptCrc32,
	gptWriteOrder,
	readGuid,
	readVhdxIdentity,
	setVhdxIdentity,
	vhdxCrc32c,
	writeGuid,
} from "../../packages/coding-agent/src/core/snapshots/vhdx-identity.js";

const KiB = 1024;
const MiB = 1024 * KiB;
const SECTOR = 512;
const VIRTUAL_SIZE = 64 * MiB;
const BLOCK_SIZE = MiB;
const LAST_LBA = VIRTUAL_SIZE / SECTOR - 1;
const ENTRIES = 128;
const ENTRY_SIZE = 128;
const ENTRY_SECTORS = (ENTRIES * ENTRY_SIZE) / SECTOR;
const MSR_TYPE = "e3c9e316-0b5c-4db8-817d-f92df00215ae";
const BASIC_DATA_TYPE = "ebd0a0a2-b9e5-4433-87c0-68b6b72699c7";
const BASE = {
	disk: "11111111-2222-4333-8444-555555555555",
	virtualDiskId: "66666666-7777-4888-9999-aaaaaaaaaaaa",
	msr: "0a0a0a0a-0b0b-4c0c-8d0d-0e0e0e0e0e0e",
	data: "1a1a1a1a-1b1b-4c1c-9d1d-1e1e1e1e1e1e",
};

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface Layout {
	/** File offsets of the GPT pieces, for checking which bytes a rewrite touched. */
	readonly primaryHeader: number;
	readonly primaryEntries: number;
	readonly backupHeader: number;
	readonly backupEntries: number;
	readonly virtualDiskId: number;
	readonly headerSlots: readonly [number, number];
}

const PAYLOAD_FIRST = 4 * MiB;
const PAYLOAD_LAST = 5 * MiB;

function fileOffsetOfLba(lba: number): number {
	const virtualOffset = lba * SECTOR;
	const block = Math.floor(virtualOffset / BLOCK_SIZE);
	const base = block === 0 ? PAYLOAD_FIRST : PAYLOAD_LAST;
	return base + (virtualOffset % BLOCK_SIZE);
}

const LAYOUT: Layout = {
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

/** A dynamic VHDX with a GPT disk (Microsoft reserved + basic data partition), shaped as Windows' diskpart makes them. */
function buildVhdx(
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
	const dir = mkdtempSync(join(tmpdir(), "atomic-vhdx-id-"));
	tempDirs.push(dir);
	const path = join(dir, "worktree.vhdx");
	writeFileSync(path, file);
	return path;
}

function sha256(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

describe("VHDX disk identity", () => {
	test("its checksums match the published check values", () => {
		const check = Buffer.from("123456789", "ascii");
		assert.equal(gptCrc32(check), 0xcbf43926);
		assert.equal(vhdxCrc32c(check), 0xe3069283);
	});

	test("reads a GUID in the mixed-endian layout Windows writes", () => {
		const bytes = Buffer.from("33221100554477668899aabbccddeeff", "hex");
		assert.equal(readGuid(bytes, 0), "00112233-4455-6677-8899-aabbccddeeff");
	});

	test("reads the identity an image carries without attaching it", async () => {
		const image = buildVhdx();
		const identity = await readVhdxIdentity(image);
		assert.equal(identity.diskGuid, BASE.disk);
		assert.equal(identity.virtualDiskId, BASE.virtualDiskId);
		assert.deepEqual(identity.partitions, [
			{ index: 0, typeGuid: MSR_TYPE, uniqueGuid: BASE.msr },
			{ index: 1, typeGuid: BASIC_DATA_TYPE, uniqueGuid: BASE.data },
		]);
	});

	test("two chains get different identities and one chain always the same", () => {
		const a = chainVhdxIdentity("chain-a");
		const again = chainVhdxIdentity("chain-a");
		const b = chainVhdxIdentity("chain-b");
		assert.equal(a.diskGuid, again.diskGuid);
		assert.equal(a.partitionGuid(1), again.partitionGuid(1));
		assert.notEqual(a.diskGuid, b.diskGuid);
		assert.notEqual(a.partitionGuid(1), b.partitionGuid(1));
		assert.notEqual(a.partitionGuid(0), a.partitionGuid(1));
		assert.match(a.partitionGuid(1), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
	});

	test("gives a clone of a base its chain's identity, and both GPT copies stay valid", async () => {
		const image = buildVhdx();
		const target = chainVhdxIdentity("chain-a");
		assert.deepEqual(await setVhdxIdentity(image, target), { changed: true });
		const identity = await readVhdxIdentity(image);
		assert.equal(identity.diskGuid, target.diskGuid);
		assert.equal(identity.virtualDiskId, target.virtualDiskId);
		assert.deepEqual(
			identity.partitions.map((p) => [p.index, p.typeGuid, p.uniqueGuid]),
			[
				[0, MSR_TYPE, target.partitionGuid(0)],
				[1, BASIC_DATA_TYPE, target.partitionGuid(1)],
			],
		);
		const file = readFileSync(image);
		const backup = file.subarray(LAYOUT.backupHeader, LAYOUT.backupHeader + SECTOR);
		const backupCheck = Buffer.from(backup.subarray(0, 92));
		const backupCrc = backupCheck.readUInt32LE(16);
		backupCheck.writeUInt32LE(0, 16);
		assert.equal(gptCrc32(backupCheck), backupCrc);
		assert.equal(readGuid(backup, 56), target.diskGuid);
		assert.equal(
			gptCrc32(file.subarray(LAYOUT.backupEntries, LAYOUT.backupEntries + ENTRIES * ENTRY_SIZE)),
			backup.readUInt32LE(88),
		);
		const newer = file.subarray(LAYOUT.headerSlots[1], LAYOUT.headerSlots[1] + 4 * KiB);
		assert.equal(newer.readBigUInt64LE(8), 3n);
		const newerCheck = Buffer.from(newer);
		const newerCrc = newerCheck.readUInt32LE(4);
		newerCheck.writeUInt32LE(0, 4);
		assert.equal(vhdxCrc32c(newerCheck), newerCrc);
	});

	test("a rewrite changes only the identity fields, their checksums and the VHDX header it must update", async () => {
		const image = buildVhdx();
		const before = readFileSync(image);
		await setVhdxIdentity(image, chainVhdxIdentity("chain-a"));
		const after = readFileSync(image);
		const allowed: [number, number][] = [
			[LAYOUT.headerSlots[1], LAYOUT.headerSlots[1] + 4 * KiB],
			[LAYOUT.virtualDiskId, LAYOUT.virtualDiskId + 16],
		];
		for (const header of [LAYOUT.primaryHeader, LAYOUT.backupHeader]) {
			allowed.push([header + 16, header + 20], [header + 56, header + 72], [header + 88, header + 92]);
		}
		for (const entries of [LAYOUT.primaryEntries, LAYOUT.backupEntries]) {
			allowed.push([entries + 16, entries + 32], [entries + ENTRY_SIZE + 16, entries + ENTRY_SIZE + 32]);
		}
		let changed = 0;
		for (let i = 0; i < before.length; i++) {
			if (before[i] === after[i]) continue;
			changed++;
			assert.ok(
				allowed.some(([from, to]) => i >= from && i < to),
				`byte ${i} changed outside the identity fields`,
			);
		}
		assert.ok(changed > 0);
	});

	test("a second rewrite for the same chain writes nothing", async () => {
		const image = buildVhdx();
		await setVhdxIdentity(image, chainVhdxIdentity("chain-a"));
		const hash = sha256(image);
		assert.deepEqual(await setVhdxIdentity(image, chainVhdxIdentity("chain-a")), { changed: false });
		assert.equal(sha256(image), hash);
	});

	test("refuses an image whose VHDX log wasn't written back, and leaves it untouched", async () => {
		const image = buildVhdx({ logGuid: randomUUID() });
		const hash = sha256(image);
		await assert.rejects(setVhdxIdentity(image, chainVhdxIdentity("chain-a")), (error: Error & { code?: string }) => {
			assert.equal(error.code, "io");
			assert.match(error.message, /log/u);
			return true;
		});
		assert.equal(sha256(image), hash);
	});

	test("refuses a differencing VHDX, and leaves it untouched", async () => {
		const image = buildVhdx({ hasParent: true });
		const hash = sha256(image);
		await assert.rejects(setVhdxIdentity(image, chainVhdxIdentity("chain-a")), /differencing/u);
		assert.equal(sha256(image), hash);
	});

	test("refuses when the backup partition table isn't allocated in the file, and leaves it untouched", async () => {
		const image = buildVhdx({ backupAllocated: false });
		const hash = sha256(image);
		await assert.rejects(setVhdxIdentity(image, chainVhdxIdentity("chain-a")), /isn't allocated/u);
		assert.equal(sha256(image), hash);
	});

	test("a damaged primary partition table is rebuilt from the backup copy, as Windows repairs it", async () => {
		const image = buildVhdx();
		const file = readFileSync(image);
		const originalStart = file.readBigUInt64LE(LAYOUT.primaryEntries + 32);
		file[LAYOUT.primaryEntries + 32] ^= 0xff;
		writeFileSync(image, file);

		await setVhdxIdentity(image, chainVhdxIdentity("chain-a"));

		const after = readFileSync(image);
		assert.equal(after.readBigUInt64LE(LAYOUT.primaryEntries + 32), originalStart);
		assert.ok(
			after
				.subarray(LAYOUT.primaryEntries, LAYOUT.primaryEntries + ENTRIES * ENTRY_SIZE)
				.equals(after.subarray(LAYOUT.backupEntries, LAYOUT.backupEntries + ENTRIES * ENTRY_SIZE)),
		);
		assert.equal((await readVhdxIdentity(image)).diskGuid, chainVhdxIdentity("chain-a").diskGuid);
	});

	test("a rewrite interrupted after the backup copy is completed by the next one", async () => {
		const image = buildVhdx();
		const whole = buildVhdx();
		await setVhdxIdentity(whole, chainVhdxIdentity("chain-a"));
		const done = readFileSync(whole);
		const torn = readFileSync(image);
		done.copy(torn, LAYOUT.backupEntries, LAYOUT.backupEntries, LAYOUT.backupEntries + ENTRIES * ENTRY_SIZE);
		done.copy(torn, LAYOUT.backupHeader, LAYOUT.backupHeader, LAYOUT.backupHeader + SECTOR);
		writeFileSync(image, torn);

		assert.deepEqual(await setVhdxIdentity(image, chainVhdxIdentity("chain-a")), { changed: true });

		const after = readFileSync(image);
		for (const [from, to] of [
			[LAYOUT.primaryHeader, LAYOUT.primaryHeader + SECTOR],
			[LAYOUT.primaryEntries, LAYOUT.primaryEntries + ENTRIES * ENTRY_SIZE],
			[LAYOUT.backupHeader, LAYOUT.backupHeader + SECTOR],
			[LAYOUT.backupEntries, LAYOUT.backupEntries + ENTRIES * ENTRY_SIZE],
			[LAYOUT.virtualDiskId, LAYOUT.virtualDiskId + 16],
		] as const) {
			assert.ok(after.subarray(from, to).equals(done.subarray(from, to)), `bytes ${from}..${to} differ`);
		}
	});

	test("a backup header torn part way is rebuilt from the primary copy", async () => {
		const image = buildVhdx();
		const file = readFileSync(image);
		file.fill(0, LAYOUT.backupHeader, LAYOUT.backupHeader + SECTOR);
		writeFileSync(image, file);

		await setVhdxIdentity(image, chainVhdxIdentity("chain-a"));

		const after = readFileSync(image);
		const backup = after.subarray(LAYOUT.backupHeader, LAYOUT.backupHeader + SECTOR);
		assert.equal(backup.toString("latin1", 0, 8), "EFI PART");
		assert.equal(backup.readBigUInt64LE(24), BigInt(LAST_LBA));
		assert.equal(backup.readBigUInt64LE(32), 1n);
		assert.equal(backup.readBigUInt64LE(72), BigInt(LAST_LBA - ENTRY_SECTORS));
		const check = Buffer.from(backup.subarray(0, 92));
		const crc = check.readUInt32LE(16);
		check.writeUInt32LE(0, 16);
		assert.equal(gptCrc32(check), crc);
	});

	test("a torn primary is written first while the backup is the only whole copy; otherwise the backup goes first", () => {
		assert.deepEqual(gptWriteOrder(false), ["primary", "backup"]);
		assert.deepEqual(gptWriteOrder(true), ["backup", "primary"]);
	});

	test("an image whose only whole copy is the backup is repaired, and both copies end up whole", async () => {
		const image = buildVhdx();
		const file = readFileSync(image);
		file.fill(0, LAYOUT.primaryHeader, LAYOUT.primaryHeader + SECTOR);
		writeFileSync(image, file);

		await setVhdxIdentity(image, chainVhdxIdentity("chain-a"));

		const after = readFileSync(image);
		const primary = after.subarray(LAYOUT.primaryHeader, LAYOUT.primaryHeader + SECTOR);
		assert.equal(primary.toString("latin1", 0, 8), "EFI PART");
		assert.equal(primary.readBigUInt64LE(24), 1n);
		assert.equal(primary.readBigUInt64LE(32), BigInt(LAST_LBA));
		assert.equal(primary.readBigUInt64LE(72), 2n);
		const check = Buffer.from(primary.subarray(0, 92));
		const crc = check.readUInt32LE(16);
		check.writeUInt32LE(0, 16);
		assert.equal(gptCrc32(check), crc);
		assert.equal((await readVhdxIdentity(image)).diskGuid, chainVhdxIdentity("chain-a").diskGuid);
	});

	test("refuses two whole copies that hold different partition tables, and leaves the image untouched", async () => {
		const image = buildVhdx();
		const file = readFileSync(image);
		const entries = Buffer.from(file.subarray(LAYOUT.backupEntries, LAYOUT.backupEntries + ENTRIES * ENTRY_SIZE));
		entries.writeBigUInt64LE(35n, 32);
		entries.copy(file, LAYOUT.backupEntries);
		file.writeUInt32LE(gptCrc32(entries), LAYOUT.backupHeader + 88);
		file.writeUInt32LE(0, LAYOUT.backupHeader + 16);
		file.writeUInt32LE(
			gptCrc32(file.subarray(LAYOUT.backupHeader, LAYOUT.backupHeader + 92)),
			LAYOUT.backupHeader + 16,
		);
		writeFileSync(image, file);
		const hash = sha256(image);

		await assert.rejects(setVhdxIdentity(image, chainVhdxIdentity("chain-a")), (error: Error & { code?: string }) => {
			assert.equal(error.code, "corrupt");
			assert.match(error.message, /different partition tables/u);
			assert.match(error.message, /atomic snapshots init --base BASE_ID/u);
			return true;
		});
		assert.equal(sha256(image), hash);
	});
});
