import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { afterAll, beforeAll, describe, test } from "vitest";
import { dataObjectKey } from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	ensureSnapshotBase,
	forkSnapshot,
	initSnapshotWorktree,
	listSnapshotGenerations,
	prepareSnapshotBase,
	restoreSnapshot,
	rollbackSnapshot,
	type SnapshotMountController,
	saveSnapshot,
	snapshotStatus,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

/**
 * A snapshot store saved by the real code, then rewritten the way a writer with access to the storage
 * prefix (or a damaged object) could. Machine B opens it. Every failure must be a classified snapshot
 * error, files outside machine B's snapshot folders must not change, and claimed sizes must not make
 * a wake allocate, create or hash more than the configured limits allow.
 *
 * Runs are reproducible: set ATOMIC_SNAPSHOT_FUZZ_SEED and ATOMIC_SNAPSHOT_FUZZ_RUNS to replay or widen them.
 */

const SEED = Number(process.env.ATOMIC_SNAPSHOT_FUZZ_SEED ?? 20261205);
const RUNS = Number(process.env.ATOMIC_SNAPSHOT_FUZZ_RUNS ?? 40);
const MIB = 1024 * 1024;
const IMAGE = 32 * MIB;
const BLOCK = 4096;

type Json = any;
const sha = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

function mockMountController(): SnapshotMountController {
	const mounted = new Map<string, string>();
	return {
		async createImage({ imagePath, sizeBytes }) {
			const fd = openSync(imagePath, "w");
			try {
				writeSync(fd, Buffer.alloc(BLOCK, 0x11), 0, BLOCK, 0);
				writeSync(fd, Buffer.from("END!"), 0, 4, sizeBytes - 4);
			} finally {
				closeSync(fd);
			}
		},
		async mount({ imagePath, mountPoint }) {
			mkdirSync(mountPoint, { recursive: true });
			mounted.set(mountPoint, imagePath);
		},
		async unmount({ mountPoint }) {
			mounted.delete(mountPoint);
		},
		async checkpoint({ imagePath }) {
			const clonePath = `${imagePath}.checkpoint.${process.hrtime.bigint()}`;
			copyFileSync(imagePath, clonePath);
			const fd = openSync(clonePath, "r");
			return { fd, handle: { fd, clonePath } };
		},
		async release({ handle }) {
			const h = handle as { fd: number; clonePath: string };
			try {
				closeSync(h.fd);
			} catch {}
			rmSync(h.clonePath, { force: true });
		},
		async isMounted(mountPoint) {
			return mounted.has(mountPoint);
		},
	};
}

function writeBlock(path: string, offset: number, byte: number, length = BLOCK): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, Buffer.alloc(length, byte), 0, length, offset);
	} finally {
		closeSync(fd);
	}
}

function machineOptions(dir: string, storeDir: string, overrides: Record<string, unknown> = {}) {
	return {
		enabled: true,
		storage: pathToFileURL(storeDir).toString(),
		imageSizeBytes: IMAGE,
		compression: "zstd" as const,
		mountController: mockMountController(),
		baseCacheDir: join(dir, "bases"),
		imageDir: join(dir, "images"),
		...overrides,
	};
}

interface Template {
	readonly root: string;
	readonly store: string;
	readonly warmBases: string;
	readonly baseId: string;
	readonly gen1: string;
	readonly gen2: string;
	readonly images: ReadonlySet<string>;
}
let template: Template;
const caseRoots: string[] = [];

beforeAll(async () => {
	const root = mkdtempSync(join(tmpdir(), "snap-hostile-tpl-"));
	const store = join(root, "store");
	mkdirSync(store, { recursive: true });
	mkdirSync(join(root, "a", "agent"), { recursive: true });
	const a = machineOptions(join(root, "a"), store);
	const common = { snapshots: a, agentDir: join(root, "a", "agent"), env: {} };
	const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...common });
	const init = await initSnapshotWorktree({
		cwd: join(root, "a", "mnt"),
		baseId: prepared.base.baseId,
		chain: "c1",
		...common,
	});
	writeBlock(init.imagePath, BLOCK * 4, 0xaa);
	writeBlock(init.imagePath, 9 * MIB, 0xbb, 2 * BLOCK);
	const first = await saveSnapshot({ cwd: join(root, "a", "mnt"), chain: "c1", ...common });
	assert.ok(first.saved, first.saved ? "" : first.error.message);
	const gen1Image = sha(readFileSync(init.imagePath));
	writeBlock(init.imagePath, 20 * MIB, 0xcc, 3 * BLOCK);
	writeBlock(init.imagePath, BLOCK * 4, 0xdd);
	const second = await saveSnapshot({ cwd: join(root, "a", "mnt"), chain: "c1", ...common });
	assert.ok(second.saved, second.saved ? "" : second.error.message);
	const gen2Image = sha(readFileSync(init.imagePath));
	const warm = join(root, "warm");
	mkdirSync(join(warm, "agent"), { recursive: true });
	const warmed = await restoreSnapshot({
		cwd: join(warm, "mnt"),
		chain: "c1",
		snapshots: machineOptions(warm, store),
		agentDir: join(warm, "agent"),
		env: {},
	});
	assert.equal(warmed.status, "restored");
	template = {
		root,
		store,
		warmBases: join(warm, "bases"),
		baseId: prepared.base.baseId,
		gen1: first.snapshotId,
		gen2: second.snapshotId,
		images: new Set([gen1Image, gen2Image]),
	};
}, 120_000);

afterAll(() => {
	for (const dir of caseRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
	if (template) rmSync(template.root, { recursive: true, force: true });
});

/** A fresh copy of the saved store plus machine B, with user files beside B's snapshot folders. */
class HostileCase {
	readonly root = mkdtempSync(join(tmpdir(), "snap-hostile-"));
	readonly store = join(this.root, "store");
	readonly b = join(this.root, "b");
	readonly manifests = new Map<string, Json>();
	head: Json;
	readonly bases = new Map<string, Json>();

	constructor(options: { readonly warmCache?: boolean } = {}) {
		caseRoots.push(this.root);
		cpSync(template.store, this.store, { recursive: true });
		mkdirSync(join(this.b, "agent"), { recursive: true });
		mkdirSync(join(this.b, "precious"), { recursive: true });
		writeFileSync(join(this.b, "precious", "other-worktree.img"), "another worktree's disk image");
		writeFileSync(join(this.b, "precious", "other-worktree.stamp.json"), "{}");
		mkdirSync(join(this.root, "precious"), { recursive: true });
		writeFileSync(join(this.root, "precious", "other.img"), "user data");
		if (options.warmCache) cpSync(template.warmBases, join(this.b, "bases"), { recursive: true });
		for (const id of [template.gen1, template.gen2]) {
			this.manifests.set(id, JSON.parse(readFileSync(join(this.store, "manifests", `${id}.json`), "utf8")));
		}
		this.head = JSON.parse(readFileSync(join(this.store, "heads", "c1.json"), "utf8"));
		this.bases.set(
			template.baseId,
			JSON.parse(readFileSync(join(this.store, "bases", `${template.baseId}.json`), "utf8")),
		);
	}

	get gen1(): Json {
		return this.manifests.get(template.gen1);
	}
	get gen2(): Json {
		return this.manifests.get(template.gen2);
	}

	/** Stores an object under its content key and returns that key and digest. */
	putData(bytes: Uint8Array): { readonly key: string; readonly sha256: string } {
		const digest = sha(bytes);
		const key = dataObjectKey(digest);
		mkdirSync(join(this.store, "data", "sha256", digest.slice(0, 2)), { recursive: true });
		writeFileSync(join(this.store, key), bytes);
		return { key, sha256: digest };
	}

	/** Writes every rewritten record back, updating the head's and history's manifest hashes like a careful writer. */
	commit(): void {
		const gen1Bytes = JSON.stringify(this.gen1);
		writeFileSync(join(this.store, "manifests", `${template.gen1}.json`), gen1Bytes);
		if (Array.isArray(this.gen2?.history)) {
			for (const record of this.gen2.history) {
				if (record?.snapshotId === template.gen1) record.manifestSha256 = sha(gen1Bytes);
			}
		}
		const gen2Bytes = JSON.stringify(this.gen2);
		writeFileSync(join(this.store, "manifests", `${template.gen2}.json`), gen2Bytes);
		if (this.head?.snapshotId === template.gen2) this.head.manifestSha256 = sha(gen2Bytes);
		writeFileSync(join(this.store, "heads", "c1.json"), JSON.stringify(this.head));
		for (const [id, record] of this.bases)
			writeFileSync(join(this.store, "bases", `${id}.json`), JSON.stringify(record));
	}

	options(overrides: Record<string, unknown> = {}) {
		return {
			cwd: join(this.b, "mnt"),
			chain: "c1",
			snapshots: machineOptions(this.b, this.store, overrides),
			agentDir: join(this.b, "agent"),
			env: {},
		};
	}

	/** Size and modification time of every file outside the store and machine B's snapshot folders. */
	outsideFiles(): Map<string, string> {
		const managed = new Set([
			"store",
			join("b", "bases"),
			join("b", "images"),
			join("b", "agent"),
			join("b", "mnt"),
			join("b", "mnt-fork"),
		]);
		const out = new Map<string, string>();
		const walk = (dir: string): void => {
			for (const name of readdirSync(dir)) {
				const path = join(dir, name);
				const rel = relative(this.root, path);
				if (managed.has(rel)) continue;
				const st = lstatSync(path);
				out.set(rel, st.isDirectory() ? "dir" : `${st.size}:${st.mtimeMs}`);
				if (st.isDirectory() && !st.isSymbolicLink()) walk(path);
			}
		};
		walk(this.root);
		return out;
	}
}

type Operation = "restore" | "rollback" | "fork" | "list" | "status";

async function runOperation(c: HostileCase, op: Operation, overrides: Record<string, unknown> = {}): Promise<unknown> {
	const options = c.options(overrides);
	switch (op) {
		case "restore":
			return restoreSnapshot(options);
		case "rollback":
			return rollbackSnapshot({ ...options, to: 1 });
		case "fork":
			return forkSnapshot({
				...options,
				cwd: join(c.b, "mnt-fork"),
				fromSnapshots: options.snapshots,
				fromChain: "c1",
				chain: "c1-fork",
				generation: 1,
			});
		case "list":
			return listSnapshotGenerations(options);
		default:
			return snapshotStatus({ cwd: options.cwd, snapshots: options.snapshots, agentDir: options.agentDir, env: {} });
	}
}

/** The error a call ended with: thrown, or reported inside a conversation-only restore result. */
async function outcomeOf(promise: Promise<unknown>): Promise<{ readonly value?: Json; readonly error?: unknown }> {
	try {
		const value = (await promise) as Json;
		if (value?.status === "conversation-only" && value.error !== undefined) return { value, error: value.error };
		return { value };
	} catch (error) {
		return { error };
	}
}

const RAW_ERRORS = new Set(["TypeError", "RangeError", "SyntaxError", "ReferenceError"]);

/** Why `error` is not a classified snapshot error, or undefined when it is one. */
function unclassified(error: unknown): string | undefined {
	if (!(error instanceof SnapshotError)) return `raw ${error instanceof Error ? error.name : typeof error}`;
	const cause = (error as { cause?: unknown }).cause;
	if (cause instanceof Error && RAW_ERRORS.has(cause.name)) return `snapshot error wrapping a ${cause.name}`;
	if (/ENAMETOOLONG|ENOENT|EISDIR|ENOTDIR/u.test(error.message))
		return "file system error text instead of a classified error";
	return undefined;
}

function assertCorruptNamingRecord(error: unknown, label: string): void {
	assert.ok(error instanceof SnapshotError, `${label}: expected a snapshot error, got ${String(error)}`);
	assert.equal(error.code, "corrupt", `${label}: ${error.message}`);
	assert.match(error.message, /c1|snap-|base-/u, `${label}: the error should name the chain, snapshot or base`);
}

describe("hostile stored snapshot records on a fresh machine", () => {
	const typeConfusion: readonly {
		readonly name: string;
		readonly op: Operation;
		readonly rewrite: (c: HostileCase) => void;
	}[] = [
		{
			name: "a chunk without its data key",
			op: "fork",
			rewrite: (c) => {
				delete c.gen1.diff.chunks[1].dataKey;
			},
		},
		{
			name: "a chunk data key that is an object",
			op: "fork",
			rewrite: (c) => {
				c.gen1.diff.chunks[0].dataKey = { offset: -1, length: 4097 };
			},
		},
		{
			name: "a history record without a snapshot id",
			op: "fork",
			rewrite: (c) => {
				delete c.gen2.history[0].snapshotId;
			},
		},
		{
			name: "a head whose snapshot id is null",
			op: "list",
			rewrite: (c) => {
				c.head.snapshotId = null;
			},
		},
		{
			name: "a history that is a string",
			op: "list",
			rewrite: (c) => {
				c.gen2.history = "0".repeat(64);
			},
		},
		{
			name: "a head whose snapshot id is 70,000 characters",
			op: "list",
			rewrite: (c) => {
				c.head.snapshotId = "a".repeat(70_000);
			},
		},
	];

	for (const scenario of typeConfusion) {
		test(`${scenario.name} fails as one corrupt error naming the record (${scenario.op})`, async () => {
			const c = new HostileCase({ warmCache: true });
			scenario.rewrite(c);
			c.commit();
			const before = c.outsideFiles();
			const { error } = await outcomeOf(runOperation(c, scenario.op));
			assertCorruptNamingRecord(error, scenario.name);
			assert.deepEqual(c.outsideFiles(), before, "files outside the snapshot folders changed");
		});
	}

	test("a stored base digest that is a relative path never touches a file outside the base cache", async () => {
		const c = new HostileCase();
		for (const manifest of [c.gen1, c.gen2]) manifest.base.rawSha256 = "../precious/other-worktree";
		c.commit();
		const before = c.outsideFiles();
		const { error } = await outcomeOf(runOperation(c, "restore"));
		assertCorruptNamingRecord(error, "manifest base digest");
		assert.deepEqual(c.outsideFiles(), before, "files outside the snapshot folders changed");
	});

	test("a prepared base record with a relative digest never touches a file outside the base cache", async () => {
		const c = new HostileCase();
		const record = c.bases.get(template.baseId);
		record.rawSha256 = "../precious/other-worktree";
		c.commit();
		const before = c.outsideFiles();
		const common = {
			baseId: template.baseId,
			snapshots: c.options().snapshots,
			agentDir: join(c.b, "agent"),
			env: {},
		};
		const init = await outcomeOf(initSnapshotWorktree({ ...common, cwd: join(c.b, "mnt") }));
		assertCorruptNamingRecord(init.error, "base record during init");
		const ensure = await outcomeOf(ensureSnapshotBase(common));
		assertCorruptNamingRecord(ensure.error, "base record during ensure");
		assert.deepEqual(c.outsideFiles(), before, "files outside the snapshot folders changed");
	});

	test("a prepared base record whose object key is outside the data objects is refused", async () => {
		const c = new HostileCase();
		const record = c.bases.get(template.baseId);
		record.compactKey = "heads/c1.json";
		c.commit();
		const common = {
			baseId: template.baseId,
			snapshots: c.options().snapshots,
			agentDir: join(c.b, "agent"),
			env: {},
		};
		const ensure = await outcomeOf(ensureSnapshotBase(common));
		assertCorruptNamingRecord(ensure.error, "base record object key");
	});

	test("seeded rewrites of manifests and the head end in a restored legitimate image or a classified error", async () => {
		const failures: string[] = [];
		for (let run = 0; run < RUNS; run += 1) {
			const rng = seededRng(SEED + run);
			const c = new HostileCase({ warmCache: rng() < 0.5 });
			const changes = Array.from({ length: 1 + Math.floor(rng() * 3) }, () => rewriteRandomly(rng, c));
			const fixHashes = rng() < 0.85;
			if (fixHashes) c.commit();
			else writeFileSync(join(c.store, "manifests", `${template.gen2}.json`), JSON.stringify(c.gen2));
			const before = c.outsideFiles();
			const op = pickFrom(rng, ["restore", "restore", "rollback", "fork", "list", "status"] as const);
			const { value, error } = await outcomeOf(runOperation(c, op));
			const label = `run ${run} ${op} [${changes.join("; ")}]`;
			if (error !== undefined) {
				const why = unclassified(error);
				if (why) failures.push(`${label}: ${why}: ${String((error as Error)?.message).slice(0, 100)}`);
			} else if (!fixHashes && value?.status === "restored") {
				const image = readFileSync(value.imagePath);
				if (!template.images.has(sha(image))) failures.push(`${label}: restored an image no generation saved`);
			}
			const after = c.outsideFiles();
			for (const [path, stamp] of before) {
				if (after.get(path) !== stamp) failures.push(`${label}: changed ${path}`);
			}
			for (const path of after.keys()) {
				if (!before.has(path)) failures.push(`${label}: created ${path}`);
			}
		}
		assert.deepEqual(failures, [], `seed ${SEED}`);
	}, 300_000);
});

describe("claimed sizes on a fresh machine", () => {
	test("a snapshot larger than snapshots.maxDiffBytes is refused with the setting named", async () => {
		const c = new HostileCase({ warmCache: true });
		const { value, error } = await outcomeOf(runOperation(c, "restore", { maxDiffBytes: BLOCK }));
		assert.ok(error instanceof SnapshotError, `restore returned ${value?.status}`);
		assert.match(error.message, /maxDiffBytes/u);
		assert.equal(existsSync(join(c.b, "mnt")), false, "the worktree was mounted");
	});

	test("a manifest whose image size differs from its base's is refused as corrupt before an image is created", async () => {
		const c = new HostileCase({ warmCache: true });
		c.gen2.imageBytes = 64 * 1024 * MIB;
		c.commit();
		const { value, error } = await outcomeOf(runOperation(c, "restore"));
		assert.ok(error instanceof SnapshotError, `restore returned ${value?.status}`);
		assertCorruptNamingRecord(error, "image size differs from the base");
		assert.equal(existsSync(join(c.b, "mnt")), false, "the worktree was mounted");
		assert.deepEqual(imageFiles(join(c.b, "images")), [], "an image was created");
	});

	test("a manifest claiming more than 1 TiB is refused as corrupt even when its base agrees", async () => {
		const c = new HostileCase({ warmCache: true });
		c.gen2.imageBytes = 2 ** 40 + BLOCK;
		c.gen2.base.imageBytes = 2 ** 40 + BLOCK;
		c.commit();
		const { value, error } = await outcomeOf(runOperation(c, "restore"));
		assert.ok(error instanceof SnapshotError, `restore returned ${value?.status}`);
		assertCorruptNamingRecord(error, "image over 1 TiB");
		assert.equal(existsSync(join(c.b, "mnt")), false, "the worktree was mounted");
		assert.deepEqual(imageFiles(join(c.b, "images")), [], "an image was created");
	});

	test("a base object declaring a huge image fails fast on a cold cache", async () => {
		const c = new HostileCase();
		const raw = Buffer.alloc(BLOCK, 0);
		raw.write("BDIFFv1\0", 0, "latin1");
		raw.writeBigUInt64LE(2n ** 34n, 8);
		const stored = zstdCompressSync(raw);
		const object = c.putData(stored);
		for (const base of [c.gen1.base, c.gen2.base, c.bases.get(template.baseId)]) {
			Object.assign(base, {
				compactKey: object.key,
				compactSha256: object.sha256,
				compactBytes: stored.byteLength,
				compactEncoding: "bdiff+zstd",
				compactRawSha256: sha(raw),
				compactRawBytes: raw.byteLength,
			});
		}
		c.gen1.blobs = [...new Set([object.key, ...c.gen1.diff.chunks.map((chunk: Json) => chunk.dataKey)])].sort();
		c.gen2.blobs = [...new Set([object.key, ...c.gen2.diff.chunks.map((chunk: Json) => chunk.dataKey)])].sort();
		c.commit();
		const started = performance.now();
		const { error } = await outcomeOf(runOperation(c, "restore"));
		const seconds = (performance.now() - started) / 1000;
		assert.ok(error instanceof SnapshotError, "restore accepted a base that declares a 16 GiB image");
		assert.ok(seconds < 5, `restore took ${seconds.toFixed(1)} s before refusing the base`);
		assert.deepEqual(cachedFiles(join(c.b, "bases")), [], "a base image was left in the cache");
	}, 60_000);

	test.skipIf(!canMeasurePeakMemory())(
		"a manifest far larger than any saved snapshot is refused without reading it into memory",
		async () => {
			const c = new HostileCase({ warmCache: true });
			c.gen2.attestation = "x".repeat(192 * MIB);
			c.commit();
			c.gen2.attestation = undefined;
			const rssBefore = residentBytes("VmRSS");
			writeFileSync("/proc/self/clear_refs", "5");
			const { value, error } = await outcomeOf(runOperation(c, "restore"));
			const growth = residentBytes("VmHWM") - rssBefore;
			assert.ok(error instanceof SnapshotError, `restore returned ${value?.status}`);
			assert.ok(growth < 64 * MIB, `peak memory grew by ${Math.round(growth / MIB)} MiB reading one manifest`);
		},
		120_000,
	);

	test.skipIf(!canMeasurePeakMemory())(
		"restoring large chunks never holds a whole chunk in memory",
		async () => {
			const c = new HostileCase({ warmCache: true });
			const chunkSize = IMAGE / 2;
			const zeros = zstdCompressSync(Buffer.alloc(chunkSize, 0));
			const object = c.putData(zeros);
			const zeroDigest = sha(Buffer.alloc(chunkSize, 0));
			const chunks = [0, 1].map((bucket) => ({
				bucket,
				ranges: [{ offset: bucket * chunkSize, length: chunkSize }],
				dataKey: object.key,
				dataSha256: object.sha256,
				dataBytes: zeros.byteLength,
				encoding: "zstd",
				rawSha256: zeroDigest,
				rawBytes: chunkSize,
			}));
			Object.assign(c.gen2, { imageBytes: 2 * chunkSize, history: c.gen2.history });
			Object.assign(c.gen2.diff, {
				chunkSizeBytes: chunkSize,
				chunks,
				rangeCount: 2,
				diffDataBytes: 2 * chunkSize,
				storedBytes: 2 * zeros.byteLength,
			});
			delete c.gen2.diff.targetRawSha256;
			c.gen2.blobs = [...new Set([c.gen2.base.compactKey, object.key])].sort();
			c.commit();
			const rssBefore = residentBytes("VmRSS");
			writeFileSync("/proc/self/clear_refs", "5");
			const { value, error } = await outcomeOf(runOperation(c, "restore"));
			const growth = residentBytes("VmHWM") - rssBefore;
			if (error !== undefined) {
				assert.equal(unclassified(error), undefined, String(error));
				return;
			}
			assert.equal(value.status, "restored");
			assert.ok(
				growth < chunkSize,
				`peak memory grew by ${Math.round(growth / MIB)} MiB for ${chunkSize / MIB} MiB chunks`,
			);
		},
		120_000,
	);
});

/** Disk image files anywhere under a folder. */
function imageFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) =>
		/\.(img|vhdx|sparseimage)$/u.test(name),
	);
}

/** Files kept in a cache folder, skipping hidden scratch files and folders. */
function cachedFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const files: string[] = [];
	for (const name of readdirSync(dir)) {
		if (name.startsWith(".")) continue;
		const path = join(dir, name);
		if (lstatSync(path).isDirectory()) files.push(...cachedFiles(path));
		else files.push(path);
	}
	return files;
}

/** Linux lets a process reset its own peak resident size, which makes the peak of one call measurable. */
function canMeasurePeakMemory(): boolean {
	if (process.platform !== "linux") return false;
	try {
		writeFileSync("/proc/self/clear_refs", "5");
		return true;
	} catch {
		return false;
	}
}

function residentBytes(field: "VmRSS" | "VmHWM"): number {
	const match = new RegExp(`${field}:\\s+(\\d+) kB`, "u").exec(readFileSync("/proc/self/status", "utf8"));
	return Number(match?.[1] ?? 0) * 1024;
}

type Rng = () => number;
function seededRng(seed: number): Rng {
	let state = seed | 0;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const pickFrom = <T>(rng: Rng, items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;

const HOSTILE_VALUES: readonly unknown[] = [
	null,
	true,
	[],
	{},
	"",
	"..",
	"../precious/other",
	"../../precious/other",
	"/etc/passwd",
	"data/sha256/../../heads/c1.json",
	"heads/c1.json",
	"%2e%2e/precious/other",
	"a".repeat(70_000),
	"\u0000",
	"0".repeat(64),
	"F".repeat(64),
	"__proto__",
	"C:\\Windows\\x",
	"\\\\server\\share\\x",
	-1,
	0,
	0.5,
	4095,
	4097,
	8 * MIB + BLOCK,
	IMAGE + BLOCK,
	2 ** 32,
	2 ** 40,
	2 ** 53 + 2,
	1e300,
	{ offset: -1, length: 4097 },
];

function recordPaths(
	node: Json,
	prefix: (string | number)[] = [],
	out: (string | number)[][] = [],
): (string | number)[][] {
	if (node !== null && typeof node === "object") {
		for (const key of Array.isArray(node) ? node.keys() : Object.keys(node)) {
			const path = [...prefix, key];
			out.push(path);
			recordPaths(node[key as never], path, out);
		}
	}
	return out;
}

function parentOf(root: Json, path: readonly (string | number)[]): Json {
	let node = root;
	for (const key of path.slice(0, -1)) node = node?.[key];
	return node;
}

/** Applies one random rewrite to a manifest, the head, or a chunk list, and describes it in plain words. */
function rewriteRandomly(rng: Rng, c: HostileCase): string {
	const target = pickFrom(rng, ["gen1", "gen2", "gen2", "head", "chunks"] as const);
	if (target === "chunks") {
		const manifest = pickFrom(rng, [c.gen1, c.gen2]);
		const chunks: Json[] = Array.isArray(manifest?.diff?.chunks) ? manifest.diff.chunks : [];
		const chunk = chunks.length > 0 ? pickFrom(rng, chunks) : undefined;
		if (!chunk || typeof chunk !== "object" || !Array.isArray(chunk.ranges) || typeof chunk.ranges[0] !== "object")
			return "no chunk to change";
		const op = pickFrom(rng, [
			"reverse",
			"duplicate",
			"drop",
			"bucket",
			"shift",
			"grow",
			"overlap",
			"rawBytes",
		] as const);
		if (op === "reverse") chunks.reverse();
		if (op === "duplicate") chunks.push(JSON.parse(JSON.stringify(chunk)));
		if (op === "drop") chunks.splice(chunks.indexOf(chunk), 1);
		if (op === "bucket") chunk.bucket = pickFrom(rng, [chunk.bucket + 1, chunk.bucket - 1, 1000, 2 ** 40, -1, 0.5]);
		if (op === "shift") chunk.ranges[0].offset += pickFrom(rng, [1, -1, BLOCK, -BLOCK, IMAGE, 8 * MIB]);
		if (op === "grow") {
			const delta = pickFrom(rng, [1, BLOCK, IMAGE, 8 * MIB]);
			chunk.ranges[0].length += delta;
			if (rng() < 0.5) chunk.rawBytes += delta;
		}
		if (op === "overlap") chunk.ranges.push({ ...chunk.ranges[chunk.ranges.length - 1] });
		if (op === "rawBytes") chunk.rawBytes = pickFrom(rng, [0, -1, 2 ** 53 + 2, IMAGE + BLOCK]);
		return `chunk ${op}`;
	}
	const record = target === "head" ? c.head : target === "gen1" ? c.gen1 : c.gen2;
	const paths = recordPaths(record);
	if (paths.length === 0) return "nothing to change";
	const path = pickFrom(rng, paths);
	const parent = parentOf(record, path);
	if (parent === null || typeof parent !== "object") return "nothing to change";
	const key = path[path.length - 1]!;
	if (rng() < 0.2) {
		if (Array.isArray(parent)) parent.splice(Number(key), 1);
		else delete parent[key];
		return `${target} delete ${JSON.stringify(path)}`;
	}
	const value = pickFrom(rng, HOSTILE_VALUES);
	parent[key] = value;
	return `${target} set ${JSON.stringify(path)} to ${JSON.stringify(value)?.slice(0, 30)}`;
}
