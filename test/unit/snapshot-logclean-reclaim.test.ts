import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";

const overrides = vi.hoisted(() => ({
	mountInfo: undefined as string | undefined,
	backingPath: undefined as string | undefined,
	backingContent: undefined as string | undefined,
	lstatUidPath: undefined as string | undefined,
	lstatUid: undefined as number | undefined,
	onLstatRecord: undefined as (() => void) | undefined,
	onAfterRecordStat: undefined as (() => void) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const readFile = ((path: Parameters<typeof actual.readFile>[0], ...rest: unknown[]) => {
		const key = typeof path === "string" ? path : undefined;
		if (key === "/proc/self/mountinfo" && overrides.mountInfo !== undefined) {
			return Promise.resolve(overrides.mountInfo);
		}
		if (key !== undefined && key === overrides.backingPath && overrides.backingContent !== undefined) {
			return Promise.resolve(overrides.backingContent);
		}
		return (actual.readFile as (...args: unknown[]) => unknown)(path, ...rest);
	}) as typeof actual.readFile;
	const lstat = ((path: Parameters<typeof actual.lstat>[0], ...rest: unknown[]) => {
		const res = (actual.lstat as (...args: unknown[]) => Promise<Awaited<ReturnType<typeof actual.lstat>>>)(
			path,
			...rest,
		);
		if (typeof path === "string" && path === overrides.lstatUidPath && overrides.lstatUid !== undefined) {
			const fakeUid = overrides.lstatUid;
			return res.then((st) =>
				Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
					uid: fakeUid,
					isDirectory: () => st.isDirectory(),
					isFile: () => st.isFile(),
					isSymbolicLink: () => st.isSymbolicLink(),
				}),
			);
		}
		if (typeof path === "string" && path.endsWith("/image") && overrides.onLstatRecord !== undefined) {
			const hook = overrides.onLstatRecord;
			overrides.onLstatRecord = undefined;
			return res.then((st) => {
				hook();
				return st;
			});
		}
		return res;
	}) as typeof actual.lstat;
	const open = (async (...args: Parameters<typeof actual.open>) => {
		const handle = await actual.open(...args);
		const path = typeof args[0] === "string" ? args[0] : undefined;
		if (path?.endsWith("/image") && overrides.onAfterRecordStat !== undefined) {
			const hook = overrides.onAfterRecordStat;
			overrides.onAfterRecordStat = undefined;
			const origStat = handle.stat.bind(handle);
			handle.stat = (async (...statArgs: Parameters<typeof handle.stat>) => {
				const st = await origStat(...statArgs);
				hook();
				return st;
			}) as typeof handle.stat;
		}
		return handle;
	}) as typeof actual.open;
	return { ...actual, readFile, lstat, open };
});

import { detachStaleLogReplayCopy } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import { isSnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

const tempDirs: string[] = [];
const savedPath = process.env.PATH;

afterEach(() => {
	process.env.PATH = savedPath;
	overrides.mountInfo = undefined;
	overrides.backingPath = undefined;
	overrides.backingContent = undefined;
	overrides.lstatUidPath = undefined;
	overrides.lstatUid = undefined;
	overrides.onLstatRecord = undefined;
	overrides.onAfterRecordStat = undefined;
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

function encodeMountInfoPath(path: string): string {
	return path.replaceAll("\\", "\\134").replaceAll(" ", "\\040").replaceAll("\t", "\\011").replaceAll("\n", "\\012");
}

function plantImpostor(dir: string, name: string): void {
	const file = join(dir, name);
	writeFileSync(
		file,
		'#!/bin/sh\ndir=$(dirname -- "$0")\nprintf \'%s\\n\' "$(basename -- "$0")" >> "$dir/impostor-ran"\nexit 0\n',
	);
	chmodSync(file, 0o755);
}

describe.skipIf(process.platform !== "linux")("reclaiming a stale log-replay copy runs only system programs", () => {
	function setupStaleMount() {
		const root = makeTempDir("atomic-logclean-path-");
		const staging = join(root, ".atomic-logclean-4194399-deadbeef-a");
		const mnt = join(staging, "mnt");
		const copy = join(root, ".atomic-checkpoint-4194399-deadbeef-a.img");
		mkdirSync(mnt, { recursive: true, mode: 0o700 });
		chmodSync(staging, 0o700);
		writeFileSync(join(staging, "image"), copy, { mode: 0o600 });

		const earlyBin = makeTempDir("atomic-logclean-early-bin-");
		const marker = join(earlyBin, "impostor-ran");
		plantImpostor(earlyBin, "sudo");
		plantImpostor(earlyBin, "umount");
		process.env.PATH = `${earlyBin}:${savedPath ?? ""}`;

		overrides.mountInfo = `101 25 7:99 / ${encodeMountInfoPath(mnt)} rw,nosuid,nodev,noexec,noatime - xfs /dev/loop99 rw\n`;
		overrides.backingPath = "/sys/block/loop99/loop/backing_file";
		overrides.backingContent = `${copy}\n`;
		return { staging, marker };
	}

	test("never runs a sudo or umount planted earlier on PATH when unmounting as a regular account", async () => {
		const { staging, marker } = setupStaleMount();
		if (process.getuid?.() === 0) {
			vi.spyOn(process, "getuid").mockReturnValue(1000);
			overrides.lstatUidPath = staging;
			overrides.lstatUid = 1000;
		}
		const error = await detachStaleLogReplayCopy(staging).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		assert.equal(existsSync(marker), false, "a planted sudo or umount on PATH was executed");
		assert.ok(isSnapshotError(error), `expected SnapshotError from system umount, got ${String(error)}`);
	});

	test("never runs an umount planted earlier on PATH when running as root", async () => {
		const { staging, marker } = setupStaleMount();
		vi.spyOn(process, "getuid").mockReturnValue(0);
		overrides.lstatUidPath = staging;
		overrides.lstatUid = 0;
		const error = await detachStaleLogReplayCopy(staging).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		assert.equal(existsSync(marker), false, "a planted umount on PATH was executed");
		assert.ok(isSnapshotError(error), `expected SnapshotError from system umount, got ${String(error)}`);
	});

	test("ignores a symlink at the image record without following it or running umount", async () => {
		const { staging, marker } = setupStaleMount();
		const record = join(staging, "image");
		const target = join(makeTempDir("atomic-logclean-target-"), "linked-image");
		writeFileSync(target, overrides.backingContent!.trim(), { mode: 0o600 });
		rmSync(record);
		symlinkSync(target, record);

		const error = await detachStaleLogReplayCopy(staging).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		assert.equal(error, undefined);
		assert.equal(existsSync(marker), false);
	});

	test("does not follow a symlink swapped in after an lstat check of the image record", async () => {
		const { staging, marker } = setupStaleMount();
		const record = join(staging, "image");
		const target = join(makeTempDir("atomic-logclean-swap-"), "linked-image");
		writeFileSync(target, overrides.backingContent!.trim(), { mode: 0o600 });
		writeFileSync(record, "placeholder", { mode: 0o600 });
		overrides.onLstatRecord = () => {
			rmSync(record);
			symlinkSync(target, record);
		};

		const error = await detachStaleLogReplayCopy(staging).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		assert.equal(error, undefined);
		assert.equal(existsSync(marker), false);
	});

	test("ignores a named pipe at the image record without blocking", { timeout: 5_000 }, async () => {
		const { staging, marker } = setupStaleMount();
		const record = join(staging, "image");
		rmSync(record);
		const mkfifo = spawnSync("mkfifo", [record]);
		assert.equal(mkfifo.status, 0, mkfifo.stderr?.toString());

		const error = await detachStaleLogReplayCopy(staging).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		assert.equal(error, undefined);
		assert.equal(existsSync(marker), false);
	});

	test("ignores an oversized image record file without reading it or running umount", async () => {
		const { staging, marker } = setupStaleMount();
		const record = join(staging, "image");
		writeFileSync(record, `${overrides.backingContent!.trim()}\n${" ".repeat(70 * 1024)}`, { mode: 0o600 });

		const error = await detachStaleLogReplayCopy(staging).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		assert.equal(error, undefined);
		assert.equal(existsSync(marker), false);
	});

	test("rejects an image record that grows past 64 KiB after handle.stat without running umount", async () => {
		const { staging, marker } = setupStaleMount();
		const record = join(staging, "image");
		const copy = overrides.backingContent!.trim();
		writeFileSync(record, `${copy}\n`, { mode: 0o600 });
		overrides.onAfterRecordStat = () => {
			writeFileSync(record, `${copy}\n${" ".repeat(64 * 1024)}`, { mode: 0o600 });
		};

		const error = await detachStaleLogReplayCopy(staging).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		assert.equal(error, undefined);
		assert.equal(existsSync(marker), false);
	});
});
