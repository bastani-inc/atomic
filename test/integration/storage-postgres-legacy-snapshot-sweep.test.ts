import { describe, test } from "vitest";
import { LegacyStoreFixture } from "../helpers/legacy-snapshot-fixture.js";
import {
	legacyBackgroundSweepCases,
	legacySchemaShapes,
	legacySweepScopeCases,
	type OpenLegacyStore,
	sweepStoreOfShape,
} from "../helpers/legacy-snapshot-sweep-cases.js";
import { postgresSkipReason, withPostgresDatabase } from "../helpers/postgres-database.js";

const POSTGRES_LEGACY_SWEEP_TIMEOUT_MS = 90_000;

/** Runs `body` on a database of its own; every store it opens there gets tables under a prefix of its own. */
function withPostgresStores(body: (open: OpenLegacyStore) => Promise<void>): Promise<void> {
	return withPostgresDatabase(async (scope) => {
		const database = await scope.open();
		let opened = 0;
		await body(async (shape = {}) => {
			opened += 1;
			return LegacyStoreFixture.create(database, { ...shape, prefix: `${shape.prefix ?? ""}s${opened}_` });
		});
	});
}

describe.skipIf(postgresSkipReason !== undefined)("PostgreSQL: clearing pre-0.11 snapshot entries", () => {
	for (const scenario of legacySweepScopeCases) {
		test(scenario.name, () => withPostgresStores(scenario.run), POSTGRES_LEGACY_SWEEP_TIMEOUT_MS);
	}
	for (const scenario of legacyBackgroundSweepCases) {
		test(
			`background pass: ${scenario.name}`,
			() => withPostgresStores(scenario.run),
			POSTGRES_LEGACY_SWEEP_TIMEOUT_MS,
		);
	}
	for (const { name, shape } of legacySchemaShapes) {
		test(
			`sweeps a store with ${name}`,
			() => withPostgresStores((open) => sweepStoreOfShape(open, shape)),
			POSTGRES_LEGACY_SWEEP_TIMEOUT_MS,
		);
	}
});
