import assert from "node:assert/strict";
import { appendFile, readFile } from "node:fs/promises";
import type { SqliteDatabase, SqliteRow, SqliteValue } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import type { StorageAdapterModule } from "../../packages/coding-agent/src/core/storage/provider.js";

interface EndedQueueGates {
	readonly loadGate?: string;
	readonly takeOverGate?: string;
	readonly insertGate?: string;
	readonly failDeleteGate?: string;
}

async function parkOnGate(gate: string): Promise<void> {
	const initial = await readFile(gate, "utf8").catch(() => "");
	if (initial.trim() !== "closed") return;
	await appendFile(`${gate}.parked`, "parked\n");
	for (;;) {
		const state = await readFile(gate, "utf8").catch(() => "");
		if (state.trim() !== "closed") return;
		await new Promise<void>((resolveWait) => setTimeout(resolveWait, 10));
	}
}

/**
 * Parks selected ended-child queue SQL operations while their gate file contains `"closed"`, after appending
 * `"parked\n"` to `<gate>.parked`:
 * - `loadGate`: `load()` size scan (`SELECT seq, bytes FROM ...intercom_ended_child_queue`)
 * - `takeOverGate`: `takeOver()` holder update (`UPDATE ...intercom_ended_child_meta SET holder_pid = ...`)
 * - `insertGate`: `add()` queue insert (`INSERT INTO ...intercom_ended_child_queue`)
 */
function withEndedQueueLoadGate(database: SqliteDatabase, gates: EndedQueueGates): SqliteDatabase {
	let loadParkedOnce = false;
	let takeOverParkedOnce = false;
	let insertParkedOnce = false;
	const maybeParkLoad = async (sql: string): Promise<void> => {
		if (
			gates.loadGate === undefined ||
			loadParkedOnce ||
			!sql.trimStart().startsWith("SELECT seq, bytes FROM ") ||
			!sql.includes("intercom_ended_child_queue")
		) {
			return;
		}
		const initial = await readFile(gates.loadGate, "utf8").catch(() => "");
		if (initial.trim() !== "closed") return;
		loadParkedOnce = true;
		await parkOnGate(gates.loadGate);
	};
	const maybeParkWrite = async (sql: string): Promise<void> => {
		const trimmed = sql.trimStart();
		if (
			gates.takeOverGate !== undefined &&
			!takeOverParkedOnce &&
			trimmed.startsWith("UPDATE ") &&
			sql.includes("intercom_ended_child_meta") &&
			sql.includes("holder_pid")
		) {
			const initial = await readFile(gates.takeOverGate, "utf8").catch(() => "");
			if (initial.trim() === "closed") {
				takeOverParkedOnce = true;
				await parkOnGate(gates.takeOverGate);
			}
		}
		if (
			gates.insertGate !== undefined &&
			!insertParkedOnce &&
			trimmed.startsWith("INSERT INTO ") &&
			sql.includes("intercom_ended_child_queue")
		) {
			const initial = await readFile(gates.insertGate, "utf8").catch(() => "");
			if (initial.trim() === "closed") {
				insertParkedOnce = true;
				await parkOnGate(gates.insertGate);
			}
		}
		if (
			gates.failDeleteGate !== undefined &&
			trimmed.startsWith("DELETE FROM ") &&
			sql.includes("intercom_ended_child_queue")
		) {
			const state = (await readFile(gates.failDeleteGate, "utf8").catch(() => "")).trim();
			if (state === "fail") {
				throw new Error("simulated post-commit cleanup delete failure");
			}
		}
	};
	const maybeInterceptNoopDelete = async (sql: string): Promise<boolean> => {
		if (
			gates.failDeleteGate === undefined ||
			!sql.trimStart().startsWith("DELETE FROM ") ||
			!sql.includes("intercom_ended_child_queue")
		) {
			return false;
		}
		const state = (await readFile(gates.failDeleteGate, "utf8").catch(() => "")).trim();
		return state === "noop";
	};
	return {
		descriptor: database.descriptor,
		exec: (sql) => database.exec(sql),
		run: async (sql, ...params) => {
			await maybeParkWrite(sql);
			if (await maybeInterceptNoopDelete(sql)) return { changes: 0 };
			return database.run(sql, ...params);
		},
		get: <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => database.get<T>(sql, ...params),
		all: async <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => (
			await maybeParkLoad(sql), database.all<T>(sql, ...params)
		),
		transaction: (callback, options) => {
			if (options?.readOnly === true) {
				// Run read-only queries without holding the single-connection write-transaction mutex while parked.
				return callback({
					exec: (sql) => database.exec(sql),
					run: async (sql, ...params) => {
						await maybeParkWrite(sql);
						if (await maybeInterceptNoopDelete(sql)) return { changes: 0 };
						return database.run(sql, ...params);
					},
					get: <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => database.get<T>(sql, ...params),
					all: async <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => (
						await maybeParkLoad(sql), database.all<T>(sql, ...params)
					),
				});
			}
			return database.transaction(
				(tx) =>
					callback({
						exec: (sql) => tx.exec(sql),
						run: async (sql, ...params) => {
							await maybeParkWrite(sql);
							if (await maybeInterceptNoopDelete(sql)) return { changes: 0 };
							return tx.run(sql, ...params);
						},
						get: <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => tx.get<T>(sql, ...params),
						all: async <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => (
							await maybeParkLoad(sql), tx.all<T>(sql, ...params)
						),
					}),
				options,
			);
		},
		close: () => database.close(),
	};
}

export default {
	atomicStorageAdapter: 1,
	async openDatabase(options) {
		assert.equal(typeof options.path, "string");
		const database = await openNodeSqliteDatabase(String(options.path));
		const gates: EndedQueueGates = {
			...(typeof options.loadGate === "string" ? { loadGate: options.loadGate } : {}),
			...(typeof options.takeOverGate === "string" ? { takeOverGate: options.takeOverGate } : {}),
			...(typeof options.insertGate === "string" ? { insertGate: options.insertGate } : {}),
			...(typeof options.failDeleteGate === "string" ? { failDeleteGate: options.failDeleteGate } : {}),
		};
		if (
			gates.loadGate !== undefined ||
			gates.takeOverGate !== undefined ||
			gates.insertGate !== undefined ||
			gates.failDeleteGate !== undefined
		) {
			return withEndedQueueLoadGate(database, gates);
		}
		return database;
	},
} satisfies StorageAdapterModule;
