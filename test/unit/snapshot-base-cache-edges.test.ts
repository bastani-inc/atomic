import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import {
	openSnapshotObjectStore,
	type SnapshotObjectMeta,
	type SnapshotObjectStore,
	SnapshotStoreError,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	admitLocalBaseImage,
	scheduleIdleBaseReverify,
	verifyLocalBaseCache,
} from "../../packages/coding-agent/src/core/snapshots/base-image.js";
import {
	ensureLocalBaseImage,
	isSnapshotError,
	loadBaseRefFromStore,
	reverifyCachedBaseIfDue,
	sanitizeBaseRepoUrl,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
} from "../helpers/snapshot-image-fixtures.js";

const stores: SnapshotObjectStore[] = [];

afterEach(async () => {
	while (stores.length > 0) await stores.pop()!.close();
	removeSnapshotSandboxes();
});

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_ID = "base-0123456789abcdef0123456789abcdef";

async function openStore(sandbox: SnapshotSandbox): Promise<SnapshotObjectStore> {
	const store = await openSnapshotObjectStore({ url: pathToFileURL(sandbox.storeDir).toString(), cacheMaxBytes: 0 });
	stores.push(store);
	return store;
}

function snapshotErrorWith(code: string, message: string): (error: unknown) => boolean {
	return (error) => {
		assert.ok(isSnapshotError(error), `expected a SnapshotError, got ${String(error)}`);
		assert.equal(error.code, code);
		assert.equal(error.message, message);
		assert.equal(error.retryable, false);
		return true;
	};
}

/** A base image file of `bytes` arbitrary content, and its SHA-256. */
function imageFile(sandbox: SnapshotSandbox, bytes = Buffer.from("a cached base image's bytes")) {
	mkdirSync(sandbox.imageDir, { recursive: true });
	const path = join(sandbox.imageDir, `image-${createHash("sha256").update(bytes).digest("hex").slice(0, 8)}.img`);
	writeFileSync(path, bytes);
	return { path, rawSha256: createHash("sha256").update(bytes).digest("hex"), imageBytes: bytes.byteLength };
}

function stampPathOf(cacheDir: string, rawSha256: string): string {
	return join(cacheDir, `${rawSha256}.stamp.json`);
}

function editStamp(cacheDir: string, rawSha256: string, change: (stamp: Record<string, unknown>) => unknown): void {
	const path = stampPathOf(cacheDir, rawSha256);
	writeFileSync(path, JSON.stringify(change(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)));
}

describe("recording a base's repository remote", () => {
	test("drops a remote whose text continues on a second line", () => {
		assert.equal(sanitizeBaseRepoUrl("git@example.com:org/repo.git\nrm -rf ~"), undefined);
	});

	test("keeps a local path that has '://' further along", () => {
		assert.equal(sanitizeBaseRepoUrl("/srv/mirrors/a://b"), "/srv/mirrors/a://b");
	});

	test("keeps a plain http remote without its user and password", () => {
		assert.equal(
			sanitizeBaseRepoUrl("http://user:s3cret@example.com/org/repo.git"),
			"http://example.com/org/repo.git",
		);
	});
});

describe("reading a prepared base's record from storage", () => {
	function storeFailingWith(error: unknown): SnapshotObjectStore {
		return {
			async get(): Promise<Uint8Array | undefined> {
				throw error;
			},
		} as unknown as SnapshotObjectStore;
	}

	test("explains a record this encryption key can't open", async () => {
		const failure = new SnapshotStoreError({
			code: "corrupt",
			storageUrl: "file:///store",
			summary: "Object could not be decrypted",
			hint: "Check the key.",
			operation: "decrypt",
		});
		await assert.rejects(loadBaseRefFromStore(storeFailingWith(failure), BASE_ID), (error) => {
			snapshotErrorWith(
				"corrupt",
				`Prepared base "${BASE_ID}" can't be read with this snapshot encryption key: its record was written without client-side encryption, or is damaged. Prepare the base again with this key under a new storage prefix (\`atomic snapshots base create\` with a new snapshots.storage or snapshots.baseStorage path), or use a base store prepared with this key.`,
			)(error);
			assert.equal((error as Error).cause, failure);
			return true;
		});
	});

	for (const [label, failure] of [
		[
			"a damaged download",
			new SnapshotStoreError({
				code: "corrupt",
				storageUrl: "file:///store",
				summary: "Object is damaged",
				hint: "Retry.",
				operation: "download",
			}),
		],
		[
			"a decrypt step that couldn't reach storage",
			new SnapshotStoreError({
				code: "unreachable",
				storageUrl: "file:///store",
				summary: "Storage did not answer",
				hint: "Retry.",
				operation: "decrypt",
			}),
		],
		["another kind of failure shaped like a decrypt one", { code: "corrupt", operation: "decrypt" }],
	] as const) {
		test(`passes on ${label} unchanged`, async () => {
			await assert.rejects(loadBaseRefFromStore(storeFailingWith(failure), BASE_ID), (error) => error === failure);
		});
	}
});

describe.skipIf(process.platform === "win32")("the local base cache", () => {
	test("admits a base image read-only into a cache folder it creates, with a stamp the cache check accepts", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-admit-");
		const image = imageFile(sandbox);
		const cacheDir = join(sandbox.baseCacheDir, "0123456789abcdef");
		const admitted = await admitLocalBaseImage(image.path, cacheDir, "xfs-raw", image);
		assert.equal(admitted, join(cacheDir, `${image.rawSha256}.img`));
		assert.deepEqual(readFileSync(admitted), readFileSync(image.path));
		assert.equal(statSync(admitted).mode & 0o777, 0o444);
		assert.deepEqual(await verifyLocalBaseCache(sandbox.baseCacheDir, { all: true }), {
			cached: 1,
			checked: 1,
			valid: 1,
			evicted: 0,
		});
	});

	test("counts only bases in the cache's own store folders", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-folders-");
		const image = imageFile(sandbox);
		await admitLocalBaseImage(image.path, join(sandbox.baseCacheDir, "not-a-store-folder"), "xfs-raw", image);
		await admitLocalBaseImage(image.path, join(sandbox.baseCacheDir, "fedcba9876543210"), "xfs-raw", image);
		assert.deepEqual(await verifyLocalBaseCache(sandbox.baseCacheDir, { all: true }), {
			cached: 1,
			checked: 1,
			valid: 1,
			evicted: 0,
		});
	});

	for (const [label, damage] of [
		["isn't valid JSON", (path: string) => writeFileSync(path, "{ not json")],
		[
			"names another image",
			(path: string) =>
				writeFileSync(
					path,
					readFileSync(path, "utf8").replace(/"rawSha256": "[0-9a-f]+"/u, `"rawSha256": "${"c".repeat(64)}"`),
				),
		],
		[
			"names an unknown image format",
			(path: string) =>
				writeFileSync(
					path,
					readFileSync(path, "utf8").replace(/"imageFormat": "xfs-raw"/u, '"imageFormat": "ext4"'),
				),
		],
	] as const) {
		test(`skips a cached base whose stamp ${label}`, async () => {
			const sandbox = createSnapshotSandbox("atomic-base-stamp-");
			const image = imageFile(sandbox);
			const cacheDir = join(sandbox.baseCacheDir, "0123456789abcdef");
			await admitLocalBaseImage(image.path, cacheDir, "xfs-raw", image);
			damage(stampPathOf(cacheDir, image.rawSha256));
			assert.deepEqual(await verifyLocalBaseCache(sandbox.baseCacheDir, { all: true }), {
				cached: 0,
				checked: 0,
				valid: 0,
				evicted: 0,
			});
		});
	}

	test("evicts a cached base whose stamp records another size, though its bytes hash right", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-size-");
		const image = imageFile(sandbox);
		const cacheDir = join(sandbox.baseCacheDir, "0123456789abcdef");
		const admitted = await admitLocalBaseImage(image.path, cacheDir, "xfs-raw", image);
		editStamp(cacheDir, image.rawSha256, (stamp) => ({
			...stamp,
			imageBytes: image.imageBytes + 1,
			verifiedAtMs: Date.now() - 2 * DAY_MS,
		}));
		assert.equal(await reverifyCachedBaseIfDue(cacheDir, image.rawSha256, "xfs-raw"), "evicted");
		assert.equal(readdirSync(cacheDir).includes(admitted.slice(cacheDir.length + 1)), false);
	});

	test("stops a cache check that is cancelled while it is about to hash an image", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-cancel-");
		const image = imageFile(sandbox);
		await admitLocalBaseImage(image.path, join(sandbox.baseCacheDir, "0123456789abcdef"), "xfs-raw", image);
		const controller = new AbortController();
		const reason = new Error("cache check cancelled");
		const passedCheck = controller.signal.throwIfAborted.bind(controller.signal);
		controller.signal.throwIfAborted = () => {
			passedCheck();
			controller.abort(reason);
		};
		await assert.rejects(
			verifyLocalBaseCache(sandbox.baseCacheDir, { all: true, signal: controller.signal }),
			(error) => error === reason,
		);
	});

	test("checks a cached base in the background soon after it is scheduled, evicting one that no longer hashes right", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-idle-");
		const image = imageFile(sandbox);
		const cacheDir = join(sandbox.baseCacheDir, "0123456789abcdef");
		const admitted = await admitLocalBaseImage(image.path, cacheDir, "xfs-raw", image);
		editStamp(cacheDir, image.rawSha256, (stamp) => ({ ...stamp, verifiedAtMs: Date.now() - 2 * DAY_MS }));
		chmodSync(admitted, 0o644);
		writeFileSync(admitted, "damaged on disk since it was cached");
		scheduleIdleBaseReverify(cacheDir, image.rawSha256, "xfs-raw");
		const deadline = Date.now() + 10_000;
		while (readdirSync(cacheDir).includes(`${image.rawSha256}.img`) && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		assert.deepEqual(readdirSync(cacheDir), []);
	});
});

describe.skipIf(process.platform === "win32")("serving a prepared base from the local cache", () => {
	async function preparedBase() {
		const sandbox = createSnapshotSandbox("atomic-base-serve-");
		const mock = createMockMount();
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const store = await openStore(sandbox);
		return { sandbox, base: prepared.base, store };
	}

	test("refuses a base larger than snapshots.imageSizeBytes allows", async () => {
		const { sandbox, base, store } = await preparedBase();
		await assert.rejects(
			ensureLocalBaseImage(store, base, { baseCacheDir: sandbox.baseCacheDir, maxImageBytes: base.imageBytes - 1 }),
			snapshotErrorWith(
				"image-too-large",
				`Base "${base.baseId}" is ${base.imageBytes} bytes, exceeding snapshots.imageSizeBytes (${base.imageBytes - 1} bytes). Raise snapshots.imageSizeBytes to use it.`,
			),
		);
	});

	for (const [label, lastChecked] of [
		["a day ago", Date.now() - 2 * DAY_MS],
		["never", undefined],
	] as const) {
		test(`checks a cache hit in the background when the base was last checked ${label}`, async () => {
			const { sandbox, base, store } = await preparedBase();
			const cached = await ensureLocalBaseImage(store, base, { baseCacheDir: sandbox.baseCacheDir });
			const cacheDir = dirname(cached.filePath);
			editStamp(cacheDir, base.rawSha256, ({ verifiedAtMs: _checked, ...stamp }) =>
				lastChecked === undefined ? stamp : { ...stamp, verifiedAtMs: lastChecked },
			);
			assert.deepEqual(await ensureLocalBaseImage(store, base, { baseCacheDir: sandbox.baseCacheDir }), {
				filePath: cached.filePath,
				cacheHit: true,
			});
			const checkedAt = () =>
				(JSON.parse(readFileSync(stampPathOf(cacheDir, base.rawSha256), "utf8")) as { verifiedAtMs?: number })
					.verifiedAtMs;
			const deadline = Date.now() + 10_000;
			while (checkedAt() === lastChecked && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			assert.equal(await reverifyCachedBaseIfDue(cacheDir, base.rawSha256, "xfs-raw"), "skipped");
		});
	}

	test("checks a cached base again when asked to, and keeps a stamp the cache check accepts", async () => {
		const { sandbox, base, store } = await preparedBase();
		const again = await ensureLocalBaseImage(store, base, { baseCacheDir: sandbox.baseCacheDir, verifyBase: true });
		assert.equal(again.cacheHit, true);
		assert.deepEqual(await verifyLocalBaseCache(sandbox.baseCacheDir, { all: true }), {
			cached: 1,
			checked: 1,
			valid: 1,
			evicted: 0,
		});
	});

	test("with a host credential, serves a cache hit once storage confirms the base object", async () => {
		const { sandbox, base, store } = await preparedBase();
		const cached = await ensureLocalBaseImage(store, base, { baseCacheDir: sandbox.baseCacheDir });
		const hostScoped = Object.assign(Object.create(store) as SnapshotObjectStore, {
			usesHostCredential: true,
			cacheNamespace: store.cacheNamespace ?? store.url,
		});
		assert.deepEqual(await ensureLocalBaseImage(hostScoped, base, { baseCacheDir: sandbox.baseCacheDir }), {
			filePath: cached.filePath,
			cacheHit: true,
		});
	});

	test("with a host credential, a cancelled serve stops at the storage check", async () => {
		const { sandbox, base, store } = await preparedBase();
		await ensureLocalBaseImage(store, base, { baseCacheDir: sandbox.baseCacheDir });
		const hostScoped = Object.assign(Object.create(store) as SnapshotObjectStore, {
			usesHostCredential: true,
			cacheNamespace: store.cacheNamespace ?? store.url,
			async head(key: string, options?: { readonly signal?: AbortSignal }) {
				options?.signal?.throwIfAborted();
				return store.head(key, options);
			},
		});
		const controller = new AbortController();
		controller.abort(new Error("serve cancelled"));
		await assert.rejects(
			ensureLocalBaseImage(hostScoped, base, { baseCacheDir: sandbox.baseCacheDir, signal: controller.signal }),
		);
	});

	test("with a host credential, refuses a cache hit whose base object is gone from storage", async () => {
		const { sandbox, base, store } = await preparedBase();
		await ensureLocalBaseImage(store, base, { baseCacheDir: sandbox.baseCacheDir });
		const hostScoped = Object.assign(Object.create(store) as SnapshotObjectStore, {
			usesHostCredential: true,
			cacheNamespace: store.cacheNamespace ?? store.url,
			async head(key: string, options?: { readonly signal?: AbortSignal }) {
				return key === base.compactKey ? undefined : store.head(key, options);
			},
		});
		await assert.rejects(
			ensureLocalBaseImage(hostScoped, base, { baseCacheDir: sandbox.baseCacheDir }),
			snapshotErrorWith(
				"base-unavailable",
				`Base image object "${base.compactKey}" for base "${base.baseId}" is missing from ${store.url}.`,
			),
		);
	});

	test("with a host credential, refuses a cache hit whose stored base object has another size or checksum", async () => {
		const { sandbox, base, store } = await preparedBase();
		await ensureLocalBaseImage(store, base, { baseCacheDir: sandbox.baseCacheDir });
		const changes = {
			size: (meta: SnapshotObjectMeta) => ({ ...meta, size: meta.size + 1 }),
			checksum: (meta: SnapshotObjectMeta) => ({ ...meta, sha256: "0".repeat(64) }),
		};
		for (const [what, change] of Object.entries(changes)) {
			const hostScoped = Object.assign(Object.create(store) as SnapshotObjectStore, {
				usesHostCredential: true,
				cacheNamespace: store.cacheNamespace ?? store.url,
				async head(key: string, options?: { readonly signal?: AbortSignal }) {
					const meta = await store.head(key, options);
					return key === base.compactKey && meta !== undefined ? change(meta) : meta;
				},
			});
			await assert.rejects(
				ensureLocalBaseImage(hostScoped, base, { baseCacheDir: sandbox.baseCacheDir }),
				snapshotErrorWith(
					"corrupt",
					`Base image object "${base.compactKey}" for base "${base.baseId}" does not match its recorded size or checksum in storage.`,
				),
				what,
			);
		}
	});
});
