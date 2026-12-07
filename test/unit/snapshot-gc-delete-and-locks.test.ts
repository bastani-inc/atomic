/**
 * Garbage collection's delete step, its locks and check objects, the store clock it reads, and the words of its
 * refusals.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { deleteCollectedObjects } from "../../packages/coding-agent/src/core/snapshot-storage/gc.js";
import {
	collectSnapshotStoreGarbage,
	dataObjectKey,
	LocalSnapshotObjectStore,
	manifestObjectKey,
	type SnapshotDeleteManyResult,
	type SnapshotObjectMeta,
	type SnapshotObjectStore,
	SnapshotStoreError,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

const HOUR = 3600;
const dirs: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A local store, and a way to put an object whose last-modified time is `ageSeconds` before `now`. */
function newStore(now = Date.now()) {
	const dir = mkdtempSync(join(tmpdir(), "atomic-gc-delete-"));
	dirs.push(dir);
	const root = join(dir, "store");
	const store = new LocalSnapshotObjectStore(root);
	const put = async (key: string, value: unknown, ageSeconds = 0) => {
		const bytes = new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
		const sha256 = sha256Bytes(bytes);
		await store.putIfAbsent(key, bytes, { sha256, size: bytes.byteLength });
		const at = new Date(now - ageSeconds * 1000);
		utimesSync(join(root, ...key.split("/")), at, at);
		return { key, sha256, size: bytes.byteLength };
	};
	const exists = async (key: string): Promise<boolean> => (await store.head(key)) !== undefined;
	return { store, put, exists };
}

/** `store` with some of its methods replaced; everything else is the store's own. */
function withOverrides(store: SnapshotObjectStore, overrides: Partial<SnapshotObjectStore>): SnapshotObjectStore {
	return new Proxy(store, {
		get(target, property) {
			if (Object.hasOwn(overrides, property)) return overrides[property as keyof SnapshotObjectStore];
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** `store` as a store that sends no Date header lists it: without a store clock. */
function withoutDateHeader(store: SnapshotObjectStore): SnapshotObjectStore {
	return withOverrides(store, {
		listPage: async (prefix, options) => {
			const { storeNow: _storeNow, ...page } = await store.listPage(prefix, options);
			return page;
		},
	});
}

/**
 * `store`, but listing `prefix` reports the store clock `storeNow` and gives the objects `lastModified` says.
 * A store that sends a Date header lists this way.
 */
function withListing(
	store: SnapshotObjectStore,
	listings: Readonly<
		Record<string, { readonly storeNow?: Date; readonly lastModified?: (key: string) => Date | undefined }>
	>,
): SnapshotObjectStore {
	return withOverrides(store, {
		listPage: async (prefix, options) => {
			const page = await store.listPage(prefix, options);
			const listing = listings[prefix];
			if (listing === undefined) return page;
			return {
				...page,
				...(listing.storeNow !== undefined ? { storeNow: listing.storeNow } : {}),
				objects: page.objects.map((object) => ({
					...object,
					lastModified: listing.lastModified?.(object.key) ?? object.lastModified,
				})),
			};
		},
	});
}

async function refusal(run: Promise<unknown>): Promise<SnapshotStoreError> {
	try {
		await run;
	} catch (error) {
		assert.ok(error instanceof SnapshotStoreError, String(error));
		return error;
	}
	assert.fail("expected garbage collection to refuse");
}

const meta = (key: string, extra: Partial<SnapshotObjectMeta> = {}): SnapshotObjectMeta => ({
	key,
	size: 1,
	lastModified: new Date("2026-12-06T10:00:00.000Z"),
	...extra,
});

/** A store that records each deleteMany call and deletes everything it is sent. */
function recordingStore() {
	const calls: { readonly targets: readonly unknown[]; readonly signal?: AbortSignal }[] = [];
	const store = {
		url: "gs://bucket/snapshots",
		deleteMany: async (targets: readonly unknown[], options?: { readonly signal?: AbortSignal }) => {
			calls.push({ targets, ...(options?.signal !== undefined ? { signal: options.signal } : {}) });
			return {
				deleted: targets.map((target) => (typeof target === "string" ? target : (target as { key: string }).key)),
				skippedPrecondition: [],
				failed: [],
			} satisfies SnapshotDeleteManyResult;
		},
	} as unknown as SnapshotObjectStore;
	return { store, calls };
}

describe("the delete step", () => {
	test("deletes nothing without this run's delete check unless no save runs, and says so", async () => {
		for (const probeVerdict of [undefined, { outcome: "not-enforced", reason: "it deleted anyway" }] as const) {
			const { store, calls } = recordingStore();
			const error = await refusal(
				deleteCollectedObjects(store, {
					candidates: [meta("data/sha256/aa/a")],
					manifests: [],
					probeVerdict,
					noActiveWriters: false,
				}),
			);
			assert.deepEqual(
				[error.code, error.operation, error.summary, error.hint, error.retryable],
				[
					"conditional-delete-unsupported",
					"collectGarbage",
					"Nothing was deleted: the check that this storage refuses a stale delete did not run",
					"Run garbage collection again, or pass noActiveWriters (--no-active-writers) while no save runs against this storage.",
					false,
				],
			);
			assert.deepEqual(calls, []);
		}
	});

	test("with no save running and no fence, sends each object's own version conditions and the caller's signal", async () => {
		const { store, calls } = recordingStore();
		const signal = new AbortController().signal;
		const result = await deleteCollectedObjects(store, {
			candidates: [meta("data/a", { etag: "e1", generation: "5", metageneration: "2" }), meta("data/b")],
			manifests: [meta("manifests/m.json", { etag: "e2" })],
			probeVerdict: undefined,
			noActiveWriters: true,
			signal,
		});
		assert.deepEqual(
			calls.map((call) => call.targets),
			[
				[
					{ key: "data/a", ifMatchEtag: "e1", ifGenerationMatch: "5", ifMetagenerationMatch: "2" },
					{ key: "data/b" },
				],
				[{ key: "manifests/m.json", ifMatchEtag: "e2" }],
			],
		);
		assert.deepEqual(
			calls.map((call) => call.signal === signal),
			[true, true],
		);
		assert.deepEqual(result.deleteRes.deleted, ["data/a", "data/b"]);
		assert.deepEqual(result.manifestDeleteRes.deleted, ["manifests/m.json"]);
	});

	test("on a fenced store, sends the time and the version tokens the fence relies on, never the ETag", async () => {
		const at = new Date("2026-12-06T10:00:00.000Z");
		const { store, calls } = recordingStore();
		await deleteCollectedObjects(store, {
			candidates: [
				meta("data/a", { etag: "e1", generation: "5", metageneration: "2" }),
				meta("data/b", { etag: "e3" }),
			],
			manifests: [],
			probeVerdict: { outcome: "enforced", fence: { generation: false, metageneration: false } },
			noActiveWriters: false,
		});
		assert.deepEqual(calls[0]?.targets, [
			{ key: "data/a", ifUnmodifiedSince: at, ifGenerationMatch: "5", ifMetagenerationMatch: "2" },
			{ key: "data/b", ifUnmodifiedSince: at },
		]);
	});

	test("on a fenced store, keeps an object listed without a version token the fence relies on", async () => {
		for (const [fence, kept] of [
			[{ generation: true, metageneration: false }, ["data/no-generation"]],
			[{ generation: false, metageneration: true }, ["data/no-metageneration"]],
			[{ generation: true, metageneration: true }, ["data/no-generation", "data/no-metageneration"]],
		] as const) {
			const { store, calls } = recordingStore();
			const result = await deleteCollectedObjects(store, {
				candidates: [
					meta("data/both", { generation: "1", metageneration: "1" }),
					meta("data/no-generation", { metageneration: "1" }),
					meta("data/no-metageneration", { generation: "1" }),
				],
				manifests: [],
				probeVerdict: { outcome: "enforced", fence },
				noActiveWriters: false,
			});
			assert.deepEqual(result.deleteRes.skippedPrecondition, kept, JSON.stringify(fence));
			assert.deepEqual(
				((calls[0]?.targets ?? []) as { key: string }[]).map((target) => target.key),
				["data/both", "data/no-generation", "data/no-metageneration"].filter((key) => !kept.includes(key as never)),
			);
		}
	});

	test("sends no delete when it keeps every object", async () => {
		const { store, calls } = recordingStore();
		const result = await deleteCollectedObjects(store, {
			candidates: [meta("data/a")],
			manifests: [],
			probeVerdict: { outcome: "enforced", fence: { generation: true, metageneration: false } },
			noActiveWriters: false,
		});
		assert.deepEqual(calls, []);
		assert.deepEqual(result.deleteRes, { deleted: [], skippedPrecondition: ["data/a"], failed: [] });
	});
});

describe("garbage collection's refusals say what stopped it", () => {
	test("an invalid grace", async () => {
		const { store } = newStore();
		const error = await refusal(collectSnapshotStoreGarbage(store, { graceSeconds: -1 }));
		assert.deepEqual([error.code, error.summary], ["invalid-setting", "Invalid graceSeconds value -1"]);
	});

	test("a data listing that returns a key outside its prefix", async () => {
		const { store } = newStore();
		const strayed = withOverrides(store, {
			listPage: async (prefix, options) => {
				const page = await store.listPage(prefix, options);
				return prefix === "data/sha256/" ? { ...page, objects: [meta("elsewhere/x")] } : page;
			},
		});
		const error = await refusal(collectSnapshotStoreGarbage(strayed, { graceSeconds: HOUR, noActiveWriters: true }));
		assert.deepEqual(
			[error.code, error.operation, error.key, error.summary, error.hint, error.retryable],
			[
				"corrupt",
				"collectGarbage",
				"elsewhere/x",
				'Listing "data/sha256/" returned "elsewhere/x", which is outside that prefix',
				"Garbage collection stopped before deleting anything. Check the storage endpoint and prefix.",
				false,
			],
		);
	});

	test("a delete check whose object disappeared twice", async () => {
		const { store } = newStore();
		const vanishing = withOverrides(store, { touch: async () => false });
		const error = await refusal(collectSnapshotStoreGarbage(vanishing, { graceSeconds: HOUR }));
		assert.deepEqual(
			[error.code, error.operation, error.summary, error.hint, error.retryable],
			[
				"gc-active",
				"collectGarbage",
				"Garbage collection stopped: its check of this storage was interrupted twice because the check object disappeared",
				"Nothing was deleted. Another collector may be cleaning up at the same time; run garbage collection again.",
				true,
			],
		);
	});

	test("a delete check whose object is gone doesn't try to re-stamp it", async () => {
		const { store } = newStore();
		const absent = withOverrides(store, {
			head: async (key, options) => (key.startsWith("locks/probe-") ? undefined : store.head(key, options)),
			touch: async () => {
				throw new Error("a separate request failed");
			},
		});
		const error = await refusal(collectSnapshotStoreGarbage(absent, { graceSeconds: HOUR }));
		assert.deepEqual([error.code, error.retryable], ["gc-active", true]);
	});

	test("a delete check whose object was gone after its re-stamp, twice", async () => {
		const { store } = newStore();
		const heads = new Map<string, number>();
		const vanishingAfterTouch = withOverrides(store, {
			head: async (key, options) => {
				if (!key.startsWith("locks/probe-")) return store.head(key, options);
				const seen = (heads.get(key) ?? 0) + 1;
				heads.set(key, seen);
				return seen === 1 ? store.head(key, options) : undefined;
			},
		});
		const error = await refusal(collectSnapshotStoreGarbage(vanishingAfterTouch, { graceSeconds: HOUR }));
		assert.deepEqual(
			[error.code, error.summary],
			[
				"gc-active",
				"Garbage collection stopped: its check of this storage was interrupted twice because the check object disappeared",
			],
		);
	});

	test("a delete check sends the caller's signal with every call but the final clean-up", async () => {
		const { store } = newStore();
		const signals: { readonly method: string; readonly signal: AbortSignal | undefined }[] = [];
		const probeCall =
			<M extends "putIfAbsent" | "head" | "touch" | "deleteMany">(method: M) =>
			async (...args: Parameters<SnapshotObjectStore[M]>) => {
				const [first, , options] = args as unknown as [unknown, unknown, { signal?: AbortSignal } | undefined];
				const key = typeof first === "string" ? first : Array.isArray(first) ? first[0] : undefined;
				const name = typeof key === "string" ? key : (key as { key?: string } | undefined)?.key;
				const signalOf =
					method === "putIfAbsent" ? options?.signal : (args[1] as { signal?: AbortSignal } | undefined)?.signal;
				if (name?.startsWith("locks/probe-")) signals.push({ method, signal: signalOf });
				return (store[method] as (...a: unknown[]) => Promise<unknown>)(...args);
			};
		const recorded = withOverrides(store, {
			putIfAbsent: probeCall("putIfAbsent") as SnapshotObjectStore["putIfAbsent"],
			head: probeCall("head") as SnapshotObjectStore["head"],
			touch: probeCall("touch") as SnapshotObjectStore["touch"],
			deleteMany: probeCall("deleteMany") as SnapshotObjectStore["deleteMany"],
		});
		const signal = new AbortController().signal;
		await collectSnapshotStoreGarbage(recorded, { graceSeconds: HOUR, noActiveWriters: true, signal });
		assert.deepEqual(
			signals.map((call) => [call.method, call.signal === signal]),
			[
				["putIfAbsent", true],
				["head", true],
				["touch", true],
				["head", true],
				["deleteMany", true],
				["deleteMany", false],
			],
		);
	});

	test("a delete check that ends exactly at the collector's lock deadline still counts", async () => {
		const { store } = newStore();
		const ttlSeconds = 10;
		const realNow = performance.now.bind(performance);
		const started = realNow();
		// The first read sets the lock's deadline; the read right after the check's delete is at exactly that deadline.
		let next: number | undefined = started;
		vi.spyOn(performance, "now").mockImplementation(() => {
			const reading = next;
			next = undefined;
			return reading ?? realNow();
		});
		const atDeadline = withOverrides(store, {
			deleteMany: async (targets, options) => {
				const result = await store.deleteMany(targets, options);
				if (targets.some((target) => typeof target !== "string" && target.key.startsWith("locks/probe-"))) {
					assert.equal(result.skippedPrecondition.length, 1);
					next = started + ttlSeconds * 1000;
				}
				return result;
			},
		});
		const result = await collectSnapshotStoreGarbage(atDeadline, { graceSeconds: HOUR, lockTtlSeconds: ttlSeconds });
		assert.equal(result.status, "collected");
	});

	test("a delete check that ended after the collector's lock expired", async () => {
		const { store } = newStore();
		const realNow = performance.now.bind(performance);
		let stalledMs = 0;
		vi.spyOn(performance, "now").mockImplementation(() => realNow() + stalledMs);
		const stalling = withOverrides(store, {
			deleteMany: async (targets, options) => {
				if (targets.some((target) => typeof target !== "string" && target.key.startsWith("locks/probe-"))) {
					stalledMs += 901_000;
				}
				return store.deleteMany(targets, options);
			},
		});
		const error = await refusal(collectSnapshotStoreGarbage(stalling, { graceSeconds: HOUR, lockTtlSeconds: 900 }));
		assert.deepEqual(
			[error.code, error.summary],
			[
				"gc-active",
				"Garbage collection stopped: its check of this storage took longer than its lock, so another collector may have taken over",
			],
		);
	});

	test("a store that deleted the check object with a stale condition, or rejected the condition, names what it did", async () => {
		const { store } = newStore();
		const answers: ((key: string) => SnapshotDeleteManyResult)[] = [
			(key) => ({ deleted: [key], skippedPrecondition: [], failed: [] }),
			(key) => ({
				deleted: [],
				skippedPrecondition: [],
				failed: [{ key, code: "error", message: "precondition not supported" }],
			}),
			(key) => ({
				deleted: [],
				skippedPrecondition: [],
				failed: [{ key: `${key}-other`, code: "error", message: "another object's answer" }],
			}),
		];
		const causes: string[] = [];
		for (const answer of answers) {
			const answering = withOverrides(store, {
				deleteMany: async (targets, options) => {
					const target = targets[0];
					if (typeof target !== "string" && target?.key.startsWith("locks/probe-")) {
						await store.deleteMany([target.key]);
						return answer(target.key);
					}
					return store.deleteMany(targets, options);
				},
			});
			const error = await refusal(collectSnapshotStoreGarbage(answering, { graceSeconds: HOUR }));
			assert.equal(error.code, "conditional-delete-unsupported");
			causes.push(String((error.cause as Error).message).replace(`Delete check on ${store.url}: `, ""));
		}
		assert.deepEqual(causes, [
			"it deleted a re-stamped object using a precondition read before the re-stamp",
			"it rejected a delete conditioned on the object's last-modified time (precondition not supported)",
			"it rejected a delete conditioned on the object's last-modified time (no answer)",
		]);
	});
});

/** A lock another collector wrote, holding it for `holderTtlSeconds`, with `fields` replacing what it says. */
function lockOf(holderTtlSeconds: number, fields: Record<string, unknown> = {}): Record<string, unknown> {
	const createdAt = new Date(Date.now() - HOUR * 1000);
	return {
		version: 1,
		gcId: "other",
		createdAt: createdAt.toISOString(),
		expiresAt: new Date(createdAt.getTime() + holderTtlSeconds * 1000).toISOString(),
		...fields,
	};
}

/** An id that sorts before any random UUID, so its lock is the earlier one. */
const EARLIER = "00000000-0000-0000-0000-000000000000";
const EARLIER_LOCK = `locks/gc-${EARLIER}.json`;

describe("other collectors' locks and check objects", () => {
	/** `store`, but the lock listing has no store clock and every lock's last-modified time is unknown (the epoch). */
	const withoutLockClock = (store: SnapshotObjectStore): SnapshotObjectStore =>
		withOverrides(store, {
			listPage: async (prefix, options) => {
				const { storeNow: _storeNow, ...page } = await store.listPage(prefix, options);
				if (prefix !== "locks/gc-") return { ...page, ...(_storeNow !== undefined ? { storeNow: _storeNow } : {}) };
				return { ...page, objects: page.objects.map((object) => ({ ...object, lastModified: new Date(0) })) };
			},
		});

	test("with no store clock for the locks, collects, and takes every lock's age as zero", async () => {
		const plain = newStore();
		assert.equal(
			(await collectSnapshotStoreGarbage(withoutLockClock(plain.store), { graceSeconds: HOUR })).status,
			"collected",
		);

		const zeroLength = newStore();
		await zeroLength.put(EARLIER_LOCK, { ...lockOf(0) });
		const result = await collectSnapshotStoreGarbage(withoutLockClock(zeroLength.store), { graceSeconds: HOUR });
		assert.equal(result.status, "collected");
		assert.equal(await zeroLength.exists(EARLIER_LOCK), false);
	});

	test("never removes its own lock before its delete check, even when the store says it is old", async () => {
		const s = newStore();
		let own: string | undefined;
		let ownHeldAtCheck: boolean | undefined;
		const aging = withOverrides(s.store, {
			putIfAbsent: async (key, bytes, options) => {
				if (key.startsWith("locks/probe-") && own !== undefined) ownHeldAtCheck = await s.exists(own);
				const result = await s.store.putIfAbsent(key, bytes, options);
				if (key.startsWith("locks/gc-")) own = key;
				return result;
			},
		});
		const listed = withListing(aging, {
			"locks/gc-": {
				storeNow: new Date(Date.now() + 2 * HOUR * 1000),
			},
		});
		const result = await collectSnapshotStoreGarbage(listed, { graceSeconds: HOUR });
		assert.deepEqual([result.status, ownHeldAtCheck], ["collected", true]);
	});

	test("ignores an object beside the locks that isn't a lock", async () => {
		const s = newStore();
		await s.put("locks/gc--notes.txt", "not a lock");
		const result = await collectSnapshotStoreGarbage(s.store, { graceSeconds: HOUR, noActiveWriters: true });
		assert.equal(result.status, "collected");
		assert.equal(await s.exists("locks/gc--notes.txt"), true);
	});

	test("removes an earlier lock exactly as old as this collector's lock time on the store's clock", async () => {
		const s = newStore();
		await s.put(EARLIER_LOCK, lockOf(HOUR));
		const storeNow = new Date(Date.now() + 5_000);
		const listed = withListing(s.store, {
			"locks/gc-": {
				storeNow,
				lastModified: (key) => (key === EARLIER_LOCK ? new Date(storeNow.getTime() - 900_000) : undefined),
			},
		});
		const result = await collectSnapshotStoreGarbage(listed, { graceSeconds: HOUR, noActiveWriters: true });
		assert.equal(result.status, "collected");
		assert.equal(await s.exists(EARLIER_LOCK), false);
	});

	test("removes an earlier lock exactly as old as the time its holder gave it", async () => {
		const s = newStore();
		await s.put(EARLIER_LOCK, lockOf(600));
		const storeNow = new Date(Date.now() + 5_000);
		const listed = withListing(s.store, {
			"locks/gc-": {
				storeNow,
				lastModified: (key) => (key === EARLIER_LOCK ? new Date(storeNow.getTime() - 600_000) : undefined),
			},
		});
		const result = await collectSnapshotStoreGarbage(listed, { graceSeconds: HOUR, noActiveWriters: true });
		assert.equal(result.status, "collected");
	});

	test("respects an earlier lock whose times aren't both text, until it is older than this collector's lock time", async () => {
		for (const fields of [{ expiresAt: 0 }, { createdAt: 99_999 }]) {
			const s = newStore();
			await s.put(EARLIER_LOCK, lockOf(30, fields), 60);
			const result = await collectSnapshotStoreGarbage(s.store, { graceSeconds: HOUR, noActiveWriters: true });
			assert.deepEqual(
				[result.status, result.skipReason],
				["skipped", "another-cleanup-running"],
				JSON.stringify(fields),
			);
		}
	});

	test("removes a check object exactly as old as the lock time, and keeps a younger one and objects beside them that aren't check objects", async () => {
		const s = newStore();
		const probe = "locks/probe-gone-1.json";
		const young = "locks/probe-gone-2.json";
		await s.put(probe, "{}");
		await s.put(young, "{}");
		await s.put("locks/probe-notes.txt", "not a check object", 2 * HOUR);
		const storeNow = new Date(Date.now() + 5_000);
		const listed = withListing(s.store, {
			"locks/gc-": { storeNow },
			"locks/probe-": {
				lastModified: (key) =>
					key === probe
						? new Date(storeNow.getTime() - 900_000)
						: key === young
							? new Date(storeNow.getTime() - 60_000)
							: undefined,
			},
		});
		const result = await collectSnapshotStoreGarbage(listed, { graceSeconds: HOUR, noActiveWriters: true });
		assert.equal(result.status, "collected");
		assert.deepEqual(
			[await s.exists(probe), await s.exists(young), await s.exists("locks/probe-notes.txt")],
			[false, true, true],
		);
	});
});

describe("the store clock garbage collection reports", () => {
	test("is the newest last-modified time it listed when the store sends no Date header", async () => {
		const now = Math.floor(Date.now() / 1000) * 1000;
		const s = newStore(now);
		// The newest object is the head, listed between the manifests and the bases, which are older.
		const m = await s.put(
			manifestObjectKey("s1"),
			{ version: 3, chain: "c1", snapshotId: "s1", generation: 1, blobs: [] },
			2 * HOUR,
		);
		await s.put(
			"heads/c1.json",
			{
				version: 1,
				generation: 1,
				writerId: "host-1",
				snapshotId: "s1",
				manifestKey: manifestObjectKey("s1"),
				manifestSha256: m.sha256,
				baseFingerprint: "b".repeat(64),
				updatedAt: "2026-12-06T12:00:00.000Z",
			},
			60,
		);
		const compact = new TextEncoder().encode("a prepared base's compact image");
		const compactSha256 = sha256Bytes(compact);
		await s.put(dataObjectKey(compactSha256), "a prepared base's compact image", 3 * HOUR);
		await s.put("bases/b1.json", { compactKey: dataObjectKey(compactSha256), compactSha256 }, 3 * HOUR);
		const result = await collectSnapshotStoreGarbage(withoutDateHeader(s.store), {
			graceSeconds: HOUR,
			dryRun: true,
		});
		assert.equal(result.storeNow?.getTime(), now - 60_000);
	});

	test("leaves out listed times at or before 1970", async () => {
		const s = newStore();
		const data = new TextEncoder().encode("listed at the epoch");
		await s.put(dataObjectKey(sha256Bytes(data)), "listed at the epoch");
		const epoch = withOverrides(s.store, {
			listPage: async (prefix, options) => {
				const { storeNow: _storeNow, ...page } = await s.store.listPage(prefix, options);
				return { ...page, objects: page.objects.map((object) => ({ ...object, lastModified: new Date(0) })) };
			},
		});
		const result = await collectSnapshotStoreGarbage(epoch, { graceSeconds: HOUR, dryRun: true });
		assert.deepEqual([result.storeNow, result.dataObjectsScanned, result.candidateObjects], [undefined, 1, []]);
	});
});
