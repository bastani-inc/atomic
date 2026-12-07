import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	type SnapshotObjectMeta,
	type SnapshotObjectStore,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { assertRemoteBaseIntact } from "../../packages/coding-agent/src/core/snapshots/base-image.js";
import { isSnapshotError } from "../../packages/coding-agent/src/core/snapshots/index.js";

const folders: string[] = [];

afterEach(() => {
	while (folders.length > 0) rmSync(folders.pop()!, { recursive: true, force: true });
});

function tempFolder(): string {
	const folder = mkdtempSync(join(tmpdir(), "atomic-base-remote-"));
	folders.push(folder);
	return folder;
}

const BYTES = new TextEncoder().encode("prepared base object bytes");
const BASE = {
	baseId: "base-0123456789abcdef0123456789abcdef",
	rawSha256: "a".repeat(64),
	compactKey: "data/sha256/ab/compact-object",
	compactSha256: sha256Bytes(BYTES),
	compactBytes: BYTES.byteLength,
};
const REFUSAL_HINT =
	"refusing to publish. Prepare the base again, or point snapshots.baseStorage at the storage that holds it.";

type Version = Partial<Pick<SnapshotObjectMeta, "etag" | "generation" | "size">> | undefined;

/**
 * A base store that answers `head` from a script of versions (the last one repeats) and serves `bytes` on a read,
 * checking them against the SHA-256 the caller expects the way the real stores do.
 */
function baseStore(versions: readonly Version[], options: { bytes?: Uint8Array; readResult?: boolean } = {}) {
	const bytes = options.bytes ?? BYTES;
	const heads = [...versions];
	let reads = 0;
	const store = {
		async head(key: string, opts?: { readonly signal?: AbortSignal }): Promise<SnapshotObjectMeta | undefined> {
			opts?.signal?.throwIfAborted();
			const next = heads.length > 1 ? heads.shift() : heads[0];
			if (next === undefined) return undefined;
			return { key, size: next.size ?? bytes.byteLength, lastModified: new Date(0), ...next };
		},
		async getToFile(
			_key: string,
			destPath: string,
			opts?: { readonly expectedSha256?: string | null; readonly signal?: AbortSignal },
		): Promise<boolean> {
			reads += 1;
			if (options.readResult === false) return false;
			if (typeof opts?.expectedSha256 === "string" && sha256Bytes(bytes) !== opts.expectedSha256) {
				throw Object.assign(new Error("object bytes don't match their SHA-256"), { code: "corrupt" });
			}
			writeFileSync(destPath, bytes);
			return true;
		},
	};
	return { store: store as unknown as SnapshotObjectStore, reads: () => reads };
}

function check(
	store: SnapshotObjectStore,
	folder: string,
	overrides: { scope?: string; encrypted?: boolean; base?: typeof BASE; signal?: AbortSignal } = {},
) {
	return assertRemoteBaseIntact(store, overrides.base ?? BASE, {
		baseCacheDir: join(folder, "cache"),
		scope: overrides.scope ?? "base storage A, read with key 1",
		encrypted: overrides.encrypted ?? false,
		workDir: join(folder, "work"),
		...(overrides.signal !== undefined ? { signal: overrides.signal } : {}),
	});
}

function filesUnder(folder: string): string[] {
	return readdirSync(folder, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name));
}

function snapshotErrorWith(code: string, message: string, retryable: boolean): (error: unknown) => boolean {
	return (error) => {
		assert.ok(isSnapshotError(error), `expected a SnapshotError, got ${String(error)}`);
		assert.equal(error.code, code);
		assert.equal(error.message, message);
		assert.equal(error.retryable, retryable);
		return true;
	};
}

function prepareFolder(): string {
	const folder = tempFolder();
	mkdirSync(join(folder, "work"));
	return folder;
}

describe("checking a prepared base kept in separate base storage before a save publishes", () => {
	test("refuses with base-unavailable when the base object is gone from base storage", async () => {
		const folder = prepareFolder();
		const { store, reads } = baseStore([undefined]);
		await assert.rejects(
			check(store, folder),
			snapshotErrorWith(
				"base-unavailable",
				`Prepared base object "${BASE.compactKey}" for base "${BASE.baseId}" is missing from base storage.`,
				false,
			),
		);
		assert.equal(reads(), 0);
	});

	test("refuses an unencrypted base object of another size before reading it", async () => {
		const folder = prepareFolder();
		const { store, reads } = baseStore([{ etag: '"v1"', size: BASE.compactBytes + 5 }]);
		await assert.rejects(
			check(store, folder),
			snapshotErrorWith(
				"corrupt",
				`Prepared base object "${BASE.compactKey}" for base "${BASE.baseId}" in base storage has size ${BASE.compactBytes + 5} bytes (expected ${BASE.compactBytes} bytes); ${REFUSAL_HINT}`,
				false,
			),
		);
		assert.equal(reads(), 0);
	});

	test("reads an encrypted base object of another stored size instead of refusing it for its size", async () => {
		const folder = prepareFolder();
		const { store, reads } = baseStore([{ etag: '"v1"', size: BASE.compactBytes + 28 }]);
		await check(store, folder, { encrypted: true });
		assert.equal(reads(), 1);
	});

	test("refuses a base object whose bytes don't match the base's recorded SHA-256", async () => {
		const folder = prepareFolder();
		const wrong = new TextEncoder().encode("prepared base object byteZ");
		const { store } = baseStore([{ etag: '"v1"' }], { bytes: wrong });
		await assert.rejects(
			check(store, folder),
			snapshotErrorWith(
				"corrupt",
				`Prepared base object "${BASE.compactKey}" for base "${BASE.baseId}" in base storage doesn't match its recorded SHA-256 ${BASE.compactSha256}; ${REFUSAL_HINT}`,
				false,
			),
		);
	});

	test("passes on a read failure that isn't a checksum mismatch unchanged", async () => {
		const folder = prepareFolder();
		const failure = Object.assign(new Error("connection reset"), { code: "unreachable" });
		const store = {
			async head(key: string): Promise<SnapshotObjectMeta> {
				return { key, size: BASE.compactBytes, lastModified: new Date(0), etag: '"v1"' };
			},
			async getToFile(): Promise<boolean> {
				throw failure;
			},
		} as unknown as SnapshotObjectStore;
		await assert.rejects(check(store, folder), (error) => error === failure);
	});

	test("refuses with base-unavailable when the object vanishes during the read", async () => {
		const folder = prepareFolder();
		const { store } = baseStore([{ etag: '"v1"' }], { readResult: false });
		await assert.rejects(
			check(store, folder),
			snapshotErrorWith(
				"base-unavailable",
				`Prepared base object "${BASE.compactKey}" for base "${BASE.baseId}" is missing from base storage.`,
				false,
			),
		);
	});

	test("refuses with base-unavailable when the object is gone right after the read", async () => {
		const folder = prepareFolder();
		const { store } = baseStore([{ etag: '"v1"' }, undefined]);
		await assert.rejects(
			check(store, folder),
			snapshotErrorWith(
				"base-unavailable",
				`Prepared base object "${BASE.compactKey}" for base "${BASE.baseId}" is missing from base storage.`,
				false,
			),
		);
	});

	const changedWhileChecked = snapshotErrorWith(
		"corrupt",
		`Prepared base object "${BASE.compactKey}" for base "${BASE.baseId}" in base storage changed while it was being checked; retry the save; ${REFUSAL_HINT}`,
		true,
	);

	test("asks for a retry when the object's ETag changes while it is read", async () => {
		const folder = prepareFolder();
		const { store } = baseStore([{ etag: '"v1"' }, { etag: '"v2"' }]);
		await assert.rejects(check(store, folder), changedWhileChecked);
	});

	test("asks for a retry when a weak ETag changes while the object is read", async () => {
		const folder = prepareFolder();
		const { store } = baseStore([{ etag: 'W/"v1"' }, { etag: 'W/"v2"' }]);
		await assert.rejects(check(store, folder), changedWhileChecked);
	});

	test("asks for a retry when the object's generation changes while it is read", async () => {
		const folder = prepareFolder();
		const { store } = baseStore([
			{ etag: '"same"', generation: "7" },
			{ etag: '"same"', generation: "8" },
		]);
		await assert.rejects(check(store, folder), changedWhileChecked);
	});

	test("asks for a retry when the object's generation goes from empty to missing while it is read", async () => {
		const folder = prepareFolder();
		const { store } = baseStore([{ etag: '"same"', generation: "" }, { etag: '"same"' }]);
		await assert.rejects(check(store, folder), changedWhileChecked);
	});

	test("asks for a retry when the object's size changes while it is read", async () => {
		const folder = prepareFolder();
		const { store } = baseStore([
			{ etag: 'W/"v1"', size: BASE.compactBytes },
			{ etag: 'W/"v1"', size: BASE.compactBytes + 1 },
		]);
		await assert.rejects(check(store, folder), changedWhileChecked);
	});

	test("asks for a retry when the object gains a strong version while it is read", async () => {
		const folder = prepareFolder();
		const { store } = baseStore([{ etag: "" }, { etag: "", generation: "4" }]);
		await assert.rejects(check(store, folder), changedWhileChecked);
	});

	test("leaves no read-back copy in the work folder, whether the check passes or fails", async () => {
		const passing = prepareFolder();
		await check(baseStore([{ etag: '"v1"' }]).store, passing);
		assert.deepEqual(readdirSync(join(passing, "work")), []);

		const failing = prepareFolder();
		await assert.rejects(check(baseStore([{ etag: '"v1"' }, { etag: '"v2"' }]).store, failing));
		assert.deepEqual(readdirSync(join(failing, "work")), []);
	});

	test("stops before contacting base storage when the save is cancelled", async () => {
		const folder = prepareFolder();
		const { store, reads } = baseStore([{ etag: '"v1"' }]);
		const controller = new AbortController();
		const reason = new Error("save cancelled");
		controller.abort(reason);
		await assert.rejects(check(store, folder, { signal: controller.signal }), (error) => error === reason);
		assert.equal(reads(), 0);
	});

	test("stops after the read, recording nothing, when the save is cancelled during it", async () => {
		const folder = prepareFolder();
		const controller = new AbortController();
		const reason = new Error("save cancelled");
		const store = {
			async head(key: string, opts?: { readonly signal?: AbortSignal }): Promise<SnapshotObjectMeta> {
				opts?.signal?.throwIfAborted();
				return { key, size: BASE.compactBytes, lastModified: new Date(0), etag: '"v1"' };
			},
			async getToFile(_key: string, destPath: string): Promise<boolean> {
				writeFileSync(destPath, BYTES);
				controller.abort(reason);
				return true;
			},
		} as unknown as SnapshotObjectStore;
		await assert.rejects(check(store, folder, { signal: controller.signal }), (error) => error === reason);
		assert.deepEqual(filesUnder(folder), []);
	});
});

describe("remembering a base object this machine read in full", () => {
	test("trusts a strong ETag it recorded after a full read, without reading the object again", async () => {
		const folder = prepareFolder();
		const { store, reads } = baseStore([{ etag: '"v1"' }]);
		await check(store, folder);
		await check(store, folder);
		await check(store, folder);
		assert.equal(reads(), 1);
	});

	test("reads the object again once its ETag differs from the recorded one", async () => {
		const folder = prepareFolder();
		const first = baseStore([{ etag: '"v1"' }]);
		await check(first.store, folder);
		const second = baseStore([{ etag: '"v2"' }]);
		await check(second.store, folder);
		assert.equal(second.reads(), 1);
	});

	test("trusts a recorded GCS generation even when the ETag differs", async () => {
		const folder = prepareFolder();
		await check(baseStore([{ etag: '"a"', generation: "17" }]).store, folder);
		const next = baseStore([{ etag: '"b"', generation: "17" }]);
		await check(next.store, folder);
		assert.equal(next.reads(), 0);
	});

	test("reads the object again when its generation changed, even with the same ETag", async () => {
		const folder = prepareFolder();
		await check(baseStore([{ etag: '"a"', generation: "17" }]).store, folder);
		const next = baseStore([{ etag: '"a"', generation: "18" }]);
		await check(next.store, folder);
		assert.equal(next.reads(), 1);
	});

	test("falls back to a strong ETag when the generation is empty", async () => {
		const folder = prepareFolder();
		await check(baseStore([{ etag: '"a"', generation: "" }]).store, folder);
		const sameEtag = baseStore([{ etag: '"a"', generation: "" }]);
		await check(sameEtag.store, folder);
		assert.equal(sameEtag.reads(), 0);
		const otherEtag = baseStore([{ etag: '"b"', generation: "" }]);
		await check(otherEtag.store, folder);
		assert.equal(otherEtag.reads(), 1);
	});

	for (const [label, etag] of [
		["a weak ETag", 'W/"v1"'],
		["an empty ETag", ""],
		["a blank ETag", "   "],
		["no ETag at all", undefined],
	] as const) {
		test(`reads the whole object on every save and records nothing when it has ${label}`, async () => {
			const folder = prepareFolder();
			const { store, reads } = baseStore([etag === undefined ? {} : { etag }]);
			await check(store, folder);
			await check(store, folder);
			assert.equal(reads(), 2);
			assert.deepEqual(
				filesUnder(folder).filter((path) => !path.startsWith(join(folder, "work"))),
				[],
			);
		});
	}

	test("compares a strong ETag after trimming the spaces around it", async () => {
		const folder = prepareFolder();
		await check(baseStore([{ etag: '"v1"' }]).store, folder);
		const padded = baseStore([{ etag: '  "v1"  ' }]);
		await check(padded.store, folder);
		assert.equal(padded.reads(), 0);
	});

	test("keeps separate records for each base storage and credential scope", async () => {
		const folder = prepareFolder();
		await check(baseStore([{ etag: '"v1"' }]).store, folder, { scope: "scope one" });
		const otherScope = baseStore([{ etag: '"v1"' }]);
		await check(otherScope.store, folder, { scope: "scope two" });
		assert.equal(otherScope.reads(), 1);
		const firstAgain = baseStore([{ etag: '"v1"' }]);
		await check(firstAgain.store, folder, { scope: "scope one" });
		assert.equal(firstAgain.reads(), 0);
	});

	// Windows keeps no POSIX mode: its folders' access rules keep the record private there.
	test.skipIf(process.platform === "win32")("keeps the record private to this user", async () => {
		const folder = prepareFolder();
		await check(baseStore([{ etag: '"v1"' }]).store, folder);
		const records = filesUnder(join(folder, "cache"));
		assert.equal(records.length, 1);
		assert.equal(statSync(records[0]!).mode & 0o777, 0o600);
	});

	for (const [label, change] of [
		["a record of another version", (record: Record<string, unknown>) => ({ ...record, version: 2 })],
		["a record for another scope", (record: Record<string, unknown>) => ({ ...record, scope: "elsewhere" })],
		["a record for another object", (record: Record<string, unknown>) => ({ ...record, compactKey: "other" })],
		[
			"a record of another SHA-256",
			(record: Record<string, unknown>) => ({ ...record, compactSha256: "b".repeat(64) }),
		],
		["a record of another size", (record: Record<string, unknown>) => ({ ...record, compactBytes: 1 })],
		["a record whose token isn't text", (record: Record<string, unknown>) => ({ ...record, token: 17 })],
	] as const) {
		test(`doesn't trust ${label}`, async () => {
			const folder = prepareFolder();
			await check(baseStore([{ etag: '"v1"' }]).store, folder);
			const [recordPath] = filesUnder(join(folder, "cache"));
			const record = JSON.parse(readFileSync(recordPath!, "utf8")) as Record<string, unknown>;
			writeFileSync(recordPath!, JSON.stringify(change(record)));
			const next = baseStore([{ etag: '"v1"' }]);
			await check(next.store, folder);
			assert.equal(next.reads(), 1);
		});
	}

	test("reads the object again when its record isn't valid JSON", async () => {
		const folder = prepareFolder();
		await check(baseStore([{ etag: '"v1"' }]).store, folder);
		const [recordPath] = filesUnder(join(folder, "cache"));
		writeFileSync(recordPath!, "{ not json");
		const next = baseStore([{ etag: '"v1"' }]);
		await check(next.store, folder);
		assert.equal(next.reads(), 1);
	});

	test("finishes the check without leaving a temporary file when the record can't be written", async () => {
		const folder = prepareFolder();
		await check(baseStore([{ etag: '"v1"' }]).store, folder);
		const [recordPath] = filesUnder(join(folder, "cache"));
		rmSync(recordPath!);
		mkdirSync(recordPath!);
		await check(baseStore([{ etag: '"v2"' }]).store, folder);
		assert.deepEqual(readdirSync(dirname(recordPath!)), [recordPath!.slice(dirname(recordPath!).length + 1)]);
		assert.ok(statSync(recordPath!).isDirectory());
	});
});
