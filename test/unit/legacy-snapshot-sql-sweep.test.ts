import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { LegacyStoreFixture } from "../helpers/legacy-snapshot-fixture.js";
import {
	legacyBackgroundSweepCases,
	legacySchemaShapes,
	legacySweepScopeCases,
	type OpenLegacyStore,
	sweepStoreOfShape,
} from "../helpers/legacy-snapshot-sweep-cases.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const databases: SqliteDatabase[] = [];
const directories: string[] = [];

afterEach(async () => {
	for (const database of databases.splice(0)) await database.close();
	for (const directory of directories.splice(0)) removeTempDirectory(directory);
});

const openSqliteStore: OpenLegacyStore = async (shape = {}) => {
	const directory = makeTempDirectory("atomic-legacy-sweep-");
	directories.push(directory);
	const database = await openNodeSqliteDatabase(join(directory, "sessions.sqlite"));
	databases.push(database);
	return LegacyStoreFixture.create(database, shape);
};

describe("SQLite: clearing pre-0.11 snapshot entries from one session", () => {
	for (const scenario of legacySweepScopeCases) test(scenario.name, () => scenario.run(openSqliteStore));
});

describe("SQLite: the background pass over pre-0.11 snapshot data", () => {
	for (const scenario of legacyBackgroundSweepCases) test(scenario.name, () => scenario.run(openSqliteStore), 30_000);
});

describe("SQLite: older and partial pre-0.11 schemas", () => {
	for (const { name, shape } of legacySchemaShapes) {
		test(`sweeps a store with ${name}`, () => sweepStoreOfShape(openSqliteStore, shape));
	}
	test("sweeps a store whose tables carry a prefix", () => sweepStoreOfShape(openSqliteStore, { prefix: "team_" }));
});
