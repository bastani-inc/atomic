import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	cpSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import {
	openSnapshotObjectStore,
	type SnapshotObjectStore,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	baseCacheDirForStore,
	invalidBaseRefField,
	verifyLocalBaseCache,
} from "../../packages/coding-agent/src/core/snapshots/base-image.js";
import {
	type BlockdiffImageBaseRef,
	baseMetadataObjectKey,
	cachedBaseImagePath,
	computeBaseId,
	computeDefaultEnvHash,
	ensureLocalBaseImage,
	isSnapshotError,
	loadBaseRefFromStore,
	prepareSnapshotBaseInternal as prepareSnapshotBase,
	reverifyCachedBaseIfDue,
	type SnapshotBaseProgress,
	type SnapshotRestoreProgress,
	sanitizeBaseRepoUrl,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	IMAGE_BYTES,
	prepareTestBase,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

const stores: SnapshotObjectStore[] = [];

afterEach(async () => {
	while (stores.length > 0) await stores.pop()!.close();
	removeSnapshotSandboxes();
});

const DAY_MS = 24 * 60 * 60 * 1000;

function snapshotErrorWith(code: string, message: string | RegExp): (error: unknown) => boolean {
	return (error) =>
		isSnapshotError(error) &&
		error.code === code &&
		error.retryable === false &&
		(typeof message === "string" ? error.message === message : message.test(error.message));
}

async function openStore(sandbox: SnapshotSandbox, dir = sandbox.storeDir): Promise<SnapshotObjectStore> {
	const store = await openSnapshotObjectStore({ url: pathToFileURL(dir).toString(), cacheMaxBytes: 0 });
	stores.push(store);
	return store;
}

async function preparedBase() {
	const sandbox = createSnapshotSandbox("atomic-base-");
	const mock = createMockMount();
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const store = await openStore(sandbox);
	const scoped = baseCacheDirForStore(sandbox.baseCacheDir, store.url);
	return { sandbox, mock, prepared, base: prepared.base, store, scoped };
}

async function putRecord(store: SnapshotObjectStore, baseId: string, body: string): Promise<void> {
	const bytes = new TextEncoder().encode(body);
	await store.putIfAbsent(baseMetadataObjectKey(baseId), bytes, {
		sha256: sha256Bytes(bytes),
		size: bytes.byteLength,
	});
}

describe("base identity", () => {
	test("derives the base id from the image format and raw digest", () => {
		const raw = "a".repeat(64);
		assert.equal(computeBaseId("xfs-raw", raw), "base-ec957bea5532e0125119caabfdfe9c46");
		assert.equal(computeBaseId("vhdx-ntfs", raw), "base-1bc70c803a26611573fa96e0eca2315c");
	});

	test("derives a stable environment hash that changes with the blueprint", () => {
		const plain = computeDefaultEnvHash();
		assert.match(plain, /^sha256:[0-9a-f]{64}$/u);
		assert.equal(computeDefaultEnvHash(), plain);
		assert.equal(computeDefaultEnvHash(""), plain);
		assert.notEqual(computeDefaultEnvHash("blueprint-1"), plain);
		assert.notEqual(computeDefaultEnvHash("blueprint-1"), computeDefaultEnvHash("blueprint-2"));
	});

	test("keeps one cache folder per store", () => {
		assert.equal(baseCacheDirForStore("/cache", "file:///tmp/store"), join("/cache", "60626a98c6691c18"));
		assert.notEqual(
			baseCacheDirForStore("/cache", "file:///tmp/store"),
			baseCacheDirForStore("/cache", "file:///tmp/other"),
		);
	});

	test("names cache files only from a real digest and a known format", () => {
		const raw = "b".repeat(64);
		assert.equal(cachedBaseImagePath("/cache", raw, "xfs-raw"), join("/cache", `${raw}.img`));
		assert.equal(cachedBaseImagePath("/cache", raw, "apfs-sparseimage"), join("/cache", `${raw}.sparseimage`));
		for (const bad of ["../../etc/passwd", "B".repeat(64), "b".repeat(63)]) {
			assert.throws(
				() => cachedBaseImagePath("/cache", bad, "xfs-raw"),
				snapshotErrorWith(
					"corrupt",
					`Base image SHA-256 "${bad}" is not 64 lowercase hex characters, so it cannot name a cache file.`,
				),
			);
		}
		assert.throws(
			() => cachedBaseImagePath("/cache", raw, "ext4" as never),
			snapshotErrorWith("corrupt", 'Base image format "ext4" is not a known disk-image format.'),
		);
	});
});

describe("repository remote recorded with a base", () => {
	test("drops credentials and secret query parameters from URLs", () => {
		const cases: [string | undefined, string | undefined][] = [
			[undefined, undefined],
			["", undefined],
			["   ", undefined],
			["https://user:pass@github.com/o/r.git", "https://github.com/o/r.git"],
			[
				"https://github.com/o/r.git?token=abc&ref=main&X-Sig=1&apikey=2&auth=3&password=4&secret=5",
				"https://github.com/o/r.git?ref=main",
			],
			["  https://github.com/o/r/  ", "https://github.com/o/r"],
			["ssh://git:pw@host:2222/o/r.git", "ssh://host:2222/o/r.git"],
			["git://host/o/r.git", "git://host/o/r.git"],
			["file:///srv/repo.git", "file:///srv/repo.git"],
			["git@github.com:o/r.git", "git@github.com:o/r.git"],
			["deploy:hunter2@github.com:o/r.git", "deploy@github.com:o/r.git"],
			["/srv/git/repo", "/srv/git/repo"],
			["../relative/repo", "../relative/repo"],
		];
		for (const [input, expected] of cases) {
			assert.equal(sanitizeBaseRepoUrl(input), expected, String(input));
		}
	});

	test("drops remotes it cannot clean", () => {
		for (const input of ["ftp://user:pw@host/repo", "https://[broken", "user:secret@weird", "token@local/path"]) {
			assert.equal(sanitizeBaseRepoUrl(input), undefined, input);
		}
	});
});

describe("prepared base records", () => {
	test("accept a real record and name the first malformed field of a broken one", async () => {
		const { base } = await preparedBase();
		assert.equal(invalidBaseRefField(base), undefined);
		const cases: [Partial<BlockdiffImageBaseRef>, string][] = [
			[{ baseId: "base-123" }, "baseId is not base-<32 hex characters>"],
			[{ baseId: 7 as unknown as string }, "baseId is not base-<32 hex characters>"],
			[{ imageFormat: "ext4" as never }, "imageFormat is not a known disk-image format"],
			[{ rawSha256: "R".repeat(64) }, "rawSha256 is not a SHA-256"],
			[{ compactSha256: 5 as unknown as string }, "compactSha256 is not a SHA-256"],
			[{ compactRawSha256: "c".repeat(65) }, "compactRawSha256 is not a SHA-256"],
			[{ compactKey: `data/sha256/00/${base.compactSha256}` }, "compactKey is not data/sha256/<compactSha256>"],
			[{ compactEncoding: "zip" as never }, "compactEncoding is not bdiff or bdiff+zstd"],
			[{ imageBytes: -1 }, "imageBytes is not a byte count"],
			[{ compactBytes: 1.5 }, "compactBytes is not a byte count"],
			[{ compactRawBytes: "1" as unknown as number }, "compactRawBytes is not a byte count"],
			[{ imageBytes: 2 ** 40 + 4096 }, "imageBytes is larger than 1 TiB"],
			[{ compactRawBytes: base.imageBytes * 2 }, "compactRawBytes is larger than any .bdiff of the image can be"],
			[
				{ baseId: computeBaseId(base.imageFormat, "f".repeat(64)) },
				"baseId does not match its imageFormat and rawSha256",
			],
		];
		for (const [change, problem] of cases) {
			assert.equal(invalidBaseRefField({ ...base, ...change }), problem, JSON.stringify(change));
		}
		assert.equal(invalidBaseRefField({ ...base, compactRawBytes: 0, compactBytes: 0 }), undefined);
	});

	test("load from storage only when the id, JSON, fields and values are valid", async () => {
		const { store, base } = await preparedBase();
		const loaded = await loadBaseRefFromStore(store, base.baseId);
		assert.deepEqual(loaded, base);

		await assert.rejects(
			loadBaseRefFromStore(store, "../bases/x"),
			snapshotErrorWith(
				"base-unavailable",
				'"../bases/x" is not a prepared base id. Base ids look like base-<32 hex characters>; `atomic snapshots base create` prints one.',
			),
		);
		const absent = `base-${"0".repeat(32)}`;
		await assert.rejects(
			loadBaseRefFromStore(store, absent),
			snapshotErrorWith(
				"base-unavailable",
				`Prepared base "${absent}" (${baseMetadataObjectKey(absent)}) was not found in snapshot storage.`,
			),
		);

		const notJson = `base-${"1".repeat(32)}`;
		await putRecord(store, notJson, "{ nope");
		await assert.rejects(
			loadBaseRefFromStore(store, notJson),
			snapshotErrorWith("corrupt", `Prepared base metadata "${baseMetadataObjectKey(notJson)}" is not valid JSON.`),
		);

		const missingFields = "Prepared base metadata";
		for (const [i, change] of [
			{ version: 2 },
			{ baseId: `base-${"9".repeat(32)}` },
			{ os: 1 },
			{ imageFormat: 2 },
			{ rawSha256: 3 },
			{ compactKey: 4 },
			{ compactSha256: 5 },
			{ imageBytes: "6" },
		].entries()) {
			const id = `base-${String(i + 2).repeat(32)}`;
			await putRecord(store, id, JSON.stringify({ ...base, baseId: id, ...change }));
			await assert.rejects(
				loadBaseRefFromStore(store, id),
				snapshotErrorWith("corrupt", `${missingFields} "${baseMetadataObjectKey(id)}" is missing required fields.`),
				JSON.stringify(change),
			);
		}

		const otherId = computeBaseId(base.imageFormat, "e".repeat(64));
		await putRecord(store, otherId, JSON.stringify({ ...base, baseId: otherId }));
		await assert.rejects(
			loadBaseRefFromStore(store, otherId),
			snapshotErrorWith(
				"corrupt",
				`Prepared base in "${baseMetadataObjectKey(otherId)}" is invalid: baseId does not match its imageFormat and rawSha256. Prepare the base again with \`atomic snapshots base create --repo <url>\` and use the base ID it prints.`,
			),
		);
	});
});

describe("local base cache", () => {
	test("caches a prepared base per store and downloads it again for another store", async () => {
		const { sandbox, base, prepared, store, scoped } = await preparedBase();
		assert.equal(prepared.localBasePath, cachedBaseImagePath(scoped, base.rawSha256, base.imageFormat));
		if (process.platform !== "win32") assert.equal(statSync(prepared.localBasePath).mode & 0o777, 0o444);

		const hit = await ensureLocalBaseImage(store, base, { baseCacheDir: sandbox.baseCacheDir });
		assert.deepEqual(hit, { filePath: prepared.localBasePath, cacheHit: true });

		const mirror = join(sandbox.root, "mirror");
		cpSync(sandbox.storeDir, mirror, { recursive: true });
		const other = await openStore(sandbox, mirror);
		const events: SnapshotRestoreProgress[] = [];
		const miss = await ensureLocalBaseImage(other, base, {
			baseCacheDir: sandbox.baseCacheDir,
			onProgress: (p) => events.push(p),
		});
		assert.equal(miss.cacheHit, false);
		assert.equal(
			miss.filePath,
			cachedBaseImagePath(baseCacheDirForStore(sandbox.baseCacheDir, other.url), base.rawSha256, base.imageFormat),
		);
		assert.notEqual(miss.filePath, prepared.localBasePath);
		assert.deepEqual(readFileSync(miss.filePath), readFileSync(prepared.localBasePath));
		if (process.platform !== "win32") assert.equal(statSync(miss.filePath).mode & 0o777, 0o444);
		assert.deepEqual(events, [
			{ phase: "base-download", bytesDone: 0, bytesTotal: base.compactBytes, filesDone: 0, filesTotal: 1 },
			{
				phase: "base-download",
				bytesDone: base.compactBytes,
				bytesTotal: base.compactBytes,
				filesDone: 1,
				filesTotal: 1,
			},
		]);
		assert.deepEqual(readdirSync(join(sandbox.baseCacheDir, ".tmp")), []);
	});

	test("re-hashes on request and replaces a cached image that was changed", async () => {
		const { sandbox, base, prepared, store } = await preparedBase();
		const verified = await ensureLocalBaseImage(store, base, {
			baseCacheDir: sandbox.baseCacheDir,
			verifyBase: true,
		});
		assert.deepEqual(verified, { filePath: prepared.localBasePath, cacheHit: true });

		if (process.platform !== "win32") chmodSync(prepared.localBasePath, 0o644);
		writeImageBlock(prepared.localBasePath, BLOCK * 2, 0xfe);
		const replaced = await ensureLocalBaseImage(store, base, { baseCacheDir: sandbox.baseCacheDir });
		assert.equal(replaced.cacheHit, false);
		assert.equal(sha256Bytes(readFileSync(replaced.filePath)), base.rawSha256);

		rmSync(prepared.localBasePath, { force: true });
		const redownloaded = await ensureLocalBaseImage(store, base, { baseCacheDir: sandbox.baseCacheDir });
		assert.equal(redownloaded.cacheHit, false);
		assert.ok(existsSync(prepared.localBasePath));
	});

	test.skipIf(process.platform === "win32")(
		"keeps a re-hashed image that only had its permissions changed",
		async () => {
			const { sandbox, base, prepared, store } = await preparedBase();
			chmodSync(prepared.localBasePath, 0o644);
			const kept = await ensureLocalBaseImage(store, base, { baseCacheDir: sandbox.baseCacheDir });
			assert.deepEqual(kept, { filePath: prepared.localBasePath, cacheHit: true });
			assert.equal(statSync(prepared.localBasePath).mode & 0o777, 0o444);
			const again = await ensureLocalBaseImage(store, base, { baseCacheDir: sandbox.baseCacheDir });
			assert.equal(again.cacheHit, true);
		},
	);

	test("refuses an invalid base before touching the cache", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-invalid-");
		const store = await openStore(sandbox);
		const { base } = await preparedBase();
		await assert.rejects(
			ensureLocalBaseImage(store, { ...base, rawSha256: "../escape" }, { baseCacheDir: sandbox.baseCacheDir }),
			snapshotErrorWith(
				"corrupt",
				"Prepared base in snapshot metadata is invalid: rawSha256 is not a SHA-256. Prepare the base again with `atomic snapshots base create --repo <url>` and use the base ID it prints.",
			),
		);
		assert.equal(existsSync(sandbox.baseCacheDir), false);
	});

	test("reports a missing base object and an object for a different image size", async () => {
		const { sandbox, base, store } = await preparedBase();
		const fresh = join(sandbox.root, "fresh-cache");
		rmSync(join(sandbox.storeDir, ...base.compactKey.split("/")));
		await assert.rejects(
			ensureLocalBaseImage(store, base, { baseCacheDir: fresh }),
			snapshotErrorWith(
				"base-unavailable",
				`Base image object "${base.compactKey}" for base "${base.baseId}" is missing from snapshot storage.`,
			),
		);
		assert.deepEqual(readdirSync(join(fresh, ".tmp")), []);
	});

	test("refuses a base object whose header describes a different image", async () => {
		const { sandbox, base, store } = await preparedBase();
		const fresh = join(sandbox.root, "fresh-cache");
		const smaller = { ...base, imageBytes: base.imageBytes - BLOCK };
		await assert.rejects(
			ensureLocalBaseImage(store, smaller, { baseCacheDir: fresh }),
			snapshotErrorWith(
				"corrupt",
				`Base image object "${base.compactKey}" for base "${base.baseId}" describes a ${base.imageBytes}-byte image ` +
					`with a 0-byte base, but the base is a ${smaller.imageBytes}-byte image with no base.`,
			),
		);
		const scoped = baseCacheDirForStore(fresh, store.url);
		assert.deepEqual(existsSync(scoped) ? readdirSync(scoped).filter((name) => !name.startsWith(".")) : [], []);
	});
});

describe("background re-verification of cached bases", () => {
	test("skips a recently verified base and checks it once a day", async () => {
		const { base, scoped, prepared } = await preparedBase();
		const stampPath = join(scoped, `${base.rawSha256}.stamp.json`);
		const verifiedAt = (JSON.parse(readFileSync(stampPath, "utf8")) as { verifiedAtMs: number }).verifiedAtMs;

		assert.equal(
			await reverifyCachedBaseIfDue(scoped, base.rawSha256, base.imageFormat, verifiedAt + DAY_MS - 1),
			"skipped",
		);
		assert.equal(await reverifyCachedBaseIfDue(scoped, base.rawSha256, base.imageFormat, verifiedAt + DAY_MS), "ok");
		const restamped = JSON.parse(readFileSync(stampPath, "utf8")) as { verifiedAtMs: number };
		assert.equal(restamped.verifiedAtMs, verifiedAt + DAY_MS);
		assert.equal(
			await reverifyCachedBaseIfDue(scoped, base.rawSha256, base.imageFormat, verifiedAt + 2 * DAY_MS - 1),
			"skipped",
		);

		if (process.platform !== "win32") chmodSync(prepared.localBasePath, 0o644);
		writeImageBlock(prepared.localBasePath, BLOCK, 0x99);
		assert.equal(
			await reverifyCachedBaseIfDue(scoped, base.rawSha256, base.imageFormat, verifiedAt + 3 * DAY_MS),
			"evicted",
		);
		assert.equal(existsSync(prepared.localBasePath), false);
		assert.equal(existsSync(stampPath), false);
		assert.equal(
			await reverifyCachedBaseIfDue(scoped, base.rawSha256, base.imageFormat, verifiedAt + 4 * DAY_MS),
			"skipped",
		);
	});

	test("re-verifies stamps without a time and skips an image that vanished", async () => {
		const { base, scoped, prepared } = await preparedBase();
		const stampPath = join(scoped, `${base.rawSha256}.stamp.json`);
		const stamp = JSON.parse(readFileSync(stampPath, "utf8")) as Record<string, unknown>;
		delete stamp.verifiedAtMs;
		writeFileSync(stampPath, JSON.stringify(stamp));
		assert.equal(await reverifyCachedBaseIfDue(scoped, base.rawSha256, base.imageFormat), "ok");

		rmSync(prepared.localBasePath, { force: true });
		writeFileSync(stampPath, JSON.stringify(stamp));
		assert.equal(await reverifyCachedBaseIfDue(scoped, base.rawSha256, base.imageFormat), "skipped");
	});

	test("ignores stamps that are missing a field", async () => {
		const { base, scoped } = await preparedBase();
		const stampPath = join(scoped, `${base.rawSha256}.stamp.json`);
		const stamp = JSON.parse(readFileSync(stampPath, "utf8")) as Record<string, unknown>;
		for (const field of ["version", "rawSha256", "imageBytes", "dev", "ino", "size", "mtimeNs", "ctimeNs", "mode"]) {
			const broken = { ...stamp, verifiedAtMs: 0, [field]: field === "version" ? 2 : null };
			writeFileSync(stampPath, JSON.stringify(broken));
			assert.equal(
				await reverifyCachedBaseIfDue(scoped, base.rawSha256, base.imageFormat, DAY_MS * 1000),
				"skipped",
				field,
			);
		}
		writeFileSync(stampPath, "{ not json");
		assert.equal(await reverifyCachedBaseIfDue(scoped, base.rawSha256, base.imageFormat, DAY_MS * 1000), "skipped");
	});

	test("host verify says how many bases are cached, which are due, and how to check the rest now", async () => {
		const { sandbox } = await preparedBase();
		const verify = async (args: readonly string[], baseCacheDir: string) => {
			const lines: string[] = [];
			const code = await runSnapshotsCommand(["host", "verify", ...args], {
				cwd: sandbox.root,
				agentDir: sandbox.agentDir,
				env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env", ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: baseCacheDir },
				stdout: (line) => lines.push(line),
				stderr: (line) => lines.push(line),
			});
			assert.equal(code, 0);
			return lines.join("\n");
		};
		const dir = sandbox.baseCacheDir;
		assert.equal(
			await verify([], dir),
			`Checked 0 of 1 cached base image(s) in ${dir}: 0 intact, 0 removed because they no longer matched their recorded hash (they are downloaded again when needed). 1 was checked in the last 24 hours and isn't due yet; run \`atomic snapshots host verify --all\` to check it now.`,
		);
		assert.equal(
			await verify(["--all"], dir),
			`Checked 1 of 1 cached base image(s) in ${dir}: 1 intact, 0 removed because they no longer matched their recorded hash (they are downloaded again when needed).`,
		);
		const empty = join(sandbox.root, "no-bases-yet");
		assert.equal(await verify([], empty), `No base images are cached in ${empty}.`);
	});

	test("checks every cached base on demand and counts what it evicts", async () => {
		const { sandbox, base, prepared } = await preparedBase();
		assert.deepEqual(await verifyLocalBaseCache(join(sandbox.root, "no-cache-here")), {
			cached: 0,
			checked: 0,
			valid: 0,
			evicted: 0,
		});
		assert.deepEqual(await verifyLocalBaseCache(sandbox.baseCacheDir), {
			cached: 1,
			checked: 0,
			valid: 0,
			evicted: 0,
		});
		assert.deepEqual(await verifyLocalBaseCache(sandbox.baseCacheDir, { all: true }), {
			cached: 1,
			checked: 1,
			valid: 1,
			evicted: 0,
		});

		mkdirSync(join(sandbox.baseCacheDir, "not-a-store-folder"), { recursive: true });
		writeFileSync(join(sandbox.baseCacheDir, "not-a-store-folder", `${base.rawSha256}.stamp.json`), "{}");
		writeFileSync(join(sandbox.baseCacheDir, "notes.stamp.json"), "{}");
		if (process.platform !== "win32") chmodSync(prepared.localBasePath, 0o644);
		writeImageBlock(prepared.localBasePath, BLOCK, 0x98);
		assert.deepEqual(await verifyLocalBaseCache(sandbox.baseCacheDir, { all: true }), {
			cached: 1,
			checked: 1,
			valid: 0,
			evicted: 1,
		});
		assert.equal(existsSync(prepared.localBasePath), false);

		const controller = new AbortController();
		controller.abort(new Error("stop"));
		const again = await preparedBase();
		await assert.rejects(
			verifyLocalBaseCache(again.sandbox.baseCacheDir, { all: true, signal: controller.signal }),
			/stop/u,
		);
	});
});

describe("preparing a base", () => {
	test("reuses the record already published for the same image", async () => {
		const { sandbox, mock, base } = await preparedBase();
		const again = await prepareTestBase(sandbox, mock.controller);
		assert.deepEqual(again.base, base);

		rmSync(join(sandbox.storeDir, ...base.compactKey.split("/")));
		const rebuilt = await prepareTestBase(sandbox, mock.controller);
		assert.deepEqual(rebuilt.base, base);
		assert.ok(existsSync(join(sandbox.storeDir, ...base.compactKey.split("/"))));
	});

	test("records the blueprint and a default environment hash", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-meta-");
		const mock = createMockMount();
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			blueprintHash: "bp-1",
			snapshots: snapshotSettings(sandbox, mock.controller),
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(prepared.base.blueprintHash, "bp-1");
		assert.equal(prepared.base.envHash, computeDefaultEnvHash("bp-1"));
		assert.equal(prepared.base.os, process.platform);
		assert.equal(prepared.base.arch, process.arch);
		assert.equal(prepared.base.version, 1);
		assert.equal(prepared.base.repoUrl, undefined);
		assert.equal(prepared.base.head, undefined);
	});

	test("prepares from a private copy of a source image", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-src-");
		const mock = createMockMount();
		const source = join(sandbox.root, "source.img");
		writeFileSync(source, Buffer.alloc(8 * BLOCK, 0x5a));
		const prepared = await prepareSnapshotBase({
			sourceImagePath: source,
			snapshots: snapshotSettings(sandbox, mock.controller),
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(prepared.base.imageBytes, 8 * BLOCK);
		writeFileSync(source, Buffer.alloc(8 * BLOCK, 0x00));
		assert.deepEqual(readFileSync(prepared.localBasePath), Buffer.alloc(8 * BLOCK, 0x5a));
		assert.deepEqual(mock.calls, []);
	});

	test("runs setup inside the mounted image and unmounts even when setup fails", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-setup-");
		const mock = createMockMount();
		let seen: string | undefined;
		await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			setup: (mountPoint) => {
				seen = mountPoint;
				assert.equal(mock.mounted.has(mountPoint), true);
			},
			snapshots: snapshotSettings(sandbox, mock.controller),
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.ok(seen);
		assert.equal(mock.mounted.size, 0);

		await assert.rejects(
			prepareSnapshotBase({
				imageSizeBytes: IMAGE_BYTES,
				setup: () => {
					throw new Error("setup broke");
				},
				snapshots: snapshotSettings(sandbox, mock.controller),
				agentDir: sandbox.agentDir,
				env: {},
			}),
			/setup broke/u,
		);
		assert.equal(mock.mounted.size, 0);
		assert.deepEqual(readdirSync(join(sandbox.baseCacheDir, ".tmp")), []);
	});

	test("needs a controller that can create images", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-nocreate-");
		await assert.rejects(
			prepareSnapshotBase({
				imageSizeBytes: IMAGE_BYTES,
				snapshots: {
					...snapshotSettings(sandbox, { mount: async () => {}, unmount: async () => {} }),
				},
				agentDir: sandbox.agentDir,
				env: {},
			}),
			snapshotErrorWith("io", "Configured mountController does not implement createImage()."),
		);
	});

	test.skipIf(process.platform === "win32")("records the cloned commit and a cleaned remote", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-git-");
		const mock = createMockMount();
		const repo = join(sandbox.root, "repo");
		mkdirSync(repo);
		const git = (...args: string[]) =>
			execFileSync(
				"git",
				["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args],
				{
					cwd: repo,
					encoding: "utf8",
				},
			).trim();
		git("init", "-q", "-b", "main");
		writeFileSync(join(repo, "a.txt"), "one");
		git("add", ".");
		git("commit", "-q", "-m", "one");
		const first = git("rev-parse", "HEAD");
		writeFileSync(join(repo, "a.txt"), "two");
		git("commit", "-q", "-am", "two");
		const second = git("rev-parse", "HEAD");
		const settings = snapshotSettings(sandbox, mock.controller);
		const common = {
			imageSizeBytes: IMAGE_BYTES,
			snapshots: settings,
			agentDir: sandbox.agentDir,
			env: { PATH: process.env.PATH ?? "" },
		};

		const byBranch = await prepareSnapshotBase({ ...common, repoUrl: repo, ref: "main" });
		assert.equal(byBranch.base.head, second);
		assert.equal(byBranch.base.repoUrl, repo);

		const other = createSnapshotSandbox("atomic-base-git-commit-");
		const byCommit = await prepareSnapshotBase({
			...common,
			snapshots: snapshotSettings(other, mock.controller),
			agentDir: other.agentDir,
			repoUrl: repo,
			ref: first,
		});
		assert.equal(byCommit.base.head, first);

		await assert.rejects(
			prepareSnapshotBase({ ...common, repoUrl: repo, ref: "no-such-ref" }),
			snapshotErrorWith("io", `Base ref "no-such-ref" is not a branch, tag or commit of "${repo}".`),
		);
		const missing = join(sandbox.root, "missing-repo");
		await assert.rejects(
			prepareSnapshotBase({ ...common, repoUrl: missing }),
			snapshotErrorWith(
				"io",
				new RegExp(`^Failed to fetch base repository "${missing.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}": `, "u"),
			),
		);
		await assert.rejects(
			prepareSnapshotBase({ ...common, repoUrl: missing, ref: "main" }),
			snapshotErrorWith("io", /^Failed to fetch base repository /u),
		);
		await assert.rejects(
			prepareSnapshotBase({ ...common, repoUrl: repo, ref: "--upload-pack=touch" }),
			snapshotErrorWith("invalid-setting", 'Base ref "--upload-pack=touch" is not a branch, tag or commit name.'),
		);
		assert.equal(mock.mounted.size, 0);
	});
});

describe.skipIf(process.platform === "win32")("base create for a repository source it prepared before", () => {
	/** A mock controller whose new images differ like real file systems do (each gets its own volume ID). */
	function controllerWithVolumeIds() {
		const mock = createMockMount();
		const createImage = mock.controller.createImage!;
		mock.controller.createImage = async (options) => {
			await createImage(options);
			const volumeId = randomBytes(16);
			const fd = openSync(options.imagePath, "r+");
			try {
				writeSync(fd, volumeId, 0, volumeId.length, BLOCK * 2);
			} finally {
				closeSync(fd);
			}
		};
		return mock;
	}

	function gitRepo(root: string) {
		const repo = join(root, "repo");
		mkdirSync(repo);
		const git = (...args: string[]) =>
			execFileSync(
				"git",
				["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args],
				{ cwd: repo, encoding: "utf8" },
			).trim();
		git("init", "-q", "-b", "main");
		writeFileSync(join(repo, "a.txt"), "one");
		git("add", ".");
		git("commit", "-q", "-m", "one");
		return { repo, git };
	}

	function baseRecords(sandbox: SnapshotSandbox): string[] {
		return readdirSync(join(sandbox.storeDir, "bases")).filter((name) => name.endsWith(".json"));
	}

	test("a second create for the same commit returns the first base without uploading another", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-reuse-");
		const { repo, git } = gitRepo(sandbox.root);
		const common = {
			imageSizeBytes: IMAGE_BYTES,
			snapshots: snapshotSettings(sandbox, controllerWithVolumeIds().controller),
			agentDir: sandbox.agentDir,
			env: { PATH: process.env.PATH ?? "" },
			repoUrl: repo,
			ref: "main",
		};
		const firstSteps: string[] = [];
		const first = await prepareSnapshotBase({ ...common, onProgress: (step) => firstSteps.push(step.phase) });
		assert.equal(first.reused, false);
		assert.deepEqual(firstSteps, ["creating-image", "checking-out", "hashing", "packing", "uploading", "caching"]);

		const secondSteps: SnapshotBaseProgress[] = [];
		const second = await prepareSnapshotBase({ ...common, onProgress: (step) => secondSteps.push(step) });
		assert.equal(second.reused, true);
		assert.equal(second.base.baseId, first.base.baseId);
		assert.equal(second.localBasePath, first.localBasePath);
		assert.deepEqual(secondSteps, [
			{ phase: "creating-image", bytes: IMAGE_BYTES },
			{ phase: "checking-out" },
			{ phase: "reusing", baseId: first.base.baseId },
		]);
		assert.deepEqual(baseRecords(sandbox), [`${first.base.baseId}.json`]);

		writeFileSync(join(repo, "a.txt"), "two");
		git("commit", "-q", "-am", "two");
		const third = await prepareSnapshotBase(common);
		assert.equal(third.reused, false);
		assert.notEqual(third.base.baseId, first.base.baseId);
		assert.equal(third.base.head, git("rev-parse", "HEAD"));
	});

	test("the same commit checked out detached, or in an image of another size, is another source", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-reuse-other-");
		const { repo, git } = gitRepo(sandbox.root);
		const common = {
			imageSizeBytes: IMAGE_BYTES,
			snapshots: snapshotSettings(sandbox, controllerWithVolumeIds().controller),
			agentDir: sandbox.agentDir,
			env: { PATH: process.env.PATH ?? "" },
			repoUrl: repo,
		};
		const onBranch = await prepareSnapshotBase({ ...common, ref: "main" });
		const detached = await prepareSnapshotBase({ ...common, ref: git("rev-parse", "HEAD") });
		assert.equal(detached.reused, false);
		assert.notEqual(detached.base.baseId, onBranch.base.baseId);
		const smaller = await prepareSnapshotBase({ ...common, ref: "main", imageSizeBytes: IMAGE_BYTES / 2 });
		assert.equal(smaller.reused, false);
		assert.notEqual(smaller.base.baseId, onBranch.base.baseId);
		assert.equal((await prepareSnapshotBase({ ...common, ref: "main" })).base.baseId, onBranch.base.baseId);
	});

	test("after its base record is deleted, a create makes a new base and the next create reuses that one", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-reuse-stale-");
		const { repo } = gitRepo(sandbox.root);
		const common = {
			imageSizeBytes: IMAGE_BYTES,
			snapshots: snapshotSettings(sandbox, controllerWithVolumeIds().controller),
			agentDir: sandbox.agentDir,
			env: { PATH: process.env.PATH ?? "" },
			repoUrl: repo,
			ref: "main",
		};
		const first = await prepareSnapshotBase(common);
		rmSync(join(sandbox.storeDir, baseMetadataObjectKey(first.base.baseId)));
		const rebuilt = await prepareSnapshotBase(common);
		assert.equal(rebuilt.reused, false);
		assert.notEqual(rebuilt.base.baseId, first.base.baseId);
		const again = await prepareSnapshotBase(common);
		assert.equal(again.reused, true);
		assert.equal(again.base.baseId, rebuilt.base.baseId);
	});

	test("with rebuild, a create makes a new base for a source that has one, and later creates reuse the new base", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-rebuild-");
		const { repo } = gitRepo(sandbox.root);
		const common = {
			imageSizeBytes: IMAGE_BYTES,
			snapshots: snapshotSettings(sandbox, controllerWithVolumeIds().controller),
			agentDir: sandbox.agentDir,
			env: { PATH: process.env.PATH ?? "" },
			repoUrl: repo,
			ref: "main",
		};
		const first = await prepareSnapshotBase(common);
		assert.equal(first.replacedBaseId, undefined);
		const rebuilt = await prepareSnapshotBase({ ...common, rebuild: true });
		assert.equal(rebuilt.reused, false);
		assert.notEqual(rebuilt.base.baseId, first.base.baseId);
		// It names the base it replaced, so a host knows which worktrees still use the earlier one.
		assert.equal(rebuilt.replacedBaseId, first.base.baseId);
		const again = await prepareSnapshotBase(common);
		assert.equal(again.reused, true);
		assert.equal(again.base.baseId, rebuilt.base.baseId);
		assert.equal(again.replacedBaseId, undefined);
		// The earlier base stays stored for the worktrees made from it.
		assert.deepEqual(
			baseRecords(sandbox).sort(),
			[`${first.base.baseId}.json`, `${rebuilt.base.baseId}.json`].sort(),
		);
	});

	test("with rebuild, a create whose source record another create changed meanwhile names no replaced base", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-rebuild-raced-");
		const { repo } = gitRepo(sandbox.root);
		const common = {
			imageSizeBytes: IMAGE_BYTES,
			snapshots: snapshotSettings(sandbox, controllerWithVolumeIds().controller),
			agentDir: sandbox.agentDir,
			env: { PATH: process.env.PATH ?? "" },
			repoUrl: repo,
			ref: "main",
		};
		const first = await prepareSnapshotBase(common);
		const sources = join(sandbox.storeDir, "bases", "sources");
		const [name] = readdirSync(sources);
		const recordPath = join(sources, name!);
		const rebuilt = await prepareSnapshotBase({
			...common,
			rebuild: true,
			onProgress: (step) => {
				// Another create rewrites the source's record while this one uploads its base.
				if (step.phase !== "uploading") return;
				const record = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
				writeFileSync(recordPath, JSON.stringify({ ...record, createdAt: "2026-01-01T00:00:00.000Z" }));
			},
		});
		assert.equal(rebuilt.reused, false);
		assert.equal(rebuilt.replacedBaseId, undefined);
		// The other create's record stays, so later creates still return the first base.
		assert.equal((JSON.parse(readFileSync(recordPath, "utf8")) as { baseId: string }).baseId, first.base.baseId);
		assert.equal((await prepareSnapshotBase(common)).base.baseId, first.base.baseId);
	});

	test("rebuild refuses a base that is never looked up by its source, before anything is made", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-rebuild-refused-");
		const mock = controllerWithVolumeIds();
		const common = {
			imageSizeBytes: IMAGE_BYTES,
			snapshots: snapshotSettings(sandbox, mock.controller),
			agentDir: sandbox.agentDir,
			env: { PATH: process.env.PATH ?? "" },
			rebuild: true,
		};
		const source = join(sandbox.root, "source.img");
		writeFileSync(source, Buffer.alloc(IMAGE_BYTES, 0x20));
		for (const options of [
			{ sourceImagePath: source },
			{ setup: () => {} },
			{ repoUrl: gitRepo(sandbox.root).repo, setup: () => {} },
		]) {
			await assert.rejects(prepareSnapshotBase({ ...common, ...options }), (error: unknown) => {
				assert.equal((error as { code?: string }).code, "invalid-setting");
				assert.match((error as Error).message, /rebuild/u);
				return true;
			});
		}
		assert.deepEqual(mock.calls, []);
	});

	test("a source record that is malformed, not an object or too large is replaced by the next create's base", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-reuse-malformed-");
		const { repo } = gitRepo(sandbox.root);
		const common = {
			imageSizeBytes: IMAGE_BYTES,
			snapshots: snapshotSettings(sandbox, controllerWithVolumeIds().controller),
			agentDir: sandbox.agentDir,
			env: { PATH: process.env.PATH ?? "" },
			repoUrl: repo,
			ref: "main",
		};
		await prepareSnapshotBase(common);
		const sourcesDir = join(sandbox.storeDir, "bases", "sources");
		const [record] = readdirSync(sourcesDir).filter((name) => name.endsWith(".json"));
		assert.ok(record);
		for (const body of ["null", "[]", "42", '"base"', "{", `{"version":1,"pad":"${" ".repeat(70 * 1024)}"}`]) {
			writeFileSync(join(sourcesDir, record), body);
			const rebuilt = await prepareSnapshotBase(common);
			assert.equal(rebuilt.reused, false, body.slice(0, 20));
			const again = await prepareSnapshotBase(common);
			assert.equal(again.reused, true, body.slice(0, 20));
			assert.equal(again.base.baseId, rebuilt.base.baseId, body.slice(0, 20));
		}
	});

	test("two creates at once each finish with a base, and later creates reuse one of them", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-reuse-race-");
		const { repo } = gitRepo(sandbox.root);
		const common = {
			imageSizeBytes: IMAGE_BYTES,
			snapshots: snapshotSettings(sandbox, controllerWithVolumeIds().controller),
			agentDir: sandbox.agentDir,
			env: { PATH: process.env.PATH ?? "" },
			repoUrl: repo,
			ref: "main",
		};
		const [a, b] = await Promise.all([prepareSnapshotBase(common), prepareSnapshotBase(common)]);
		const later = await prepareSnapshotBase(common);
		assert.equal(later.reused, true);
		assert.ok([a.base.baseId, b.base.baseId].includes(later.base.baseId), later.base.baseId);
		assert.equal((await prepareSnapshotBase(common)).base.baseId, later.base.baseId);
	});
});
