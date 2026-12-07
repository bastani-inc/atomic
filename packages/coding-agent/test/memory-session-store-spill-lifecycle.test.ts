import assert from "node:assert/strict";
import * as fs from "node:fs";
import { readdirSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	isRetryableStorageError,
	isSessionSpillError,
	isStorageError,
	SessionSpillError,
} from "../src/core/storage/errors.js";
import { SessionNotFoundError, StoreClosedError } from "../src/core/storage/session/errors.js";
import { MemorySessionStore, SPILL_DIRECTORY_RETRY_MS } from "../src/core/storage/session/memory-session-store.js";
import { releasedHistoryFiles } from "../src/core/storage/session/released-history-files.js";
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
	readFile,
	releasedHistoryUnder,
	rename,
	rm,
	spillDirectories,
	spillFileSizes,
} from "./memory-session-store-spill-fixtures.js";

const headerBytes = (id: string, cwd?: string) => Buffer.byteLength(JSON.stringify(header(id, cwd)));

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

afterEach(async () => {
	vi.restoreAllMocks();
	// mockReset, not mockClear: a failure a test queued with a *Once call and did not use must not reach the next test.
	for (const mock of [open, readFile, rm, mkdir, rename]) mock.mockReset();
	for (const store of opened.splice(0)) await store.close().catch(() => undefined);
});

describe("a released session's history leaves process memory (#4502)", () => {
	test("release keeps only the header in memory; a load reads the file once and returns the whole history", async () => {
		const store = newStore();
		const history = entries("e", 400);
		await created(store, "s", history);
		const before = await store.load("s");
		assert.deepEqual(store.historyBytes(), { inMemory: headerBytes("s") + entryBytes(history), onDisk: 0 });

		await store.releaseSession("s");

		assert.deepEqual(store.historyBytes(), { inMemory: headerBytes("s"), onDisk: entryBytes(history) });
		assert.deepEqual(spillFileSizes(), [entryBytes(history)]);
		assert.equal(open.mock.calls.length, 1);
		readFile.mockClear();
		assert.deepEqual(await store.load("s"), before);
		assert.equal(readFile.mock.calls.length, 1, "one read of the file per load");
		assert.deepEqual(store.historyBytes(), { inMemory: headerBytes("s"), onDisk: entryBytes(history) });
		assert.deepEqual(await store.readHeader("s"), header("s"));
		assert.equal(readFile.mock.calls.length, 1, "the header is read from memory");
	});

	test("an append after release writes nothing to disk, and the next release writes it after a copy of the file", async () => {
		const store = newStore();
		const first = entries("a", 50);
		await created(store, "s", first);
		await store.releaseSession("s");
		open.mockClear();

		const later = entries("b", 3);
		assert.deepEqual(await store.append("s", later, { expectSeq: 50 }), { lastSeq: 53 });
		assert.equal(open.mock.calls.length + readFile.mock.calls.length, 0, "an append touches no file");
		assert.deepEqual(store.historyBytes(), {
			inMemory: headerBytes("s") + entryBytes(later),
			onDisk: entryBytes(first),
		});
		assert.deepEqual((await store.load("s")).entries, [...first, ...later]);
		readFile.mockClear();

		const written: number[] = [];
		open.mockImplementationOnce(async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			return {
				write: (data: Uint8Array, offset: number, length: number, position: number) => {
					written.push(length);
					return handle.write(data, offset, length, position);
				},
				close: () => handle.close(),
			} as unknown as fsPromises.FileHandle;
		});
		await store.releaseSession("s");
		assert.equal(open.mock.calls.length, 1);
		assert.deepEqual(written, [1 + entryBytes(later)], "only what was appended passes through memory");
		assert.equal(readFile.mock.calls.length, 0, "the history already on disk is copied, not read back");
		assert.deepEqual(store.historyBytes(), {
			inMemory: headerBytes("s"),
			onDisk: entryBytes(first) + 1 + entryBytes(later),
		});
		assert.deepEqual(spillFileSizes(), [entryBytes(first) + 1 + entryBytes(later)], "the file before it is removed");
		assert.deepEqual(await store.load("s"), { header: header("s"), entries: [...first, ...later], lastSeq: 53 });
	});

	test("releasing again with nothing appended, an unknown session, a closed store or a private one writes nothing", async () => {
		const store = newStore();
		await created(store, "s", entries("e", 5));
		await store.releaseSession("s");
		open.mockClear();
		await store.releaseSession("s");
		await store.releaseSession("missing");
		assert.equal(open.mock.calls.length, 0);
		assert.deepEqual(store.spillDegradation(), []);

		const empty = newStore();
		await empty.create(header("empty"), []);
		await empty.releaseSession("empty");
		assert.equal(open.mock.calls.length, 0, "a session with no entries has nothing to move");
		assert.deepEqual(empty.spillDegradation(), []);

		const inMemoryOnly = new MemorySessionStore();
		await created(inMemoryOnly, "p", entries("p", 5));
		await inMemoryOnly.releaseSession("p");
		assert.deepEqual(inMemoryOnly.historyBytes(), {
			inMemory: headerBytes("p") + entryBytes(entries("p", 5)),
			onDisk: 0,
		});
		assert.deepEqual((await inMemoryOnly.load("p")).entries, entries("p", 5));
		assert.deepEqual(inMemoryOnly.spillDegradation(), []);
		await inMemoryOnly.delete("p");
		await (await inMemoryOnly.reopen()).close();
		await inMemoryOnly.close();

		const closing = newStore();
		await created(closing, "c", entries("c", 5));
		await closing.close();
		await closing.releaseSession("c");
		assert.equal(open.mock.calls.length, 0);
	});

	test("appends made while a release writes follow the written history, and a load waits for the write", async () => {
		const store = newStore();
		const first = entries("a", 30);
		await created(store, "s", first);
		const resume = holdNextOpen();
		const releasing = store.releaseSession("s");
		await vi.waitFor(() => assert.equal(open.mock.calls.length, 1));
		const during = entries("b", 2);
		await store.append("s", during, { expectSeq: 30 });
		const loading = store.load("s");
		resume();
		await releasing;
		assert.deepEqual((await loading).entries, [...first, ...during]);
		assert.deepEqual(store.historyBytes(), {
			inMemory: headerBytes("s") + entryBytes(during),
			onDisk: entryBytes(first),
		});
		await Promise.all([store.releaseSession("s"), store.releaseSession("s")]);
		assert.deepEqual((await store.load("s")).entries, [...first, ...during]);
		assert.equal(store.historyBytes().inMemory, headerBytes("s"));
	});

	test("a write cut short leaves no part of a file under a session's name, and the history before it stays whole", async () => {
		const store = newStore();
		const first = entries("a", 10);
		await created(store, "s", first);
		await store.releaseSession("s");
		const [{ path }] = spillDirectories();
		const later = entries("b", 2);
		await store.append("s", later, { expectSeq: 10 });
		vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		let stop!: () => void;
		const stopped = new Promise<void>((resolve) => {
			stop = resolve;
		});
		// The write stops after part of its data, as it would where the process is killed in the middle of it.
		open.mockImplementationOnce(async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			return {
				write: async (data: Uint8Array, offset: number, length: number, position: number) => {
					await handle.write(data, offset, Math.min(length, 10), position);
					await stopped;
					throw Object.assign(new Error("I/O error"), { code: "EIO" });
				},
				close: () => handle.close(),
			} as unknown as fsPromises.FileHandle;
		});
		const named = () =>
			readdirSync(path)
				.filter((name) => /^[0-9]+$/.test(name))
				.map((name) => statSync(join(path, name)).size);
		const releasing = store.releaseSession("s");
		await vi.waitFor(() => assert.ok(readdirSync(path).some((name) => name.endsWith(".partial"))));
		assert.deepEqual(named(), [entryBytes(first)], "while it writes, only complete files have a session file's name");
		stop();
		await releasing;
		assert.deepEqual(readdirSync(path).length, 1, "the part written is removed");
		assert.deepEqual(named(), [entryBytes(first)]);
		assert.deepEqual((await store.load("s")).entries, [...first, ...later]);
		await store.releaseSession("s");
		assert.deepEqual(spillFileSizes(), [entryBytes(first) + 1 + entryBytes(later)]);
		assert.deepEqual((await store.load("s")).entries, [...first, ...later]);
	});

	test("delete and replace remove the session's file; list and findMostRecent read released sessions", async () => {
		const store = newStore();
		await created(store, "kept", entries("k", 20));
		await store.create(header("other", "/elsewhere"), entries("o", 4));
		await created(store, "gone", entries("g", 20));
		const listed = [];
		for await (const summary of store.list({ cwd: "/repo" })) listed.push(summary);
		const recent = await store.findMostRecent({ cwd: "/repo" });
		for (const id of ["kept", "other", "gone"]) await store.releaseSession(id);
		assert.equal(spillFileSizes().length, 3);

		readFile.mockClear();
		const relisted = [];
		for await (const summary of store.list({ cwd: "/repo" })) relisted.push(summary);
		assert.deepEqual(relisted, listed);
		assert.equal(readFile.mock.calls.length, 2, "a session in another cwd is not read");
		assert.deepEqual(await store.findMostRecent({ cwd: "/repo" }), recent);

		await store.delete("gone");
		assert.equal(spillFileSizes().length, 2);
		await assert.rejects(store.load("gone"), (error: Error) => error instanceof SessionNotFoundError);

		const replacement = entries("r", 2);
		assert.equal((await store.replace("kept", header("kept"), replacement, { expectSeq: 20 })).lastSeq, 2);
		assert.equal(spillFileSizes().length, 1);
		assert.deepEqual(await store.load("kept"), { header: header("kept"), entries: replacement, lastSeq: 2 });
		assert.deepEqual(store.historyBytes(), {
			inMemory: headerBytes("kept") + entryBytes(replacement) + headerBytes("other", "/elsewhere"),
			onDisk: entryBytes(entries("o", 4)),
		});
	});

	test("a session deleted while its file is being read loads as not found", async () => {
		const store = newStore();
		await created(store, "s", entries("e", 5));
		await store.releaseSession("s");
		let reading!: () => void;
		const gate = new Promise<void>((resolve) => {
			reading = resolve;
		});
		readFile.mockImplementationOnce(async (...args: Parameters<typeof actual.readFile>) => {
			await gate;
			return actual.readFile(...args);
		});
		const loading = store.load("s");
		await store.delete("s");
		reading();
		await assert.rejects(loading, (error: Error) => error instanceof SessionNotFoundError);
	});

	test("a load whose file a release replaced while it waited to read it reads the new file", async () => {
		const store = newStore();
		const first = entries("a", 5);
		await created(store, "s", first);
		await store.releaseSession("s");
		let reading!: () => void;
		const gate = new Promise<void>((resolve) => {
			reading = resolve;
		});
		readFile.mockImplementationOnce(async (...args: Parameters<typeof actual.readFile>) => {
			await gate;
			return actual.readFile(...args);
		});
		const loading = store.load("s");
		await vi.waitFor(() => assert.equal(readFile.mock.calls.length, 1));
		const later = entries("b", 2);
		await store.append("s", later, { expectSeq: 5 });
		await store.releaseSession("s");
		reading();
		assert.deepEqual((await loading).entries, [...first, ...later]);
		assert.equal(readFile.mock.calls.length, 2, "the replaced file, then the new one");
	});

	test("a handle reopened after the last one closed moves released history to a file again", async () => {
		const store = newStore();
		await created(store, "s", entries("e", 5));
		await store.releaseSession("s");
		await store.close();
		assert.deepEqual(spillDirectories(), [], "the last close removed the directory");
		// The history the store kept (in its file, now gone) is not what this checks: only where a new release puts it.
		const reopened = await store.reopen();
		opened.push(reopened);
		await created(reopened, "t", entries("f", 5));
		await reopened.releaseSession("t");
		assert.deepEqual(
			reopened.historyBytes().onDisk >= entryBytes(entries("f", 5)),
			true,
			"the reopened handle's release wrote its history to a file",
		);
		assert.equal(spillDirectories().length, 1);
		assert.deepEqual(reopened.spillDegradation(), []);
	});

	test("a release whose directory request fails unexpectedly rejects with that failure, and the history stays in memory (#7111)", async () => {
		// The history files report a directory they cannot create as a value; one that rejects instead breaks that
		// contract, and a release waiting on it must still end rather than wait for good.
		const failure = new Error("directory request failed");
		const store = new MemorySessionStore(undefined, {
			createDirectory: () => Promise.reject(failure),
			report() {},
		});
		opened.push(store);
		const history = entries("e", 5);
		await created(store, "s", history);
		await assert.rejects(store.releaseSession("s"), failure);
		assert.deepEqual(store.historyBytes(), { inMemory: headerBytes("s") + entryBytes(history), onDisk: 0 });
		assert.deepEqual((await store.load("s"))?.entries, history);
		// Closing the store leaves no rejection unhandled: the test run would fail on one.
		await store.close();
	});

	test("a directory something else already removed is not a cleanup failure", async () => {
		const store = new MemorySessionStore(undefined, files);
		await created(store, "s", entries("e", 5));
		await store.releaseSession("s");
		const [{ path }] = spillDirectories();
		rmSync(path, { recursive: true });
		await store.close();
		assert.deepEqual(store.spillDegradation(), []);
	});

	test("a load waits for every release queued behind the write in flight, so what they took is never missed", async () => {
		const store = newStore();
		const first = entries("a", 5);
		await created(store, "s", first);
		const resumeFirst = holdNextOpen();
		const releasingFirst = store.releaseSession("s");
		await vi.waitFor(() => assert.equal(open.mock.calls.length, 1));
		const later = entries("b", 2);
		await store.append("s", later, { expectSeq: 5 });
		const resumeSecond = holdNextOpen();
		const releasingSecond = store.releaseSession("s");
		resumeFirst();
		await releasingFirst;
		await vi.waitFor(() => assert.equal(open.mock.calls.length, 2));
		const loading = store.load("s");
		resumeSecond();
		await releasingSecond;
		assert.deepEqual((await loading).entries, [...first, ...later]);
	});

	test("a session deleted while a listing reads its file is left out of the listing", async () => {
		const store = newStore();
		await created(store, "gone", entries("g", 3));
		await created(store, "kept", entries("k", 3));
		await store.releaseSession("gone");
		let reading!: () => void;
		const gate = new Promise<void>((resolve) => {
			reading = resolve;
		});
		readFile.mockImplementationOnce(async (...args: Parameters<typeof actual.readFile>) => {
			await gate;
			return actual.readFile(...args);
		});
		const listing = (async () => {
			const ids: string[] = [];
			for await (const summary of store.list({})) ids.push(summary.id);
			return ids;
		})();
		await vi.waitFor(() => assert.equal(readFile.mock.calls.length, 1));
		await store.delete("gone");
		reading();
		assert.deepEqual(await listing, ["kept"]);
	});

	test("a load whose file disappears because the store closed fails as a closed store", async () => {
		const store = new MemorySessionStore(undefined, files);
		await created(store, "s", entries("e", 3));
		await store.releaseSession("s");
		let reading!: () => void;
		const gate = new Promise<void>((resolve) => {
			reading = resolve;
		});
		readFile.mockImplementationOnce(async (...args: Parameters<typeof actual.readFile>) => {
			await gate;
			return actual.readFile(...args);
		});
		const loading = store.load("s");
		await vi.waitFor(() => assert.equal(readFile.mock.calls.length, 1));
		await store.close();
		reading();
		await assert.rejects(loading, (error: Error) => error instanceof StoreClosedError);
	});
});

describe("spill failures are typed and never lose history (#4502)", () => {
	test("a write that fails keeps the history in memory, is recorded once, and the next release writes it", async () => {
		const store = newStore();
		const history = entries("e", 10);
		await created(store, "s", history);
		const warnings: Error[] = [];
		vi.spyOn(process, "emitWarning").mockImplementation((warning: string | Error) => {
			warnings.push(warning as Error);
		});
		const full = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
		open.mockRejectedValueOnce(full).mockRejectedValueOnce(full);

		await store.releaseSession("s");
		await store.releaseSession("s");

		assert.deepEqual(store.historyBytes(), { inMemory: headerBytes("s") + entryBytes(history), onDisk: 0 });
		const [degradation, ...rest] = store.spillDegradation();
		assert.deepEqual(rest, []);
		assert.ok(degradation instanceof SessionSpillError);
		assert.equal(degradation.code, "spill-write-failed");
		assert.equal(degradation.sessionId, "s");
		assert.equal(degradation.errno, "ENOSPC");
		assert.equal(degradation.bytes, entryBytes(history));
		assert.equal(degradation.cause, full);
		assert.equal(degradation.retryable, false);
		assert.deepEqual(warnings, [degradation]);
		assert.deepEqual((await store.load("s")).entries, history);

		await store.releaseSession("s");
		assert.deepEqual(store.historyBytes(), { inMemory: headerBytes("s"), onDisk: entryBytes(history) });
		assert.deepEqual((await store.load("s")).entries, history);
	});

	test("appends made while a write fails stay after the history it was writing", async () => {
		const store = newStore();
		const first = entries("a", 10);
		await created(store, "s", first);
		vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		const resume = holdNextOpen(Object.assign(new Error("denied"), { code: "EACCES" }));
		const releasing = store.releaseSession("s");
		await vi.waitFor(() => assert.equal(open.mock.calls.length, 1));
		const during = entries("b", 2);
		await store.append("s", during, { expectSeq: 10 });
		resume();
		await releasing;
		assert.deepEqual((await store.load("s")).entries, [...first, ...during]);
		assert.equal(store.historyBytes().inMemory, headerBytes("s") + entryBytes(first) + 1 + entryBytes(during));
	});

	test("a missing or truncated file fails the load with spill-missing, never as a session that does not exist", async () => {
		const store = newStore();
		const history = entries("e", 10);
		await created(store, "s", history);
		await store.releaseSession("s");
		const [{ path, files }] = spillDirectories();
		const file = join(path, files[0] as string);

		truncateSync(file, 100);
		await assert.rejects(store.load("s"), (error: Error) => {
			assert.ok(isSessionSpillError(error));
			assert.ok(!(error instanceof SessionNotFoundError));
			assert.equal(error.code, "spill-missing");
			assert.equal(error.sessionId, "s");
			assert.equal(error.directory, path);
			assert.equal(error.bytes, entryBytes(history));
			assert.equal(error.foundBytes, 100);
			assert.equal(error.retryable, false);
			return true;
		});

		await fsPromises.unlink(file);
		await assert.rejects(store.load("s"), (error: Error) => {
			assert.ok(isSessionSpillError(error));
			assert.equal(error.code, "spill-missing");
			assert.equal(error.errno, "ENOENT");
			assert.equal(error.foundBytes, undefined);
			return true;
		});
		assert.deepEqual(await store.readHeader("s"), header("s"), "the session still exists");
	});

	test("a same-length edit that remains valid JSON is detected after repeated releases", async () => {
		const store = newStore();
		await created(store, "s", [entry("first", "1234")]);
		await store.releaseSession("s");
		await store.append("s", [entry("later", "5678")], { expectSeq: 1 });
		await store.releaseSession("s");
		const [{ path, files: names }] = spillDirectories();
		const file = join(path, names[0] as string);
		const original = fs.readFileSync(file, "utf8");
		const changed = original.replace("1234", "9999");
		assert.notEqual(changed, original);
		assert.equal(changed.length, original.length);
		assert.doesNotThrow(() => JSON.parse(`[${changed}]`));
		writeFileSync(file, changed);
		await assert.rejects(
			store.load("s"),
			(error: Error) => isSessionSpillError(error) && error.code === "spill-corrupt",
		);
	});

	test("a file whose content was changed fails the load with spill-corrupt, a typed storage error", async () => {
		const store = newStore();
		const history = entries("e", 10);
		await created(store, "s", history);
		await store.releaseSession("s");
		const [{ path, files: names }] = spillDirectories();
		const file = join(path, names[0] as string);

		writeFileSync(file, "}".repeat(entryBytes(history)));
		const changed = await store.load("s").then(
			() => assert.fail("the load succeeded"),
			(error: Error) => error,
		);
		assert.ok(isSessionSpillError(changed));
		assert.equal(isStorageError(changed), true);
		assert.equal(changed.code, "spill-corrupt");
		assert.equal(changed.sessionId, "s");
		assert.equal(changed.directory, path);
		assert.equal(changed.bytes, entryBytes(history));
		assert.equal(changed.retryable, false);
		assert.ok(changed.cause instanceof SyntaxError);

		writeFileSync(file, `${JSON.stringify(history).slice(1, -1)},{}`);
		await assert.rejects(store.load("s"), (error: Error) => {
			assert.ok(isSessionSpillError(error));
			assert.equal(error.code, "spill-corrupt");
			assert.equal(error.foundBytes, entryBytes(history) + 3);
			return true;
		});
	});

	test("a listing leaves out a session whose history is lost, and records each such session once", async () => {
		const store = newStore();
		for (const id of ["missing", "changed", "kept"]) await created(store, id, entries(id, 4));
		await store.create(header("live"), entries("live", 2));
		for (const id of ["missing", "changed", "kept"]) await store.releaseSession(id);
		const [{ path, files: names }] = spillDirectories();
		const [missing, changed] = names.sort((a, b) => Number(a) - Number(b));
		rmSync(join(path, missing as string));
		writeFileSync(join(path, changed as string), "}".repeat(entryBytes(entries("changed", 4))));
		const warnings: Error[] = [];
		vi.spyOn(process, "emitWarning").mockImplementation((warning: string | Error) => {
			warnings.push(warning as Error);
		});

		const listed = async () => {
			const ids: string[] = [];
			for await (const summary of store.list({})) ids.push(summary.id);
			return ids;
		};
		assert.deepEqual(await listed(), ["kept", "live"]);
		assert.deepEqual(await listed(), ["kept", "live"]);
		assert.ok(["kept", "live"].includes((await store.findMostRecent({ cwd: "/repo" }))?.id as string));
		const recorded = store.spillDegradation().map((error) => [error.code, error.sessionId, error.directory]);
		assert.deepEqual(recorded, [
			["spill-missing", "missing", path],
			["spill-corrupt", "changed", path],
		]);
		assert.deepEqual(warnings, store.spillDegradation(), "each session is reported once");
		await assert.rejects(store.load("missing"), (error: Error) => isSessionSpillError(error));
		await store.delete("missing");
		assert.equal(store.spillDegradation().length, 2, "deleting a session whose file is gone is not a failure");
	});

	test("a session deleted while its first release creates the store's directory has nothing written", async () => {
		const store = newStore();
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
		const deleting = store.delete("s");
		resume();
		await Promise.all([releasing, deleting]);
		assert.equal(open.mock.calls.length, 0);
		assert.deepEqual(spillFileSizes(), []);
		assert.deepEqual(store.spillDegradation(), []);
	});

	test("a release whose store directory is created as another store's close removes the process directory still moves its history to its file", async () => {
		const store = newStore();
		await created(store, "s", entries("e", 3));
		// The last other store of this thread closes while this one creates its directory, and removes the process directory
		// it is creating it in: the store directory's creation meets ENOENT once, as it does when that removal lands between
		// the recursive mkdir's look at the parent and its making of the child.
		let raced = false;
		mkdir.mockImplementation(async (...args: Parameters<typeof actual.mkdir>) => {
			// The store's own directory, named by 12 random hex digits, not the process directory it is made in.
			if (!raced && /^[0-9a-f]{12}$/.test(basename(String(args[0])))) {
				raced = true;
				throw Object.assign(new Error(`ENOENT: no such file or directory, mkdir '${String(args[0])}'`), {
					code: "ENOENT",
				});
			}
			return actual.mkdir(...args);
		});
		await store.releaseSession("s");
		assert.equal(raced, true);
		assert.deepEqual(store.spillDegradation(), [], "the release moved the history to its file");
		assert.equal(spillFileSizes().length, 1);
	});

	test("a release whose store directory creation meets ENOTDIR as another store's close removes the process directory still moves its history to its file", async () => {
		const store = newStore();
		await created(store, "s", entries("e", 3));
		// Node's recursive mkdir reports that removal as ENOTDIR when it lands after the mkdir found the process directory
		// there (EEXIST) and before it checked that it is a directory.
		let raced = false;
		mkdir.mockImplementation(async (...args: Parameters<typeof actual.mkdir>) => {
			if (!raced && /^[0-9a-f]{12}$/.test(basename(String(args[0])))) {
				raced = true;
				throw Object.assign(new Error(`ENOTDIR: not a directory, mkdir '${String(args[0])}'`), {
					code: "ENOTDIR",
				});
			}
			return actual.mkdir(...args);
		});
		await store.releaseSession("s");
		assert.equal(raced, true);
		assert.deepEqual(store.spillDegradation(), [], "the release moved the history to its file");
		assert.equal(spillFileSizes().length, 1);
	});

	test("a listing that meets a read failure that passes fails with it, so it can be tried again", async () => {
		const store = newStore();
		await created(store, "s", entries("e", 3));
		await store.releaseSession("s");
		assert.deepEqual(store.spillDegradation(), [], "the release moved the history to its file");
		readFile.mockRejectedValueOnce(Object.assign(new Error("EMFILE"), { code: "EMFILE" }));
		const listed = async () => {
			const ids: string[] = [];
			for await (const summary of store.list({})) ids.push(summary.id);
			return ids;
		};
		await assert.rejects(listed(), (error: Error) => {
			assert.ok(isSessionSpillError(error));
			assert.equal(error.code, "spill-read-failed");
			assert.equal(isRetryableStorageError(error), true);
			return true;
		});
		assert.deepEqual(store.spillDegradation(), []);
		assert.deepEqual(await listed(), ["s"]);
	});

	test("a read that fails is spill-read-failed, retryable only when the filesystem failure passes", async () => {
		const store = newStore();
		await created(store, "s", entries("e", 3));
		await store.releaseSession("s");
		assert.deepEqual(store.spillDegradation(), [], "the release moved the history to its file");
		const cause = (code: string) => Object.assign(new Error(code), { code });
		const tooMany = cause("EMFILE");
		readFile.mockRejectedValueOnce(tooMany).mockRejectedValueOnce(cause("EIO"));

		const transient = await store.load("s").then(
			() => assert.fail("the load succeeded"),
			(error: Error) => error,
		);
		assert.ok(isSessionSpillError(transient));
		assert.equal(transient.code, "spill-read-failed");
		assert.equal(transient.errno, "EMFILE");
		assert.equal(transient.retryable, true);
		assert.equal(transient.cause, tooMany);
		assert.equal(isRetryableStorageError(new Error("wake failed", { cause: transient })), true);

		const lasting = await store.load("s").then(
			() => assert.fail("the load succeeded"),
			(error: Error) => error,
		);
		assert.ok(isSessionSpillError(lasting));
		assert.equal(lasting.code, "spill-read-failed");
		assert.equal(lasting.retryable, false);
		assert.equal(isRetryableStorageError(lasting), false);
		assert.deepEqual((await store.load("s")).entries, entries("e", 3));
	});

	test("files that cannot be removed are recorded as spill-cleanup-failed, and the session is still gone", async () => {
		const store = newStore();
		await created(store, "s", entries("e", 3));
		await created(store, "t", entries("t", 3));
		await store.releaseSession("s");
		await store.releaseSession("t");
		vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		const busy = Object.assign(new Error("busy"), { code: "EBUSY" });
		rm.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
		await store.delete("s");
		await assert.rejects(store.load("s"), (error: Error) => error instanceof SessionNotFoundError);
		const [{ path }] = spillDirectories();
		await store.close();
		assert.deepEqual(
			store.spillDegradation().map((error) => [error.code, error.sessionId, error.directory, error.errno]),
			[["spill-cleanup-failed", "s", path, "EBUSY"]],
		);
		opened.splice(opened.indexOf(store), 1);
		rmSync(path, { recursive: true, force: true });
	});

	test("a write the filesystem rejects keeps the history in memory, and a close that fails after it stays attached to it", async () => {
		const store = newStore();
		const history = entries("e", 10);
		await created(store, "s", history);
		vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		const ioError = Object.assign(new Error("I/O error"), { code: "EIO" });
		const closeError = Object.assign(new Error("bad descriptor"), { code: "EBADF" });
		let closes = 0;
		open.mockImplementationOnce(async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			return {
				write: async () => {
					throw ioError;
				},
				close: async () => {
					closes += 1;
					await handle.close();
					throw closeError;
				},
			} as unknown as fsPromises.FileHandle;
		});
		await store.releaseSession("s");
		assert.equal(closes, 1);
		const [degradation] = store.spillDegradation();
		assert.equal(degradation?.code, "spill-write-failed");
		assert.equal(degradation?.errno, "EIO");
		assert.equal(degradation?.cause, ioError);
		assert.equal((ioError as { cleanupCause?: Error }).cleanupCause, closeError);
		assert.deepEqual(store.historyBytes(), { inMemory: headerBytes("s") + entryBytes(history), onDisk: 0 });
		assert.deepEqual((await store.load("s")).entries, history);
	});

	test("a close that fails after a whole write keeps the history in memory, with the close failure as the cause", async () => {
		const store = newStore();
		const history = entries("e", 4);
		await created(store, "s", history);
		vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		const closeError = Object.assign(new Error("no space at close"), { code: "ENOSPC" });
		open.mockImplementationOnce(async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			return {
				write: (data: Uint8Array, offset: number, length: number, position: number) =>
					handle.write(data, offset, length, position),
				close: async () => {
					await handle.close();
					throw closeError;
				},
			} as unknown as fsPromises.FileHandle;
		});
		await store.releaseSession("s");
		const [degradation] = store.spillDegradation();
		assert.equal(degradation?.code, "spill-write-failed");
		assert.equal(degradation?.cause, closeError);
		assert.equal(degradation?.errno, "ENOSPC");
		assert.equal(store.historyBytes().onDisk, 0);
		await store.releaseSession("s");
		assert.deepEqual(store.historyBytes(), { inMemory: headerBytes("s"), onDisk: entryBytes(history) });
		assert.deepEqual((await store.load("s")).entries, history);
	});

	test("a session whose first write failed leaves no file, so deleting it is not a cleanup failure", async () => {
		const store = newStore();
		await created(store, "s", entries("e", 3));
		vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		open.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }));
		await store.releaseSession("s");
		await store.delete("s");
		assert.deepEqual(
			store.spillDegradation().map((error) => error.code),
			["spill-write-failed"],
		);
	});

	test("a directory that cannot be removed when the store closes is recorded as spill-cleanup-failed for the directory", async () => {
		const store = new MemorySessionStore(undefined, files);
		await created(store, "s", entries("e", 3));
		await store.releaseSession("s");
		const [{ path }] = spillDirectories();
		vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		const busy = Object.assign(new Error("busy"), { code: "EBUSY" });
		rm.mockRejectedValueOnce(busy);
		await store.close();
		const [degradation, ...others] = store.spillDegradation();
		assert.deepEqual(others, []);
		assert.equal(degradation?.code, "spill-cleanup-failed");
		assert.equal(degradation?.directory, path);
		assert.equal(degradation?.sessionId, undefined);
		assert.equal(degradation?.errno, "EBUSY");
		assert.equal(degradation?.cause, busy);
		rmSync(path, { recursive: true, force: true });
	});

	test("a location that cannot hold the files keeps history in memory as spill-dir-refused, and is tried again no more than once a minute", async () => {
		const blocked = join(agentDir, "blocked-agent");
		writeFileSync(blocked, "");
		const store = new MemorySessionStore(undefined, releasedHistoryFiles(blocked));
		opened.push(store);
		for (let index = 0; index < 4; index++) await created(store, `s${index}`, entries(`e${index}`, 3));
		const warnings: Error[] = [];
		vi.spyOn(process, "emitWarning").mockImplementation((warning: string | Error) => {
			warnings.push(warning as Error);
		});
		let securityChecks = 0;
		setWindowsDirectorySecurityReaderForTesting(() => {
			securityChecks += 1;
			return undefined;
		});
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		mkdir.mockClear();
		try {
			for (let round = 0; round < 10; round++)
				for (let index = 0; index < 4; index++) await store.releaseSession(`s${index}`);
			assert.equal(mkdir.mock.calls.length, 1, "40 releases within a minute ask for the directory once");
			const [degradation, ...others] = store.spillDegradation();
			assert.deepEqual(others, []);
			assert.equal(degradation?.code, "spill-dir-refused");
			assert.equal(degradation?.sessionId, undefined);
			assert.ok(degradation?.directory.startsWith(releasedHistoryUnder(blocked)));
			assert.ok(typeof degradation?.errno === "string");
			assert.deepEqual(warnings, [degradation]);
			assert.equal(store.historyBytes().onDisk, 0, "every history stays in memory");

			clock.mockReturnValue(now + SPILL_DIRECTORY_RETRY_MS - 1);
			await store.releaseSession("s0");
			assert.equal(mkdir.mock.calls.length, 1);
			clock.mockReturnValue(now + SPILL_DIRECTORY_RETRY_MS);
			await store.releaseSession("s0");
			await store.releaseSession("s1");
			assert.equal(mkdir.mock.calls.length, 2, "a minute later, one release asks again");

			rmSync(blocked);
			clock.mockReturnValue(now + 2 * SPILL_DIRECTORY_RETRY_MS);
			for (let index = 0; index < 4; index++) await store.releaseSession(`s${index}`);
			assert.equal(store.historyBytes().inMemory, 4 * headerBytes("s0"), "once it can, a release writes");
			assert.equal(warnings.length, 1, "the refusal is reported once");
			assert.equal(securityChecks, 0, "no release runs an ownership check");
		} finally {
			setWindowsDirectorySecurityReaderForTesting(undefined);
		}
	});
});
