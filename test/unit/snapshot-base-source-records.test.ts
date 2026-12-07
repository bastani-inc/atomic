import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import {
	openSnapshotObjectStore,
	type SnapshotObjectStore,
	SnapshotStoreError,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { buildAndUploadSnapshotBase } from "../../packages/coding-agent/src/core/snapshots/base-image.js";
import {
	baseMetadataObjectKey,
	computeBaseId,
	isSnapshotError,
	type SnapshotBaseProgress,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	IMAGE_BYTES,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
} from "../helpers/snapshot-image-fixtures.js";

const stores: SnapshotObjectStore[] = [];

afterEach(async () => {
	while (stores.length > 0) await stores.pop()!.close();
	removeSnapshotSandboxes();
});

async function openStore(sandbox: SnapshotSandbox): Promise<SnapshotObjectStore> {
	const store = await openSnapshotObjectStore({ url: pathToFileURL(sandbox.storeDir).toString(), cacheMaxBytes: 0 });
	stores.push(store);
	return store;
}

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
	return mock.controller;
}

function gitRepo(root: string): string {
	const repo = join(root, "repo");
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
	return repo;
}

type PutRest = Parameters<SnapshotObjectStore["putIfAbsent"]> extends [string, ...infer R] ? R : never;

/** A store that behaves like `store`, with some of its methods replaced. */
function storeWith(store: SnapshotObjectStore, overrides: Partial<Record<keyof SnapshotObjectStore, unknown>>) {
	return Object.assign(Object.create(store) as SnapshotObjectStore, overrides);
}

async function setup() {
	const sandbox = createSnapshotSandbox("atomic-base-source-");
	const store = await openStore(sandbox);
	const repo = gitRepo(sandbox.root);
	const options = {
		baseCacheDir: sandbox.baseCacheDir,
		imageSizeBytes: IMAGE_BYTES,
		compression: "zstd" as const,
		mountController: controllerWithVolumeIds(),
		env: { PATH: process.env.PATH ?? "" },
		repoUrl: repo,
		ref: "main",
		reuseSameSource: true,
	};
	const sourcesDir = join(sandbox.storeDir, "bases", "sources");
	const sourceRecord = () => {
		const [name] = readdirSync(sourcesDir).filter((entry) => entry.endsWith(".json"));
		assert.ok(name, "no source record");
		return join(sourcesDir, name);
	};
	const editJson = (path: string, change: (value: Record<string, unknown>) => unknown) =>
		writeFileSync(path, JSON.stringify(change(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)));
	return { sandbox, store, repo, options, sourceRecord, editJson };
}

describe.skipIf(process.platform === "win32")("building a base", () => {
	test("reports running the setup command between the checkout and hashing", async () => {
		const { store, options } = await setup();
		const steps: SnapshotBaseProgress[] = [];
		await buildAndUploadSnapshotBase(store, {
			...options,
			setup: () => {},
			onProgress: (step) => steps.push(step),
		});
		assert.deepEqual(
			steps.map((step) => step.phase),
			["creating-image", "checking-out", "running-setup", "hashing", "packing", "uploading", "caching"],
		);
		assert.deepEqual(steps[2], { phase: "running-setup" });
	});

	test("doesn't look up a base by its source when a setup command ran without a blueprint hash", async () => {
		const { store, options } = await setup();
		const first = await buildAndUploadSnapshotBase(store, { ...options, setup: () => {} });
		const second = await buildAndUploadSnapshotBase(store, { ...options, setup: () => {} });
		assert.equal(second.reused, false);
		assert.notEqual(second.base.baseId, first.base.baseId);
	});

	test("looks up a base by its source when a setup command ran with a blueprint hash", async () => {
		const { store, options } = await setup();
		const first = await buildAndUploadSnapshotBase(store, { ...options, setup: () => {}, blueprintHash: "bp-1" });
		const second = await buildAndUploadSnapshotBase(store, { ...options, setup: () => {}, blueprintHash: "bp-1" });
		assert.equal(second.reused, true);
		assert.equal(second.base.baseId, first.base.baseId);
	});

	test("refuses a requested image size larger than the configured maximum before making anything", async () => {
		const { sandbox, store, options } = await setup();
		await assert.rejects(
			buildAndUploadSnapshotBase(store, { ...options, maxImageBytes: IMAGE_BYTES - 1 }),
			(error) => {
				assert.ok(isSnapshotError(error));
				assert.equal(error.code, "image-too-large");
				assert.equal(
					error.message,
					"Requested base image size 16777216 bytes exceeds snapshots.imageSizeBytes (16777215 bytes). " +
						"Raise snapshots.imageSizeBytes (up to 1 TiB) to build a larger base.",
				);
				assert.equal(error.retryable, false);
				return true;
			},
		);
		assert.equal(existsSync(join(sandbox.baseCacheDir, ".tmp")), false);
	});

	test("refuses a copied image larger than the configured maximum once it has hashed it", async () => {
		const { sandbox, store, options } = await setup();
		mkdirSync(sandbox.imageDir, { recursive: true });
		const source = join(sandbox.imageDir, "source.img");
		writeFileSync(source, Buffer.alloc(2 * BLOCK, 0x5a));
		await assert.rejects(
			buildAndUploadSnapshotBase(store, {
				...options,
				repoUrl: undefined,
				sourceImagePath: source,
				maxImageBytes: BLOCK,
			}),
			(error) => {
				assert.ok(isSnapshotError(error));
				assert.equal(error.code, "image-too-large");
				assert.equal(
					error.message,
					`The base image is ${2 * BLOCK} bytes, exceeding the configured maximum (${BLOCK} bytes; hard cap 1 TiB).`,
				);
				assert.equal(error.retryable, false);
				return true;
			},
		);
	});

	test("reports reusing the base already published for the same image", async () => {
		const { sandbox, store, options } = await setup();
		mkdirSync(sandbox.imageDir, { recursive: true });
		const source = join(sandbox.imageDir, "source.img");
		writeFileSync(source, Buffer.alloc(2 * BLOCK, 0x5a));
		const common = { ...options, repoUrl: undefined, sourceImagePath: source };
		const first = await buildAndUploadSnapshotBase(store, common);
		const steps: SnapshotBaseProgress[] = [];
		const second = await buildAndUploadSnapshotBase(store, { ...common, onProgress: (step) => steps.push(step) });
		assert.equal(second.reused, true);
		assert.deepEqual(steps, [
			{ phase: "copying-image" },
			{ phase: "hashing" },
			{ phase: "reusing", baseId: first.base.baseId },
			{ phase: "caching" },
		]);
	});

	test("fails with storage's own error when its base record can't be stored and no other create stored one", async () => {
		const { store, options } = await setup();
		const refusal = new Error("storage refused the base record");
		const failing = storeWith(store, {
			async putIfAbsent(key: string, ...rest: PutRest) {
				if (/^bases\/base-[0-9a-f]{32}\.json$/u.test(key)) throw refusal;
				return store.putIfAbsent(key, ...rest);
			},
		});
		await assert.rejects(
			buildAndUploadSnapshotBase(failing, { ...options, repoUrl: undefined }),
			(error) => error === refusal,
		);
	});

	test("reuses the base another create published while this one was uploading", async () => {
		const { store, options } = await setup();
		const failing = storeWith(store, {
			async putIfAbsent(key: string, ...rest: PutRest) {
				if (/^bases\/base-[0-9a-f]{32}\.json$/u.test(key)) {
					await store.putIfAbsent(key, ...rest);
					throw new Error("another create stored this record first");
				}
				return store.putIfAbsent(key, ...rest);
			},
		});
		const built = await buildAndUploadSnapshotBase(failing, { ...options, repoUrl: undefined });
		assert.equal(built.reused, true);
	});
});

describe.skipIf(process.platform === "win32")("finding a base by the source it was made from", () => {
	for (const [label, change] of [
		["names another record version", (record: Record<string, unknown>) => ({ ...record, version: 2 })],
		["names its base in a list", (record: Record<string, unknown>) => ({ ...record, baseId: [record.baseId] })],
		["names another commit than its key", (record: Record<string, unknown>) => ({ ...record, head: "f".repeat(40) })],
	] as const) {
		test(`doesn't reuse the base a source record names when the record ${label}`, async () => {
			const { store, options, sourceRecord, editJson } = await setup();
			const first = await buildAndUploadSnapshotBase(store, options);
			editJson(sourceRecord(), change);
			const second = await buildAndUploadSnapshotBase(store, options);
			assert.equal(second.reused, false);
			assert.notEqual(second.base.baseId, first.base.baseId);
		});
	}

	for (const [field, value] of [
		["repoUrl", "https://example.com/other.git"],
		["head", "e".repeat(40)],
		["envHash", "sha256:other"],
		["blueprintHash", "bp-other"],
		["os", "plan9"],
		["arch", "s390x"],
	] as const) {
		test(`doesn't reuse a stored base whose record has another ${field} than the source`, async () => {
			const { sandbox, store, options, editJson } = await setup();
			const first = await buildAndUploadSnapshotBase(store, options);
			editJson(join(sandbox.storeDir, baseMetadataObjectKey(first.base.baseId)), (base) => ({
				...base,
				[field]: value,
			}));
			const second = await buildAndUploadSnapshotBase(store, options);
			assert.equal(second.reused, false);
			assert.notEqual(second.base.baseId, first.base.baseId);
		});
	}

	test("doesn't reuse a stored base of another image format, though a source record names it", async () => {
		const { sandbox, store, options, sourceRecord, editJson } = await setup();
		const first = await buildAndUploadSnapshotBase(store, options);
		const otherFormat = {
			...first.base,
			imageFormat: "vhdx-ntfs",
			baseId: computeBaseId("vhdx-ntfs", first.base.rawSha256),
		};
		writeFileSync(join(sandbox.storeDir, baseMetadataObjectKey(otherFormat.baseId)), JSON.stringify(otherFormat));
		editJson(sourceRecord(), (record) => ({ ...record, baseId: otherFormat.baseId }));
		const second = await buildAndUploadSnapshotBase(store, options);
		assert.equal(second.reused, false);
		assert.notEqual(second.base.baseId, otherFormat.baseId);
	});

	test("refuses to reuse a stored base whose object no longer matches its SHA-256, even when this machine caches it", async () => {
		const { sandbox, store, options } = await setup();
		const first = await buildAndUploadSnapshotBase(store, options);
		const objectPath = join(sandbox.storeDir, first.base.compactKey);
		const bytes = readFileSync(objectPath);
		bytes[bytes.length - 1] ^= 0xff;
		writeFileSync(objectPath, bytes);
		await assert.rejects(buildAndUploadSnapshotBase(store, options), (error) => {
			assert.equal((error as { code?: unknown }).code, "corrupt");
			return true;
		});
	});

	test("replaces a source record that can't be read back intact", async () => {
		const { store, options, sourceRecord } = await setup();
		await buildAndUploadSnapshotBase(store, options);
		const recordPath = sourceRecord();
		const damaged = storeWith(store, {
			async get(key: string, getOptions: Parameters<SnapshotObjectStore["get"]>[1]) {
				if (key.startsWith("bases/sources/")) {
					throw new SnapshotStoreError({
						code: "corrupt",
						storageUrl: store.url,
						summary: "Object is damaged",
						hint: "Retry.",
						key,
						operation: "get",
					});
				}
				return store.get(key, getOptions);
			},
		});
		const rebuilt = await buildAndUploadSnapshotBase(damaged, options);
		assert.equal(rebuilt.reused, false);
		assert.equal((JSON.parse(readFileSync(recordPath, "utf8")) as { baseId: string }).baseId, rebuilt.base.baseId);
	});

	test("leaves a source record it couldn't read for another reason as it is", async () => {
		const { store, options, sourceRecord } = await setup();
		const first = await buildAndUploadSnapshotBase(store, options);
		const recordPath = sourceRecord();
		const unreachable = storeWith(store, {
			async get(key: string, getOptions: Parameters<SnapshotObjectStore["get"]>[1]) {
				if (key.startsWith("bases/sources/")) {
					throw new SnapshotStoreError({
						code: "unreachable",
						storageUrl: store.url,
						summary: "Storage did not answer",
						hint: "Retry.",
						key,
						operation: "get",
					});
				}
				return store.get(key, getOptions);
			},
		});
		const rebuilt = await buildAndUploadSnapshotBase(unreachable, options);
		assert.equal(rebuilt.reused, false);
		assert.equal((JSON.parse(readFileSync(recordPath, "utf8")) as { baseId: string }).baseId, first.base.baseId);
	});

	test("builds a new base when the source record disappears between its size check and its read", async () => {
		const { store, options } = await setup();
		await buildAndUploadSnapshotBase(store, options);
		const vanishing = storeWith(store, {
			async get(key: string, getOptions: Parameters<SnapshotObjectStore["get"]>[1]) {
				if (key.startsWith("bases/sources/")) return undefined;
				return store.get(key, getOptions);
			},
		});
		const rebuilt = await buildAndUploadSnapshotBase(vanishing, options);
		assert.equal(rebuilt.reused, false);
	});

	test("doesn't reuse a base named by a source record that grew past its size limit after its size was checked", async () => {
		const { store, options, sourceRecord } = await setup();
		await buildAndUploadSnapshotBase(store, options);
		const recordPath = sourceRecord();
		writeFileSync(recordPath, `${readFileSync(recordPath, "utf8")}${" ".repeat(70 * 1024)}`);
		const understated = storeWith(store, {
			async head(key: string, headOptions: Parameters<SnapshotObjectStore["head"]>[1]) {
				const meta = await store.head(key, headOptions);
				return key.startsWith("bases/sources/") && meta ? { ...meta, size: 200 } : meta;
			},
		});
		const rebuilt = await buildAndUploadSnapshotBase(understated, options);
		assert.equal(rebuilt.reused, false);
		assert.equal((JSON.parse(readFileSync(recordPath, "utf8")) as { baseId: string }).baseId, rebuilt.base.baseId);
	});

	test("reuses the base named by a source record of exactly the size limit", async () => {
		const { store, options, sourceRecord } = await setup();
		const first = await buildAndUploadSnapshotBase(store, options);
		const recordPath = sourceRecord();
		const record = readFileSync(recordPath, "utf8");
		writeFileSync(recordPath, `${record}${" ".repeat(64 * 1024 - Buffer.byteLength(record))}`);
		const second = await buildAndUploadSnapshotBase(store, options);
		assert.equal(second.reused, true);
		assert.equal(second.base.baseId, first.base.baseId);
	});
});

describe.skipIf(process.platform === "win32")("recording the base made from a source", () => {
	test("fails with storage's error when the new source record can't be stored and none exists", async () => {
		const { store, options } = await setup();
		const refusal = new Error("storage refused the source record");
		const failing = storeWith(store, {
			async putIfAbsent(key: string, ...rest: PutRest) {
				if (key.startsWith("bases/sources/")) throw refusal;
				return store.putIfAbsent(key, ...rest);
			},
		});
		await assert.rejects(buildAndUploadSnapshotBase(failing, options), (error) => error === refusal);
	});

	test("stops when the build is cancelled while it finds that another create recorded the source first", async () => {
		const { store, options } = await setup();
		const controller = new AbortController();
		const reason = new Error("build cancelled");
		const racing = storeWith(store, {
			async putIfAbsent(key: string, ...rest: PutRest) {
				if (key.startsWith("bases/sources/")) {
					await store.putIfAbsent(key, ...rest);
					controller.abort(reason);
					throw new Error("another create recorded this source first");
				}
				return store.putIfAbsent(key, ...rest);
			},
		});
		await assert.rejects(
			buildAndUploadSnapshotBase(racing, { ...options, signal: controller.signal }),
			(error) => error === reason,
		);
	});

	function conditionalRecorder(
		store: SnapshotObjectStore,
		meta: { etag?: string; generation?: string },
		failWith?: unknown,
	) {
		const calls: Record<string, unknown>[] = [];
		const wrapped = storeWith(store, {
			async head(key: string, headOptions: Parameters<SnapshotObjectStore["head"]>[1]) {
				const found = await store.head(key, headOptions);
				if (!key.startsWith("bases/sources/") || !found) return found;
				const { etag: _etag, generation: _generation, ...rest } = found;
				return { ...rest, ...meta };
			},
			async putConditional(key: string, _source: unknown, putOptions: Record<string, unknown>) {
				calls.push({ key, ifMatchEtag: putOptions.ifMatchEtag, ifGenerationMatch: putOptions.ifGenerationMatch });
				if (failWith !== undefined) throw failWith;
				return { created: true, bytes: 0 };
			},
		});
		return { wrapped, calls };
	}

	test("replaces a stale source record only while it still has the ETag it was read with", async () => {
		const { store, options, sourceRecord, editJson } = await setup();
		await buildAndUploadSnapshotBase(store, options);
		editJson(sourceRecord(), (record) => ({ ...record, version: 2 }));
		const { wrapped, calls } = conditionalRecorder(store, { etag: '"stale-etag"' });
		await buildAndUploadSnapshotBase(wrapped, options);
		assert.deepEqual(
			calls.map(({ ifMatchEtag, ifGenerationMatch }) => ({ ifMatchEtag, ifGenerationMatch })),
			[{ ifMatchEtag: '"stale-etag"', ifGenerationMatch: undefined }],
		);
	});

	test("replaces a stale source record only while it still has the generation it was read with", async () => {
		const { store, options, sourceRecord, editJson } = await setup();
		await buildAndUploadSnapshotBase(store, options);
		editJson(sourceRecord(), (record) => ({ ...record, version: 2 }));
		const { wrapped, calls } = conditionalRecorder(store, { generation: "42" });
		await buildAndUploadSnapshotBase(wrapped, options);
		assert.deepEqual(
			calls.map(({ ifMatchEtag, ifGenerationMatch }) => ({ ifMatchEtag, ifGenerationMatch })),
			[{ ifMatchEtag: undefined, ifGenerationMatch: "42" }],
		);
	});

	test("leaves a stale source record alone when it was read with neither an ETag nor a generation", async () => {
		const { store, options, sourceRecord, editJson } = await setup();
		await buildAndUploadSnapshotBase(store, options);
		editJson(sourceRecord(), (record) => ({ ...record, version: 2 }));
		const { wrapped, calls } = conditionalRecorder(store, {});
		await buildAndUploadSnapshotBase(wrapped, options);
		assert.deepEqual(calls, []);
	});

	test("leaves a stale source record alone in a store that can't overwrite conditionally", async () => {
		const { store, options, sourceRecord, editJson } = await setup();
		await buildAndUploadSnapshotBase(store, options);
		const recordPath = sourceRecord();
		editJson(recordPath, (record) => ({ ...record, version: 2 }));
		const before = readFileSync(recordPath, "utf8");
		const rebuilt = await buildAndUploadSnapshotBase(storeWith(store, { putConditional: undefined }), options);
		assert.equal(rebuilt.reused, false);
		assert.equal(readFileSync(recordPath, "utf8"), before);
	});

	test("keeps the record another create wrote meanwhile when the conditional overwrite loses the race", async () => {
		const { store, options, sourceRecord, editJson } = await setup();
		await buildAndUploadSnapshotBase(store, options);
		editJson(sourceRecord(), (record) => ({ ...record, version: 2 }));
		const lost = new SnapshotStoreError({
			code: "precondition-failed",
			storageUrl: store.url,
			summary: "The object changed",
			hint: "Read it again.",
			operation: "putConditional",
		});
		const { wrapped } = conditionalRecorder(store, { etag: '"stale-etag"' }, lost);
		const rebuilt = await buildAndUploadSnapshotBase(wrapped, options);
		assert.equal(rebuilt.reused, false);
	});

	test("fails with storage's error when the conditional overwrite fails for another reason", async () => {
		const { store, options, sourceRecord, editJson } = await setup();
		await buildAndUploadSnapshotBase(store, options);
		editJson(sourceRecord(), (record) => ({ ...record, version: 2 }));
		const refusal = new SnapshotStoreError({
			code: "access-denied",
			storageUrl: store.url,
			summary: "Access denied",
			hint: "Check the credential.",
			operation: "putConditional",
		});
		const { wrapped } = conditionalRecorder(store, { etag: '"stale-etag"' }, refusal);
		await assert.rejects(buildAndUploadSnapshotBase(wrapped, options), (error) => error === refusal);
	});
});
