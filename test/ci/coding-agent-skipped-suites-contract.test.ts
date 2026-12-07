import assert from "node:assert/strict";
import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "@babel/parser";
import { glob } from "tinyglobby";
import { test } from "vitest";
import { makeDirectorySync, makeTempDirectory, removeTempDirectory, writeTextSync } from "../helpers/runtime.js";
import { readText } from "./workflow-text.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const SUITE_INCLUDE = "test/**/*.suite.ts";
const NODE_MODULES_EXCLUDE = "**/node_modules/**";
const SCRATCH_SUITES_EXCLUDE = "**/.tmp-test-suite-runner-real-*/**";

type VitestProject = {
	test?: {
		name?: string;
		include?: string[];
		exclude?: string[];
	};
};

function isRegularFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function isContainedPath(parent: string, child: string): boolean {
	const rel = relative(parent, child);
	return (
		rel !== "" && rel !== "." && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel)
	);
}

function toPosix(path: string): string {
	return path.replaceAll("\\", "/");
}

function isAllowlistedGlob(entry: string, allowScratchGlob: boolean): boolean {
	if (entry === NODE_MODULES_EXCLUDE) return true;
	return allowScratchGlob && entry === SCRATCH_SUITES_EXCLUDE;
}

/**
 * Every non-glob entry in `packages/coding-agent/vitest.config.ts`'s `agent` project `exclude` list must be an
 * existing split-suite barrel under `test/` whose only statements are bare side-effect imports of existing
 * `*.suite.ts` files (or `.suite.js` specifiers resolving to `.suite.ts`) collected directly by the project's
 * `*.suite.ts` include glob.
 */
async function validateCodingAgentSkippedSuites(
	packageRoot: string,
	include: readonly string[],
	exclude: readonly string[],
	options: { readonly allowScratchGlob?: boolean } = {},
): Promise<string[]> {
	const violations: string[] = [];
	const allowScratchGlob = options.allowScratchGlob ?? true;
	const testRoot = resolve(packageRoot, "test");
	let realTestRoot: string;
	try {
		realTestRoot = realpathSync(testRoot);
	} catch {
		return [`test directory does not exist: ${testRoot}`];
	}

	if (!include.includes(SUITE_INCLUDE)) {
		violations.push(`agent project include must contain ${SUITE_INCLUDE}`);
	}

	const seen = new Set<string>();
	const excludedEntries = new Set<string>();
	const barrelEntries: string[] = [];

	for (const entry of exclude) {
		if (seen.has(entry)) {
			violations.push(`duplicate exclude entry: ${entry}`);
			continue;
		}
		seen.add(entry);
		excludedEntries.add(entry);

		if (isAllowlistedGlob(entry, allowScratchGlob)) continue;

		if (
			entry !== entry.trim() ||
			entry.includes("\\") ||
			isAbsolute(entry) ||
			/[*?[\]{}!]/u.test(entry) ||
			!entry.startsWith("test/") ||
			entry.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
		) {
			violations.push(`unexpected exclude entry (must be a concrete file path under test/): ${entry}`);
			continue;
		}

		if (/\.(?:suite)\.[cm]?[jt]sx?$/u.test(entry)) {
			violations.push(`suite file must not be excluded directly: ${entry}`);
			continue;
		}

		barrelEntries.push(entry);
	}

	const barrelEntrySet = new Set(barrelEntries);
	const nonBarrelExcludes = exclude.filter((entry) => !barrelEntrySet.has(entry));
	const globOptions = (ignore: readonly string[]) => ({
		cwd: packageRoot,
		ignore: [...ignore],
		dot: true,
		expandDirectories: false,
	});
	const [collectedWithoutBarrels, collectedFiles] = await Promise.all([
		glob([...include], globOptions(nonBarrelExcludes)).then(
			(files) => new Set(files.map((file) => toPosix(relative(packageRoot, resolve(packageRoot, file))))),
		),
		glob([...include], globOptions(exclude)).then(
			(files) => new Set(files.map((file) => toPosix(relative(packageRoot, resolve(packageRoot, file))))),
		),
	]);

	for (const entry of barrelEntries) {
		const barrelPath = resolve(packageRoot, entry);
		if (!isContainedPath(testRoot, barrelPath)) {
			violations.push(`exclude entry escapes test/: ${entry}`);
			continue;
		}
		if (!isRegularFile(barrelPath)) {
			violations.push(`excluded file does not exist: ${entry}`);
			continue;
		}
		if (!isContainedPath(realTestRoot, realpathSync(barrelPath))) {
			violations.push(`exclude entry escapes test/ through a link: ${entry}`);
			continue;
		}

		const barrelRelFromPkg = toPosix(relative(packageRoot, barrelPath));
		if (!collectedWithoutBarrels.has(barrelRelFromPkg)) {
			violations.push(
				`excluded barrel is not collected by the agent project even without skippedSuites: ${barrelRelFromPkg}`,
			);
		}
		if (collectedFiles.has(barrelRelFromPkg)) {
			violations.push(`excluded barrel is still collected by the agent project: ${barrelRelFromPkg}`);
		}

		const source = await readText(barrelPath);
		let ast: ReturnType<typeof parse>;
		try {
			ast = parse(source, { sourceType: "module", plugins: ["typescript"] });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			violations.push(`${entry}: failed to parse as TypeScript: ${message}`);
			continue;
		}

		if (ast.program.body.length === 0) {
			violations.push(`${entry}: split barrel must import at least one *.suite.ts file`);
			continue;
		}

		for (const statement of ast.program.body) {
			if (
				statement.type !== "ImportDeclaration" ||
				statement.specifiers.length > 0 ||
				statement.importKind === "type" ||
				(statement.attributes?.length ?? 0) > 0
			) {
				violations.push(`${entry}: excluded file may contain only bare side-effect *.suite.{ts,js} imports`);
				continue;
			}

			const specifier = statement.source.value;
			if (
				specifier.includes("\\") ||
				!(specifier.startsWith("./") || specifier.startsWith("../")) ||
				!/\.suite\.[jt]s$/u.test(specifier)
			) {
				violations.push(`${entry}: invalid split-barrel import specifier: ${specifier}`);
				continue;
			}

			const diskSpecifier = specifier.endsWith(".suite.js") ? `${specifier.slice(0, -3)}.ts` : specifier;
			const targetPath = resolve(dirname(barrelPath), diskSpecifier);
			if (!isContainedPath(testRoot, targetPath) || !targetPath.endsWith(".suite.ts")) {
				violations.push(`${entry}: import target escapes test/: ${specifier}`);
				continue;
			}
			if (!isRegularFile(targetPath)) {
				violations.push(`${entry}: imported suite file does not exist: ${specifier}`);
				continue;
			}
			if (!isContainedPath(realTestRoot, realpathSync(targetPath))) {
				violations.push(`${entry}: import target escapes test/ through a link: ${specifier}`);
				continue;
			}

			const targetRelFromPkg = toPosix(relative(packageRoot, targetPath));
			if (excludedEntries.has(targetRelFromPkg)) {
				violations.push(`${entry}: imported suite file is itself excluded: ${targetRelFromPkg}`);
				continue;
			}
			if (!collectedFiles.has(targetRelFromPkg)) {
				violations.push(`${entry}: imported suite file is not collected by the agent project: ${targetRelFromPkg}`);
			}
		}
	}

	return violations;
}

test("coding-agent vitest.config.ts excludes only existing split barrels of existing *.suite.ts files", async () => {
	const packageRoot = join(root, "packages/coding-agent");
	const configPath = join(packageRoot, "vitest.config.ts");
	const loaded = (await import(pathToFileURL(configPath).href)) as {
		default: { test?: { projects?: VitestProject[] } };
	};
	const projects = loaded.default.test?.projects ?? [];
	const agentProject = projects.find((entry) => entry.test?.name === "agent");
	assert.ok(agentProject?.test, "packages/coding-agent/vitest.config.ts must define the agent project");

	const violations = await validateCodingAgentSkippedSuites(
		packageRoot,
		agentProject.test.include ?? [],
		agentProject.test.exclude ?? [],
		{ allowScratchGlob: process.env.ATOMIC_TEST_COLLECT_SCRATCH_SUITES !== "1" },
	);
	assert.deepEqual(violations, [], violations.join("\n"));
});

test("coding-agent skippedSuites contract rejects stale, non-barrel, escaping, and glob excludes", async () => {
	const tempRoot = makeTempDirectory("atomic-skipped-suites-contract-");
	try {
		const testDir = join(tempRoot, "test");
		makeDirectorySync(testDir, { recursive: true });
		writeTextSync(join(testDir, "part-01.suite.ts"), 'import { test } from "vitest";\ntest("ok", () => {});\n');
		writeTextSync(join(testDir, "valid.test.ts"), 'import "./part-01.suite.ts";\nimport "./part-01.suite.js";\n');
		writeTextSync(join(testDir, "empty.test.ts"), "// no imports\n");
		writeTextSync(join(testDir, "real-tests.test.ts"), 'import { test } from "vitest";\ntest("hidden", () => {});\n');
		writeTextSync(join(testDir, "type-import.test.ts"), 'import type {} from "./part-01.suite.ts";\n');
		writeTextSync(join(testDir, "dangling.test.ts"), 'import "./missing.suite.ts";\n');
		writeTextSync(join(testDir, "non-suite.test.ts"), 'import "./helper.ts";\n');
		writeTextSync(join(testDir, "helper.ts"), "export const value = 1;\n");
		writeTextSync(join(tempRoot, "outside.suite.ts"), "export {};\n");
		writeTextSync(join(testDir, "escaping.test.ts"), 'import "../outside.suite.ts";\n');
		const ignoredNodeModulesDir = join(testDir, "node_modules");
		makeDirectorySync(ignoredNodeModulesDir, { recursive: true });
		writeTextSync(
			join(ignoredNodeModulesDir, "hidden.suite.ts"),
			'import { test } from "vitest";\ntest("nm", () => {});\n',
		);
		writeTextSync(join(ignoredNodeModulesDir, "ignored-barrel.test.ts"), 'import "../part-01.suite.ts";\n');
		writeTextSync(join(testDir, "node-modules-target.test.ts"), 'import "./node_modules/hidden.suite.ts";\n');
		const ignoredScratchDir = join(testDir, ".tmp-test-suite-runner-real-case");
		makeDirectorySync(ignoredScratchDir, { recursive: true });
		writeTextSync(
			join(ignoredScratchDir, "hidden.suite.ts"),
			'import { test } from "vitest";\ntest("sc", () => {});\n',
		);
		writeTextSync(
			join(testDir, "scratch-target.test.ts"),
			'import "./.tmp-test-suite-runner-real-case/hidden.suite.ts";\n',
		);

		const baseInclude = ["test/**/*.test.ts", "test/**/*.spec.ts", SUITE_INCLUDE];
		const baseExclude = [NODE_MODULES_EXCLUDE, SCRATCH_SUITES_EXCLUDE];

		assert.deepEqual(
			await validateCodingAgentSkippedSuites(tempRoot, baseInclude, [...baseExclude, "test/valid.test.ts"]),
			[],
		);

		const invalidCases: Array<{
			readonly label: string;
			readonly include?: string[];
			readonly exclude: string[];
			readonly match: RegExp;
		}> = [
			{
				label: "missing suite include",
				include: ["test/**/*.test.ts"],
				exclude: [...baseExclude, "test/valid.test.ts"],
				match: /include must contain test\/\*\*\/\*\.suite\.ts/u,
			},
			{
				label: "missing barrel file",
				exclude: [...baseExclude, "test/deleted.test.ts"],
				match: /excluded file does not exist: test\/deleted\.test\.ts/u,
			},
			{
				label: "unexpected glob exclude",
				exclude: [...baseExclude, "test/*.test.ts"],
				match: /unexpected exclude entry/u,
			},
			{
				label: "path traversal in exclude",
				exclude: [...baseExclude, "test/../outside.suite.ts"],
				match: /unexpected exclude entry/u,
			},
			{
				label: "duplicate exclude entry",
				exclude: [...baseExclude, "test/valid.test.ts", "test/valid.test.ts"],
				match: /duplicate exclude entry: test\/valid\.test\.ts/u,
			},
			{
				label: "empty barrel file",
				exclude: [...baseExclude, "test/empty.test.ts"],
				match: /split barrel must import at least one/u,
			},
			{
				label: "non-barrel test code",
				exclude: [...baseExclude, "test/real-tests.test.ts"],
				match: /only bare side-effect \*\.suite\.\{ts,js\} imports/u,
			},
			{
				label: "type-only import in barrel",
				exclude: [...baseExclude, "test/type-import.test.ts"],
				match: /only bare side-effect \*\.suite\.\{ts,js\} imports/u,
			},
			{
				label: "dangling suite import",
				exclude: [...baseExclude, "test/dangling.test.ts"],
				match: /imported suite file does not exist: \.\/missing\.suite\.ts/u,
			},
			{
				label: "non-suite import",
				exclude: [...baseExclude, "test/non-suite.test.ts"],
				match: /invalid split-barrel import specifier: \.\/helper\.ts/u,
			},
			{
				label: "escaping suite import",
				exclude: [...baseExclude, "test/escaping.test.ts"],
				match: /import target escapes test\/: \.\.\/outside\.suite\.ts/u,
			},
			{
				label: "excluded suite target",
				exclude: [...baseExclude, "test/valid.test.ts", "test/part-01.suite.ts"],
				match: /imported suite file is itself excluded: test\/part-01\.suite\.ts/u,
			},
			{
				label: "direct suite file excluded",
				exclude: [...baseExclude, "test/part-01.suite.ts"],
				match: /suite file must not be excluded directly: test\/part-01\.suite\.ts/u,
			},
			{
				label: "barrel inside ignored node_modules directory",
				exclude: [...baseExclude, "test/node_modules/ignored-barrel.test.ts"],
				match: /not collected by the agent project even without skippedSuites: test\/node_modules\/ignored-barrel\.test\.ts/u,
			},
			{
				label: "suite target under ignored node_modules directory",
				exclude: [...baseExclude, "test/node-modules-target.test.ts"],
				match: /imported suite file is not collected by the agent project: test\/node_modules\/hidden\.suite\.ts/u,
			},
			{
				label: "suite target under ignored scratch directory",
				exclude: [...baseExclude, "test/scratch-target.test.ts"],
				match: /imported suite file is not collected by the agent project: test\/\.tmp-test-suite-runner-real-case\/hidden\.suite\.ts/u,
			},
		];

		for (const testCase of invalidCases) {
			const violations = await validateCodingAgentSkippedSuites(
				tempRoot,
				testCase.include ?? baseInclude,
				testCase.exclude,
			);
			assert.ok(
				violations.some((violation) => testCase.match.test(violation)),
				`expected violation matching ${testCase.match} for case "${testCase.label}", got: ${violations.join("; ")}`,
			);
		}
	} finally {
		removeTempDirectory(tempRoot);
	}
});
