import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	closeSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	readSync,
	realpathSync,
	rmSync,
	statSync,
	truncateSync,
	writeSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { isSnapshotError } from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	chainVhdxIdentity,
	gptCrc32,
	randomVhdxIdentity,
	readGuid,
	readVhdxIdentity,
	setVhdxIdentity,
	type VhdxIdentity,
	vhdxCrc32c,
	writeGuid,
} from "../../packages/coding-agent/src/core/snapshots/vhdx-identity.js";
import {
	BASE,
	FIXTURE_OFFSETS,
	KiB,
	LAST_LBA,
	LAYOUT,
	type Layout,
	MiB,
	RECOVERY_TYPE,
	type VhdxFixtureShape,
	vhdxFixtureLayout,
	vhdxFixtureSectorOffset,
	writeVhdxFixture,
} from "../helpers/vhdx-fixture.ts";

const RECREATE =
	"Re-create the worktree from its base with `atomic snapshots init --base BASE_ID --worktree DIR`, or restore its chain into a new folder with `atomic snapshots restore --chain CHAIN_ID --into DIR`.";
/** Chain "chain-a"'s identity, as every version of Atomic gives it: SHA-256 of a fixed prefix, the purpose and the chain. */
const CHAIN_A = {
	disk: "149bf5a6-2a82-481b-b5cc-757da734ae0d",
	virtualDiskId: "9f036735-0ddb-4a49-b276-b0b1fa04c467",
	partition0: "8eb9949c-0a76-4157-80f1-9a6336d1a508",
	partition1: "e3f49fd1-13fb-4eda-9927-d4f763046e8f",
	partition127: "6d27ffea-a73e-4aae-8034-cb7662ea6334",
};
const TARGET = chainVhdxIdentity("chain-a");
/** A VHDX log GUID: a header that names one has log entries that weren't written back. */
const LOG_GUID = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(options: Parameters<typeof writeVhdxFixture>[1] = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-vhdx-damaged-"));
	tempDirs.push(dir);
	return writeVhdxFixture(join(dir, "worktree.vhdx"), options);
}

function readBytes(path: string, offset: number, length: number): Buffer {
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.alloc(length);
		readSync(fd, buf, 0, length, offset);
		return buf;
	} finally {
		closeSync(fd);
	}
}

function writeBytes(path: string, offset: number, bytes: Uint8Array): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, bytes, 0, bytes.length, offset);
	} finally {
		closeSync(fd);
	}
}

function sha256(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Changes one VHDX header (slot 0 or 1), then gives it a matching checksum unless `keepChecksum`. */
function changeVhdxHeader(path: string, slot: 0 | 1, change: (header: Buffer) => void, keepChecksum = false): void {
	const offset = FIXTURE_OFFSETS.headers[slot];
	const header = readBytes(path, offset, 4 * KiB);
	change(header);
	if (!keepChecksum) {
		header.writeUInt32LE(0, 4);
		header.writeUInt32LE(vhdxCrc32c(header), 4);
	}
	writeBytes(path, offset, header);
}

/** Changes one region table (0 or 1), then gives it a matching checksum unless `keepChecksum`. */
function changeRegionTable(path: string, index: 0 | 1, change: (table: Buffer) => void, keepChecksum = false): void {
	const offset = FIXTURE_OFFSETS.regionTables[index];
	const table = readBytes(path, offset, 64 * KiB);
	change(table);
	if (!keepChecksum) {
		table.writeUInt32LE(0, 4);
		table.writeUInt32LE(vhdxCrc32c(table), 4);
	}
	writeBytes(path, offset, table);
}

/** Changes the metadata table (the first 64 KiB of the metadata region). */
function changeMetadataTable(path: string, change: (table: Buffer) => void): void {
	const table = readBytes(path, FIXTURE_OFFSETS.metadata, 64 * KiB);
	change(table);
	writeBytes(path, FIXTURE_OFFSETS.metadata, table);
}

/**
 * Changes one GPT header (one 512-byte sector), then gives it a matching checksum over its declared size unless
 * `keepChecksum`.
 */
function changeGptHeader(
	path: string,
	which: "primary" | "backup",
	change: (header: Buffer) => void,
	options: { readonly keepChecksum?: boolean; readonly layout?: Layout } = {},
): void {
	const offset = (options.layout ?? LAYOUT)[which === "primary" ? "primaryHeader" : "backupHeader"];
	const header = readBytes(path, offset, 512);
	change(header);
	if (!options.keepChecksum) {
		header.writeUInt32LE(0, 16);
		header.writeUInt32LE(gptCrc32(header.subarray(0, Math.min(header.readUInt32LE(12), 512))), 16);
	}
	writeBytes(path, offset, header);
}

/** Changes both GPT entry arrays the same way, and gives both headers the matching checksums. */
function changeGptEntries(path: string, change: (entries: Buffer) => void): void {
	for (const which of ["primary", "backup"] as const) {
		const at = LAYOUT[which === "primary" ? "primaryEntries" : "backupEntries"];
		const entries = readBytes(path, at, 128 * 128);
		change(entries);
		writeBytes(path, at, entries);
		changeGptHeader(path, which, (header) => header.writeUInt32LE(gptCrc32(entries), 88));
	}
}

async function refusal(promise: Promise<unknown>): Promise<Error & { code?: string; retryable?: boolean }> {
	try {
		await promise;
	} catch (error) {
		assert.ok(error instanceof Error, String(error));
		return error;
	}
	assert.fail("expected a refusal");
}

/** Both reading and setting the identity refuse with this detail and fix, and the image is left as it was. */
async function refusedAsDamaged(path: string, detail: string, fix = RECREATE): Promise<void> {
	const message = `Can't set the disk identity of the worktree image "${path}": ${detail} ${fix}`;
	const read = await refusal(readVhdxIdentity(path));
	assert.ok(isSnapshotError(read), String(read));
	assert.equal(read.code, "corrupt");
	assert.equal(read.retryable, false);
	assert.equal(read.message, message);

	const before = sha256(path);
	const set = await refusal(setVhdxIdentity(path, TARGET));
	assert.equal(set.message, message);
	assert.equal(sha256(path), before);
}

/** The identity chain "chain-a" gives an image, with its partition in the last entry slot when it has one. */
function chainA(lastEntryUsed = false): VhdxIdentity {
	return {
		diskGuid: CHAIN_A.disk,
		virtualDiskId: CHAIN_A.virtualDiskId,
		partitions: [
			{ index: 0, typeGuid: "e3c9e316-0b5c-4db8-817d-f92df00215ae", uniqueGuid: CHAIN_A.partition0 },
			{ index: 1, typeGuid: "ebd0a0a2-b9e5-4433-87c0-68b6b72699c7", uniqueGuid: CHAIN_A.partition1 },
			...(lastEntryUsed ? [{ index: 127, typeGuid: RECOVERY_TYPE, uniqueGuid: CHAIN_A.partition127 }] : []),
		],
	};
}

/** Gives the image chain "chain-a"'s identity, and checks that each GPT copy alone now holds it. */
async function givesChainAToEachCopy(path: string, shape: VhdxFixtureShape = {}): Promise<void> {
	const layout = vhdxFixtureLayout(shape);
	const sector = shape.logicalSectorSize ?? 512;
	const want = chainA(shape.lastEntryUsed);
	assert.deepEqual(await setVhdxIdentity(path, TARGET), { changed: true });
	assert.deepEqual(await readVhdxIdentity(path), want);
	for (const lost of ["primaryHeader", "backupHeader"] as const) {
		const kept = readBytes(path, layout[lost], sector);
		writeBytes(path, layout[lost], Buffer.alloc(sector));
		assert.deepEqual(await readVhdxIdentity(path), want, `with only the other copy than ${lost}`);
		writeBytes(path, layout[lost], kept);
	}
}

describe("the identity of a chain's images", () => {
	test("is the same in every version of Atomic", () => {
		assert.equal(TARGET.diskGuid, CHAIN_A.disk);
		assert.equal(TARGET.virtualDiskId, CHAIN_A.virtualDiskId);
		assert.equal(TARGET.partitionGuid(0), CHAIN_A.partition0);
		assert.equal(TARGET.partitionGuid(1), CHAIN_A.partition1);
	});

	test("an image of no chain keeps one fresh GUID per partition", () => {
		const fresh = randomVhdxIdentity();
		const other = randomVhdxIdentity();

		assert.equal(fresh.partitionGuid(1), fresh.partitionGuid(1));
		assert.notEqual(fresh.partitionGuid(0), fresh.partitionGuid(1));
		assert.notEqual(fresh.partitionGuid(0), other.partitionGuid(0));
		assert.notEqual(fresh.diskGuid, other.diskGuid);
		assert.match(fresh.partitionGuid(0), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
	});

	test("a GUID is written only from 32 hex digits, with or without braces and dashes", () => {
		const buf = Buffer.alloc(16);
		writeGuid(buf, 0, "{149BF5A6-2A82-481B-B5CC-757DA734AE0D}");
		assert.equal(readGuid(buf, 0), CHAIN_A.disk);
		for (const bad of [
			"x149bf5a62a82481bb5cc757da734ae0d",
			"149bf5a62a82481bb5cc757da734ae0dx",
			"149bf5a62a82481bb5cc757da734ae0",
		]) {
			assert.throws(() => writeGuid(buf, 0, bad), { message: `Not a GUID: ${bad}` });
		}
	});
});

describe("a VHDX whose disk identity can't be set is refused, and left as it was", () => {
	test("a file that isn't a VHDX", async () => {
		const path = fixture();
		writeBytes(path, 0, Buffer.from("vhdxfilx", "latin1"));

		await refusedAsDamaged(path, "it is not a VHDX file.");
	});

	for (const [damage, change, keepChecksum] of [
		["signature", (h: Buffer) => h.write("heap", 0, "latin1"), false],
		["checksum", (h: Buffer) => h.writeUInt8(h.readUInt8(200) ^ 1, 200), true],
		["version", (h: Buffer) => h.writeUInt16LE(2, 66), false],
	] as const) {
		test(`both VHDX headers with a wrong ${damage}`, async () => {
			const path = fixture();
			changeVhdxHeader(path, 0, change, keepChecksum);
			changeVhdxHeader(path, 1, change, keepChecksum);

			await refusedAsDamaged(path, "neither VHDX header is valid.");
		});
	}

	// MS-VHDX section 2.2.2 names no current header when both carry the same sequence number. The fixture's headers
	// always differ in their write GUIDs.
	for (const [what, change] of [
		["", () => {}],
		[", the second with a VHDX log that holds changes", (h: Buffer) => writeGuid(h, 48, LOG_GUID)],
	] as const) {
		test(`two different VHDX headers with the same sequence number${what}`, async () => {
			const path = fixture();
			changeVhdxHeader(path, 1, (h) => {
				h.writeBigUInt64LE(2n, 8);
				change(h);
			});

			await refusedAsDamaged(
				path,
				"its two VHDX headers have the same sequence number but differ, so Atomic can't tell which is current.",
			);
		});
	}

	test("a VHDX log that holds changes, with what to do about it", async () => {
		const path = fixture({ logGuid: LOG_GUID });
		const before = sha256(path);

		const error = await refusal(setVhdxIdentity(path, TARGET));

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "io");
		assert.equal(error.retryable, false);
		assert.equal(
			error.message,
			`Can't set the disk identity of the worktree image "${path}": its VHDX log holds changes that weren't written back (it was not detached cleanly). ` +
				"Attach and detach it once in an administrator shell (Mount-DiskImage, then Dismount-DiskImage), then run the command again.",
		);
		assert.equal(sha256(path), before);
	});

	for (const [damage, change, keepChecksum] of [
		["signature", (t: Buffer) => t.write("regx", 0, "latin1"), false],
		["checksum", (t: Buffer) => t.writeUInt8(t.readUInt8(1000) ^ 1, 1000), true],
		["count over 2047 entries", (t: Buffer) => t.writeUInt32LE(2048, 8), false],
	] as const) {
		test(`both region tables with a wrong ${damage}`, async () => {
			const path = fixture();
			changeRegionTable(path, 0, change, keepChecksum);
			changeRegionTable(path, 1, change, keepChecksum);

			await refusedAsDamaged(path, "its VHDX region table is missing or damaged.");
		});
	}

	for (const [missing, at] of [
		["block allocation table", 16],
		["metadata region", 48],
	] as const) {
		test(`a region table without the ${missing}`, async () => {
			const path = fixture();
			for (const index of [0, 1] as const) {
				changeRegionTable(path, index, (t) => writeGuid(t, at, "00000000-1111-4222-8333-444444444444"));
			}

			await refusedAsDamaged(path, "its VHDX region table is missing or damaged.");
		});
	}

	test("metadata without its signature", async () => {
		const path = fixture();
		changeMetadataTable(path, (t) => t.write("metadatx", 0, "latin1"));

		await refusedAsDamaged(path, "its VHDX metadata is damaged.");
	});

	test("metadata whose table counts fewer entries than the items it needs", async () => {
		const path = fixture();
		// The items are the file parameters, virtual disk ID, size, logical sector size and physical sector size.
		changeMetadataTable(path, (t) => t.writeUInt16LE(3, 10));

		await refusedAsDamaged(path, "its VHDX metadata is incomplete.");
	});

	test("metadata whose item is shorter than its value", async () => {
		const path = fixture();
		changeMetadataTable(path, (t) => t.writeUInt32LE(4, 32 + 2 * 32 + 20));

		await refusedAsDamaged(path, "its VHDX metadata is incomplete.");
	});

	test("a differencing VHDX, with what to use instead", async () => {
		await refusedAsDamaged(
			fixture({ hasParent: true }),
			"it is a differencing VHDX, which worktree images never are.",
			"Point the worktree at a dynamic or fixed VHDX, or re-create it from its base with `atomic snapshots init --base BASE_ID --worktree DIR`.",
		);
	});

	for (const [what, offset, value] of [
		["a block size under 1 MiB", 0, 512 * KiB],
		["a block size over 256 MiB", 0, 512 * MiB],
		["a block size that isn't a power of two", 0, 3 * MiB],
		["a logical sector size other than 512 or 4096 bytes", 32, 1024],
	] as const) {
		test(`a VHDX with ${what}`, async () => {
			const path = fixture();
			const bytes = Buffer.alloc(4);
			bytes.writeUInt32LE(value, 0);
			writeBytes(path, FIXTURE_OFFSETS.metadataItems + offset, bytes);

			await refusedAsDamaged(path, "its VHDX block or sector size is not valid.");
		});
	}

	for (const [where, lba] of [
		["at the primary header", 1n],
		["past the end of the disk", BigInt(LAST_LBA + 1)],
	] as const) {
		test(`a primary GPT header that puts the backup ${where}`, async () => {
			const path = fixture();
			changeGptHeader(path, "primary", (h) => h.writeBigUInt64LE(lba, 32));

			await refusedAsDamaged(path, "its backup GPT header lies past the end of the disk.");
		});
	}

	test("two GPT copies whose entry arrays are both damaged", async () => {
		const path = fixture();
		for (const at of [LAYOUT.primaryEntries, LAYOUT.backupEntries]) writeBytes(path, at + 60, Buffer.from("x"));

		await refusedAsDamaged(path, "both GPT copies are damaged.");
	});

	test("a GPT copy whose entry array is damaged, beside a backup copy that is gone", async () => {
		const path = fixture();
		writeBytes(path, LAYOUT.primaryEntries + 60, Buffer.from("x"));
		writeBytes(path, LAYOUT.backupHeader, Buffer.alloc(512));

		await refusedAsDamaged(path, "both GPT copies are damaged.");
	});

	test("two whole GPT copies that list different numbers of entries", async () => {
		// A disk whose copies hold 4096 entries each, then a backup copy of only its first 128 entries: still a whole
		// copy whose own entry array lies past the last usable sector, differing from the primary only in its count.
		const shape = { entryCount: 4096 };
		const path = fixture(shape);
		const layout = vhdxFixtureLayout(shape);
		const entries = readBytes(path, layout.primaryEntries, 128 * 128);
		const entriesLba = LAST_LBA - 32;
		for (let i = 0; i < 32; i += 1) {
			writeBytes(path, vhdxFixtureSectorOffset(shape, entriesLba + i), entries.subarray(i * 512, (i + 1) * 512));
		}
		changeGptHeader(
			path,
			"backup",
			(h) => {
				assert.ok(h.readBigUInt64LE(48) < BigInt(entriesLba), "the entries lie past the last usable sector");
				h.writeBigUInt64LE(BigInt(entriesLba), 72);
				h.writeUInt32LE(128, 80);
				h.writeUInt32LE(gptCrc32(entries), 88);
			},
			{ layout },
		);

		await refusedAsDamaged(path, "its primary and backup GPT copies hold different partition tables.");
	});

	test("two whole GPT copies with the same entries whose headers name different last usable sectors", async () => {
		const path = fixture();
		// The data partition, in entry 1, ends one sector early in both copies, so the backup header can name one fewer
		// usable sector and its copy stays whole.
		changeGptEntries(path, (e) => e.writeBigUInt64LE(e.readBigUInt64LE(128 + 40) - 1n, 128 + 40));
		changeGptHeader(path, "backup", (h) => {
			h.writeBigUInt64LE(h.readBigUInt64LE(48) - 1n, 48);
			const entries = readBytes(path, LAYOUT.backupEntries, 128 * 128);
			assert.ok(
				entries.readBigUInt64LE(128 + 40) <= h.readBigUInt64LE(48),
				"the partition ends within the usable sectors",
			);
		});

		await refusedAsDamaged(path, "its primary and backup GPT copies hold different partition tables.");
	});

	test("a disk without a GPT partition table", async () => {
		const path = fixture();
		for (const at of [LAYOUT.primaryHeader, LAYOUT.backupHeader]) writeBytes(path, at, Buffer.alloc(512));

		await refusedAsDamaged(path, "the disk has no GPT partition table.");
	});

	test("a file cut short is refused, not read forever", { timeout: 10_000 }, async () => {
		const path = fixture();
		truncateSync(path, FIXTURE_OFFSETS.headers[1] + 4 * KiB);

		await assert.rejects(readVhdxIdentity(path), { message: `short read at ${FIXTURE_OFFSETS.regionTables[0]}` });
	});
});

describe("a VHDX whose structures are damaged but recoverable gets the identity", () => {
	test("from the other VHDX header when the current one is damaged, writing the next header over the damaged one", async () => {
		const path = fixture();
		changeVhdxHeader(path, 0, (h) => h.writeUInt8(h.readUInt8(200) ^ 1, 200), true);

		await givesChainAToEachCopy(path);

		const rewritten = readBytes(path, FIXTURE_OFFSETS.headers[0], 4 * KiB);
		assert.equal(rewritten.toString("latin1", 0, 4), "head");
		assert.equal(rewritten.readBigUInt64LE(8), 2n, "the next sequence number after the other header's 1");
	});

	for (const [current, other] of [
		[0, 1],
		[1, 0],
	] as const) {
		test(`from the header with the higher sequence number in slot ${current}, writing the next one over the other`, async () => {
			const path = fixture();
			changeVhdxHeader(path, current, (h) => h.writeBigUInt64LE(5n, 8));
			// Taken as current, the other header would refuse: its log holds changes.
			changeVhdxHeader(path, other, (h) => {
				h.writeBigUInt64LE(4n, 8);
				writeGuid(h, 48, LOG_GUID);
			});
			const kept = readBytes(path, FIXTURE_OFFSETS.headers[current], 4 * KiB);

			await givesChainAToEachCopy(path);

			assert.ok(readBytes(path, FIXTURE_OFFSETS.headers[current], 4 * KiB).equals(kept));
			const next = readBytes(path, FIXTURE_OFFSETS.headers[other], 4 * KiB);
			assert.equal(next.readBigUInt64LE(8), 6n);
			assert.equal(readGuid(next, 48), readGuid(kept, 48), "the log GUID of the current header");
		});
	}

	test("from either of two byte-identical headers, as Disk2VHD writes them, replacing one and keeping the other", async () => {
		const path = fixture();
		const first = readBytes(path, FIXTURE_OFFSETS.headers[0], 4 * KiB);
		writeBytes(path, FIXTURE_OFFSETS.headers[1], first);

		await givesChainAToEachCopy(path);

		const headers = FIXTURE_OFFSETS.headers.map((at) => readBytes(path, at, 4 * KiB));
		assert.equal(headers.filter((h) => h.equals(first)).length, 1, "one header is as it was");
		assert.deepEqual(headers.map((h) => h.readBigUInt64LE(8)).sort(), [2n, 3n]);
	});

	test("writing new file and data write GUIDs into the header it adds", async () => {
		const path = fixture();
		const before = readBytes(path, FIXTURE_OFFSETS.headers[0], 4 * KiB);

		await setVhdxIdentity(path, TARGET);

		const added = readBytes(path, FIXTURE_OFFSETS.headers[1], 4 * KiB);
		assert.equal(added.readBigUInt64LE(8), 3n);
		assert.notEqual(readGuid(added, 16), readGuid(before, 16), "file write GUID");
		assert.notEqual(readGuid(added, 32), readGuid(before, 32), "data write GUID");
	});

	test("from the second region table when the first is damaged", async () => {
		const path = fixture();
		changeRegionTable(path, 0, (t) => t.write("regx", 0, "latin1"));

		await givesChainAToEachCopy(path);
	});

	test("with region tables that use every one of their 2047 entries", async () => {
		const path = fixture();
		for (const index of [0, 1] as const) changeRegionTable(path, index, (t) => t.writeUInt32LE(2047, 8));

		await givesChainAToEachCopy(path);
	});

	test("with a metadata table that counts more entries than fit, reading only those that fit", async () => {
		const path = fixture();
		changeMetadataTable(path, (t) => {
			// The logical sector size item moves to the last entry that fits in the 64 KiB table.
			t.copy(t, 32 + 2046 * 32, 32 + 3 * 32, 32 + 4 * 32);
			t.fill(0, 32 + 3 * 32, 32 + 4 * 32);
			t.writeUInt16LE(0xffff, 10);
		});

		await givesChainAToEachCopy(path);
	});

	test("with a metadata region declared larger than the file", async () => {
		const path = fixture();
		for (const index of [0, 1] as const) changeRegionTable(path, index, (t) => t.writeUInt32LE(0xfff00000, 72));

		await givesChainAToEachCopy(path);
	});

	for (const [damage, change] of [
		["signature", (h: Buffer) => h.write("EFI PARX", 0, "latin1")],
		["header size under 92 bytes", (h: Buffer) => h.writeUInt32LE(91, 12)],
		["header size over one sector", (h: Buffer) => h.writeUInt32LE(513, 12)],
		["entry size under 128 bytes", (h: Buffer) => h.writeUInt32LE(64, 84)],
		["entry size that isn't a multiple of 8", (h: Buffer) => h.writeUInt32LE(132, 84)],
		["entry count over 4096", (h: Buffer) => h.writeUInt32LE(4097, 80)],
	] as const) {
		test(`from the backup GPT copy when the primary header has a wrong ${damage}`, async () => {
			const path = fixture();
			changeGptHeader(path, "primary", (h) => {
				change(h);
				// The entry array checksum the changed shape would need, so that only the header's own checks catch it.
				const count = h.readUInt32LE(80);
				const size = h.readUInt32LE(84);
				h.writeUInt32LE(gptCrc32(readBytes(path, LAYOUT.primaryEntries, count * size)), 88);
			});

			await givesChainAToEachCopy(path);
			const primary = readBytes(path, LAYOUT.primaryHeader, 512);
			assert.equal(primary.toString("latin1", 0, 8), "EFI PART");
			assert.deepEqual(
				[primary.readUInt32LE(12), primary.readUInt32LE(80), primary.readUInt32LE(84)],
				[92, 128, 128],
			);
		});
	}

	test("from the backup GPT copy when the primary header's checksum doesn't match its fields", async () => {
		const path = fixture();
		changeGptHeader(path, "primary", (h) => h.writeBigUInt64LE(40n, 40), { keepChecksum: true });

		await givesChainAToEachCopy(path);
		assert.equal(readBytes(path, LAYOUT.primaryHeader, 512).readBigUInt64LE(40), 34n);
	});

	test("from the backup GPT copy when the damaged primary header points its entries far past the disk", async () => {
		const path = fixture();
		changeGptHeader(
			path,
			"primary",
			(h) => {
				h.write("EFI PARX", 0, "latin1");
				h.writeBigUInt64LE(1n << 50n, 72);
			},
			{ keepChecksum: true },
		);

		await givesChainAToEachCopy(path);
	});

	test("from the backup GPT copy when the whole primary header puts its entries in a part of the VHDX that isn't allocated", async () => {
		const path = fixture();
		// Sector 20480 is 10 MiB into the disk, a block the fixture doesn't allocate; the header's checksum still matches.
		changeGptHeader(path, "primary", (h) => h.writeBigUInt64LE(20480n, 72));

		await givesChainAToEachCopy(path);
	});

	test("with GPT headers that declare a whole sector as their size", async () => {
		const path = fixture();
		for (const which of ["primary", "backup"] as const) changeGptHeader(path, which, (h) => h.writeUInt32LE(512, 12));

		await givesChainAToEachCopy(path);
	});

	for (const torn of ["primary", "backup"] as const) {
		test(`rebuilding a ${torn} copy whose header and entries are both gone`, async () => {
			const path = fixture();
			const at = torn === "primary" ? LAYOUT.primaryHeader : LAYOUT.backupHeader;
			const entries = torn === "primary" ? LAYOUT.primaryEntries : LAYOUT.backupEntries;
			writeBytes(path, at, Buffer.alloc(512));
			writeBytes(path, entries, Buffer.alloc(128 * 128));

			await givesChainAToEachCopy(path);
		});
	}

	test("skipping an unused partition entry that holds a unique GUID", async () => {
		const path = fixture();
		changeGptEntries(path, (entries) => writeGuid(entries, 2 * 128 + 16, "5c5c5c5c-1111-4222-8333-444444444444"));

		assert.deepEqual(
			(await readVhdxIdentity(path)).partitions.map((p) => p.index),
			[0, 1],
		);
		await givesChainAToEachCopy(path);
	});
});

describe("a VHDX that already carries some of the identity", () => {
	for (const differs of ["disk GUID", "virtual disk ID", "data partition GUID"] as const) {
		test(`is rewritten when only its ${differs} differs`, async () => {
			const path = fixture();
			await setVhdxIdentity(path, {
				diskGuid: differs === "disk GUID" ? BASE.disk : CHAIN_A.disk,
				virtualDiskId: differs === "virtual disk ID" ? BASE.virtualDiskId : CHAIN_A.virtualDiskId,
				partitionGuid: (index) =>
					index === 0 ? CHAIN_A.partition0 : differs === "data partition GUID" ? BASE.data : CHAIN_A.partition1,
			});

			assert.deepEqual(await setVhdxIdentity(path, TARGET), { changed: true });
			assert.deepEqual(await readVhdxIdentity(path), chainA());
		});
	}

	test("is repaired when it carries the identity but its primary copy is damaged", async () => {
		const path = fixture();
		await setVhdxIdentity(path, TARGET);
		changeGptHeader(path, "primary", (h) => h.writeBigUInt64LE(40n, 40), { keepChecksum: true });

		assert.deepEqual(await setVhdxIdentity(path, TARGET), { changed: true });
		assert.equal(readBytes(path, LAYOUT.primaryHeader, 512).readBigUInt64LE(40), 34n);
	});
});

describe("disks of every shape Windows makes get the identity in both GPT copies", () => {
	for (const [what, shape] of [
		["4096-byte sectors", { logicalSectorSize: 4096 }],
		["over 4 GiB, whose backup copy lies past the first chunk of the block table", { virtualSize: 8 * 1024 * MiB }],
		[
			"a size that splits the backup entry array across two blocks, and a partition in its last slot",
			{ virtualSize: 64 * MiB + 8 * KiB, lastEntryUsed: true },
		],
	] as const satisfies readonly (readonly [string, VhdxFixtureShape])[]) {
		test(`a disk with ${what}`, async () => {
			const path = fixture(shape);

			assert.equal((await readVhdxIdentity(path)).diskGuid, BASE.disk);
			await givesChainAToEachCopy(path, shape);

			// The backup entry array, read sector by sector from where the disk keeps each one.
			const sector = shape.logicalSectorSize ?? 512;
			const lastLba = (shape.virtualSize ?? 64 * MiB) / sector - 1;
			const sectors = (128 * 128) / sector;
			const entries = Buffer.concat(
				Array.from({ length: sectors }, (_, i) =>
					readBytes(path, vhdxFixtureSectorOffset(shape, lastLba - sectors + i), sector),
				),
			);
			const header = readBytes(path, vhdxFixtureLayout(shape).backupHeader, sector);
			assert.equal(gptCrc32(entries), header.readUInt32LE(88), "the backup entry array is whole where it lies");
			assert.equal(readGuid(entries, 1 * 128 + 16), CHAIN_A.partition1);
		});
	}
});

describe("the edges of what a VHDX may hold", () => {
	test("a file cut short partway through a structure is refused as cut short, not read from elsewhere", async () => {
		const path = fixture();
		truncateSync(path, FIXTURE_OFFSETS.regionTables[0] + 100);

		await assert.rejects(readVhdxIdentity(path), { message: `short read at ${FIXTURE_OFFSETS.regionTables[0]}` });
	});

	test("a write the file system cuts short is finished from where it stopped", async () => {
		const path = fixture();
		// File systems may write only part of what they are asked to (FUSE, NFS, or a write that reaches the file size
		// limit). Here every write of more than one byte writes only its first half.
		const probe = await open(path, "r");
		const fileHandle = Object.getPrototypeOf(probe) as {
			write: (
				this: unknown,
				buffer: Uint8Array,
				offset: number,
				length: number,
				position: number,
			) => Promise<unknown>;
		};
		await probe.close();
		const write = fileHandle.write;
		let cut = 0;
		fileHandle.write = function (buffer, offset, length, position) {
			if (length <= 1) return write.call(this, buffer, offset, length, position);
			cut += 1;
			return write.call(this, buffer, offset, Math.floor(length / 2), position);
		};
		try {
			await givesChainAToEachCopy(path);
		} finally {
			fileHandle.write = write;
		}
		assert.ok(cut > 0, "the rewrite's writes were cut short");
		const next = readBytes(path, FIXTURE_OFFSETS.headers[1], 4 * KiB);
		assert.equal(next.readBigUInt64LE(8), 3n);
		const checked = Buffer.from(next);
		checked.writeUInt32LE(0, 4);
		assert.equal(vhdxCrc32c(checked), next.readUInt32LE(4), "the new header is whole");
	});

	test("a VHDX with 256 MiB blocks, the largest the format allows, gets the identity", async () => {
		// One 256 MiB block, from 4 MiB in the file to 260 MiB, holds the whole 64 MiB disk.
		const shape = { blockSize: 256 * MiB };
		const path = fixture(shape);
		assert.equal(vhdxFixtureLayout(shape).backupHeader, FIXTURE_OFFSETS.payload + 64 * MiB - 512);
		assert.ok(statSync(path).size >= FIXTURE_OFFSETS.payload + 256 * MiB, "the file holds the whole block");

		await givesChainAToEachCopy(path, shape);
	});

	test("a GPT whose entry arrays hold 4096 entries, the most Atomic reads, gets the identity", async () => {
		const shape = { entryCount: 4096 };
		const path = fixture(shape);

		await givesChainAToEachCopy(path, shape);
	});

	test.skipIf(process.platform !== "linux")(
		"reading or setting the identity leaves neither image open, whether it succeeds or refuses",
		async () => {
			const path = fixture();
			const damaged = fixture();
			for (const at of [LAYOUT.primaryHeader, LAYOUT.backupHeader]) writeBytes(damaged, at, Buffer.alloc(512));
			// /proc shows each descriptor's file by its path with every link resolved.
			const images = [realpathSync(path), realpathSync(damaged)];
			/** The descriptors of this process that refer to either image. */
			const openImages = () =>
				readdirSync("/proc/self/fd").flatMap((fd) => {
					try {
						const target = readlinkSync(join("/proc/self/fd", fd));
						return images.includes(target) ? [target] : [];
					} catch {
						return [];
					}
				});
			await readVhdxIdentity(path);
			await setVhdxIdentity(path, TARGET);
			await refusal(readVhdxIdentity(damaged));
			await refusal(setVhdxIdentity(damaged, TARGET));
			assert.deepEqual(openImages(), []);
		},
	);
});
