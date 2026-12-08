import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import {
	assertNoReadOnlyCheckMounted,
	confirmLinuxLoopDetachedOrRefusal,
	createDefaultMountController,
	imageMayBeAttached,
	linuxLoopDeviceLetGo,
	remountAfterFailedRelease,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";
import { tempOwnerTag } from "../../packages/coding-agent/src/core/snapshots/markers.ts";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.ts";

/** Encodes Linux major/minor numbers into a 64-bit `dev_t` matching `deviceNumbers`. */
function makeDev(major: bigint, minor: bigint): bigint {
	return (minor & 0xffn) | ((major & 0xfffn) << 8n) | ((minor & ~0xffn) << 12n) | ((major & ~0xfffn) << 32n);
}

function errnoError(code: string, path = ""): NodeJS.ErrnoException {
	return Object.assign(new Error(`${code}: ${path}`), { code });
}

type ReadOutcome = string | NodeJS.ErrnoException;
type StatOutcome = { readonly dev: bigint; readonly ino: bigint } | NodeJS.ErrnoException;
type LstatOutcome =
	| {
			readonly isBlockDevice?: boolean;
			readonly isDirectory?: boolean;
			readonly isFile?: boolean;
			readonly rdev?: bigint;
			readonly dev?: bigint;
			readonly ino?: bigint;
	  }
	| NodeJS.ErrnoException;
type OpenOutcome =
	| {
			readonly fd: number;
			readonly isFile?: boolean;
			readonly isDirectory?: boolean;
			readonly dev: bigint;
			readonly ino: bigint;
			readonly content?: string;
	  }
	| NodeJS.ErrnoException;
type CmdOutcome = {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr?: string;
	readonly durationMs?: number;
};

const state = vi.hoisted(() => ({
	nowMs: 1_000,
	sleepCalls: [] as number[],
	timeoutDeadlines: [] as number[],
	activeTimeout: undefined as { readonly ms: number; readonly controller: AbortController } | undefined,
	readQueue: new Map<string, ReadOutcome[]>(),
	readDefault: new Map<string, ReadOutcome>(),
	statMap: new Map<string, StatOutcome>(),
	realpathMap: new Map<string, string | NodeJS.ErrnoException>(),
	lstatMap: new Map<string, LstatOutcome>(),
	lstatQueue: new Map<string, LstatOutcome[]>(),
	openQueue: new Map<string, OpenOutcome[]>(),
	openMap: new Map<string, OpenOutcome>(),
	mkdirMocked: new Set<string>(),
	readdirMap: new Map<string, readonly string[]>(),
	losetupCalls: [] as Array<readonly string[]>,
	losetupQueue: [] as CmdOutcome[],
	losetupDefault: { exitCode: 0, stdout: "" } as CmdOutcome,
	mountCalls: [] as Array<readonly string[]>,
	mountDefault: { exitCode: 0, stdout: "" } as CmdOutcome,
	umountCalls: [] as Array<readonly string[]>,
	umountDefault: { exitCode: 0, stdout: "" } as CmdOutcome,
	sudoAvailable: true,
	nativeMountCalls: [] as Array<{
		readonly imagePath: string;
		readonly mountPoint: string;
		readonly expectedDevice: string;
		readonly expectedInode: string;
	}>,
	nativeMountResult: undefined as
		| {
				readonly mounted: boolean;
				readonly code?: string;
				readonly stage?: string;
				readonly message?: string;
				readonly loopDevice?: string;
				readonly fallbackEligible: boolean;
		  }
		| undefined,
	nativeMountOmitted: false,
	ioEvents: [] as string[],
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/native-blockdiff.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/native-blockdiff.js")>();
	return {
		...actual,
		loadNativeBlockdiff: () => {
			const real = actual.loadNativeBlockdiff();
			if (state.nativeMountOmitted) {
				return { ...real, mountLinuxLoopVerified: undefined };
			}
			return {
				...real,
				mountLinuxLoopVerified: async (options: {
					readonly imagePath: string;
					readonly mountPoint: string;
					readonly expectedDevice: string;
					readonly expectedInode: string;
				}) => {
					state.nativeMountCalls.push(options);
					return (
						state.nativeMountResult ?? {
							mounted: false,
							code: "ENOSYS",
							stage: "unsupported",
							message: "not configured in test",
							fallbackEligible: true,
						}
					);
				},
			};
		},
	};
});

vi.mock("@bastani/atomic-timers", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@bastani/atomic-timers")>();
	return {
		...actual,
		createTimeoutSignal: (ms: number) => {
			state.timeoutDeadlines.push(ms);
			const controller = new AbortController();
			const entry = { ms, controller };
			state.activeTimeout = entry;
			const real = actual.createTimeoutSignal(ms);
			const onRealAbort = () => controller.abort(real.signal.reason);
			real.signal.addEventListener("abort", onRealAbort, { once: true });
			return {
				signal: controller.signal,
				clear: () => {
					real.signal.removeEventListener("abort", onRealAbort);
					real.clear();
					if (state.activeTimeout === entry) state.activeTimeout = undefined;
				},
			};
		},
		sleepFor: async (delayMs: number) => {
			state.sleepCalls.push(delayMs);
			state.nowMs += delayMs;
		},
	};
});

vi.mock("../../packages/coding-agent/src/core/snapshots/host-tools.js", async (importOriginal) => {
	const real = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/host-tools.js")>();
	return {
		...real,
		findPrivilegedProgram: (command: string) =>
			command === "sudo"
				? state.sudoAvailable
					? "/usr/bin/sudo"
					: undefined
				: command === "mount"
					? "/usr/bin/mount"
					: command === "umount"
						? "/usr/bin/umount"
						: command === "/bin/sh"
							? "/bin/sh"
							: real.findProgram(command),
	};
});

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	const makeMockChild = (reply: CmdOutcome) => {
		const child = Object.assign(new EventEmitter(), {
			stdout: new PassThrough(),
			stderr: new PassThrough(),
			stdin: new PassThrough(),
			pid: 424242,
			kill: () => true,
		});
		queueMicrotask(() => {
			const timeout = state.activeTimeout;
			if (reply.durationMs !== undefined && timeout !== undefined && reply.durationMs >= timeout.ms) {
				state.nowMs += timeout.ms;
				timeout.controller.abort(new Error("timeout"));
				child.stdout.end();
				child.stderr.end();
				child.emit("close", null, "SIGTERM");
				return;
			}
			if (reply.durationMs !== undefined) {
				state.nowMs += reply.durationMs;
			}
			if (reply.stdout) child.stdout.write(reply.stdout);
			child.stdout.end();
			if (reply.stderr) child.stderr.write(reply.stderr);
			child.stderr.end();
			child.emit("close", reply.exitCode, null);
		});
		return child;
	};
	const spawn = ((command: string, args: readonly string[] = []) => {
		const isLosetup =
			args.includes("losetup") || command.endsWith("/losetup") || args.some((a) => a.includes("losetup"));
		if (isLosetup) {
			state.losetupCalls.push([command, ...args]);
			return makeMockChild(state.losetupQueue.shift() ?? state.losetupDefault);
		}
		const isUmount =
			args.includes("umount") || command.endsWith("/umount") || args.some((a) => a === "/usr/bin/umount");
		if (isUmount) {
			state.umountCalls.push([command, ...args]);
			return makeMockChild(state.umountDefault);
		}
		const isMount = args.includes("mount") || command.endsWith("/mount") || args.some((a) => a === "/usr/bin/mount");
		if (isMount) {
			state.mountCalls.push([command, ...args]);
			return makeMockChild(state.mountDefault);
		}
		return actual.spawn(command, args);
	}) as typeof actual.spawn;
	return { ...actual, default: { ...actual, spawn }, spawn };
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const readFile = (async (path: Parameters<typeof actual.readFile>[0], ...rest: unknown[]) => {
		const key = String(path);
		state.ioEvents.push(`read:${key}`);
		const queued = state.readQueue.get(key);
		if (queued !== undefined && queued.length > 0) {
			const next = queued.shift()!;
			if (next instanceof Error) throw next;
			return next;
		}
		const fallback = state.readDefault.get(key);
		if (fallback !== undefined) {
			if (fallback instanceof Error) throw fallback;
			return fallback;
		}
		return await (actual.readFile as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
	}) as typeof actual.readFile;

	const stat = (async (path: Parameters<typeof actual.stat>[0], ...rest: unknown[]) => {
		const key = String(path);
		const configured = state.statMap.get(key);
		if (configured !== undefined) {
			if (configured instanceof Error) throw configured;
			return configured;
		}
		return await (actual.stat as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
	}) as typeof actual.stat;

	const lstat = (async (path: Parameters<typeof actual.lstat>[0], ...rest: unknown[]) => {
		const key = String(path);
		const queued = state.lstatQueue.get(key);
		const configured = queued !== undefined && queued.length > 0 ? queued.shift()! : state.lstatMap.get(key);
		if (configured !== undefined) {
			if (configured instanceof Error) throw configured;
			return {
				isBlockDevice: () => configured.isBlockDevice === true,
				isDirectory: () => configured.isDirectory === true,
				isFile: () => configured.isFile === true,
				rdev: configured.rdev ?? 0n,
				dev: configured.dev ?? 0n,
				ino: configured.ino ?? 0n,
			};
		}
		return await (actual.lstat as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
	}) as typeof actual.lstat;

	const open = (async (path: Parameters<typeof actual.open>[0], ...rest: unknown[]) => {
		const key = String(path);
		const queued = state.openQueue.get(key);
		const configured = queued !== undefined && queued.length > 0 ? queued.shift()! : state.openMap.get(key);
		if (configured !== undefined) {
			if (configured instanceof Error) throw configured;
			return {
				fd: configured.fd,
				stat: async () => ({
					isFile: () => configured.isFile === true,
					isDirectory: () => configured.isDirectory === true,
					dev: configured.dev,
					ino: configured.ino,
				}),
				read: async (buffer: Buffer, offset: number = 0, length: number = buffer.length) => {
					const bytes = Buffer.from(configured.content ?? "", "latin1");
					const written = bytes.copy(buffer, offset, 0, Math.min(bytes.length, length));
					return { bytesRead: written, buffer };
				},
				close: async () => {
					state.ioEvents.push(`close:${key}`);
				},
			};
		}
		return await (actual.open as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
	}) as typeof actual.open;

	const mkdir = (async (path: Parameters<typeof actual.mkdir>[0], ...rest: unknown[]) => {
		if (state.mkdirMocked.has(String(path))) return undefined;
		return await (actual.mkdir as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
	}) as typeof actual.mkdir;

	const realpath = (async (path: Parameters<typeof actual.realpath>[0], ...rest: unknown[]) => {
		const key = String(path);
		const configured = state.realpathMap.get(key);
		if (configured !== undefined) {
			if (configured instanceof Error) throw configured;
			return configured;
		}
		return await (actual.realpath as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
	}) as typeof actual.realpath;

	const readdir = (async (path: Parameters<typeof actual.readdir>[0], ...rest: unknown[]) => {
		const key = String(path);
		const configured = state.readdirMap.get(key);
		if (configured !== undefined) return [...configured];
		return await (actual.readdir as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
	}) as typeof actual.readdir;

	return {
		...actual,
		default: { ...actual, readFile, stat, lstat, open, mkdir, realpath, readdir },
		readFile,
		stat,
		lstat,
		open,
		mkdir,
		realpath,
		readdir,
	};
});

const LOOP_DEV = makeDev(7n, 3n);
const LOOP_RECORD = "/sys/dev/block/7:3";
const BACKING_PATH = `${LOOP_RECORD}/loop/backing_file`;
const SIZE_PATH = `${LOOP_RECORD}/size`;
const IMAGE_DEV = makeDev(9n, 0n);
const IMAGE_INO = 1001n;
const IMAGE_FILE = "/worktrees/a/worktree.img";
const OTHER_FILE = "/worktrees/b/other.img";

function setupValidLoopNode(dev = LOOP_DEV, loopName = "loop3") {
	const major = (dev >> 8n) & 0xfffn;
	const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
	state.realpathMap.set(`/sys/dev/block/${major}:${minor}`, `/sys/devices/virtual/block/${loopName}`);
	state.lstatMap.set(`/dev/${loopName}`, { isBlockDevice: true, rdev: dev });
	state.readdirMap.set("/sys/block", [loopName]);
	state.readDefault.set(
		`/sys/block/${loopName}/loop/backing_file`,
		errnoError("ENOENT", `/sys/block/${loopName}/loop/backing_file`),
	);
	state.readDefault.set(`/sys/block/${loopName}/size`, "0\n");
}

describe.runIf(process.platform === "linux")("Linux loop-device release confirmation", () => {
	beforeEach(() => {
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.timeoutDeadlines = [];
		state.activeTimeout = undefined;
		state.readQueue.clear();
		state.readDefault.clear();
		state.statMap.clear();
		state.realpathMap.clear();
		state.lstatMap.clear();
		state.lstatQueue.clear();
		state.openQueue.clear();
		state.openMap.clear();
		state.mkdirMocked.clear();
		state.readdirMap.clear();
		state.losetupCalls = [];
		state.losetupQueue = [];
		state.losetupDefault = { exitCode: 0, stdout: "" };
		state.mountCalls = [];
		state.mountDefault = { exitCode: 0, stdout: "" };
		state.umountCalls = [];
		state.umountDefault = { exitCode: 0, stdout: "" };
		state.sudoAvailable = true;
		state.nativeMountCalls = [];
		state.nativeMountResult = undefined;
		state.nativeMountOmitted = false;
		state.ioEvents = [];
		vi.spyOn(performance, "now").mockImplementation(() => state.nowMs);
		setupValidLoopNode();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("confirms an unbound loop device only after verifying no other loop holds our image", async () => {
		state.readDefault.set(BACKING_PATH, errnoError("ENOENT", BACKING_PATH));
		state.readDefault.set(SIZE_PATH, "0\n");
		state.readdirMap.set("/sys/block", ["loop3"]);
		state.readDefault.set(
			"/sys/block/loop3/loop/backing_file",
			errnoError("ENOENT", "/sys/block/loop3/loop/backing_file"),
		);
		state.losetupDefault = { exitCode: 0, stdout: "" };

		assert.equal(await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }), true);
		assert.equal(state.losetupCalls.length, 1);
		assert.equal(state.sleepCalls.length, 0);

		// Even when /dev/loop3 is empty (ENOENT + size "0"), a second loop device /dev/loop9 holding our (dev, ino)
		// must keep the image classified as held (false), never detached!
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.losetupCalls = [];
		state.readdirMap.set("/sys/block", ["loop3", "loop9"]);
		state.losetupDefault = { exitCode: 0, stdout: "/dev/loop9 9:0 1001\n" };
		assert.equal(await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }), false);
		assert.ok(state.nowMs >= 11_000);

		// When /dev/loop3 is empty but an accessible undescribed in-use /sys/block/loop9 cannot be inspected by losetup, fail closed.
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.losetupCalls = [];
		state.losetupDefault = { exitCode: 0, stdout: "" };
		state.lstatMap.set("/dev/loop9", { isBlockDevice: true, rdev: makeDev(7n, 9n) });
		state.readDefault.set("/sys/block/loop9/loop/backing_file", "/host/hidden.img\n");
		assert.equal(await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }), undefined);
		assert.ok(state.nowMs >= 11_000);
	});

	test("selected-device container skips missing-/dev host loops with different backing basename, fails closed on matching/unreadable basename and on rebound branch", async () => {
		state.readDefault.set(BACKING_PATH, errnoError("ENOENT", BACKING_PATH));
		state.readDefault.set(SIZE_PATH, "0\n");
		state.readdirMap.set("/sys/block", ["loop0", "loop3"]);
		state.lstatMap.set("/dev/loop0", errnoError("ENOENT", "/dev/loop0"));
		state.readDefault.set("/sys/block/loop0/loop/backing_file", "/var/lib/snapd/snaps/core22.snap\n");
		state.readDefault.set("/sys/block/loop0/size", "131072\n");
		state.losetupDefault = { exitCode: 0, stdout: "" };

		// Different basename ("core22.snap" !== "worktree.img") -> not ours -> succeeds immediately!
		assert.equal(await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }, IMAGE_FILE), true);
		assert.equal(state.sleepCalls.length, 0);

		// Matching basename ("worktree.img") on a host loop with no /dev node -> potential holder -> fails closed!
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.readDefault.set("/sys/block/loop0/loop/backing_file", "/host/shared/worktree.img\n");
		assert.equal(
			await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }, IMAGE_FILE),
			undefined,
			"matching basename on missing-/dev loop must fail closed",
		);
		assert.ok(state.nowMs >= 11_000);

		// Matching basename with literal " (deleted)" suffix (e.g. a file literally named "worktree.img (deleted)" or unlinked "worktree.img") -> fails closed!
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.readDefault.set("/sys/block/loop0/loop/backing_file", "/host/shared/worktree.img (deleted)\n");
		assert.equal(
			await linuxLoopDeviceLetGo(
				LOOP_DEV,
				{ dev: IMAGE_DEV, ino: IMAGE_INO },
				"/worktrees/a/worktree.img (deleted)",
			),
			undefined,
			"literal (deleted) basename on missing-/dev loop must fail closed",
		);
		assert.ok(state.nowMs >= 11_000);

		// Trailing whitespace in basename must not be trimmed into a false non-match:
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.readDefault.set("/sys/block/loop0/loop/backing_file", "/host/shared/worktree.img \n");
		assert.equal(
			await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }, "/worktrees/a/worktree.img "),
			undefined,
			"trailing whitespace in image basename must not be trimmed away",
		);
		assert.ok(state.nowMs >= 11_000);

		// Unreadable backing_file on a missing-/dev loop -> fails closed!
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.readDefault.set(
			"/sys/block/loop0/loop/backing_file",
			errnoError("EACCES", "/sys/block/loop0/loop/backing_file"),
		);
		assert.equal(
			await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }, IMAGE_FILE),
			undefined,
			"unreadable backing_file on missing-/dev loop must fail closed",
		);
		assert.ok(state.nowMs >= 11_000);

		// Rebound-to-another-image proof stays strict even when host loop has a different basename!
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.losetupCalls = [];
		state.readDefault.set("/sys/block/loop0/loop/backing_file", "/var/lib/snapd/snaps/core22.snap\n");
		state.readDefault.set(BACKING_PATH, `${OTHER_FILE}\n`);
		state.statMap.set(OTHER_FILE, { dev: IMAGE_DEV, ino: 2002n });
		state.losetupDefault = { exitCode: 0, stdout: "/dev/loop3 9:0 2002\n" };
		assert.equal(
			await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }, IMAGE_FILE),
			undefined,
			"rebound branch never skips missing-/dev active host loops",
		);
		assert.ok(state.nowMs >= 11_000);
	});

	test("retries transient ENODEV and ENXIO on backing_file and size until sysfs settles", async () => {
		state.readQueue.set(BACKING_PATH, [
			errnoError("ENODEV", BACKING_PATH),
			errnoError("ENXIO", BACKING_PATH),
			errnoError("ENOENT", BACKING_PATH),
			errnoError("ENOENT", BACKING_PATH),
		]);
		state.readQueue.set(SIZE_PATH, [errnoError("ENODEV", SIZE_PATH), "0\n"]);
		state.readDefault.set(
			"/sys/block/loop3/loop/backing_file",
			errnoError("ENOENT", "/sys/block/loop3/loop/backing_file"),
		);
		state.losetupDefault = { exitCode: 0, stdout: "" };

		assert.equal(await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }), true);
		assert.equal(state.losetupCalls.length, 1);
		assert.equal(state.sleepCalls.length, 3);
	});

	test("retries when backing_file is missing while size is still non-zero (mid-reattach race)", async () => {
		state.readQueue.set(BACKING_PATH, [
			errnoError("ENOENT", BACKING_PATH),
			errnoError("ENOENT", BACKING_PATH),
			`${OTHER_FILE}\n`,
		]);
		state.readQueue.set(SIZE_PATH, ["655360\n", "655360\n"]);
		state.statMap.set(OTHER_FILE, { dev: IMAGE_DEV, ino: 2002n });
		state.losetupDefault = { exitCode: 0, stdout: "/dev/loop3 9:0 2002\n" };

		assert.equal(await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }), true);
		assert.equal(state.sleepCalls.length, 2);
		assert.equal(state.losetupCalls.length, 1);
	});

	test("confirms immediately on the first poll when another process reuses the freed loop device", async () => {
		state.readDefault.set(BACKING_PATH, `${OTHER_FILE}\n`);
		state.statMap.set(OTHER_FILE, { dev: IMAGE_DEV, ino: 2002n });
		state.losetupDefault = { exitCode: 0, stdout: "/dev/loop3 9:0 2002\n" };

		assert.equal(await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }), true);
		assert.equal(state.sleepCalls.length, 0, "does not stall for 10 seconds");
		assert.equal(state.losetupCalls.length, 1);
	});

	test("treats the same backing (dev, ino) as still held regardless of offset or another loop device holding it", async () => {
		// Same (dev, ino) on /dev/loop3 even when path no longer stats to image: STILL held!
		state.readDefault.set(BACKING_PATH, `${IMAGE_FILE}\n`);
		state.statMap.set(IMAGE_FILE, errnoError("ENOENT", IMAGE_FILE));
		state.losetupDefault = { exitCode: 0, stdout: "/dev/loop3 9:0 1001\n" };

		assert.equal(
			await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }),
			false,
			"same inode is always held regardless of offset",
		);
		assert.ok(state.nowMs >= 11_000);

		// /dev/loop3 was rebound to another image, BUT /dev/loop9 still holds our (dev, ino): STILL held!
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.losetupCalls = [];
		state.readDefault.set(BACKING_PATH, `${OTHER_FILE}\n`);
		state.statMap.set(OTHER_FILE, { dev: IMAGE_DEV, ino: 2002n });
		state.readdirMap.set("/sys/block", ["loop3", "loop9"]);
		state.losetupDefault = { exitCode: 0, stdout: "/dev/loop3 9:0 2002\n/dev/loop9 9:0 1001\n" };

		assert.equal(
			await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }),
			false,
			"a second loop device holding the same inode keeps the image held",
		);
		assert.ok(state.nowMs >= 11_000);
	});

	test("never trusts a sysfs path mismatch when the kernel still holds our image (renamed, unlinked, or replaced)", async () => {
		state.readDefault.set(BACKING_PATH, `${IMAGE_FILE}\n`);
		state.statMap.set(IMAGE_FILE, { dev: IMAGE_DEV, ino: 9999n });
		state.losetupDefault = { exitCode: 0, stdout: "/dev/loop3 9:0 1001\n" };

		const result = await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO });
		assert.equal(result, false, "classified as held, never detached");
		assert.ok(state.nowMs >= 11_000, "waited the full 10-second window");
		assert.ok(
			state.losetupCalls.length <= 25,
			`throttled losetup polling (ran ${state.losetupCalls.length} times across 10 s)`,
		);
	});

	test("does not spawn losetup when sysfs path stats to our own still-held image", async () => {
		state.readDefault.set(BACKING_PATH, `${IMAGE_FILE}\n`);
		state.statMap.set(IMAGE_FILE, { dev: IMAGE_DEV, ino: IMAGE_INO });

		assert.equal(await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }), false);
		assert.equal(state.losetupCalls.length, 0);
		assert.ok(state.nowMs >= 11_000);
	});

	test("fails closed on permanent EACCES immediately and on persistent ENODEV/size-mismatch at deadline", async () => {
		state.readDefault.set(BACKING_PATH, errnoError("EACCES", BACKING_PATH));
		assert.equal(await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }), undefined);
		assert.equal(state.sleepCalls.length, 0);

		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.readDefault.set(BACKING_PATH, errnoError("ENODEV", BACKING_PATH));
		state.losetupDefault = { exitCode: 0, stdout: " \n" };
		assert.equal(await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }), undefined);
		assert.ok(state.nowMs >= 11_000);

		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.readDefault.set(BACKING_PATH, errnoError("ENOENT", BACKING_PATH));
		state.readDefault.set(SIZE_PATH, "655360\n");
		state.losetupDefault = { exitCode: 0, stdout: " \n" };
		state.readDefault.set("/sys/block/loop3/loop/backing_file", `${OTHER_FILE}\n`);
		assert.equal(await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }), undefined);
		assert.ok(state.nowMs >= 11_000);
	});

	test("fails closed on blank, zeroed, newline-split, undescribed, or failing losetup output and on remapped /dev/loopN", async () => {
		state.readDefault.set(BACKING_PATH, `${OTHER_FILE}\n`);
		state.statMap.set(OTHER_FILE, { dev: IMAGE_DEV, ino: 2002n });

		for (const reply of [
			{ exitCode: 0, stdout: " \n" },
			{ exitCode: 0, stdout: "/dev/loop3   \n" },
			{ exitCode: 0, stdout: "/dev/loop3 0:0 0\n" },
			{ exitCode: 0, stdout: "/dev/loop3 00:00 000\n" },
			{ exitCode: 0, stdout: "/dev/loop3 9:0 0\n" },
			{ exitCode: 0, stdout: "/dev/loop3 9:0\n2002\n" },
			{ exitCode: 1, stdout: "/dev/loop3 9:0 2002\n", stderr: "losetup: failed\n" },
		]) {
			state.nowMs = 1_000;
			state.sleepCalls = [];
			state.losetupCalls = [];
			state.losetupDefault = reply;
			assert.equal(
				await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }),
				undefined,
				`fails closed for losetup reply ${JSON.stringify(reply)}`,
			);
		}

		// Undescribed accessible in-use loop device in /sys/block must fail closed.
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.losetupCalls = [];
		state.losetupDefault = { exitCode: 0, stdout: "/dev/loop3 9:0 2002\n" };
		state.readdirMap.set("/sys/block", ["loop3", "loop9"]);
		state.lstatMap.set("/dev/loop9", { isBlockDevice: true, rdev: makeDev(7n, 9n) });
		state.readDefault.set("/sys/block/loop9/loop/backing_file", "/host/hidden.img\n");
		assert.equal(await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }), undefined);
		state.readdirMap.set("/sys/block", ["loop3"]);

		// Container-remapped /dev/loop3 (wrong rdev), non-block device (symlink), and non-loop major must never invoke losetup.
		for (const badNode of [
			{ label: "wrong-rdev", isBlockDevice: true, rdev: makeDev(7n, 9n) },
			{ label: "non-block", isBlockDevice: false, rdev: LOOP_DEV },
		]) {
			state.nowMs = 1_000;
			state.sleepCalls = [];
			state.losetupCalls = [];
			state.losetupDefault = { exitCode: 0, stdout: "/dev/loop3 9:0 2002\n" };
			state.lstatMap.set("/dev/loop3", badNode);
			assert.equal(
				await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }),
				undefined,
				`fails closed for bad /dev/loop3 (${badNode.label})`,
			);
			assert.equal(state.losetupCalls.length, 0, "does not invoke losetup on unverified device node");
		}

		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.losetupCalls = [];
		const nonLoop = makeDev(8n, 1n);
		state.readDefault.set("/sys/dev/block/8:1/loop/backing_file", `${OTHER_FILE}\n`);
		assert.equal(await linuxLoopDeviceLetGo(nonLoop, { dev: IMAGE_DEV, ino: IMAGE_INO }), undefined);
		assert.equal(state.losetupCalls.length, 0, "does not invoke losetup for non-loop major");
	});

	test("imageMayBeAttached retries transient ENODEV and transient losetup failures before failing closed", async () => {
		state.statMap.set(IMAGE_FILE, { dev: IMAGE_DEV, ino: IMAGE_INO });
		state.readdirMap.set("/sys/block", ["loop9"]);
		state.losetupDefault = { exitCode: 0, stdout: "" };
		state.readQueue.set("/sys/block/loop9/loop/backing_file", [
			errnoError("ENODEV", "/sys/block/loop9/loop/backing_file"),
			errnoError("ENOENT", "/sys/block/loop9/loop/backing_file"),
		]);

		assert.equal(await imageMayBeAttached(IMAGE_FILE), false);
		assert.equal(state.losetupCalls.length, 2);

		// Transient losetup --list failure while another loop device disappears retries and succeeds.
		state.losetupCalls = [];
		state.losetupQueue = [
			{ exitCode: 1, stdout: "", stderr: "losetup: /dev/loop9: failed to use device: No such device\n" },
			{ exitCode: 0, stdout: "" },
		];
		state.readDefault.set(
			"/sys/block/loop9/loop/backing_file",
			errnoError("ENOENT", "/sys/block/loop9/loop/backing_file"),
		);
		assert.equal(await imageMayBeAttached(IMAGE_FILE), false);
		assert.equal(state.losetupCalls.length, 2);

		// Persistent ENODEV across all 5 readings still fails closed (true).
		state.losetupCalls = [];
		state.readDefault.set(
			"/sys/block/loop9/loop/backing_file",
			errnoError("ENODEV", "/sys/block/loop9/loop/backing_file"),
		);
		assert.equal(await imageMayBeAttached(IMAGE_FILE), true);
		assert.equal(state.losetupCalls.length, 5);
	});

	test("linux controller attachedDevices retries transient ENODEV on unrelated loop devices", async () => {
		state.realpathMap.set(IMAGE_FILE, IMAGE_FILE);
		state.readdirMap.set("/sys/block", ["loop9"]);
		state.readQueue.set("/sys/block/loop9/loop/backing_file", [
			errnoError("ENODEV", "/sys/block/loop9/loop/backing_file"),
			errnoError("ENOENT", "/sys/block/loop9/loop/backing_file"),
		]);
		const controller = createDefaultMountController("linux");
		assert.deepEqual(await controller.attachedDevices!(IMAGE_FILE), []);

		// Persistent ENODEV still rejects so callers fail closed.
		state.readDefault.set(
			"/sys/block/loop9/loop/backing_file",
			errnoError("ENODEV", "/sys/block/loop9/loop/backing_file"),
		);
		await assert.rejects(() => controller.attachedDevices!(IMAGE_FILE), { code: "ENODEV" });
	});

	test("all-loop absence scan treats an undescribed loop with missing backing_file and non-zero size as indeterminate until it settles", async () => {
		state.readDefault.set(BACKING_PATH, errnoError("ENOENT", BACKING_PATH));
		state.readDefault.set(SIZE_PATH, "0\n");
		state.readdirMap.set("/sys/block", ["loop3", "loop9"]);
		state.lstatMap.set("/dev/loop9", { isBlockDevice: true, rdev: makeDev(7n, 9n) });
		state.readDefault.set(
			"/sys/block/loop3/loop/backing_file",
			errnoError("ENOENT", "/sys/block/loop3/loop/backing_file"),
		);
		state.readDefault.set("/sys/block/loop3/size", "0\n");
		state.readDefault.set(
			"/sys/block/loop9/loop/backing_file",
			errnoError("ENOENT", "/sys/block/loop9/loop/backing_file"),
		);
		state.readQueue.set("/sys/block/loop9/size", ["655360\n", "0\n"]);
		state.losetupDefault = { exitCode: 0, stdout: "" };

		assert.equal(await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }), true);
		assert.ok(state.sleepCalls.length >= 1, "waited for loop9 size to clear to 0 before confirming");

		// Persistent non-zero size on an undescribed loop must fail closed at deadline.
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.losetupCalls = [];
		state.readDefault.set("/sys/block/loop9/size", "655360\n");
		assert.equal(await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }), undefined);
		assert.ok(state.nowMs >= 11_000);
		assert.ok(
			state.losetupCalls.length <= 35,
			`backed off repeated unknown losetup queries (ran ${state.losetupCalls.length} times across 10 s)`,
		);
		assert.ok(
			state.timeoutDeadlines.length >= state.losetupCalls.length,
			"every losetup query has a bounded timeout",
		);
		assert.ok(
			state.timeoutDeadlines.every((ms) => ms > 0 && ms <= 10_000),
			`timeouts stay within remaining 10 s budget (${JSON.stringify(state.timeoutDeadlines)})`,
		);
	});

	test("preserves held classification when the final bounded losetup probe is aborted at deadline or skipped on expired budget", async () => {
		// 1. Empty-device path (/dev/loop3 unbound, /dev/loop9 holds image A) with 26 ms losetup latency:
		//    19 intervals of (500 + 26) ms place probe 20 at ~9,994 ms (only 6 ms left), so timeout.signal aborts it.
		state.readDefault.set(BACKING_PATH, errnoError("ENOENT", BACKING_PATH));
		state.readDefault.set(SIZE_PATH, "0\n");
		state.readdirMap.set("/sys/block", ["loop3", "loop9"]);
		state.losetupDefault = { exitCode: 0, stdout: "/dev/loop9 9:0 1001\n", durationMs: 26 };

		assert.equal(
			await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }),
			false,
			"deadline-aborted final probe on empty-device path must preserve held (false)",
		);
		assert.ok(
			state.timeoutDeadlines.some((ms) => ms < 26),
			`exercised deadline-aborted final probe (deadlines: ${JSON.stringify(state.timeoutDeadlines)})`,
		);

		// 2. Rebound-device path (/dev/loop3 holds other.img, /dev/loop9 holds image A) with the same 26 ms latency.
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.timeoutDeadlines = [];
		state.losetupCalls = [];
		state.readDefault.set(BACKING_PATH, `${OTHER_FILE}\n`);
		state.statMap.set(OTHER_FILE, { dev: IMAGE_DEV, ino: 2002n });
		state.losetupDefault = { exitCode: 0, stdout: "/dev/loop3 9:0 2002\n/dev/loop9 9:0 1001\n", durationMs: 26 };

		assert.equal(
			await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }),
			false,
			"deadline-aborted final probe on rebound-device path must preserve held (false)",
		);
		assert.ok(
			state.timeoutDeadlines.some((ms) => ms < 26),
			`exercised deadline-aborted rebound probe (deadlines: ${JSON.stringify(state.timeoutDeadlines)})`,
		);

		// 3. Budget expires between `now < deadline` and `runBounded` (`left <= 0`): must preserve held (false).
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.timeoutDeadlines = [];
		state.losetupCalls = [];
		state.readDefault.set(BACKING_PATH, errnoError("ENOENT", BACKING_PATH));
		state.readDefault.set(SIZE_PATH, "0\n");
		state.losetupDefault = { exitCode: 0, stdout: "/dev/loop9 9:0 1001\n" };
		let tickedAtEdge = false;
		vi.spyOn(performance, "now").mockImplementation(() => {
			if (!tickedAtEdge && state.nowMs === 10_950 && state.losetupCalls.length >= 1) {
				// Return 10_999 for `now < deadline`, then advance to 11_000 for `left = deadline - performance.now()`.
				tickedAtEdge = true;
				state.nowMs = 11_000;
				return 10_999;
			}
			return state.nowMs;
		});
		// Ensure nextLosetupAt is reached at 10_950 by making the previous probe end at 10_450.
		state.losetupQueue = Array.from({ length: 19 }, (_, idx) => ({
			exitCode: 0,
			stdout: "/dev/loop9 9:0 1001\n",
			durationMs: idx === 18 ? 450 : 0,
		}));
		assert.equal(
			await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }),
			false,
			"expired budget (left <= 0) inside runBounded must preserve held (false)",
		);
		assert.equal(tickedAtEdge, true, "exercised left <= 0 boundary inside runBounded");
	});

	test("keeps held across brief transient losetup errors near deadline, but clears stale held on persistent failure or unconfirmed valid listing", async () => {
		// 1. Single transient losetup exit-1 failure on the final probe before deadline must keep held (false).
		state.readDefault.set(BACKING_PATH, errnoError("ENOENT", BACKING_PATH));
		state.readDefault.set(SIZE_PATH, "0\n");
		state.readdirMap.set("/sys/block", ["loop3", "loop9"]);
		state.losetupQueue = [
			...Array.from({ length: 19 }, () => ({ exitCode: 0, stdout: "/dev/loop9 9:0 1001\n", durationMs: 25 })),
			{
				exitCode: 1,
				stdout: "",
				stderr: "losetup: /dev/loop5: failed to use device: No such device\n",
				durationMs: 5,
			},
		];
		state.losetupDefault = { exitCode: 0, stdout: "/dev/loop9 9:0 1001\n" };

		assert.equal(
			await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }),
			false,
			"single transient losetup failure right before deadline must keep held (false)",
		);

		// 2. Persistent non-aborted losetup failures (>= 3 consecutive) after an earlier held observation must clear stale held -> undefined.
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.timeoutDeadlines = [];
		state.losetupCalls = [];
		state.losetupQueue = [{ exitCode: 0, stdout: "/dev/loop9 9:0 1001\n" }];
		state.losetupDefault = { exitCode: 1, stdout: "", stderr: "losetup: permission denied\n" };

		assert.equal(
			await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }),
			undefined,
			"persistent non-aborted losetup outage must clear stale held classification to undefined",
		);

		// 3. Valid completed losetup listing (exit 0) that no longer sees image A while an undescribed loop blocks
		//    confirmation must immediately clear stale held -> undefined (never stale false, never true).
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.timeoutDeadlines = [];
		state.losetupCalls = [];
		state.lstatMap.set("/dev/loop9", { isBlockDevice: true, rdev: makeDev(7n, 9n) });
		state.readDefault.set("/sys/block/loop9/loop/backing_file", "/host/hidden.img\n");
		state.losetupQueue = [{ exitCode: 0, stdout: "/dev/loop9 9:0 1001\n" }];
		state.losetupDefault = { exitCode: 0, stdout: "" };

		assert.equal(
			await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }),
			undefined,
			"completed valid listing without image A plus blocking undescribed loop must clear stale held to undefined",
		);

		// 4. Rebound-device path: transient exit-1 near deadline keeps held, while an unverified /dev/loop3
		//    or blank exit-0 listing clears stale held to undefined.
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.timeoutDeadlines = [];
		state.losetupCalls = [];
		state.readDefault.set(BACKING_PATH, `${OTHER_FILE}\n`);
		state.statMap.set(OTHER_FILE, { dev: IMAGE_DEV, ino: 2002n });
		state.losetupQueue = [
			...Array.from({ length: 19 }, () => ({
				exitCode: 0,
				stdout: "/dev/loop3 9:0 2002\n/dev/loop9 9:0 1001\n",
				durationMs: 25,
			})),
			{
				exitCode: 1,
				stdout: "",
				stderr: "losetup: /dev/loop5: failed to use device: No such device\n",
				durationMs: 5,
			},
		];
		state.losetupDefault = { exitCode: 0, stdout: "/dev/loop3 9:0 2002\n/dev/loop9 9:0 1001\n" };
		assert.equal(
			await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }),
			false,
			"single transient losetup failure near deadline on rebound path must keep held (false)",
		);

		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.timeoutDeadlines = [];
		state.losetupCalls = [];
		state.losetupQueue = [{ exitCode: 0, stdout: "/dev/loop3 9:0 2002\n/dev/loop9 9:0 1001\n" }];
		state.losetupDefault = { exitCode: 0, stdout: " \n" };
		assert.equal(
			await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }),
			undefined,
			"valid blank exit-0 listing on rebound path must clear stale held to undefined",
		);

		// 5. Concurrent churn flipping /dev/loop3 from empty to another image right before deadline (bypassing
		//    the 500 ms losetup interval) with a deadline-aborted final probe must preserve held (false).
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.timeoutDeadlines = [];
		state.losetupCalls = [];
		state.readDefault.set(BACKING_PATH, errnoError("ENOENT", BACKING_PATH));
		state.readDefault.set(SIZE_PATH, "0\n");
		// After 199 empty reads (at now = 10_950, nextLosetupAt = 11_000), another process grabs /dev/loop3 for
		// OTHER_FILE, bypassing nextLosetupAt with only 50 ms left so the 80 ms rebound probe aborts at deadline.
		state.readQueue.set(BACKING_PATH, [
			...Array.from({ length: 199 }, () => errnoError("ENOENT", BACKING_PATH)),
			`${OTHER_FILE}\n`,
		]);
		state.losetupQueue = [
			...Array.from({ length: 20 }, () => ({ exitCode: 0, stdout: "/dev/loop9 9:0 1001\n" })),
			{ exitCode: 0, stdout: "/dev/loop3 9:0 2002\n/dev/loop9 9:0 1001\n", durationMs: 80 },
		];
		state.losetupDefault = { exitCode: 0, stdout: "/dev/loop9 9:0 1001\n" };
		assert.equal(
			await linuxLoopDeviceLetGo(LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO }),
			false,
			"churn-triggered final rebound probe aborted at deadline must preserve held (false)",
		);
		assert.ok(
			state.timeoutDeadlines.some((ms) => ms === 50),
			`exercised churn-triggered rebound probe at 50 ms remaining (deadlines: ${JSON.stringify(state.timeoutDeadlines)})`,
		);
	});

	test("confirmLinuxLoopDetachedOrRefusal renders the exact three verified refusal cases (verified mount holders, re-verified loop without mount holders or on scan failure, and carried-over/reused last-observed)", async () => {
		const mnt = "/worktrees/a/wt";
		const ownMountInfo = "21 1 8:1 / / rw shared:1 - ext4 /dev/sda1 rw\n";
		const lastSeenPattern = /\(last seen attached at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\)/u;
		const configureHolderProcess = (pid: string, comm: string) => {
			const otherMountInfo = `900 1 8:1 / / rw - ext4 /dev/sda1 rw\n901 900 7:3 / /container/wt rw - xfs /dev/loop3 rw\n`;
			state.readDefault.set("/proc/self/mountinfo", ownMountInfo);
			state.readdirMap.set("/proc", [pid]);
			state.openMap.set(`/proc/${pid}/mountinfo`, {
				fd: 91,
				isFile: true,
				dev: 0n,
				ino: 0n,
				content: otherMountInfo,
			});
			state.readDefault.set(`/proc/${pid}/mountinfo`, otherMountInfo);
			state.readDefault.set(`/proc/${pid}/comm`, `${comm}\n`);
		};

		// Case 1: Fresh confirmed hold + mount verified in another namespace, corroborated BOTH before and after scan ->
		// names the corroborated holder process and uses mounted wording.
		configureHolderProcess("88888", "sandbox-shell");
		state.readDefault.set(BACKING_PATH, `${IMAGE_FILE}\n`);
		state.statMap.set(IMAGE_FILE, { dev: IMAGE_DEV, ino: IMAGE_INO });
		state.losetupDefault = { exitCode: 0, stdout: "9:0 1001\n" };
		const case1Mounted = await confirmLinuxLoopDetachedOrRefusal(mnt, LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO });
		assert.ok(case1Mounted instanceof SnapshotError);
		assert.equal(case1Mounted.code, "busy");
		assert.equal(case1Mounted.retryable, true);
		assert.match(
			case1Mounted.message,
			/still mounted in another mount namespace or folder, held by sandbox-shell \(pid 88888\)/u,
		);
		assert.equal(
			state.losetupCalls.length,
			2,
			"re-verified loop backing both before and after scanning /proc holders",
		);

		// Case 2a: Fresh loop attachment of THIS image re-verified, but namespace scan finds NO mount holders ->
		// says "the image is still attached to /dev/loop3" and never says "mounted".
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.timeoutDeadlines = [];
		state.losetupCalls = [];
		state.readDefault.set("/proc/self/mountinfo", ownMountInfo);
		state.readdirMap.set("/proc", []);
		state.losetupDefault = { exitCode: 0, stdout: "9:0 1001\n" };
		const case2NoHolders = await confirmLinuxLoopDetachedOrRefusal(mnt, LOOP_DEV, { dev: IMAGE_DEV, ino: IMAGE_INO });
		assert.ok(case2NoHolders instanceof SnapshotError);
		assert.equal(case2NoHolders.code, "busy");
		assert.equal(case2NoHolders.retryable, true);
		assert.match(case2NoHolders.message, /the image is still attached to \/dev\/loop3/u);
		assert.doesNotMatch(case2NoHolders.message, /\bmounted\b|sandbox-shell|88888/iu);
		assert.equal(state.losetupCalls.length, 2, "re-verified loop backing both before and after empty namespace scan");

		// Case 2b: Fresh loop attachment of THIS image re-verified, and namespace scan FAILS (EACCES reading mountinfo) ->
		// says "the image is still attached to /dev/loop3" and never says "mounted".
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.timeoutDeadlines = [];
		state.losetupCalls = [];
		state.readDefault.set("/proc/self/mountinfo", errnoError("EACCES", "/proc/self/mountinfo"));
		state.losetupDefault = { exitCode: 0, stdout: "9:0 1001\n" };
		const case2ScanFailed = await confirmLinuxLoopDetachedOrRefusal(mnt, LOOP_DEV, {
			dev: IMAGE_DEV,
			ino: IMAGE_INO,
		});
		assert.ok(case2ScanFailed instanceof SnapshotError);
		assert.equal(case2ScanFailed.code, "busy");
		assert.equal(case2ScanFailed.retryable, true);
		assert.match(case2ScanFailed.message, /the image is still attached to \/dev\/loop3/u);
		assert.doesNotMatch(case2ScanFailed.message, /\bmounted\b/iu);
		assert.equal(
			state.losetupCalls.length,
			2,
			"re-verified loop backing both before and after failed namespace scan",
		);

		// Case 3a: Carried-over held result (final probe aborted at deadline) with /dev/loop3 reused by OTHER_FILE
		// and held by a foreign process -> says "couldn't confirm the image was released (last seen attached at T)",
		// never names foreign process or /dev/loop3, never says "mounted".
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.timeoutDeadlines = [];
		state.losetupCalls = [];
		configureHolderProcess("99999", "foreign-container");
		state.readDefault.set(BACKING_PATH, `${OTHER_FILE}\n`);
		state.statMap.set(OTHER_FILE, { dev: IMAGE_DEV, ino: 2002n });
		state.readdirMap.set("/sys/block", ["loop3", "loop9"]);
		state.losetupDefault = { exitCode: 0, stdout: "/dev/loop3 9:0 2002\n/dev/loop9 9:0 1001\n", durationMs: 26 };
		const case3CarriedOver = await confirmLinuxLoopDetachedOrRefusal(mnt, LOOP_DEV, {
			dev: IMAGE_DEV,
			ino: IMAGE_INO,
		});
		assert.ok(case3CarriedOver instanceof SnapshotError);
		assert.equal(case3CarriedOver.code, "busy");
		assert.equal(case3CarriedOver.retryable, true);
		assert.match(case3CarriedOver.message, /couldn't confirm the image was released/u);
		assert.match(case3CarriedOver.message, lastSeenPattern);
		assert.doesNotMatch(case3CarriedOver.message, /foreign-container|99999|\/dev\/loop3|\bmounted\b/iu);

		// Case 3b: Non-original loop (/dev/loop9) holds our image while /dev/loop3 is reused by OTHER_FILE (no abort) ->
		// must NOT scan /dev/loop3 for foreign process names or name /dev/loop3.
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.timeoutDeadlines = [];
		state.losetupCalls = [];
		state.losetupDefault = { exitCode: 0, stdout: "/dev/loop3 9:0 2002\n/dev/loop9 9:0 1001\n" };
		const case3OtherMinor = await confirmLinuxLoopDetachedOrRefusal(mnt, LOOP_DEV, {
			dev: IMAGE_DEV,
			ino: IMAGE_INO,
		});
		assert.ok(case3OtherMinor instanceof SnapshotError);
		assert.equal(case3OtherMinor.code, "busy");
		assert.equal(case3OtherMinor.retryable, true);
		assert.match(case3OtherMinor.message, /couldn't confirm the image was released/u);
		assert.match(case3OtherMinor.message, lastSeenPattern);
		assert.doesNotMatch(case3OtherMinor.message, /foreign-container|99999|\/dev\/loop3|\bmounted\b/iu);

		// Case 3c: Fresh hold on /dev/loop3, then /dev/loop3 is reused BEFORE message-time re-verification ->
		// must NOT scan or name foreign holders or /dev/loop3.
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.timeoutDeadlines = [];
		state.losetupCalls = [];
		state.readDefault.set(BACKING_PATH, `${IMAGE_FILE}\n`);
		state.statMap.set(IMAGE_FILE, { dev: IMAGE_DEV, ino: IMAGE_INO });
		state.losetupQueue = [{ exitCode: 0, stdout: "9:0 2002\n" }];
		state.losetupDefault = { exitCode: 0, stdout: "9:0 2002\n" };
		const case3ReusedBefore = await confirmLinuxLoopDetachedOrRefusal(mnt, LOOP_DEV, {
			dev: IMAGE_DEV,
			ino: IMAGE_INO,
		});
		assert.ok(case3ReusedBefore instanceof SnapshotError);
		assert.equal(case3ReusedBefore.code, "busy");
		assert.equal(case3ReusedBefore.retryable, true);
		assert.match(case3ReusedBefore.message, /couldn't confirm the image was released/u);
		assert.match(case3ReusedBefore.message, lastSeenPattern);
		assert.doesNotMatch(case3ReusedBefore.message, /foreign-container|99999|\/dev\/loop3|\bmounted\b/iu);

		// Case 3d: Fresh hold on /dev/loop3, pre-scan passes (9:0 1001), then /dev/loop3 is reused DURING the /proc scan
		// (post-scan sees 9:0 2002) -> discards foreign holders and falls back to last-observed wording (neither holders nor /dev/loop3).
		state.nowMs = 1_000;
		state.sleepCalls = [];
		state.timeoutDeadlines = [];
		state.losetupCalls = [];
		state.losetupQueue = [
			{ exitCode: 0, stdout: "9:0 1001\n" },
			{ exitCode: 0, stdout: "9:0 2002\n" },
		];
		const case3ReusedDuring = await confirmLinuxLoopDetachedOrRefusal(mnt, LOOP_DEV, {
			dev: IMAGE_DEV,
			ino: IMAGE_INO,
		});
		assert.ok(case3ReusedDuring instanceof SnapshotError);
		assert.equal(case3ReusedDuring.code, "busy");
		assert.equal(case3ReusedDuring.retryable, true);
		assert.match(case3ReusedDuring.message, /couldn't confirm the image was released/u);
		assert.match(case3ReusedDuring.message, lastSeenPattern);
		assert.doesNotMatch(case3ReusedDuring.message, /foreign-container|99999|\/dev\/loop3|\bmounted\b/iu);
	});

	test("assertNoReadOnlyCheckMounted still checks kernel RO loops for a pinned identity even when dirname(imagePath) is ENOENT", async () => {
		const missingDir = "/nonexistent-worktree-dir-for-ro-guard";
		state.readdirMap.set(missingDir, [] as readonly string[]);
		// Override readdir to throw ENOENT for missingDir by removing it from readdirMap (real fs returns ENOENT).
		state.readdirMap.delete(missingDir);
		state.losetupDefault = { exitCode: 0, stdout: "/dev/loop9 9:0 1001 1\n" };
		// Use a short aborted signal after first check? No, our mocked sleepFor advances state.nowMs fast!
		await assert.rejects(
			() =>
				assertNoReadOnlyCheckMounted(`${missingDir}/worktree.img`, undefined, { dev: IMAGE_DEV, ino: IMAGE_INO }),
			(error: unknown) => error instanceof Error && /read-only/u.test(error.message),
		);
	});

	test("post-mount recovery rollback reports truthful still-mounted state on umount EBUSY and skips umount if mount swapped", async () => {
		const mnt = "/worktrees/a/wt";
		const imgDir = "/worktrees/a";
		const controller = createDefaultMountController("linux");
		const origErr = new SnapshotError({ code: "io", message: "upload failed", retryable: true });
		const context = {
			imagePath: IMAGE_FILE,
			mountPoint: mnt,
			format: "xfs-raw" as const,
			chain: "main",
			generation: 2,
			baseId: "base-1",
		};
		const setupCommon = (
			mountInfoAfterMount = `21 1 8:1 / / rw - ext4 /dev/sda1 rw\n500 21 7:3 / ${mnt} rw - xfs /dev/loop3 rw\n`,
		) => {
			state.nowMs = 1_000;
			state.sleepCalls = [];
			state.timeoutDeadlines = [];
			state.losetupCalls = [];
			state.mountCalls = [];
			state.umountCalls = [];
			state.mkdirMocked.add(mnt);
			state.realpathMap.set(mnt, mnt);
			state.readdirMap.set(imgDir, []);
			state.readQueue.set("/proc/self/mountinfo", ["21 1 8:1 / / rw - ext4 /dev/sda1 rw\n", mountInfoAfterMount]);
			state.readDefault.set("/proc/self/mountinfo", mountInfoAfterMount);
			state.readDefault.set("/proc/self/fdinfo/88", "pos:\t0\nflags:\t02004000\nmnt_id:\t500\n");
			state.readDefault.set("/proc/self/status", "CapEff:\t0000000000000000\nCapBnd:\t000001ffffffffff\n");
			state.lstatMap.set("/dev/loop-control", { isBlockDevice: false, rdev: 0n });
			state.openMap.set(IMAGE_FILE, { fd: 77, isFile: true, dev: IMAGE_DEV, ino: IMAGE_INO });
			state.openMap.set(mnt, { fd: 88, isDirectory: true, dev: LOOP_DEV, ino: 128n });
			state.losetupQueue = [
				{ exitCode: 0, stdout: "" },
				{ exitCode: 0, stdout: "9:0 9999 0 0 0\n" },
			];
		};

		// Case 1: rollback umount fails with EBUSY -> must NOT claim detached, must name /dev/loop3 + EBUSY + sudo umount!
		setupCommon();
		state.lstatMap.set(mnt, { isDirectory: true, dev: LOOP_DEV, ino: 128n });
		state.umountDefault = { exitCode: 32, stdout: "", stderr: "umount: /worktrees/a/wt: target is busy.\n" };
		const busyResult = await remountAfterFailedRelease(controller, context, origErr, {
			expectedIdentity: { dev: IMAGE_DEV, ino: IMAGE_INO },
		});
		assert.equal(state.umountCalls.length, 1, "attempted rollback umount");
		assert.doesNotMatch(
			busyResult.message,
			/left the worktree detached/u,
			"must not falsely claim detached on EBUSY",
		);
		assert.match(busyResult.message, /\/dev\/loop3/u, "names the mounted loop device");
		assert.match(busyResult.message, /target is busy/u, "preserves actual umount failure");
		assert.match(busyResult.message, /sudo umount/u, "gives safe manual unmount guidance");
		assert.ok(state.timeoutDeadlines.length >= 2, "bounded post-mount verification with its own timeout");

		// Case 2: older mount ID (400) moved on top of our mount (500) so 400 sorts BEFORE 500 in mountinfo ->
		// live reopened fd sees mnt_id 400 (not 500) -> must NOT call umount by path!
		setupCommon(
			`21 1 8:1 / / rw - ext4 /dev/sda1 rw\n400 500 7:3 / ${mnt} rw - xfs /dev/loop3 rw\n500 21 7:3 / ${mnt} rw - xfs /dev/loop3 rw\n`,
		);
		state.openQueue.set(mnt, [
			{ fd: 88, isDirectory: true, dev: LOOP_DEV, ino: 128n },
			{ fd: 89, isDirectory: true, dev: LOOP_DEV, ino: 128n },
		]);
		state.readDefault.set("/proc/self/fdinfo/89", "pos:\t0\nflags:\t02004000\nmnt_id:\t400\n");
		state.lstatMap.set(mnt, { isDirectory: true, dev: LOOP_DEV, ino: 128n });
		state.umountDefault = { exitCode: 0, stdout: "" };
		const swappedResult = await remountAfterFailedRelease(controller, context, origErr, {
			expectedIdentity: { dev: IMAGE_DEV, ino: IMAGE_INO },
		});
		assert.equal(state.umountCalls.length, 0, "never unmounts a newer stacked/swapped mount ID by path");
		assert.doesNotMatch(swappedResult.message, /left the worktree detached/u, "must not falsely claim detached");
		assert.doesNotMatch(
			swappedResult.message,
			/sudo umount/u,
			"must not instruct user to blindly umount a changed/unknown target",
		);
		assert.match(swappedResult.message, /\/dev\/loop3/u, "names the unverified loop device");
		assert.match(swappedResult.message, /changed before rollback/u, "explains why path umount was skipped");

		// Case 3: rollback umount exits 0, but post-umount mountinfo is unreadable -> must NOT report detached!
		setupCommon();
		state.readQueue.set("/proc/self/mountinfo", [
			"21 1 8:1 / / rw - ext4 /dev/sda1 rw\n",
			`21 1 8:1 / / rw - ext4 /dev/sda1 rw\n500 21 7:3 / ${mnt} rw - xfs /dev/loop3 rw\n`,
			errnoError("EACCES", "/proc/self/mountinfo"),
		]);
		state.readDefault.set("/proc/self/mountinfo", errnoError("EACCES", "/proc/self/mountinfo"));
		state.lstatMap.set(mnt, { isDirectory: true, dev: makeDev(8n, 1n), ino: 10n });
		state.umountDefault = { exitCode: 0, stdout: "" };
		const unreadableResult = await remountAfterFailedRelease(controller, context, origErr, {
			expectedIdentity: { dev: IMAGE_DEV, ino: IMAGE_INO },
		});
		assert.equal(state.umountCalls.length, 1, "attempted rollback umount");
		assert.doesNotMatch(
			unreadableResult.message,
			/left the worktree detached/u,
			"unreadable mountinfo after umount must fail closed, never claim detached",
		);
		assert.match(unreadableResult.message, /could not be confirmed detached/u);

		// Case 4: rollback umount exits 0, mountinfo is empty, but post-umount lstat throws -> must NOT report detached!
		setupCommon();
		state.readQueue.set("/proc/self/mountinfo", [
			"21 1 8:1 / / rw - ext4 /dev/sda1 rw\n",
			`21 1 8:1 / / rw - ext4 /dev/sda1 rw\n500 21 7:3 / ${mnt} rw - xfs /dev/loop3 rw\n`,
			"21 1 8:1 / / rw - ext4 /dev/sda1 rw\n",
		]);
		state.readDefault.set("/proc/self/mountinfo", "21 1 8:1 / / rw - ext4 /dev/sda1 rw\n");
		state.lstatMap.set(mnt, errnoError("EACCES", mnt));
		state.umountDefault = { exitCode: 0, stdout: "" };
		const lstatErrResult = await remountAfterFailedRelease(controller, context, origErr, {
			expectedIdentity: { dev: IMAGE_DEV, ino: IMAGE_INO },
		});
		assert.equal(state.umountCalls.length, 1);
		assert.doesNotMatch(
			lstatErrResult.message,
			/left the worktree detached/u,
			"failed lstat after umount must fail closed, never claim detached",
		);
		assert.equal(
			state.nativeMountCalls.length,
			0,
			"unprivileged sudo path must never invoke native mountLinuxLoopVerified",
		);
	});

	test("privileged recovery remount (CapEff CAP_SYS_ADMIN) uses native fd-pinned mountLinuxLoopVerified, handles hard errors truthfully, and falls back directly without sudo only when eligible", async () => {
		setupValidLoopNode();
		const mnt = "/worktrees/a/wt";
		const imgDir = "/worktrees/a";
		const controller = createDefaultMountController("linux");
		const origErr = new SnapshotError({ code: "io", message: "upload failed", retryable: true });
		const context = {
			imagePath: IMAGE_FILE,
			mountPoint: mnt,
			format: "xfs-raw" as const,
			chain: "main",
			generation: 2,
			baseId: "base-1",
		};
		const setupPrivileged = () => {
			state.losetupCalls = [];
			state.mountCalls = [];
			state.umountCalls = [];
			state.nativeMountCalls = [];
			state.nativeMountOmitted = false;
			state.sudoAvailable = false; // No sudo at all: effective CAP_SYS_ADMIN alone suffices!
			state.mkdirMocked.add(mnt);
			state.realpathMap.set(mnt, mnt);
			state.readdirMap.set(imgDir, []);
			state.readQueue.set("/proc/self/mountinfo", [
				"21 1 8:1 / / rw - ext4 /dev/sda1 rw\n",
				`21 1 8:1 / / rw - ext4 /dev/sda1 rw\n500 21 7:3 / ${mnt} rw - xfs /dev/loop3 rw\n`,
			]);
			state.readDefault.set(
				"/proc/self/mountinfo",
				`21 1 8:1 / / rw - ext4 /dev/sda1 rw\n500 21 7:3 / ${mnt} rw - xfs /dev/loop3 rw\n`,
			);
			state.readDefault.set("/proc/self/fdinfo/88", "pos:\t0\nflags:\t02004000\nmnt_id:\t500\n");
			// Effective CAP_SYS_ADMIN (bit 21 = 0x200000) even when euid != 0.
			state.readDefault.set("/proc/self/status", "CapEff:\t0000000000200000\nCapBnd:\t0000000000200000\n");
			state.lstatMap.set("/dev/loop-control", { isBlockDevice: false, rdev: 0n });
			state.lstatMap.set(mnt, { isDirectory: true, dev: LOOP_DEV, ino: 128n });
			state.openMap.set(IMAGE_FILE, { fd: 77, isFile: true, dev: IMAGE_DEV, ino: IMAGE_INO });
			state.openMap.set(mnt, { fd: 88, isDirectory: true, dev: LOOP_DEV, ino: 128n });
			state.losetupQueue = [{ exitCode: 0, stdout: "" }];
		};

		// 1. Privileged native happy path: mounts via mountLinuxLoopVerified with zero mount/sudo/umount subprocesses.
		setupPrivileged();
		state.nativeMountResult = { mounted: true, loopDevice: "/dev/loop3", fallbackEligible: false };
		const okResult = await remountAfterFailedRelease(controller, context, origErr, {
			expectedIdentity: { dev: IMAGE_DEV, ino: IMAGE_INO },
		});
		assert.equal(okResult.message, origErr.message, "native recovery mount succeeded cleanly");
		assert.equal(state.nativeMountCalls.length, 1);
		assert.deepEqual(state.nativeMountCalls[0], {
			imagePath: IMAGE_FILE,
			mountPoint: mnt,
			expectedDevice: IMAGE_DEV.toString(),
			expectedInode: IMAGE_INO.toString(),
		});
		assert.equal(state.mountCalls.length, 0, "must not spawn mount -o loop when native succeeds");
		assert.equal(state.umountCalls.length, 0);

		// 2. Native open_image ESTALE -> fails closed detached, NEVER falls back to mount -o loop.
		setupPrivileged();
		state.nativeMountResult = {
			mounted: false,
			code: "ESTALE",
			stage: "open_image",
			message: "image identity mismatch",
			fallbackEligible: false,
		};
		const staleResult = await remountAfterFailedRelease(controller, context, origErr, {
			expectedIdentity: { dev: IMAGE_DEV, ino: IMAGE_INO },
		});
		assert.equal(state.nativeMountCalls.length, 1);
		assert.equal(state.mountCalls.length, 0, "must never fall back to mount -o loop on ESTALE");
		assert.match(staleResult.message, /left the worktree detached instead of mounting an unverified image/u);

		// 3. Native post_mount_changed -> NEVER claims detached, NEVER advises blind sudo umount, NEVER calls umount.
		setupPrivileged();
		state.nativeMountResult = {
			mounted: false,
			code: "EIO",
			stage: "post_mount_changed",
			message: "the mount point changed during recovery mount, so Atomic did not unmount it",
			loopDevice: "/dev/loop7",
			fallbackEligible: false,
		};
		const changedResult = await remountAfterFailedRelease(controller, context, origErr, {
			expectedIdentity: { dev: IMAGE_DEV, ino: IMAGE_INO },
		});
		assert.equal(state.mountCalls.length, 0);
		assert.equal(state.umountCalls.length, 0, "must never blind-unmount a changed mount");
		assert.doesNotMatch(changedResult.message, /left the worktree detached/u);
		assert.doesNotMatch(changedResult.message, /sudo umount/u);
		assert.match(changedResult.message, /\/dev\/loop7/u);

		// 4. Native scan EEXIST (duplicate/incompatible loop) -> fails closed detached, no mount -o loop fallback.
		setupPrivileged();
		state.nativeMountResult = {
			mounted: false,
			code: "EEXIST",
			stage: "scan",
			message: "loop device /dev/loop5 already backs this image",
			fallbackEligible: false,
		};
		const dupResult = await remountAfterFailedRelease(controller, context, origErr, {
			expectedIdentity: { dev: IMAGE_DEV, ino: IMAGE_INO },
		});
		assert.equal(state.mountCalls.length, 0, "must never fall back to mount -o loop on duplicate loop");
		assert.match(dupResult.message, /loop device \/dev\/loop5 already backs this image/u);

		// 4b. Native open_mount_point ELOOP -> truthful mount-point error (does not blame the image), no fallback.
		setupPrivileged();
		state.nativeMountResult = {
			mounted: false,
			code: "ELOOP",
			stage: "open_mount_point",
			message: "cannot open mount point '/worktrees/a/wt': Too many levels of symbolic links",
			fallbackEligible: false,
		};
		const badMntResult = await remountAfterFailedRelease(controller, context, origErr, {
			expectedIdentity: { dev: IMAGE_DEV, ino: IMAGE_INO },
		});
		assert.equal(state.mountCalls.length, 0);
		assert.match(badMntResult.message, /mount point "\/worktrees\/a\/wt" is not a real directory/u);

		// 4c. Ambiguous non-root account with CAP_SYS_ADMIN alone (without CAP_DAC_OVERRIDE) while sudo IS available ->
		// conservatively selects the FULL sudo -n path up front (including the privileged pre-mount RO check reclaim &
		// guard, with zero native calls and zero mid-mount fallback!).
		if (process.getuid?.() !== 0) {
			setupPrivileged();
			state.sudoAvailable = true;
			// Place a mounted stale read-only check folder beside IMAGE_FILE to verify both linuxCheckMountReads
			// (losetup) and detachReadOnlyCheck (umount) run under sudo -n before mounting!
			const ownerTag = await tempOwnerTag();
			const staleName = `.atomic-image-check-999999-${ownerTag}-stale`;
			const staleCheckDir = `${imgDir}/${staleName}`;
			state.readdirMap.set(imgDir, [staleName]);
			state.realpathMap.set(staleCheckDir, staleCheckDir);
			state.lstatMap.set(staleCheckDir, { isDirectory: true, dev: LOOP_DEV, ino: 555n });
			state.lstatMap.set(`${staleCheckDir}/mnt`, errnoError("ENOENT", `${staleCheckDir}/mnt`));
			state.statMap.set(imgDir, { dev: IMAGE_DEV, ino: 10n });
			state.readQueue.set("/proc/self/mountinfo", [
				`21 1 8:1 / / rw - ext4 /dev/sda1 rw\n601 21 7:8 / ${staleCheckDir} ro - xfs /dev/loop8 ro\n`,
				`21 1 8:1 / / rw - ext4 /dev/sda1 rw\n601 21 7:8 / ${staleCheckDir} ro - xfs /dev/loop8 ro\n`,
				`21 1 8:1 / / rw - ext4 /dev/sda1 rw\n601 21 7:8 / ${staleCheckDir} ro - xfs /dev/loop8 ro\n`,
				"21 1 8:1 / / rw - ext4 /dev/sda1 rw\n",
				"21 1 8:1 / / rw - ext4 /dev/sda1 rw\n",
				`21 1 8:1 / / rw - ext4 /dev/sda1 rw\n500 21 7:3 / ${mnt} rw - xfs /dev/loop3 rw\n`,
			]);
			state.lstatQueue.set(staleCheckDir, [
				{ isDirectory: true, dev: LOOP_DEV, ino: 555n },
				{ isDirectory: true, dev: IMAGE_DEV, ino: 555n },
				{ isDirectory: true, dev: IMAGE_DEV, ino: 555n },
				{ isDirectory: true, dev: IMAGE_DEV, ino: 555n },
			]);
			state.losetupQueue = [
				{ exitCode: 0, stdout: "9:0 1001 1\n" },
				{ exitCode: 0, stdout: "" },
				{ exitCode: 0, stdout: "9:0 1001 0 0 0\n" },
			];
			const sudoPathOk = await remountAfterFailedRelease(controller, context, origErr, {
				expectedIdentity: { dev: IMAGE_DEV, ino: IMAGE_INO },
			});
			assert.equal(sudoPathOk.message, origErr.message);
			assert.equal(
				state.nativeMountCalls.length,
				0,
				"ambiguous non-root CAP_SYS_ADMIN with sudo selects full sudo path",
			);
			assert.equal(state.mountCalls.length, 1);
			assert.equal(state.mountCalls[0]?.[0], "/usr/bin/sudo", "mount runs under sudo -n");
			assert.equal(state.losetupCalls[0]?.[0], "/usr/bin/sudo", "stale RO check losetup runs under sudo -n");
			assert.equal(state.losetupCalls[1]?.[0], "/usr/bin/sudo", "pre-mount RO loop guard runs under sudo -n");
			assert.equal(state.umountCalls.length, 1, "stale RO check detached before mount");
			assert.equal(state.umountCalls[0]?.[0], "/usr/bin/sudo", "stale RO check umount runs under sudo -n");

			// 4d. Hard native scan EACCES (with fallbackEligible: false) on the direct path (no sudo, or CAP_DAC_OVERRIDE)
			// stays strictly fail-closed and NEVER retries via pathname mount!
			setupPrivileged();
			state.sudoAvailable = true;
			// Effective CAP_SYS_ADMIN | CAP_DAC_OVERRIDE -> direct native path chosen up front.
			state.readDefault.set("/proc/self/status", "CapEff:\t0000000000200002\nCapBnd:\t0000000000200002\n");
			state.nativeMountResult = {
				mounted: false,
				code: "EACCES",
				stage: "scan",
				message: "cannot read /sys/block/loop9/loop/backing_file: Permission denied",
				fallbackEligible: false,
			};
			const hardScanErr = await remountAfterFailedRelease(controller, context, origErr, {
				expectedIdentity: { dev: IMAGE_DEV, ino: IMAGE_INO },
			});
			assert.equal(state.nativeMountCalls.length, 1);
			assert.equal(
				state.mountCalls.length,
				0,
				"hard scan refusal (fallbackEligible: false) must NEVER fall back to mount -o loop",
			);
			assert.match(hardScanErr.message, /cannot read \/sys\/block\/loop9\/loop\/backing_file/u);
		}

		// 5. Privileged fallback eligible (no /dev/loop-control & no usable visible node -> ENODEV) ->
		// runs /usr/bin/mount -o loop + post-mount verification DIRECTLY WITHOUT SUDO!
		setupPrivileged();
		state.nativeMountResult = {
			mounted: false,
			code: "ENODEV",
			stage: "loop_control",
			message: "no /dev/loop-control or usable visible /dev/loopN device is available",
			fallbackEligible: true,
		};
		state.losetupQueue = [
			{ exitCode: 0, stdout: "" },
			{ exitCode: 0, stdout: "9:0 1001 0 0 0\n" },
		];
		const fallbackOk = await remountAfterFailedRelease(controller, context, origErr, {
			expectedIdentity: { dev: IMAGE_DEV, ino: IMAGE_INO },
		});
		assert.equal(fallbackOk.message, origErr.message, "privileged direct fallback succeeded");
		assert.equal(state.nativeMountCalls.length, 1);
		assert.equal(state.mountCalls.length, 1, "fell back to direct mount -o loop");
		assert.equal(
			state.mountCalls[0]?.[0],
			"/usr/bin/mount",
			"privileged fallback must invoke mount directly without sudo",
		);
		assert.equal(state.losetupCalls.length, 2, "post-mount losetup verification ran");
		assert.equal(state.losetupCalls[1]?.[0], "/bin/sh", "post-mount losetup ran directly without sudo");

		// 6. Native binding missing mountLinuxLoopVerified (older addon) -> same direct fallback without sudo.
		setupPrivileged();
		state.nativeMountOmitted = true;
		state.losetupQueue = [
			{ exitCode: 0, stdout: "" },
			{ exitCode: 0, stdout: "9:0 1001 0 0 0\n" },
		];
		const missingExportOk = await remountAfterFailedRelease(controller, context, origErr, {
			expectedIdentity: { dev: IMAGE_DEV, ino: IMAGE_INO },
		});
		assert.equal(missingExportOk.message, origErr.message);
		assert.equal(state.mountCalls.length, 1);
		assert.equal(state.mountCalls[0]?.[0], "/usr/bin/mount");
	});

	test("mountedImagePath resolves native /proc/self/fd/<N> mounts from kernel major:minor, respects live mnt_id stack order, and never exposes proc fd paths or covered rows", async () => {
		const controller = createDefaultMountController("linux");
		const mnt = "/worktrees/a/wt";
		state.realpathMap.set(mnt, mnt);
		state.realpathMap.set(IMAGE_FILE, IMAGE_FILE);
		state.realpathMap.set("/sys/dev/block/7:3", "/sys/devices/virtual/block/loop3");

		// 1. Native fd-pinned mount (`/proc/self/fd/25`, device 7:3) with reversed stacked rows (live mnt_id 400
		//    appears BEFORE lower row 500) -> resolves exact image path via kernel 7:3 sysfs, never returning /proc/self/fd/25.
		state.readDefault.set(
			"/proc/self/mountinfo",
			[
				"21 1 8:1 / / rw - ext4 /dev/sda1 rw",
				`400 500 7:3 / ${mnt} rw,nosuid,nodev,noatime - xfs /proc/self/fd/25 rw,nouuid`,
				`500 21 7:9 / ${mnt} rw - xfs /dev/loop9 rw`,
			].join("\n"),
		);
		state.openMap.set(mnt, { fd: 88, isDirectory: true, dev: LOOP_DEV, ino: 128n });
		state.readDefault.set("/proc/self/fdinfo/88", "pos:\t0\nflags:\t02004000\nmnt_id:\t400\n");
		state.readDefault.set("/sys/dev/block/7:3/loop/backing_file", `${IMAGE_FILE}\n`);
		state.ioEvents = [];
		assert.equal(await controller.mountedImagePath!(mnt), IMAGE_FILE);
		// Verify live directory fd was kept open through both mountinfo AND sysfs backing_file reads.
		const mountinfoIdx = state.ioEvents.indexOf("read:/proc/self/mountinfo");
		const backingIdx = state.ioEvents.indexOf("read:/sys/dev/block/7:3/loop/backing_file");
		const closeIdx = state.ioEvents.indexOf(`close:${mnt}`);
		assert.ok(
			mountinfoIdx >= 0 && backingIdx > mountinfoIdx && closeIdx > backingIdx,
			JSON.stringify(state.ioEvents),
		);

		// 2. Native `/proc/self/fd/25` mount AND `/dev/loop3` mount whose sysfs backing file is unreadable ->
		//    BOTH return non-path sentinel `loop-device:7:3` regardless of source spelling!
		state.readDefault.set(
			"/sys/dev/block/7:3/loop/backing_file",
			errnoError("ENOENT", "/sys/dev/block/7:3/loop/backing_file"),
		);
		state.readDefault.set(
			"/sys/block/loop3/loop/backing_file",
			errnoError("ENOENT", "/sys/block/loop3/loop/backing_file"),
		);
		assert.equal(await controller.mountedImagePath!(mnt), "loop-device:7:3");
		assert.equal(await controller.isMounted!(mnt), true);
		state.readDefault.set(
			"/proc/self/mountinfo",
			`21 1 8:1 / / rw - ext4 /dev/sda1 rw\n400 21 7:3 / ${mnt} rw - xfs /dev/loop3 rw\n`,
		);
		assert.equal(await controller.mountedImagePath!(mnt), "loop-device:7:3");

		// 3. Mismatched live mnt_id (999 not matching any row at mnt) -> must NOT fall back to a covered target-path row!
		state.readDefault.set("/proc/self/fdinfo/88", "pos:\t0\nflags:\t02004000\nmnt_id:\t999\n");
		assert.equal(await controller.mountedImagePath!(mnt), "mounted-device:unknown");

		// 4. Unreadable live fdinfo -> must NOT fall back to a covered target-path row!
		state.readDefault.set("/proc/self/fdinfo/88", errnoError("EACCES", "/proc/self/fdinfo/88"));
		assert.equal(await controller.mountedImagePath!(mnt), "mounted-device:unknown");

		// 5. Unreadable /proc/self/mountinfo -> mountedImagePath returns unknown (NEVER undefined!),
		//    isMounted returns false, AND unmount refuses WITHOUT invoking umount!
		state.umountCalls = [];
		state.readDefault.set("/proc/self/mountinfo", errnoError("EACCES", "/proc/self/mountinfo"));
		assert.equal(await controller.mountedImagePath!(mnt), "mounted-device:unknown");
		assert.equal(await controller.isMounted!(mnt), false);
		await assert.rejects(
			controller.unmount({ imagePath: IMAGE_FILE, mountPoint: mnt, format: "xfs-raw" }),
			/couldn't confirm whether/u,
		);
		assert.equal(state.umountCalls.length, 0, "unreadable mountinfo must never authorize pathname umount");

		// 6. Unresolvable mountPoint (EACCES on realpath) with BOTH zero matching rows AND a same-spelling row in
		//    /proc/self/mountinfo -> unknown (NEVER undefined, NEVER "mounted"), unmount refuses WITHOUT calling umount,
		//    and remountAfterFailedRelease refuses WITHOUT mounting over the unverified target!
		for (const table of [
			"21 1 8:1 / / rw - ext4 /dev/sda1 rw\n",
			`21 1 8:1 / / rw - ext4 /dev/sda1 rw\n400 21 7:3 / ${mnt} rw - xfs /dev/loop3 rw\n`,
		]) {
			state.umountCalls = [];
			state.mountCalls = [];
			state.nativeMountCalls = [];
			state.readDefault.set("/proc/self/mountinfo", table);
			state.realpathMap.set(mnt, errnoError("EACCES", mnt));
			assert.equal(await controller.mountedImagePath!(mnt), "mounted-device:unknown");
			assert.equal(await controller.isMounted!(mnt), false);
			await assert.rejects(
				controller.unmount({ imagePath: IMAGE_FILE, mountPoint: mnt, format: "xfs-raw" }),
				/couldn't confirm whether/u,
			);
			assert.equal(state.umountCalls.length, 0, "unresolvable mountPoint must never authorize pathname umount");
			const remountRefused = await remountAfterFailedRelease(
				controller,
				{
					imagePath: IMAGE_FILE,
					mountPoint: mnt,
					format: "xfs-raw",
					chain: "main",
					generation: 2,
					baseId: "base-1",
				},
				new SnapshotError({ code: "io", message: "upload failed", retryable: true }),
				{ expectedIdentity: { dev: IMAGE_DEV, ino: IMAGE_INO } },
			);
			assert.match(remountRefused.message, /couldn't confirm whether .* is detached/u);
			assert.equal(state.mountCalls.length, 0, "unknown mount state must never authorize recovery mount");
			assert.equal(state.nativeMountCalls.length, 0, "unknown mount state must never invoke native mount");
		}

		// 7. Confirmed resolved target + readable mountinfo + zero rows -> returns undefined.
		state.realpathMap.set(mnt, mnt);
		state.readDefault.set("/proc/self/mountinfo", "21 1 8:1 / / rw - ext4 /dev/sda1 rw\n");
		assert.equal(await controller.mountedImagePath!(mnt), undefined);
		assert.equal(await controller.isMounted!(mnt), false);
	});
});
