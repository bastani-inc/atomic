import assert from "node:assert/strict";
import {
	chmodSync,
	closeSync,
	existsSync,
	ftruncateSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	symlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import { openSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import type { MountHelperMemoryFile } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import { toSnapshotError } from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	loadMemoryImageKeys,
	memoryImageKeys,
	memoryImagePrefix,
	newMemorySnapshotId,
	restoreMemoryImage,
	saveMemoryImage,
} from "../../packages/coding-agent/src/core/snapshots/memory-image.js";
import { makeMemoryFilesFolder, memoryFilesRoot, removeMemoryFilesFolders } from "../helpers/memory-files-folder.js";
import { createSnapshotSandbox, removeSnapshotSandboxes } from "../helpers/snapshot-image-fixtures.js";

const openFds: number[] = [];

afterEach(() => {
	for (const fd of openFds.splice(0)) closeSync(fd);
	removeSnapshotSandboxes();
	removeMemoryFilesFolders();
});

/** The memory files in `dir` as a mount helper's sleep checkpoint hands them over: open descriptors and their lengths. */
function filesOf(dir: string, lengths: Partial<Record<string, number>> = {}) {
	return (["memory-ranges", "state.json", "config.json"] as const).map((name) => {
		const fd = openSync(join(dir, name), "r");
		openFds.push(fd);
		return { name, fd, bytes: lengths[name] ?? statSync(join(dir, name)).size };
	});
}

const MiB = 1024 * 1024;
const onLinux = process.platform === "linux";
const BINDING = { chain: "memory-chain", generation: 3, diskSnapshotId: "snap-0123456789abcdef0123456789abcdef" };

function filesUnder(dir: string): string[] {
	const out: string[] = [];
	const walk = (d: string): void => {
		for (const entry of readdirSync(d, { withFileTypes: true })) {
			const path = join(d, entry.name);
			if (entry.isDirectory()) walk(path);
			else out.push(relative(dir, path).split("\\").join("/"));
		}
	};
	if (existsSync(dir)) walk(dir);
	return out.sort();
}

function keyFile(dir: string, name: string, fill?: number): string {
	const path = join(dir, name);
	const bytes = Buffer.alloc(32);
	for (let i = 0; i < 32; i++) bytes[i] = fill === undefined ? Math.floor(Math.random() * 256) : (fill + i) % 256;
	writeFileSync(path, bytes.toString("hex"), { mode: 0o600 });
	return path;
}

/**
 * A virtual machine's snapshot folder: a sparse memory file with a few data runs and a trailing hole, and two small
 * files, on a file system Atomic reads memory files from ({@link memoryFilesRoot}).
 */
function memoryFolder(): { dir: string; memory: Buffer } {
	const dir = makeMemoryFilesFolder("atomic-vm-snapshot-");
	chmodSync(dir, 0o700);
	const memoryPath = join(dir, "memory-ranges");
	const memory = Buffer.alloc(40 * MiB);
	const fd = openSync(memoryPath, "w", 0o600);
	try {
		for (const [offset, fill, length] of [
			[0, 0x11, 64 * 1024],
			[9 * MiB + 4096, 0x22, 3 * MiB],
			[20 * MiB, 0x33, 4096],
		] as const) {
			const run = Buffer.alloc(length, fill);
			run.write(`run at ${offset}`, 0);
			writeSync(fd, run, 0, length, offset);
			run.copy(memory, offset);
		}
		// It ends in a hole: the file is longer than its last data run.
		ftruncateSync(fd, memory.byteLength);
	} finally {
		closeSync(fd);
	}
	writeFileSync(join(dir, "state.json"), JSON.stringify({ cpus: 2, devices: ["virtio-blk"] }), { mode: 0o600 });
	writeFileSync(join(dir, "config.json"), JSON.stringify({ memory: { size: memory.byteLength } }), { mode: 0o600 });
	return { dir, memory };
}

async function storeAt(dir: string) {
	return await openSnapshotObjectStore({ url: pathToFileURL(dir).toString(), cacheMaxBytes: 0 });
}

async function refusalOf(promise: Promise<unknown>) {
	return await promise.then(
		() => undefined,
		(error: unknown) => toSnapshotError(error),
	);
}

describe("memory image keys", () => {
	test("derive the key ID a report names from the key, as published", () => {
		// HKDF-SHA256 with an empty salt over key bytes 0..31, label "atomic memory image key id v1", 8 bytes.
		assert.equal(memoryImageKeys(new Uint8Array(Array.from({ length: 32 }, (_, i) => i))).keyId, "af794d8c2307fe97");
	});

	test("refuse a memory key equal to the storage's own key", async () => {
		const sandbox = createSnapshotSandbox();
		const path = keyFile(sandbox.root, "memory.key", 7);
		const diskKey = new Uint8Array(Array.from({ length: 32 }, (_, i) => (7 + i) % 256));
		const error = await refusalOf(loadMemoryImageKeys(path, { diskKey, env: {} }));
		assert.equal(error?.code, "invalid-setting");
		assert.match(error?.message ?? "", /same key as the snapshot storage's encryption key/u);
	});

	test("refuse a memory key file next to ATOMIC_SNAPSHOTS_ENCRYPTION_KEY", async () => {
		const sandbox = createSnapshotSandbox();
		const error = await refusalOf(
			loadMemoryImageKeys(keyFile(sandbox.root, "memory.key"), {
				env: { ATOMIC_SNAPSHOTS_ENCRYPTION_KEY: "x".repeat(44) },
			}),
		);
		assert.equal(error?.code, "invalid-setting");
		assert.match(error?.message ?? "", /--memory-encryption-key-file and ATOMIC_SNAPSHOTS_ENCRYPTION_KEY/u);
	});

	test.skipIf(!onLinux)("refuse a memory key file others can read, as every snapshot key file", async () => {
		const sandbox = createSnapshotSandbox();
		const path = keyFile(sandbox.root, "memory.key");
		chmodSync(path, 0o644);
		const error = await refusalOf(loadMemoryImageKeys(path, { env: {} }));
		assert.match(error?.message ?? "", /mode 644; it must be 600/u);
		assert.match(error?.message ?? "", /--memory-encryption-key-file/u);
	});
});

// Memory files need tmpfs, ext4 or XFS (memoryFilesRoot): where there is none, as in an overlayfs container, these skip.
describe.skipIf(memoryFilesRoot === undefined)("saving and restoring a memory image", () => {
	test("brings every file back byte for byte, holes as holes, from objects only under the image's prefix", async () => {
		const sandbox = createSnapshotSandbox();
		const { dir, memory } = memoryFolder();
		const store = await storeAt(sandbox.storeDir);
		const keys = await loadMemoryImageKeys(keyFile(sandbox.root, "memory.key"), { env: {} });
		const snapshotId = newMemorySnapshotId();
		const temp = join(sandbox.root, "temp");
		mkdirSync(temp);
		const saved = await saveMemoryImage({
			store,
			files: filesOf(dir),
			keys,
			snapshotId,
			binding: BINDING,
			tempDir: temp,
		});
		assert.match(snapshotId, /^mem-[0-9a-f]{32}$/u);
		assert.deepEqual(
			saved.files.map((f) => [f.name, f.bytes]),
			[
				["memory-ranges", memory.byteLength],
				["state.json", statSync(join(dir, "state.json")).size],
				["config.json", statSync(join(dir, "config.json")).size],
			],
		);
		assert.equal(saved.keyId, keys.keyId);
		const stored = filesUnder(sandbox.storeDir).filter((key) => !key.startsWith("."));
		assert.ok(stored.length >= 4);
		for (const key of stored) {
			assert.match(key, new RegExp(`^memory/${snapshotId}/(manifest\\.json|chunks/[0-9]{6})$`, "u"));
		}
		// Nothing the scan or a reader could use: no object holds the memory's bytes in the clear.
		for (const key of stored) {
			assert.equal(readFileSync(join(sandbox.storeDir, key)).includes(Buffer.from("run at 0")), false, key);
		}
		assert.deepEqual(filesUnder(temp), []);

		const into = join(sandbox.root, "restored.memory");
		const restored = await restoreMemoryImage({ store, into, keys, snapshotId, binding: BINDING });
		assert.deepEqual(restored.report, saved);
		assert.equal(statSync(into).mode & 0o777, 0o700);
		assert.deepEqual(filesUnder(into), ["config.json", "memory-ranges", "state.json"]);
		for (const name of ["config.json", "memory-ranges", "state.json"]) {
			assert.equal(statSync(join(into, name)).mode & 0o777, 0o600, name);
			assert.deepEqual(readFileSync(join(into, name)), readFileSync(join(dir, name)), name);
		}
		// Only the data runs (about 3 MiB) take space: the holes stayed holes.
		assert.ok(statSync(join(into, "memory-ranges")).blocks * 512 < 8 * MiB);
	});

	test("refuses a restore under another key, naming both key IDs, and leaves no folder", async () => {
		const sandbox = createSnapshotSandbox();
		const { dir } = memoryFolder();
		const store = await storeAt(sandbox.storeDir);
		const keys = await loadMemoryImageKeys(keyFile(sandbox.root, "a.key"), { env: {} });
		const other = await loadMemoryImageKeys(keyFile(sandbox.root, "b.key"), { env: {} });
		const snapshotId = newMemorySnapshotId();
		await saveMemoryImage({ store, files: filesOf(dir), keys, snapshotId, binding: BINDING, tempDir: sandbox.root });
		const into = join(sandbox.root, "restored.memory");
		const error = await refusalOf(restoreMemoryImage({ store, into, keys: other, snapshotId, binding: BINDING }));
		assert.equal(error?.code, "invalid-setting");
		assert.match(error?.message ?? "", new RegExp(`key ID ${keys.keyId}.*key ID ${other.keyId}`, "u"));
		assert.equal(existsSync(into), false);
	});

	test("refuses an image bound to another generation or disk snapshot, and leaves no folder", async () => {
		const sandbox = createSnapshotSandbox();
		const { dir } = memoryFolder();
		const store = await storeAt(sandbox.storeDir);
		const keys = await loadMemoryImageKeys(keyFile(sandbox.root, "a.key"), { env: {} });
		const snapshotId = newMemorySnapshotId();
		await saveMemoryImage({ store, files: filesOf(dir), keys, snapshotId, binding: BINDING, tempDir: sandbox.root });
		const into = join(sandbox.root, "restored.memory");
		for (const binding of [
			{ ...BINDING, generation: 4 },
			{ ...BINDING, chain: "another-chain" },
			{ ...BINDING, diskSnapshotId: "snap-ffffffffffffffffffffffffffffffff" },
		]) {
			const error = await refusalOf(restoreMemoryImage({ store, into, keys, snapshotId, binding }));
			assert.equal(error?.code, "corrupt", JSON.stringify(binding));
			assert.match(error?.message ?? "", /not the generation being restored/u);
			assert.equal(existsSync(into), false);
		}
	});

	test("refuses a chunk moved to another place in the image, or from another image, and leaves no folder", async () => {
		const sandbox = createSnapshotSandbox();
		const { dir } = memoryFolder();
		const store = await storeAt(sandbox.storeDir);
		const keys = await loadMemoryImageKeys(keyFile(sandbox.root, "a.key"), { env: {} });
		const first = newMemorySnapshotId();
		const second = newMemorySnapshotId();
		await saveMemoryImage({
			store,
			files: filesOf(dir),
			keys,
			snapshotId: first,
			binding: BINDING,
			tempDir: sandbox.root,
		});
		await saveMemoryImage({
			store,
			files: filesOf(dir),
			keys,
			snapshotId: second,
			binding: BINDING,
			tempDir: sandbox.root,
		});
		const chunk = (id: string, n: number) =>
			join(sandbox.storeDir, memoryImagePrefix(id), "chunks", String(n).padStart(6, "0"));
		// The same bytes under the same key, but under another image's name.
		writeFileSync(chunk(second, 0), readFileSync(chunk(first, 0)));
		const into = join(sandbox.root, "restored.memory");
		const moved = await refusalOf(restoreMemoryImage({ store, into, keys, snapshotId: second, binding: BINDING }));
		assert.equal(moved?.code, "corrupt");
		assert.match(moved?.message ?? "", /failed authentication/u);
		assert.equal(existsSync(into), false);
		// Two chunks of one image swapped.
		const a = chunk(first, 0);
		const b = chunk(first, 1);
		renameSync(a, `${a}.tmp`);
		renameSync(b, a);
		renameSync(`${a}.tmp`, b);
		const swapped = await refusalOf(restoreMemoryImage({ store, into, keys, snapshotId: first, binding: BINDING }));
		assert.equal(swapped?.code, "corrupt");
		assert.equal(existsSync(into), false);
	});

	test("deleting one image's prefix removes all of it and nothing of an image whose ID starts the same way", async () => {
		const sandbox = createSnapshotSandbox();
		const { dir } = memoryFolder();
		const store = await storeAt(sandbox.storeDir);
		const keys = await loadMemoryImageKeys(keyFile(sandbox.root, "a.key"), { env: {} });
		const dropped = `mem-${"a".repeat(31)}0`;
		const kept = `mem-${"a".repeat(31)}1`;
		await saveMemoryImage({
			store,
			files: filesOf(dir),
			keys,
			snapshotId: dropped,
			binding: BINDING,
			tempDir: sandbox.root,
		});
		await saveMemoryImage({
			store,
			files: filesOf(dir),
			keys,
			snapshotId: kept,
			binding: BINDING,
			tempDir: sandbox.root,
		});
		const keysOfDropped: string[] = [];
		for await (const meta of store.list(memoryImagePrefix(dropped))) keysOfDropped.push(meta.key);
		await store.deleteMany(keysOfDropped);
		assert.deepEqual(
			filesUnder(join(sandbox.storeDir, "memory")).filter((key) => !key.startsWith(`${kept}/`)),
			[],
		);
		const into = join(sandbox.root, "restored.memory");
		await restoreMemoryImage({ store, into, keys, snapshotId: kept, binding: BINDING });
		const gone = await refusalOf(
			restoreMemoryImage({ store, into: join(sandbox.root, "x"), keys, snapshotId: dropped, binding: BINDING }),
		);
		assert.equal(gone?.code, "memory-missing");
	});

	test("refuses to save over an ID that already has objects, writing nothing", async () => {
		const sandbox = createSnapshotSandbox();
		const { dir } = memoryFolder();
		const store = await storeAt(sandbox.storeDir);
		const keys = await loadMemoryImageKeys(keyFile(sandbox.root, "a.key"), { env: {} });
		const snapshotId = newMemorySnapshotId();
		await saveMemoryImage({ store, files: filesOf(dir), keys, snapshotId, binding: BINDING, tempDir: sandbox.root });
		const before = filesUnder(sandbox.storeDir);
		const error = await refusalOf(
			saveMemoryImage({ store, files: filesOf(dir), keys, snapshotId, binding: BINDING, tempDir: sandbox.root }),
		);
		assert.equal(error?.code, "invalid-setting");
		assert.match(error?.message ?? "", /already has objects/u);
		assert.deepEqual(filesUnder(sandbox.storeDir), before);
	});

	test("refuses a restore into a folder that exists", async () => {
		const sandbox = createSnapshotSandbox();
		const { dir } = memoryFolder();
		const store = await storeAt(sandbox.storeDir);
		const keys = await loadMemoryImageKeys(keyFile(sandbox.root, "a.key"), { env: {} });
		const snapshotId = newMemorySnapshotId();
		await saveMemoryImage({ store, files: filesOf(dir), keys, snapshotId, binding: BINDING, tempDir: sandbox.root });
		const into = join(sandbox.root, "exists");
		mkdirSync(into);
		const error = await refusalOf(restoreMemoryImage({ store, into, keys, snapshotId, binding: BINDING }));
		assert.equal(error?.code, "invalid-setting");
		assert.match(error?.message ?? "", /already exists/u);
		assert.deepEqual(filesUnder(into), []);
	});

	test("refuses a restore into a folder another account could swap out, making nothing", async () => {
		const sandbox = createSnapshotSandbox();
		const { dir } = memoryFolder();
		const store = await storeAt(sandbox.storeDir);
		const keys = await loadMemoryImageKeys(keyFile(sandbox.root, "a.key"), { env: {} });
		const snapshotId = newMemorySnapshotId();
		await saveMemoryImage({ store, files: filesOf(dir), keys, snapshotId, binding: BINDING, tempDir: sandbox.root });
		const shared = join(sandbox.root, "shared");
		mkdirSync(shared);
		chmodSync(shared, 0o777);
		const into = join(shared, "restored.memory");
		const error = await refusalOf(restoreMemoryImage({ store, into, keys, snapshotId, binding: BINDING }));
		assert.equal(error?.code, "state-folder-not-private");
		// On overlayfs the check finds the same mode on the layer folder behind it, and names that one.
		assert.match(error?.message ?? "", /other accounts can (write it|add entries to the overlay layer folder)/u);
		assert.equal(existsSync(into), false);
	});

	test("writes only into the folder it made: one swapped in at its path gets nothing, and the restore refuses", async () => {
		const sandbox = createSnapshotSandbox();
		const { dir } = memoryFolder();
		const saved = await storeAt(sandbox.storeDir);
		const keys = await loadMemoryImageKeys(keyFile(sandbox.root, "a.key"), { env: {} });
		const snapshotId = newMemorySnapshotId();
		await saveMemoryImage({
			store: saved,
			files: filesOf(dir),
			keys,
			snapshotId,
			binding: BINDING,
			tempDir: sandbox.root,
		});
		const into = join(sandbox.root, "restored.memory");
		const aside = join(sandbox.root, "aside");
		const decoy = join(sandbox.root, "decoy");
		mkdirSync(decoy, { mode: 0o700 });
		// Once the first file is being written, the folder is moved aside and a link to another folder takes its place.
		let swapped = false;
		const store = new Proxy(saved, {
			get(target, property) {
				if (property === "get") {
					return async (key: string, options?: { signal?: AbortSignal }) => {
						if (!swapped && key.includes("/chunks/")) {
							swapped = true;
							renameSync(into, aside);
							symlinkSync(decoy, into);
						}
						return await target.get(key, options);
					};
				}
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const error = await refusalOf(restoreMemoryImage({ store, into, keys, snapshotId, binding: BINDING }));
		assert.ok(swapped);
		assert.equal(error?.code, "io");
		assert.match(error?.message ?? "", /was replaced while the restore wrote it/u);
		assert.deepEqual(readdirSync(decoy), []);
		// The files it wrote into its own folder are gone too.
		assert.deepEqual(readdirSync(aside), []);
	});
});

describe.skipIf(memoryFilesRoot === undefined)("a memory file the helper hands over", () => {
	const refusals: readonly {
		readonly name: string;
		readonly files: (dir: string) => readonly MountHelperMemoryFile[];
		readonly why: RegExp;
	}[] = [
		{
			name: "that is not a regular file",
			files: (dir) => {
				const files = filesOf(dir);
				const fd = openSync(dir, "r");
				openFds.push(fd);
				return [files[0]!, { name: "state.json" as const, fd, bytes: 0 }, files[2]!];
			},
			why: /"state\.json" is not a regular file/u,
		},
		{
			name: "of another length than the helper's answer gives",
			files: (dir) => filesOf(dir, { "memory-ranges": 4096 }),
			why: /"memory-ranges" is \d+ bytes long, but the helper's answer says 4096/u,
		},
		{
			name: "on a file system that doesn't report which parts of a file hold data",
			files: (dir) => {
				const files = filesOf(dir);
				const fd = openSync("/proc/self/status", "r");
				openFds.push(fd);
				// A procfs file reports a length of 0, as the answer gives it here.
				return [files[0]!, files[1]!, { name: "config.json" as const, fd, bytes: 0 }];
			},
			why: /"config\.json" is on a file system \(type 0x9fa0\)/u,
		},
	];
	for (const refusal of refusals) {
		test(`is refused ${refusal.name}, before anything is stored`, async () => {
			const sandbox = createSnapshotSandbox();
			const { dir } = memoryFolder();
			const store = await storeAt(sandbox.storeDir);
			const keys = await loadMemoryImageKeys(keyFile(sandbox.root, "a.key"), { env: {} });
			const error = await refusalOf(
				saveMemoryImage({
					store,
					files: refusal.files(dir),
					keys,
					snapshotId: newMemorySnapshotId(),
					binding: BINDING,
					tempDir: sandbox.root,
				}),
			);
			assert.equal(error?.code, "io");
			assert.match(error?.message ?? "", refusal.why);
			assert.deepEqual(filesUnder(sandbox.storeDir), []);
		});
	}
});
