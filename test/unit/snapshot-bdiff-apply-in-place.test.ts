import assert from "node:assert/strict";
import {
	copyFileSync,
	linkSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockdiffApply, blockdiffCreate } from "@bastani/atomic-natives";
import { afterEach, describe, test, vi } from "vitest";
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

	test("refuses a writable hard-linked file before writing anything, leaving both links intact", async () => {
		const dir = tempDir();
		const base = join(dir, "base.img");
		const target = join(dir, "target.img");
		writeFileSync(base, Buffer.alloc(4 * KIB4, 7));
		writeFileSync(target, Buffer.alloc(4 * KIB4, 8));
		const layer = join(dir, "layer.bdiff");
		await blockdiffCreate({ bdiffOutput: layer, targetFile: target, baseFile: base, engine: "content" });
		const alias = join(dir, "alias.img");
		linkSync(base, alias);
		const refusal = await applyBdiffInPlace(base, layer).then(
			() => assert.fail("expected a refusal"),
			(error: unknown) => error,
		);
		assert.ok(isSnapshotError(refusal));
		assert.equal(refusal.code, "corrupt");
		assert.match(refusal.message, /refusing in-place write to a hard-linked file/u);
		assert.ok(readFileSync(base).equals(Buffer.alloc(4 * KIB4, 7)));
		assert.ok(readFileSync(alias).equals(Buffer.alloc(4 * KIB4, 7)));
	});

	test("refuses when the file at the path was replaced with another file of the same size", async () => {
		const dir = tempDir();
		const base = join(dir, "base.img");
		const target = join(dir, "target.img");
		writeFileSync(base, Buffer.alloc(4 * KIB4, 7));
		writeFileSync(target, Buffer.alloc(4 * KIB4, 8));
		const layer = join(dir, "layer.bdiff");
		await blockdiffCreate({ bdiffOutput: layer, targetFile: target, baseFile: base, engine: "content" });
		const st = statSync(base, { bigint: true });
		const replacement = join(dir, "replacement.img");
		writeFileSync(replacement, Buffer.alloc(4 * KIB4, 9));
		renameSync(replacement, base);
		const refusal = await applyBdiffInPlace(base, layer, {
			expectedIdentity: { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs },
		}).then(
			() => assert.fail("expected a refusal"),
			(error: unknown) => error,
		);
		assert.ok(isSnapshotError(refusal));
		assert.equal(refusal.code, "corrupt");
		assert.match(refusal.message, /changed or was replaced before in-place apply/u);
		assert.ok(readFileSync(base).equals(Buffer.alloc(4 * KIB4, 9)));
	});

	test("refuses if the pathname is replaced or hard-linked while apply is writing", async () => {
		const dir = tempDir();
		const base = join(dir, "base.img");
		const target = join(dir, "target.img");
		writeFileSync(base, Buffer.alloc(4 * KIB4, 7));
		writeFileSync(target, Buffer.alloc(4 * KIB4, 8));
		const layer = join(dir, "layer.bdiff");
		await blockdiffCreate({ bdiffOutput: layer, targetFile: target, baseFile: base, engine: "content" });
		let mutated = false;
		const midLink = join(dir, "mid-apply-link.img");
		reads.path = layer;
		reads.onRead = (position) => {
			if (mutated || position < KIB4) return;
			mutated = true;
			if (process.platform === "win32") {
				linkSync(base, midLink);
			} else {
				const replacement = join(dir, "mid-apply.img");
				writeFileSync(replacement, Buffer.alloc(4 * KIB4, 11));
				renameSync(replacement, base);
			}
		};
		const refusal = await applyBdiffInPlace(base, layer).then(
			() => assert.fail("expected a refusal"),
			(error: unknown) => error,
		);
		assert.ok(isSnapshotError(refusal));
		assert.equal(refusal.code, "corrupt");
		assert.match(refusal.message, /was replaced or hard-linked during in-place apply/u);
		if (process.platform !== "win32") {
			assert.ok(readFileSync(base).equals(Buffer.alloc(4 * KIB4, 11)));
		}
	});
});
