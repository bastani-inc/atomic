/**
 * The built package as npm packs it and as `split-dist.mjs` rebuilds it: entries, shared chunks, import closure,
 * fresh recompiles, missing build state, and leftover build outputs.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, test } from "vitest";
import { parseNpmPackOutput } from "../helpers/npm-pack.js";
import {
	compiledPackage,
	copyTree,
	createInstalledLayoutScope,
	dist,
	LAYOUT_TIMEOUT_MS,
	packageDir,
	repoRoot,
} from "./package-split-build-helpers.js";

/** The package's public entry files and `main.js`, which the CLI imports. */
const ENTRIES = ["cli", "main", "index", "rpc-entry", "core/storage/index", "core/storage/testing"];
/**
 * The modules that run by path in a thread or process of their own: the extension source transform worker and the
 * siblings it imports by a computed path, the image resize worker, and the compile-cache helper.
 */
const RUN_BY_PATH = [
	"core/extensions/ts-transform-worker",
	"core/extensions/transform-graph",
	"core/extensions/ts-source-specifiers",
	"utils/image-resize-worker",
	"utils/compile-cache-warmup",
];

const layoutScope = createInstalledLayoutScope();
const { linkedNodeModules } = layoutScope;

afterAll(() => {
	layoutScope.cleanup();
}, LAYOUT_TIMEOUT_MS);

/** The `dist` files an entry loads, statically or when a dynamic import runs, transitively through shared files. */
function loadedFrom(entries: readonly string[]): Set<string> {
	const seen = new Set<string>();
	const pending = entries.map((entry) => `${entry}.js`);
	while (pending.length > 0) {
		const file = pending.pop() as string;
		if (seen.has(file)) continue;
		seen.add(file);
		// Comment lines are not code: a bundled dependency's documentation may name an import.
		const source = fs
			.readFileSync(join(dist, file), "utf8")
			.split("\n")
			.filter((line) => !/^\s*(?:\*|\/\/|\/\*)/.test(line))
			.join("\n");
		for (const match of source.matchAll(/(?:from|import\()\s*"(\.{1,2}\/[^"]+)"/g)) {
			pending.push(posix.normalize(posix.join(posix.dirname(file), match[1] as string)));
		}
	}
	return seen;
}

let packed: Set<string> | undefined;
/** The paths `npm pack` puts in the package. */
function packedPaths(): Set<string> {
	if (packed !== undefined) return packed;
	const npm = process.platform === "win32" ? "npm.cmd" : "npm";
	const result = spawnSync(npm, ["pack", "--dry-run", "--json", "--ignore-scripts", packageDir], {
		cwd: repoRoot,
		encoding: "utf8",
		shell: process.platform === "win32",
		maxBuffer: 64 * 1024 * 1024,
	});
	assert.equal(result.status, 0, result.stderr);
	const [entry] = parseNpmPackOutput(result.stdout);
	assert.ok(entry, "npm pack reports the built package");
	packed = new Set(entry.files.map((file) => file.path));
	return packed;
}

test(
	"the packed package holds its entries, every shared file they load and none of the build's own state",
	() => {
		const paths = packedPaths();
		for (const file of loadedFrom(ENTRIES)) assert.ok(paths.has(`dist/${file}`), `dist/${file} is not packed`);
		for (const entry of ENTRIES) assert.ok(paths.has(`dist/${entry}.js.map`), `dist/${entry}.js.map is not packed`);
		assert.ok(
			[...paths].every((path) => !path.includes("atomic-split-dist")),
			"the split's build state stays out of the package",
		);
		const manifest = JSON.parse(fs.readFileSync(join(packageDir, "package.json"), "utf8")) as {
			exports: Record<string, Record<string, string>>;
			bin: Record<string, string>;
		};
		for (const target of [
			...Object.values(manifest.exports).flatMap((conditions) => Object.values(conditions)),
			...Object.values(manifest.bin),
		])
			assert.ok(paths.has(posix.normalize(target)), `${target} is not packed`);
	},
	LAYOUT_TIMEOUT_MS,
);

test(
	"the packed package holds each bundled module once, and every file that runs by path with what it loads",
	() => {
		const paths = packedPaths();
		for (const file of loadedFrom(RUN_BY_PATH)) assert.ok(paths.has(`dist/${file}`), `dist/${file} is not packed`);
		const state = join(packageDir, "node_modules", ".cache", "atomic-split-dist", "state.json");
		const splitEntries = (JSON.parse(fs.readFileSync(state, "utf8")) as { entries: Record<string, string> }).entries;
		// Classes the SDK entry exports from its bundle: no compiled copy a deep path could load as a second class. A
		// module kept at its path as an entry, because the package imports it lazily, holds the bundle's code there.
		for (const module of [
			"core/agent-session",
			"core/session-manager",
			"core/settings-manager",
			"core/extensions/loader",
		]) {
			if (paths.has(`dist/${module}.js`)) {
				const digest = createHash("sha256")
					.update(fs.readFileSync(join(dist, `${module}.js`)))
					.digest("hex");
				assert.equal(digest, splitEntries[module], `dist/${module}.js is a compiled copy beside the bundle`);
			}
			assert.ok(paths.has(`dist/${module}.d.ts`), `dist/${module}.d.ts is not packed`);
		}
	},
	LAYOUT_TIMEOUT_MS,
);

test(
	"every module the package ships finds the files it imports in the package",
	() => {
		const paths = packedPaths();
		const missing: string[] = [];
		for (const path of paths) {
			if (!/^dist\/.*\.m?js$/.test(path) || path.startsWith("dist/builtin/")) continue;
			// Comment lines are not code: a bundled dependency's documentation may name an import.
			const source = fs
				.readFileSync(join(packageDir, path), "utf8")
				.split("\n")
				.filter((line) => !/^\s*(?:\*|\/\/|\/\*)/.test(line))
				.join("\n");
			for (const match of source.matchAll(
				/(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s*["'](\.{1,2}\/[^"']+)["']|(?:^|\n)\s*import\s*["'](\.{1,2}\/[^"']+)["']|\bimport\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g,
			)) {
				const target = posix.normalize(
					posix.join(posix.dirname(path), (match[1] ?? match[2] ?? match[3]) as string),
				);
				if (!paths.has(target)) missing.push(`${path} -> ${target}`);
			}
		}
		assert.deepEqual(missing, []);
	},
	LAYOUT_TIMEOUT_MS,
);

test(
	"a split after a fresh compile bundles the compiled code, not the copy an earlier split saved",
	() => {
		const nodeModules = linkedNodeModules();
		const build = join(dirname(nodeModules), "recompiled");
		compiledPackage(build);
		const split = () => {
			const result = spawnSync(process.execPath, [join(build, "scripts", "split-dist.mjs")], { encoding: "utf8" });
			assert.equal(result.status, 0, result.stderr);
		};
		const module = join(build, "dist", "core", "agent-session.js");
		const compiled = fs.readFileSync(module, "utf8");
		split();
		assert.equal(fs.existsSync(module), false, "the split removes the compiled file of a bundled module");

		// The next compile emits the module again, changed, with its map.
		const marker = 'globalThis.atomicSplitRevision = "recompiled";';
		const recompiled = compiled.replace(/^\/\/# sourceMappingURL=.*$/m, `${marker}\n$&`);
		assert.notEqual(recompiled, compiled);
		fs.writeFileSync(module, recompiled);
		const saved = join(
			build,
			"node_modules",
			".cache",
			"atomic-split-dist",
			"compiled",
			"core",
			"agent-session.js.map",
		);
		fs.copyFileSync(saved, `${module}.map`);
		split();
		assert.equal(fs.existsSync(module), false, "the split removes it again");
		const shared = join(build, "dist", "_shared");
		const bundled = fs
			.readdirSync(shared)
			.filter((file) => file.endsWith(".js"))
			.some((file) => fs.readFileSync(join(shared, file), "utf8").includes(marker));
		assert.ok(bundled, "the bundle holds the recompiled module");
	},
	LAYOUT_TIMEOUT_MS,
);

test(
	"a split build whose build state is gone, as after a fresh npm ci, is refused with the file, the reason and the command that rebuilds it",
	() => {
		const nodeModules = linkedNodeModules();
		const build = join(dirname(nodeModules), "state-gone");
		compiledPackage(build);
		const split = () => spawnSync(process.execPath, [join(build, "scripts", "split-dist.mjs")], { encoding: "utf8" });
		assert.equal(split().status, 0);
		fs.rmSync(join(build, "node_modules", ".cache", "atomic-split-dist"), { recursive: true, force: true });
		const again = split();
		assert.notEqual(again.status, 0);
		assert.match(again.stderr, /dist\/cli\.js holds an earlier split's output, not compiled code/);
		assert.match(again.stderr, /atomic-split-dist, which is gone, as after `npm ci`/);
		assert.match(
			again.stderr,
			/Run `npm run build` from the repository root: it removes packages\/coding-agent\/dist and builds it from the sources\./,
		);
	},
	LAYOUT_TIMEOUT_MS,
);

test(
	"a module that mentions import.meta only in a comment inside an object literal splits",
	() => {
		const nodeModules = linkedNodeModules();
		const build = join(dirname(nodeModules), "comment-meta");
		compiledPackage(build);
		const module = join(build, "dist", "core", "agent-session.js");
		const compiled = fs.readFileSync(module, "utf8");
		const commented = compiled.replace(
			/^\/\/# sourceMappingURL=.*$/m,
			'export const splitCommentProbe = {\n\t// reads import.meta.dirname and "./agent-session.js" nowhere\n\tvalue: 1,\n};\n$&',
		);
		assert.notEqual(commented, compiled);
		fs.writeFileSync(module, commented);
		const result = spawnSync(process.execPath, [join(build, "scripts", "split-dist.mjs")], { encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);

		// Non-url import.meta, string references to removed bundled modules, and computed package URLs are still refused.
		const runSplitWith = (snippet: string, expectedError: RegExp) => {
			fs.writeFileSync(module, compiled.replace(/^\/\/# sourceMappingURL=.*$/m, `${snippet}\n$&`));
			const refused = spawnSync(process.execPath, [join(build, "scripts", "split-dist.mjs")], { encoding: "utf8" });
			assert.notEqual(refused.status, 0, `expected refusal for: ${snippet}`);
			assert.match(refused.stderr, expectedError);
		};
		runSplitWith("export const badMeta = import.meta.dirname;", /uses import\.meta beyond import\.meta\.url/);
		runSplitWith(
			'export const badBracketMeta = import.meta["dirname"];',
			/uses import\.meta beyond import\.meta\.url/,
		);
		runSplitWith('export const badNamed = "./agent-session.js";', /whose compiled file the split removes/);
		runSplitWith('export const badEscaped = "\\x2e/agent-session.js";', /whose compiled file the split removes/);
		runSplitWith(
			`export const badComputed = (name) => new /*c*/ URL ( \`./\${name}.js\`, import.meta.url);`,
			/computes the path of a file of this package; list it in RUN_BY_PATH/,
		);
		runSplitWith(
			`export const badDynComputed = (name) => import /*c*/ ( \`./\${name}.js\` );`,
			/computes the path of a file of this package; list it in RUN_BY_PATH/,
		);
		// A failed split leaves no temporary restored bundled modules behind in dist/ and never hardlinks the cache.
		const sampleRemoved = join("core", "agent-session.js");
		const savedSample = join(build, "node_modules", ".cache", "atomic-split-dist", "compiled", sampleRemoved);
		assert.equal(
			fs.statSync(savedSample).nlink,
			1,
			"retained compiled cache stays on a separate inode (never hardlinked)",
		);

		const otherRemoved = join(build, "dist", "core", "compaction", "compaction.js");
		assert.equal(
			fs.existsSync(otherRemoved),
			false,
			"a failed incremental split removes temporary restored copies from dist/",
		);

		// Bracketed `import.meta["url"]` must still be accepted, a fresh non-entry `.js` without an adjacent `.map`
		// must not inherit a stale map from COMPILED_ENTRIES, and dynamic import edge forms (including repeated block
		// comments after `import`) must all receive call-site guards without backtracking stalls.
		const savedSampleMap = `${savedSample}.map`;
		const staleSentinel = "__STALE_CACHED_MAP_SENTINEL__.ts";
		if (fs.existsSync(savedSampleMap)) {
			const parsedMap = JSON.parse(fs.readFileSync(savedSampleMap, "utf8")) as { sources?: string[] };
			parsedMap.sources = [staleSentinel];
			fs.writeFileSync(savedSampleMap, JSON.stringify(parsedMap));
		}
		fs.rmSync(`${module}.map`, { force: true });
		fs.writeFileSync(
			module,
			compiled.replace(/^\/\/# sourceMappingURL=.*$/m, 'export const bracketMetaUrl = import.meta["url"];\n$&'),
		);
		const storageEntry = join(build, "dist", "core", "storage", "index.js");
		const storageCompiled = fs.readFileSync(storageEntry, "utf8");
		const guardEdgeSnippet = [
			`export const commentStress = ${JSON.stringify(`import ${"/* a */ ".repeat(60)}x`)};`,
			"export async function guardEdgeProbe() {",
			'  await import ("@bastani/atomic-ai");',
			'  await\u00a0import("@bastani/atomic-ai");',
			'  await import\u00a0("@bastani/atomic-ai");',
			'  await import /* block */ ("@bastani/atomic-ai");',
			'  await import // line\n ("@bastani/atomic-ai");',
			'  await import("\\x40bastani/atomic-ai");',
			'  await import(("@bastani/atomic-ai"));',
			'  await import("@bastani/atomic-ai", { assert: await import("@bastani/atomic-tui") });',
			"}",
		].join("\n");
		fs.writeFileSync(storageEntry, `${storageCompiled}\n${guardEdgeSnippet}\n`);
		const guardedSplit = spawnSync(process.execPath, [join(build, "scripts", "split-dist.mjs")], {
			encoding: "utf8",
		});
		assert.equal(guardedSplit.status, 0, guardedSplit.stderr);
		const sharedDir = join(build, "dist", "_shared");
		for (const mapFile of fs.readdirSync(sharedDir).filter((file) => file.endsWith(".js.map"))) {
			assert.equal(
				fs.readFileSync(join(sharedDir, mapFile), "utf8").includes(staleSentinel),
				false,
				`stale cached map leaked into ${mapFile} for freshly compiled non-entry without adjacent .map`,
			);
		}
		const rewrittenStorage = fs.readFileSync(storageEntry, "utf8");
		const probeStart = rewrittenStorage.indexOf("export async function guardEdgeProbe");
		assert.ok(probeStart >= 0, "found guardEdgeProbe in rewritten compiled module");
		const probeSlice = rewrittenStorage.slice(probeStart, rewrittenStorage.indexOf("\n}", probeStart) + 2);
		const guardCalls = [...probeSlice.matchAll(/__atomicOnDemandFailed\(/g)].length;
		assert.equal(
			guardCalls,
			9,
			`expected all 9 dynamic imports in guardEdgeProbe to be guarded, got ${guardCalls}:\n${probeSlice}`,
		);
	},
	LAYOUT_TIMEOUT_MS,
);

test(
	"a split over files an earlier build left gates and stubs what a split of a clean dist does",
	() => {
		const nodeModules = linkedNodeModules();
		const build = join(dirname(nodeModules), "stale-leftovers");
		compiledPackage(build);
		const distDir = join(build, "dist");
		const split = () => spawnSync(process.execPath, [join(build, "scripts", "split-dist.mjs")], { encoding: "utf8" });
		/** The gated modules, the stubs and the modules a gate asks for a release, as the split wrote them. */
		const decisions = () => {
			const { gateFiles } = JSON.parse(
				fs.readFileSync(join(build, "node_modules", ".cache", "atomic-split-dist", "state.json"), "utf8"),
			) as { gateFiles: Record<string, string> };
			const files = Object.keys(gateFiles).filter((path) => path.endsWith(".js"));
			const gate = fs.readFileSync(join(distDir, "core", "export-html", "index.js"), "utf8");
			return {
				gated: files.filter((path) => path.endsWith(".code.js")).sort(),
				aliases: files.filter((path) => path.endsWith(".impl.js")).sort(),
				stubs: files.filter((path) => !/\.(?:code|impl)\.js$/.test(path)).sort(),
				probes: /for \(const path of (\[[^\]]*\])\)/.exec(gate)?.[1],
			};
		};
		const clean = split();
		assert.equal(clean.status, 0, clean.stderr);
		const expected = decisions();
		assert.ok(expected.stubs.includes("_shared/chunk-CDOYTDYM.js"), "0.10.4-alpha.1's module path holds a stub");
		assert.ok(expected.gated.includes("core/export-html/index.code.js"), "the export module is gated");
		// What an earlier build leaves: its own shared file at 0.10.4-alpha.1's module path, a shared file that imports
		// the export module statically, and the export module's code as an earlier build wrote it beside its gate.
		fs.writeFileSync(
			join(distDir, "_shared", "chunk-CDOYTDYM.js"),
			'export const VERSION = "0.10.4-alpha.1";\nexport const APP_NAME = "atomic";\n',
		);
		fs.writeFileSync(
			join(distDir, "_shared", "chunk-AAAAAAAA.js"),
			'import { exportSessionToHtml } from "../core/export-html/index.js";\nexport { exportSessionToHtml };\n',
		);
		fs.writeFileSync(
			join(distDir, "core", "export-html", "index.code.js"),
			"export const exportSessionToHtml = 1;\n",
		);
		const over = split();
		assert.equal(over.status, 0, over.stderr);
		assert.deepEqual(decisions(), expected);
	},
	LAYOUT_TIMEOUT_MS,
);

test(
	"a module an earlier release imports on demand counts as kept only while its source is, whatever an earlier build left in dist",
	() => {
		const nodeModules = linkedNodeModules();
		const build = join(dirname(nodeModules), "source-gone");
		compiledPackage(build);
		// A checkout of a commit without the module: its source is gone, and the file tsc compiled from it before stays.
		const removed = "cli/list-models";
		// compiledPackage links src to the repository's sources; move the link aside (never through it) for a copy.
		fs.renameSync(join(build, "src"), join(build, "src-linked"));
		copyTree(
			join(packageDir, "src"),
			join(build, "src"),
			(path) => path !== join(packageDir, "src", `${removed}.ts`),
		);
		assert.ok(fs.existsSync(join(build, "dist", `${removed}.js`)), "the compiled file of the removed source stays");
		const result = spawnSync(process.execPath, [join(build, "scripts", "split-dist.mjs")], { encoding: "utf8" });
		assert.notEqual(result.status, 0, "the split bundled a module whose source is gone");
		assert.match(
			result.stderr,
			new RegExp(`imports dist/${removed}(?:\\.impl)?\\.js on demand, and no module of this package compiles to`),
		);
	},
	LAYOUT_TIMEOUT_MS,
);

test(
	"a split over an earlier split leaves only the shared files it writes",
	() => {
		const nodeModules = linkedNodeModules();
		const build = join(dirname(nodeModules), "shared-leftovers");
		compiledPackage(build);
		const split = () => spawnSync(process.execPath, [join(build, "scripts", "split-dist.mjs")], { encoding: "utf8" });
		const shared = join(build, "dist", "_shared");
		const first = split();
		assert.equal(first.status, 0, first.stderr);
		const written = fs.readdirSync(shared).sort();
		// A chunk an earlier split named for code that changed since, with its map.
		fs.writeFileSync(join(shared, "p0-cli-AAAAAAAA.js"), "export const earlier = 1;\n");
		fs.writeFileSync(join(shared, "p0-cli-AAAAAAAA.js.map"), "{}\n");
		const again = split();
		assert.equal(again.status, 0, again.stderr);
		assert.deepEqual(fs.readdirSync(shared).sort(), written);
	},
	LAYOUT_TIMEOUT_MS,
);

test(
	"a split over an earlier split, after one module was compiled again, writes what a split of a fresh compile writes",
	() => {
		const nodeModules = linkedNodeModules();
		const split = (build: string) => {
			const result = spawnSync(process.execPath, [join(build, "scripts", "split-dist.mjs")], { encoding: "utf8" });
			assert.equal(result.status, 0, result.stderr);
		};
		const module = join("core", "agent-session.js");
		const edited = (compiled: string) =>
			compiled.replace(/^\/\/# sourceMappingURL=.*$/m, 'globalThis.atomicSplitRevision = "edited";\n$&');
		/** Each file of the build's dist by its digest. */
		const files = (build: string) => {
			const root = join(build, "dist");
			return Object.fromEntries(
				fs
					.readdirSync(root, { recursive: true })
					.map((file) => String(file))
					.filter((file) => fs.statSync(join(root, file)).isFile())
					.sort()
					.map((file) => [
						file,
						createHash("sha256")
							.update(fs.readFileSync(join(root, file)))
							.digest("hex"),
					]),
			);
		};

		// An incremental build: the split removed the bundled modules, and tsc emits only the edited one again.
		const incremental = join(dirname(nodeModules), "incremental");
		compiledPackage(incremental);
		const compiled = fs.readFileSync(join(incremental, "dist", module), "utf8");
		split(incremental);
		assert.equal(fs.existsSync(join(incremental, "dist", module)), false, "the split removed the bundled module");
		fs.writeFileSync(join(incremental, "dist", module), edited(compiled));
		const savedMap = join(incremental, "node_modules", ".cache", "atomic-split-dist", "compiled", `${module}.map`);
		fs.copyFileSync(savedMap, join(incremental, "dist", `${module}.map`));
		split(incremental);

		// A full build of the same sources: tsc emits every module, and the split runs once.
		const full = join(dirname(nodeModules), "full");
		compiledPackage(full);
		fs.writeFileSync(join(full, "dist", module), edited(compiled));
		split(full);

		assert.deepEqual(files(incremental), files(full));
	},
	LAYOUT_TIMEOUT_MS,
);

test(
	"a shared file an earlier release imports on demand still exports a name after this package's last use of it goes",
	() => {
		const nodeModules = linkedNodeModules();
		const build = join(dirname(nodeModules), "unused-name");
		compiledPackage(build);
		// A module of the CLI's startup file, which 0.10.4 imported on demand, gains an export nothing imports: a name
		// whose last use went, as when the read tool's own renderer, the last user of formatPathRelativeToCwdOrAbsolute,
		// goes.
		const module = join(build, "dist", "utils", "paths.js");
		const compiled = fs.readFileSync(module, "utf8");
		assert.match(compiled, /^export function formatPathRelativeToCwdOrAbsolute\b/m);
		fs.writeFileSync(
			module,
			compiled.replace(/^\/\/# sourceMappingURL=.*$/m, 'export const unusedNameProbe = "kept";\n$&'),
		);
		// A module the CLI loads imports the name and exports it again: it forwards the name, and declares nothing.
		fs.writeFileSync(
			join(build, "dist", "utils", "paths-forwarder.js"),
			'import { unusedNameProbe } from "./paths.js";\nexport { unusedNameProbe };\n',
		);
		const cli = join(build, "dist", "cli.js");
		fs.writeFileSync(
			cli,
			fs.readFileSync(cli, "utf8").replace(/^(#!.*\n)?/, '$1import "./utils/paths-forwarder.js";\n'),
		);
		// Every release that imported the file (0.10.4-alpha.2 and 0.10.4) recorded the same names: its name says them.
		const recorded = "dist/_shared/p0-cli-GUFK7TPN.js";
		for (const version of ["0.10.4-alpha.2", "0.10.4"]) {
			const recordFile = join(build, "in-place-update", `${version}.json`);
			const record = JSON.parse(fs.readFileSync(recordFile, "utf8")) as {
				packages: { "@bastani/atomic": { files: Record<string, string[]> } };
			};
			const names = record.packages["@bastani/atomic"].files[recorded];
			assert.ok(names?.includes("formatPathRelativeToCwdOrAbsolute"), `${version} imported ${recorded} on demand`);
			names.push("unusedNameProbe");
			fs.writeFileSync(recordFile, JSON.stringify(record));
		}

		const split = spawnSync(process.execPath, [join(build, "scripts", "split-dist.mjs")], { encoding: "utf8" });
		assert.equal(split.status, 0, split.stderr);
		// A process of those releases imports the file and finds the name, and the split writes no file of its own for it.
		const imported = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				`const file = await import(${JSON.stringify(pathToFileURL(join(build, recorded)).href)});
				process.stdout.write(String(file.unusedNameProbe));`,
			],
			{ encoding: "utf8" },
		);
		assert.equal(imported.status, 0, imported.stderr);
		assert.equal(imported.stdout, "kept");
		assert.ok(!fs.existsSync(join(build, "dist", "_shared", "keep.js")));
	},
	LAYOUT_TIMEOUT_MS,
);

test(
	"keeping the names of earlier releases' shared files exported changes no file while each name still has a user",
	() => {
		const nodeModules = linkedNodeModules();
		/** Splits `build`, giving each file of its dist by its digest, but for those earlier releases import on demand. */
		const split = (build: string, recorded: Set<string>) => {
			const result = spawnSync(process.execPath, [join(build, "scripts", "split-dist.mjs")], { encoding: "utf8" });
			assert.equal(result.status, 0, result.stderr);
			const root = join(build, "dist");
			return Object.fromEntries(
				fs
					.readdirSync(root, { recursive: true })
					.map((file) => String(file).split("\\").join("/"))
					.filter(
						(file) =>
							fs.statSync(join(root, file)).isFile() && !recorded.has(`dist/${file.replace(/\.map$/, "")}`),
					)
					.sort()
					.map((file) => [
						file,
						createHash("sha256")
							.update(fs.readFileSync(join(root, file)))
							.digest("hex"),
					]),
			);
		};
		const kept = join(dirname(nodeModules), "names-kept");
		compiledPackage(kept);
		// The same package, with records that name, of the exports of the shared files their releases import on demand,
		// only VERSION and APP_NAME: the split asks a process which release it runs through a file exporting both.
		const unnamed = join(dirname(nodeModules), "names-unrecorded");
		compiledPackage(unnamed);
		const recorded = new Set<string>();
		const records = join(unnamed, "in-place-update");
		for (const name of fs.readdirSync(records).filter((file) => /^\d.*\.json$/.test(file))) {
			const record = JSON.parse(fs.readFileSync(join(records, name), "utf8")) as {
				packages: { "@bastani/atomic"?: { lazy?: Record<string, unknown>; files?: Record<string, string[]> } };
			};
			const { lazy = {}, files = {} } = record.packages["@bastani/atomic"] ?? {};
			for (const key of Object.keys(lazy)) {
				const path = key.replace(/^@bastani\/atomic:/, "");
				const names = files[path];
				if (!path.startsWith("dist/_shared/") || names === undefined) continue;
				recorded.add(path);
				files[path] = names.filter((name) => name === "VERSION" || name === "APP_NAME");
			}
			fs.writeFileSync(join(records, name), JSON.stringify(record));
		}
		assert.ok(recorded.has("dist/_shared/p0-cli-GUFK7TPN.js"));

		assert.deepEqual(split(kept, recorded), split(unnamed, recorded));
	},
	LAYOUT_TIMEOUT_MS,
);

type ReleaseRecord = {
	version: string;
	packages: { "@bastani/atomic": { lazy: Record<string, string[]>; files: Record<string, string[]> } };
};

/** Adds on-demand imports of `paths` (with the names each exported) to `build`'s record of `version`. */
function recordOnDemandImports(build: string, version: string, paths: Record<string, string[]>): void {
	const file = join(build, "in-place-update", `${version}.json`);
	const record = JSON.parse(fs.readFileSync(file, "utf8")) as ReleaseRecord;
	for (const [path, names] of Object.entries(paths)) {
		record.packages["@bastani/atomic"].lazy[`@bastani/atomic:${path}`] = [];
		record.packages["@bastani/atomic"].files[path] = names;
	}
	fs.writeFileSync(file, JSON.stringify(record));
}

/** Declares `paths` retired in `build`'s `in-place-update/retired.json`. */
function retire(build: string, paths: string[]): void {
	const file = join(build, "in-place-update", "retired.json");
	const retired = JSON.parse(fs.readFileSync(file, "utf8")) as { modules: Record<string, Record<string, string>> };
	for (const path of paths) retired.modules["@bastani/atomic"][path] = "Removed for a test.";
	fs.writeFileSync(file, JSON.stringify(retired));
}

test(
	"a release that imports a retired module on demand meets a gate there that tells it to restart, unless it guards its own imports",
	() => {
		const nodeModules = linkedNodeModules();
		const build = join(dirname(nodeModules), "retired-modules");
		compiledPackage(build);
		// The gate names the application of the release that is running, which it reads from that release's files.
		const manifest = JSON.parse(fs.readFileSync(join(build, "package.json"), "utf8")) as {
			version: string;
			atomicConfig: { name: string };
		};
		manifest.atomicConfig.name = "retiredgates";
		fs.writeFileSync(join(build, "package.json"), JSON.stringify(manifest));
		// 0.10.4 imports a module by its own path and another by the path of its code; 0.10.5 guards its own imports.
		recordOnDemandImports(build, "0.10.4", {
			"dist/core/retired-probe.js": ["zValue", "retiredValue", "default"],
			"dist/core/retired-alias.impl.js": ["aliasValue"],
			"dist/retired-top.js": ["topValue"],
		});
		const guarded = JSON.parse(
			fs.readFileSync(join(build, "in-place-update", "0.10.4.json"), "utf8"),
		) as ReleaseRecord;
		guarded.version = "0.10.5";
		guarded.packages["@bastani/atomic"].lazy["@bastani/atomic:dist/core/retired-guarded.js"] = [];
		fs.writeFileSync(join(build, "in-place-update", "0.10.5.json"), JSON.stringify(guarded));
		// A record written only for what it imports on demand names no files, and so no names that module exported.
		fs.writeFileSync(
			join(build, "in-place-update", "0.10.4-test.1.json"),
			JSON.stringify({
				version: "0.10.4-test.1",
				packages: { "@bastani/atomic": { lazy: { "@bastani/atomic:dist/core/retired-unnamed.js": [] } } },
			}),
		);
		retire(build, [
			"dist/core/retired-probe.js",
			"dist/core/retired-alias.js",
			"dist/core/retired-guarded.js",
			"dist/core/retired-unnamed.js",
			"dist/retired-top.js",
		]);

		const split = spawnSync(process.execPath, [join(build, "scripts", "split-dist.mjs")], { encoding: "utf8" });
		assert.equal(split.status, 0, split.stderr);

		assert.ok(!fs.existsSync(join(build, "dist", "core", "retired-guarded.js")), "a guarded release gets no file");
		const version = manifest.version;
		const gates: Record<string, string> = {};
		for (const path of [
			"core/retired-probe.js",
			"core/retired-alias.impl.js",
			"core/retired-unnamed.js",
			"retired-top.js",
		]) {
			gates[path] = fs.readFileSync(join(build, "dist", path), "utf8");
			// The checks that read dist skip a gate by its first line, which says the build wrote it; the next says why.
			assert.ok(
				gates[path].startsWith(
					`// Written by the build (scripts/in-place-update-gate.mjs): this module was removed in ${version}; when a process of an earlier release\n` +
						"// that an in-place update left running imports it on demand, it is told to restart.\n",
				),
				gates[path],
			);
			const map = `${posix.basename(path)}.map`;
			assert.ok(gates[path].endsWith(`\n//# sourceMappingURL=${map}\n`), `${path} links its source map`);
			assert.ok(fs.existsSync(join(build, "dist", dirname(path), map)), `${path} has its source map`);
		}
		// Each gate exports the names its releases recorded, in the same order whatever order they recorded them in.
		const exportLines = (path: string) => gates[path]!.split("\n").filter((line) => line.startsWith("export "));
		assert.deepEqual(exportLines("core/retired-probe.js"), [
			"export let retiredValue;",
			"export let zValue;",
			"export default undefined;",
		]);
		assert.deepEqual(exportLines("core/retired-alias.impl.js"), ["export let aliasValue;"]);
		assert.deepEqual(exportLines("core/retired-unnamed.js"), []);
		// The earlier release's code imports the names it recorded: they link, and loading the file says to restart.
		const imported = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				`for (const [file, imports] of [
					["core/retired-probe.js", "import probe, { retiredValue } from"],
					["core/retired-alias.impl.js", "import { aliasValue } from"],
					["core/retired-unnamed.js", "import"],
					["retired-top.js", "import { topValue } from"],
				]) {
					const url = ${JSON.stringify(pathToFileURL(join(build, "dist")).href)} + "/" + file;
					const importer = "data:text/javascript," + encodeURIComponent(imports + " " + JSON.stringify(url) + ";");
					try {
						await import(importer);
						process.stdout.write(file + ": loaded\\n");
					} catch (error) {
						process.stdout.write(file + ": " + error.constructor.name + ": " + error.message + "\\n");
					}
				}`,
			],
			{ encoding: "utf8" },
		);
		assert.equal(imported.status, 0, imported.stderr);
		const lines = imported.stdout.trim().split("\n");
		assert.equal(lines.length, 4, imported.stdout);
		// A gate in dist or in a folder under it finds the running release's files from dist, so it names its application.
		for (const line of lines)
			assert.match(
				line,
				/^(core\/)?retired-[a-z.]+\.js: Error: retiredgates was updated to .+ while this session was running; restart it to keep using /,
			);
	},
	LAYOUT_TIMEOUT_MS,
);

test(
	"the split stops when an earlier release imports a module on demand that this package neither has nor retired",
	() => {
		const nodeModules = linkedNodeModules();
		const split = (name: string, path: string) => {
			const build = join(dirname(nodeModules), name);
			compiledPackage(build);
			recordOnDemandImports(build, "0.10.4", { [path]: ["value"] });
			return spawnSync(process.execPath, [join(build, "scripts", "split-dist.mjs")], { encoding: "utf8" });
		};
		const byPath = split("missing-module", "dist/core/never-was.js");
		assert.notEqual(byPath.status, 0);
		assert.ok(
			byPath.stderr.includes(
				"split-dist: 0.10.4 imports dist/core/never-was.js on demand, and no module of this package compiles to it; keep a module at that path or declare dist/core/never-was.js in in-place-update/retired.json",
			),
			byPath.stderr,
		);
		const byCodePath = split("missing-module-code", "dist/core/never-was.code.js");
		assert.notEqual(byCodePath.status, 0);
		assert.ok(
			byCodePath.stderr.includes(
				"split-dist: 0.10.4 imports dist/core/never-was.code.js on demand, and no module of this package compiles to dist/core/never-was.js; keep a module at that path or declare dist/core/never-was.js in in-place-update/retired.json",
			),
			byCodePath.stderr,
		);
		// A retired.json that lists no modules retires none: the split stops at the first module a release still imports.
		const build = join(dirname(nodeModules), "no-retired-modules");
		compiledPackage(build);
		fs.writeFileSync(join(build, "in-place-update", "retired.json"), "{}\n");
		const noneRetired = spawnSync(process.execPath, [join(build, "scripts", "split-dist.mjs")], { encoding: "utf8" });
		assert.notEqual(noneRetired.status, 0);
		assert.match(
			noneRetired.stderr,
			/split-dist: \S+ imports dist\/\S+ on demand, and no module of this package compiles to \S+; keep a module at that path or declare dist\/\S+ in in-place-update\/retired\.json/,
		);
		// A key retires the module at exactly the path it names in dist: one with dist/ in another place retires nothing.
		const misnamed = join(dirname(nodeModules), "misnamed-retired-module");
		compiledPackage(misnamed);
		const retiredFile = join(misnamed, "in-place-update", "retired.json");
		const retired = JSON.parse(fs.readFileSync(retiredFile, "utf8")) as {
			modules: Record<string, Record<string, string>>;
		};
		const modules = retired.modules["@bastani/atomic"]!;
		assert.ok(
			"dist/cli/storage-search-session.js" in modules,
			"0.10.3 imports this module on demand, and it is retired",
		);
		modules["cli/dist/storage-search-session.js"] = modules["dist/cli/storage-search-session.js"]!;
		delete modules["dist/cli/storage-search-session.js"];
		fs.writeFileSync(retiredFile, JSON.stringify(retired));
		const misnamedSplit = spawnSync(process.execPath, [join(misnamed, "scripts", "split-dist.mjs")], {
			encoding: "utf8",
		});
		assert.notEqual(misnamedSplit.status, 0);
		assert.match(
			misnamedSplit.stderr,
			/split-dist: \S+ imports dist\/cli\/storage-search-session\.js on demand, and no module of this package compiles to it; keep a module at that path or declare dist\/cli\/storage-search-session\.js in in-place-update\/retired\.json/,
		);
	},
	LAYOUT_TIMEOUT_MS,
);

test(
	"repeated fresh splits of the same compiled package write identical bytes and Node ESM CJS interop",
	() => {
		const { nodeModules } = installedLayout();
		const root = dirname(nodeModules);
		const template = join(root, "determinism-template");
		compiledPackage(template);
		const linkType = process.platform === "win32" ? "junction" : "dir";
		const digestDist = (build: string) => {
			const distRoot = join(build, "dist");
			return Object.fromEntries(
				fs
					.readdirSync(distRoot, { recursive: true })
					.map((file) => String(file))
					.filter((file) => fs.statSync(join(distRoot, file)).isFile())
					.sort()
					.map((file) => [
						file,
						createHash("sha256")
							.update(fs.readFileSync(join(distRoot, file)))
							.digest("hex"),
					]),
			);
		};

		let expected: Record<string, string> | undefined;
		for (let run = 0; run < 5; run++) {
			const build = join(root, `determinism-fresh-${run}`);
			fs.mkdirSync(build, { recursive: true });
			fs.copyFileSync(join(template, "package.json"), join(build, "package.json"));
			copyTree(join(template, "scripts"), join(build, "scripts"));
			copyTree(join(template, "in-place-update"), join(build, "in-place-update"));
			fs.symlinkSync(join(packageDir, "src"), join(build, "src"), linkType);
			copyTree(
				join(template, "dist"),
				join(build, "dist"),
				(source) => !source.endsWith(".d.ts") && !source.endsWith(".d.ts.map"),
			);
			const result = spawnSync(process.execPath, [join(build, "scripts", "split-dist.mjs")], { encoding: "utf8" });
			assert.equal(result.status, 0, result.stderr);

			const digests = digestDist(build);
			if (expected === undefined) expected = digests;
			else assert.deepEqual(digests, expected, `fresh split run ${run} differed from run 0`);

			// Every __toESM(require_...) call in the ESM package output must carry the Node ESM interop flag (, 1).
			let sawUndici = false;
			for (const rel of Object.keys(digests)) {
				if (!rel.endsWith(".js")) continue;
				const content = fs.readFileSync(join(build, "dist", rel), "utf8");
				for (const match of content.matchAll(/\b__toESM\(/g)) {
					const start = match.index!;
					let depth = 0;
					let end = -1;
					for (let i = start + "__toESM".length; i < content.length; i++) {
						if (content[i] === "(") depth++;
						else if (content[i] === ")") {
							depth--;
							if (depth === 0) {
								end = i + 1;
								break;
							}
						}
					}
					assert.ok(end > start, `run ${run} ${rel}: unterminated __toESM call at offset ${start}`);
					const call = content.slice(start, end);
					if (!call.includes("require_")) continue;
					assert.match(call, /,\s*1\)$/, `run ${run} ${rel}: missing Node ESM interop flag (, 1) in ${call}`);
					if (call.includes("require_undici()")) sawUndici = true;
				}
			}
			assert.equal(sawUndici, true, `run ${run}: expected __toESM(require_undici(), 1) in split output`);
		}
	},
	3 * LAYOUT_TIMEOUT_MS,
);
