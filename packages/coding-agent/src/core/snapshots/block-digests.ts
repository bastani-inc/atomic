/**
 * The block digests of a chain's head generation: one SHA-256 per 4 KiB block of the head's diff ranges, kept in
 * the worktree's private state folder. The next save compares its own block digests with them to find the blocks
 * that changed, so it reads and stores only those. The file names the generation it describes, and a save uses it
 * only while the chain's head is still exactly that generation.
 */

import { randomUUID } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { ImageRange, SnapshotDiffDelta } from "./bdiff-chunks.js";

export const BLOCK_DIGESTS_FILENAME = "block-digests.bin";

const MAGIC = Buffer.from("ATBLKD1\n", "ascii");
const BLOCK = 4096;
const DIGEST = 32;
const MAX_HEADER_BYTES = 4096;

/** The generation a set of block digests describes. */
export interface BlockDigestsBinding {
	readonly chain: string;
	readonly generation: number;
	readonly snapshotId: string;
	readonly manifestSha256: string;
}

/** How many 4 KiB blocks (the last one possibly partial) `ranges` hold. */
export function blockCountOf(ranges: readonly ImageRange[]): number {
	let count = 0;
	for (const r of ranges) count += Math.ceil(r.length / BLOCK);
	return count;
}

/**
 * Reads the block digests saved for `binding`, or `undefined` when there are none, they describe another generation,
 * or they don't fit `ranges` (the head's diff ranges, in order).
 */
export async function readBlockDigests(
	stateDir: string,
	binding: BlockDigestsBinding,
	ranges: readonly ImageRange[],
): Promise<Buffer | undefined> {
	let raw: Buffer;
	try {
		raw = await readFile(join(stateDir, BLOCK_DIGESTS_FILENAME));
	} catch {
		return undefined;
	}
	if (raw.byteLength < MAGIC.byteLength + 4 || !raw.subarray(0, MAGIC.byteLength).equals(MAGIC)) return undefined;
	const headerBytes = raw.readUInt32LE(MAGIC.byteLength);
	const bodyStart = MAGIC.byteLength + 4 + headerBytes;
	if (headerBytes > MAX_HEADER_BYTES || bodyStart > raw.byteLength) return undefined;
	let header: Partial<BlockDigestsBinding & { readonly blockCount: number }> | null;
	try {
		header = JSON.parse(raw.subarray(MAGIC.byteLength + 4, bodyStart).toString("utf8")) as typeof header;
	} catch {
		return undefined;
	}
	const blockCount = blockCountOf(ranges);
	if (
		typeof header !== "object" ||
		header === null ||
		header.chain !== binding.chain ||
		header.generation !== binding.generation ||
		header.snapshotId !== binding.snapshotId ||
		header.manifestSha256 !== binding.manifestSha256 ||
		header.blockCount !== blockCount ||
		raw.byteLength - bodyStart !== blockCount * DIGEST
	) {
		return undefined;
	}
	return raw.subarray(bodyStart);
}

/** Saves `digests` (one per block of the generation's diff ranges, in order) as the digests of `binding`. */
export async function writeBlockDigests(
	stateDir: string,
	binding: BlockDigestsBinding,
	digests: Buffer,
): Promise<void> {
	const header = Buffer.from(
		JSON.stringify({
			chain: binding.chain,
			generation: binding.generation,
			snapshotId: binding.snapshotId,
			manifestSha256: binding.manifestSha256,
			blockCount: digests.byteLength / DIGEST,
		}),
		"utf8",
	);
	const length = Buffer.alloc(4);
	length.writeUInt32LE(header.byteLength);
	const finalPath = join(stateDir, BLOCK_DIGESTS_FILENAME);
	const tmpPath = join(stateDir, `.${BLOCK_DIGESTS_FILENAME}.${process.pid}-${randomUUID()}.tmp`);
	const handle = await open(tmpPath, "wx", 0o600);
	try {
		await handle.writeFile(Buffer.concat([MAGIC, length, header, digests]));
		await handle.sync();
	} catch (error) {
		await handle.close().catch(() => {});
		await unlink(tmpPath).catch(() => {});
		throw error;
	}
	await handle.close();
	try {
		await rename(tmpPath, finalPath);
	} catch (error) {
		await unlink(tmpPath).catch(() => {});
		throw error;
	}
}

/** Removes any saved block digests, so the next save reads every bucket. */
export async function forgetBlockDigests(stateDir: string): Promise<void> {
	await unlink(join(stateDir, BLOCK_DIGESTS_FILENAME)).catch(() => {});
}

/**
 * The blocks of `newRanges` whose digest differs from the digest the same image block had in `oldRanges`, or that
 * `oldRanges` doesn't hold. Both digest lists hold one digest per block of their ranges, in range order.
 */
export function deltaFromBlockDigests(
	newRanges: readonly ImageRange[],
	newDigests: Buffer,
	oldRanges: readonly ImageRange[],
	oldDigests: Buffer,
): SnapshotDiffDelta {
	const changed: { offset: number; length: number }[] = [];
	let oldRange = 0;
	let oldBlockInRange = 0;
	let oldIndex = 0;
	const oldOffset = (): number =>
		oldRange < oldRanges.length ? oldRanges[oldRange]!.offset + oldBlockInRange * BLOCK : Number.POSITIVE_INFINITY;
	const advanceOld = (): void => {
		oldIndex += 1;
		oldBlockInRange += 1;
		if (oldBlockInRange * BLOCK >= oldRanges[oldRange]!.length) {
			oldRange += 1;
			oldBlockInRange = 0;
		}
	};
	let newIndex = 0;
	for (const r of newRanges) {
		for (let at = r.offset; at < r.offset + r.length; at += BLOCK) {
			while (oldOffset() < at) advanceOld();
			const same =
				oldOffset() === at &&
				newDigests.compare(
					oldDigests,
					oldIndex * DIGEST,
					(oldIndex + 1) * DIGEST,
					newIndex * DIGEST,
					(newIndex + 1) * DIGEST,
				) === 0;
			if (!same) {
				const length = Math.min(BLOCK, r.offset + r.length - at);
				const last = changed[changed.length - 1];
				if (last && last.offset + last.length === at) last.length += length;
				else changed.push({ offset: at, length });
			}
			newIndex += 1;
		}
	}
	return { changed };
}
