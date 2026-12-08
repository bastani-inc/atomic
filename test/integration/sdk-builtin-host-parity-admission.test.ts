import { test } from "vitest";
import { expectVerifiedFixture } from "./sdk-builtin-host-parity-helpers.js";

// Declared in-file: the duration guard resolves timeout expressions only from numeric consts in this file.
const BUILT_NODE_HOST_PROCESS_TIMEOUT_MS = 60_000;

// #3105: filtered acquisition cleanup must preserve selected shared-runtime capabilities.
test(
	"built Node filtered creation ownership (cleanup)",
	() => {
		expectVerifiedFixture("sdk-host-filtered-acquisition.mjs", ["cleanup"]);
	},
	BUILT_NODE_HOST_PROCESS_TIMEOUT_MS + 5_000,
);

// #3105: built exports preserve per-factory authority and direct action admission.
test(
	"built Node filtered reload boundaries (rollback)",
	() => {
		expectVerifiedFixture("sdk-host-filtered-reload.mjs", ["rollback"]);
	},
	BUILT_NODE_HOST_PROCESS_TIMEOUT_MS + 5_000,
);

test.each(["reload", "drain"])(
	"built Node direct extension admission (%s)",
	(mode) => {
		expectVerifiedFixture("sdk-host-direct-admission.mjs", [mode]);
	},
	BUILT_NODE_HOST_PROCESS_TIMEOUT_MS + 5_000,
);

// #3105: natural Node exit and repeatable GC prove cleanup ownership beyond callback return.
test.each([
	"getter-transaction-cleanup",
	"getter-creation",
	"spawn-close-error",
	"spawn-candidate-error",
	"release-invalidate-throwing",
])(
	"built Node cleanup ownership boundaries (%s)",
	(mode) => {
		expectVerifiedFixture("sdk-host-cleanup-boundaries.mjs", [mode], ["--expose-gc"]);
	},
	BUILT_NODE_HOST_PROCESS_TIMEOUT_MS + 5_000,
);

// #3105: failed factory batches seal together and drain before their cleanup hooks.
test.each(["drain-path", "drain-error", "peer-transaction-overlap", "subset-startup"])(
	"built Node factory rollback ownership (%s)",
	(mode) => {
		expectVerifiedFixture("sdk-host-factory-rollback.mjs", [mode]);
	},
	BUILT_NODE_HOST_PROCESS_TIMEOUT_MS + 5_000,
);
