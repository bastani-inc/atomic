import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	linkSync,
	lstatSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockdiffApply, blockdiffCreate } from "@bastani/atomic-natives";
import { afterEach, describe, test, vi } from "vitest";
import { readBdiffHeader } from "../../packages/coding-agent/src/core/snapshots/bdiff-chunks.js";
import { applyBdiffInPlace, isSnapshotError } from "../../packages/coding-agent/src/core/snapshots/index.js";
import { spawnSyncCollect } from "../helpers/runtime.js";

const KIB4 = 4096;
const tempDirs: string[] = [];

/** Runs `onRead` with the position of each read of the file at `path`, before the read starts. */
const reads = vi.hoisted(() => ({ path: undefined as string | undefined, onRead: (_position: number) => {} }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		open: (async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			if (reads.path === undefined || String(args[0]) !== reads.path) return handle;
			return new Proxy(handle, {
				get(target, property) {
					if (property === "read") {
						return (buffer: Buffer, offset: number, length: number, position: number) => {
							reads.onRead(position);
							return target.read(buffer, offset, length, position);
						};
					}
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		}) as typeof actual.open,
	};
});

afterEach(() => {
	reads.path = undefined;
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-bdiff-in-place-"));
	tempDirs.push(dir);
	return dir;
}

/** A small deterministic generator, so a failing seed can be run again. */
function random(seed: number): (below: number) => number {
	let state = seed >>> 0;
	return (below) => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return (((t ^ (t >>> 14)) >>> 0) % below) >>> 0;
	};
}

/** Makes 4 KiB at `offset` of `file` a hole where the file system can (Linux), and zeros elsewhere. */
function punch(file: string, offset: number): void {
	if (process.platform === "linux") {
		const punched = spawnSyncCollect(["fallocate", "-p", "-o", String(offset), "-l", String(KIB4), file]);
		if (punched.exitCode === 0) return;
	}
	const bytes = readFileSync(file);
	bytes.fill(0, offset, Math.min(bytes.byteLength, offset + KIB4));
	writeFileSync(file, bytes);
}

/** Writes, holes and a size change at random over the image at `file`. */
async function editImage(file: string, next: (below: number) => number): Promise<void> {
	const handle = await open(file, "r+");
	try {
		const size = (await handle.stat()).size;
		for (let i = next(6); i > 0 && size > 0; i -= 1) {
			const length = 1 + next(3 * KIB4);
			const bytes = Buffer.alloc(length, 1 + next(255));
			await handle.write(bytes, 0, length, next(size));
		}
	} finally {
		await handle.close();
	}
	const size = statSync(file).size;
	for (let i = next(3); i > 0 && size >= KIB4; i -= 1) punch(file, next(Math.floor(size / KIB4)) * KIB4);
	if (next(3) === 0) truncateSync(file, next(40) * KIB4 + next(2) * next(KIB4));
}

describe("applying a .bdiff in place", () => {
	test("gives the bytes the native apply gives, layer after layer, through writes, holes and size changes", async () => {
		for (let seed = 1; seed <= 12; seed += 1) {
			const next = random(seed);
			const dir = tempDir();
			const images = [join(dir, "image-0.img")];
			writeFileSync(images[0]!, Buffer.alloc(next(32) * KIB4 + next(KIB4), seed));
			if (next(2) === 0) truncateSync(images[0]!, statSync(images[0]!).size + 8 * KIB4);
			const layers: string[] = [];
			for (let i = 1; i <= 4; i += 1) {
				const image = join(dir, `image-${i}.img`);
				copyFileSync(images[i - 1]!, image);
				await editImage(image, next);
				const layer = join(dir, `layer-${i}.bdiff`);
				await blockdiffCreate({
					bdiffOutput: layer,
					targetFile: image,
					baseFile: images[i - 1]!,
					engine: "content",
				});
				images.push(image);
				layers.push(layer);
			}

			const inPlace = join(dir, "in-place.img");
			copyFileSync(images[0]!, inPlace);
			let nativeBase = images[0]!;
			for (const [i, layer] of layers.entries()) {
				const native = join(dir, `native-${i + 1}.img`);
				await blockdiffApply({ bdiffInput: layer, targetFile: native, baseFile: nativeBase });
				nativeBase = native;
				const applied = await applyBdiffInPlace(inPlace, layer);
				const expected = readFileSync(images[i + 1]!);
				assert.equal(applied.targetSize, expected.byteLength, `seed ${seed} layer ${i + 1}`);
				assert.ok(readFileSync(native).equals(expected), `seed ${seed} layer ${i + 1}: native apply`);
				assert.ok(readFileSync(inPlace).equals(expected), `seed ${seed} layer ${i + 1}: in place`);
			}
		}
	});

	test("refuses a file that isn't the diff's base, and a diff with a bad header, before writing anything", async () => {
		const dir = tempDir();
		const base = join(dir, "base.img");
		const target = join(dir, "target.img");
		writeFileSync(base, Buffer.alloc(4 * KIB4, 7));
		writeFileSync(target, Buffer.concat([Buffer.alloc(2 * KIB4, 9), Buffer.alloc(3 * KIB4, 7)]));
		const layer = join(dir, "layer.bdiff");
		await blockdiffCreate({ bdiffOutput: layer, targetFile: target, baseFile: base, engine: "content" });

		const other = join(dir, "other.img");
		const otherBytes = Buffer.alloc(3 * KIB4, 5);
		writeFileSync(other, otherBytes);
		const wrongBase = await applyBdiffInPlace(other, layer).then(
			() => assert.fail("expected a refusal"),
			(error: unknown) => error,
		);
		assert.ok(isSnapshotError(wrongBase));
		assert.equal(wrongBase.code, "corrupt");
		assert.equal(
			wrongBase.message,
			`bdiff "${layer}" applies to a ${4 * KIB4}-byte image, but "${other}" is ${3 * KIB4} bytes; nothing was written.`,
		);
		assert.ok(readFileSync(other).equals(otherBytes));

		const broken = join(dir, "broken.bdiff");
		const brokenBytes = readFileSync(layer);
		brokenBytes.write("NOTADIFF", 0, "ascii");
		writeFileSync(broken, brokenBytes);
		const baseBytes = readFileSync(base);
		const badHeader = await applyBdiffInPlace(base, broken).then(
			() => assert.fail("expected a refusal"),
			(error: unknown) => error,
		);
		assert.ok(isSnapshotError(badHeader));
		assert.equal(badHeader.code, "corrupt");
		assert.ok(readFileSync(base).equals(baseBytes));
	});

	test("a stopped apply writes nothing", async () => {
		const dir = tempDir();
		const base = join(dir, "base.img");
		const target = join(dir, "target.img");
		writeFileSync(base, Buffer.alloc(4 * KIB4, 7));
		writeFileSync(target, Buffer.alloc(6 * KIB4, 8));
		const layer = join(dir, "layer.bdiff");
		await blockdiffCreate({ bdiffOutput: layer, targetFile: target, baseFile: base, engine: "content" });
		const stop = new AbortController();
		stop.abort(new Error("stopped"));
		await assert.rejects(applyBdiffInPlace(base, layer, { signal: stop.signal }), /stopped/u);
		assert.ok(readFileSync(base).equals(Buffer.alloc(4 * KIB4, 7)));
	});

	test("copies a range larger than its buffer whole, and a stop during a read writes nothing more", async () => {
		const dir = tempDir();
		const base = join(dir, "base.img");
		const target = join(dir, "target.img");
		const baseBytes = Buffer.alloc((3 * 1024 * KIB4) / 4, 3);
		writeFileSync(base, baseBytes);
		const targetBytes = Buffer.from(baseBytes);
		for (let i = KIB4; i < targetBytes.byteLength - KIB4; i += 1) targetBytes[i] = (i * 31 + (i >>> 12)) & 0xff;
		writeFileSync(target, targetBytes);
		const layer = join(dir, "layer.bdiff");
		await blockdiffCreate({ bdiffOutput: layer, targetFile: target, baseFile: base, engine: "content" });

		const whole = join(dir, "whole.img");
		copyFileSync(base, whole);
		await applyBdiffInPlace(whole, layer);
		assert.ok(readFileSync(whole).equals(targetBytes));

		// A stop that comes while the second buffer is being read writes nothing more: the first buffer is in the file,
		// the rest is as it was.
		const stopped = join(dir, "stopped.img");
		copyFileSync(base, stopped);
		const stop = new AbortController();
		reads.path = layer;
		reads.onRead = (position) => {
			if (position >= KIB4 + 1024 * 1024) stop.abort(new Error("stopped"));
		};
		await assert.rejects(applyBdiffInPlace(stopped, layer, { signal: stop.signal }), /stopped/u);
		const after = readFileSync(stopped);
		assert.ok(after.subarray(0, 2 * KIB4).equals(targetBytes.subarray(0, 2 * KIB4)));
		assert.ok(after.subarray(KIB4 + 1024 * 1024).equals(baseBytes.subarray(KIB4 + 1024 * 1024)));
	});

	test("refuses a path that is a link, and leaves the file it points to alone", async (context) => {
		const dir = tempDir();
		const base = join(dir, "base.img");
		const target = join(dir, "target.img");
		writeFileSync(base, Buffer.alloc(4 * KIB4, 7));
		writeFileSync(target, Buffer.alloc(4 * KIB4, 8));
		const layer = join(dir, "layer.bdiff");
		await blockdiffCreate({ bdiffOutput: layer, targetFile: target, baseFile: base, engine: "content" });
		const link = join(dir, "link.img");
		try {
			symlinkSync(base, link, "file");
		} catch {
			context.skip("this account can't make links here");
		}
		const refusal = await applyBdiffInPlace(link, layer).then(
			() => assert.fail("expected a refusal"),
			(error: unknown) => error,
		);
		assert.ok(isSnapshotError(refusal));
		assert.equal(refusal.code, "corrupt");
		assert.equal(refusal.message, `"${link}" is not a regular file; nothing was written.`);
		assert.ok(readFileSync(base).equals(Buffer.alloc(4 * KIB4, 7)));
	});

	test("told which file it must write, refuses another file at that name, or that file under a second name", async (context) => {
		const dir = tempDir();
		const staged = join(dir, "staged.img");
		const target = join(dir, "target.img");
		writeFileSync(staged, Buffer.alloc(4 * KIB4, 7));
		writeFileSync(target, Buffer.alloc(4 * KIB4, 8));
		const layer = join(dir, "layer.bdiff");
		await blockdiffCreate({ bdiffOutput: layer, targetFile: target, baseFile: staged, engine: "content" });
		const made = lstatSync(staged, { bigint: true });
		const expectFile = { dev: made.dev, ino: made.ino };
		const refusedWith = async (path: string): Promise<string> => {
			const error = await applyBdiffInPlace(path, layer, { expectFile }).then(
				() => assert.fail("expected a refusal"),
				(caught: unknown) => caught,
			);
			assert.ok(isSnapshotError(error) && error.code === "corrupt", String(error));
			return error.message;
		};
		// Another file put at the staged file's name.
		const other = join(dir, "other.img");
		writeFileSync(other, Buffer.alloc(4 * KIB4, 9));
		assert.equal(
			await refusedWith(other),
			`"${other}" is no longer the file this restore made there, or has another name too; nothing was written.`,
		);
		assert.ok(readFileSync(other).equals(Buffer.alloc(4 * KIB4, 9)));
		// The staged file itself, once it has a second name somewhere.
		try {
			linkSync(staged, join(dir, "second-name.img"));
		} catch {
			context.skip("this account can't make hard links here");
		}
		await refusedWith(staged);
		assert.ok(readFileSync(staged).equals(Buffer.alloc(4 * KIB4, 7)));
	});

	test("refuses a writable hard-linked file even without expectFile, leaving both links intact", async (context) => {
		const dir = tempDir();
		const base = join(dir, "base.img");
		const target = join(dir, "target.img");
		const alias = join(dir, "alias.img");
		writeFileSync(base, Buffer.alloc(4 * KIB4, 7));
		writeFileSync(target, Buffer.alloc(4 * KIB4, 8));
		const layer = join(dir, "layer.bdiff");
		await blockdiffCreate({ bdiffOutput: layer, targetFile: target, baseFile: base, engine: "content" });
		try {
			linkSync(base, alias);
		} catch {
			context.skip("this account can't make hard links here");
		}
		const refusal = await applyBdiffInPlace(base, layer).then(
			() => assert.fail("expected a refusal for a hard-linked file"),
			(error: unknown) => error,
		);
		assert.ok(isSnapshotError(refusal) && refusal.code === "corrupt");
		assert.ok(readFileSync(base).equals(Buffer.alloc(4 * KIB4, 7)), "original link untouched");
		assert.ok(readFileSync(alias).equals(Buffer.alloc(4 * KIB4, 7)), "hard-link alias untouched");
	});

	test("refuses when the file at the path was modified in place or replaced with another file of the same size", async () => {
		const dir = tempDir();
		const base = join(dir, "base.img");
		const target = join(dir, "target.img");
		writeFileSync(base, Buffer.alloc(4 * KIB4, 7));
		writeFileSync(target, Buffer.alloc(4 * KIB4, 8));
		const layer = join(dir, "layer.bdiff");
		await blockdiffCreate({ bdiffOutput: layer, targetFile: target, baseFile: base, engine: "content" });
		const before = lstatSync(base, { bigint: true });
		const expectFile = {
			dev: before.dev,
			ino: before.ino,
			size: before.size,
			mtimeNs: before.mtimeNs,
			ctimeNs: before.ctimeNs,
		};

		// Same inode and same size, modified in place with an updated timestamp before apply.
		writeFileSync(base, Buffer.alloc(4 * KIB4, 9));
		utimesSync(base, 1_700_000_000, 1_700_000_000);
		const modifiedRefusal = await applyBdiffInPlace(base, layer, { expectFile }).then(
			() => assert.fail("expected a refusal for an in-place modified file"),
			(error: unknown) => error,
		);
		assert.ok(isSnapshotError(modifiedRefusal) && modifiedRefusal.code === "corrupt");
		assert.ok(readFileSync(base).equals(Buffer.alloc(4 * KIB4, 9)), "modified file untouched");

		// Replaced atomically with a distinct file of the exact same size.
		const replacement = join(dir, "replacement.img");
		writeFileSync(replacement, Buffer.alloc(4 * KIB4, 10));
		renameSync(replacement, base);
		const replacedRefusal = await applyBdiffInPlace(base, layer, { expectFile }).then(
			() => assert.fail("expected a refusal for a replaced file"),
			(error: unknown) => error,
		);
		assert.ok(isSnapshotError(replacedRefusal) && replacedRefusal.code === "corrupt");
		assert.ok(readFileSync(base).equals(Buffer.alloc(4 * KIB4, 10)), "replacement file untouched");
	});

	test("refuses if the pathname is replaced or hard-linked while apply is writing", async (context) => {
		const dir = tempDir();
		const base = join(dir, "base.img");
		const target = join(dir, "target.img");
		writeFileSync(base, Buffer.alloc(4 * KIB4, 7));
		writeFileSync(target, Buffer.alloc(4 * KIB4, 8));
		const layer = join(dir, "layer.bdiff");
		await blockdiffCreate({ bdiffOutput: layer, targetFile: target, baseFile: base, engine: "content" });

		// 1. Pathname replaced with another file during apply (after target is opened and range bytes start reading).
		const { dataStartOffset } = await readBdiffHeader(layer);
		const midSwap = join(dir, "mid-swap.img");
		const other = join(dir, "other.img");
		copyFileSync(base, midSwap);
		writeFileSync(other, Buffer.alloc(4 * KIB4, 11));
		let swapped = false;
		let swapRefused = false;
		reads.path = layer;
		reads.onRead = (position) => {
			if (!swapped && position >= dataStartOffset) {
				swapped = true;
				try {
					renameSync(other, midSwap);
				} catch {
					swapRefused = true;
				}
			}
		};
		if (process.platform === "win32") {
			// Windows refuses renaming over an open file, blocking mid-apply replacement at the OS layer.
			await applyBdiffInPlace(midSwap, layer);
			assert.equal(swapped, true);
			assert.equal(swapRefused, true, "Windows refused replacing open file during apply");
			assert.ok(readFileSync(midSwap).equals(readFileSync(target)));
		} else {
			const swapErr = await applyBdiffInPlace(midSwap, layer).then(
				() => assert.fail("expected refusal after mid-apply replacement"),
				(error: unknown) => error,
			);
			assert.equal(swapped, true);
			assert.equal(swapRefused, false);
			assert.ok(isSnapshotError(swapErr) && swapErr.code === "corrupt");
			assert.ok(readFileSync(midSwap).equals(Buffer.alloc(4 * KIB4, 11)), "replacement at pathname untouched");
		}

		// 2. Hard link added to the opened file during apply.
		const midLink = join(dir, "mid-link.img");
		const secondName = join(dir, "mid-link-second.img");
		copyFileSync(base, midLink);
		let linked = false;
		let linkFailed = false;
		reads.path = layer;
		reads.onRead = (position) => {
			if (!linked && position >= dataStartOffset) {
				linked = true;
				try {
					linkSync(midLink, secondName);
				} catch {
					linkFailed = true;
				}
			}
		};
		const linkErr = await applyBdiffInPlace(midLink, layer).then(
			() => {
				if (linkFailed) return undefined;
				assert.fail("expected refusal after mid-apply hard-link");
			},
			(error: unknown) => error,
		);
		if (linkFailed) context.skip("this account can't make hard links here");
		assert.equal(linked, true);
		assert.ok(isSnapshotError(linkErr) && linkErr.code === "corrupt");
	});

	test("refuses a FIFO target immediately without blocking", async (context) => {
		if (process.platform === "win32") context.skip("POSIX FIFO test");
		const dir = tempDir();
		const base = join(dir, "base.img");
		const target = join(dir, "target.img");
		writeFileSync(base, Buffer.alloc(4 * KIB4, 7));
		writeFileSync(target, Buffer.alloc(4 * KIB4, 8));
		const layer = join(dir, "layer.bdiff");
		await blockdiffCreate({ bdiffOutput: layer, targetFile: target, baseFile: base, engine: "content" });
		const fifo = join(dir, "fifo.img");
		const mk = spawnSync("mkfifo", [fifo]);
		if (mk.status !== 0) context.skip("mkfifo unavailable");
		const err = await applyBdiffInPlace(fifo, layer).then(
			() => assert.fail("expected refusal for FIFO target"),
			(error: unknown) => error,
		);
		assert.ok(isSnapshotError(err) && err.code === "corrupt");
		unlinkSync(fifo);
	});
});
