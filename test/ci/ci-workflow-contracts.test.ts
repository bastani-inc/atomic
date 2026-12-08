import assert from "node:assert/strict";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "vitest";
import { parse } from "yaml";
import { docsChecks, MINTLIFY_NODE_RANGE } from "../../scripts/release/release-docs-lib.js";
import {
	canonicalReleaseBaseRef,
	parseReleaseBaseTrailers,
	validateCanonicalReleaseBaseRef,
} from "../../scripts/release-base.js";
import {
	chmodSync,
	fileExistsSync,
	makeDirectorySync,
	makeTempDirectory,
	readDirectorySync,
	readJson,
	readTextSync,
	removeTempDirectory,
	spawnSyncCollect,
	writeTextSync,
} from "../helpers/runtime.js";
import { readText } from "./workflow-text.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
/**
 * The per-test timeout budget is declared once, in vitest.config.ts.
 *
 * It used to live in the three `test:*` package scripts as `--timeout 30000`,
 * because Bun 1.3.14 silently ignores `[test] timeout` in bunfig.toml and CI
 * reached every suite through `bun run <script>`. Under vitest the budget is a
 * config value, so the choke point moves with it -- the policy does not: one
 * platform-neutral value, resolved identically by every project and by CI, never
 * a Windows-only branch. This asserts the resolution, not the spelling.
 */
test("every test suite entry point resolves to one shared per-test timeout", async () => {
	const manifest = (await readJson(join(root, "package.json"))) as { scripts: Record<string, string> };
	const config = (await import("../../vitest.config.js")) as {
		default: { test?: { projects?: { test?: { name?: string; testTimeout?: number } }[] } };
	};
	const projects = config.default.test?.projects ?? [];
	assert.equal(
		projects.length,
		6,
		"one vitest project per suite directory, plus the interactive event-loop gate, the integration files that pack and install builds, and the unit files that write gigabytes to the disk",
	);

	const budgets = new Set<number>();
	for (const script of ["test:unit", "test:integration", "test:ci-contracts"]) {
		const command = manifest.scripts[script];
		assert.ok(command, `missing script: ${script}`);
		const selected = /--project[= ](\S+)/u.exec(command as string);
		assert.ok(selected, `${script} must select exactly one vitest project`);
		const project = projects.find((entry) => entry.test?.name === selected[1]);
		assert.ok(project, `${script} selects an unknown vitest project: ${selected[1]}`);
		const value = project.test?.testTimeout;
		assert.ok(typeof value === "number", `project ${selected[1]} declares no testTimeout`);
		assert.ok(value >= 30_000, `${script} timeout ${value} is below the 30000 ms floor`);
		assert.ok(value <= 120_000, `${script} timeout ${value} would outlive the Windows job budget`);
		budgets.add(value);
	}
	assert.equal(budgets.size, 1, `suite timeouts diverged: ${[...budgets].join(", ")}`);

	// bunfig.toml must not grow a per-test budget again: Bun ignores it, so a
	// value there would look authoritative and enforce nothing.
	assert.doesNotMatch(await readText(join(root, "bunfig.toml")), /^\s*timeout\s*=/mu);
	// No script may reintroduce a second declaration beside the config one.
	for (const command of Object.values(manifest.scripts)) {
		assert.doesNotMatch(command, /--timeout[= ]\d+/u, `the budget lives in vitest.config.ts only: ${command}`);
	}
});

test("npm registry retries declare integer timeouts and ordered backoffs", async () => {
	const npmConfig = new Map(
		(await readText(join(root, ".npmrc")))
			.split("\n")
			.map((line) => /^(?<key>[a-z][a-z-]*)=(?<value>\S+)$/u.exec(line)?.groups)
			.filter((entry): entry is { key: string; value: string } => entry !== undefined)
			.map(({ key, value }) => [key, value]),
	);
	const integerConfig = (name: string): number => {
		const value = npmConfig.get(name);
		assert.ok(value, `.npmrc must declare ${name}`);
		assert.match(value, /^\d+$/u, `${name} must be an integer, received ${value}`);
		return Number(value);
	};
	integerConfig("fetch-timeout");
	const fetchRetries = integerConfig("fetch-retries");
	const retryMinTimeoutMs = integerConfig("fetch-retry-mintimeout");
	const retryMaxTimeoutMs = integerConfig("fetch-retry-maxtimeout");
	assert.ok(fetchRetries >= 1, "a transient registry stall must receive at least one retry");
	assert.ok(retryMinTimeoutMs > 0, "registry retries need a positive backoff");
	assert.ok(retryMinTimeoutMs <= retryMaxTimeoutMs, "minimum retry backoff must not exceed its maximum");
});

test("global setups set umask 022, check the installed packages, attribute lost workers, isolate Herdr, provider credentials, debug output, install telemetry and the Intercom startup join, then prepare artifacts and natives", async () => {
	const config = (await import("../../vitest.config.js")) as {
		default: {
			test?: {
				projects?: { test?: { name?: string; globalSetup?: string[] } }[];
			};
		};
	};
	const projects = config.default.test?.projects ?? [];
	const umaskSetup = "./test/global-setup-umask.ts";
	const workspaceLinksSetup = "./test/global-setup-workspace-links.ts";
	const lostWorkersSetup = "./test/global-setup-lost-workers.ts";
	const herdrSetup = "./test/global-setup-herdr-isolation.ts";
	const providerCredentialSetup = "./test/global-setup-provider-credential-isolation.ts";
	const debugSetup = "./test/global-setup-debug-isolation.ts";
	const telemetrySetup = "./test/global-setup-telemetry-isolation.ts";
	const intercomStartupJoinSetup = "./test/global-setup-intercom-startup-join.ts";
	const artifactSetup = "./test/global-setup-test-directory.ts";
	const nativeSetup = "./test/global-setup-natives.ts";
	for (const name of ["unit", "integration", "ci"]) {
		const project = projects.find((entry) => entry.test?.name === name);
		assert.ok(project, `missing vitest project: ${name}`);
		assert.deepEqual(
			project.test?.globalSetup,
			[
				umaskSetup,
				workspaceLinksSetup,
				lostWorkersSetup,
				herdrSetup,
				providerCredentialSetup,
				debugSetup,
				telemetrySetup,
				intercomStartupJoinSetup,
				artifactSetup,
				nativeSetup,
			],
			`${name} must set umask 022 (as CI runs), check that its installed packages belong to this checkout, attribute lost workers and isolate inherited Herdr, provider credentials, debug output, install telemetry and the Intercom startup join before preparing artifacts and natives`,
		);
	}
});

/**
 * Every vitest project that can reach the coding agent's snapshot Git loads the checkout isolation setup, so no test
 * records, verifies or restores a worktree snapshot of the checkout the suites run from (#4414), no test opens a
 * SQLite database under the real home directory's `.atomic` root (#4445), and every test file runs with an agent
 * directory of its own and never reads the real home's agent settings (#4473). A config added for another package must
 * load it as well, unless that package neither is nor depends on the coding agent.
 */
test("every vitest project that can reach snapshot Git excludes the checkout from snapshots (#4414)", async () => {
	type VitestProject = { test?: { name?: string; setupFiles?: string | string[] } };
	const isolation = join(root, "test/helpers/checkout-snapshot-isolation.ts");
	const configs = [
		"vitest.config.ts",
		...readDirectorySync(join(root, "packages")).map((p) => `packages/${p}/vitest.config.ts`),
	];
	const checked: string[] = [];
	for (const config of configs) {
		const path = join(root, config);
		if (!fileExistsSync(path)) continue;
		const manifest = await readJson<{
			name?: string;
			dependencies?: Record<string, string>;
			devDependencies?: Record<string, string>;
			peerDependencies?: Record<string, string>;
		}>(join(dirname(path), "package.json"));
		const reachesCodingAgent =
			config === "vitest.config.ts" ||
			manifest.name === "@bastani/atomic" ||
			[manifest.dependencies, manifest.devDependencies, manifest.peerDependencies].some(
				(dependencies) => dependencies?.["@bastani/atomic"] !== undefined,
			);
		if (!reachesCodingAgent) continue;
		const loaded = (await import(pathToFileURL(path).href)) as {
			default: VitestProject & { test?: { projects?: VitestProject[] } };
		};
		const projects = loaded.default.test?.projects ?? [loaded.default];
		assert.ok(projects.length > 0, `${config} declares no vitest project`);
		for (const project of projects) {
			const setupFiles = [project.test?.setupFiles ?? []].flat().map((file) => resolve(dirname(path), file));
			assert.ok(
				setupFiles.includes(isolation),
				`${config} project ${project.test?.name ?? "(unnamed)"} must load test/helpers/checkout-snapshot-isolation.ts`,
			);
		}
		checked.push(config);
	}
	for (const required of ["vitest.config.ts", "packages/coding-agent/vitest.config.ts"]) {
		assert.ok(checked.includes(required), `${required} was not checked`);
	}
});

/**
 * No package script may write a workspace selector after `npm run <script>`.
 *
 * Bun rewrites the literal `npm run` prefix inside a package script to
 * `bun run`, and `bun run` has no `--workspace`/`--workspaces`: it forwards the
 * flag to the script as a positional argument. `npm run typecheck
 * --workspace=@bastani/atomic` therefore re-entered the *root* `typecheck`
 * under Bun, appending one more copy of the flag on every pass, and recursed
 * until it was killed -- so `bun run check` and `bun run typecheck` were
 * unusable while `npm run check` passed.
 *
 * Writing the selector before the `run` verb (`npm --workspace=X run Y`) does
 * not match Bun's prefix rewrite, so both runtimes reach npm's real workspace
 * resolution. This asserts the ordering, which is the part Bun keys on.
 */
test("workspace selectors precede the run verb so Bun cannot rewrite them", async () => {
	const manifests = [
		"package.json",
		...readDirectorySync(join(root, "packages")).map((p) => `packages/${p}/package.json`),
	];
	for (const relative of manifests) {
		const path = join(root, relative);
		if (!fileExistsSync(path)) continue;
		const manifest = (await readJson(path)) as { scripts?: Record<string, string> };
		for (const [name, command] of Object.entries(manifest.scripts ?? {})) {
			assert.doesNotMatch(
				command,
				/\bnpm run\s+\S+\s+--workspaces?\b/u,
				`${relative} script "${name}" puts a workspace selector after the run verb, which Bun turns into a positional argument: ${command}`,
			);
		}
	}
});

test("root build runs the incremental build orchestrator", async () => {
	// Step order and invalidation are covered by scripts/build-stamps.test.mjs.
	const manifest = (await readJson(join(root, "package.json"))) as { scripts: Record<string, string> };
	assert.equal(manifest.scripts.build, "node scripts/build.mjs");
});

test("typecheck brings the forked packages' dist up to date before compiling dependents", async () => {
	// What the refresh writes, and that it leaves an up-to-date dist alone, is covered by
	// scripts/refresh-package-dist.test.mjs.
	const manifest = (await readJson(join(root, "package.json"))) as { scripts: Record<string, string> };
	assert.equal(
		manifest.scripts.typecheck,
		"node scripts/refresh-package-dist.mjs packages/schema packages/telemetry packages/ai && npm --workspace=@bastani/atomic-ai run typecheck && node scripts/refresh-package-dist.mjs packages/tui packages/agent packages/codemode && node scripts/bun-typecheck.mjs && npm --workspace=@bastani/atomic run typecheck",
	);
});

/**
 * SQLite selectors must keep working on both runtimes, and their tests must
 * keep asserting on both.
 *
 * The selectors' loader (now the worker in `src/core/tools/sqlite-selector-connection.ts`,
 * formerly `resource-selectors.ts`) used to require `bun:sqlite`, which
 * exists only under Bun. When the suite moved to Node, one SQLite test silently
 * became `it.skip` and eleven more kept their names, kept passing, and executed
 * no assertions behind `if (!sqlite) return`. Neither shows up in a pass/fail
 * count or a test-name diff, so the guard is structural: the loader must use
 * `node:sqlite`, which Node >= 24.20.0 and Bun >= 1.4.2 (this repository's
 * floor) both ship — the `bun:sqlite` fallback was deleted at the earlier
 * 1.4.0 floor and must not come back — and no test may reintroduce a soft
 * guard that turns an unavailable module into a green no-op.
 */
test("SQLite selectors resolve on either runtime and their tests cannot silently empty", async () => {
	const tools = join(root, "packages/coding-agent/src/core/tools");
	const connection = await readText(join(tools, "sqlite-selector-connection.ts"));
	// The worker's source loads Node's modules through `builtin`: the `require` of the CommonJS script it runs as, or
	// `process.getBuiltinModule` where Node runs it as a module (#6110). Either loads exactly the module it is given.
	assert.ok(
		/const CONNECTION_SOURCE = `\s*\$\{EVAL_WORKER_BUILTIN\}\n/u.test(connection) &&
			connection.includes('builtin("node:sqlite")'),
		"the SQLite selector connection must load node:sqlite",
	);
	const { EVAL_WORKER_BUILTIN } = await import("../../packages/coding-agent/src/utils/worker-threads.js");
	assert.equal(
		EVAL_WORKER_BUILTIN,
		'const builtin = typeof require === "function" ? require : (id) => process.getBuiltinModule(id);',
		"the worker sources' loader must load the module it is given and no other",
	);
	for (const file of ["sqlite-selector-connection.ts", "resource-selectors.ts"]) {
		assert.ok(
			!(await readText(join(tools, file))).includes("bun:sqlite"),
			`${file}: the bun:sqlite fallback was deleted with the Bun 1.4.0 floor and must not come back`,
		);
	}

	// A single project: the runtime split existed only because the loader was
	// Bun-only; it must not come back.
	const config = (await import("../../packages/coding-agent/vitest.config.js")) as {
		default: { test?: { projects?: { test?: { name?: string; include?: string[]; exclude?: string[] } }[] } };
	};
	const projects = (config.default.test?.projects ?? []).map((entry) => entry.test?.name ?? "");
	assert.deepEqual(projects, ["agent"]);

	// No SQLite test may be excluded from collection, and none may carry a soft
	// guard that skips or returns early when a module is missing.
	const testDir = join(root, "packages/coding-agent/test");
	const excluded = new Set((config.default.test?.projects ?? [])[0]?.test?.exclude ?? []);
	for (const entry of readDirectorySync(testDir, { recursive: true, encoding: "utf8" })) {
		if (!entry.endsWith(".test.ts")) continue;
		const relative = `test/${entry.replaceAll("\\", "/")}`;
		const source = await readText(join(testDir, entry));
		if (!/sqlite/iu.test(source)) continue;
		assert.ok(!excluded.has(relative), `${relative} is excluded from collection`);
		assert.doesNotMatch(source, /if\s*\(!\s*(?:mod|sqlite|sqliteMod)\s*\)\s*return/u, relative);
		assert.doesNotMatch(source, /\?\s*it\s*:\s*it\.skip/u, relative);
	}

	const manifest = (await readJson(join(root, "packages/coding-agent/package.json"))) as {
		scripts: Record<string, string>;
	};
	assert.equal(manifest.scripts.test, "vitest --run");
	assert.ok(manifest.scripts["test:bun"] === undefined, "the Bun-hosted half must not come back");
});

test("binary staging verifies the exact builtin directory set", async () => {
	const buildScript = await readText(join(root, "scripts/build-binaries.sh"));

	assert.match(buildScript, /assert-builtin-set\.ts "binaries\/\$platform\/builtin"/u);
});

interface MuslSmokeProbe {
	archive: string;
	argsPath: string;
	bodyPath: string;
	root: string;
}

function createMuslSmokeProbe(): MuslSmokeProbe {
	const probeRoot = makeTempDirectory("atomic-musl-contract-");
	const payloadRoot = join(probeRoot, "payload");
	const atomicRoot = join(payloadRoot, "atomic");
	for (const directory of [
		join(atomicRoot, "builtin", "subagents"),
		join(atomicRoot, "node_modules", "@bastani", "atomic-natives"),
		join(atomicRoot, "lib"),
	]) {
		makeDirectorySync(directory, { recursive: true });
	}
	for (const file of [
		join(atomicRoot, "atomic"),
		join(atomicRoot, "app.js"),
		join(atomicRoot, "package.json"),
		join(atomicRoot, "builtin", "subagents", "package.json"),
		join(atomicRoot, "node_modules", "@bastani", "atomic-natives", "package.json"),
		join(atomicRoot, "lib", "libgcc_s.so.1"),
		join(atomicRoot, "lib", "libstdc++.so.6"),
	]) {
		writeTextSync(file, "fixture");
	}

	const archive = join(probeRoot, "archive.tar.gz");
	// GNU tar reads drive-qualified archive names as host:path; keep -f relative.
	const archiveResult = spawnSyncCollect(["tar", "-czf", "archive.tar.gz", "-C", payloadRoot, "atomic"], {
		cwd: probeRoot,
	});
	assert.equal(archiveResult.exitCode, 0, archiveResult.stderr.toString());

	const stubDirectory = join(probeRoot, "stub");
	makeDirectorySync(stubDirectory, { recursive: true });
	const argsPath = join(probeRoot, "docker-args.txt");
	const bodyPath = join(probeRoot, "smoke-body.sh");
	const stubPath = join(stubDirectory, "docker");
	writeTextSync(
		stubPath,
		`#!/bin/sh
: "\${ATOMIC_MUSL_DOCKER_ARGS:?}"
: "\${ATOMIC_MUSL_DOCKER_BODY:?}"
mount=
last=
for arg do
    last=$arg
    case "$arg" in
        *:/smoke:ro) mount=\${arg%:/smoke:ro} ;;
    esac
done
[ -n "$mount" ]
printf '%s\n' "$@" > "$ATOMIC_MUSL_DOCKER_ARGS"
cat "$mount/smoke.sh" > "$ATOMIC_MUSL_DOCKER_BODY"
`,
	);
	chmodSync(stubPath, 0o755);
	return { archive, argsPath, bodyPath, root: probeRoot };
}

function removeMuslSmokeProbe(probe: MuslSmokeProbe): void {
	removeTempDirectory(probe.root);
}

test("musl smoke forwards a complete staged shell script through stub docker", () => {
	const probe = createMuslSmokeProbe();
	try {
		const result = spawnSyncCollect(
			[
				"bash",
				join(root, "scripts/test-musl-release-archive.sh"),
				relative(probe.root, probe.archive),
				"linux-x64-musl",
			],
			{
				cwd: probe.root,
				env: {
					...process.env,
					PATH: `${join(probe.root, "stub")}${delimiter}${process.env.PATH ?? ""}`,
					ATOMIC_MUSL_DOCKER_ARGS: probe.argsPath,
					ATOMIC_MUSL_DOCKER_BODY: probe.bodyPath,
				},
			},
		);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		const args = readTextSync(probe.argsPath).toString("utf8").trimEnd().split("\n");
		assert.deepEqual(args.slice(0, 4), ["run", "--rm", "--platform", "linux/amd64"]);
		assert.equal(args.at(-2), "/bin/sh");
		assert.equal(args.at(-1), "/smoke/smoke.sh");
		const smoke = readTextSync(probe.bodyPath).toString("utf8");
		assert.match(smoke, /output=\$\(printf '' \| "\$atomic" --no-session 2>&1\)/u);
		assert.match(smoke, /if echo "\$output" \| grep -q 'Failed to load extension'; then exit 1; fi/u);
		assert.match(smoke, /No models available\|No model selected\|No API key found/u);
	} finally {
		removeMuslSmokeProbe(probe);
	}
});

test("musl smoke uses stock Alpine without runtime package installation", async () => {
	const smoke = await readText(join(root, "scripts/test-musl-release-archive.sh"));
	assert.match(smoke, /alpine:3\.22/u);
	assert.match(smoke, /docker run --rm --platform/u);
	assert.match(smoke, /atomic --version|"\$atomic" --version/u);
	assert.match(smoke, /<<'SMOKE'/u);
	assert.match(smoke, /\/bin\/sh \/smoke\/smoke\.sh/u);
	assert.match(smoke, /app\.js[\s\S]*builtin[\s\S]*node_modules/u);
	assert.doesNotMatch(smoke, /apk add/u);
});

test("musl archive build bundles pinned C++ runtimes and patches payload-local search paths", async () => {
	const buildScript = await readText(join(root, "scripts/build-binaries.sh"));
	assert.match(buildScript, /ALPINE_MUSL_RUNTIME_VERSION="14\.2\.0-r6"/u);
	assert.match(buildScript, /libgcc_s\.so\.1/u);
	assert.match(buildScript, /libstdc\+\+\.so\.6/u);
	assert.match(buildScript, /sha256sum -c/u);
	assert.match(buildScript, /patchelf --print-needed/u);
	assert.match(buildScript, /patchelf --set-rpath/u);
	assert.match(buildScript, /\$ORIGIN/u);
});

test("obsolete publisher-only verifiers are absent", () => {
	for (const path of ["scripts/verify" + "-publish-context.ts", "scripts/verify" + "-release-integrity.ts"])
		assert.equal(fileExistsSync(join(root, path)), false, path);
});

test("release-base metadata remains available to the versionless cut flow", () => {
	const sha = "0123456789abcdef0123456789abcdef01234567";
	assert.equal(canonicalReleaseBaseRef("main"), "refs/heads/main");
	assert.equal(validateCanonicalReleaseBaseRef("refs/heads/release/workstream-1"), "refs/heads/release/workstream-1");
	for (const newline of ["\n", "\r\n"]) {
		const message = `Release 1.2.3${newline}${newline}Release-base-ref: refs/heads/main${newline}Release-base-sha: ${sha}${newline}`;
		assert.deepEqual(parseReleaseBaseTrailers(message), { baseRef: "refs/heads/main", baseSha: sha });
	}
});

test("cut-release still creates the detached version-stamped tag", async () => {
	const script = await readText(join(root, "scripts/cut-release.ts"));
	assert.match(script, /canonicalReleaseBaseRef\(baseBranch\)/);
	assert.match(script, /Release-base-ref: \$\{baseRef\}\\nRelease-base-sha: \$\{baseSha\}/);
	// Fully-qualified on both sides. A bare `push origin ${version}` resolves
	// against every ref namespace, so a same-named branch would push heads and
	// tags in one command and start two publishers on one npm version.
	assert.match(script, /push origin \$\{`refs\/tags\/\$\{version\}:refs\/tags\/\$\{version\}`\}/u);
	assert.doesNotMatch(script, /push origin \$\{version\}/u);
	assert.doesNotMatch(script, /Bun\.sleep|setTimeout/);
});

test("suite entry points remain available without a pre-push hook", async () => {
	const prek = await readText(join(root, "prek.toml"));
	assert.doesNotMatch(
		prek,
		/pre-push/u,
		"prek.toml reinstates a push gate; `vitest related` was measured too slow to make one worth paying for",
	);

	const manifest = await readJson<{ scripts: Record<string, string> }>(join(root, "package.json"));
	for (const script of ["test:unit", "test:integration", "test:ci-contracts"]) {
		assert.ok(manifest.scripts[script], `missing script: ${script}`);
	}
});

test("the required check fails when the docs name a setting, flag, variable or command the code lacks", async () => {
	const manifest = await readJson<{ scripts: Record<string, string> }>(
		join(root, "packages/coding-agent/package.json"),
	);
	assert.match(manifest.scripts["docs:check"] ?? "", /&& bun run scripts\/check-docs-facts\.ts$/u);

	const workflow = parse(await readText(join(root, ".github/workflows/test.yml"))) as {
		jobs: Record<
			string,
			{ name?: string; needs?: string[]; steps?: { run?: string; "working-directory"?: string }[] }
		>;
	};
	const docsCheck = workflow.jobs["static-checks"]?.steps?.find((step) => step.run === "npm run docs:check");
	assert.equal(docsCheck?.["working-directory"], "packages/coding-agent", "static-checks runs docs:check");
	const required = Object.values(workflow.jobs).find((job) => job.name?.includes("'test (all platforms)'"));
	assert.ok(required?.needs?.includes("static-checks"), "test (all platforms) waits for static-checks");
});

/** The expression a workflow step installs Rust with: the release the `rust-release` step read from rust-toolchain.toml. */
const RELEASE_FROM_FILE = ["$", "{{ steps.rust-release.outputs.release }}"].join("");

test("contributors, CI and the release build use the one Rust release rust-toolchain.toml pins", async () => {
	const toolchain = await readText(join(root, "rust-toolchain.toml"));
	const release = /^channel = "([^"]+)"$/mu.exec(toolchain)?.[1];
	assert.match(
		release ?? "",
		/^\d+\.\d+\.\d+$/u,
		"rust-toolchain.toml pins an exact release, not a channel that moves",
	);
	const workflows = join(root, ".github", "workflows");
	for (const name of readDirectorySync(workflows).filter((file) => file.endsWith(".yml"))) {
		const text = await readText(join(workflows, name));
		const workflow = parse(text) as { env?: Record<string, string>; jobs?: Record<string, { steps?: unknown[] }> };
		assert.equal(workflow.env?.RUSTUP_TOOLCHAIN, undefined, `${name} sets no workflow-wide Rust release`);
		for (const [job, { steps = [] }] of Object.entries(workflow.jobs ?? {})) {
			const typed = steps as { id?: string; uses?: string; with?: { toolchain?: string } }[];
			const installs = typed.filter((step) => step.uses?.startsWith("dtolnay/rust-toolchain@"));
			if (installs.length === 0) continue;
			const reader = typed.findIndex((step) => step.id === "rust-release");
			assert.ok(reader >= 0, `${name} ${job} reads the release from rust-toolchain.toml`);
			for (const install of installs) {
				assert.equal(install.with?.toolchain, RELEASE_FROM_FILE, `${name} ${job}`);
				assert.ok(typed.indexOf(install) > reader, `${name} ${job} reads the release before installing it`);
			}
		}
	}
	const blueprint = parse(await readText(join(root, ".atomic", "blueprint.yaml"))) as {
		initialize: { uses?: string; with?: { toolchain?: string } }[];
	};
	const install = blueprint.initialize.find((step) => step.uses?.includes("dtolnay/rust-toolchain"));
	assert.equal(install?.with?.toolchain, release, "the blueprint installs the release rust-toolchain.toml pins");
});

test("the repository blueprint installs dependencies through scripts/install-deps.mjs, never npm install or npm ci", async () => {
	// In a worktree whose node_modules links into the main checkout, npm would install into the main checkout's
	// packages; install-deps.mjs reruns worktree-setup.mjs there instead.
	const blueprint = parse(await readText(join(root, ".atomic", "blueprint.yaml"))) as {
		maintenance: { name: string; run?: string }[];
	};
	const runs = blueprint.maintenance.map((step) => step.run ?? "");
	assert.ok(runs.includes("node scripts/install-deps.mjs"), runs.join("\n"));
	for (const run of runs) assert.doesNotMatch(run, /\bnpm\s+(?:install|i|ci)\b/, run);
});

test("a job that installs Rust only when the native binding cache misses packs the restored binding instead of building it", async () => {
	const workflows = join(root, ".github", "workflows");
	for (const name of readDirectorySync(workflows).filter((file) => file.endsWith(".yml"))) {
		const workflow = parse(await readText(join(workflows, name))) as { jobs?: Record<string, { steps?: unknown[] }> };
		for (const [job, { steps = [] }] of Object.entries(workflow.jobs ?? {})) {
			const typed = steps as { uses?: string; if?: string; run?: string }[];
			const rustOnMiss = typed.some(
				(step) =>
					step.uses?.startsWith("dtolnay/rust-toolchain@") && /natives\.outputs\.cache-hit/u.test(step.if ?? ""),
			);
			if (!rustOnMiss) continue;
			for (const step of typed.filter((candidate) => candidate.run?.includes("build-binaries.sh")))
				assert.match(step.run ?? "", /--use-staged-natives/u, `${name} ${job}: ${step.run}`);
		}
	}
});
type GithubContext = {
	event_name: string;
	workflow: string;
	ref: string;
	sha: string;
	event: { pull_request?: { number: number; draft: boolean } };
};

/** Evaluates a workflow value such as `x-${{ a && b || c }}` with GitHub's operators, for the contexts these tests set. */
function evaluateWorkflowValue(
	value: unknown,
	github: GithubContext,
	needs: Record<string, { result: string }> = {},
): unknown {
	if (typeof value !== "string") return value;
	const parts = value.split(/(\$\{\{[\s\S]*?\}\})/u).filter((part) => part !== "");
	const values = parts.map((part) => {
		const match = /^\$\{\{([\s\S]*)\}\}$/u.exec(part);
		if (!match) return part;
		const source = match[1]
			.replace(/'((?:[^']|'')*)'/gu, (_all, text: string) => JSON.stringify(text.replaceAll("''", "'")))
			.replace(/\b(?:github|matrix|needs)(?:\.[A-Za-z_][\w-]*)+/gu, (path) => {
				const [rootName, ...segments] = path.split(".");
				return `${rootName}${segments.map((seg) => `?.[${JSON.stringify(seg)}]`).join("")}`;
			})
			.replace(/!=/gu, "!==")
			.replace(/([^!=])==(?!=)/gu, "$1===");
		const format = (template: string, ...args: unknown[]) =>
			template.replace(/\{(\d+)\}/gu, (_all, index: string) => String(args[Number(index)]));
		return new Function("github", "matrix", "needs", "format", "always", "cancelled", `return (${source});`)(
			github,
			{},
			needs,
			format,
			() => true,
			() => false,
		);
	});
	return values.length === 1 ? values[0] : values.map((part) => String(part ?? "")).join("");
}

type TestWorkflow = {
	on: Record<string, unknown>;
	permissions?: Record<string, string>;
	concurrency: { group: string; "cancel-in-progress": string };
	jobs: Record<
		string,
		{
			name?: string;
			if?: string;
			needs?: string | string[];
			permissions?: Record<string, string>;
			"runs-on"?: string;
			strategy?: { matrix?: { include?: { runner?: string }[] } };
			steps?: { uses?: string; with?: Record<string, string>; env?: Record<string, string>; run?: string }[];
		}
	>;
};

const event = {
	push: (sha: string): GithubContext => ({
		event_name: "push",
		workflow: "Tests",
		ref: "refs/heads/main",
		sha,
		event: {},
	}),
	pullRequest: (number: number, sha: string, draft = false): GithubContext => ({
		event_name: "pull_request",
		workflow: "Tests",
		ref: `refs/pull/${number}/merge`,
		sha,
		event: { pull_request: { number, draft } },
	}),
	mergeGroup: (pr: number, sha: string): GithubContext => ({
		event_name: "merge_group",
		workflow: "Tests",
		ref: `refs/heads/gh-readonly-queue/main/pr-${pr}-${sha}`,
		sha,
		event: {},
	}),
};

test("every push to main and every merge queue entry runs in its own group; only a newer pull request run cancels an older one", async () => {
	const workflow = parse(await readText(join(root, ".github/workflows/test.yml"))) as TestWorkflow;
	const group = (github: GithubContext) => evaluateWorkflowValue(workflow.concurrency.group, github);
	const cancels = (github: GithubContext) => evaluateWorkflowValue(workflow.concurrency["cancel-in-progress"], github);
	const pushes = [event.push("a".repeat(40)), event.push("b".repeat(40))];
	const queue = [event.mergeGroup(7001, "c".repeat(40)), event.mergeGroup(7002, "d".repeat(40))];
	const pr = [event.pullRequest(7001, "e".repeat(40)), event.pullRequest(7001, "f".repeat(40))];
	// A run waiting for a busy runner must never hold back, replace or cancel a later commit's run on main.
	assert.notEqual(group(pushes[0]), group(pushes[1]));
	assert.notEqual(group(queue[0]), group(queue[1]));
	for (const github of [...pushes, ...queue]) assert.equal(cancels(github), false, github.event_name);
	assert.equal(group(pr[0]), group(pr[1]));
	assert.equal(cancels(pr[1]), true);
	const prGroups = new Set(pr.map(group));
	for (const github of [...pushes, ...queue]) assert.ok(!prGroups.has(group(github)), github.ref);
});

test("a merge queue run runs exact-head approvals plus every work job and reports test (all platforms)", async () => {
	const workflow = parse(await readText(join(root, ".github/workflows/test.yml"))) as TestWorkflow;
	assert.ok("merge_group" in workflow.on, "test.yml runs for merge queue entries");
	const queue = event.mergeGroup(7001, "c".repeat(40));
	const ready = event.pullRequest(7001, "e".repeat(40));
	const push = event.push("a".repeat(40));
	const runs = (github: GithubContext, needs: Record<string, { result: string }>) =>
		Object.entries(workflow.jobs)
			.filter(([, job]) => evaluateWorkflowValue(job.if ?? "true", github, needs) !== false)
			.map(([id]) => id)
			.sort();
	assert.deepEqual(
		runs(queue, { approvals: { result: "success" }, "model-data": { result: "success" } }),
		["approvals", ...runs(ready, { approvals: { result: "skipped" }, "model-data": { result: "success" } })].sort(),
		"a queue entry runs approvals plus every work job of a ready pull request",
	);
	for (const [id, job] of Object.entries(workflow.jobs)) {
		const needs = Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [];
		if (!needs.includes("model-data") || id === "test") continue;
		// GitHub Actions' implicit success() checks transitive ancestors (approvals), so downstream jobs must check
		// !cancelled() && needs.model-data.result == 'success' to run on pull_request/push when approvals is skipped.
		assert.match(job.if ?? "", /!cancelled\(\)/u, `${id}: must opt out of transitive skipped-ancestor suppression`);
		assert.equal(
			evaluateWorkflowValue(job.if, ready, { "model-data": { result: "success" } }),
			true,
			`${id}: runs on pull_request when model-data succeeds`,
		);
		assert.equal(
			evaluateWorkflowValue(job.if, queue, { "model-data": { result: "skipped" } }),
			false,
			`${id}: skips on merge_group when model-data was skipped after unapproved failure`,
		);
	}
	assert.equal(
		evaluateWorkflowValue(workflow.jobs["model-data"].if, queue, { approvals: { result: "failure" } }),
		false,
		"unapproved merge_group entries skip model-data and downstream work jobs",
	);
	assert.equal(
		evaluateWorkflowValue(workflow.jobs["model-data"].if, queue, { approvals: { result: "skipped" } }),
		false,
		"skipped approvals on merge_group must not run model-data",
	);
	assert.equal(
		evaluateWorkflowValue(workflow.jobs["model-data"].if, ready, { approvals: { result: "skipped" } }),
		true,
		"ready pull requests run model-data while approvals is skipped",
	);
	assert.equal(
		evaluateWorkflowValue(workflow.jobs["model-data"].if, push, { approvals: { result: "skipped" } }),
		true,
		"pushes to main run model-data while approvals is skipped",
	);
	const gates = Object.values(workflow.jobs).filter(
		(job) => evaluateWorkflowValue(job.name, queue) === "test (all platforms)",
	);
	assert.equal(gates.length, 1, "a queue run reports test (all platforms)");
});

test("exact-head approvals runs only on merge_group inside test.yml with base_sha checkout and gates test (all platforms)", async () => {
	assert.equal(
		fileExistsSync(join(root, ".github/workflows/approvals.yml")),
		false,
		"separate PR approvals.yml workflow must be absent so PRs never show a red approvals check",
	);
	const workflow = parse(await readText(join(root, ".github/workflows/test.yml"))) as TestWorkflow;
	assert.deepEqual(workflow.permissions, { contents: "read" }, "workflow-level permissions stay contents: read");
	const approvals = workflow.jobs.approvals;
	assert.ok(approvals, "test.yml defines the approvals job");
	assert.equal(approvals.name, "approvals (exact head)");
	assert.equal(evaluateWorkflowValue(approvals.if, event.mergeGroup(7001, "c".repeat(40))), true);
	assert.equal(evaluateWorkflowValue(approvals.if, event.pullRequest(7001, "e".repeat(40), false)), false);
	assert.equal(evaluateWorkflowValue(approvals.if, event.pullRequest(7001, "e".repeat(40), true)), false);
	assert.equal(evaluateWorkflowValue(approvals.if, event.push("a".repeat(40))), false);
	assert.deepEqual(approvals.permissions, { contents: "read", "pull-requests": "read" });
	const checkout = approvals.steps?.find((step) => step.uses?.startsWith("actions/checkout@"));
	assert.equal(
		checkout?.with?.ref,
		["$", "{{ github.event.merge_group.base_sha }}"].join(""),
		"the rule is read strictly from merge_group.base_sha, never from the queued commit",
	);
	assert.equal(checkout?.with?.["sparse-checkout"], "scripts/exact-head-approvals.mjs");
	assert.match(approvals.steps?.at(-1)?.run ?? "", /^node scripts\/exact-head-approvals\.mjs$/u);

	const gate = workflow.jobs.test;
	const gateNeeds = Array.isArray(gate.needs) ? gate.needs : [gate.needs ?? ""];
	assert.ok(gateNeeds.includes("approvals"), "test (all platforms) waits on approvals");
	const gateScript = gate.steps?.[0]?.run ?? "";
	const runGate = (eventName: string, approvalsResult: string, workResults: string) =>
		spawnSyncCollect(["bash", "-c", gateScript], {
			env: { ...process.env, EVENT_NAME: eventName, APPROVALS_RESULT: approvalsResult, WORK_RESULTS: workResults },
		}).exitCode;
	const allOk = "success,success,success,success,success,success,success,success,success";
	const allSkipped = "skipped,skipped,skipped,skipped,skipped,skipped,skipped,skipped,skipped";
	assert.equal(runGate("merge_group", "success", allOk), 0, "merge_group with approval + green work jobs passes");
	assert.notEqual(runGate("merge_group", "failure", allSkipped), 0, "unapproved merge_group fails fast");
	assert.notEqual(runGate("merge_group", "skipped", allOk), 0, "skipped approvals on merge_group fails closed");
	assert.equal(runGate("pull_request", "skipped", allOk), 0, "pull_request accepts skipped approvals");
	assert.equal(runGate("push", "skipped", allOk), 0, "push accepts skipped approvals");
	assert.notEqual(
		runGate("pull_request", "skipped", "success,skipped,success,success,success,success,success,success,success"),
		0,
		"skipped work job still fails pull_request",
	);
	assert.deepEqual(gate.permissions, { contents: "read", "pull-requests": "read" });
	const recheckCheckout = gate.steps?.find((step) => step.uses?.startsWith("actions/checkout@"));
	assert.equal(
		recheckCheckout?.with?.ref,
		["$", "{{ github.event.merge_group.base_sha }}"].join(""),
		"final gate re-check reads scripts/exact-head-approvals.mjs from merge_group.base_sha",
	);
	assert.deepEqual(
		(recheckCheckout?.with?.["sparse-checkout"] ?? "")
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean),
		["package.json", "scripts/exact-head-approvals.mjs"],
	);
	assert.equal(
		evaluateWorkflowValue((recheckCheckout as { if?: string })?.if, event.mergeGroup(7001, "c".repeat(40))),
		true,
	);
	assert.equal(
		evaluateWorkflowValue((recheckCheckout as { if?: string })?.if, event.pullRequest(7001, "e".repeat(40))),
		false,
	);
	const recheckRun = gate.steps?.at(-1);
	assert.match(recheckRun?.run ?? "", /^node scripts\/exact-head-approvals\.mjs$/u);
	assert.equal(
		evaluateWorkflowValue((recheckRun as { if?: string })?.if, event.mergeGroup(7001, "c".repeat(40))),
		true,
	);
	assert.equal(
		evaluateWorkflowValue((recheckRun as { if?: string })?.if, event.pullRequest(7001, "e".repeat(40))),
		false,
	);
});

test("Mintlify's dependencies wait out the same release age as the lockfile's", async () => {
	const npmrc = await readText(join(root, ".npmrc"));
	const days = Number(/^min-release-age=(\d+)$/mu.exec(npmrc)?.[1]);
	assert.ok(days > 0, ".npmrc sets min-release-age in days");
	const files = [".github/workflows/test.yml", ".atomic/blueprint.yaml"];
	for (const file of files) {
		const runs = [...(await readText(join(root, file))).matchAll(/\bbunx\b[^\n`]*?\bmintlify@/gu)].map(
			(match) => match[0],
		);
		assert.ok(runs.length > 0, `${file} runs mintlify through bunx`);
		for (const run of runs) {
			assert.match(run, new RegExp(`--minimum-release-age=${days * 86_400}(?!\\d)`, "u"), `${file}: ${run}`);
		}
	}
});

test("the release docs check runs Mintlify as static-checks does", async () => {
	const workflow = parse(await readText(join(root, ".github/workflows/test.yml"))) as {
		jobs: Record<
			string,
			{ steps?: { name?: string; run?: string; "working-directory"?: string; with?: Record<string, unknown> }[] }
		>;
	};
	const steps = workflow.jobs["static-checks"]?.steps ?? [];
	const step = steps.find((candidate) => candidate.name === "Mintlify docs validation");
	const node = steps.find((candidate) => candidate.name === "Node.js 24 for Mintlify");
	assert.equal(
		MINTLIFY_NODE_RANGE,
		node?.with?.["node-version"],
		"the release check needs the Node range CI installs",
	);
	const ciRuns = (step?.run ?? "")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "");
	assert.ok(ciRuns.length > 0, "static-checks runs Mintlify");
	const releaseChecks = docsChecks().filter((check) => check.args.some((arg) => arg.startsWith("mintlify@")));
	assert.deepEqual(
		releaseChecks.map((check) => [check.command, ...check.args].join(" ")),
		ciRuns,
		"same commands, pin and release age",
	);
	for (const check of releaseChecks) {
		assert.equal(relative(root, check.cwd), step?.["working-directory"], `${check.label} runs from the docs folder`);
	}
});

test("the nightly release dry run starts the Publish workflow only as a dry run of the commit it runs on", async () => {
	const text = await readText(join(root, ".github", "workflows", "nightly-release-dry-run.yml"));
	const workflow = parse(text) as {
		on: Record<string, unknown>;
		permissions: Record<string, string>;
		jobs: Record<
			string,
			{ permissions?: Record<string, string>; steps: { if?: string; env?: Record<string, string>; run?: string }[] }
		>;
	};
	assert.deepEqual(
		Object.keys(workflow.on).sort(),
		["schedule", "workflow_dispatch"],
		"never a pull request or push check",
	);
	assert.deepEqual(workflow.permissions, { contents: "read" });
	assert.doesNotMatch(text, /\bsecrets\./u, "it needs no secret: the run's own token starts the dry run");
	const jobs = Object.values(workflow.jobs);
	assert.equal(jobs.length, 1);
	const [job] = jobs;
	assert.deepEqual(job?.permissions, { actions: "write", contents: "read" });
	const starts = (job?.steps ?? []).filter((step) => /\/dispatches\b/u.test(step.run ?? ""));
	assert.equal(starts.length, 1, "one step starts a workflow");
	const [start] = starts;
	assert.match(start?.run ?? "", /actions\/workflows\/publish\.yml\/dispatches/u);
	assert.equal((start?.run ?? "").match(/actions\/workflows\/[^/]+\/dispatches/gu)?.length, 1, "and only publish.yml");
	assert.match(start?.run ?? "", /-f "ref=main"/u, "main's Publish workflow, whose dry-run guard is reviewed");
	assert.match(start?.run ?? "", /-f "inputs\[dry_run\]=true"/u);
	assert.match(start?.run ?? "", /-f "inputs\[source_ref\]=\$SHA"/u);
	assert.equal(start?.env?.SHA, ["$", "{{ github.sha }}"].join(""));
	const steps = job?.steps ?? [];
	const guard = steps.findIndex(
		(step) => step.if === "github.ref != 'refs/heads/main'" && /^\s*exit 1\s*$/mu.test(step.run ?? ""),
	);
	assert.ok(
		guard >= 0 && guard < steps.indexOf(start as (typeof steps)[number]),
		"a run off main fails before it starts one",
	);
});

test("CI test workflows disable version-adoption telemetry", async () => {
	for (const file of ["test.yml", "macos-tests.yml", "delivery-smoke.yml"]) {
		const workflow = parse(await readText(join(root, ".github", "workflows", file))) as {
			env?: Record<string, string>;
		};
		assert.equal(workflow.env?.ATOMIC_TELEMETRY, "0", `${file} must set ATOMIC_TELEMETRY=0 at workflow level`);
	}
	const publish = parse(await readText(join(root, ".github", "workflows", "publish.yml"))) as {
		jobs?: Record<string, { steps?: { name?: string; env?: Record<string, string> }[] }>;
	};
	for (const stepName of ["Smoke Linux release archive", "Smoke Windows release archive"]) {
		const step = Object.values(publish.jobs ?? {})
			.flatMap((job) => job.steps ?? [])
			.find((candidate) => candidate.name === stepName);
		assert.ok(step, `publish.yml must contain step ${stepName}`);
		assert.equal(step?.env?.ATOMIC_TELEMETRY, "0", `publish.yml ${stepName} must set ATOMIC_TELEMETRY=0`);
	}
});

test("root Biome checks packages/ai through its nested configuration", async () => {
	const rootBiomeText = await readText(join(root, "biome.json"));
	const rootBiome = JSON.parse(rootBiomeText) as { plugins?: string[] };
	const aiBiomeText = await readText(join(root, "packages/ai/biome.json"));
	const scratch = makeTempDirectory("atomic-biome-ai-contract-");
	try {
		writeTextSync(join(scratch, "biome.json"), rootBiomeText);
		for (const plugin of rootBiome.plugins ?? []) {
			const dest = join(scratch, plugin);
			makeDirectorySync(dirname(dest), { recursive: true });
			writeTextSync(dest, await readText(join(root, plugin)));
		}
		makeDirectorySync(join(scratch, "packages/ai/src"), { recursive: true });
		makeDirectorySync(join(scratch, "packages/ai/test"), { recursive: true });
		makeDirectorySync(join(scratch, "packages/ai/scripts"), { recursive: true });
		writeTextSync(join(scratch, "packages/ai/biome.json"), aiBiomeText);
		writeTextSync(
			join(scratch, "packages/ai/src/probe.ts"),
			"export function probe(input: number): number {\n\tlet doubled = input * 2;\n\treturn doubled;\n}\n",
		);
		writeTextSync(
			join(scratch, "packages/ai/test/probe.test.ts"),
			"export function probeTest(input: number): number {\n\tlet tripled = input * 3;\n\treturn tripled;\n}\n",
		);
		writeTextSync(
			join(scratch, "packages/ai/src/optional-chain.ts"),
			"export function readName(obj: { user?: { name?: string } } | null): string | undefined {\n\treturn obj && obj.user ? obj!.user.name : undefined;\n}\n",
		);
		writeTextSync(join(scratch, "packages/ai/src/provider.models.ts"), "let ignoredModel = 1;\n");
		writeTextSync(join(scratch, "packages/ai/scripts/gen.ts"), "let ignoredScript = 1;\n");

		const biomeBin = join(root, "node_modules/@biomejs/biome/bin/biome");
		for (const [label, cwd, expectedFiles] of [
			["root", scratch, ["packages/ai/src/probe.ts", "packages/ai/test/probe.test.ts"]],
			["workspace", join(scratch, "packages/ai"), ["src/probe.ts", "test/probe.test.ts"]],
		] as const) {
			const result = spawnSyncCollect([process.execPath, biomeBin, "check", "--error-on-warnings", "."], { cwd });
			const output = `${result.stdout.toString("utf8")}\n${result.stderr.toString("utf8")}`.replaceAll("\\", "/");
			assert.notEqual(
				result.exitCode,
				0,
				`${label} biome check must exit non-zero on invalid packages/ai fixtures:\n${output}`,
			);
			assert.match(
				output,
				/lint\/style\/useConst/u,
				`${label} biome check must report lint/style/useConst:\n${output}`,
			);
			for (const file of expectedFiles) {
				assert.ok(output.includes(file), `${label} biome check must diagnose ${file}:\n${output}`);
			}
			for (const excluded of ["optional-chain.ts", "provider.models.ts", "gen.ts", "useOptionalChain"]) {
				assert.ok(
					!output.includes(excluded),
					`${label} biome check must keep nested overrides/exclusions (${excluded}):\n${output}`,
				);
			}
		}
	} finally {
		removeTempDirectory(scratch);
	}
});
