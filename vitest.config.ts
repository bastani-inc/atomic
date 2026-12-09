import { defineConfig } from "vitest/config";
import { sharedAliases } from "./vitest.base.js";
import { DurationSequencer } from "./test/helpers/duration-sequencer.js";
import { skippedReleaseGateTests } from "./test/helpers/release-gate-tests.js";
import { TEST_TIMEOUT_MS } from "./test/helpers/test-timeout.js";
import { tsconfigCacheKey } from "./test/helpers/tsconfig-cache-key.js";

export { TEST_TIMEOUT_MS };

const setupFiles = [
	"./test/helpers/provider-rate-limit-isolation.ts",
	"./test/helpers/checkout-snapshot-isolation.ts",
];

/**
 * Global setups run once per project in the orchestrator process, before any
 * file is collected.
 *
 * `global-setup-herdr-isolation` strips inherited pane credentials before any
 * workers or CLI fixtures can report to the developer's live Herdr pane.
 *
 * `global-setup-provider-credential-isolation` strips inherited provider
 * credentials and endpoints, so a developer's shell cannot make a provider
 * available to tests that expect only their fixtures' providers.
 *
 * `global-setup-test-directory` creates the per-run directory where workers keep isolated agent homes.
 *
 * `global-setup-intercom-startup-join` keeps interactive test sessions from joining Intercom at startup, so they
 * start no broker unless the test uses Intercom.
 *
 * `global-setup-workspace-links` stops the run when `node_modules` belongs to another checkout, because
 * child-process tests would then run that checkout's build (see scripts/worktree-setup.mjs).
 *
 * `global-setup-natives` builds `@bastani/atomic-natives` only when no
 * compiled binding exists, because a missing binding no longer degrades
 * gracefully: `packages/subagents` imports the Rust control plane statically,
 * and the compiled extension/native boundary contract executes real `glob` and
 * `grep` calls from the syntax-minified sidecar. On the happy path this is a
 * single `existsSync`, so CI — which builds the binding in an explicit step
 * first — and any warm worktree pay nothing.
 */
const workspaceLinksSetup = "./test/global-setup-workspace-links.ts";
const lostWorkersSetup = "./test/global-setup-lost-workers.ts";
const herdrSetup = "./test/global-setup-herdr-isolation.ts";
const providerCredentialSetup = "./test/global-setup-provider-credential-isolation.ts";
const debugSetup = "./test/global-setup-debug-isolation.ts";
const umaskSetup = "./test/global-setup-umask.ts";
const telemetrySetup = "./test/global-setup-telemetry-isolation.ts";
const directorySetup = "./test/global-setup-test-directory.ts";
const nativeSetup = "./test/global-setup-natives.ts";
const intercomStartupJoinSetup = "./test/global-setup-intercom-startup-join.ts";

const project = (
	name: string,
	include: string | readonly string[],
	options: {
		readonly exclude?: readonly string[];
		readonly groupOrder?: number;
	} = {},
) => ({
	resolve: { alias: sharedAliases },
	plugins: [tsconfigCacheKey()],
	test: {
		name,
		root: import.meta.dirname,
		environment: "node" as const,
		globals: true,
		// Drop every mock's records (arguments, `this`, results) before each test: vitest 4's vi.restoreAllMocks() keeps
		// them for the rest of the file, so files that spy on busy code grew by megabytes a test (#5552).
		clearMocks: true,
		include: typeof include === "string" ? [include] : [...include],
		exclude: ["**/node_modules/**", ...(options.exclude ?? []), ...skippedReleaseGateTests()],
		sequence: { groupOrder: options.groupOrder ?? 0 },
		setupFiles,
		globalSetup: [
			umaskSetup,
			workspaceLinksSetup,
			lostWorkersSetup,
			herdrSetup,
			providerCredentialSetup,
			debugSetup,
			telemetrySetup,
			intercomStartupJoinSetup,
			directorySetup,
			nativeSetup,
		],
		testTimeout: TEST_TIMEOUT_MS,
		hookTimeout: TEST_TIMEOUT_MS,
	},
});

/**
 * Unit files that write gigabytes to the disk. snapshot-base-image-check builds, cold-wakes and hashes an image of 1 GiB
 * and 4 MiB. On NTFS the stand-in image is not sparse, so on Windows that test writes several GiB and flushes them, and
 * holds the disk at its throughput limit for about 20 s. On the Windows unit shards of 12-06, the end-to-end snapshot
 * tests that ran beside it, which flush their own images, ran several times slower and timed out at 30 s in 27 of 948
 * runs, against 0 of 708 runs with it elsewhere. It runs after the rest of its shard, beside nothing else.
 */
const largeImageUnit = ["test/unit/snapshot-base-image-check.test.ts"];

const uiGate = "test/integration/interactive-event-loop-guard.test.ts";
/**
 * Integration files that pack, build or install packages: each keeps the runner's CPUs and disk busy for minutes.
 * Beside them, the timing tests of the files running in parallel ran 30-50% slower, and 94% of one day's Windows
 * Intercom integration failures came while one of these ran (against 53% of those files' runs overlapping one). An
 * Intercom file running beside in-place-update-e2e failed about 5 times in 1,000, and beside it and
 * package-split-build-installed together about 14 times in 1,000, against under 1 in 1,000 beside neither. They run
 * after the rest of their shard, beside nothing but each other.
 */
const packingIntegration = [
	"test/integration/in-place-update-e2e.test.ts",
	"test/integration/installed-package-node-extensions.test.ts",
	"test/integration/package-split-build.test.ts",
	"test/integration/package-split-build-installed.test.ts",
	"test/integration/package-split-build-release-compat.test.ts",
];

/**
 * One project per suite directory, so the CI job split and the
 * diagnostics artifact names all survive the move off `bun test <dir>`
 * unchanged, plus the interactive event-loop gate on its own.
 *
 * All projects use native setup: the CI project now executes the minified
 * extension/native binary boundary instead of limiting itself to source inspection.
 *
 * No `pool`, `maxWorkers`, `poolOptions` or `fileParallelism`: a suite that
 * only passes serialized is concealing a test that assumes an idle machine
 * rather than fixing it.
 */
export default defineConfig({
	test: {
		// Longest files first, and duration-balanced `--shard` when requested locally.
		sequence: { sequencer: DurationSequencer },
		projects: [
			project("unit", "test/unit/**/*.test.ts", { exclude: largeImageUnit }),
			project("unit-large-images", largeImageUnit, { groupOrder: 1 }),
			project("integration", "test/integration/**/*.test.ts", {
				exclude: [uiGate, ...packingIntegration],
			}),
			project("integration-ui-gate", uiGate, { groupOrder: 1 }),
			project("integration-packing", packingIntegration, { groupOrder: 2 }),
			project("ci", "test/ci/**/*.test.ts"),
		],
	},
});
