/**
 * What the host base commands report and refuse beyond the paths `snapshot-host-base.test.ts` covers: the mount
 * helper and storage they need, what a checkpoint, publish and detach report, the base record a publish writes, and
 * where `fetchSnapshotBase` refuses to place a base.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	statfsSync,
	statSync,
	symlinkSync,
	truncateSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	LocalSnapshotObjectStore,
	openSnapshotObjectStore,
	registerSnapshotObjectStoreProvider,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	checkpointSnapshotBase,
	detachSnapshotImage,
	fetchSnapshotBase,
	isSnapshotError,
	loadBaseRefFromStore,
	platformImageFormat,
	publishSnapshotBaseFromDescriptor,
	publishSnapshotBaseFromHandle,
	type SnapshotError,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	IMAGE_BYTES,
	prepareTestBase,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";
import { startStandInMountHelper } from "../helpers/stand-in-mount-helper.js";

/**
 * What happens at the file system boundary of a fetch, set by a test for one call: another program making or
 * replacing a file at that moment, or the owner a folder or an opened file reports.
 */
const io = vi.hoisted(() => ({
	/** Fails the `link` that places a file at `to` with this error code. */
	linkFails: undefined as { readonly to: string; readonly code: string } | undefined,
	/** Runs right before the `lstat` of `path`. */
	beforeLstat: undefined as { readonly path: string; readonly run: () => void } | undefined,
	/** What `lstat` reports for `path` in place of what is there: another owner, or another device. */
	lstatReports: undefined as { readonly path: string; readonly uid?: number; readonly dev?: number } | undefined,
	/** Runs right before the `open` of a path `matches` accepts. */
	beforeOpen: undefined as
		| { readonly matches: (path: string) => boolean; readonly run: (path: string) => void }
		| undefined,
	/** The owner a file opened at `path` reports. */
	openedOwner: undefined as { readonly path: string; readonly uid: number } | undefined,
	/** Runs right after a `copyFile` to a path `matches` accepts. */
	afterCopy: undefined as
		| { readonly matches: (path: string) => boolean; readonly run: (path: string) => void }
		| undefined,
}));
vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		link: (async (from: string, to: string) => {
			const failing = io.linkFails;
			if (failing !== undefined && String(to) === failing.to) {
				io.linkFails = undefined;
				throw Object.assign(new Error(`${failing.code}: link refused`), { code: failing.code, syscall: "link" });
			}
			return fs.link(from, to);
		}) as typeof fs.link,
		lstat: (async (path: string, options?: unknown) => {
			const before = io.beforeLstat;
			if (before !== undefined && String(path) === before.path) {
				io.beforeLstat = undefined;
				before.run();
			}
			const st = await fs.lstat(path, options as never);
			const reports = io.lstatReports;
			if (reports === undefined || String(path) !== reports.path) return st;
			const asBigInt = (options as { readonly bigint?: boolean } | undefined)?.bigint === true;
			const value = (n: number): bigint | number => (asBigInt ? BigInt(n) : n);
			return Object.assign(st, {
				...(reports.uid !== undefined ? { uid: value(reports.uid) } : {}),
				...(reports.dev !== undefined ? { dev: value(reports.dev) } : {}),
			});
		}) as typeof fs.lstat,
		open: (async (path: string, flags?: number, mode?: number) => {
			const before = io.beforeOpen;
			if (before?.matches(String(path))) {
				io.beforeOpen = undefined;
				before.run(String(path));
			}
			const handle = await fs.open(path, flags, mode);
			const owner = io.openedOwner;
			if (owner === undefined || String(path) !== owner.path) return handle;
			const stat = handle.stat.bind(handle);
			return Object.assign(handle, {
				stat: async (options?: unknown) => {
					const asBigInt = (options as { readonly bigint?: boolean } | undefined)?.bigint === true;
					return Object.assign(await stat(options as never), {
						uid: asBigInt ? BigInt(owner.uid) : owner.uid,
					});
				},
			});
		}) as typeof fs.open,
		copyFile: (async (from: string, to: string, mode?: number) => {
			await fs.copyFile(from, to, mode);
			const after = io.afterCopy;
			if (after?.matches(String(to))) {
				io.afterCopy = undefined;
				after.run(String(to));
			}
		}) as typeof fs.copyFile,
	};
});

const stores: SnapshotObjectStore[] = [];
const servers: Server[] = [];
const fds: number[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const hook of Object.keys(io) as (keyof typeof io)[]) io[hook] = undefined;
	vi.restoreAllMocks();
	while (cleanups.length > 0) await cleanups.pop()!();
	while (stores.length > 0) await stores.pop()!.close();
	while (servers.length > 0) {
		const server = servers.pop()!;
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	while (fds.length > 0) {
		try {
			closeSync(fds.pop()!);
		} catch {}
	}
	removeSnapshotSandboxes();
});

const runsAsRoot = typeof process.getuid === "function" && process.getuid() === 0;

/** As `snapshot-host-base.test.ts`: whether a fetched base may be placed under this machine's temporary folder. */
function fetchPlacesUnderTmpdir(): boolean {
	if (process.platform !== "linux") return false;
	const placeable = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994]);
	for (let folder = realpathSync(tmpdir()); ; folder = dirname(folder)) {
		if (!placeable.has(statfsSync(folder).type)) return false;
		if (dirname(folder) === folder) return true;
	}
}
const canPlaceFetchedBase = fetchPlacesUnderTmpdir();

/** The descriptors this process holds open, on Linux. */
function openDescriptors(): number {
	return readdirSync("/proc/self/fd").length;
}

async function refusal(run: () => Promise<unknown>): Promise<SnapshotError> {
	try {
		await run();
	} catch (error) {
		assert.ok(isSnapshotError(error), String(error));
		return error;
	}
	assert.fail("expected a refusal");
}

/** The parts of a refusal a caller acts on. */
function parts(error: SnapshotError): { code: string; retryable: boolean; message: string } {
	return { code: error.code, retryable: error.retryable, message: error.message };
}

/** A sparse 16 MiB image with three written blocks, as a builder's checkpoint clone would be. */
function writeBuilderImage(sandbox: SnapshotSandbox, name = "clone.img"): string {
	mkdirSync(sandbox.imageDir, { recursive: true });
	const path = join(sandbox.imageDir, name);
	writeFileSync(path, "");
	truncateSync(path, IMAGE_BYTES);
	writeImageBlock(path, 0, 0x11);
	writeImageBlock(path, 37 * BLOCK, 0x22);
	writeImageBlock(path, IMAGE_BYTES - BLOCK, 0x33);
	return path;
}

async function published(
	sandbox: SnapshotSandbox,
	options: {
		readonly format?: "xfs-raw" | "vhdx-ntfs" | "apfs-sparseimage";
		readonly name?: string;
		readonly fill?: number;
	} = {},
) {
	const store = await openSnapshotObjectStore({ url: sandbox.storeUrl, cacheMaxBytes: 0 });
	stores.push(store);
	const image = writeBuilderImage(sandbox, options.name);
	if (options.fill !== undefined) writeImageBlock(image, 5 * BLOCK, options.fill);
	const fd = openSync(image, "r");
	fds.push(fd);
	const { base } = await publishSnapshotBaseFromDescriptor(store, {
		fd,
		tempDir: join(sandbox.root, "tmp"),
		compression: "zstd",
		format: options.format ?? platformImageFormat(),
	});
	return { base, store };
}

/** Rewrites fields of the stored record `bases/<baseId>.json`, as a damaged or foreign record would read. */
function rewriteBaseRecord(sandbox: SnapshotSandbox, baseId: string, fields: Record<string, unknown>): void {
	const path = join(sandbox.storeDir, "bases", `${baseId}.json`);
	writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...fields }));
}

const settings = (sandbox: SnapshotSandbox) => ({
	snapshots: { storage: sandbox.storeUrl, baseCacheDir: sandbox.baseCacheDir },
	agentDir: sandbox.agentDir,
	env: {},
});

/** A stand-in mount helper that answers each request with what `respond` gives, and keeps every request. */
async function startHelper(
	sandbox: SnapshotSandbox,
	respond: (request: Record<string, unknown>) => object,
): Promise<{ readonly socketPath: string; readonly requests: Record<string, unknown>[] }> {
	const socketPath = join(sandbox.root, "helper.sock");
	const requests: Record<string, unknown>[] = [];
	const server = createServer((socket) => {
		let raw = "";
		socket.on("data", (chunk) => {
			raw += chunk.toString("utf8");
			const newline = raw.indexOf("\n");
			if (newline < 0) return;
			const request = JSON.parse(raw.slice(0, newline)) as Record<string, unknown>;
			requests.push(request);
			socket.end(`${JSON.stringify(respond(request))}\n`);
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
	return { socketPath, requests };
}

/**
 * Has file storage hold the first `method` call on a key `matches` accepts until the test releases it, so the test can
 * act while a fetch or publish waits on that read or write.
 */
function holdStorage(method: "getToFile" | "putIfAbsent", matches: (key: string) => boolean) {
	const reached = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let held = false;
	const unregister = registerSnapshotObjectStoreProvider("file", (parsed) => {
		if (parsed.storageType !== "local") throw new Error(`expected file storage, got ${parsed.storageType}`);
		const store = new LocalSnapshotObjectStore(parsed.rootDir, parsed.canonicalUrl);
		return new Proxy(store, {
			get(target, property) {
				const value: unknown = Reflect.get(target, property, target);
				if (typeof value !== "function") return value;
				if (property !== method) return value.bind(target);
				return async (key: string, ...rest: unknown[]) => {
					if (!held && matches(key)) {
						held = true;
						reached.resolve();
						await released.promise;
					}
					return value.call(target, key, ...rest);
				};
			},
		});
	});
	cleanups.push(() => {
		released.resolve();
		unregister();
	});
	return { reached: reached.promise, release: () => released.resolve() };
}

const NEEDS_HELPER =
	"This needs the host's mount helper. Pass --mount-helper <socket> or set snapshots.mountHelper (ATOMIC_SNAPSHOTS_MOUNT_HELPER).";

describe.skipIf(process.platform === "win32")("what the host commands need", () => {
	test("a command that talks to the mount helper refuses without one and says how to name it", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const error = await refusal(() =>
			checkpointSnapshotBase({ imagePath: join(sandbox.imageDir, "base-1.img"), ...settings(sandbox) }),
		);
		assert.deepEqual(parts(error), { code: "invalid-setting", retryable: false, message: NEEDS_HELPER });
	});

	test("a command that talks only to the mount helper runs while snapshots are on without storage", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const helper = await startHelper(sandbox, () => ({ ok: true, op: "checkpoint", handle: "h-1", clonePath: "/c" }));
		const kept = await checkpointSnapshotBase({
			imagePath: join(sandbox.imageDir, "base-1.img"),
			snapshots: { mountHelper: helper.socketPath, mountHelperImageDir: sandbox.imageDir },
			agentDir: sandbox.agentDir,
			env: { ATOMIC_SNAPSHOTS: "1" },
		});
		assert.deepEqual(kept, { handle: "h-1" });
	});

	test("a checkpoint reports only what the helper said about its copy", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const helper = await startHelper(sandbox, () => ({ ok: true, op: "checkpoint", clonePath: "/c" }));
		const kept = await checkpointSnapshotBase({
			imagePath: join(sandbox.imageDir, "base-1.img"),
			snapshots: { mountHelper: helper.socketPath, mountHelperImageDir: sandbox.imageDir },
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.deepEqual(kept, {});
	});

	test("a detach the helper did reports it detached", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const helper = await startHelper(sandbox, () => ({ ok: true, op: "detach" }));
		assert.deepEqual(
			await detachSnapshotImage({
				imagePath: join(sandbox.imageDir, "base-1.img"),
				snapshots: { mountHelper: helper.socketPath, mountHelperImageDir: sandbox.imageDir },
				agentDir: sandbox.agentDir,
				env: {},
			}),
			{ detached: true, alreadyDetached: false },
		);
	});

	test("a base command without storage or base storage refuses as storage that isn't set", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const error = await refusal(() =>
			fetchSnapshotBase({
				output: join(sandbox.root, "out", "b.img"),
				expected: { baseId: `base-${"0".repeat(32)}`, rawSha256: "0".repeat(64) },
				snapshots: { baseCacheDir: sandbox.baseCacheDir },
				agentDir: sandbox.agentDir,
				env: {},
			}),
		);
		assert.equal(error.code, "no-storage");
	});
});

describe.skipIf(process.platform === "win32")("publishing the copy the helper keeps", () => {
	test("a helper error other than a forgotten copy is reported as the helper said it", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const helper = await startHelper(sandbox, () => ({ ok: false, code: "busy", message: "The helper is busy." }));
		const error = await refusal(() =>
			publishSnapshotBaseFromHandle({
				handle: "h-1",
				snapshots: { mountHelper: helper.socketPath, storage: sandbox.storeUrl },
				agentDir: sandbox.agentDir,
				env: {},
			}),
		);
		assert.deepEqual(parts(error), { code: "busy", retryable: true, message: "The helper is busy." });
	});

	test("a helper's refusal keeps the helper's own code as helperCode, whichever of Atomic's codes it maps to", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		let answer: object = {};
		const helper = await startHelper(sandbox, () => answer);
		// [what the helper answers, Atomic's code, helperCode]
		for (const [refused, code, helperCode] of [
			[
				{ ok: false, code: "save-too-large", message: "The save is over the document's limit." },
				"io",
				"save-too-large",
			],
			[{ ok: false, code: "busy", message: "The helper is busy." }, "busy", "busy"],
			[{ ok: false, code: "not-found", message: "no clone" }, "not-mounted", "not-found"],
			[{ ok: false, code: `${"a".repeat(63)}-`, message: "x" }, "io", `${"a".repeat(63)}-`],
			[{ ok: false, code: "a".repeat(65), message: "x" }, "io", undefined],
			[{ ok: false, code: "Save-Too-Large", message: "x" }, "io", undefined],
			[{ ok: false, code: "save too large", message: "x" }, "io", undefined],
			[{ ok: false, code: 413, message: "x" }, "io", undefined],
			[{ ok: false, message: "no code" }, "io", undefined],
		] as const) {
			answer = refused;
			const error = await refusal(() =>
				publishSnapshotBaseFromHandle({
					handle: "h-1",
					snapshots: { mountHelper: helper.socketPath, storage: sandbox.storeUrl },
					agentDir: sandbox.agentDir,
					env: {},
				}),
			);
			const what = JSON.stringify(refused);
			assert.equal(error.code, code, what);
			assert.equal(error.helperCode, helperCode, what);
			assert.equal(error.toJSON().helperCode, helperCode, what);
			assert.equal("helperCode" in error.toJSON(), helperCode !== undefined, what);
		}
	});

	test("an answer that says neither ok true nor ok false is no refusal: Atomic can't tell what the helper did", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const helper = await startHelper(sandbox, () => ({ code: "busy", message: "The helper is busy." }));
		const error = await refusal(() =>
			publishSnapshotBaseFromHandle({
				handle: "h-1",
				snapshots: { mountHelper: helper.socketPath, storage: sandbox.storeUrl },
				agentDir: sandbox.agentDir,
				env: {},
			}),
		);
		assert.equal(error.code, "corrupt");
		assert.equal(error.helperCode, undefined);
		assert.match(error.message, /without saying whether it was done/u);
	});

	test("a copy the helper no longer keeps is not worth retrying, and neither is an open with no descriptor", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const forgotten = await startHelper(sandbox, () => ({ ok: false, code: "not-found", message: "no clone" }));
		const gone = await refusal(() =>
			publishSnapshotBaseFromHandle({
				handle: "h-1",
				snapshots: { mountHelper: forgotten.socketPath, storage: sandbox.storeUrl },
				agentDir: sandbox.agentDir,
				env: {},
			}),
		);
		assert.deepEqual([gone.code, gone.retryable], ["not-mounted", false]);
		await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));

		const pathOnly = await startHelper(sandbox, () => ({ ok: true, op: "open", clonePath: "/c" }));
		const noDescriptor = await refusal(() =>
			publishSnapshotBaseFromHandle({
				handle: "h-1",
				snapshots: { mountHelper: pathOnly.socketPath, storage: sandbox.storeUrl },
				agentDir: sandbox.agentDir,
				env: {},
			}),
		);
		assert.deepEqual([noDescriptor.code, noDescriptor.retryable], ["io", false]);
	});

	test.skipIf(process.platform !== "linux")(
		"an abort while the base is stored stops the publish before any base is recorded",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-checks-");
			const images = join(sandbox.root, "helper-images");
			mkdirSync(images, { recursive: true });
			const helper = await startStandInMountHelper({
				root: sandbox.root,
				images,
				slots: join(sandbox.root, "slots"),
				makeSlots: false,
				attest: true,
				onCleanup: (cleanup) => cleanups.push(cleanup),
			});
			writeFileSync(join(images, "base-job-1.img"), Buffer.alloc(1024 * 1024, 7));
			const host = {
				snapshots: {
					mountHelper: helper.path,
					mountHelperImageDir: images,
					storage: sandbox.storeUrl,
					baseCacheDir: sandbox.baseCacheDir,
				},
				agentDir: sandbox.agentDir,
				env: {},
			};
			const kept = await checkpointSnapshotBase({ ...host, imagePath: join(images, "base-job-1.img") });
			const hold = holdStorage("putIfAbsent", (key) => key.startsWith("data/"));
			const controller = new AbortController();
			const stopped = new Error("stopped by the test");
			const publishing = publishSnapshotBaseFromHandle({ ...host, handle: kept.handle, signal: controller.signal });
			await hold.reached;
			controller.abort(stopped);
			hold.release();
			await assert.rejects(publishing, (error) => error === stopped);
			const bases = join(sandbox.storeDir, "bases");
			assert.deepEqual(existsSync(bases) ? readdirSync(bases) : [], []);
		},
	);

	test.skipIf(process.platform !== "linux")(
		"publishes with the details it is given, builds in the base cache's .tmp folder, and closes the helper's descriptors",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-checks-");
			const images = join(sandbox.root, "helper-images");
			mkdirSync(images, { recursive: true });
			const helper = await startStandInMountHelper({
				root: sandbox.root,
				images,
				slots: join(sandbox.root, "slots"),
				makeSlots: false,
				attest: true,
				onCleanup: (cleanup) => cleanups.push(cleanup),
			});
			writeFileSync(join(images, "base-job-1.img"), Buffer.alloc(1024 * 1024, 7));
			const host = {
				snapshots: {
					mountHelper: helper.path,
					mountHelperImageDir: images,
					storage: sandbox.storeUrl,
					baseCacheDir: sandbox.baseCacheDir,
				},
				agentDir: sandbox.agentDir,
				env: {},
			};
			const before = openDescriptors();
			const kept = await checkpointSnapshotBase({ ...host, imagePath: join(images, "base-job-1.img") });
			assert.equal(openDescriptors(), before, "the checkpoint's descriptor is closed");
			const details = {
				envHash: "sha256:fixture-env",
				repoUrl: "https://example.com/team/repo.git",
				head: "b".repeat(40),
				blueprintHash: "sha256:fixture-blueprint",
			};
			const { base } = await publishSnapshotBaseFromHandle({ ...host, handle: kept.handle, ...details });
			assert.equal(openDescriptors(), before, "the publish's descriptor is closed");
			const store = await openSnapshotObjectStore({ url: sandbox.storeUrl, cacheMaxBytes: 0 });
			stores.push(store);
			const record = await loadBaseRefFromStore(store, base.baseId);
			assert.deepEqual(
				{
					envHash: record.envHash,
					repoUrl: record.repoUrl,
					head: record.head,
					blueprintHash: record.blueprintHash,
				},
				details,
			);
			// Scratch files were built in the base cache's own .tmp folder, which stays for the next publish.
			assert.ok(existsSync(join(sandbox.baseCacheDir, ".tmp")));
			assert.deepEqual(readdirSync(join(sandbox.baseCacheDir, ".tmp")), []);
		},
	);
});

describe.skipIf(process.platform !== "linux")("fetching a base", () => {
	test("names the record a mismatch is in", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const error = await refusal(() =>
			fetchSnapshotBase({
				...settings(sandbox),
				output: join(sandbox.root, "out", "b.img"),
				expected: { baseId: base.baseId, rawSha256: "0".repeat(64) },
			}),
		);
		assert.deepEqual(parts(error), {
			code: "wrong-base",
			retryable: false,
			message: `bases/${base.baseId}.json names raw SHA-256 ${base.rawSha256}, not ${"0".repeat(64)}, so Atomic won't use it. Check which base the host recorded for this document.`,
		});
	});

	test("refuses a base made for another system or image format", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const output = join(sandbox.root, "out", "b.img");
		const otherSystem = (await published(sandbox)).base;
		rewriteBaseRecord(sandbox, otherSystem.baseId, { os: "darwin" });
		const otherFormat = (await published(sandbox, { format: "vhdx-ntfs", name: "vhdx.img" })).base;
		for (const [base, os, imageFormat] of [
			[otherSystem, "darwin", platformImageFormat()],
			[otherFormat, process.platform, "vhdx-ntfs"],
		] as const) {
			const error = await refusal(() =>
				fetchSnapshotBase({
					...settings(sandbox),
					output,
					expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
				}),
			);
			assert.deepEqual(parts(error), {
				code: "os-mismatch",
				retryable: false,
				message: `Prepared base "${base.baseId}" is for ${os} (${imageFormat}) and cannot be used on ${process.platform} (${platformImageFormat()}).`,
			});
		}
		assert.equal(existsSync(output), false);
	});

	// The fetch checks where the base may be placed before it reads the record, so where it may not, it refuses for that.
	test.skipIf(!canPlaceFetchedBase)(
		"says to delete a stored record whose object builds another image than it names",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-checks-");
			const { base } = await published(sandbox);
			const other = (await published(sandbox, { name: "other.img", fill: 0x44 })).base;
			const { compactKey, compactSha256, compactBytes, compactEncoding, compactRawSha256, compactRawBytes } = other;
			rewriteBaseRecord(sandbox, base.baseId, {
				compactKey,
				compactSha256,
				compactBytes,
				compactEncoding,
				compactRawSha256,
				compactRawBytes,
			});
			const error = await refusal(() =>
				fetchSnapshotBase({
					...settings(sandbox),
					output: join(sandbox.root, "out", "b.img"),
					expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
				}),
			);
			assert.equal(error.code, "corrupt");
			assert.match(
				error.message,
				new RegExp(`Delete "bases/${base.baseId}\\.json" from the storage that holds`, "u"),
			);
		},
	);

	test.skipIf(!canPlaceFetchedBase)("reports a copy already there as a cache hit", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const output = join(sandbox.root, "out", "b.img");
		const expected = { baseId: base.baseId, rawSha256: base.rawSha256 };
		await fetchSnapshotBase({ ...settings(sandbox), output, expected });
		const again = await fetchSnapshotBase({ ...settings(sandbox), output, expected });
		assert.deepEqual([again.alreadyPresent, again.cacheHit], [true, true]);
	});

	test.skipIf(!canPlaceFetchedBase)(
		"reads bases from snapshots.baseStorage when no snapshot storage is set",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-checks-");
			const { base } = await published(sandbox);
			const fetched = await fetchSnapshotBase({
				output: join(sandbox.root, "out", "b.img"),
				expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
				snapshots: { baseStorage: sandbox.storeUrl, baseCacheDir: sandbox.baseCacheDir },
				agentDir: sandbox.agentDir,
				env: {},
			});
			assert.equal(fetched.alreadyPresent, false);
		},
	);
});

describe.skipIf(!canPlaceFetchedBase)("where a fetched base may be placed", () => {
	async function fetchTo(sandbox: SnapshotSandbox, base: { baseId: string; rawSha256: string }, output: string) {
		return fetchSnapshotBase({
			...settings(sandbox),
			output,
			expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
		});
	}

	test("checks every folder above the output, not only its own", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const shared = join(realpathSync(sandbox.root), "shared");
		const inner = join(shared, "inner");
		mkdirSync(inner, { recursive: true });
		chmodSync(inner, 0o755);
		chmodSync(shared, 0o777);
		const error = await refusal(() => fetchTo(sandbox, base, join(inner, "b.img")));
		assert.deepEqual(parts(error), {
			code: "invalid-setting",
			retryable: false,
			message: `Other users can rename files in "${shared}" (its group or others can write to it), so Atomic can't place a fetched base in "${inner}" and vouch for it. Run \`chmod go-w -- '${shared}'\` or use a folder that only you (or root) can change.`,
		});
		assert.deepEqual(readdirSync(inner), []);
	});

	test("names the file systems it places a base on", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const error = await refusal(() => fetchTo(sandbox, base, join("/proc", "atomic-base", "b.img")));
		assert.deepEqual(parts(error), {
			code: "invalid-setting",
			retryable: false,
			message:
				'"/proc" is on a file system (type 0x9fa0) whose permissions its mode may not show; Atomic places a fetched base only on ext2, ext3 or ext4, XFS, btrfs, tmpfs, so Atomic can\'t place a fetched base in "/proc" and vouch for it. Use a folder that only you (or root) can change.',
		});
	});

	test("refuses a folder that belongs to another user", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const shared = join(realpathSync(sandbox.root), "shared");
		mkdirSync(shared);
		chmodSync(shared, 0o755);
		io.lstatReports = { path: shared, uid: process.getuid!() + 1 };
		const error = await refusal(() => fetchTo(sandbox, base, join(shared, "b.img")));
		assert.deepEqual(parts(error), {
			code: "invalid-setting",
			retryable: false,
			message: `"${shared}" belongs to another user, who can rename files in it, so Atomic can't place a fetched base in "${shared}" and vouch for it. Use a folder that only you (or root) can change.`,
		});
		assert.deepEqual(readdirSync(shared), []);
	});

	test.skipIf(runsAsRoot)("reports the folder walk's own error when it can't look inside a folder", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const locked = join(realpathSync(sandbox.root), "locked");
		mkdirSync(locked);
		chmodSync(locked, 0o000);
		try {
			await assert.rejects(fetchTo(sandbox, base, join(locked, "sub", "b.img")), (error) => {
				const failed = error as NodeJS.ErrnoException;
				return !isSnapshotError(error) && failed.code === "EACCES" && failed.syscall === "realpath";
			});
		} finally {
			chmodSync(locked, 0o755);
		}
	});

	test.skipIf(runsAsRoot)("reports the error mkdir gives for a folder it can't make", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const readOnly = join(realpathSync(sandbox.root), "read-only");
		mkdirSync(readOnly);
		chmodSync(readOnly, 0o555);
		try {
			await assert.rejects(fetchTo(sandbox, base, join(readOnly, "sub", "b.img")), (error) => {
				const failed = error as NodeJS.ErrnoException;
				return !isSnapshotError(error) && failed.code === "EACCES" && failed.syscall === "mkdir";
			});
		} finally {
			chmodSync(readOnly, 0o755);
		}
		assert.deepEqual(readdirSync(readOnly), []);
	});

	test("refuses a link where a folder it would make is, without following it", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const root = realpathSync(sandbox.root);
		const link = join(root, "link");
		symlinkSync(join(root, "nowhere"), link);
		const error = await refusal(() => fetchTo(sandbox, base, join(link, "b.img")));
		assert.deepEqual(parts(error), {
			code: "invalid-setting",
			retryable: false,
			message: `"${link}" is not a folder, so Atomic can't place a fetched base in "${link}" and vouch for it. Use a folder that only you (or root) can change.`,
		});
		assert.equal(existsSync(join(root, "nowhere")), false);
	});

	test("makes missing folders 0755 less the umask, so a umask that lets the group write doesn't refuse them", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const out = join(realpathSync(sandbox.root), "out");
		const previous = process.umask(0o002);
		try {
			const fetched = await fetchTo(sandbox, base, join(out, "a", "b.img"));
			assert.equal(fetched.path, join(out, "a", "b.img"));
		} finally {
			process.umask(previous);
		}
		assert.deepEqual([statSync(out).mode & 0o7777, statSync(join(out, "a")).mode & 0o7777], [0o755, 0o755]);
	});

	test.skipIf(runsAsRoot)("needs to write only in the output's own folder", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const readOnly = join(realpathSync(sandbox.root), "read-only");
		const out = join(readOnly, "out");
		mkdirSync(out, { recursive: true });
		chmodSync(out, 0o755);
		chmodSync(readOnly, 0o555);
		try {
			await fetchTo(sandbox, base, join(out, "b.img"));
		} finally {
			chmodSync(readOnly, 0o755);
		}
		assert.deepEqual(readdirSync(readOnly), ["out"]);
		assert.deepEqual(readdirSync(out), ["b.img"]);
	});

	test("names the file on the way to the output even several folders above it", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const plain = join(realpathSync(sandbox.root), "plain");
		writeFileSync(plain, "a file");
		const placedIn = join(plain, "a", "b");
		const error = await refusal(() => fetchTo(sandbox, base, join(placedIn, "b.img")));
		assert.deepEqual(parts(error), {
			code: "invalid-setting",
			retryable: false,
			message: `"${plain}" is not a folder, so Atomic can't place a fetched base in "${placedIn}" and vouch for it. Use a folder that only you (or root) can change.`,
		});
		assert.equal(readFileSync(plain, "utf8"), "a file");
	});

	test("refuses a socket at the output, saying it can't check it, and leaves it there", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const out = join(realpathSync(sandbox.root), "out");
		mkdirSync(out, { mode: 0o755 });
		chmodSync(out, 0o755);
		const socket = join(out, "b.img");
		const server = createServer();
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(socket, () => resolve()));
		const error = await refusal(() => fetchTo(sandbox, base, socket));
		assert.deepEqual(parts(error), {
			code: "path-collision",
			retryable: false,
			message: `"${socket}" already exists, and Atomic can't read it to check whether it's a read-only copy of base "${base.baseId}"; Atomic never overwrites it. Move it away, or choose another output path.`,
		});
		assert.equal(lstatSync(socket).isSocket(), true);
	});

	test("refuses a writable copy of the base, or a read-only file of its size with other bytes", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const out = join(realpathSync(sandbox.root), "out");
		mkdirSync(out, { mode: 0o755 });
		chmodSync(out, 0o755);
		const writable = join(out, "writable.img");
		await fetchTo(sandbox, base, join(out, "first.img"));
		writeFileSync(writable, readFileSync(join(out, "first.img")));
		chmodSync(writable, 0o644);
		const other = join(out, "other.img");
		writeFileSync(other, Buffer.alloc(base.imageBytes, 0));
		chmodSync(other, 0o444);
		for (const output of [writable, other]) {
			const error = await refusal(() => fetchTo(sandbox, base, output));
			assert.deepEqual(parts(error), {
				code: "path-collision",
				retryable: false,
				message: `"${output}" already exists and is not a read-only copy of base "${base.baseId}"; Atomic never overwrites it.`,
			});
		}
		assert.equal(createHash("sha256").update(readFileSync(other)).digest("hex") === base.rawSha256, false);
	});

	test("refuses a pipe at the output without waiting for a writer", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const out = join(realpathSync(sandbox.root), "out");
		mkdirSync(out, { mode: 0o755 });
		chmodSync(out, 0o755);
		const pipe = join(out, "b.img");
		const { execFileSync } = await import("node:child_process");
		execFileSync("mkfifo", [pipe]);
		const error = await refusal(() => fetchTo(sandbox, base, pipe));
		assert.equal(error.code, "path-collision");
		assert.equal(statSync(pipe).isFIFO(), true);
	});

	test("closes the descriptors it reads the output and the copy through", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const output = join(realpathSync(sandbox.root), "out", "b.img");
		await fetchTo(sandbox, base, join(realpathSync(sandbox.root), "warm", "b.img"));
		const before = openDescriptors();
		await fetchTo(sandbox, base, output);
		assert.equal(openDescriptors(), before, "after writing the copy");
		await fetchTo(sandbox, base, output);
		assert.equal(openDescriptors(), before, "after finding the copy already there");
	});
});

describe.skipIf(!canPlaceFetchedBase)(
	"a fetch while storage is slow, or another program acts at the same moment",
	() => {
		function fetchTo(
			sandbox: SnapshotSandbox,
			base: { baseId: string; rawSha256: string },
			output: string,
			signal?: AbortSignal,
		) {
			return fetchSnapshotBase({
				...settings(sandbox),
				output,
				expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
				...(signal !== undefined ? { signal } : {}),
			});
		}

		test("an abort while the base downloads stops the download, and the base cache keeps nothing", async () => {
			const sandbox = createSnapshotSandbox("atomic-host-checks-");
			const { base } = await published(sandbox);
			const output = join(realpathSync(sandbox.root), "out", "b.img");
			const hold = holdStorage("getToFile", (key) => key.startsWith("data/"));
			const controller = new AbortController();
			const stopped = new Error("stopped by the test");
			const fetching = fetchTo(sandbox, base, output, controller.signal);
			await hold.reached;
			controller.abort(stopped);
			hold.release();
			await assert.rejects(fetching, (error) => error === stopped);
			// The cache keeps its own folders, which the fetch makes first, but no base and no part of one.
			const cached = readdirSync(sandbox.baseCacheDir, { recursive: true, encoding: "utf8" }).filter(
				(name) => !statSync(join(sandbox.baseCacheDir, name)).isDirectory(),
			);
			assert.deepEqual(cached, []);
			assert.deepEqual(readdirSync(dirname(output)), []);
		});

		test("a file another program puts at the output while the base downloads is kept, and the fetch is refused", async () => {
			const sandbox = createSnapshotSandbox("atomic-host-checks-");
			const { base } = await published(sandbox);
			const output = join(realpathSync(sandbox.root), "out", "b.img");
			const hold = holdStorage("getToFile", (key) => key.startsWith("data/"));
			const fetching = fetchTo(sandbox, base, output);
			await hold.reached;
			writeFileSync(output, "another program's file");
			hold.release();
			const error = await refusal(() => fetching);
			assert.deepEqual(parts(error), {
				code: "path-collision",
				retryable: false,
				message: `"${output}" already exists and is not a read-only copy of base "${base.baseId}"; Atomic never overwrites it.`,
			});
			assert.equal(readFileSync(output, "utf8"), "another program's file");
			assert.deepEqual(readdirSync(dirname(output)), ["b.img"]);
		});

		test("a link that fails for another reason is reported as it is, and leaves nothing behind", async () => {
			const sandbox = createSnapshotSandbox("atomic-host-checks-");
			const { base } = await published(sandbox);
			const output = join(realpathSync(sandbox.root), "out", "b.img");
			io.linkFails = { to: output, code: "ENOSPC" };
			await assert.rejects(fetchTo(sandbox, base, output), (error) => {
				return !isSnapshotError(error) && (error as NodeJS.ErrnoException).code === "ENOSPC";
			});
			assert.deepEqual(readdirSync(dirname(output)), []);
		});

		for (const [what, act] of [
			[
				"replaced",
				(output: string) => {
					writeFileSync(`${output}.other`, "another program's file");
					renameSync(`${output}.other`, output);
				},
			],
			["removed", (output: string) => unlinkSync(output)],
		] as const) {
			test(`refuses to vouch for a copy another program ${what} right after it was linked at the output`, async () => {
				const sandbox = createSnapshotSandbox("atomic-host-checks-");
				const { base } = await published(sandbox);
				const output = join(realpathSync(sandbox.root), "out", "b.img");
				io.beforeLstat = { path: output, run: () => act(output) };
				const error = await refusal(() => fetchTo(sandbox, base, output));
				assert.deepEqual(parts(error), {
					code: "path-collision",
					retryable: false,
					message: `"${output}" was replaced while base "${base.baseId}" was checked or written there, so Atomic doesn't vouch for it.`,
				});
			});
		}

		test("refuses to vouch for a copy whose name leads to the same inode number on another device", async () => {
			const sandbox = createSnapshotSandbox("atomic-host-checks-");
			const { base } = await published(sandbox);
			const output = join(realpathSync(sandbox.root), "out", "b.img");
			io.beforeLstat = {
				path: output,
				run: () => {
					io.lstatReports = { path: output, dev: statSync(output).dev + 1 };
				},
			};
			const error = await refusal(() => fetchTo(sandbox, base, output));
			assert.deepEqual(parts(error), {
				code: "path-collision",
				retryable: false,
				message: `"${output}" was replaced while base "${base.baseId}" was checked or written there, so Atomic doesn't vouch for it.`,
			});
		});

		test("refuses a copy that changed before it was checked, and writes nothing at the output", async () => {
			const sandbox = createSnapshotSandbox("atomic-host-checks-");
			const { base } = await published(sandbox);
			const output = join(realpathSync(sandbox.root), "out", "b.img");
			io.afterCopy = {
				matches: (path) => dirname(path).startsWith(join(dirname(output), ".atomic-base-fetch-")),
				run: (path) => {
					chmodSync(path, 0o600);
					const fd = openSync(path, "r+");
					try {
						writeSync(fd, Buffer.from([0xee]), 0, 1, 0);
					} finally {
						closeSync(fd);
					}
				},
			};
			const error = await refusal(() => fetchTo(sandbox, base, output));
			assert.deepEqual(parts(error), {
				code: "corrupt",
				retryable: true,
				message: `The copy of base "${base.baseId}" does not match its recorded SHA-256, so it was not written.`,
			});
			assert.deepEqual(readdirSync(dirname(output)), []);
		});

		test("won't read a copy that another program replaced with a link, even to a good copy", async () => {
			const sandbox = createSnapshotSandbox("atomic-host-checks-");
			const { base } = await published(sandbox);
			const root = realpathSync(sandbox.root);
			const good = join(root, "good", "b.img");
			await fetchTo(sandbox, base, good);
			const output = join(root, "out", "b.img");
			io.beforeOpen = {
				matches: (path) => dirname(path).startsWith(join(dirname(output), ".atomic-base-fetch-")),
				run: (path) => {
					unlinkSync(path);
					symlinkSync(good, path);
				},
			};
			await assert.rejects(fetchTo(sandbox, base, output), (error) => {
				const failed = error as NodeJS.ErrnoException;
				return !isSnapshotError(error) && failed.code === "ELOOP" && failed.syscall === "open";
			});
			assert.deepEqual(readdirSync(dirname(output)), []);
		});

		test("keeps an exact read-only copy only when this user or root owns it", async () => {
			const sandbox = createSnapshotSandbox("atomic-host-checks-");
			const { base } = await published(sandbox);
			const output = join(realpathSync(sandbox.root), "out", "b.img");
			await fetchTo(sandbox, base, output);
			io.openedOwner = { path: output, uid: process.getuid!() + 1 };
			const error = await refusal(() => fetchTo(sandbox, base, output));
			assert.deepEqual(parts(error), {
				code: "path-collision",
				retryable: false,
				message: `"${output}" already exists and is not a read-only copy of base "${base.baseId}"; Atomic never overwrites it.`,
			});
			io.openedOwner = { path: output, uid: 0 };
			const kept = await fetchTo(sandbox, base, output);
			assert.deepEqual([kept.alreadyPresent, kept.path], [true, output]);
		});

		test("checks a cached base again on every fetch, and records when it last did", async () => {
			const sandbox = createSnapshotSandbox("atomic-host-checks-");
			const { base } = await published(sandbox);
			const out = join(realpathSync(sandbox.root), "out");
			const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
			await fetchTo(sandbox, base, join(out, "first.img"));
			const stamps = readdirSync(sandbox.baseCacheDir, { recursive: true, encoding: "utf8" }).filter((name) =>
				name.endsWith(`${base.rawSha256}.stamp.json`),
			);
			assert.equal(stamps.length, 1);
			const stampPath = join(sandbox.baseCacheDir, stamps[0]!);
			assert.equal(JSON.parse(readFileSync(stampPath, "utf8")).verifiedAtMs, 1_800_000_000_000);
			now.mockReturnValue(1_800_000_060_000);
			const again = await fetchTo(sandbox, base, join(out, "second.img"));
			assert.equal(again.cacheHit, true);
			assert.equal(JSON.parse(readFileSync(stampPath, "utf8")).verifiedAtMs, 1_800_000_060_000);
		});
	},
);

describe.skipIf(!canPlaceFetchedBase)("the base cache a fetch uses", () => {
	function fetchWith(
		sandbox: SnapshotSandbox,
		base: { baseId: string; rawSha256: string },
		baseCacheDir: string,
		output: string,
	) {
		return fetchSnapshotBase({
			snapshots: { storage: sandbox.storeUrl, baseCacheDir },
			agentDir: sandbox.agentDir,
			env: {},
			output,
			expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
		});
	}

	test("refuses a base cache folder under a file, naming the file", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const root = realpathSync(sandbox.root);
		const plain = join(root, "plain");
		writeFileSync(plain, "a file");
		const baseCacheDir = join(plain, "cache");
		const error = await refusal(() => fetchWith(sandbox, base, baseCacheDir, join(root, "out", "b.img")));
		assert.deepEqual(parts(error), {
			code: "invalid-setting",
			retryable: false,
			message: `"${plain}" is not a folder, so Atomic can't vouch for what it writes in the base cache folder "${baseCacheDir}". Use a base cache folder that only you (or root) can change.`,
		});
		assert.equal(existsSync(join(root, "out")), false);
	});

	test.skipIf(runsAsRoot)(
		"reports the error it gets resolving a base cache folder it can't look into, as it is",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-checks-");
			const { base } = await published(sandbox);
			const root = realpathSync(sandbox.root);
			const sealed = join(root, "sealed");
			mkdirSync(join(sealed, "cache"), { recursive: true });
			chmodSync(sealed, 0o600);
			try {
				await assert.rejects(
					fetchWith(sandbox, base, join(sealed, "cache"), join(root, "out", "b.img")),
					(error) => {
						const failed = error as NodeJS.ErrnoException;
						return !isSnapshotError(error) && failed.code === "EACCES" && failed.syscall === "realpath";
					},
				);
			} finally {
				chmodSync(sealed, 0o755);
			}
		},
	);

	test("checks every folder above the base cache folder, not only its own", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const root = realpathSync(sandbox.root);
		const shared = join(root, "shared");
		const baseCacheDir = join(shared, "cache");
		mkdirSync(baseCacheDir, { recursive: true });
		chmodSync(baseCacheDir, 0o700);
		chmodSync(shared, 0o775);
		const error = await refusal(() => fetchWith(sandbox, base, baseCacheDir, join(root, "out", "b.img")));
		assert.deepEqual(parts(error), {
			code: "invalid-setting",
			retryable: false,
			message: `Other users can rename files in "${shared}" (its group or others can write to it), so Atomic can't vouch for what it writes in the base cache folder "${baseCacheDir}". Run \`chmod go-w -- '${shared}'\` or use a base cache folder that only you (or root) can change.`,
		});
		assert.deepEqual(readdirSync(baseCacheDir), []);
	});

	test("refuses the base cache folder itself as the output", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const baseCacheDir = join(realpathSync(sandbox.root), "cache");
		mkdirSync(baseCacheDir, { mode: 0o700 });
		const error = await refusal(() => fetchWith(sandbox, base, baseCacheDir, baseCacheDir));
		assert.deepEqual(parts(error), {
			code: "invalid-setting",
			retryable: false,
			message: `"${baseCacheDir}" is in the base cache folder "${baseCacheDir}", where Atomic keeps and replaces its own copies of bases, so Atomic won't place a fetched base there. Choose an output outside it.`,
		});
		assert.deepEqual(readdirSync(baseCacheDir), []);
	});

	test("makes nothing in the folder it runs from", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const root = realpathSync(sandbox.root);
		const here = join(root, "here");
		mkdirSync(here);
		const previous = process.cwd();
		process.chdir(here);
		try {
			await fetchWith(sandbox, base, join(root, "cache"), join(root, "out", "b.img"));
		} finally {
			process.chdir(previous);
		}
		assert.deepEqual(readdirSync(here), []);
	});

	test("keeps an exact copy at the output without the base cache, even when the base cache folder is set inside the output", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const root = realpathSync(sandbox.root);
		const output = join(root, "out", "b.img");
		await fetchWith(sandbox, base, join(root, "cache"), output);

		const kept = await fetchWith(sandbox, base, join(output, "cache"), output);

		assert.deepEqual([kept.path, kept.alreadyPresent], [output, true]);
		assert.equal(statSync(output).isFile(), true);
	});

	test("refuses a base cache folder inside the output before making anything", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const root = realpathSync(sandbox.root);
		const output = join(root, "out", "b.img");
		const error = await refusal(() => fetchWith(sandbox, base, join(output, "cache"), output));
		assert.deepEqual(parts(error), {
			code: "invalid-setting",
			retryable: false,
			message: `The base cache folder "${output}/cache" is in "${output}", where Atomic would place the fetched base, so Atomic won't make the base cache there. Set snapshots.baseCacheDir to a folder outside "${output}", or choose an output that doesn't hold the base cache folder.`,
		});
		assert.equal(existsSync(join(root, "out")), false);
	});

	test("refuses a base cache folder that reaches inside the output through a link", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await published(sandbox);
		const root = realpathSync(sandbox.root);
		const out = join(root, "out");
		mkdirSync(out);
		symlinkSync(out, join(root, "link"));
		const output = join(out, "b.img");
		const error = await refusal(() => fetchWith(sandbox, base, join(root, "link", "b.img", "cache"), output));
		assert.deepEqual(parts(error), {
			code: "invalid-setting",
			retryable: false,
			message: `The base cache folder "${output}/cache" is in "${output}", where Atomic would place the fetched base, so Atomic won't make the base cache there. Set snapshots.baseCacheDir to a folder outside "${output}", or choose an output that doesn't hold the base cache folder.`,
		});
		assert.deepEqual(readdirSync(out), []);
	});
});

describe.skipIf(process.platform === "linux")("fetching a base where a folder's mode doesn't show every grant", () => {
	test("refuses before writing anything, since ACLs could let others rename files in the folder", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-checks-");
		const { base } = await prepareTestBase(sandbox, createMockMount().controller);
		const out = join(sandbox.root, "out");
		const error = await refusal(() =>
			fetchSnapshotBase({
				...settings(sandbox),
				output: join(out, "b.img"),
				expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
			}),
		);
		assert.deepEqual(parts(error), {
			code: "invalid-setting",
			retryable: false,
			message: `Atomic checks who may change a folder only on Linux, where its mode shows every grant, so Atomic can't place a fetched base in "${resolve(out)}" and vouch for it. Use a folder that only you (or root) can change.`,
		});
		assert.equal(existsSync(out), false);
	});
});
