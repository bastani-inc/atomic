import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
	SnapshotConfigError,
	SnapshotStoreError,
	type SnapshotStoreErrorCode,
	storageNotConfiguredError,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	assertValidBaseId,
	baseMetadataObjectKey,
	isSnapshotError,
	SnapshotError,
	toSnapshotError,
	UNUSABLE_STORAGE_ERROR_CODES,
} from "../../packages/coding-agent/src/core/snapshots/types.js";

function storeError(code: SnapshotStoreErrorCode, retryable?: boolean): SnapshotStoreError {
	return new SnapshotStoreError({
		code,
		storageUrl: "az://acct/container/prefix",
		summary: `store said ${code}`,
		hint: "Try again.",
		...(retryable !== undefined ? { retryable } : {}),
	});
}

function nativeError(code: unknown, message = "native failure"): Error {
	return Object.assign(new Error(message), { code });
}

describe("snapshot error values", () => {
	test("a snapshot error keeps its code and message, is not retryable by default, and carries no conflict details unless given", () => {
		const error = new SnapshotError({ code: "io", message: "disk went away" });

		assert.ok(error instanceof Error);
		assert.equal(error.name, "SnapshotError");
		assert.equal(error.code, "io");
		assert.equal(error.message, "disk went away");
		assert.equal(error.retryable, false);
		assert.equal(Object.hasOwn(error, "cause"), false);
		assert.equal(error.conflict, undefined);
		assert.equal(error.headGeneration, undefined);
		assert.equal(error.expectedGeneration, undefined);
		assert.equal(error.headUpdatedAt, undefined);
		assert.deepEqual(error.toJSON(), {
			name: "SnapshotError",
			code: "io",
			message: "disk went away",
			retryable: false,
		});
		assert.equal(JSON.stringify(error), JSON.stringify(error.toJSON()));
	});

	test("a chain conflict carries the head it collided with into its JSON form", () => {
		const cause = new Error("412");
		const error = new SnapshotError({
			code: "chain-conflict",
			message: "head moved",
			retryable: true,
			conflict: "head-advanced",
			headGeneration: 7,
			expectedGeneration: 5,
			headUpdatedAt: "2026-12-05T10:00:00.000Z",
			cause,
		});

		assert.equal(error.cause, cause);
		assert.equal(error.retryable, true);
		assert.equal(error.conflict, "head-advanced");
		assert.equal(error.headGeneration, 7);
		assert.equal(error.expectedGeneration, 5);
		assert.equal(error.headUpdatedAt, "2026-12-05T10:00:00.000Z");
		assert.deepEqual(error.toJSON(), {
			name: "SnapshotError",
			code: "chain-conflict",
			message: "head moved",
			retryable: true,
			conflict: "head-advanced",
			headGeneration: 7,
			expectedGeneration: 5,
			headUpdatedAt: "2026-12-05T10:00:00.000Z",
		});
	});

	test("a zero generation is still reported", () => {
		const error = new SnapshotError({
			code: "chain-conflict",
			message: "head missing",
			conflict: "head-missing",
			expectedGeneration: 0,
		});

		assert.deepEqual(error.toJSON(), {
			name: "SnapshotError",
			code: "chain-conflict",
			message: "head missing",
			retryable: false,
			conflict: "head-missing",
			expectedGeneration: 0,
		});
	});

	test("isSnapshotError recognises only snapshot errors", () => {
		assert.equal(isSnapshotError(new SnapshotError({ code: "busy", message: "busy" })), true);
		assert.equal(isSnapshotError(new Error("busy")), false);
		assert.equal(isSnapshotError(storageNotConfiguredError("cli")), false);
		assert.equal(isSnapshotError({ code: "busy", message: "busy" }), false);
	});
});

describe("converting failures into snapshot errors", () => {
	test("a snapshot error passes through unchanged", () => {
		const original = new SnapshotError({ code: "busy", message: "wait", retryable: true });
		assert.equal(toSnapshotError(original), original);
	});

	test("a configuration error keeps its code and message and is never retryable", () => {
		const config = storageNotConfiguredError("env");
		const converted = toSnapshotError(config);

		assert.ok(converted instanceof SnapshotError);
		assert.equal(converted.code, "no-storage");
		assert.equal(converted.message, config.message);
		assert.equal(converted.retryable, false);
		assert.equal(converted.cause, config);

		const badUrl = new SnapshotConfigError({
			code: "bad-storage-url",
			source: "settings",
			field: "snapshots.storage",
			summary: "Unsupported URL",
			hint: "Use az://.",
		});
		assert.equal(toSnapshotError(badUrl).code, "bad-storage-url");
	});

	test("storage failures map onto the snapshot error codes a host acts on", () => {
		const expected: readonly [SnapshotStoreErrorCode, string][] = [
			["credentials-missing", "credentials-missing"],
			["credentials-invalid", "credentials-invalid"],
			["credentials-expired", "credentials-expired"],
			["access-denied", "access-denied"],
			["unreachable", "unreachable"],
			["throttled", "throttled"],
			["chain-conflict", "chain-conflict"],
			["corrupt", "corrupt"],
			["invalid-key", "corrupt"],
			["not-found", "corrupt"],
			["precondition-failed", "chain-conflict"],
			["gc-active", "io"],
			["writer-expired", "io"],
			["aborted", "io"],
			["invalid-setting", "invalid-setting"],
			["size-limit-exceeded", "image-too-large"],
			["storage-not-found", "storage-not-found"],
			["no-space", "no-space"],
			["request-rejected", "request-rejected"],
			["conditional-delete-unsupported", "io"],
		];
		for (const [storeCode, snapshotCode] of expected) {
			const original = storeError(storeCode);
			const converted = toSnapshotError(original);
			assert.ok(converted instanceof SnapshotError, storeCode);
			assert.equal(converted.code, snapshotCode, storeCode);
			assert.equal(converted.message, original.message, storeCode);
			assert.equal(converted.cause, original, storeCode);
		}
	});

	test("storage failures keep their retry hint, and only chain conflicts say the head advanced", () => {
		assert.equal(toSnapshotError(storeError("throttled")).retryable, true);
		assert.equal(toSnapshotError(storeError("unreachable")).retryable, true);
		assert.equal(toSnapshotError(storeError("access-denied")).retryable, false);
		assert.equal(toSnapshotError(storeError("corrupt", true)).retryable, true);

		assert.equal(toSnapshotError(storeError("chain-conflict")).conflict, "head-advanced");
		assert.equal(toSnapshotError(storeError("precondition-failed")).conflict, "head-advanced");
		assert.equal(toSnapshotError(storeError("not-found")).conflict, undefined);
		assert.equal(toSnapshotError(storeError("throttled")).conflict, undefined);
	});

	test("a read keeps every other storage code's meaning, and a read without a key names the object plainly", () => {
		const during = (code: SnapshotStoreErrorCode, operation: string, key?: string) =>
			toSnapshotError(
				new SnapshotStoreError({
					code,
					storageUrl: "az://acct/container/prefix",
					...(key === undefined ? {} : { key }),
					operation,
					summary: `store said ${code}`,
					hint: "Try again.",
				}),
			);
		assert.equal(during("throttled", "get").code, "throttled");
		assert.equal(during("not-found", "getToFile").code, "corrupt");
		assert.equal(during("access-denied", "head").code, "access-denied");
		assert.equal(
			during("precondition-failed", "get").message,
			"An object in snapshot storage changed while Atomic was reading it, so the read stopped. Run the command again.",
		);
	});

	test("a read stopped because the object changed under it is a retryable I/O error, not a chain conflict", () => {
		for (const operation of ["head", "get", "getToFile", "list"]) {
			const changed = toSnapshotError(
				new SnapshotStoreError({
					code: "precondition-failed",
					storageUrl: "az://acct/container/prefix",
					key: "data/sha256/6e/6ea6edf8",
					operation,
					summary: `Precondition failed during ${operation}`,
					hint: "The target object already exists or its ETag changed concurrently.",
				}),
			);
			assert.equal(changed.code, "io", operation);
			assert.equal(changed.retryable, true, operation);
			assert.equal(changed.conflict, undefined, operation);
			assert.equal(
				changed.message,
				'"data/sha256/6e/6ea6edf8" in snapshot storage changed while Atomic was reading it, so the read stopped. ' +
					"Run the command again.",
				operation,
			);
		}
		const headWrite = toSnapshotError(
			new SnapshotStoreError({
				code: "precondition-failed",
				storageUrl: "az://acct/container/prefix",
				operation: "compareAndSwapHead",
				summary: "Precondition failed during compareAndSwapHead",
				hint: "Another writer moved the head.",
			}),
		);
		assert.equal(headWrite.code, "chain-conflict");
		assert.equal(headWrite.conflict, "head-advanced");
	});

	test("native blockdiff failures name a wrong base or a corrupt diff, and other errors become plain I/O errors", () => {
		const sizeMismatch = toSnapshotError(nativeError("BASE_SIZE_MISMATCH", "base is 4096 bytes, expected 8192"));
		assert.equal(sizeMismatch.code, "wrong-base");
		assert.equal(sizeMismatch.message, "base is 4096 bytes, expected 8192");
		assert.equal(sizeMismatch.retryable, false);

		assert.equal(toSnapshotError(nativeError("BASE_HASH_MISMATCH")).code, "wrong-base");

		const corrupt = toSnapshotError(nativeError("CORRUPT", "bad header"));
		assert.equal(corrupt.code, "corrupt");
		assert.equal(corrupt.message, "bad header");
		assert.equal(corrupt.retryable, false);

		const other = nativeError("EIO", "read failed");
		const io = toSnapshotError(other);
		assert.equal(io.code, "io");
		assert.equal(io.message, "read failed");
		assert.equal(io.retryable, false);
		assert.equal(io.cause, other);

		assert.equal(toSnapshotError(nativeError(42)).code, "io");
		assert.equal(toSnapshotError(new Error("plain")).code, "io");
	});

	test("a full disk or a used-up quota says so, names the file when it is known, and isn't retried", () => {
		for (const code of ["ENOSPC", "EDQUOT"]) {
			const named = toSnapshotError(Object.assign(new Error("full"), { code, path: "/var/images/wt.img" }));
			assert.equal(named.code, "no-space", code);
			assert.equal(named.retryable, false, code);
			assert.equal(
				named.message,
				`There's no space left on the disk that holds "/var/images/wt.img" (${code}), so nothing was saved. ` +
					"Free space on that disk and try again.",
			);
		}
		assert.equal(
			toSnapshotError(Object.assign(new Error("full"), { code: "ENOSPC" })).message,
			"There's no space left on the disk that holds a file Atomic was writing (ENOSPC), so nothing was saved. " +
				"Free space on that disk and try again.",
		);
	});

	test("storage problems that need a change of the storage settings are told apart from ones that can pass", () => {
		for (const code of [
			"no-storage",
			"bad-storage-url",
			"credentials-missing",
			"credentials-invalid",
			"credentials-expired",
			"access-denied",
			"storage-not-found",
			"request-rejected",
		]) {
			assert.equal(UNUSABLE_STORAGE_ERROR_CODES.has(code), true, code);
		}
		for (const code of ["unreachable", "throttled", "io", "chain-conflict", "no-space", "corrupt"]) {
			assert.equal(UNUSABLE_STORAGE_ERROR_CODES.has(code), false, code);
		}
	});

	test("a thrown value that is not an error becomes an I/O error carrying its text", () => {
		const converted = toSnapshotError("socket closed");
		assert.equal(converted.code, "io");
		assert.equal(converted.message, "socket closed");
		assert.equal(converted.retryable, false);
		assert.equal(converted.cause, "socket closed");

		assert.equal(toSnapshotError(undefined).message, "undefined");
	});
});

describe("file system permission failures", () => {
	test("a permission or read-only failure names the folder and both ways to fix it", () => {
		const fixes =
			"Make that folder writable, or choose a folder you own: for snapshot storage set snapshots.storage " +
			"(for example `atomic snapshots on --storage file://$HOME/atomic-snapshots`), and for worktree images set snapshots.imageDir.";
		for (const code of ["EACCES", "EPERM"]) {
			const original = Object.assign(new Error("denied"), { code, path: "/srv/snapshots" });
			const converted = toSnapshotError(original);
			assert.equal(converted.code, "access-denied", code);
			assert.equal(converted.retryable, false, code);
			assert.equal(converted.cause, original, code);
			assert.equal(converted.message, `Atomic can't write to /srv/snapshots: permission denied. ${fixes}`, code);
		}
		const readOnly = toSnapshotError(Object.assign(new Error("ro"), { code: "EROFS", path: "/mnt/ro" }));
		assert.equal(readOnly.code, "access-denied");
		assert.equal(readOnly.message, `Atomic can't write to /mnt/ro: the file system is read-only. ${fixes}`);

		for (const path of [undefined, "", 7]) {
			const unnamed = toSnapshotError(Object.assign(new Error("denied"), { code: "EACCES", path }));
			assert.equal(
				unnamed.message,
				`Atomic can't write to a snapshot folder: permission denied. ${fixes}`,
				String(path),
			);
		}
	});
});

describe("prepared base identifiers", () => {
	test("accept plain names up to 128 characters and map them under bases/", () => {
		const longest = `b${"x".repeat(127)}`;
		assert.equal(assertValidBaseId("base-1.2_3"), "base-1.2_3");
		assert.equal(assertValidBaseId("7"), "7");
		assert.equal(assertValidBaseId(longest), longest);
		assert.equal(baseMetadataObjectKey("base-1.2_3"), "bases/base-1.2_3.json");
	});

	test("refuse names that could escape the bases/ prefix or are not plain names", () => {
		for (const baseId of [
			"",
			".",
			"..",
			"a..b",
			"../evil",
			"a/b",
			"a\\b",
			"-lead",
			".hidden",
			"b c",
			`b${"x".repeat(128)}`,
		]) {
			assert.throws(
				() => assertValidBaseId(baseId),
				(error: unknown) =>
					error instanceof SnapshotError &&
					error.code === "corrupt" &&
					error.retryable === false &&
					error.message === `Invalid snapshot base identifier "${baseId}".`,
				JSON.stringify(baseId),
			);
		}
		assert.throws(() => baseMetadataObjectKey("../evil"), /Invalid snapshot base identifier/);
		assert.throws(() => assertValidBaseId(42 as unknown as string), /Invalid snapshot base identifier "42"/);
	});
});
