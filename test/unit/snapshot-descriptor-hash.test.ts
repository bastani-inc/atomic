import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { sha256FdStreaming, sha256FileStreaming } from "../../packages/coding-agent/src/core/snapshots/index.js";

const MiB = 1024 * 1024;
const tempDirs: string[] = [];
const openFds: number[] = [];

afterEach(() => {
	while (openFds.length > 0) {
		try {
			closeSync(openFds.pop()!);
		} catch {}
	}
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-descriptor-hash-"));
	tempDirs.push(dir);
	return dir;
}

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

describe("hashing an open descriptor", () => {
	test("keeps the caller's descriptor open when hashing an open descriptor is aborted", async () => {
		const dir = makeTempDir();
		const path = join(dir, "data.bin");
		const data = Buffer.alloc(4 * MiB, 0x5a);
		writeFileSync(path, data);
		const fd = openSync(path, "r");
		openFds.push(fd);

		const controller = new AbortController();
		const reason = new Error("stop");
		const pending = sha256FdStreaming(fd, controller.signal);
		controller.abort(reason);
		await assert.rejects(pending, (error) => error === reason);

		assert.equal(fstatSync(fd).size, data.byteLength);
		assert.deepEqual(await sha256FdStreaming(fd), { size: data.byteLength, sha256: sha256(data) });
	});

	test("keeps the caller's descriptor open when reading it fails", async () => {
		const dir = makeTempDir();
		const fd = openSync(join(dir, "write-only.bin"), "w");
		openFds.push(fd);

		await assert.rejects(sha256FdStreaming(fd), { code: "EBADF" });
		assert.equal(fstatSync(fd).size, 0);
	});

	test("hashes files larger than one read, from the first byte, the same way by path and by descriptor", async () => {
		const dir = makeTempDir();
		const path = join(dir, "data.bin");
		const data = Buffer.alloc(3 * MiB + 7);
		for (let i = 0; i < data.byteLength; i += 1) {
			data[i] = (i * 31 + (i >>> 12)) & 0xff;
		}
		writeFileSync(path, data);
		const fd = openSync(path, "r");
		openFds.push(fd);

		const expected = { size: data.byteLength, sha256: sha256(data) };
		assert.deepEqual(await sha256FileStreaming(path), expected);
		assert.deepEqual(await sha256FdStreaming(fd), expected);
	});

	test("with a limit, reads one byte past it at most, and all of a file that fits", async () => {
		const dir = makeTempDir();
		const path = join(dir, "data.bin");
		const data = Buffer.alloc(3 * MiB + 7, 0x3c);
		writeFileSync(path, data);
		const fd = openSync(path, "r");
		openFds.push(fd);

		assert.deepEqual(await sha256FdStreaming(fd, undefined, { limitBytes: MiB }), {
			size: MiB + 1,
			sha256: sha256(data.subarray(0, MiB + 1)),
		});
		const whole = { size: data.byteLength, sha256: sha256(data) };
		assert.deepEqual(await sha256FdStreaming(fd, undefined, { limitBytes: data.byteLength }), whole);
		assert.deepEqual(await sha256FdStreaming(fd, undefined, { limitBytes: data.byteLength - 1 }), whole);
	});
});
