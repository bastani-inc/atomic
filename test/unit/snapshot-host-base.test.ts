import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statfsSync,
	statSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import {
	LocalSnapshotObjectStore,
	openSnapshotObjectStore,
	registerSnapshotObjectStoreProvider,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	baseCacheDirForStore,
	cachedBaseImagePath,
	checkpointSnapshotBase,
	fetchSnapshotBase,
	isSnapshotError,
	loadBaseRefFromStore,
	loadNativeBlockdiff,
	publishSnapshotBaseFromDescriptor,
	publishSnapshotBaseFromHandle,
	releaseSnapshotBaseCheckpoint,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	assertNoSecretsInChangedRanges,
	readSecretScanValues,
} from "../../packages/coding-agent/src/core/snapshots/secret-scan.js";
import {
	BLOCK,
	createSnapshotSandbox,
	IMAGE_BYTES,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";
import { startStandInMountHelper } from "../helpers/stand-in-mount-helper.js";

const stores: SnapshotObjectStore[] = [];
const servers: Server[] = [];
const fds: number[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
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

function snapshotError(code: string, message: RegExp): (error: unknown) => boolean {
	return (error) => isSnapshotError(error) && error.code === code && message.test(error.message);
}

async function openStore(sandbox: SnapshotSandbox): Promise<SnapshotObjectStore> {
	const store = await openSnapshotObjectStore({ url: sandbox.storeUrl, cacheMaxBytes: 0 });
	stores.push(store);
	return store;
}

/** A sparse 16 MiB image with three written blocks, as a builder's checkpoint clone would be. */
function writeBuilderImage(sandbox: SnapshotSandbox, name = "clone.img"): { path: string; sha256: string } {
	mkdirSync(sandbox.imageDir, { recursive: true });
	const path = join(sandbox.imageDir, name);
	writeFileSync(path, "");
	truncateSync(path, IMAGE_BYTES);
	writeImageBlock(path, 0, 0x11);
	writeImageBlock(path, 37 * BLOCK, 0x22);
	writeImageBlock(path, IMAGE_BYTES - BLOCK, 0x33);
	return { path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
}

/** Runs `run` while counting the image packs (native `.bdiff` creations) it starts. */
async function countingPacks(run: () => Promise<unknown>): Promise<number> {
	const native = loadNativeBlockdiff();
	const create = native.blockdiffCreate;
	let packs = 0;
	native.blockdiffCreate = ((...args: Parameters<typeof create>) => {
		packs += 1;
		return create(...args);
	}) as typeof create;
	try {
		await run();
	} finally {
		native.blockdiffCreate = create;
	}
	return packs;
}

/** Writes `text` into an existing image at `offset`, keeping its size. */
function writeAt(path: string, offset: number, text: string): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, Buffer.from(text), 0, Buffer.byteLength(text), offset);
	} finally {
		closeSync(fd);
	}
}

/** A secrets file the scan accepts: mode 0600, owned by this user. */
function writeSecretsFile(sandbox: SnapshotSandbox, values: readonly string[], mode = 0o600): string {
	const path = join(sandbox.root, `secrets-${Math.random().toString(16).slice(2)}.json`);
	writeFileSync(path, JSON.stringify({ values }), { mode });
	chmodSync(path, mode);
	return path;
}

/** Every file under `dir`, relative to it. */
function filesUnder(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
		.sort();
}

function openReadOnly(path: string): number {
	const fd = openSync(path, "r");
	fds.push(fd);
	return fd;
}

const runsAsRoot = typeof process.getuid === "function" && process.getuid() === 0;

/**
 * Whether a fetched base may be placed under this machine's temporary folder: on Linux, with it and every folder above
 * it on ext4, XFS, btrfs or tmpfs (a container's overlayfs root, for one, is refused).
 */
function fetchPlacesUnderTmpdir(): boolean {
	if (process.platform !== "linux") return false;
	const placeable = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994]);
	for (let folder = realpathSync(tmpdir()); ; folder = dirname(folder)) {
		if (!placeable.has(statfsSync(folder).type)) return false;
		if (dirname(folder) === folder) return true;
	}
}
const canPlaceFetchedBase = fetchPlacesUnderTmpdir();

// A mount helper hands a descriptor over through SCM_RIGHTS, on Linux and macOS only.
describe("publishing a base from a read-only descriptor", () => {
	test.skipIf(process.platform !== "linux" || runsAsRoot)(
		"publishes the bytes read through the descriptor, never reopening a path, and leaves the descriptor open",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-base-");
			const image = writeBuilderImage(sandbox);
			const fd = openReadOnly(image.path);
			// Any reopen, by its path or through /proc/self/fd/<fd>, re-checks permissions and fails from here on.
			chmodSync(image.path, 0o000);
			const store = await openStore(sandbox);

			const published = await publishSnapshotBaseFromDescriptor(store, {
				fd,
				tempDir: join(sandbox.root, "tmp"),
				compression: "zstd",
				format: "xfs-raw",
				envHash: "sha256:env",
				repoUrl: "https://example.com/o/r.git",
				head: "a".repeat(40),
			});

			assert.equal(published.reused, false);
			assert.equal(published.base.rawSha256, image.sha256);
			assert.equal(published.base.imageBytes, IMAGE_BYTES);
			assert.match(published.base.baseId, /^base-[0-9a-f]{32}$/u);
			assert.equal(published.base.envHash, "sha256:env");
			assert.equal(published.base.head, "a".repeat(40));
			assert.deepEqual(await loadBaseRefFromStore(store, published.base.baseId), published.base);
			assert.equal(fstatSync(fd).size, IMAGE_BYTES);
			// Fetching it back needs a folder a fetch may place a file in (not a container's overlayfs).
			if (!canPlaceFetchedBase) return;

			chmodSync(image.path, 0o444);
			const output = join(sandbox.root, "helper-images", "host-base-1.img");
			const fetched = await fetchSnapshotBase({
				expected: {
					baseId: published.base.baseId,
					rawSha256: image.sha256,
					compactSha256: published.base.compactSha256,
				},
				output,
				snapshots: { storage: sandbox.storeUrl, baseCacheDir: sandbox.baseCacheDir },
				agentDir: sandbox.agentDir,
				env: {},
			});
			assert.equal(fetched.alreadyPresent, false);
			assert.equal(createHash("sha256").update(readFileSync(output)).digest("hex"), image.sha256);
			assert.equal(statSync(output).mode & 0o777, 0o444);
		},
	);

	test.skipIf(process.platform === "win32")(
		"reports an image already published as reused, and publishes nothing new",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-base-");
			const image = writeBuilderImage(sandbox);
			const store = await openStore(sandbox);
			const options = {
				tempDir: join(sandbox.root, "tmp"),
				compression: "none" as const,
				format: "xfs-raw" as const,
			};
			const first = await publishSnapshotBaseFromDescriptor(store, { ...options, fd: openReadOnly(image.path) });
			const second = await publishSnapshotBaseFromDescriptor(store, { ...options, fd: openReadOnly(image.path) });
			assert.equal(first.reused, false);
			assert.equal(second.reused, true);
			assert.deepEqual(second.base, first.base);
		},
	);

	test.skipIf(process.platform === "win32")(
		"refuses when the image changes while it is read, and publishes no base record",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-base-");
			const image = writeBuilderImage(sandbox);
			const store = await openStore(sandbox);
			const changing = new Proxy(store, {
				get(target, property, receiver) {
					const value = Reflect.get(target, property, receiver);
					if (property !== "get" || typeof value !== "function") return value;
					return (key: string, ...rest: unknown[]) => {
						if (key.startsWith("bases/")) appendFileSync(image.path, "x");
						return (value as (...args: unknown[]) => unknown).call(target, key, ...rest);
					};
				},
			});
			const packs = await countingPacks(() =>
				assert.rejects(
					publishSnapshotBaseFromDescriptor(changing, {
						fd: openReadOnly(image.path),
						tempDir: join(sandbox.root, "tmp"),
						compression: "none",
						format: "xfs-raw",
					}),
					(error) =>
						snapshotError("changed-during-save", /changed while it was read, so no base was published/u)(error) &&
						isSnapshotError(error) &&
						error.retryable,
				),
			);
			assert.equal(packs, 0, "the image was packed before the change was noticed");
			const basesDir = join(sandbox.storeDir, "bases");
			assert.deepEqual(existsSync(basesDir) ? readdirSync(basesDir) : [], []);
			assert.equal(existsSync(join(sandbox.storeDir, "data")), false);
		},
	);

	test.skipIf(process.platform === "win32")(
		"refuses an image already published whose object is gone, when it changes before it would be packed again",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-base-");
			const image = writeBuilderImage(sandbox);
			const store = await openStore(sandbox);
			const options = {
				tempDir: join(sandbox.root, "tmp"),
				compression: "none" as const,
				format: "xfs-raw" as const,
			};
			const first = await publishSnapshotBaseFromDescriptor(store, { ...options, fd: openReadOnly(image.path) });
			rmSync(join(sandbox.storeDir, first.base.compactKey));
			const changing = Object.assign(Object.create(store) as SnapshotObjectStore, {
				async touch(
					key: string,
					...rest: Parameters<SnapshotObjectStore["touch"]> extends [string, ...infer R] ? R : never
				) {
					appendFileSync(image.path, "x");
					return store.touch(key, ...rest);
				},
			});
			const packs = await countingPacks(() =>
				assert.rejects(
					publishSnapshotBaseFromDescriptor(changing, { ...options, fd: openReadOnly(image.path) }),
					snapshotError("changed-during-save", /changed while it was read, so no base was published/u),
				),
			);
			assert.equal(packs, 0, "the image was packed again before the change was noticed");
		},
	);

	test.skipIf(process.platform === "win32")(
		"stores no object for an image already published when the image changes while its object is packed again",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-base-");
			const image = writeBuilderImage(sandbox);
			const store = await openStore(sandbox);
			const options = {
				tempDir: join(sandbox.root, "tmp"),
				compression: "none" as const,
				format: "xfs-raw" as const,
			};
			const first = await publishSnapshotBaseFromDescriptor(store, { ...options, fd: openReadOnly(image.path) });
			const objectPath = join(sandbox.storeDir, first.base.compactKey);
			rmSync(objectPath);
			const native = loadNativeBlockdiff();
			const create = native.blockdiffCreate;
			native.blockdiffCreate = (async (...args: Parameters<typeof create>) => {
				const created = await create(...args);
				appendFileSync(image.path, "x");
				return created;
			}) as typeof create;
			try {
				await assert.rejects(
					publishSnapshotBaseFromDescriptor(store, { ...options, fd: openReadOnly(image.path) }),
					snapshotError("changed-during-save", /changed while it was read, so no base was published/u),
				);
			} finally {
				native.blockdiffCreate = create;
			}
			assert.equal(existsSync(objectPath), false);
		},
	);

	test("refuses a descriptor that is not a regular file", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-base-");
		const store = await openStore(sandbox);
		await assert.rejects(
			publishSnapshotBaseFromDescriptor(store, {
				fd: openReadOnly(sandbox.root),
				tempDir: join(sandbox.root, "tmp"),
				compression: "none",
				format: "xfs-raw",
			}),
			snapshotError("corrupt", /is not a regular file/u),
		);
	});

	// A sparse file costs no disk space, and reading 1 TiB of it would take far longer than this test may run.
	test.skipIf(process.platform === "win32")(
		"refuses an image over 1 TiB before reading any of it",
		async ({ signal }) => {
			const sandbox = createSnapshotSandbox("atomic-host-base-");
			mkdirSync(sandbox.imageDir, { recursive: true });
			const path = join(sandbox.imageDir, "huge.img");
			writeFileSync(path, "");
			truncateSync(path, 2 ** 40 + 4096);
			const store = await openStore(sandbox);
			const tempDir = join(sandbox.root, "tmp");
			await assert.rejects(
				publishSnapshotBaseFromDescriptor(store, {
					fd: openReadOnly(path),
					tempDir,
					compression: "none",
					format: "xfs-raw",
					signal,
				}),
				(error) =>
					isSnapshotError(error) &&
					error.code === "image-too-large" &&
					error.message ===
						"The base image is 1099511631872 bytes; prepared bases can be at most 1 TiB (1099511627776 bytes)." &&
					error.retryable === false,
			);
			assert.equal(existsSync(tempDir), false);
		},
		10_000,
	);

	// The image grows, sparsely, right before it is packed: after its size was checked and it was hashed.
	test.skipIf(process.platform === "win32")(
		"refuses an image that grows past 1 TiB as it is packed, before the pack reads it",
		async ({ signal }) => {
			const sandbox = createSnapshotSandbox("atomic-host-base-");
			const image = writeBuilderImage(sandbox);
			const store = await openStore(sandbox);
			const native = loadNativeBlockdiff();
			const create = native.blockdiffCreate;
			native.blockdiffCreate = ((...args: Parameters<typeof create>) => {
				truncateSync(image.path, 2 ** 40 + 4096);
				return create(...args);
			}) as typeof create;
			try {
				await assert.rejects(
					publishSnapshotBaseFromDescriptor(store, {
						fd: openReadOnly(image.path),
						tempDir: join(sandbox.root, "tmp"),
						compression: "none",
						format: "xfs-raw",
						signal,
					}),
					(error) =>
						isSnapshotError(error) &&
						error.code === "image-too-large" &&
						error.message ===
							"The base image grew past 1 TiB (1099511627776 bytes) while it was packed, so no base was published." &&
						error.retryable === false,
				);
			} finally {
				native.blockdiffCreate = create;
			}
			assert.equal(existsSync(join(sandbox.storeDir, "data")), false);
		},
		10_000,
	);
});

const TOKEN = "ghs_builderbase_5c1e9a7d23f04b68";

describe("publishing a base with a secret scan", () => {
	const publish = (store: SnapshotObjectStore, sandbox: SnapshotSandbox, path: string, values?: readonly string[]) =>
		publishSnapshotBaseFromDescriptor(store, {
			fd: openReadOnly(path),
			tempDir: join(sandbox.root, "tmp"),
			compression: "none",
			format: "xfs-raw",
			...(values !== undefined ? { secretValues: values.map((value) => Buffer.from(value)) } : {}),
		});

	// A base is published only from the descriptor a POSIX mount helper hands over: a Windows helper answers with a path,
	// which the publish refuses, and the native scanner reads a Windows HANDLE there, not a Node file descriptor.
	test.skipIf(process.platform === "win32")(
		"refuses a listed value in the image's last bytes with secret-in-diff, and stores nothing",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-base-");
			const image = writeBuilderImage(sandbox);
			writeAt(image.path, IMAGE_BYTES - TOKEN.length, TOKEN);
			const store = await openStore(sandbox);

			const refused = await publish(store, sandbox, image.path, ["unrelated-value", TOKEN]).then(
				() => undefined,
				(error: unknown) => error,
			);

			assert.ok(isSnapshotError(refused), String(refused));
			assert.equal(refused.code, "secret-in-diff");
			assert.equal(
				refused.message,
				`The publish found listed secret value #2 (UTF-8) at byte ${IMAGE_BYTES - TOKEN.length} of the base image, so ` +
					"nothing was published or recorded. Overwrite the value where it is, in the file that holds it, in the " +
					"machine that built the base: deleting the file leaves its bytes in the image's free space, where the next " +
					"scan finds them again. Or trim the image's free space there (for example `fstrim -a`). Then take a new " +
					"checkpoint and publish it with the same scan.",
			);
			assert.deepEqual(filesUnder(sandbox.storeDir), []);
		},
	);

	// Publishing a whole base, and a file's mode, need POSIX file semantics.
	test.skipIf(process.platform === "win32")(
		"refuses an image published before without a scan, and leaves its record as it was",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-base-");
			const image = writeBuilderImage(sandbox);
			writeAt(image.path, 37 * BLOCK + 512, `token=${TOKEN}\n`);
			const store = await openStore(sandbox);
			const first = await publish(store, sandbox, image.path);
			const stored = filesUnder(sandbox.storeDir);

			await assert.rejects(
				publish(store, sandbox, image.path, [TOKEN]),
				snapshotError(
					"secret-in-diff",
					/^The publish found listed secret value #1 \(UTF-8\) at byte 152070 of the base image,/u,
				),
			);

			assert.deepEqual(filesUnder(sandbox.storeDir), stored);
			assert.deepEqual(await loadBaseRefFromStore(store, first.base.baseId), first.base);
		},
	);

	// Publishing a whole base, and a file's mode, need POSIX file semantics.
	test.skipIf(process.platform === "win32")(
		"publishes the same base as without a scan when no listed value is in the image",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-base-");
			const image = writeBuilderImage(sandbox);
			const scanned = await publish(await openStore(sandbox), sandbox, image.path, [TOKEN]);
			const other = createSnapshotSandbox("atomic-host-base-");
			const plain = await publish(await openStore(other), other, image.path);

			assert.equal(scanned.reused, false);
			assert.equal(scanned.base.baseId, plain.base.baseId);
			assert.equal(scanned.base.compactSha256, plain.base.compactSha256);
		},
	);

	test("says the base image couldn't be read, and that nothing was published, when a read fails", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-base-");
		const image = join(sandbox.root, "short.img");
		writeFileSync(image, Buffer.alloc(BLOCK, 0x20));
		await assert.rejects(
			assertNoSecretsInChangedRanges({
				source: { path: image },
				purpose: "publish",
				ranges: [{ offset: 0, length: 2 * BLOCK }],
				size: 2 * BLOCK,
				values: [Buffer.from(TOKEN)],
			}),
			snapshotError(
				"io",
				/^The secret scan couldn't read the base image \(.*the image ended at byte \d+.*\), so nothing was published or recorded\.$/u,
			),
		);
	});

	test("refuses a value with half of a surrogate pair, saying nothing was published", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-base-");
		const path = writeSecretsFile(sandbox, [TOKEN, "half-\ud800-of-a-pair"]);
		await assert.rejects(
			readSecretScanValues(path, "publish"),
			snapshotError(
				"invalid-setting",
				/: value #2 is not valid Unicode text: it has half of a surrogate pair\. Nothing was published\.$/u,
			),
		);
	});

	// Publishing a whole base, and a file's mode, need POSIX file semantics.
	test.skipIf(process.platform === "win32")(
		"says nothing was published when the secrets file can't be used",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-base-");
			const path = writeSecretsFile(sandbox, [TOKEN], 0o644);
			await assert.rejects(
				readSecretScanValues(path, "publish"),
				snapshotError("invalid-setting", /: its mode is 644; it must be 600\. Nothing was published\.$/u),
			);
		},
	);
});

describe("fetching the base a host expects", () => {
	async function published(sandbox: SnapshotSandbox) {
		const image = writeBuilderImage(sandbox);
		const store = await openStore(sandbox);
		const { base } = await publishSnapshotBaseFromDescriptor(store, {
			fd: openReadOnly(image.path),
			tempDir: join(sandbox.root, "tmp"),
			compression: "zstd",
			format: "xfs-raw",
		});
		return { base, image, store };
	}

	const settings = (sandbox: SnapshotSandbox) => ({
		snapshots: { storage: sandbox.storeUrl, baseCacheDir: sandbox.baseCacheDir },
		agentDir: sandbox.agentDir,
		env: {},
	});

	test.skipIf(process.platform !== "linux")(
		"refuses a base whose record is not the expected one, and writes nothing",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-fetch-");
			const { base } = await published(sandbox);
			const output = join(sandbox.root, "out", "b.img");
			const wrong = [
				{ ...base, rawSha256: "0".repeat(64) },
				{ ...base, compactSha256: "1".repeat(64) },
			];
			for (const expected of wrong) {
				await assert.rejects(
					fetchSnapshotBase({
						...settings(sandbox),
						output,
						expected: {
							baseId: base.baseId,
							rawSha256: expected.rawSha256,
							compactSha256: expected.compactSha256,
						},
					}),
					snapshotError("wrong-base", /won't use it/u),
				);
			}
			await assert.rejects(
				fetchSnapshotBase({
					...settings(sandbox),
					output,
					expected: { baseId: `base-${"f".repeat(32)}`, rawSha256: base.rawSha256 },
				}),
				(error) => isSnapshotError(error),
			);
			assert.equal(existsSync(output), false);
		},
	);

	test.skipIf(!canPlaceFetchedBase)(
		"places a base only in a folder others can't rename files in, and writes nothing elsewhere",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-fetch-");
			const { base } = await published(sandbox);
			const expected = { baseId: base.baseId, rawSha256: base.rawSha256 };
			const shared = join(sandbox.root, "shared");
			mkdirSync(shared);
			chmodSync(shared, 0o777);
			await assert.rejects(
				fetchSnapshotBase({ ...settings(sandbox), output: join(shared, "b.img"), expected }),
				snapshotError("invalid-setting", /Other users can rename files in .* Run `chmod go-w /u),
			);
			assert.deepEqual(readdirSync(shared), []);

			// With the sticky bit, others can't rename what they don't own, as in /tmp.
			chmodSync(shared, 0o1777);
			const fetched = await fetchSnapshotBase({ ...settings(sandbox), output: join(shared, "b.img"), expected });
			assert.equal(fetched.alreadyPresent, false);
			assert.deepEqual(readdirSync(shared), ["b.img"]);

			// The fix is a command to paste, and it fixes that folder whatever its name.
			const oddName = join(sandbox.root, "it's $HOME -rf");
			mkdirSync(oddName);
			chmodSync(oddName, 0o777);
			const refusal = await fetchSnapshotBase({
				...settings(sandbox),
				output: join(oddName, "b.img"),
				expected,
			}).then(
				() => assert.fail("fetch placed a base in a folder others can write to"),
				(error: unknown) => error,
			);
			assert.ok(isSnapshotError(refusal), String(refusal));
			const fix = /Run `([^`]+)`/u.exec(refusal.message)?.[1] ?? "";
			assert.ok(fix.startsWith("chmod go-w -- "), refusal.message);
			execFileSync("sh", ["-c", fix], { cwd: sandbox.root, env: { ...process.env, HOME: sandbox.root } });
			assert.equal(statSync(oddName).mode & 0o7777, 0o755);
			assert.equal(
				(await fetchSnapshotBase({ ...settings(sandbox), output: join(oddName, "b.img"), expected }))
					.alreadyPresent,
				false,
			);

			// A group may hold other users, even the user's own primary group.
			const grouped = join(sandbox.root, "grouped");
			mkdirSync(grouped);
			chmodSync(grouped, 0o775);
			await assert.rejects(
				fetchSnapshotBase({ ...settings(sandbox), output: join(grouped, "nested", "b.img"), expected }),
				snapshotError("invalid-setting", /Other users can rename files in .* Run `chmod go-w /u),
			);
			assert.deepEqual(readdirSync(grouped), []);

			// /proc belongs to root and is read-only by mode, but it isn't a file system whose mode shows every right.
			await assert.rejects(
				fetchSnapshotBase({ ...settings(sandbox), output: join("/proc", "atomic-base", "b.img"), expected }),
				snapshotError("invalid-setting", /"\/proc" is on a file system \(type 0x9fa0\)/u),
			);
		},
	);

	test.skipIf(!canPlaceFetchedBase)(
		"places a base reached through a link in the folder the link names, after checking that folder",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-fetch-");
			const { base } = await published(sandbox);
			const expected = { baseId: base.baseId, rawSha256: base.rawSha256 };
			const real = join(sandbox.root, "real");
			mkdirSync(real, { mode: 0o755 });
			chmodSync(real, 0o755);
			symlinkSync(real, join(sandbox.root, "linked"));

			const fetched = await fetchSnapshotBase({
				...settings(sandbox),
				output: join(sandbox.root, "linked", "nested", "b.img"),
				expected,
			});
			assert.equal(fetched.path, join(realpathSync(real), "nested", "b.img"));
			// Made 0755 at most (the umask may take more away), so only its owner can change it.
			assert.equal(statSync(join(real, "nested")).mode & 0o022, 0);
			assert.equal(
				createHash("sha256")
					.update(readFileSync(join(real, "nested", "b.img")))
					.digest("hex"),
				base.rawSha256,
			);

			// A link to a folder others can rename files in is refused, and nothing is made there.
			const shared = join(sandbox.root, "shared");
			mkdirSync(shared);
			chmodSync(shared, 0o777);
			symlinkSync(shared, join(sandbox.root, "to-shared"));
			await assert.rejects(
				fetchSnapshotBase({
					...settings(sandbox),
					output: join(sandbox.root, "to-shared", "nested", "b.img"),
					expected,
				}),
				snapshotError("invalid-setting", /Other users can rename files in .* Run `chmod go-w /u),
			);
			assert.deepEqual(readdirSync(shared), []);
		},
	);

	test.skipIf(!canPlaceFetchedBase)(
		"leaves an exact read-only copy in place and never overwrites any other file",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-fetch-");
			const { base } = await published(sandbox);
			const output = join(sandbox.root, "out", "b.img");
			const expected = { baseId: base.baseId, rawSha256: base.rawSha256 };
			const first = await fetchSnapshotBase({ ...settings(sandbox), output, expected });
			const again = await fetchSnapshotBase({ ...settings(sandbox), output, expected });
			assert.equal(first.alreadyPresent, false);
			assert.equal(again.alreadyPresent, true);

			const other = join(sandbox.root, "out", "other.img");
			writeFileSync(other, "not a base");
			await assert.rejects(
				fetchSnapshotBase({ ...settings(sandbox), output: other, expected }),
				snapshotError("path-collision", /never overwrites it/u),
			);
			assert.equal(readFileSync(other, "utf8"), "not a base");

			// A link to that exact copy is still not the copy: it is refused and left as it is.
			const linked = join(sandbox.root, "out", "linked.img");
			symlinkSync(output, linked);
			await assert.rejects(
				fetchSnapshotBase({ ...settings(sandbox), output: linked, expected }),
				snapshotError("path-collision", /never overwrites it/u),
			);
			assert.equal(lstatSync(linked).isSymbolicLink(), true);
			assert.deepEqual(readdirSync(join(sandbox.root, "out")).sort(), ["b.img", "linked.img", "other.img"]);
			assert.equal(statSync(output).nlink, 1);
		},
	);

	/** `atomic snapshots host fetch` for `base` into `output`, with the sandbox's storage: its exit code and stderr. */
	async function hostFetch(sandbox: SnapshotSandbox, base: { baseId: string; rawSha256: string }, output: string) {
		const err: string[] = [];
		const code = await runSnapshotsCommand(
			[
				"host",
				"fetch",
				base.baseId,
				"--expect-raw-sha256",
				base.rawSha256,
				"--output",
				output,
				"--storage",
				sandbox.storeUrl,
			],
			{
				cwd: sandbox.root,
				agentDir: sandbox.agentDir,
				env: { ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: sandbox.baseCacheDir },
				stdout: () => {},
				stderr: (line) => err.push(line),
			},
		);
		return { code, err };
	}

	test.skipIf(!canPlaceFetchedBase)(
		"refuses an output whose folder is a file, or sits under one, naming that file, from the SDK and the command line",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-fetch-");
			const { base } = await published(sandbox);
			const expected = { baseId: base.baseId, rawSha256: base.rawSha256 };
			const root = realpathSync(sandbox.root);
			const plain = join(root, "plain");
			writeFileSync(plain, "a file");
			const refusal = (placedIn: string) =>
				`"${plain}" is not a folder, so Atomic can't place a fetched base in "${placedIn}" and vouch for it. Use a folder that only you (or root) can change.`;
			for (const [output, placedIn] of [
				[join(plain, "b.img"), plain],
				[join(plain, "sub", "b.img"), join(plain, "sub")],
			] as const) {
				await assert.rejects(
					fetchSnapshotBase({ ...settings(sandbox), output, expected }),
					(error) =>
						isSnapshotError(error) &&
						error.code === "invalid-setting" &&
						error.retryable === false &&
						error.message === refusal(placedIn),
					output,
				);
				assert.deepEqual(await hostFetch(sandbox, base, output), {
					code: 1,
					err: [`Error (invalid-setting): ${refusal(placedIn)}`],
				});
			}
			assert.equal(readFileSync(plain, "utf8"), "a file");
		},
	);

	test.skipIf(!canPlaceFetchedBase || runsAsRoot)(
		"refuses what is at the output when it can't read it, saying it can't check it, and leaves it there",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-fetch-");
			const { base } = await published(sandbox);
			const expected = { baseId: base.baseId, rawSha256: base.rawSha256 };
			const out = join(realpathSync(sandbox.root), "out");
			mkdirSync(out, { mode: 0o755 });
			chmodSync(out, 0o755);
			const unreadable = join(out, "b.img");
			writeFileSync(unreadable, "someone's file");
			chmodSync(unreadable, 0o000);
			const linked = join(out, "linked.img");
			symlinkSync(join(out, "elsewhere.img"), linked);
			const refusal = (output: string) =>
				`"${output}" already exists, and Atomic can't read it to check whether it's a read-only copy of base "${base.baseId}"; Atomic never overwrites it. Move it away, or choose another output path.`;
			for (const output of [unreadable, linked]) {
				await assert.rejects(
					fetchSnapshotBase({ ...settings(sandbox), output, expected }),
					(error) =>
						isSnapshotError(error) &&
						error.code === "path-collision" &&
						error.retryable === false &&
						error.message === refusal(output),
					output,
				);
				assert.deepEqual(await hostFetch(sandbox, base, output), {
					code: 1,
					err: [`Error (path-collision): ${refusal(output)}`],
				});
			}
			chmodSync(unreadable, 0o600);
			assert.equal(readFileSync(unreadable, "utf8"), "someone's file");
			assert.equal(lstatSync(linked).isSymbolicLink(), true);
			assert.deepEqual(readdirSync(out).sort(), ["b.img", "linked.img"]);
		},
	);

	test.skipIf(!canPlaceFetchedBase || runsAsRoot)(
		"refuses an output folder it may not look inside without claiming anything is there, and writes nothing",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-fetch-");
			const { base } = await published(sandbox);
			const sealed = join(realpathSync(sandbox.root), "sealed");
			mkdirSync(sealed);
			chmodSync(sealed, 0o600);
			const output = join(sealed, "b.img");
			const refusal = `Atomic may not look inside "${sealed}" to see whether "b.img" is there, so Atomic can't place a fetched base in "${sealed}" and vouch for it. If you own it, give yourself search permission on it (\`chmod u+x -- '${sealed}'\`); otherwise use a folder you can search.`;
			try {
				await assert.rejects(
					fetchSnapshotBase({
						...settings(sandbox),
						output,
						expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
					}),
					(error) =>
						isSnapshotError(error) &&
						error.code === "invalid-setting" &&
						error.retryable === false &&
						error.message === refusal,
				);
				assert.deepEqual(await hostFetch(sandbox, base, output), {
					code: 1,
					err: [`Error (invalid-setting): ${refusal}`],
				});
			} finally {
				chmodSync(sealed, 0o755);
			}
			assert.deepEqual(readdirSync(sealed), []);
		},
	);

	test.skipIf(!canPlaceFetchedBase || runsAsRoot)(
		"reports any other error on the way to the output folder as it is",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-fetch-");
			const { base } = await published(sandbox);
			const locked = join(realpathSync(sandbox.root), "locked");
			mkdirSync(locked);
			chmodSync(locked, 0o000);
			try {
				await assert.rejects(
					fetchSnapshotBase({
						...settings(sandbox),
						output: join(locked, "sub", "b.img"),
						expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
					}),
					(error) => !isSnapshotError(error) && (error as NodeJS.ErrnoException).code === "EACCES",
				);
			} finally {
				chmodSync(locked, 0o755);
			}
		},
	);

	/**
	 * Has file storage hold the first download of a stored object until the test releases it, so a second fetch, or
	 * another program, can act while this fetch waits.
	 */
	function holdFirstDownload() {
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
					if (property !== "getToFile") return value.bind(target);
					return async (key: string, ...rest: unknown[]) => {
						if (!held && key.startsWith("data/")) {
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

	/** `atomic snapshots host fetch` run in this process, with what it printed. */
	async function hostFetchPrinted(
		sandbox: SnapshotSandbox,
		base: { baseId: string; rawSha256: string },
		output: string,
	) {
		const out: string[] = [];
		const err: string[] = [];
		const code = await runSnapshotsCommand(
			[
				"host",
				"fetch",
				base.baseId,
				"--expect-raw-sha256",
				base.rawSha256,
				"--output",
				output,
				"--storage",
				sandbox.storeUrl,
			],
			{
				cwd: sandbox.root,
				agentDir: sandbox.agentDir,
				env: { ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: sandbox.baseCacheDir },
				stdout: (line) => out.push(line),
				stderr: (line) => err.push(line),
			},
		);
		return { code, out, err };
	}

	test.skipIf(!canPlaceFetchedBase)(
		"two fetches to one output both succeed: one places the base, and the other finds it in place",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-fetch-");
			const { base } = await published(sandbox);
			const output = join(realpathSync(sandbox.root), "out", "b.img");
			const hold = holdFirstDownload();
			// The command waits on its download, after it found nothing at the output.
			const command = hostFetchPrinted(sandbox, base, output);
			await hold.reached;
			const placed = await fetchSnapshotBase({
				...settings(sandbox),
				output,
				expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
			});
			assert.deepEqual([placed.alreadyPresent, placed.path], [false, output]);
			hold.release();
			assert.deepEqual(await command, {
				code: 0,
				out: [`already in place base ${base.baseId} at ${output}`],
				err: [],
			});
			assert.equal(statSync(output).mode & 0o777, 0o444);
			assert.equal(createHash("sha256").update(readFileSync(output)).digest("hex"), base.rawSha256);
			assert.deepEqual(readdirSync(dirname(output)), ["b.img"]);
		},
	);

	/** Listens on a Unix socket at `path`, as another program's socket there would be. */
	async function socketAt(path: string): Promise<void> {
		const server = createServer();
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(path, () => resolve()));
	}

	test.skipIf(!canPlaceFetchedBase)(
		"refuses an output in the base cache folder, by its path or through a link, before it makes or downloads anything",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-fetch-");
			const { base, store } = await published(sandbox);
			const root = realpathSync(sandbox.root);
			const baseCacheDir = join(root, "base-cache");
			mkdirSync(baseCacheDir, { mode: 0o700 });
			const missingCacheDir = join(root, "missing-cache");
			const fetchInto = (output: string, cacheDir: string) =>
				fetchSnapshotBase({
					snapshots: { storage: sandbox.storeUrl, baseCacheDir: cacheDir },
					agentDir: sandbox.agentDir,
					env: {},
					output,
					expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
				});
			// The very file the base cache keeps this base in, a folder outside that links into the cache, a path through
			// that link to folders the cache would make, and a link to where a cache folder that isn't there yet would go.
			const ownCacheFile = cachedBaseImagePath(
				baseCacheDirForStore(baseCacheDir, store.url),
				base.rawSha256,
				base.imageFormat,
			);
			const intoCache = join(root, "into-cache");
			symlinkSync(baseCacheDir, intoCache);
			const toRoot = join(root, "to-root");
			symlinkSync(root, toRoot);
			const cacheFileName = ownCacheFile.slice(baseCacheDir.length + 1);
			for (const [output, placed, cacheDir] of [
				[ownCacheFile, ownCacheFile, baseCacheDir],
				[join(intoCache, "b.img"), join(baseCacheDir, "b.img"), baseCacheDir],
				[join(intoCache, cacheFileName, "b.img"), join(ownCacheFile, "b.img"), baseCacheDir],
				[join(toRoot, "missing-cache", "b.img"), join(missingCacheDir, "b.img"), missingCacheDir],
			]) {
				await assert.rejects(
					fetchInto(output, cacheDir),
					(error) =>
						isSnapshotError(error) &&
						error.code === "invalid-setting" &&
						error.retryable === false &&
						error.message ===
							`"${placed}" is in the base cache folder "${cacheDir}", where Atomic keeps and replaces its own copies of bases, so Atomic won't place a fetched base there. Choose an output outside it.`,
				);
			}
			assert.deepEqual(readdirSync(baseCacheDir), []);
			assert.equal(existsSync(missingCacheDir), false);

			// A folder Atomic makes in the cache itself, the one for this store or `.tmp`, that is a link elsewhere: the cache
			// would write where the link leads, so the fetch refuses it before it makes or downloads anything.
			const elsewhere = join(root, "elsewhere");
			mkdirSync(elsewhere, { mode: 0o755 });
			chmodSync(elsewhere, 0o755);
			for (const folder of [
				(cacheDir: string) => baseCacheDirForStore(cacheDir, store.url),
				(cacheDir: string) => join(cacheDir, ".tmp"),
			]) {
				const linkedCacheDir = mkdtempSync(join(root, "linked-cache-"));
				const linked = folder(linkedCacheDir);
				symlinkSync(elsewhere, linked);
				await assert.rejects(
					fetchInto(join(elsewhere, `${base.rawSha256}.img`), linkedCacheDir),
					(error) =>
						isSnapshotError(error) &&
						error.code === "invalid-setting" &&
						error.retryable === false &&
						error.message ===
							`"${linked}" in the base cache folder "${linkedCacheDir}" is a link. Atomic makes the folders in the base cache itself and doesn't follow a link among them, so it can't tell where the cache would write. Remove the link; Atomic makes the folder again when it needs it.`,
				);
			}
			assert.deepEqual(readdirSync(elsewhere), []);
		},
	);

	test.skipIf(!canPlaceFetchedBase)(
		"refuses a base cache folder that leads through a link to no folder, before it makes or downloads anything",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-fetch-");
			const { base, store } = await published(sandbox);
			const root = realpathSync(sandbox.root);
			const target = join(root, "cache-target");
			// A link straight to the missing folder, and a link to that link.
			const direct = join(root, "cache-link");
			symlinkSync(target, direct);
			const chained = join(root, "cache-link-to-link");
			symlinkSync(direct, chained);
			// Spelled through the links' target, the output is where the cache would keep this base once the links resolve.
			const output = cachedBaseImagePath(baseCacheDirForStore(target, store.url), base.rawSha256, base.imageFormat);
			for (const baseCacheDir of [direct, chained]) {
				await assert.rejects(
					fetchSnapshotBase({
						snapshots: { storage: sandbox.storeUrl, baseCacheDir },
						agentDir: sandbox.agentDir,
						env: {},
						output,
						expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
					}),
					(error) =>
						isSnapshotError(error) &&
						error.code === "invalid-setting" &&
						error.retryable === false &&
						error.message ===
							`The base cache folder "${baseCacheDir}" leads through "${baseCacheDir}", a link that doesn't lead to an existing folder, so Atomic can't tell whether an output is in the base cache. Point "${baseCacheDir}" at an existing folder, or set snapshots.baseCacheDir to a folder that exists.`,
				);
			}
			assert.equal(existsSync(target), false);
		},
	);

	test.skipIf(!canPlaceFetchedBase)(
		"refuses a base cache folder others could change, or a folder of its own in it, before it makes or downloads anything",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-fetch-");
			const { base, store } = await published(sandbox);
			const root = realpathSync(sandbox.root);
			const out = join(root, "out");
			const fetchWith = (baseCacheDir: string) =>
				fetchSnapshotBase({
					snapshots: { storage: sandbox.storeUrl, baseCacheDir },
					agentDir: sandbox.agentDir,
					env: {},
					output: join(out, "b.img"),
					expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
				});
			const refused = (message: string) => (error: unknown) =>
				isSnapshotError(error) &&
				error.code === "invalid-setting" &&
				error.retryable === false &&
				error.message === message;
			// The cache folder, and the folder for this storage in it, each writable by its group.
			const shared = join(root, "shared-cache");
			mkdirSync(shared);
			chmodSync(shared, 0o775);
			const sharedStore = join(root, "shared-store-cache");
			mkdirSync(sharedStore, { mode: 0o755 });
			chmodSync(sharedStore, 0o755);
			const storeFolder = baseCacheDirForStore(sharedStore, store.url);
			mkdirSync(storeFolder);
			chmodSync(storeFolder, 0o775);
			for (const [cacheDir, writable] of [
				[shared, shared],
				[sharedStore, storeFolder],
			]) {
				await assert.rejects(
					fetchWith(cacheDir),
					refused(
						`Other users can rename files in "${writable}" (its group or others can write to it), so Atomic can't vouch for what it writes in the base cache folder "${cacheDir}". Run \`chmod go-w -- '${writable}'\` or use a base cache folder that only you (or root) can change.`,
					),
				);
			}
			// A cache folder on a file system whose permissions its mode may not show.
			await assert.rejects(
				fetchWith(join("/proc", "atomic-base-cache")),
				refused(
					'"/proc" is on a file system (type 0x9fa0) whose permissions its mode may not show; Atomic keeps a base cache it vouches for only on ext2, ext3 or ext4, XFS, btrfs, tmpfs, so Atomic can\'t vouch for what it writes in the base cache folder "/proc/atomic-base-cache". Use a base cache folder that only you (or root) can change.',
				),
			);
			// A sticky bit lets a folder above the cache's files be shared, but not the folder holding them: others could add
			// names to it that the cache then opens.
			const stickyRoot = join(root, "sticky-cache");
			mkdirSync(stickyRoot);
			chmodSync(stickyRoot, 0o1777);
			const stickyStore = baseCacheDirForStore(stickyRoot, store.url);
			mkdirSync(stickyStore);
			chmodSync(stickyStore, 0o1777);
			await assert.rejects(
				fetchWith(stickyRoot),
				refused(
					`Other users can add files to "${stickyStore}" (its group or others can write to it), so Atomic can't vouch for what it writes in the base cache folder "${stickyRoot}". Run \`chmod go-w -- '${stickyStore}'\` or use a base cache folder that only you (or root) can change.`,
				),
			);
			chmodSync(stickyStore, 0o755);
			const fetched = await fetchWith(stickyRoot);
			assert.equal(fetched.alreadyPresent, false);
			assert.deepEqual([readdirSync(shared), readdirSync(storeFolder)], [[], []]);
		},
	);

	test.skipIf(!canPlaceFetchedBase)(
		"makes the base cache's folders 0700 less the umask, so a umask that lets the group write doesn't refuse them",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-fetch-");
			const { base, store } = await published(sandbox);
			const root = realpathSync(sandbox.root);
			const baseCacheDir = join(root, "fresh-cache");
			const fetchTo = (output: string) =>
				fetchSnapshotBase({
					snapshots: { storage: sandbox.storeUrl, baseCacheDir },
					agentDir: sandbox.agentDir,
					env: {},
					output,
					expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
				});
			const previous = process.umask(0o002);
			try {
				await fetchTo(join(root, "first", "b.img"));
				// A second fetch checks the folders the first one made.
				assert.equal((await fetchTo(join(root, "second", "b.img"))).cacheHit, true);
			} finally {
				process.umask(previous);
			}
			const modes = [baseCacheDir, baseCacheDirForStore(baseCacheDir, store.url), join(baseCacheDir, ".tmp")].map(
				(folder) => statSync(folder).mode & 0o7777,
			);
			assert.deepEqual(modes, [0o700, 0o700, 0o700]);
		},
	);

	test.skipIf(!canPlaceFetchedBase || runsAsRoot)(
		"keeps an exact copy already at the output without touching the base cache, even one it can't write",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-fetch-");
			const { base } = await published(sandbox);
			const root = realpathSync(sandbox.root);
			const output = join(root, "out", "b.img");
			await fetchSnapshotBase({
				...settings(sandbox),
				output,
				expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
			});
			const readOnly = join(root, "read-only");
			mkdirSync(readOnly);
			chmodSync(readOnly, 0o555);
			try {
				const kept = await fetchSnapshotBase({
					snapshots: { storage: sandbox.storeUrl, baseCacheDir: join(readOnly, "cache") },
					agentDir: sandbox.agentDir,
					env: {},
					output,
					expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
				});
				assert.deepEqual([kept.alreadyPresent, kept.path], [true, output]);
			} finally {
				chmodSync(readOnly, 0o755);
			}
			assert.deepEqual(readdirSync(readOnly), []);
		},
	);

	test.skipIf(!canPlaceFetchedBase || runsAsRoot)(
		"reports the error it gets making the base cache's own folders as it is, before it downloads anything",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-fetch-");
			const { base } = await published(sandbox);
			const root = realpathSync(sandbox.root);
			const sealed = join(root, "sealed-cache");
			mkdirSync(sealed);
			chmodSync(sealed, 0o600);
			try {
				await assert.rejects(
					fetchSnapshotBase({
						snapshots: { storage: sandbox.storeUrl, baseCacheDir: sealed },
						agentDir: sandbox.agentDir,
						env: {},
						output: join(root, "out", "b.img"),
						expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
					}),
					(error) => {
						const failed = error as NodeJS.ErrnoException;
						return !isSnapshotError(error) && failed.code === "EACCES" && failed.syscall === "mkdir";
					},
				);
			} finally {
				chmodSync(sealed, 0o755);
			}
			assert.deepEqual([readdirSync(sealed), existsSync(join(root, "out"))], [[], false]);
		},
	);

	test.skipIf(!canPlaceFetchedBase)(
		"a socket at the output, there from the start or put there while a fetch downloads, is refused and kept",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-fetch-");
			const { base } = await published(sandbox);
			const out = join(realpathSync(sandbox.root), "out");
			mkdirSync(out, { mode: 0o755 });
			chmodSync(out, 0o755);
			const refused = (output: string) => (error: unknown) =>
				isSnapshotError(error) &&
				error.code === "path-collision" &&
				error.retryable === false &&
				error.message ===
					`"${output}" already exists, and Atomic can't read it to check whether it's a read-only copy of base "${base.baseId}"; Atomic never overwrites it. Move it away, or choose another output path.`;
			const early = join(out, "early.sock");
			await socketAt(early);
			await assert.rejects(
				fetchSnapshotBase({
					...settings(sandbox),
					output: early,
					expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
				}),
				refused(early),
			);
			const late = join(out, "late.sock");
			const hold = holdFirstDownload();
			const fetching = fetchSnapshotBase({
				...settings(sandbox),
				output: late,
				expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
			});
			await hold.reached;
			await socketAt(late);
			hold.release();
			await assert.rejects(fetching, refused(late));
			assert.deepEqual([lstatSync(early).isSocket(), lstatSync(late).isSocket()], [true, true]);
			assert.deepEqual(readdirSync(out).sort(), ["early.sock", "late.sock"]);
		},
	);

	test.skipIf(!canPlaceFetchedBase)(
		"a file that isn't the base, put at the output while a fetch downloads, is kept and the fetch refused",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-host-fetch-");
			const { base } = await published(sandbox);
			const output = join(realpathSync(sandbox.root), "out", "b.img");
			const hold = holdFirstDownload();
			const fetching = fetchSnapshotBase({
				...settings(sandbox),
				output,
				expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
			});
			await hold.reached;
			writeFileSync(output, "another program's file");
			hold.release();
			await assert.rejects(
				fetching,
				(error) =>
					isSnapshotError(error) &&
					error.code === "path-collision" &&
					error.retryable === false &&
					error.message ===
						`"${output}" already exists and is not a read-only copy of base "${base.baseId}"; Atomic never overwrites it.`,
			);
			assert.equal(readFileSync(output, "utf8"), "another program's file");
			assert.deepEqual(readdirSync(dirname(output)), ["b.img"]);
		},
	);
});

interface HelperRequest {
	readonly op?: string;
	readonly [key: string]: unknown;
}

async function startHelper(
	sandbox: SnapshotSandbox,
	respond: (request: HelperRequest) => object,
): Promise<{ readonly socketPath: string; readonly requests: HelperRequest[] }> {
	const socketPath = join(sandbox.root, "helper.sock");
	const requests: HelperRequest[] = [];
	const server = createServer((socket) => {
		let raw = "";
		socket.on("data", (chunk) => {
			raw += chunk.toString("utf8");
			const newline = raw.indexOf("\n");
			if (newline < 0) return;
			const request = JSON.parse(raw.slice(0, newline)) as HelperRequest;
			requests.push(request);
			socket.end(`${JSON.stringify(respond(request))}\n`);
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
	return { socketPath, requests };
}

describe.skipIf(process.platform === "win32")("base checkpoints kept by the mount helper", () => {
	test("keeps a checkpoint by handle, releases it, and counts a handle the helper forgot as released", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-helper-");
		let released = false;
		const helper = await startHelper(sandbox, (request) => {
			if (request.op === "checkpoint") {
				return {
					ok: true,
					op: "checkpoint",
					handle: "h-1",
					attestation: { sig: "s" },
					position: 1,
					clonePath: "/c",
				};
			}
			if (request.op === "release" && !released) {
				released = true;
				return { ok: true, op: "release" };
			}
			return { ok: false, code: "not-found", message: "That handle has no clone." };
		});
		const host = {
			snapshots: { mountHelper: helper.socketPath, mountHelperImageDir: sandbox.imageDir },
			agentDir: sandbox.agentDir,
			env: {},
		};
		const ckpt = await checkpointSnapshotBase({ ...host, imagePath: join(sandbox.imageDir, "base-job-1.img") });
		assert.deepEqual(ckpt, { handle: "h-1", attestation: { sig: "s" }, position: 1 });
		assert.deepEqual(await releaseSnapshotBaseCheckpoint({ ...host, handle: "h-1" }), {
			released: true,
			alreadyReleased: false,
		});
		assert.deepEqual(await releaseSnapshotBaseCheckpoint({ ...host, handle: "h-1" }), {
			released: true,
			alreadyReleased: true,
		});
		assert.deepEqual(helper.requests, [
			{ op: "checkpoint", imageId: "base-job-1" },
			{ op: "release", handle: "h-1" },
			{ op: "release", handle: "h-1" },
		]);
	});

	test("refuses to publish a clone the helper hands back without a descriptor", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-helper-");
		const helper = await startHelper(sandbox, () => ({ ok: true, op: "open", clonePath: "/c" }));
		await assert.rejects(
			publishSnapshotBaseFromHandle({
				handle: { id: 3 },
				snapshots: { mountHelper: helper.socketPath, storage: sandbox.storeUrl },
				agentDir: sandbox.agentDir,
				env: {},
			}),
			snapshotError("io", /answered open without a file descriptor/u),
		);
		assert.deepEqual(helper.requests, [{ op: "open", handle: { id: 3 } }]);
	});

	test("reads the secrets file before asking the store or the helper anything", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-helper-");
		const helper = await startHelper(sandbox, () => ({ ok: true, op: "open", clonePath: "/c" }));
		await assert.rejects(
			publishSnapshotBaseFromHandle({
				handle: "h-1",
				scanSecretsFile: writeSecretsFile(sandbox, [TOKEN], 0o640),
				snapshots: { mountHelper: helper.socketPath, storage: sandbox.storeUrl },
				agentDir: sandbox.agentDir,
				env: {},
			}),
			snapshotError("invalid-setting", /its mode is 640; it must be 600\. Nothing was published\.$/u),
		);
		assert.deepEqual(helper.requests, []);
		assert.deepEqual(filesUnder(sandbox.storeDir), []);
	});

	test("host publish reads a relative --scan-secrets-file from the folder it ran in", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-helper-");
		const helper = await startHelper(sandbox, () => ({ ok: true, op: "open", clonePath: "/c" }));
		const lines: string[] = [];
		const code = await runSnapshotsCommand(
			["host", "publish", "--handle", '"h-1"', "--scan-secrets-file", "scan.json", "--storage", sandbox.storeUrl],
			{
				cwd: sandbox.root,
				agentDir: sandbox.agentDir,
				env: { ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper.socketPath },
				stdout: (line) => lines.push(line),
				stderr: (line) => lines.push(line),
			},
		);
		assert.equal(code, 1);
		assert.equal(
			lines.join("\n"),
			`Error (invalid-setting): The secrets file "${join(sandbox.root, "scan.json")}" can't be used: it doesn't exist. Nothing was published.`,
		);
		assert.deepEqual(helper.requests, []);
	});

	test("host publish --scan-secrets-file refuses a base the helper hands over by descriptor when a listed value is in it, and stores nothing", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-helper-");
		const images = join(sandbox.root, "helper-images");
		const slots = join(sandbox.root, "helper-slots");
		mkdirSync(images, { recursive: true });
		mkdirSync(slots, { recursive: true });
		// A real helper's answer to open: the kept copy as a read-only descriptor, by SCM_RIGHTS.
		const helper = await startStandInMountHelper({
			root: join(sandbox.root, "helper"),
			images,
			slots,
			onCleanup: (cleanup) => cleanups.push(cleanup),
		});
		const imageBytes = 2 * 1024 * 1024;
		const image = join(images, "base-job-3.img");
		writeFileSync(image, Buffer.alloc(imageBytes));
		writeAt(image, imageBytes - TOKEN.length, TOKEN);
		const scan = writeSecretsFile(sandbox, [TOKEN]);
		const lines: string[] = [];
		const run = (args: string[]) =>
			runSnapshotsCommand(args, {
				cwd: sandbox.root,
				agentDir: sandbox.agentDir,
				env: { ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper.path, ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR: images },
				stdout: (line) => lines.push(line),
				stderr: (line) => lines.push(line),
			});
		assert.equal(await run(["host", "checkpoint", "--image", image, "--json"]), 0);
		const { handle } = JSON.parse(lines.pop()!) as { handle: unknown };
		const published = await run([
			"host",
			"publish",
			"--handle",
			JSON.stringify(handle),
			"--scan-secrets-file",
			scan,
			"--storage",
			sandbox.storeUrl,
			"--json",
		]);
		assert.equal(published, 1);
		const said = lines.join("\n");
		assert.match(said, /"code": "secret-in-diff"/u);
		assert.match(
			said,
			new RegExp(
				`The publish found listed secret value #1 \\(UTF-8\\) at byte ${imageBytes - TOKEN.length} of the base image, so nothing was published or recorded\\.`,
				"u",
			),
		);
		assert.ok(!said.includes(TOKEN), "the value is never printed");
		assert.deepEqual(filesUnder(sandbox.storeDir), [], "nothing is stored: no object and no base record");
		assert.deepEqual(helper.ops, ["checkpoint", "open"]);
		lines.length = 0;
		assert.equal(await run(["host", "release", "--handle", JSON.stringify(handle), "--json"]), 0);
	});

	test("prints the helper's handle as JSON and takes it back with --handle", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-helper-");
		const helper = await startHelper(sandbox, (request) =>
			request.op === "checkpoint"
				? { ok: true, handle: { slot: 2 }, attestation: "att", position: 2, clonePath: "/c" }
				: { ok: true },
		);
		const lines: string[] = [];
		const run = (args: string[]) =>
			runSnapshotsCommand(args, {
				cwd: sandbox.root,
				agentDir: sandbox.agentDir,
				env: {
					ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper.socketPath,
					ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR: sandbox.imageDir,
				},
				stdout: (line) => lines.push(line),
				stderr: (line) => lines.push(line),
			});
		const image = join(sandbox.imageDir, "base-job-2.img");
		assert.equal(await run(["host", "checkpoint", "--image", image, "--json"]), 0);
		const printed = JSON.parse(lines.pop()!) as { handle: unknown };
		assert.deepEqual(printed, { handle: { slot: 2 }, attestation: "att", position: 2 });
		assert.equal(await run(["host", "release", "--handle", JSON.stringify(printed.handle), "--json"]), 0);
		assert.deepEqual(JSON.parse(lines.pop()!), { released: true, alreadyReleased: false });
		assert.deepEqual(helper.requests.at(-1), { op: "release", handle: { slot: 2 } });
		assert.equal(await run(["host", "checkpoint", "--json"]), 2);
		assert.match(lines.pop()!, /needs --image <path>/u);
	});
});
