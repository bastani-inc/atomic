import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import {
	dataObjectKey,
	manifestObjectKey,
	type SnapshotChainHead,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";
import { assertRemoteBaseIntact } from "../../packages/coding-agent/src/core/snapshots/base-image.js";
import { isSnapshotError } from "../../packages/coding-agent/src/core/snapshots/index.js";

/**
 * While `root` is set, every stat of a file under it reports one file id and one modification time, as on Windows when
 * a new file gets an id that a Number stat can't tell from the old one's, in the same clock tick.
 */
const sameFile = vi.hoisted(() => ({
	root: undefined as string | undefined,
	/** While set, the length of every positional read through a handle, and whether any handle read a file whole. */
	reads: undefined as { lengths: number[]; whole: boolean } | undefined,
	/** While set, the path of every file opened. */
	opened: undefined as string[] | undefined,
	/** While set, called before every positional read through a handle. */
	beforeRead: undefined as (() => void) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const asOneFile = <T extends object>(path: unknown, st: T): T => {
		if (sameFile.root === undefined || !String(path).startsWith(sameFile.root)) return st;
		// Folders keep their own ids: the store checks its folder is the one it bound.
		if (!(st as unknown as { isFile(): boolean }).isFile()) return st;
		return new Proxy(st, {
			get(target, property) {
				const value = Reflect.get(target, property, target);
				const big = typeof Reflect.get(target, "size", target) === "bigint";
				if (property === "ino") return big ? 77n : 77;
				if (property === "mtimeNs") return 1_000_000_000n;
				if (property === "mtimeMs") return big ? 1000n : 1000;
				if (property === "mtime") return new Date(1000);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	};
	return {
		...actual,
		stat: (async (...args: Parameters<typeof actual.stat>) =>
			asOneFile(args[0], await actual.stat(...args))) as typeof actual.stat,
		lstat: (async (...args: Parameters<typeof actual.lstat>) =>
			asOneFile(args[0], await actual.lstat(...args))) as typeof actual.lstat,
		open: (async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			sameFile.opened?.push(String(args[0]));
			const statOf = handle.stat.bind(handle);
			handle.stat = (async (...statArgs: Parameters<typeof handle.stat>) =>
				asOneFile(args[0], await statOf(...statArgs))) as typeof handle.stat;
			const beforeRead = sameFile.beforeRead;
			if (beforeRead !== undefined) {
				const readOf = handle.read.bind(handle) as (...readArgs: unknown[]) => Promise<unknown>;
				handle.read = ((...readArgs: unknown[]) => {
					beforeRead();
					return readOf(...readArgs);
				}) as typeof handle.read;
			}
			const reads = sameFile.reads;
			if (reads !== undefined) {
				const readOf = handle.read.bind(handle) as (...readArgs: unknown[]) => Promise<unknown>;
				handle.read = ((...readArgs: unknown[]) => {
					if (typeof readArgs[2] === "number") reads.lengths.push(readArgs[2]);
					return readOf(...readArgs);
				}) as typeof handle.read;
				const readFileOf = handle.readFile.bind(handle) as (...readFileArgs: unknown[]) => Promise<unknown>;
				handle.readFile = ((...readFileArgs: unknown[]) => {
					reads.whole = true;
					return readFileOf(...readFileArgs);
				}) as typeof handle.readFile;
			}
			return handle;
		}) as typeof actual.open,
	};
});

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function chainHead(generation: number): SnapshotChainHead {
	return {
		version: 1,
		generation,
		writerId: "writer",
		snapshotId: `snap-${generation}`,
		manifestKey: manifestObjectKey(`snap-${generation}`),
		manifestSha256: "0".repeat(64),
		baseFingerprint: "base-1",
		updatedAt: new Date(0).toISOString(),
	};
}

let tempDir: string;
beforeEach(async () => {
	tempDir = await mkdtemp(join(tmpdir(), "atomic-local-versions-"));
});
afterEach(async () => {
	sameFile.root = undefined;
	sameFile.reads = undefined;
	sameFile.opened = undefined;
	sameFile.beforeRead = undefined;
	await rm(tempDir, { recursive: true, force: true });
});

describe("local snapshot store versions", () => {
	it("tell apart two versions of an object with other bytes, even with the same file id, size and time", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		sameFile.root = root;
		const key = "locks/probe-test-1.json";
		const first = new TextEncoder().encode(JSON.stringify({ probe: 1 }));
		const second = new TextEncoder().encode(JSON.stringify({ probe: 2 }));
		await store.putIfAbsent(key, first, { sha256: sha256(first), size: first.byteLength });
		const before = await store.head(key);
		assert.ok(before?.etag);
		await store.putConditional(key, second, {
			sha256: sha256(second),
			size: second.byteLength,
			ifMatchEtag: before.etag,
		});
		const after = await store.head(key);
		assert.notEqual(after?.etag, before.etag);

		const stale = await store.deleteMany([{ key, ifMatchEtag: before.etag }]);
		assert.deepEqual(stale.skippedPrecondition, [key]);
		assert.deepEqual(await store.get(key, { expectedSha256: null }), second);

		const one = await store.compareAndSwapHead("chain-a", chainHead(1), { expectedHeadGeneration: 0 });
		const two = await store.compareAndSwapHead("chain-a", chainHead(2), { expectedHeadGeneration: 1 });
		assert.notEqual(two.etag, one.etag);
		await assert.rejects(
			store.compareAndSwapHead("chain-a", chainHead(3), { expectedHeadGeneration: 2, expectedEtag: one.etag }),
			(error: unknown) => (error as { code?: string }).code === "chain-conflict",
		);
		assert.equal((await store.getHead("chain-a"))?.head.generation, 2);
	});

	it("don't take a base read recorded with a version from before this format as proof the base is intact", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		const bytes = new TextEncoder().encode("compact base bytes");
		const compactKey = dataObjectKey(sha256(bytes));
		await store.putIfAbsent(compactKey, bytes, { sha256: sha256(bytes), size: bytes.byteLength });
		const base = {
			baseId: "base-a",
			rawSha256: "1".repeat(64),
			compactKey,
			compactSha256: sha256(bytes),
			compactBytes: bytes.byteLength,
		};
		const options = { baseCacheDir: join(tempDir, "bases"), scope: "scope-a", encrypted: false, workDir: tempDir };
		await assertRemoteBaseIntact(store, base, options);
		const recordDir = join(options.baseCacheDir, ".verified-reads");
		const [scopeDir] = await readdir(recordDir);
		const recordPath = join(recordDir, scopeDir!, `${(await readdir(join(recordDir, scopeDir!)))[0]}`);
		const objectPath = join(root, ...compactKey.split("/"));
		/** Records the base as read with the version an earlier Atomic gave the object's file as it is now. */
		const recordEarlierVersion = async () => {
			const st = await stat(objectPath);
			const record = JSON.parse(await readFile(recordPath, "utf8")) as { token: string };
			record.token = `etag:"local-${st.ino}-${st.size}-${Math.trunc(st.mtimeMs * 1000)}"`;
			await writeFile(recordPath, JSON.stringify(record));
			return record.token;
		};

		// Other bytes of the same size, stamped at the epoch, recorded as read: the earlier version describes this file
		// with the same fields and, at the epoch, the same values as a version of this format, but isn't trusted.
		await writeFile(objectPath, new TextEncoder().encode("compact base BYTES"));
		await utimes(objectPath, 0, 0);
		await recordEarlierVersion();
		await assert.rejects(
			assertRemoteBaseIntact(store, base, options),
			(error: unknown) => isSnapshotError(error) && error.code === "corrupt",
		);

		// The base's own bytes, recorded with an earlier version: read through once, then recorded afresh.
		await writeFile(objectPath, bytes);
		const earlier = await recordEarlierVersion();
		await assertRemoteBaseIntact(store, base, options);
		const recorded = JSON.parse(await readFile(recordPath, "utf8")) as { token: string };
		assert.notEqual(recorded.token, earlier);
	});

	it("hash an object of any size in bounded pieces, never reading it whole", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		const big = new Uint8Array(17 * 1024 * 1024).fill(0x7b);
		await store.putIfAbsent("manifests/big.json", big, { sha256: sha256(big), size: big.byteLength });
		const before = await store.head("manifests/big.json");
		sameFile.reads = { lengths: [], whole: false };
		const again = await store.head("manifests/big.json");
		assert.equal(again?.etag, before?.etag);
		assert.equal(sameFile.reads.whole, false, "the object was read whole");
		assert.ok(sameFile.reads.lengths.length >= 17, `read in ${sameFile.reads.lengths.length} pieces`);
		assert.ok(Math.max(...sameFile.reads.lengths) <= 1024 * 1024, "a read asked for more than 1 MiB");
	});

	it("read only the objects a page returns", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		for (const name of ["a", "b", "c"]) {
			const bytes = new TextEncoder().encode(JSON.stringify({ name }));
			await store.putIfAbsent(`manifests/${name}.json`, bytes, { sha256: sha256(bytes), size: bytes.byteLength });
		}
		sameFile.opened = [];
		const page = await store.listPage("manifests/", { pageSize: 1 });
		assert.deepEqual(
			page.objects.map((object) => object.key),
			["manifests/a.json"],
		);
		assert.equal(page.nextCursor, "manifests/a.json");
		assert.deepEqual(
			sameFile.opened.map((path) => path.slice(path.lastIndexOf("manifests"))),
			[join("manifests", "a.json")],
		);
		await assert.rejects(store.listPage("manifests/", { pageSize: 1, signal: AbortSignal.abort() }));
	});

	it("stop hashing an object when the caller stops, with the caller's reason", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		const big = new Uint8Array(3 * 1024 * 1024).fill(0x5d);
		await store.putIfAbsent("manifests/big.json", big, { sha256: sha256(big), size: big.byteLength });
		for (const read of [
			(signal: AbortSignal) => store.head("manifests/big.json", { signal }),
			(signal: AbortSignal) => store.listPage("manifests/", { signal }),
		]) {
			const stop = new AbortController();
			const reason = new Error("stopped while hashing");
			sameFile.beforeRead = () => stop.abort(reason);
			await assert.rejects(read(stop.signal), (error: unknown) => error === reason);
			sameFile.beforeRead = undefined;
		}
	});

	it.skipIf(process.platform === "win32")(
		"never wait on a named pipe in an object's place, and don't count it as an object",
		async () => {
			const root = join(tempDir, "store");
			const store = new LocalSnapshotObjectStore(root);
			await mkdir(join(root, "manifests"), { recursive: true });
			execFileSync("mkfifo", [join(root, "manifests", "pipe.json")]);
			const within = <T>(promise: Promise<T>) =>
				Promise.race([
					promise,
					new Promise<never>((_, reject) =>
						setTimeout(() => reject(new Error("waited on the named pipe")), 5000).unref(),
					),
				]);
			assert.equal(await within(store.head("manifests/pipe.json")), undefined);
			const listed: string[] = [];
			await within(
				(async () => {
					for await (const meta of store.list("manifests/")) listed.push(meta.key);
				})(),
			);
			assert.deepEqual(listed, []);
		},
	);
});
