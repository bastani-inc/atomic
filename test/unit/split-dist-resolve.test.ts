import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { rolldown } from "rolldown";
import { afterEach, test } from "vitest";
import { createSplitDistResolveId } from "../../packages/coding-agent/scripts/split-dist-names.mjs";

const tempRoots: string[] = [];

afterEach(() => {
	while (tempRoots.length > 0) {
		const root = tempRoots.pop()!;
		rmSync(root, { recursive: true, force: true });
	}
});

function makeResolver(options: { existingPaths?: Iterable<string> } = {}) {
	const packageDir = join(tmpdir(), "split-dist-resolve-pkg");
	const dist = join(packageDir, "dist");
	const compiledEntriesDir = join(packageDir, "node_modules", ".cache", "atomic-split-dist", "compiled");
	const packageJsonPath = join(packageDir, "package.json");
	const existing = new Set(options.existingPaths ?? []);
	const resolveId = createSplitDistResolveId({
		packageDir,
		dist,
		compiledEntriesDir,
		virtualEntryPrefix: "\0atomic-entry:",
		virtualCompatPrefix: "\0atomic-compat:",
		virtualKeep: "\0atomic-keep",
		distPathMark: "__ATOMIC_DIST_PATH__/",
		compiledModules: new Set<string>(),
		owners: new Set<string>(),
		virtualEntryTargets: new Set(["core/http-dispatcher.js"]),
		inlinedPackages: ["undici"],
		emittedDynamicNodeModules: new Set<string>(),
		nodeModulesExternalImports: new Map<string, Set<string>>(),
		exists: (candidate: string) => existing.has(candidate),
	});
	return { packageDir, dist, compiledEntriesDir, packageJsonPath, resolveId };
}

test("virtual-entry, compat, and keep facades resolve targets with packageJsonPath", async () => {
	const { dist, packageJsonPath, resolveId } = makeResolver();
	const target = join(dist, "core", "http-dispatcher.js");

	// Virtual module IDs themselves carry packageJsonPath and moduleSideEffects.
	for (const virtualId of ["\0atomic-entry:core/http-dispatcher", "\0atomic-compat:utils/foo.js", "\0atomic-keep"]) {
		const resolved = await resolveId.call(
			{
				resolve: async () => null,
				emitFile: () => "",
			},
			virtualId,
			undefined,
			{},
		);
		assert.deepEqual(resolved, { id: virtualId, packageJsonPath, moduleSideEffects: true });
	}

	// Absolute targets inside dist keep their exact lexical ID and attach the package's own packageJsonPath
	// directly without invoking native this.resolve (preserving compiledEntries keys even through symlinks).
	for (const importer of [
		"\0atomic-entry:core/http-dispatcher",
		"\0atomic-compat:core/http-dispatcher.js",
		"\0atomic-keep",
	]) {
		let nativeCalls = 0;
		const resolved = await resolveId.call(
			{
				resolve: async () => {
					nativeCalls += 1;
					return null;
				},
				emitFile: () => "",
			},
			target,
			importer,
			{ kind: "import-statement" },
		);
		assert.equal(nativeCalls, 0);
		assert.deepEqual(resolved, { id: target, packageJsonPath, moduleSideEffects: true });
	}

	// Bare specifiers imported by virtual entries (such as `import "undici"` preload) delegate to this.resolve
	// anchored at packageJsonPath.
	const bareCalls: Array<{ source: string; importer: string | undefined }> = [];
	const bareResolved = await resolveId.call(
		{
			resolve: async (source: string, from: string | undefined) => {
				bareCalls.push({ source, importer: from });
				return {
					id: "/repo/node_modules/undici/index.js",
					external: false,
					packageJsonPath: "/repo/node_modules/undici/package.json",
				};
			},
			emitFile: () => "",
		},
		"undici",
		"\0atomic-entry:core/http-dispatcher",
		{ kind: "import-statement" },
	);
	assert.deepEqual(bareCalls, [{ source: "undici", importer: packageJsonPath }]);
	assert.equal(
		bareResolved && typeof bareResolved === "object" ? bareResolved.id : undefined,
		"/repo/node_modules/undici/index.js",
	);
});

test("COMPILED_ENTRIES fallback and dynamic virtual-entry redirects attach packageJsonPath and refuse dist escapes", async () => {
	const probe = makeResolver();
	const removedTarget = join(probe.dist, "core", "removed.js");
	const savedTarget = join(probe.compiledEntriesDir, "core", "removed.js");
	const outsideTarget = join(probe.packageDir, "outside.js");
	const { dist, packageJsonPath, resolveId } = makeResolver({
		existingPaths: [savedTarget, outsideTarget],
	});

	// Relative import to a module removed from dist but retained in COMPILED_ENTRIES carries packageJsonPath.
	const fallback = await resolveId.call(
		{ resolve: async () => null, emitFile: () => "" },
		"./removed.js",
		join(dist, "core", "caller.js"),
		{ kind: "import-statement" },
	);
	assert.deepEqual(fallback, { id: removedTarget, packageJsonPath, moduleSideEffects: true });

	// Dynamic import targeting a virtual entry returns an object with packageJsonPath.
	const dynamicEntry = await resolveId.call(
		{ resolve: async () => null, emitFile: () => "" },
		"./http-dispatcher.js",
		join(dist, "core", "caller.js"),
		{ kind: "dynamic-import" },
	);
	assert.deepEqual(dynamicEntry, {
		id: "\0atomic-entry:core/http-dispatcher",
		packageJsonPath,
		moduleSideEffects: true,
	});

	// Path traversal escaping dist never resolves via COMPILED_ENTRIES and never receives packageJsonPath.
	const escapedRelative = await resolveId.call(
		{ resolve: async () => null, emitFile: () => "" },
		"../../outside.js",
		join(dist, "core", "caller.js"),
		{ kind: "import-statement" },
	);
	assert.equal(escapedRelative, null);

	const escapedVirtual = await resolveId.call(
		{ resolve: async () => null, emitFile: () => "" },
		outsideTarget,
		"\0atomic-entry:core/http-dispatcher",
		{ kind: "import-statement" },
	);
	assert.equal(escapedVirtual, null);
});

test("Rolldown emits Node ESM interop (__toESM(..., 1)) for virtual-entry and COMPILED_ENTRIES CJS imports", async () => {
	const root = mkdtempSync(join(tmpdir(), "split-dist-resolve-rolldown-"));
	tempRoots.push(root);
	const pkgDir = join(root, "pkg");
	const distDir = join(pkgDir, "dist");
	const compiledEntriesDir = join(pkgDir, "node_modules", ".cache", "atomic-split-dist", "compiled");
	mkdirSync(join(distDir, "core"), { recursive: true });
	mkdirSync(join(compiledEntriesDir, "core"), { recursive: true });
	mkdirSync(join(root, "node_modules", "cjs-esmod"), { recursive: true });

	writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "test-esm", type: "module" }));
	writeFileSync(
		join(root, "node_modules", "cjs-esmod", "package.json"),
		JSON.stringify({ name: "cjs-esmod", main: "index.js" }),
	);
	writeFileSync(
		join(root, "node_modules", "cjs-esmod", "index.js"),
		`Object.defineProperty(exports, "__esModule", { value: true });\nexports.default = "inner-default";\nexports.named = 42;\n`,
	);

	// 1) Virtual entry target exists on disk and imports CJS module with __esModule + default.
	const onDiskTarget = join(distDir, "core", "entry-target.js");
	writeFileSync(
		onDiskTarget,
		`import mod from "cjs-esmod";\nexport { fromFallback } from "./removed.js";\nexport const fromEntry = mod;\n`,
	);
	// 2) Relative target does NOT exist in dist/ and is served via COMPILED_ENTRIES fallback.
	const savedFallback = join(compiledEntriesDir, "core", "removed.js");
	writeFileSync(savedFallback, `import mod from "cjs-esmod";\nexport const fromFallback = mod;\n`);

	const resolveId = createSplitDistResolveId({
		packageDir: pkgDir,
		dist: distDir,
		compiledEntriesDir,
		virtualEntryPrefix: "\0atomic-entry:",
		virtualCompatPrefix: "\0atomic-compat:",
		virtualKeep: "\0atomic-keep",
		distPathMark: "__ATOMIC_DIST_PATH__/",
		compiledModules: new Set<string>(),
		owners: new Set<string>(),
		virtualEntryTargets: new Set(["core/entry-target.js"]),
		inlinedPackages: ["cjs-esmod"],
		emittedDynamicNodeModules: new Set<string>(),
		nodeModulesExternalImports: new Map<string, Set<string>>(),
	});

	const bundle = await rolldown({
		cwd: pkgDir,
		input: { "core/entry-target": "\0atomic-entry:core/entry-target" },
		platform: "node",
		plugins: [
			{
				name: "test-split-dist-resolve",
				resolveId,
				load(id) {
					if (id === "\0atomic-entry:core/entry-target") {
						return { code: `export * from ${JSON.stringify(onDiskTarget)};\n`, map: null };
					}
					if (id === join(distDir, "core", "removed.js")) {
						return {
							code: `import mod from "cjs-esmod";\nexport const fromFallback = mod;\n`,
							map: null,
						};
					}
					return null;
				},
			},
		],
	});
	const generated = await bundle.generate({ format: "esm" });
	const chunk = generated.output.find((item) => item.type === "chunk");
	assert.ok(chunk && chunk.type === "chunk");
	const interopCalls: string[] = [];
	for (const match of chunk.code.matchAll(/\b__toESM\(/g)) {
		const start = match.index!;
		let depth = 0;
		let end = -1;
		for (let i = start + "__toESM".length; i < chunk.code.length; i++) {
			const ch = chunk.code[i];
			if (ch === "(") depth++;
			else if (ch === ")") {
				depth--;
				if (depth === 0) {
					end = i + 1;
					break;
				}
			}
		}
		assert.ok(end > start, `unterminated __toESM call at offset ${start}`);
		interopCalls.push(chunk.code.slice(start, end));
	}
	assert.ok(interopCalls.length > 0, chunk.code);
	for (const call of interopCalls) {
		assert.match(call, /,\s*1\)$/, `expected Node ESM interop flag (, 1) in: ${call}`);
	}

	const outFile = join(root, "out.mjs");
	writeFileSync(outFile, chunk.code);
	const loaded = (await import(pathToFileURL(outFile).href)) as {
		fromEntry: { default: string; named: number };
		fromFallback: { default: string; named: number };
	};
	assert.deepEqual(loaded.fromEntry, { default: "inner-default", named: 42 });
	assert.deepEqual(loaded.fromFallback, { default: "inner-default", named: 42 });
});
