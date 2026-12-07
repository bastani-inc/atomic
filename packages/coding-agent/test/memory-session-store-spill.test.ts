import assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import type * as fsPromises from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import v8 from "node:v8";
import { afterEach, describe, it, test, vi } from "vitest";
import { collectGarbage } from "../../../test/helpers/collect-garbage.js";
import { resolveSessionStore } from "../src/core/session-storage.js";
import {
	isRetryableStorageError,
	isSessionSpillError,
	isStorageError,
	rehydrateStorageError,
	SESSION_SPILL_ERROR_CODES,
	SessionSpillError,
	serializeStorageError,
} from "../src/core/storage/errors.js";
import { StorageProvider } from "../src/core/storage/provider.js";
import { registerSessionStoreConformance } from "../src/core/storage/session/conformance.js";
import { SessionInvalidTextError, StoreClosedError } from "../src/core/storage/session/errors.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import {
	releasedHistoryDirectory,
	releasedHistoryFiles,
	sweepReleasedHistory,
} from "../src/core/storage/session/released-history-files.js";
import type { SessionStore } from "../src/core/storage/session/types.js";
import { setWindowsDirectorySecurityReaderForTesting } from "../src/core/tools/windows-directory-security.js";
import {
	actual,
	agentDir,
	created,
	entries,
	entry,
	entryBytes,
	files,
	header,
	holdNextOpen,
	mkdir,
	newStore,
	open,
	opened,
	processDirectories,
	readFile,
	releasedHistoryUnder,
	rename,
	rm,
	spillDirectories,
	spillFileSizes,
} from "./memory-session-store-spill-fixtures.js";

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		open: vi.fn(actual.open),
		readFile: vi.fn(actual.readFile),
		rm: vi.fn(actual.rm),
		mkdir: vi.fn(actual.mkdir),
		copyFile: vi.fn(actual.copyFile),
		rename: vi.fn(actual.rename),
	};
});
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return { ...actual, execFile: vi.fn(actual.execFile) };
});

const OVERSIZED_ENTRY_BYTES = 8 * 1024 * 1024;
/** Sessions released one after another on one store: each used to leave its waits on the store until it closed. */
const RELEASED_SESSIONS = 300;
const RAW_ENTRY_CHUNK_BYTES = 1024 * 1024;

/** Lets `turns` turns of the event loop pass, enough for file operations already started to finish. */
async function eventLoopTurns(turns: number): Promise<void> {
	for (let turn = 0; turn < turns; turn++) await new Promise((resolve) => setImmediate(resolve));
}

afterEach(async () => {
	vi.restoreAllMocks();
	// mockReset, not mockClear: a failure a test queued with a *Once call and did not use must not reach the next test.
	for (const mock of [open, readFile, rm, mkdir, rename]) mock.mockReset();
	for (const store of opened.splice(0)) await store.close().catch(() => undefined);
});

describe("a released session's history leaves process memory (#4502)", () => {
	test("a memory selection opens a store that keeps released history on disk, as SDK hosts and --no-session get it", async () => {
		const store = await new StorageProvider().openSessionStore({ kind: "memory" }, { agentDir, domain: "sessions" });
		const history = entries("e", 4);
		await store.create(header("s"), history);
		await store.releaseSession?.("s");
		assert.deepEqual(spillFileSizes(), [entryBytes(history)]);
		assert.deepEqual((await store.load("s")).entries, history);
		await store.close();
		assert.deepEqual(spillDirectories(), []);
	});

	test("the history is under the agent directory, in a directory named for this process, owner-only, and removed when the last handle closes", async () => {
		const store = new MemorySessionStore(undefined, files);
		await created(store, "s", entries("e", 5));
		await store.releaseSession("s");
		const [{ path, files: names }] = spillDirectories();
		const processDirectory = join(path, "..");
		const [pid, start] = (processDirectory.split(/[\\/]/).at(-1) as string).split("-");
		assert.equal(join(processDirectory, "..", ".."), releasedHistoryUnder(agentDir));
		assert.equal(releasedHistoryDirectory(agentDir), releasedHistoryUnder(agentDir));
		assert.equal(Number(pid), process.pid);
		if (process.platform === "linux") {
			const stat = fs.readFileSync("/proc/self/stat", "utf8");
			assert.equal(start, stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19], "the start time the kernel gives");
		} else assert.match(start as string, /^[A-Za-z0-9]+$/);
		if (process.platform !== "win32") {
			assert.equal(statSync(processDirectory).mode & 0o777, 0o700);
			assert.equal(statSync(path).mode & 0o777, 0o700);
			assert.equal(statSync(join(path, names[0] as string)).mode & 0o777, 0o600);
		}

		const reopened = await store.reopen();
		await store.close();
		assert.ok(existsSync(path), "a handle reopen() made keeps the directory");
		assert.deepEqual((await reopened.load("s")).entries, entries("e", 5));
		await assert.rejects(store.load("s"), (error: Error) => error instanceof StoreClosedError);

		await reopened.close();
		assert.equal(existsSync(path), false);
		assert.equal(existsSync(processDirectory), false, "the process's directory goes with its last store");
		assert.deepEqual(reopened.spillDegradation(), []);
	});

	test("a directory left by a store never closed is removed at exit, by one listener for the whole process", async () => {
		const listening = () =>
			process.listeners("exit").filter((listener) => listener.toString().includes("usedProcessDirectories"));
		const before = listening();
		vi.resetModules();
		const fresh = await import("../src/core/storage/session/released-history-files.js");
		const first = new MemorySessionStore(undefined, fresh.releasedHistoryFiles(agentDir));
		const second = new MemorySessionStore(undefined, fresh.releasedHistoryFiles(agentDir));
		for (const store of [first, second]) {
			await store.create(header("s"), entries("e", 5));
			await store.releaseSession("s");
		}
		const added = listening().filter((listener) => !before.includes(listener));
		assert.equal(added.length, 1);
		const directories = spillDirectories().map(({ path }) => path);
		assert.equal(directories.length, 2);
		(added[0] as () => void)();
		assert.deepEqual(
			directories.filter((path) => existsSync(path)),
			[],
		);
		process.removeListener("exit", added[0] as () => void);
	});

	test("closing a store waits for a write in flight, then removes the directory; a store that never wrote removes nothing", async () => {
		const store = new MemorySessionStore(undefined, files);
		await created(store, "s", entries("e", 5));
		const resume = holdNextOpen();
		const releasing = store.releaseSession("s");
		await vi.waitFor(() => assert.equal(open.mock.calls.length, 1));
		const [{ path }] = spillDirectories();
		const closing = store.close();
		await eventLoopTurns(20);
		assert.ok(existsSync(path), "the directory stays while a write is in flight");
		resume();
		await Promise.all([releasing, closing]);
		assert.deepEqual(spillDirectories(), []);
		assert.deepEqual(store.spillDegradation(), []);

		const unused = new MemorySessionStore(undefined, files);
		await created(unused, "u", entries("u", 2));
		await unused.close();
		assert.deepEqual(unused.spillDegradation(), []);
		assert.equal(rm.mock.calls.length, 1, "only the directory that was written is removed");
	});

	test("a release waiting behind a write in flight writes nothing for a session deleted meanwhile, and the delete leaves no file", async () => {
		const store = newStore();
		await created(store, "s", entries("a", 5));
		const resume = holdNextOpen();
		const first = store.releaseSession("s");
		await vi.waitFor(() => assert.equal(open.mock.calls.length, 1));
		await store.append("s", entries("b", 2), { expectSeq: 5 });
		const second = store.releaseSession("s");
		const deleting = store.delete("s");
		await eventLoopTurns(20);
		resume();
		await Promise.all([first, second, deleting]);
		assert.equal(open.mock.calls.length, 1);
		assert.deepEqual(spillFileSizes(), []);
		assert.deepEqual(store.spillDegradation(), []);
	});

	test("releasing session after session leaves nothing waiting on the store for each release (#7111)", async () => {
		const store = newStore();
		await created(store, "first", entries("first", 1));
		await store.releaseSession("first");
		const livePromises = async () => {
			// The file mocks keep every result they returned, promises included.
			for (const mock of [open, readFile, rm, mkdir, rename]) mock.mockClear();
			await collectGarbage();
			return v8.queryObjects(Promise, { format: "count" });
		};
		const before = await livePromises();
		for (let index = 0; index < RELEASED_SESSIONS; index++) {
			await created(store, `s${index}`, entries(`s${index}`, 1));
			await store.releaseSession(`s${index}`);
		}
		const after = await livePromises();
		assert.ok(
			after - before < RELEASED_SESSIONS / 10,
			`${after - before} more promises stay alive after ${RELEASED_SESSIONS} sessions were released`,
		);
		assert.deepEqual((await store.load("s0")).entries, entries("s0", 1));
	});

	test("releasing a session held in one buffer writes that buffer without copying it", async () => {
		const store = newStore();
		const encode = vi.spyOn(TextEncoder.prototype, "encode");
		await store.create(header("s"), entries("e", 20));
		const encoded = encode.mock.results.at(-1)?.value;
		assert.ok(encoded instanceof Uint8Array);
		encode.mockRestore();
		const written: Uint8Array[] = [];
		open.mockImplementationOnce(async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			return {
				write: (data: Uint8Array, offset: number, length: number, position: number) => {
					written.push(data);
					return handle.write(data, offset, length, position);
				},
				close: () => handle.close(),
			} as fsPromises.FileHandle;
		});
		await store.releaseSession("s");
		assert.equal(written.length, 1);
		assert.equal(written[0], encoded);
		assert.deepEqual((await store.load("s")).entries, entries("e", 20));
	});

	test("reads a range of entries across released history and the entries appended after it (#5250)", async () => {
		const store = newStore();
		const first = entries("a", 10);
		await created(store, "s", first);
		await store.releaseSession("s");
		const later = entries("b", 10);
		await store.append("s", later, { expectSeq: 10 });
		const page = await store.readEntryRange("s", { fromSeq: 8, toSeq: 13 });
		assert.deepEqual(
			page.entries.map((at) => at.seq),
			[8, 9, 10, 11, 12, 13],
		);
		assert.deepEqual(
			page.entries.map((at) => at.entry),
			[...first.slice(7), ...later.slice(0, 3)],
		);
		assert.equal(page.lastSeq, 20);
		assert.equal(page.throughSeq, 13);
		const capped = await store.readEntryRange("s", { fromSeq: 9, toSeq: 20, maxChars: 1 });
		assert.deepEqual(
			capped.entries.map((at) => at.seq),
			[9],
		);
		assert.equal(capped.throughSeq, 9);
		assert.deepEqual((await store.readEntryRange("s", { fromSeq: 21, toSeq: 30 })).entries, []);
	});

	test("prepares oversized memory-store chunks without holding the event loop and stops on abort (#5250)", async () => {
		const store = newStore();
		const big = entry("big", `${"y".repeat(OVERSIZED_ENTRY_BYTES)} big-tail`);
		const around = [entry("before"), entry("after")];
		await created(store, "s", [around[0]!, big, around[1]!]);
		const expected = Buffer.from(JSON.stringify(big));
		const query = { fromSeq: 1, toSeq: 3, largeEntryBytes: 64 * 1024 };
		for (const released of [false, true]) {
			if (released) await store.releaseSession("s");
			let turns = 0;
			let reading = true;
			const turn = () => {
				turns++;
				if (reading) setImmediate(turn);
			};
			setImmediate(turn);
			const page = await store.readEntryRange("s", query).finally(() => {
				reading = false;
			});
			assert.deepEqual(
				page.entries.map((at) => at.seq),
				[1, 2, 3],
			);
			assert.deepEqual(page.entries[0]?.entry, around[0]);
			assert.deepEqual(page.entries[2]?.entry, around[1]);
			const chunks = page.entries[1]?.rawChunks ?? [];
			assert.ok(Buffer.concat(chunks).equals(expected), "the chunks hold the entry's stored bytes");
			for (const chunk of chunks) {
				assert.ok(chunk.byteLength <= RAW_ENTRY_CHUNK_BYTES);
				assert.equal(chunk.byteOffset, 0);
				assert.equal(chunk.byteLength, chunk.buffer.byteLength, "each chunk is a copy the caller may transfer");
			}
			assert.ok(
				turns >= chunks.length - 1,
				`the read let the event loop turn ${turns} times while it prepared ${chunks.length} chunks`,
			);
			structuredClone(chunks, { transfer: chunks.map((chunk) => chunk.buffer as ArrayBuffer) });
			const again = await store.readEntryRange("s", query);
			assert.ok(
				Buffer.concat(again.entries[1]?.rawChunks ?? []).equals(expected),
				"transferring chunks left the store intact",
			);
		}
		const controller = new AbortController();
		const aborted = store.readEntryRange("s", { ...query, fromSeq: 2, toSeq: 2, signal: controller.signal });
		controller.abort(new Error("stop reading"));
		await assert.rejects(aborted, /stop reading/);
		assert.deepEqual((await store.load("s")).entries, [around[0], big, around[1]]);
	});

	test("a write the filesystem takes in parts still writes the whole history, and the file is closed once", async () => {
		const store = newStore();
		const first = entries("a", 10);
		await created(store, "s", first);
		await store.releaseSession("s");
		const later = entries("b", 10);
		await store.append("s", later, { expectSeq: 10 });
		const writes: number[] = [];
		const lengths: number[] = [];
		let closes = 0;
		open.mockImplementationOnce(async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			return {
				write: (data: Uint8Array, offset: number, length: number, position: number) => {
					writes.push(position);
					lengths.push(length);
					return handle.write(data, offset, Math.min(length, 700), position);
				},
				close: () => {
					closes += 1;
					return handle.close();
				},
			} as unknown as fsPromises.FileHandle;
		});
		await store.releaseSession("s");
		const bytes = 1 + entryBytes(later);
		const parts = Math.ceil(bytes / 700);
		assert.deepEqual(
			writes,
			Array.from({ length: parts }, (_, index) => entryBytes(first) + index * 700),
		);
		assert.deepEqual(
			lengths,
			Array.from({ length: parts }, (_, index) => bytes - index * 700),
		);
		assert.equal(closes, 1);
		assert.deepEqual((await store.load("s")).entries, [...first, ...later]);
	});
});

describe("spill failures are typed and never lose history (#4502)", () => {
	test("closing a store while its first release creates the store's directory does not wait for it, and the directory goes once created", async () => {
		const store = new MemorySessionStore(undefined, files);
		await created(store, "s", entries("e", 3));
		let resume!: () => void;
		const held = new Promise<void>((resolve) => {
			resume = resolve;
		});
		mkdir.mockImplementationOnce(async (...args: Parameters<typeof actual.mkdir>) => {
			await held;
			return actual.mkdir(...args);
		});
		open.mockClear();
		mkdir.mockClear();
		const releasing = store.releaseSession("s");
		await vi.waitFor(() => assert.ok(mkdir.mock.calls.length > 0));
		let closed = false;
		const closing = store.close().then(() => {
			closed = true;
		});
		await eventLoopTurns(20);
		assert.ok(closed, "the close waited for the directory a release was creating");
		await releasing;
		resume();
		await closing;
		// Created after the close, then removed with the process directory, before the next test's store makes its own.
		await vi.waitFor(() => assert.equal(mkdir.mock.settledResults[0]?.type, "fulfilled"));
		await vi.waitFor(() => assert.deepEqual(processDirectories(), []));
		assert.equal(open.mock.calls.length, 0, "nothing was written for a store that closed");
		assert.deepEqual(store.spillDegradation(), []);
	});

	test("a write that fails with something other than an Error keeps that failure as the cause", async () => {
		const store = newStore();
		await created(store, "s", entries("e", 2));
		vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		open.mockImplementationOnce(async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			return {
				write: () => Promise.reject("EIO"),
				close: async () => {
					await handle.close();
					throw new Error("close failed too");
				},
			} as unknown as fsPromises.FileHandle;
		});
		await store.releaseSession("s");
		const [degradation] = store.spillDegradation();
		assert.equal(degradation?.code, "spill-write-failed");
		assert.equal(degradation?.cause, "EIO");
	});

	test("a session id with a NUL character is refused at the boundary", async () => {
		const store = newStore();
		await assert.rejects(store.releaseSession("bad\0id"), (error: Error) => {
			assert.ok(error instanceof SessionInvalidTextError);
			assert.equal(error.field, "sessionId");
			assert.equal(error.reason, "nul-character");
			return true;
		});
	});

	test("across many stores and releases, boot identity and the process's start time are read once and its directory created once", async () => {
		vi.resetModules();
		// On Windows the start time comes from the native module: count those reads with the commands' lookups.
		let nativeStartReads = 0;
		const startTokens = await import("../src/core/process-start-token.js");
		startTokens.setNativeProcessCreationTimeForTesting((pid) => {
			if (pid !== process.pid) return null;
			nativeStartReads += 1;
			return "134000000000000000";
		});
		const fresh = await import("../src/core/storage/session/released-history-files.js");
		const freshChildProcess = vi.mocked(await import("node:child_process"));
		const freshPromises = vi.mocked(await import("node:fs/promises"));
		for (const mock of [freshPromises.readFile, freshChildProcess.execFile, freshPromises.mkdir]) mock.mockClear();
		let securityChecks = 0;
		setWindowsDirectorySecurityReaderForTesting(() => {
			securityChecks += 1;
			return undefined;
		});
		const counted = join(agentDir, "counted");
		const stores = Array.from(
			{ length: 20 },
			() => new MemorySessionStore(undefined, fresh.releasedHistoryFiles(counted)),
		);
		opened.push(...stores);
		try {
			for (const [index, store] of stores.entries())
				for (let session = 0; session < 5; session++) {
					await created(store, `s${session}`, entries(`e${index}-${session}`, 2));
					await store.releaseSession(`s${session}`);
				}
			// Boot identity and process start time each launch their own command on Windows and macOS.
			const bootIdentityLookups =
				freshPromises.readFile.mock.calls.filter(([path]) => String(path) === "/proc/sys/kernel/random/boot_id")
					.length +
				freshChildProcess.execFile.mock.calls.filter(
					([command, args]) =>
						Array.isArray(args) &&
						(args.includes(
							"(Get-CimInstance Win32_OperatingSystem -ErrorAction Stop).LastBootUpTime.ToFileTimeUtc()",
						) ||
							(basename(command) === "sysctl" && args.join(" ") === "-n kern.boottime")),
				).length;
			const startTimeLookups =
				freshPromises.readFile.mock.calls.filter(([path]) => String(path) === `/proc/${process.pid}/stat`).length +
				freshChildProcess.execFile.mock.calls.filter(
					([command, args]) =>
						Array.isArray(args) &&
						(args.includes(`(Get-Process -Id ${process.pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`) ||
							(basename(command) === "ps" && args.join(" ") === `-o lstart= -p ${process.pid}`)),
				).length +
				nativeStartReads;
			assert.equal(bootIdentityLookups, 1);
			assert.equal(startTimeLookups, 1);
			assert.equal(freshPromises.mkdir.mock.calls.length, 1 + stores.length, "the process's, then one per store");
			assert.equal(securityChecks, 0);
			assert.deepEqual(
				stores.map((store) => store.historyBytes().onDisk > 0),
				stores.map(() => true),
			);
		} finally {
			setWindowsDirectorySecurityReaderForTesting(undefined);
			startTokens.setNativeProcessCreationTimeForTesting(undefined);
		}
	});
});

const FIXTURE = fileURLToPath(new URL("./fixtures/released-history-host.ts", import.meta.url));
const REPOSITORY = fileURLToPath(new URL("../../../", import.meta.url));
/** Loading the store through jiti in a new process, then a release: structural, not a slow test. */
const HOST_TIMEOUT_MS = 60_000;
/** Two startup sweeps plus process identity lookups on Windows need setup headroom beyond their removal deadlines. */
const STARTUP_SWEEP_TEST_TIMEOUT_MS = 60_000;
const DIRECTORY_REMOVAL_TIMEOUT_MS = 20_000;
const DIRECTORY_REMOVAL_POLL_MS = 250;

/** Starts a process that releases a session into a store over `root` (see the fixture), once it has printed `ready`. */
async function startHost(root: string, mode: string, ready: string) {
	const child = childProcess.spawn(process.execPath, ["--import", "jiti/register", FIXTURE, root, mode], {
		cwd: REPOSITORY,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
		child.on("exit", (code, signal) => resolve({ code, signal })),
	);
	let output = "";
	let errors = "";
	child.stderr.on("data", (chunk: Buffer) => {
		errors += chunk.toString();
	});
	await new Promise<void>((resolve, reject) => {
		child.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString();
			if (output.includes(ready)) resolve();
		});
		child.on("exit", () => reject(new Error(`the host ended before it printed ${ready}: ${errors}`)));
	});
	return { child, ended };
}

/** Files at any depth under `directory`. */
const filesUnder = (directory: string): string[] =>
	readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name));

/** Observe removal before starting a background sweep; completion, not a one-second polling budget, is the signal. */
async function afterDirectoryRemoval<T>(path: string, start: () => T | Promise<T>): Promise<T> {
	let watcher: fs.FSWatcher | undefined;
	let timeout: ReturnType<typeof setTimeout> | undefined;
	let poll: ReturnType<typeof setInterval> | undefined;
	const removed = new Promise<void>((resolve, reject) => {
		const check = () => {
			if (!existsSync(path)) resolve();
		};
		watcher = fs.watch(dirname(path), check);
		watcher.on("error", reject);
		check();
		poll = setInterval(check, DIRECTORY_REMOVAL_POLL_MS);
		timeout = setTimeout(() => {
			if (!existsSync(path)) resolve();
			else reject(new Error(`startup sweep did not remove ${path}`));
		}, DIRECTORY_REMOVAL_TIMEOUT_MS);
	});
	try {
		const [result] = await Promise.all([start(), removed]);
		return result;
	} finally {
		watcher?.close();
		clearTimeout(timeout);
		clearInterval(poll);
	}
}

describe("directory-removal observation (#4519)", () => {
	test("an already-absent target resolves without waiting for a notification", async () => {
		mkdirSync(agentDir, { recursive: true });
		vi.useFakeTimers();
		let completed = false;
		const removal = afterDirectoryRemoval(join(agentDir, "already-absent"), () => "started").then((result) => {
			assert.equal(result, "started");
			completed = true;
		});
		const settled = removal.catch(() => undefined);
		try {
			await vi.advanceTimersByTimeAsync(0);
			assert.equal(completed, true);
		} finally {
			await vi.advanceTimersByTimeAsync(DIRECTORY_REMOVAL_TIMEOUT_MS);
			await settled;
			vi.useRealTimers();
		}
	});

	test("polling observes removal when watcher notifications are suppressed", async () => {
		const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
		vi.spyOn(fs, "watch").mockImplementationOnce((path) => actualFs.watch(path, () => undefined));
		const target = join(agentDir, "unnotified-removal");
		mkdirSync(target, { recursive: true });
		vi.useFakeTimers();
		let completed = false;
		const removal = afterDirectoryRemoval(target, () => rmSync(target, { recursive: true })).then(() => {
			completed = true;
		});
		const settled = removal.catch(() => undefined);
		try {
			await vi.advanceTimersByTimeAsync(DIRECTORY_REMOVAL_POLL_MS);
			assert.equal(completed, true);
		} finally {
			await vi.advanceTimersByTimeAsync(DIRECTORY_REMOVAL_TIMEOUT_MS);
			await settled;
			vi.useRealTimers();
		}
	});
});

describe("released history outlives no process, except one killed, until the next sweep (#4502)", () => {
	test(
		"a sweep removes what processes that are gone left, and keeps what a process that may run holds",
		async () => {
			const root = join(agentDir, "sweep");
			const store = new MemorySessionStore(undefined, releasedHistoryFiles(root));
			opened.push(store);
			await created(store, "s", entries("e", 2));
			await store.releaseSession("s");
			const [own] = processDirectories(root) as [string];
			const host = join(own, "..");
			const gonePid = childProcess.spawnSync(process.execPath, ["-e", ""]).pid;
			const plant = (name: string) => {
				mkdirSync(join(host, name, "store"), { recursive: true });
				writeFileSync(join(host, name, "store", "1"), "{}");
				return join(host, name);
			};
			const gone = plant(`${gonePid}-1`);
			const pidReused = plant(`${process.ppid}-1`);
			const earlierOwnPid = plant(`${process.pid}-1`);
			const startUnknown = plant(`${process.ppid}-unknown`);
			const notCreatedHere = [plant("notes"), plant("0-1"), plant(`a${gonePid}-1`), plant(`${gonePid}-1.keep`)];
			const parentStart = (() => {
				if (process.platform !== "linux") return [];
				const stat = fs.readFileSync(`/proc/${process.ppid}/stat`, "utf8");
				return [plant(`${process.ppid}-${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]}`)];
			})();

			await sweepReleasedHistory(root);

			assert.deepEqual(
				[gone, pidReused, earlierOwnPid].filter((path) => existsSync(path)),
				[],
				"no process has that pid, or has it with another start time",
			);
			assert.deepEqual(
				[own, startUnknown, ...parentStart, ...notCreatedHere].filter((path) => existsSync(path)),
				[own, startUnknown, ...parentStart, ...notCreatedHere],
			);
			assert.deepEqual((await store.load("s")).entries, entries("e", 2));

			const opening = join(agentDir, "sweep-on-open");
			const left = join(releasedHistoryUnder(opening), basename(host), `${process.pid}-1`);
			mkdirSync(left, { recursive: true });
			const memory = await afterDirectoryRemoval(left, () =>
				new StorageProvider().openSessionStore({ kind: "memory" }, { agentDir: opening, domain: "sessions" }),
			);
			assert.equal(existsSync(left), false, "opening a store sweeps its agent directory");
			await memory.close();

			const resolving = join(agentDir, "sweep-on-resolve");
			const leftThere = join(releasedHistoryUnder(resolving), basename(host), `${process.pid}-1`);
			mkdirSync(leftThere, { recursive: true });
			const sessions = await afterDirectoryRemoval(leftThere, () =>
				resolveSessionStore(resolving, {
					agentDir: resolving,
					sessionStore: { kind: "jsonl", dir: join(resolving, "sessions") },
				}),
			);
			assert.equal(existsSync(leftThere), false, "resolving any session store at startup sweeps it too");
			await sessions.close();
		},
		STARTUP_SWEEP_TEST_TIMEOUT_MS,
	);

	test(
		"a process killed with SIGKILL leaves its directory, and the next process to open a store there removes it",
		async () => {
			const root = join(agentDir, "killed");
			const { child, ended } = await startHost(root, "wait", "released");
			const [left] = processDirectories(root) as [string];
			assert.equal(filesUnder(left).length, 1);
			child.kill("SIGKILL");
			await ended;
			assert.equal(filesUnder(left).length, 1, "nothing runs in a killed process");
			assert.ok(filesUnder(left).every((file) => !file.endsWith(".partial")));

			await afterDirectoryRemoval(left, () => releasedHistoryFiles(root));
			assert.equal(existsSync(left), false);
		},
		HOST_TIMEOUT_MS,
	);

	test.skipIf(process.platform === "win32")(
		"a host whose SIGTERM handler ends it with process.exit(), as Atomic's own do, leaves nothing",
		async () => {
			const root = join(agentDir, "terminated");
			const { child, ended } = await startHost(root, "exit-on-sigterm", "released");
			assert.equal(processDirectories(root).length, 1);
			child.kill("SIGTERM");
			assert.equal((await ended).code, 143);
			assert.deepEqual(processDirectories(root), []);
		},
		HOST_TIMEOUT_MS,
	);

	for (const mode of ["workers-exit", "workers-sigterm", "workers-terminate", "workers-late-import"]) {
		test.skipIf(process.platform === "win32" && mode === "workers-sigterm")(
			`main-thread exit cleans worker-only stores: ${mode}`,
			async () => {
				const root = join(agentDir, mode);
				const { ended } = await startHost(root, mode, "all released");
				assert.equal((await ended).code, mode === "workers-sigterm" ? 143 : 0);
				assert.deepEqual(processDirectories(root), []);
			},
			HOST_TIMEOUT_MS,
		);
	}

	test(
		"worker-only SDK imports never wait for a main listener; the next sweep cleans terminated workers",
		async () => {
			const root = join(agentDir, "worker-no-listener");
			const { ended } = await startHost(root, "worker-no-listener", "all released");
			assert.equal((await ended).code, 0);
			await sweepReleasedHistory(root);
			assert.deepEqual(processDirectories(root), []);
		},
		HOST_TIMEOUT_MS,
	);

	test(
		"a worker thread removes its stores' directories when it ends by itself",
		async () => {
			const root = join(agentDir, "worker");
			const { child, ended } = await startHost(root, "worker", "worker exited");
			assert.deepEqual(processDirectories(root), []);
			assert.ok(existsSync(releasedHistoryUnder(root)), "the worker did release into it");
			child.kill("SIGKILL");
			await ended;
		},
		HOST_TIMEOUT_MS,
	);
});

describe("SessionSpillError (#4502)", () => {
	const directory = "/home/u/.atomic/agent/released-history/host/1-2/ab";
	const fields = { directory, sessionId: "s", bytes: 120, errno: "EMFILE" };

	it("is a storage error with a stable code, a hint, and a guard that recognizes copies", () => {
		const error = new SessionSpillError("spill-read-failed", fields, { cause: new Error("too many open files") });
		assert.ok(error instanceof SessionSpillError);
		assert.equal(error.name, "SessionSpillError");
		assert.equal(isStorageError(error), true);
		assert.equal(isSessionSpillError({ name: "SessionSpillError", code: "spill-missing" }), true);
		assert.equal(isSessionSpillError({ name: "SessionSpillError", code: "spill-corrupt" }), true);
		assert.equal(isSessionSpillError({ name: "SessionSpillError", code: "spill-unknown" }), false);
		assert.equal(isSessionSpillError({ name: "SessionBlobError", code: "spill-missing" }), false);
		assert.equal(isSessionSpillError(undefined), false);
		assert.deepEqual(SESSION_SPILL_ERROR_CODES, [
			"spill-dir-refused",
			"spill-write-failed",
			"spill-read-failed",
			"spill-missing",
			"spill-corrupt",
			"spill-cleanup-failed",
		]);
		assert.equal(
			error.message,
			`Could not read a released session's history: session s in ${directory}: EMFILE (spill-read-failed). Check that the agent directory is readable and that the process has file descriptors to spare, then reopen the session`,
		);
		assert.ok(error.message.endsWith(error.hint));
	});

	it("names its subject for every code", () => {
		const subjects = SESSION_SPILL_ERROR_CODES.map(
			(code) => new SessionSpillError(code, fields).message.split(" (")[0],
		);
		assert.deepEqual(subjects, [
			`Could not use a directory for released sessions' history: ${directory}: EMFILE`,
			`Could not move a released session's history out of memory: session s in ${directory}: EMFILE`,
			`Could not read a released session's history: session s in ${directory}: EMFILE`,
			`A released session's history is missing: session s in ${directory}, 0 of 120 bytes found: EMFILE`,
			`A released session's history was changed on disk: session s in ${directory}: EMFILE`,
			`Could not remove released sessions' history from disk: session s in ${directory}: EMFILE`,
		]);
		assert.equal(
			new SessionSpillError("spill-cleanup-failed", { directory: "/d" }).message.split(" (")[0],
			"Could not remove released sessions' history from disk: /d",
		);
		assert.deepEqual(
			SESSION_SPILL_ERROR_CODES.map((code) => new SessionSpillError(code, fields).retryable),
			[false, false, true, false, false, false],
		);
	});

	it("carries a hint after its code for every code, and only the facts it was given", () => {
		for (const code of SESSION_SPILL_ERROR_CODES) {
			const error = new SessionSpillError(code, fields);
			assert.ok(error.hint.length > 40, `${code} has a hint`);
			assert.ok(error.message.endsWith(`(${code}). ${error.hint}`), code);
			assert.doesNotMatch(error.hint, /TMPDIR|TEMP|temp directory/, `${code} names no temp directory variable`);
		}
		assert.deepEqual(Object.keys(new SessionSpillError("spill-dir-refused", { directory: "/d" })).sort(), [
			"code",
			"directory",
			"hint",
			"name",
			"retryable",
		]);
		assert.deepEqual(
			Object.keys(
				new SessionSpillError("spill-missing", {
					directory: "/d",
					sessionId: "s",
					bytes: 1,
					foundBytes: 0,
					errno: "ENOENT",
				}),
			).sort(),
			["bytes", "code", "directory", "errno", "foundBytes", "hint", "name", "retryable", "sessionId"],
		);
	});

	it("is retryable only for a read that met a filesystem failure that passes", () => {
		const retryable = (
			errno: string | undefined,
			code: (typeof SESSION_SPILL_ERROR_CODES)[number] = "spill-read-failed",
		) =>
			new SessionSpillError(code, { directory: "/d", sessionId: "s", ...(errno === undefined ? {} : { errno }) })
				.retryable;
		assert.deepEqual(
			["EMFILE", "ENFILE", "EAGAIN", "EBUSY", "EINTR"].map((errno) => retryable(errno)),
			[true, true, true, true, true],
		);
		assert.deepEqual(
			["EIO", "EACCES", "ENOENT", undefined].map((errno) => retryable(errno)),
			[false, false, false, false],
		);
		assert.equal(retryable("EMFILE", "spill-write-failed"), false);
	});

	it("crosses a process boundary as the same class with its code, fields, hint, retryability and cause", () => {
		const original = new SessionSpillError(
			"spill-missing",
			{ directory: "/d", sessionId: "s", bytes: 120, foundBytes: 7, errno: "ENOENT" },
			{ cause: Object.assign(new Error("gone"), { code: "ENOENT" }) },
		);
		const rebuilt = rehydrateStorageError(JSON.parse(JSON.stringify(serializeStorageError(original))));
		assert.ok(rebuilt instanceof SessionSpillError);
		assert.equal(isSessionSpillError(rebuilt), true);
		for (const key of [
			"name",
			"code",
			"message",
			"hint",
			"retryable",
			"directory",
			"sessionId",
			"bytes",
			"foundBytes",
			"errno",
		])
			assert.deepEqual(rebuilt[key as keyof SessionSpillError], original[key as keyof SessionSpillError], key);
		assert.equal((rebuilt.cause as Error).message, "gone");

		const transient = new SessionSpillError("spill-read-failed", fields);
		const rebuiltTransient = rehydrateStorageError(serializeStorageError(transient));
		assert.equal(isRetryableStorageError(rebuiltTransient), true);
		assert.equal("cause" in rebuiltTransient, false);
		const unknownCode = rehydrateStorageError({ ...serializeStorageError(transient), code: "spill-later" });
		assert.ok(!(unknownCode instanceof SessionSpillError));
		assert.equal(unknownCode.name, "SessionSpillError");
		const bare = rehydrateStorageError({
			name: "SessionSpillError",
			code: "spill-missing",
			message: "m",
			fields: {},
		});
		assert.ok(bare instanceof SessionSpillError);
		assert.equal(bare.directory, "");
	});
});

/** Every write is followed by a release, so the conformance checks run against released sessions. */
function releasingAfterWrites(store: MemorySessionStore): SessionStore {
	return {
		get descriptor() {
			return store.descriptor;
		},
		create: async (recordHeader, list) => {
			const result = await store.create(recordHeader, list);
			await store.releaseSession(recordHeader.id);
			return result;
		},
		append: async (sessionId, list, options) => {
			const result = await store.append(sessionId, list, options);
			await store.releaseSession(sessionId);
			return result;
		},
		replace: async (sessionId, recordHeader, list, options) => {
			const result = await store.replace(sessionId, recordHeader, list, options);
			await store.releaseSession(sessionId);
			return result;
		},
		load: (sessionId) => store.load(sessionId),
		readEntryRange: (sessionId, query) => store.readEntryRange(sessionId, query),
		readResume: (sessionId, leafId) => store.readResume(sessionId, leafId),
		findEntrySeq: (sessionId, entryId) => store.findEntrySeq(sessionId, entryId),
		readTail: (sessionId, fromSeq) => store.readTail(sessionId, fromSeq),
		readRange: (sessionId, startSeq, endSeq) => store.readRange(sessionId, startSeq, endSeq),
		findLatestCompaction: (sessionId, leafId) => store.findLatestCompaction(sessionId, leafId),
		readHeader: (sessionId) => store.readHeader(sessionId),
		delete: (sessionId) => store.delete(sessionId),
		list: (query) => store.list(query),
		findMostRecent: (query) => store.findMostRecent(query),
		putBlob: (sessionId, data) => store.putBlob(sessionId, data),
		getBlob: (sessionId, hash) => store.getBlob(sessionId, hash),
		close: () => store.close(),
		releaseSession: (sessionId) => store.releaseSession(sessionId),
	};
}

registerSessionStoreConformance(
	{ describe, it },
	"MemorySessionStore released after every write (#4502)",
	async (body) => {
		let store = new MemorySessionStore(undefined, files);
		const keeper = await store.reopen();
		try {
			await body({
				store: releasingAfterWrites(store),
				reopen: async () => {
					store = await store.reopen();
					return releasingAfterWrites(store);
				},
			});
			assert.deepEqual(store.spillDegradation(), []);
		} finally {
			await store.close().catch((error: Error) => assert.ok(error instanceof StoreClosedError));
			await keeper.close();
		}
	},
);
