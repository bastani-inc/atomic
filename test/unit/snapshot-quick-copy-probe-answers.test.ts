import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { probeQuickImageCopy } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";

/**
 * The file system under a probed folder: how its quick (reflink) copy of the probe file ends, which device the folder
 * is on, and what happens to the folder while it is probed. A copy that doesn't fail makes a plain copy, as a file
 * system that makes quick copies would.
 */
const disk = vi.hoisted(() => ({
	/** How the next quick copies of a probe file fail (with this error code, or with none); `undefined` copies. */
	copyFails: undefined as { readonly code?: string } | undefined,
	/** The probe files a quick copy was asked of, in order. */
	copied: [] as string[],
	/**
	 * The device a folder reports instead of its own, as when another file system is mounted there. Read without
	 * `bigint`, a number above 2^53 loses its last digits, as Node's own `Stats` does.
	 */
	devices: new Map<string, bigint>(),
	/** Runs when a folder's device is read, before it is. */
	onDeviceRead: undefined as ((path: string) => void) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const copyFile = (async (
		source: Parameters<typeof actual.copyFile>[0],
		destination: Parameters<typeof actual.copyFile>[1],
		mode?: number,
	) => {
		if (!String(source).includes(".atomic-copy-probe-")) return await actual.copyFile(source, destination, mode);
		disk.copied.push(String(source));
		if (disk.copyFails !== undefined) {
			throw Object.assign(new Error("the copy failed"), disk.copyFails.code ? { code: disk.copyFails.code } : {});
		}
		return await actual.copyFile(source, destination);
	}) as typeof actual.copyFile;
	const lstat = (async (path: Parameters<typeof actual.lstat>[0], options?: { readonly bigint?: boolean }) => {
		// The probe reads the folder's device with options; finding the nearest folder that exists reads it without.
		if (options !== undefined) disk.onDeviceRead?.(String(path));
		const st = await (actual.lstat as (...args: unknown[]) => Promise<import("node:fs").Stats>)(
			path,
			...(options === undefined ? [] : [options]),
		);
		const dev = disk.devices.get(String(path));
		if (dev === undefined) return st;
		return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
			dev: options?.bigint ? dev : Number(dev),
		});
	}) as typeof actual.lstat;
	return { ...actual, copyFile, lstat };
});

const tempDirs: string[] = [];

afterEach(() => {
	disk.copyFails = undefined;
	disk.copied.length = 0;
	disk.devices.clear();
	disk.onDeviceRead = undefined;
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function newFolder(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-probe-answers-")));
	tempDirs.push(dir);
	return dir;
}

/** How many quick copies were asked of probe files in `dir`. */
function copiesIn(dir: string): number {
	return disk.copied.filter((source) => source.startsWith(`${dir}/`)).length;
}

// Linux's probe copies with copyFile, which these tests stand in for; Windows and macOS clone through the native module.
describe.skipIf(process.platform !== "linux")("what the quick-copy probe keeps of its answer", () => {
	test("keeps a no-quick-copy answer when the copy failed because the file system can't make quick copies", async () => {
		for (const code of ["EOPNOTSUPP", "ENOTSUP", "EXDEV", "EINVAL", "ENOSYS", "ENOTTY"]) {
			const dir = newFolder();
			disk.copyFails = { code };
			assert.equal((await probeQuickImageCopy(dir)).supported, false, code);

			disk.copyFails = undefined;
			assert.equal((await probeQuickImageCopy(dir)).supported, false, `${code}: the answer is kept`);
			assert.equal(copiesIn(dir), 1, code);
		}
	});

	test("asks again next time when the copy failed for another reason, or for none it gave", async () => {
		for (const failure of [{ code: "EIO" }, { code: "ENOSPC" }, { code: "EACCES" }, {}]) {
			const dir = newFolder();
			disk.copyFails = failure;
			assert.equal((await probeQuickImageCopy(dir)).supported, false, String(failure.code));

			disk.copyFails = undefined;
			assert.equal((await probeQuickImageCopy(dir)).supported, true, String(failure.code));
			assert.equal(copiesIn(dir), 2, String(failure.code));
		}
	});

	test("asks again about a folder that is now on another disk", async () => {
		const dir = newFolder();
		disk.copyFails = { code: "EOPNOTSUPP" };
		assert.equal((await probeQuickImageCopy(dir)).supported, false);

		// Another file system is mounted at the folder now, and that one makes quick copies.
		disk.copyFails = undefined;
		disk.devices.set(dir, 4242n);
		assert.equal((await probeQuickImageCopy(dir)).supported, true);
		assert.equal(copiesIn(dir), 2);
	});

	test("tells apart devices whose numbers only differ past what a plain number holds", async () => {
		const dir = newFolder();
		disk.devices.set(dir, 2n ** 60n + 1n);
		disk.copyFails = { code: "EOPNOTSUPP" };
		assert.equal((await probeQuickImageCopy(dir)).supported, false);

		disk.copyFails = undefined;
		disk.devices.set(dir, 2n ** 60n + 2n);
		assert.equal((await probeQuickImageCopy(dir)).supported, true);
	});

	test("answers for a folder removed while it is probed, and asks again once the folder is back", async () => {
		const dir = newFolder();
		disk.onDeviceRead = (path) => {
			if (path !== dir) return;
			disk.onDeviceRead = undefined;
			rmdirSync(dir);
		};
		assert.deepEqual(await probeQuickImageCopy(dir), { supported: false, dir });

		mkdirSync(dir);
		assert.equal((await probeQuickImageCopy(dir)).supported, true);
		assert.equal(copiesIn(dir), 1);
	});
});
