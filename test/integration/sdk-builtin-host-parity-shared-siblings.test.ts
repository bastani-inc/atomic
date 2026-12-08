import assert from "node:assert/strict";
import { test } from "vitest";
import { runBuiltNodeFixture } from "./sdk-builtin-host-parity-helpers.js";

// Declared in-file: the duration guard resolves timeout expressions only from numeric consts in this file.
const BUILT_NODE_HOST_PROCESS_TIMEOUT_MS = 60_000;

// #3105: supported shared buses do not transfer listener ownership.
test.each(["loader", "facade"])(
	"built Node shared-%s sibling reload and disposal preserve the other listener and exit naturally",
	(shared) => {
		const result = runBuiltNodeFixture("sdk-host-shared-bus.mjs", [shared]);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		assert.deepEqual(JSON.parse(result.stdout.toString().trim()), {
			distinctOwners: true,
			siblingReloadedAndClosed: true,
			retainedListener: true,
		});
	},
	BUILT_NODE_HOST_PROCESS_TIMEOUT_MS,
);

// #3105: initial owners and queue admission use the same lifecycle in a real Node process.
test.each(["owner", "followUp"])(
	"built Node review %s lifecycle closes naturally",
	(mode) => {
		const result = runBuiltNodeFixture("sdk-host-review-lifecycle.mjs", [mode]);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		assert.deepEqual(JSON.parse(result.stdout.toString().trim()), { mode, closed: true });
	},
	BUILT_NODE_HOST_PROCESS_TIMEOUT_MS,
);

// #3105: release admitted callbacks while disposal is pending, then require real cleanup and natural exit.
test(
	"built Node drains suspended prompt admission before completing disposal",
	() => {
		const result = runBuiltNodeFixture("sdk-host-admission-drain.mjs", ["prompt"]);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		assert.deepEqual(JSON.parse(result.stdout.toString().trim()), {
			scenario: "prompt",
			drained: true,
			providerCalls: 0,
			active: 0,
		});
	},
	BUILT_NODE_HOST_PROCESS_TIMEOUT_MS,
);

// #3105: initial public bind/start owns work before shutdown, with independent release.
test(
	"built Node drains initial startup with cleanup failure",
	() => {
		const result = runBuiltNodeFixture("sdk-host-initial-startup.mjs", ["cleanup"]);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		assert.deepEqual(JSON.parse(result.stdout.toString().trim()), {
			drained: true,
			active: false,
			shutdowns: 1,
			failure: "cleanup",
		});
	},
	BUILT_NODE_HOST_PROCESS_TIMEOUT_MS,
);
