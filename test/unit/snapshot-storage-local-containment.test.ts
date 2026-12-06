import assert from "node:assert/strict";
import { pbkdf2 } from "node:crypto";
import { readdirSync, readlinkSync, realpathSync } from "node:fs";
import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readlink,
	realpath,
	rename,
	rm,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, it } from "vitest";
import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import {
	isStrictlyInside,
	LocalSnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import {
	chainHeadObjectKey,
	dataObjectKey,
	gcLockObjectKey,
	manifestObjectKey,
	type SnapshotChainHead,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

const isInvalidKey = (error: unknown): boolean => error instanceof SnapshotStoreError && error.code === "invalid-key";

async function listTree(dir: string): Promise<string[]> {
	const found: string[] = [];
	const walk = async (current: string, rel: string): Promise<void> => {
		let entries: import("node:fs").Dirent[];
		try {
			entries = await readdir(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const entryRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
			found.push(entryRel);
			if (entry.isDirectory()) await walk(join(current, entry.name), entryRel);
		}
	};
	await walk(dir, "");
	return found.sort();
}

describe("local snapshot store keeps every key inside its folder", () => {
	let tempDir: string;
	let rootDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-contain-"));
		rootDir = join(tempDir, "store");
		await mkdir(rootDir);
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	it("refuses keys that Windows reads as a device, a stream, another drive or a renamed file, on every OS", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		const payload = new TextEncoder().encode("payload");
		const sha256 = sha256Bytes(payload);
		const before = await listTree(tempDir);
		const refused = [
			"CON",
			"manifests/con.json",
			"manifests/Nul.tar.gz",
			"data/COM1",
			"data/lpt9.log",
			"heads/AUX.json",
			"heads/prn",
			"data/blob:stream",
			"data/blob::$DATA",
			"C:escape",
			"manifests/snap.",
			"manifests/snap.json.",
			"manifests/snap ",
			"manifests/snap .json",
			"PROGRA~1/x",
			"manifests/caf\u00e9.json",
			"manifests/tab\tname",
			'manifests/quote"name',
			"manifests/star*",
			"manifests/ask?",
			"manifests/a<b",
			"manifests/a|b",
		];
		for (const key of refused) {
			await assert.rejects(
				() => store.putIfAbsent(key, payload, { sha256, size: payload.byteLength }),
				isInvalidKey,
				`putIfAbsent ${JSON.stringify(key)}`,
			);
			await assert.rejects(() => store.get(key), isInvalidKey, `get ${JSON.stringify(key)}`);
			await assert.rejects(() => store.head(key), isInvalidKey, `head ${JSON.stringify(key)}`);
			await assert.rejects(() => store.touch(key), isInvalidKey, `touch ${JSON.stringify(key)}`);
			const deletion = await store.deleteMany([key]);
			assert.deepEqual(deletion.deleted, [], `deleteMany ${JSON.stringify(key)}`);
			assert.equal(deletion.failed[0]?.code, "invalid-key", `deleteMany ${JSON.stringify(key)}`);
		}
		assert.deepEqual(await listTree(tempDir), before);
	});

	it("refuses keys that name the store's own folders or temporary files, in any case", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		const payload = new TextEncoder().encode("payload");
		const sha256 = sha256Bytes(payload);
		for (const key of [".tmp/x", ".TMP/x", ".Trash/x", ".locks/head-a.lock", "data/.atomic-tmp-1", ".ATOMIC-TMP-x"]) {
			await assert.rejects(
				() => store.putIfAbsent(key, payload, { sha256, size: payload.byteLength }),
				isInvalidKey,
				`putIfAbsent ${JSON.stringify(key)}`,
			);
			const deletion = await store.deleteMany([key]);
			assert.equal(deletion.failed[0]?.code, "invalid-key", `deleteMany ${JSON.stringify(key)}`);
		}
		assert.deepEqual(await listTree(rootDir), []);
	});

	it("accepts the keys Atomic writes, the probe key and names that only look like a parent folder", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		const payload = new TextEncoder().encode("payload");
		const sha256 = sha256Bytes(payload);
		const keys = [
			dataObjectKey(sha256),
			manifestObjectKey("3f0b9c1e-6d2a-4c8e-9b7f-1a2b3c4d5e6f"),
			chainHeadObjectKey("wt-0123456789abcdef01234567"),
			gcLockObjectKey("3f0b9c1e-6d2a-4c8e-9b7f-1a2b3c4d5e6f"),
			"locks/probe-3f0b9c1e-6d2a-4c8e-9b7f-1a2b3c4d5e6f.json",
			"bases/Repo_Base-1.2.json",
			".probe/3f0b9c1e-6d2a-4c8e-9b7f-1a2b3c4d5e6f",
			"..x/console.json",
			"tmp/.tmp",
		];
		for (const key of keys) {
			const put = await store.putIfAbsent(key, payload, { sha256, size: payload.byteLength });
			assert.equal(put.created, true, key);
			assert.deepEqual(await store.get(key, { expectedSha256: sha256 }), payload);
		}
		await store.writeProbe(payload);
		assert.deepEqual(await store.get(".atomic-probe", { expectedSha256: sha256 }), payload);
		const listed: string[] = [];
		for await (const meta of store.list("")) listed.push(meta.key);
		assert.deepEqual(listed, [...keys].sort());
	});

	it("refuses its .tmp, .trash and .locks folders when they are links or junctions, writing nothing through them", async () => {
		const outside = join(tempDir, "outside");
		await mkdir(outside);
		const encoder = new TextEncoder();
		const payload = encoder.encode("payload");
		const sha256 = sha256Bytes(payload);
		const key = dataObjectKey(sha256);
		const store = new LocalSnapshotObjectStore(rootDir);
		const put = await store.putIfAbsent(key, payload, { sha256, size: payload.byteLength });
		assert.equal(put.created, true);

		await rm(join(rootDir, ".tmp"), { recursive: true });
		await symlink(outside, join(rootDir, ".tmp"), "junction");
		const rootBefore = await listTree(rootDir);
		const other = encoder.encode("other payload");
		const otherSha256 = sha256Bytes(other);
		await assert.rejects(
			() => store.putIfAbsent(dataObjectKey(otherSha256), other, { sha256: otherSha256, size: other.byteLength }),
			isInvalidKey,
		);
		await assert.rejects(
			() => store.putConditional(key, other, { sha256: otherSha256, size: other.byteLength, ifMatchEtag: put.etag }),
			isInvalidKey,
		);
		assert.equal(await store.head(dataObjectKey(otherSha256)), undefined);
		assert.deepEqual(await store.get(key, { expectedSha256: sha256 }), payload);
		assert.deepEqual(await listTree(rootDir), rootBefore);
		assert.deepEqual(await listTree(outside), []);

		await symlink(outside, join(rootDir, ".trash"), "junction");
		const deletion = await store.deleteMany([{ key, ifMatchEtag: put.etag }]);
		assert.deepEqual(deletion.deleted, []);
		assert.equal(deletion.failed[0]?.code, "invalid-key");
		assert.deepEqual(await store.get(key, { expectedSha256: sha256 }), payload);
		assert.deepEqual(await listTree(outside), []);

		await symlink(outside, join(rootDir, ".locks"), "junction");
		const chainId = "wt-0123456789abcdef01234567";
		const head: SnapshotChainHead = {
			version: 1,
			generation: 1,
			writerId: "writer-1",
			snapshotId: "snap-1",
			manifestKey: manifestObjectKey("snap-1"),
			manifestSha256: sha256,
			baseFingerprint: "base-1",
			updatedAt: new Date(0).toISOString(),
		};
		await assert.rejects(() => store.compareAndSwapHead(chainId, head, { expectedHeadGeneration: 0 }), isInvalidKey);
		assert.equal(await store.getHead(chainId), undefined);
		assert.deepEqual(await listTree(outside), []);
	});

	it("refuses a private folder that is a file, and creates nothing at the target of a dangling link", async () => {
		const payload = new TextEncoder().encode("payload");
		const sha256 = sha256Bytes(payload);
		const key = dataObjectKey(sha256);
		const store = new LocalSnapshotObjectStore(rootDir);

		await writeFile(join(rootDir, ".tmp"), "not a folder");
		await assert.rejects(() => store.putIfAbsent(key, payload, { sha256, size: payload.byteLength }), isInvalidKey);
		await rm(join(rootDir, ".tmp"));

		const missing = join(tempDir, "missing");
		await symlink(missing, join(rootDir, ".tmp"), "junction");
		await assert.rejects(() => store.putIfAbsent(key, payload, { sha256, size: payload.byteLength }), isInvalidKey);
		await assert.rejects(
			() => lstat(missing),
			(error: NodeJS.ErrnoException) => error.code === "ENOENT",
		);
		assert.equal(await store.head(key), undefined);
	});

	it("deletes only regular files: a folder or link key fails the same way with or without a precondition", async () => {
		const outside = join(tempDir, "outside");
		await mkdir(outside);
		await writeFile(join(outside, "target.json"), "outside");
		const store = new LocalSnapshotObjectStore(rootDir);
		const payload = new TextEncoder().encode("payload");
		const sha256 = sha256Bytes(payload);
		const key = dataObjectKey(sha256);
		const put = await store.putIfAbsent(key, payload, { sha256, size: payload.byteLength });
		await symlink(outside, join(rootDir, "linked.json"), "junction");
		const before = await listTree(tempDir);

		const conditions = [{}, { ifUnmodifiedSince: new Date(Date.now() + 3_600_000) }, { ifMatchEtag: put.etag }];
		const messages = new Set<string>();
		for (const condition of conditions) {
			for (const target of ["data", "data/sha256", "linked.json"]) {
				const result = await store.deleteMany([{ key: target, ...condition }]);
				const label = `${target} ${JSON.stringify(condition)}`;
				assert.deepEqual(result.deleted, [], label);
				assert.deepEqual(result.skippedPrecondition, [], label);
				assert.equal(result.failed.length, 1, label);
				assert.equal(result.failed[0]?.code, "invalid-key", label);
				if (target === "data") messages.add(result.failed[0]?.message ?? "");
			}
		}
		assert.equal(messages.size, 1);
		assert.deepEqual(await listTree(tempDir), before);
		assert.deepEqual(await store.get(key, { expectedSha256: sha256 }), payload);
	});

	it("refuses a root folder that was replaced, turned into a link or removed after first use", async () => {
		const outside = join(tempDir, "outside");
		await mkdir(outside);
		const encoder = new TextEncoder();
		const payload = encoder.encode("payload");
		const sha256 = sha256Bytes(payload);
		const key = dataObjectKey(sha256);
		const other = encoder.encode("other payload");
		const otherSha256 = sha256Bytes(other);
		const otherKey = dataObjectKey(otherSha256);
		const isReplacedRoot = (error: unknown): boolean =>
			error instanceof SnapshotStoreError && error.code === "unreachable" && !error.retryable;
		const store = new LocalSnapshotObjectStore(rootDir);
		await store.putIfAbsent(key, payload, { sha256, size: payload.byteLength });

		await rename(rootDir, join(tempDir, "store-moved"));
		await symlink(outside, rootDir, "junction");
		await assert.rejects(
			() => store.putIfAbsent(otherKey, other, { sha256: otherSha256, size: other.byteLength }),
			isReplacedRoot,
		);
		await assert.rejects(() => store.get(key), isReplacedRoot);
		await assert.rejects(() => store.listPage(""), isReplacedRoot);
		assert.deepEqual(await listTree(outside), []);

		await unlink(rootDir);
		await mkdir(rootDir);
		await assert.rejects(() => store.head(key), isReplacedRoot);

		await rm(rootDir, { recursive: true });
		await assert.rejects(
			() => store.putIfAbsent(otherKey, other, { sha256: otherSha256, size: other.byteLength }),
			isReplacedRoot,
		);
		await assert.rejects(
			() => lstat(rootDir),
			(error: NodeJS.ErrnoException) => error.code === "ENOENT",
		);
	});

	it("refuses a root folder that was removed and created again at the same path", async () => {
		const encoder = new TextEncoder();
		const payload = encoder.encode("payload");
		const sha256 = sha256Bytes(payload);
		const key = dataObjectKey(sha256);
		const other = encoder.encode("other payload");
		const otherSha256 = sha256Bytes(other);
		const isReplacedRoot = (error: unknown): boolean =>
			error instanceof SnapshotStoreError && error.code === "unreachable" && !error.retryable;
		const store = new LocalSnapshotObjectStore(rootDir);
		await store.putIfAbsent(key, payload, { sha256, size: payload.byteLength });

		// On ext4 the new folder usually gets the removed folder's inode number.
		await rm(rootDir, { recursive: true });
		await mkdir(rootDir);
		await assert.rejects(() => store.head(key), isReplacedRoot);
		await assert.rejects(
			() => store.putIfAbsent(dataObjectKey(otherSha256), other, { sha256: otherSha256, size: other.byteLength }),
			isReplacedRoot,
		);
		assert.deepEqual(await listTree(rootDir), []);
		await store.close();
	});

	it.skipIf(process.platform !== "linux")(
		"releases the root folder when closed during its first use, and refuses operations after close",
		async () => {
			const realRoot = async (): Promise<number> => {
				const target = await realpath(rootDir);
				let held = 0;
				for (const fd of await readdir("/proc/self/fd")) {
					if ((await readlink(`/proc/self/fd/${fd}`).catch(() => "")) === target) held += 1;
				}
				return held;
			};
			const isClosed = (error: unknown): boolean =>
				error instanceof SnapshotStoreError && error.code === "unreachable" && !error.retryable;
			const store = new LocalSnapshotObjectStore(rootDir);
			// The listing is refused while close() runs, so its rejection is awaited from the start.
			const listingRefused = assert.rejects(store.listPage(""), isClosed);
			await store.close();
			await listingRefused;
			assert.equal(await realRoot(), 0, "close() releases a folder bound by an operation still starting");
			await assert.rejects(() => store.head(dataObjectKey("a".repeat(64))), isClosed);
			assert.equal(await realRoot(), 0, "an operation after close() opens nothing");

			const used = new LocalSnapshotObjectStore(rootDir);
			await used.listPage("");
			assert.equal(await realRoot(), 1);
			await used.close();
			assert.equal(await realRoot(), 0);

			// close() resolves only once the folder is closed, also while every worker thread is busy: the count is read
			// without the worker threads, so a close still queued behind them would show.
			const heldNow = (): number => {
				const target = realpathSync(rootDir);
				return readdirSync("/proc/self/fd").filter((fd) => {
					try {
						return readlinkSync(`/proc/self/fd/${fd}`) === target;
					} catch {
						return false;
					}
				}).length;
			};
			const held = new LocalSnapshotObjectStore(rootDir);
			await held.listPage("");
			const workersBusy = Array.from({ length: 8 }, () => promisify(pbkdf2)("p", "s", 200_000, 32, "sha256"));
			await held.close();
			assert.equal(heldNow(), 0, "close() resolves after the folder is closed");
			await Promise.all(workersBusy);

			// An operation in progress keeps the folder held: close() waits for it to settle before releasing it.
			const busy = new LocalSnapshotObjectStore(rootDir);
			const payload = new TextEncoder().encode("payload streamed in two parts");
			const sha256 = sha256Bytes(payload);
			let resume: () => void = () => {};
			const paused = new Promise<void>((resolve) => {
				resume = resolve;
			});
			let streaming: () => void = () => {};
			const started = new Promise<void>((resolve) => {
				streaming = resolve;
			});
			const upload = busy
				.putIfAbsent(
					dataObjectKey(sha256),
					{
						stream: (async function* () {
							yield payload.subarray(0, 7);
							streaming();
							await paused;
							yield payload.subarray(7);
						})(),
						size: payload.byteLength,
					},
					{ sha256, size: payload.byteLength },
				)
				.then(
					() => "stored",
					(error: unknown) => (isClosed(error) ? "refused after close" : error),
				);
			await started;
			let closed = false;
			const closing = busy.close().then(() => {
				closed = true;
			});
			await new Promise((resolve) => setTimeout(resolve, 50));
			assert.equal(closed, false, "close() waits for the upload in progress");
			assert.equal(await realRoot(), 1, "the folder stays held while the upload runs");
			resume();
			assert.equal(await upload, "refused after close");
			await closing;
			assert.equal(await realRoot(), 0);
		},
	);

	it("checks a key's path again after a long upload, before publishing the object", async () => {
		const outside = join(tempDir, "outside");
		await mkdir(outside);
		const store = new LocalSnapshotObjectStore(rootDir);
		const payload = new TextEncoder().encode("payload streamed in two parts");
		const sha256 = sha256Bytes(payload);
		const key = dataObjectKey(sha256);
		const shardDir = join(rootDir, ...key.split("/").slice(0, -1));
		const stream = (async function* () {
			yield payload.subarray(0, 7);
			await rename(shardDir, join(tempDir, "moved-shard"));
			await symlink(outside, shardDir, "junction");
			yield payload.subarray(7);
		})();
		await assert.rejects(
			() => store.putIfAbsent(key, { stream, size: payload.byteLength }, { sha256, size: payload.byteLength }),
			isInvalidKey,
		);
		assert.deepEqual(await listTree(outside), []);
	});

	it("lists only keys that the other methods accept", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		for (const name of [".TMP/file", ".Locks/head.lock", "data/a b", "data/x~1", "data/ok", "data/.atomic-tmp-1"]) {
			await mkdir(join(rootDir, ...name.split("/").slice(0, -1)), { recursive: true });
			await writeFile(join(rootDir, ...name.split("/")), "bytes");
		}
		const listed: string[] = [];
		for await (const meta of store.list("")) listed.push(meta.key);
		assert.deepEqual(listed, ["data/ok"]);
		for (const key of listed)
			assert.deepEqual(await store.get(key, { expectedSha256: null }), new TextEncoder().encode("bytes"));
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"explains a folder it may not create or write to in plain words",
		async () => {
			const locked = join(tempDir, "locked");
			await mkdir(locked, { mode: 0o500 });
			const folder = join(locked, "snapshots");
			const store = new LocalSnapshotObjectStore(folder);
			const payload = new TextEncoder().encode("payload");
			const sha256 = sha256Bytes(payload);
			try {
				await assert.rejects(
					() => store.putIfAbsent(dataObjectKey(sha256), payload, { sha256, size: payload.byteLength }),
					(error: unknown) =>
						error instanceof SnapshotStoreError &&
						error.code === "access-denied" &&
						error.message ===
							`Atomic can't write to ${folder}: permission denied (access-denied). Choose a folder you own, for example file://$HOME/atomic-snapshots, or make it writable: sudo mkdir -p ${folder} && sudo chown "$USER" ${folder}`,
				);
			} finally {
				await chmod(locked, 0o700);
			}
		},
	);

	it("reports a key below an existing object as missing", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		const payload = new TextEncoder().encode("payload");
		const sha256 = sha256Bytes(payload);
		await store.putIfAbsent("manifests/snap-1.json", payload, { sha256, size: payload.byteLength });
		assert.equal(await store.head("manifests/snap-1.json/x"), undefined);
		assert.equal(await store.get("manifests/snap-1.json/x"), undefined);
		assert.equal(await store.touch("manifests/snap-1.json/x"), false);
	});

	it("refuses a chain head lock that is a link or a folder, creating nothing at the link's target", async () => {
		const store = new LocalSnapshotObjectStore(rootDir);
		const chainId = "wt-0123456789abcdef01234567";
		const missing = join(tempDir, "missing-lock-target");
		await mkdir(join(rootDir, ".locks"));
		const lockPath = join(rootDir, ".locks", `head-${chainId}.lock`);
		const head: SnapshotChainHead = {
			version: 1,
			generation: 1,
			writerId: "writer-1",
			snapshotId: "snap-1",
			manifestKey: manifestObjectKey("snap-1"),
			manifestSha256: "0".repeat(64),
			baseFingerprint: "base-1",
			updatedAt: new Date(0).toISOString(),
		};

		await symlink(missing, lockPath, "junction");
		await assert.rejects(() => store.compareAndSwapHead(chainId, head, { expectedHeadGeneration: 0 }), isInvalidKey);
		await assert.rejects(
			() => lstat(missing),
			(error: NodeJS.ErrnoException) => error.code === "ENOENT",
		);
		await rm(lockPath, { recursive: true, force: true });

		await mkdir(lockPath);
		await assert.rejects(() => store.compareAndSwapHead(chainId, head, { expectedHeadGeneration: 0 }), isInvalidKey);
		assert.equal(await store.getHead(chainId), undefined);
		await rm(lockPath, { recursive: true });

		await store.compareAndSwapHead(chainId, head, { expectedHeadGeneration: 0 });
		assert.equal((await store.getHead(chainId))?.head.generation, 1);
		assert.ok((await lstat(lockPath)).isFile());
	});
});

describe("local snapshot store key rule against Windows file names", () => {
	const atoms = [
		"a",
		"A",
		"1",
		".",
		"..",
		"-",
		"_",
		"~",
		" ",
		":",
		"\\",
		"/",
		"\0",
		".tmp",
		".TMP",
		".Trash",
		".locks.",
		".tmp ",
		"CON",
		"con.txt",
		"Con.",
		"COM\u00b9",
		"LPT1.log",
		"NUL.tar.gz",
		"conin$",
		".atomic-tmp-x",
		".ATOMIC-TMP-x",
		"PROGRA~1",
		"x::$DATA",
		"\ufb01",
		"C:",
		"\\\\?\\",
		"//server/share",
		"%2e%2e",
		"\u2215",
		"\uff0e",
	];
	const devices = new Set(["con", "prn", "aux", "nul", "conin$", "conout$"]);
	for (const digit of ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "\u00b9", "\u00b2", "\u00b3"]) {
		devices.add(`com${digit}`);
		devices.add(`lpt${digit}`);
	}

	/** The name Windows opens for `segment`: the part before a stream `:`, without trailing dots and spaces, any case. */
	const windowsName = (segment: string): string => (segment.split(":")[0] ?? "").replace(/[. ]+$/u, "").toLowerCase();

	function* candidateKeys(): Generator<string> {
		for (const a of atoms) {
			yield a;
			for (const b of atoms) {
				yield `${a}/${b}`;
				yield `${a}${b}`;
				for (const c of atoms) {
					yield `${a}/${b}/${c}`;
					yield `${a}${b}/${c}`;
				}
			}
		}
	}

	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-names-"));
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	it("accepts only keys that mean the same file on Windows and stay inside the folder on every OS", async () => {
		const store = new LocalSnapshotObjectStore(join(tempDir, "store"));
		const accepted: string[] = [];
		for (const key of candidateKeys()) {
			try {
				assert.equal(await store.head(key), undefined);
			} catch (error) {
				assert.ok(isInvalidKey(error), `${JSON.stringify(key)}: ${String(error)}`);
				continue;
			}
			accepted.push(key);
			const segments = key.split("/");
			for (const [index, segment] of segments.entries()) {
				const opened = windowsName(segment);
				const label = `${JSON.stringify(key)} segment ${JSON.stringify(segment)}`;
				assert.equal(opened, segment.toLowerCase(), `${label} is renamed by Windows`);
				assert.ok(!segment.includes("~"), `${label} can be a Windows short name`);
				assert.ok(!/[\\\0-\x1f]/u.test(segment), `${label} holds a separator or control character`);
				assert.ok(!devices.has(opened.split(".")[0]?.trimEnd() ?? ""), `${label} is a Windows device`);
				assert.ok(!opened.startsWith(".atomic-tmp-"), `${label} names a temporary file`);
				if (index === 0)
					assert.ok(![".tmp", ".trash", ".locks"].includes(opened), `${label} names a private folder`);
			}
			const onWindows = path.win32.resolve("C:\\store", ...segments).toLowerCase();
			assert.ok(onWindows.startsWith("c:\\store\\"), `${JSON.stringify(key)} leaves C:\\store as ${onWindows}`);
			const onPosix = path.posix.resolve("/srv/store", ...segments);
			assert.ok(onPosix.startsWith("/srv/store/"), `${JSON.stringify(key)} leaves /srv/store as ${onPosix}`);
		}
		for (const key of ["a", "A/1", "a-", "..a", "a/.tmp", "1A/_"]) {
			assert.ok(accepted.includes(key), `${key} should be accepted`);
		}
	});

	it("never replaces one key's object with another key's bytes when names differ only in case", async () => {
		const store = new LocalSnapshotObjectStore(join(tempDir, "store"));
		const encoder = new TextEncoder();
		const upper = encoder.encode('{"name":"upper"}');
		const lower = encoder.encode('{"name":"lower"}');
		await store.putIfAbsent("manifests/Snap.json", upper, { sha256: sha256Bytes(upper), size: upper.byteLength });
		try {
			const second = await store.putIfAbsent("manifests/snap.json", lower, {
				sha256: sha256Bytes(lower),
				size: lower.byteLength,
			});
			assert.equal(second.created, true);
			assert.deepEqual(await store.get("manifests/snap.json", { expectedSha256: sha256Bytes(lower) }), lower);
		} catch (error) {
			assert.ok(error instanceof SnapshotStoreError && error.code === "corrupt", String(error));
		}
		assert.deepEqual(await store.get("manifests/Snap.json", { expectedSha256: sha256Bytes(upper) }), upper);
	});
});

describe("isStrictlyInside", () => {
	it("follows Windows path rules for drives, shares and parent folders", () => {
		const cases: ReadonlyArray<readonly [string, boolean]> = [
			["C:\\store\\data\\x", true],
			["C:\\store\\..x", true],
			["c:\\STORE\\x", true],
			["C:\\store", false],
			["C:\\", false],
			["C:\\other\\x", false],
			["C:\\store-2\\x", false],
			["D:\\store\\x", false],
			["\\\\server\\share\\x", false],
			["\\\\?\\C:\\store\\x", false],
		];
		for (const [target, inside] of cases) {
			assert.equal(isStrictlyInside("C:\\store", target, path.win32), inside, target);
		}
	});

	it("follows POSIX path rules", () => {
		const cases: ReadonlyArray<readonly [string, boolean]> = [
			["/srv/store/data/x", true],
			["/srv/store/..x", true],
			["/srv/store", false],
			["/srv", false],
			["/srv/store-2/x", false],
			["/srv/STORE/x", false],
		];
		for (const [target, inside] of cases) {
			assert.equal(isStrictlyInside("/srv/store", target, path.posix), inside, target);
		}
	});
});
