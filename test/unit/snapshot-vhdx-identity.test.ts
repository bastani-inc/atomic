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
} from "../../packages/coding-agent/src/core/snapshots/vhdx-identity.js";
import {
	BASE,
	BASIC_DATA_TYPE,
	ENTRIES,
	ENTRY_SECTORS,
	ENTRY_SIZE,
	KiB,
	LAST_LBA,
	LAYOUT,
	MSR_TYPE,
	SECTOR,
	writeVhdxFixture,
} from "../helpers/vhdx-fixture.ts";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** A dynamic VHDX with a GPT disk (Microsoft reserved + basic data partition), shaped as Windows' diskpart makes them. */
function buildVhdx(
	options: { readonly logGuid?: string; readonly hasParent?: boolean; readonly backupAllocated?: boolean } = {},
): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-vhdx-id-"));
	tempDirs.push(dir);
	return writeVhdxFixture(join(dir, "worktree.vhdx"), options);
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

	test("a chain's images keep the identity earlier versions gave them", () => {
		const a = chainVhdxIdentity("chain-a");
		// What images of chain-a carry since chain identities began; a different value would make Windows see them as
		// other disks.
		assert.deepEqual(
			[a.diskGuid, a.virtualDiskId, a.partitionGuid(0), a.partitionGuid(1)],
			[
				"149bf5a6-2a82-481b-b5cc-757da734ae0d",
				"9f036735-0ddb-4a49-b276-b0b1fa04c467",
				"8eb9949c-0a76-4157-80f1-9a6336d1a508",
				"e3f49fd1-13fb-4eda-9927-d4f763046e8f",
			],
		);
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
