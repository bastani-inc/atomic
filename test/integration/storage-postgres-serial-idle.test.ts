import assert from "node:assert/strict";
import { test } from "vitest";
import { postgresSkipReason, withPostgresDatabase } from "../helpers/postgres-database.js";

const WAITER_LOCK_WAIT_MS = 10_000;
const concurrency = { kind: "serial", domain: "intercom_restoring_reservations" } as const;
const poolerUrl = process.env.ATOMIC_TEST_PGBOUNCER_URL;

for (const [configured, expected] of [
	["4100ms", "4100ms"],
	["1min", "5s"],
] as const) {
	test.skipIf(postgresSkipReason !== undefined)(
		`a serial writer caps the configured idle timeout of ${configured} at ${expected} only for its transaction (#7023)`,
		async () => {
			await withPostgresDatabase(async (scope) => {
				await scope.admin.exec(
					`ALTER DATABASE ${scope.name} SET idle_in_transaction_session_timeout = '${configured}'`,
				);
				const db = await scope.open({ maxConnections: 1, readerMaxConnections: 0 });
				const show = "SHOW idle_in_transaction_session_timeout";
				assert.deepEqual(await db.transaction((tx) => tx.get(show), { concurrency }), {
					idle_in_transaction_session_timeout: expected,
				});
				assert.deepEqual(await db.transaction((tx) => tx.get(show)), {
					idle_in_transaction_session_timeout: configured,
				});
			});
		},
	);
}

for (const route of ["direct", "PgBouncer"] as const) {
	test.skipIf(postgresSkipReason !== undefined || (route === "PgBouncer" && !poolerUrl))(
		`a ${route} serial writer can proceed while an idle holder's callback is still paused (#7023)`,
		async () => {
			await withPostgresDatabase(async (scope) => {
				const pooler = poolerUrl ? new URL(poolerUrl) : undefined;
				if (pooler) pooler.pathname = `/${scope.name}`;
				const holder = await scope.open({
					...(route === "PgBouncer" && pooler ? { url: pooler.href } : {}),
					maxConnections: 1,
				});
				const waiter = await scope.open();
				await waiter.exec("CREATE TABLE serial_writes (value INTEGER PRIMARY KEY)");
				const paused = Promise.withResolvers<void>();
				const resume = Promise.withResolvers<void>();
				let attempts = 0;
				const writing = holder.transaction(
					async (tx) => {
						attempts++;
						await tx.run("INSERT INTO serial_writes VALUES (?)", 1);
						if (attempts === 1) {
							paused.resolve();
							await resume.promise;
						}
						await tx.run("INSERT INTO serial_writes VALUES (?)", 2);
					},
					{ concurrency, retryTransientFailures: true },
				);
				try {
					await Promise.race([paused.promise, writing]);
					await waiter.transaction(
						async (tx) => {
							assert.deepEqual(await tx.all("SELECT value FROM serial_writes"), []);
							await tx.run("INSERT INTO serial_writes VALUES (?)", 3);
						},
						{ concurrency, lockWaitMs: WAITER_LOCK_WAIT_MS },
					);
					assert.equal(attempts, 1);
				} finally {
					resume.resolve();
					await writing.catch(() => {});
				}
				await writing;
				assert.equal(attempts, 2);
				assert.deepEqual(await waiter.all("SELECT value FROM serial_writes ORDER BY value"), [
					{ value: 1 },
					{ value: 2 },
					{ value: 3 },
				]);
			});
		},
	);
}
