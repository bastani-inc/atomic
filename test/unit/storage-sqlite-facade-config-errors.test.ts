import assert from "node:assert/strict";
import { inspect } from "node:util";
import { test } from "vitest";
import {
	isRetryableStorageError,
	StorageConfigError,
	StorageUnavailableError,
} from "../../packages/coding-agent/src/core/storage/errors.js";
import { createSqliteDatabase } from "../../packages/coding-agent/src/core/storage/sqlite-facade.js";

const descriptor = { adapter: "custom", location: "db.example.com" };
const SECRET = "s3cret-password";

/**
 * What the PostgreSQL adapter throws for a statement the server refused for a missing privilege: a configuration error
 * whose hint quotes the server's message, which may quote the connection, with the server's error as its cause.
 */
function missingPrivilege(): StorageConfigError {
	const denied = `must be owner of table atomic_open (${SECRET})`;
	return Object.defineProperty(
		new StorageConfigError(
			"sdk",
			"privileges",
			"missing-privilege",
			`Role "atomic_runtime" lacks a privilege PostgreSQL requires: ${denied} (SQLSTATE 42501). Changing Atomic's tables needs their owner: the schema is behind this version of Atomic. Run \`atomic storage migrate\` as the owner role, then start again.`,
		),
		"cause",
		{ value: Object.assign(new Error(denied), { code: "42501" }) },
	);
}

function refusingDatabase() {
	return createSqliteDatabase({
		descriptor,
		redact: (text) => text.replaceAll(SECRET, "[redacted]"),
		execute: () => {
			throw missingPrivilege();
		},
		executeMultiple: () => {
			throw missingPrivilege();
		},
		beginTransaction: () => ({
			execute: () => {
				throw missingPrivilege();
			},
			executeMultiple: () => {
				throw missingPrivilege();
			},
			commit: () => undefined,
			rollback: () => undefined,
		}),
		close: () => undefined,
	});
}

function assertConfigurationError(error: unknown): true {
	assert.ok(error instanceof StorageConfigError, `${String(error)}`);
	assert.ok(!(error instanceof StorageUnavailableError));
	assert.deepEqual([error.source, error.field, error.reason], ["sdk", "privileges", "missing-privilege"]);
	assert.match(error.message, /Run `atomic storage migrate` as the owner role/);
	assert.match(error.hint ?? "", /must be owner of table atomic_open \(\[redacted\]\)/);
	// Nothing of it names the secret: its message, hint, stack and causes.
	assert.doesNotMatch(inspect(error, { depth: null }), new RegExp(SECRET));
	assert.equal(isRetryableStorageError(error), false);
	const cause = error.cause as Error;
	assert.match(cause.message, /must be owner of table atomic_open/);
	assert.doesNotMatch(cause.message, new RegExp(SECRET));
	assert.equal((cause as { code?: string }).code, "42501");
	return true;
}

test("a configuration error the driver reports fails as one, never as an outage, with its hint and cause redacted (#8016)", async () => {
	const database = refusingDatabase();
	try {
		await assert.rejects(database.exec("CREATE TRIGGER atomic_open_trim_fence"), assertConfigurationError);
		await assert.rejects(database.get("SELECT 1"), assertConfigurationError);
		await assert.rejects(
			database.transaction(async (tx) => {
				await tx.exec("CREATE TRIGGER atomic_open_trim_fence");
			}),
			assertConfigurationError,
		);
	} finally {
		await database.close();
	}
});

test("any other driver failure is still reported as the storage being unavailable (#8016)", async () => {
	const database = createSqliteDatabase({
		descriptor,
		execute: () => {
			throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
		},
		executeMultiple: () => undefined,
		beginTransaction: () => {
			throw new Error("unused");
		},
		close: () => undefined,
	});
	try {
		await assert.rejects(database.get("SELECT 1"), (error) => {
			assert.ok(error instanceof StorageUnavailableError);
			return true;
		});
	} finally {
		await database.close();
	}
});
