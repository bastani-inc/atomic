import { test } from "vitest";
import { expectSilentVerifiedFixture, expectVerifiedFixture } from "./sdk-builtin-host-parity-helpers.js";

// Declared in-file: the duration guard resolves timeout expressions only from numeric consts in this file.
const BUILT_NODE_HOST_PROCESS_TIMEOUT_MS = 60_000;

// #3105: local HTTP transport stays lazy and another session's close preserves its connection.
test(
	"built Node lazy MCP HTTP ownership",
	() => {
		expectVerifiedFixture("sdk-host-lazy-mcp.mjs");
	},
	BUILT_NODE_HOST_PROCESS_TIMEOUT_MS + 5_000,
);

// #3105: the built logger uses owner sinks, not process console, including default no-sink SDK usage.
test(
	"built Node MCP diagnostics are quiet withoutSink=true",
	() => {
		expectSilentVerifiedFixture("sdk-host-mcp-diagnostics.mjs", ["--without-sink"]);
	},
	BUILT_NODE_HOST_PROCESS_TIMEOUT_MS + 5_000,
);

test(
	"built Node Intercom lazy broker group authorization and independent leases",
	() => {
		expectSilentVerifiedFixture("sdk-host-intercom-owners.mjs", [], { allowSqliteWarning: true });
	},
	BUILT_NODE_HOST_PROCESS_TIMEOUT_MS + 5_000,
);

// The Windows launcher's `cmd.exe` holds `broker.log` open while its broker runs, and it hides the broker's process,
// so there the agent directory cannot be removed until the broker exits, and the gated fixture cannot run.
const directSpawnTest = process.platform === "win32" ? test.skip : test;

directSpawnTest.each([false, true])(
	"built Node dispose leaves nothing writing into the agent directory of a broker still starting, startsAfterRemoval=%s (#4727)",
	(startsAfterRemoval) => {
		expectSilentVerifiedFixture(
			"sdk-host-intercom-dispose-broker-spawn.mjs",
			startsAfterRemoval ? ["--starts-after-removal"] : [],
			{ allowSqliteWarning: true },
		);
	},
	BUILT_NODE_HOST_PROCESS_TIMEOUT_MS + 5_000,
);

// #3105: missing optional providers/extractors must not become empty successful tool results.
test(
	"built Node unavailable web dependencies return explicit errors and exit naturally",
	() => {
		expectSilentVerifiedFixture("sdk-host-web-unavailable.mjs");
	},
	BUILT_NODE_HOST_PROCESS_TIMEOUT_MS + 5_000,
);
