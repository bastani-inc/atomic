/**
 * The gate the build writes at the path of a module this release removed
 * (`retiredGateSource` in `packages/coding-agent/scripts/in-place-update-gate.mjs`): a process of an earlier release
 * that imports it on demand after an in-place update is told to restart, naming its application and the feature.
 * Each case runs in a process of its own.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	RELEASE_MODULE_STUB,
	releaseVersionModules,
	retiredGateSource,
} from "../../packages/coding-agent/scripts/in-place-update-gate.mjs";
import { bunExecutable, makeTempDirectory, removeTempDirectory, spawnSyncCollect } from "../helpers/runtime.js";

const CHILD_TIMEOUT_MS = 60_000;

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) removeTempDirectory(dir);
});

/** A release record whose processes loaded `holder` (in `dist`), which names that release's version. */
const record = (version: string, holder: string) => ({
	version,
	packages: {
		"@bastani/atomic": {
			files: { [`dist/${holder}`]: ["APP_NAME", "VERSION"], "dist/index.js": ["APP_NAME", "VERSION"] },
			startup: [`dist/${holder}`],
			running: ["dist/index.js", `dist/${holder}`],
		},
	},
});

const RECORDS = [record("1.0.0", "_shared/old.js")];

interface Outcome {
	readonly message?: string;
	readonly loaded?: boolean;
}

/**
 * A process that first loads `_shared/old.js` naming release 1.0.0 and application `appName` (unless `held` is
 * false), then has its installation updated to 2.0.0, which removed the module at `path`, then imports that module the
 * way `importer` says.
 */
function importRetired(
	runtime: "node" | "bun",
	options: {
		readonly path: string;
		readonly exports: readonly string[];
		readonly importer: string;
		readonly appName?: string;
		readonly held?: boolean;
	},
): Outcome {
	const dir = makeTempDirectory("atomic-retired-gate-");
	dirs.push(dir);
	const dist = join(dir, "dist");
	const held = options.held ?? true;
	const { probes, stubs } = releaseVersionModules(RECORDS, () => false);
	if (held) {
		mkdirSync(join(dist, "_shared"), { recursive: true });
		writeFileSync(
			join(dist, "_shared", "old.js"),
			`export const VERSION = "1.0.0";\nexport const APP_NAME = ${JSON.stringify(options.appName ?? "atomic")};\n`,
		);
	}
	const update = [
		...stubs.map((path: string) => [path, RELEASE_MODULE_STUB]),
		[options.path, retiredGateSource({ path: options.path, exports: options.exports, probes, version: "2.0.0" })],
		["importer.js", options.importer],
	];
	const script = join(dir, "process.mjs");
	writeFileSync(
		script,
		[
			'import { mkdirSync, rmSync, writeFileSync } from "node:fs";',
			'import { dirname, join } from "node:path";',
			"const dist = process.argv[2];",
			held ? 'await import(new URL("./dist/_shared/old.js", import.meta.url).href);' : "",
			held ? 'rmSync(join(dist, "_shared", "old.js"));' : "",
			`for (const [path, contents] of ${JSON.stringify(update)}) {`,
			"\tmkdirSync(dirname(join(dist, path)), { recursive: true });",
			"\twriteFileSync(join(dist, path), contents);",
			"}",
			"const outcome = {};",
			"try {",
			'\tawait import(new URL("./dist/importer.js", import.meta.url).href);',
			"\toutcome.loaded = true;",
			"} catch (error) {",
			"\toutcome.message = error.message;",
			"}",
			"console.log(JSON.stringify(outcome));",
		].join("\n"),
	);
	const executable = runtime === "bun" ? bunExecutable() : process.execPath;
	const result = spawnSyncCollect([executable, script, dist], { cwd: dir, timeout: CHILD_TIMEOUT_MS });
	assert.equal(result.exitCode, 0, result.stderr.toString());
	return JSON.parse(result.stdout.toString().trim().split("\n").at(-1) ?? "{}") as Outcome;
}

describe.each(["node", "bun"] as const)("a module this release removed, under %s", (runtime) => {
	test(
		"imported by a process of an earlier release tells it to restart, naming its application and the feature",
		() => {
			const outcome = importRetired(runtime, {
				path: "core/export-html/index.js",
				exports: ["exportSessionToHtml", "default"],
				importer:
					'import render, { exportSessionToHtml } from "./core/export-html/index.js";\nexport { render, exportSessionToHtml };\n',
				appName: "atomic-dev",
			});
			assert.deepEqual(outcome, {
				message:
					"atomic-dev was updated to 2.0.0 while this session was running; restart it to keep using session export.",
			});
		},
		CHILD_TIMEOUT_MS,
	);

	test(
		"at the top of dist, still finds the release's files, and binds only names a module can export",
		() => {
			const outcome = importRetired(runtime, {
				path: "retired.js",
				exports: ["kept", "not-a-name", "default"],
				importer: 'import gone, { kept } from "./retired.js";\nexport { gone, kept };\n',
			});
			assert.ok(
				outcome.message?.startsWith("atomic was updated to 2.0.0 while this session was running; restart it"),
				JSON.stringify(outcome),
			);
		},
		CHILD_TIMEOUT_MS,
	);

	test(
		"imported by a process that holds no earlier release's file tells it to restart as atomic",
		() => {
			const outcome = importRetired(runtime, {
				path: "core/export-html/index.js",
				exports: ["exportSessionToHtml"],
				importer:
					'import { exportSessionToHtml } from "./core/export-html/index.js";\nexport { exportSessionToHtml };\n',
				held: false,
			});
			assert.deepEqual(outcome, {
				message:
					"atomic was updated to 2.0.0 while this session was running; restart it to keep using session export.",
			});
		},
		CHILD_TIMEOUT_MS,
	);
});

describe("the source of a removed module's gate", () => {
	test("exports each name a module can bind, and a default only when the module had one", () => {
		const source = retiredGateSource({
			path: "a/b/c.js",
			exports: ["one", "default", "two-words", "$two"],
			probes: [],
			version: "3.0.0",
		});
		const lines = source.split("\n");
		assert.deepEqual(
			lines.filter((line) => line.startsWith("export ")),
			["export let one;", "export let $two;", "export default undefined;"],
		);
		assert.ok(lines.includes('const root = new URL("../../", import.meta.url);'), source);
		assert.equal(lines.at(-1), "", "the source ends with a newline");
		const withoutDefault = retiredGateSource({ path: "c.js", exports: ["one"], probes: [], version: "3.0.0" });
		assert.ok(!withoutDefault.includes("export default"), withoutDefault);
		assert.ok(withoutDefault.includes('const root = new URL("./", import.meta.url);'), withoutDefault);
	});
});
