#!/usr/bin/env node
// Incremental `npm run build`: runs each build step only when its inputs or outputs changed.
//
// Steps run the same package.json scripts a full build runs. The packages Atomic depends on are
// compiled into a staging directory instead, and only the files whose bytes changed are moved into
// their dist (see refresh-package-dist.mjs), so a process importing one of them while a build runs
// never reads a missing or half-written file. Each step keeps a content-hash stamp under
// node_modules/.cache/atomic-build (see build-stamps.mjs); TypeScript steps also keep their
// tsBuildInfo there, outside the shipped dist directories.
//
// A step runs incrementally only while its stamp still describes its outputs and the state its tools
// keep, and no input file it was built from is gone. Otherwise the Atomic package step removes its dist
// and builds it from scratch, so no file of an earlier build, such as the compiled file of a source
// another commit removed, stays in it.
//
// `npm run build -- --force`, ATOMIC_BUILD_FORCE=1 or a CI environment rebuilds every step.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NATIVE_SOURCES } from "../packages/natives/scripts/native-sources.mjs";
import {
	decideStep,
	fingerprintOutputs,
	formatAge,
	hashInputs,
	listInputFiles,
	readStamp,
	removeStamp,
	writeStamp,
} from "./build-stamps.mjs";
import { refreshPackageDist } from "./refresh-package-dist.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
/** @param {string} root */
const buildCacheDir = (root) => join(root, "node_modules", ".cache", "atomic-build");
export const BUILD_CACHE_DIR = buildCacheDir(repoRoot);

/**
 * How long a local build reuses the fetched models.dev and remote provider catalog snapshot before
 * refetching it. `--force`, ATOMIC_BUILD_FORCE=1 and CI builds always refetch.
 */
export const MODEL_CATALOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Inputs of every step: the build tooling itself, the installed dependency tree, the shared compiler options,
 * the root tsconfig.json that esbuild and Bun.build read for files without a closer one, and Bun's bunfig.toml.
 */
const SHARED_INPUTS = [
	"package.json",
	"package-lock.json",
	"node_modules/.package-lock.json",
	"tsconfig.base.json",
	"tsconfig.json",
	"bunfig.toml",
	"scripts/build.mjs",
	"scripts/build-stamps.mjs",
	"scripts/package-files.mjs",
];

/** Compiles a staged step's package into a staging directory and moves the changed files into its dist. */
const STAGED_DIST_REFRESH = "scripts/refresh-package-dist.mjs";
const TIMER_INPUTS = [
	"packages/timers/src",
	"packages/timers/package.json",
	"packages/timers/tsconfig.build.json",
	"scripts/tsc-with-timers.mjs",
];

/**
 * What split-dist.mjs keeps between runs: the digests of the files it wrote and the compiled files it overwrote or
 * removed, which it bundles again when tsc leaves them alone.
 */
const SPLIT_STATE = { directory: "packages/coding-agent/node_modules/.cache/atomic-split-dist", file: "state.json" };

/** Bundles each forked package's compiled modules into a few shared files (see the script). */
const BUNDLER = "scripts/bundle-package-dist.mjs";
/** What the bundler writes the strings of the code it generates with. */
const BUNDLER_LITERALS = "packages/coding-agent/scripts/code-string-literal.mjs";

/** @param {string} relative */
const isGeneratedModelSource = (relative) =>
	relative.startsWith("packages/ai/src/providers/data/") ||
	relative.includes("/.model-generation-") ||
	relative === "packages/ai/src/models.generated.ts" ||
	/^packages\/ai\/src\/providers\/[^/]+\.models\.ts$/u.test(relative);

/** Environment that changes what cargo and napi produce. */
const NATIVE_ENV =
	/^(?:CARGO_|RUST|NAPI_|CROSS_TARGET$|NATIVE_TARGET$|CC|CXX|AR$|CFLAGS|CXXFLAGS|LDFLAGS|MACOSX_DEPLOYMENT_TARGET$|SDKROOT$|ZIG)/iu;

/**
 * @typedef {object} BuildStep
 * @property {string} name
 * @property {string} packageDir
 * @property {Array<string | import("./build-stamps.mjs").PathSpec>} inputs
 * @property {Array<string | import("./build-stamps.mjs").PathSpec>} outputs
 * @property {Array<{ script: string, tsc?: boolean }>} scripts Package scripts to run in order. `tsc` appends incremental flags.
 * @property {true} [clean] The outputs hold only what the scripts write: a run that cannot be incremental removes them,
 *   and `state`, before the scripts run. tsc never removes the file it compiled from a source that is gone, so this is
 *   how such a file leaves the outputs.
 * @property {{ directory: string, file: string }} [state] Incremental state a script keeps in `directory`, outside the
 *   build cache. The step runs incrementally only while `file` is there.
 * @property {true} [staged] After `scripts`, the package's dist is compiled into a staging directory, with the step's
 *   tsBuildInfo, and only the files whose bytes differ are moved into it (see refresh-package-dist.mjs).
 * @property {ReadonlyArray<"bun" | "rustc">} [toolchains]
 * @property {RegExp} [env] Environment variables whose values are inputs.
 * @property {ReadonlyArray<string>} [after] Steps whose output fingerprints are inputs.
 * @property {{ maxAgeMs: number, label: string }} [snapshot] Output also depends on fetched data, refreshed after `maxAgeMs`.
 */

/** @type {BuildStep[]} */
export const BUILD_STEPS = [
	{
		name: "schema",
		packageDir: "packages/schema",
		inputs: [
			"packages/schema/src",
			"packages/schema/package.json",
			"packages/schema/tsconfig.build.json",
			BUNDLER,
			BUNDLER_LITERALS,
		],
		outputs: ["packages/schema/dist"],
		scripts: [],
		staged: true,
	},
	{
		name: "telemetry",
		packageDir: "packages/telemetry",
		inputs: [
			"packages/telemetry/src",
			"packages/telemetry/package.json",
			"packages/telemetry/tsconfig.build.json",
			BUNDLER,
			BUNDLER_LITERALS,
		],
		outputs: ["packages/telemetry/dist"],
		scripts: [],
		staged: true,
	},
	{
		name: "ai-models",
		packageDir: "packages/ai",
		// models.dev and the other remote catalogs are refetched when the generator or its inputs change,
		// and otherwise once the snapshot is older than MODEL_CATALOG_MAX_AGE_MS.
		inputs: [
			{ path: "packages/ai/src", exclude: isGeneratedModelSource },
			"packages/ai/scripts",
			"packages/ai/package.json",
		],
		outputs: [
			"packages/ai/src/providers/data",
			"packages/ai/src/models.generated.ts",
			{
				path: "packages/ai/src/providers",
				match: isGeneratedModelSource,
				exclude: (relative) => relative.includes("/data/"),
			},
		],
		scripts: [{ script: "generate-models" }],
		snapshot: { maxAgeMs: MODEL_CATALOG_MAX_AGE_MS, label: "model catalog snapshot" },
	},
	{
		name: "ai",
		packageDir: "packages/ai",
		inputs: [
			"packages/ai/src",
			"packages/ai/scripts",
			"packages/ai/package.json",
			"packages/ai/tsconfig.base.json",
			"packages/ai/tsconfig.build.json",
			"packages/ai/tsconfig.json",
			...TIMER_INPUTS,
			BUNDLER,
			BUNDLER_LITERALS,
		],
		outputs: ["packages/ai/dist"],
		// The data the ai-models step left is checked as is: a stale catalog fails the build rather than being fetched again.
		scripts: [{ script: "check:model-data" }],
		staged: true,
		after: ["schema", "telemetry"],
	},
	{
		name: "tui",
		packageDir: "packages/tui",
		inputs: [
			"packages/tui/src",
			"packages/tui/package.json",
			"packages/tui/tsconfig.build.json",
			...TIMER_INPUTS,
			BUNDLER,
			BUNDLER_LITERALS,
		],
		outputs: ["packages/tui/dist"],
		scripts: [],
		staged: true,
	},
	{
		name: "agent",
		packageDir: "packages/agent",
		inputs: [
			"packages/agent/src",
			"packages/agent/package.json",
			"packages/agent/tsconfig.build.json",
			BUNDLER,
			BUNDLER_LITERALS,
		],
		outputs: ["packages/agent/dist"],
		scripts: [],
		staged: true,
		after: ["ai", "schema"],
	},
	{
		name: "codemode",
		packageDir: "packages/codemode",
		inputs: [
			"packages/codemode/src",
			"packages/codemode/package.json",
			"packages/codemode/tsconfig.build.json",
			...TIMER_INPUTS,
		],
		outputs: ["packages/codemode/dist"],
		scripts: [],
		staged: true,
	},
	{
		name: "natives",
		packageDir: "packages/natives",
		inputs: NATIVE_SOURCES,
		outputs: ["packages/natives/native"],
		scripts: [{ script: "build" }],
		toolchains: ["bun", "rustc"],
		env: NATIVE_ENV,
	},
	{
		name: "atomic",
		packageDir: "packages/coding-agent",
		inputs: [
			"packages/coding-agent/src",
			"packages/coding-agent/scripts",
			"packages/coding-agent/in-place-update",
			"packages/coding-agent/package.json",
			"packages/coding-agent/tsconfig.build.json",
			...TIMER_INPUTS,
			"packages/subagents",
			"packages/mcp",
			"packages/web-access",
			"packages/intercom",
		],
		outputs: ["packages/coding-agent/dist"],
		clean: true,
		state: SPLIT_STATE,
		scripts: [
			{ script: "build:tsc", tsc: true },
			{ script: "build:split" },
			{ script: "build:declarations" },
			{ script: "build:assets" },
		],
		toolchains: ["bun"],
		after: ["ai", "tui", "agent", "codemode", "natives"],
	},
];

/** Every input of `step`, shared inputs first. @param {BuildStep} step */
export function stepInputs(step) {
	return [...SHARED_INPUTS, ...(step.staged ? [STAGED_DIST_REFRESH] : []), ...step.inputs];
}

/**
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 */
export function shouldForce(args, env) {
	const truthy = (/** @type {string | undefined} */ value) =>
		value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";
	return args.includes("--force") || truthy(env.ATOMIC_BUILD_FORCE) || truthy(env.CI);
}

/** @type {Map<string, string>} */
const toolchainVersions = new Map();

/** @param {"bun" | "rustc"} tool */
function toolchainVersion(tool) {
	const cached = toolchainVersions.get(tool);
	if (cached !== undefined) return cached;
	const command = tool === "rustc" ? "rustc -vV" : "bun --version";
	const result = spawnSync(command, { cwd: repoRoot, shell: true, encoding: "utf8" });
	const version =
		result.status === 0 ? result.stdout.trim() : `unavailable (${result.status ?? result.error?.message})`;
	toolchainVersions.set(tool, version);
	return version;
}

/**
 * Runs a package.json script the way `npm run` does, with each `node_modules/.bin` on PATH.
 * @param {string} root @param {string} packageDir @param {string} name @param {string[]} extraArgs
 */
function runScript(root, packageDir, name, extraArgs) {
	const manifest = JSON.parse(readFileSync(join(root, packageDir, "package.json"), "utf8"));
	const script = manifest.scripts?.[name];
	if (typeof script !== "string") throw new Error(`${packageDir}/package.json has no "${name}" script`);
	const command = [script, ...extraArgs.map((arg) => `"${arg}"`)].join(" ");
	const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
	const binDirs = [join(root, packageDir, "node_modules", ".bin"), join(root, "node_modules", ".bin")];
	const env = { ...process.env, [pathKey]: [...binDirs, process.env[pathKey] ?? ""].join(delimiter) };
	console.log(`\n> ${packageDir} ${name}: ${command}`);
	const result = spawnSync(command, { cwd: join(root, packageDir), shell: true, stdio: "inherit", env });
	if (result.status !== 0) {
		throw new Error(
			`${packageDir} script "${name}" failed (${result.status ?? result.signal ?? result.error?.message})`,
		);
	}
}

/** @param {BuildStep} step @param {Map<string, string>} outputHashes */
function stepKeys(step, outputHashes) {
	/** @type {Record<string, string | undefined>} */
	const keys = { node: process.version, platform: process.platform, arch: process.arch };
	for (const tool of step.toolchains ?? []) keys[`toolchain:${tool}`] = toolchainVersion(tool);
	if (step.env) {
		for (const [name, value] of Object.entries(process.env)) if (step.env.test(name)) keys[`env:${name}`] = value;
	}
	for (const upstream of step.after ?? []) keys[`after:${upstream}`] = outputHashes.get(upstream);
	return keys;
}

/**
 * Removes a clean step's outputs and its scripts' state, so it builds from scratch.
 * @param {string} root @param {BuildStep} step
 */
function removeOutputs(root, step) {
	const paths = [
		...step.outputs.map((output) => (typeof output === "string" ? output : output.path)),
		...(step.state ? [step.state.directory] : []),
	].filter((path) => existsSync(join(root, path)));
	if (paths.length === 0) return;
	console.log(`[build] ${step.name}: removing ${paths.join(" and ")} to build from scratch`);
	for (const path of paths) {
		try {
			rmSync(join(root, path), { recursive: true, force: true, maxRetries: 5 });
		} catch (error) {
			const code = /** @type {NodeJS.ErrnoException} */ (error).code ?? String(error);
			throw new Error(
				`${step.name}: cannot remove ${path} (${code}), so it cannot build from scratch. A program may have a file in it open, such as Atomic started from it: stop that program, then run \`npm run build\` again.`,
			);
		}
	}
}

/**
 * Runs every step whose stamp does not match its inputs and outputs.
 * @param {{ force: boolean, steps?: ReadonlyArray<BuildStep>, root?: string }} options `steps` runs only those steps,
 *   in order; `root` is the repository the paths of the steps are relative to.
 */
export function build({ force, steps = BUILD_STEPS, root = repoRoot }) {
	const cacheDir = buildCacheDir(root);
	if (force) rmSync(cacheDir, { recursive: true, force: true });
	/** @type {Map<string, string>} */
	const outputHashes = new Map();
	for (const step of steps) {
		const stampPath = join(cacheDir, `${step.name}.stamp.json`);
		const tsBuildInfo = join(cacheDir, `${step.name}.tsbuildinfo`);
		const inputs = stepInputs(step);
		const inputHash = hashInputs(root, inputs, stepKeys(step, outputHashes));
		const inputFiles = listInputFiles(root, inputs);
		const stamp = readStamp(stampPath);
		const stateFile = step.state && join(step.state.directory, step.state.file);
		const decision = decideStep({
			force,
			stamp,
			inputHash,
			inputFiles,
			outputs: fingerprintOutputs(root, step.outputs),
			missingState: stateFile !== undefined && !existsSync(join(root, stateFile)) ? stateFile : undefined,
			maxAgeMs: step.snapshot?.maxAgeMs,
		});
		if (decision.reason === undefined) {
			console.log(`[build] ${step.name}: up to date`);
			outputHashes.set(step.name, stamp?.outputHash ?? "");
		} else {
			const builtAt = Date.now();
			console.log(`[build] ${step.name}: building (${decision.reason})`);
			removeStamp(stampPath);
			if (!decision.incremental) {
				rmSync(tsBuildInfo, { force: true });
				if (step.clean) removeOutputs(root, step);
			}
			for (const { script, tsc } of step.scripts) {
				runScript(root, step.packageDir, script, tsc ? ["--incremental", "--tsBuildInfoFile", tsBuildInfo] : []);
			}
			if (step.staged) {
				refreshPackageDist(join(root, step.packageDir), { generateModelData: false, tsBuildInfoFile: tsBuildInfo });
			}
			const outputs = fingerprintOutputs(root, step.outputs);
			if (outputs.missing.length > 0) throw new Error(`${step.name} did not produce ${outputs.missing.join(", ")}`);
			writeStamp(stampPath, { inputHash, inputFiles, outputHash: outputs.hash, builtAt });
			outputHashes.set(step.name, outputs.hash);
			if (decision.stale && step.snapshot && stamp) {
				const previous = Number.isFinite(stamp.builtAt) ? new Date(stamp.builtAt).toISOString() : "an unknown time";
				console.log(
					`[build] ${step.name}: refreshed the ${step.snapshot.label} from ${previous}, older than ${formatAge(step.snapshot.maxAgeMs)}`,
				);
			}
		}
	}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	const args = process.argv.slice(2);
	const unknown = args.filter((arg) => arg !== "--force");
	if (unknown.length > 0) {
		console.error(`Unknown argument: ${unknown.join(" ")}\nUsage: npm run build [-- --force]`);
		process.exit(2);
	}
	try {
		build({ force: shouldForce(args, process.env) });
	} catch (error) {
		console.error(`[build] ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
}
