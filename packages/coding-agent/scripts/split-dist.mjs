/**
 * Bundles the package's compiled module graph into a few files, run after `tsc` and before the assets are copied.
 *
 * Starting Atomic loads about a thousand of this package's modules, and Node pays a fixed cost for each file and each
 * import it resolves: on Windows several times what it pays on Linux. This build keeps every public entry at its path
 * and moves the code the entries share into `dist/_shared/`, so each module is still evaluated once per process, by
 * whichever entry loads it first: the CLI, the SDK (`@bastani/atomic`, `/rpc-entry`), an extension, or the extension
 * loader's aliases, which name those same entries. Other packages, TypeBox and Atomic's forked packages among them,
 * stay external and keep their own files and identities, but for the few dependencies in `INLINED_PACKAGES`, whose
 * code goes into the shared files too (their licenses go into `dist/THIRD_PARTY_NOTICES.md`).
 *
 * `@bastani/atomic/storage` and `/storage/testing`, whose classes the SDK entry exports too, keep the modules they load
 * as compiled files at their own paths; bundled code imports those by their paths. A process that loaded them from
 * an install later replaced in place therefore keeps one of each of their classes, whatever the release regrouped. The
 * modules they import only when they run become entries of their own, so that import reaches the bundled instance.
 *
 * Each bundled module keeps its own `import.meta.url`: the URL of its compiled file, from the file holding it, so it
 * finds its assets, siblings and workers as before, wherever the package is installed.
 * Dynamic imports become shared files loaded when they run, so what loaded lazily still does. The compiled file of each
 * bundled module is removed from `dist`, so the package holds each module once; a later split that runs without a fresh
 * compile bundles it from the copy saved in the build state. The modules that run by path in a thread or process of
 * their own (the workers and the compile-cache helper) keep their compiled files, and so do the modules they import.
 *
 * Source maps chain to the TypeScript sources through the compiled files' maps.
 */
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	promises as fsp,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { transform } from "esbuild";
import { rolldown } from "rolldown";
import { codeStringLiteral } from "./code-string-literal.mjs";
import {
	assignStartupGroups,
	compatSharedFiles,
	computePrewarmBuildStamp,
	createSplitDistResolveId,
	groupName,
	PREWARM_BUILD_STAMP_MARK,
	sharedFileName,
	stampPrewarmBuildChunk,
} from "./split-dist-names.mjs";
import { parse } from "acorn";
import semver from "semver";
import {
	aliasSource,
	CALL_SITE_GUARD,
	callSiteGuardSource,
	codePath,
	GATE_FILE_MARK,
	GUARDED_SINCE,
	gatedFeature,
	gateSource,
	moduleOfPath,
	RELEASE_MODULE_STUB,
	releaseVersionModules,
	retiredGateSource,
} from "./in-place-update-gate.mjs";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const dist = join(packageDir, "dist");
const sourceDir = join(packageDir, "src");
const compiledFromSource = (path) =>
	!path.startsWith(`${SHARED_DIRECTORY}/`) && existsSync(join(sourceDir, path.replace(/\.js$/, ".ts")));
/**
 * Whether this package has module `path` (in `dist`). With the sources here, they decide: an earlier build of other
 * sources may have left a file in `dist`. A copy of the built package without its sources, as `npm pack` splits a copy
 * again, has only the files the build left and the split's saved copies to go by.
 */
const keptModule = (path) =>
	existsSync(sourceDir)
		? compiledFromSource(path)
		: existsSync(join(dist, path)) || existsSync(join(COMPILED_ENTRIES, path));
/** The entries that are bundled: the bin, `main.js` (which the CLI imports), and the SDK's other export paths. */
const BUNDLED_ENTRIES = ["cli", "main", "index", "rpc-entry"];
/**
 * Modules defining what the host and its extensions both hold (the context's model registry and session manager, the
 * context retirement effects, and the session stores' errors): bundled entries at their own paths, which every other module imports by that path,
 * so their own code stays in that one file across releases.
 */
const OWNER_ENTRIES = [
	"core/model-registry",
	"core/session-manager-core",
	"core/extensions/runner-context",
	"core/storage/session/errors",
];
/** The public entries whose modules stay compiled files at their own paths. */
const COMPILED_PUBLIC_ENTRIES = ["core/storage/index", "core/storage/testing"];
/**
 * Modules the compile-cache helper (`utils/compile-cache-warmup.ts`) loads by path besides `main` and `index`: entries
 * at their own paths, so the helper compiles the files a session loads.
 */
const PATH_LOADED_ENTRIES = [
	"core/http-dispatcher",
	"cli/settings-startup",
	"modes/interactive-engine/engine-prewarm",
	"modes/interactive/interactive-mode",
	"modes/rpc/rpc-mode",
];
/**
 * Modules that run from their compiled files in a thread or process of their own, each with the siblings it imports
 * by a computed path: the extension source transform worker, the image resize worker and the compile-cache helper.
 * They keep their compiled files, and so do the modules they import.
 */
const RUN_BY_PATH = {
	"core/extensions/ts-transform-worker": ["core/extensions/transform-graph", "core/extensions/ts-source-specifiers"],
	"utils/image-resize-worker": [],
	"utils/compile-cache-warmup": [],
};
/** Where shared code goes, below `dist`. */
export const SHARED_DIRECTORY = "_shared";
/**
 * Dependencies bundled into the shared files instead of loaded from `node_modules`: packages only this package's own
 * code imports by name (the extension loader hands none of them to extensions, and Atomic's other packages do not import
 * them), with no state another copy would need to share, that read no file beside their own. The build checks that what
 * each one's bundled code imports is bundled too, or is one of `INLINED_PACKAGE_EXTERNALS`. Kept out: `highlight.js`
 * (code that registers a language or plugin in the installed package changes what the SDK's `highlightCode` does) and
 * `chalk` (it reads the terminal's color support when it loads).
 */
export const INLINED_PACKAGES = [
	"@borewit/text-codec",
	"@isaacs/nonrecursive-glob-match",
	"@mixmark-io/domino",
	"@nodable/entities",
	"@tokenizer/inflate",
	"@xmldom/xmldom",
	"anynum",
	"balanced-match",
	"base64-js",
	"brace-expansion",
	"content-type",
	"core-util-is",
	"cross-spawn",
	"debug",
	"diff",
	"dingbat-to-unicode",
	"exifr",
	"fast-sha256",
	"fast-xml-builder",
	"fast-xml-parser",
	"file-type",
	"hosted-git-info",
	"ieee754",
	"ignore",
	"immediate",
	"inherits",
	"is-unsafe",
	"isarray",
	"isexe",
	"jszip",
	"lie",
	"lop",
	"lovely-mermaid",
	"lru-cache",
	"mammoth",
	"markit-ai",
	"media-typer",
	"minimatch",
	"ms",
	"music-metadata",
	"option",
	"pako",
	"path-expression-matcher",
	"path-key",
	"process-nextick-args",
	"readable-stream",
	"safe-buffer",
	"semver",
	"setimmediate",
	"shebang-command",
	"shebang-regex",
	"stream-chain",
	"stream-json",
	"string_decoder",
	"strnum",
	"strtok3",
	"token-types",
	"turndown",
	"turndown-plugin-gfm",
	"uint8array-extras",
	"underscore",
	"undici",
	"util-deprecate",
	"which",
	"win-guid",
	"xml-naming",
	"xmlbuilder",
	"yaml",
];
/**
 * Packages an inlined package may import that stay in `node_modules`: `mupdf` loads its WebAssembly file from beside its
 * own module (`@bastani/atomic` declares it at the version markit-ai requires), and `debug` only probes for the optional
 * `supports-color`, which no install has, so the probe fails as before.
 */
export const INLINED_PACKAGE_EXTERNALS = ["mupdf", "supports-color"];
/** Computed imports in inlined packages that never run in Atomic, by the file that makes them, and why. */
const UNFOLLOWED_INLINED_IMPORTS = {
	"node_modules/markit-ai/dist/plugins/api.js": "markit-ai loads plugins only for its own CLI; Atomic loads none",
};
/**
 * The license section of a package's README, for a package that ships its license there instead of in a file of its
 * own: from its heading to the next heading of the same or a higher level.
 */
function readmeLicense(directory, files) {
	const readme = files.find((file) => /^readme(\.|$)/i.test(file));
	if (readme === undefined) return undefined;
	const lines = readFileSync(join(directory, readme), "utf8").split(/\r?\n/);
	const start = lines.findIndex((line) => /^#{1,6}\s+licen[cs]e\b/i.test(line));
	if (start === -1) return undefined;
	const level = /^#+/.exec(lines[start] ?? "")?.[0].length ?? 1;
	const end = lines.findIndex((line, index) => index > start && (/^#+/.exec(line)?.[0].length ?? 7) <= level);
	const section = lines.slice(start + 1, end === -1 ? undefined : end).join("\n").trim();
	return section === "" ? undefined : section;
}
/** The terms of the licenses a bundled package declares without shipping their text, by SPDX identifier. */
const LICENSE_TERMS = {
	MIT: `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`,
	"BSD-2-Clause": `Redistribution and use in source and binary forms, with or without modification, are permitted provided that the
following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following
   disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following
   disclaimer in the documentation and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES,
INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY,
WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`,
};
/**
 * A package's license text when it ships none: the license section of its README, unless that only names the license
 * its manifest declares; else that license's terms with the manifest's author, or, for a license without terms here,
 * its name.
 */
function declaredLicense(directory, files, manifest) {
	const section = readmeLicense(directory, files);
	if (section !== undefined && section !== manifest.license) return section;
	const terms = LICENSE_TERMS[manifest.license];
	if (terms === undefined) return `License: ${manifest.license}`;
	const author = typeof manifest.author === "string" ? manifest.author : manifest.author?.name;
	const copyright = author ? `\n\nCopyright (c) ${author}` : "";
	return `${manifest.license} License (declared in its package.json; the package ships no license text)${copyright}\n\n${terms}`;
}
/** The package a bare specifier names: `name` of `name/sub` or `@scope/name` of `@scope/name/sub`. */
const packageOf = (specifier) => specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
/**
 * Marks a path below `dist` in the bundle: once the files are named, each marked path becomes the path from the file
 * holding it, so it names the same file wherever the package is installed. Bundled code imports a compiled module or an
 * owner entry through it, and reads a module's own URL as `new URL(<marked path>, import.meta.url)`.
 */
const DIST_PATH_MARK = "__atomic_dist__/";
const META_URL = "import.meta.url";
const META_URL_SYMBOL = "__atomicDistModuleUrl";

if (!existsSync(join(dist, "cli.js"))) throw new Error("split-dist: run tsc first; dist/cli.js is missing");

/**
 * What the last split wrote: the digest of each entry it bundled. An entry whose file still has that digest was not
 * compiled again since, and is bundled from the compiled copy saved before it was overwritten: the incremental build
 * compiles only what changed, and must still bundle what changed below an entry it left alone. Build state, kept
 * outside the package's files.
 */
const STATE_DIRECTORY = join(packageDir, "node_modules", ".cache", "atomic-split-dist");
const STATE_FILE = join(STATE_DIRECTORY, "state.json");
const ANALYSIS_CACHE_FILE = join(STATE_DIRECTORY, "module-analysis.json");
const ANALYSIS_CACHE_VERSION = 1;
/** The compiled entries, saved before the split overwrites them, and the compiled bundled modules it removed. */
const COMPILED_ENTRIES = join(STATE_DIRECTORY, "compiled");
const digest = (content) => createHash("sha256").update(content).digest("hex");
/** Reads `path` when present, or returns `undefined` if it does not exist. */
const readIfExists = (path, encoding) => {
	try {
		return readFileSync(path, encoding);
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
};
const readAnalysisCache = () => {
	const raw = readIfExists(ANALYSIS_CACHE_FILE, "utf8");
	if (raw === undefined) return { modules: new Map(), chunks: new Map() };
	try {
		const parsed = JSON.parse(raw);
		if (parsed?.version !== ANALYSIS_CACHE_VERSION || typeof parsed !== "object" || parsed === null)
			return { modules: new Map(), chunks: new Map() };
		const modules =
			typeof parsed.modules === "object" && parsed.modules !== null ? new Map(Object.entries(parsed.modules)) : new Map();
		const chunks =
			typeof parsed.chunks === "object" && parsed.chunks !== null ? new Map(Object.entries(parsed.chunks)) : new Map();
		return { modules, chunks };
	} catch {
		return { modules: new Map(), chunks: new Map() };
	}
};
const { modules: savedModuleAnalysis, chunks: savedChunkAnalysis } = readAnalysisCache();
const nextModuleAnalysis = new Map();
const nextChunkAnalysis = new Map();
const savedState = readIfExists(STATE_FILE, "utf8");
/** @type {{ entries: Record<string, string>, gateFiles?: Record<string, string>, gatedImporters?: Record<string, string> }} */
const state = savedState !== undefined ? JSON.parse(savedState) : { entries: {} };
// The files beside the gates an earlier split wrote (see `in-place-update-gate.mjs`) go first, each while it still holds
// what that split wrote: a stub can stand where the compiler writes a module this split bundles and removes.
for (const [path, written] of Object.entries(state.gateFiles ?? {})) {
	const file = join(dist, path);
	const current = readIfExists(file);
	if (current !== undefined && digest(current) === written) rmSync(file, { force: true });
}
// A compiled file whose imports of gated modules that split pointed at their code gets its compiled code back, unless
// the compiler wrote it again since.
for (const [path, written] of Object.entries(state.gatedImporters ?? {})) {
	const file = join(dist, path);
	const saved = join(STATE_DIRECTORY, "gated-importers", path);
	const current = readIfExists(file);
	const original = current !== undefined && digest(current) === written ? readIfExists(saved) : undefined;
	if (original !== undefined) writeFileSync(file, original);
}
/** Whether `dist/<entry>.js` is still what an earlier split wrote there, rather than compiled code. */
const writtenBySplit = (entry) => {
	const expected = state.entries[entry];
	if (expected === undefined) return false;
	const current = readIfExists(join(dist, `${entry}.js`));
	return current !== undefined && expected === digest(current);
};
/** Whether `source` is a split's output rather than compiled code: a file importing shared files, a gate or a stub. */
const splitOutput = (source) => source.includes(`/${SHARED_DIRECTORY}/`) || source.startsWith(GATE_FILE_MARK);
const createdDirs = new Set();
const mkdirOnce = (dir) => {
	if (createdDirs.has(dir)) return;
	mkdirSync(dir, { recursive: true });
	createdDirs.add(dir);
};
const pathKey = (path) => (process.platform === "win32" ? path.toLowerCase() : path);
/** Puts back `dist/<path>` and its map where an earlier split removed them (copied, never hardlinked). */
const restoreCompiled = (path) => {
	const saved = join(COMPILED_ENTRIES, path);
	if (existsSync(join(dist, path)) || !existsSync(saved)) return;
	mkdirOnce(dirname(join(dist, path)));
	for (const suffix of ["", ".map"])
		if (existsSync(`${saved}${suffix}`)) copyFileSync(`${saved}${suffix}`, join(dist, `${path}${suffix}`));
};
/**
 * Modules copied onto a separate inode strictly for the bundler's read-only pass on an incremental split (`.js` only,
 * leaving `.map` in `COMPILED_ENTRIES` where `load()` reads it). Because `COMPILED_ENTRIES` is never hardlinked, no
 * write in `dist/` can ever mutate the retained cache; every started copy is tracked before write and removed after
 * all in-flight copies drain if the split fails early.
 * @type {Map<string, string>}
 */
const restoredFromSaved = new Map();
const cleanupRestoredFromSaved = () => {
	for (const [key, path] of [...restoredFromSaved]) {
		try {
			rmSync(join(dist, path), { force: true });
			restoredFromSaved.delete(key);
		} catch {
			// Leave failed removals tracked; nothing else can safely assume the file is gone.
		}
	}
};
process.once("exit", cleanupRestoredFromSaved);
const restoreBundledForRolldown = async (path) => {
	const target = join(dist, path);
	if (existsSync(target)) return;
	const saved = join(COMPILED_ENTRIES, path);
	if (!existsSync(saved)) return;
	mkdirOnce(dirname(target));
	restoredFromSaved.set(pathKey(path), path);
	await fsp.copyFile(saved, target);
};
/** Runs `fn` over `items` with bounded concurrency, draining all in-flight work before rethrowing any failure. */
async function runPool(items, concurrency, fn) {
	if (items.length === 0) return;
	let next = 0;
	let firstError;
	const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (firstError === undefined && next < items.length) {
			const item = items[next++];
			try {
				await fn(item);
			} catch (error) {
				if (firstError === undefined) firstError = error;
				return;
			}
		}
	});
	await Promise.all(workers);
	if (firstError !== undefined) throw firstError;
}
/** Where the build state is, and why it may not describe `dist`, for the errors below. */
const stateWhere = () =>
	`packages/coding-agent/node_modules/.cache/atomic-split-dist${savedState === undefined ? ", which is gone, as after `npm ci`" : ""}`;
/** What fixes a `dist` the split cannot split again. */
const REBUILD =
	"Run `npm run build` from the repository root: it removes packages/coding-agent/dist and builds it from the sources.";
/** The error for `dist/<path>` holding an earlier split's output when the compiled code it came from is gone. */
const staleSplit = (path) =>
	new Error(
		`split-dist: dist/${path} holds an earlier split's output, not compiled code, and the build state (${stateWhere()}) has no compiled copy of it. Splitting it again would bundle that output instead of the package's code. ${REBUILD}`,
	);
const compiledSourceCache = new Map();
/** `dist/<path>` as compiled, also where an earlier split overwrote or removed it. */
const compiledSource = (path) => {
	const cached = compiledSourceCache.get(path);
	if (cached !== undefined) return cached;
	let source;
	const entry = path.replace(/\.js$/, "");
	if (!existsSync(join(dist, path))) {
		const saved = join(COMPILED_ENTRIES, path);
		if (!existsSync(saved))
			throw new Error(
				`split-dist: dist/${path} is missing, and the build state (${stateWhere()}) has no compiled copy of it. ${REBUILD}`,
			);
		source = readFileSync(saved, "utf8");
	} else if (!writtenBySplit(entry)) {
		source = readFileSync(join(dist, path), "utf8");
		if (splitOutput(source)) throw staleSplit(path);
	} else {
		const saved = join(COMPILED_ENTRIES, path);
		if (!existsSync(saved)) throw staleSplit(path);
		source = readFileSync(saved, "utf8");
	}
	compiledSourceCache.set(path, source);
	return source;
};

/**
 * The modules the compiled public entries load, by static imports (they stay compiled files), and the modules those
 * import dynamically outside that set (bundled entries of their own, so a dynamic import there reaches the bundle).
 */
const compiledModules = new Set();
const lateImports = new Set();
/** Every import of a compiled module, static or dynamic, by its path in `dist`. */
const compiledImports = [];
const relativeImport = (from, specifier) => posix.normalize(posix.join(posix.dirname(from), specifier));
/** The modules of this package that compiled module `path` imports: statically, and dynamically by a literal path. */
const importsOf = (path, source) => {
	const imports = { static: [], dynamic: [] };
	for (const match of source.matchAll(/^(?:import|export)\b[^;]*?\bfrom\s*"(\.{1,2}\/[^"]+)"|^import\s*"(\.{1,2}\/[^"]+)"/gm))
		imports.static.push(relativeImport(path, match[1] ?? match[2]));
	for (const match of source.matchAll(/\bimport\(\s*([^)]*?)\s*\)/g)) {
		const literal = /^"(\.{1,2}\/[^"]+)"$/.exec(match[1]);
		if (literal !== null) imports.dynamic.push(relativeImport(path, literal[1]));
		else if (/^["'`]\.{1,2}\//.test(match[1]) || /^`/.test(match[1]))
			throw new Error(`split-dist: ${path} imports a computed path of this package: import(${match[1]})`);
	}
	return imports;
};
const visitCompiled = (path) => {
	if (compiledModules.has(path)) return;
	compiledModules.add(path);
	restoreCompiled(path);
	const imports = importsOf(path, compiledSource(path));
	for (const target of imports.static) {
		compiledImports.push({ from: path, target });
		visitCompiled(target);
	}
	for (const target of imports.dynamic) {
		compiledImports.push({ from: path, target });
		lateImports.add(target);
	}
};
for (const entry of COMPILED_PUBLIC_ENTRIES) visitCompiled(`${entry}.js`);
// The timer implementation is embedded from its workspace, not an npm dependency or public entry.
visitCompiled("__atomic_timers/index.js");
/** The modules that run by path in a thread or process of their own, and the modules they import. */
const threadModules = new Set();
const visitThread = (path) => {
	if (threadModules.has(path)) return;
	threadModules.add(path);
	restoreCompiled(path);
	const imports = importsOf(path, compiledSource(path));
	for (const target of [...imports.static, ...imports.dynamic]) visitThread(target);
};
for (const [root, siblings] of Object.entries(RUN_BY_PATH)) for (const path of [root, ...siblings]) visitThread(`${path}.js`);
/**
 * The modules the bundled code imports dynamically by a literal path. Each is an entry at its own path: a process of an
 * earlier version, still running from an install updated in place, imports such a module by that path when it first
 * needs it, and finds it there, as it found the compiled file before.
 */
const lazyTargets = new Set();
const bundledVisited = new Set();
const visitBundled = (path) => {
	if (bundledVisited.has(path) || compiledModules.has(path)) return;
	bundledVisited.add(path);
	const imports = importsOf(path, compiledSource(path));
	for (const target of imports.static) visitBundled(target);
	for (const target of imports.dynamic) {
		lazyTargets.add(target);
		visitBundled(target);
	}
};
for (const entry of [...BUNDLED_ENTRIES, ...OWNER_ENTRIES, ...lateImports]) visitBundled(entry.endsWith(".js") ? entry : `${entry}.js`);
/**
 * The modules an earlier release imports on demand by their paths, as each release's record holds them
 * (`in-place-update/<version>.json`, see `scripts/in-place-update-exports.mjs`). A process of that release, still running
 * from an install updated in place, imports each by that path when it first needs it, so each stays an entry at its
 * path, also once this package imports it statically or not at all. A shared file is left out: its name says what it
 * exports, and the release check reports one this build no longer writes.
 */
const RELEASE_RECORDS = join(packageDir, "in-place-update");
if (!existsSync(RELEASE_RECORDS))
	throw new Error(
		`split-dist: ${RELEASE_RECORDS} is missing; the split keeps the modules the releases recorded there import on demand`,
	);
const releasedLazyTargets = new Set();
/** The shared files a recorded release imports on demand, with the names it exported: see `compatSharedFiles`. */
const releasedSharedTargets = [];
const releaseRecords = readdirSync(RELEASE_RECORDS)
	.filter((name) => /^\d.*\.json$/.test(name))
	.map((file) => JSON.parse(readFileSync(join(RELEASE_RECORDS, file), "utf8")));
/**
 * The modules a release before {@link GUARDED_SINCE} imports on demand: a process of such a release meets a gate there.
 * A release since guards its own imports at the call site, and needs only the path to stay.
 */
const unguardedTargets = new Set();
/**
 * The paths a release imports on demand that name a module by another path (`<module>.impl.js` of 0.10.4,
 * `<module>.code.js` since 0.10.5), with whether a release before {@link GUARDED_SINCE} imports it.
 * @type {Map<string, { module: string, unguarded: boolean }>}
 */
const releasedAliases = new Map();
/**
 * Modules explicitly retired across breaking releases (`in-place-update/retired.json`). Pre-`GUARDED_SINCE`
 * unguarded releases receive restart-only gates at their retired lazy paths; guarded releases (>= `GUARDED_SINCE`)
 * self-guard at call sites and receive no files.
 */
const retiredFile = join(RELEASE_RECORDS, "retired.json");
const retiredAtomicModules = new Set(
	Object.keys(
		(existsSync(retiredFile) ? JSON.parse(readFileSync(retiredFile, "utf8")).modules?.["@bastani/atomic"] : undefined) ??
			{},
	).map((path) => path.replace(/^dist\//, "")),
);
/** Pre-`GUARDED_SINCE` unguarded paths an earlier release imported on demand whose source module was retired. */
const retiredLazyTargets = new Map();
for (const record of releaseRecords) {
	const atomic = record.packages["@bastani/atomic"];
	const unguarded = semver.lt(record.version, GUARDED_SINCE);
	for (const key of Object.keys(atomic?.lazy ?? {})) {
		const prefix = "@bastani/atomic:dist/";
		if (!key.startsWith(prefix)) continue;
		const recorded = key.slice(prefix.length);
		if (recorded.startsWith(`${SHARED_DIRECTORY}/`)) {
			releasedSharedTargets.push({ version: record.version, path: recorded, names: atomic.files?.[`dist/${recorded}`] ?? [] });
			continue;
		}
		const path = compiledFromSource(recorded) ? recorded : moduleOfPath(recorded);
		if (!keptModule(path)) {
			if (!retiredAtomicModules.has(path) && !retiredAtomicModules.has(recorded))
				throw new Error(
					`split-dist: ${record.version} imports dist/${recorded} on demand, and no module of this package compiles to ${path === recorded ? "it" : `dist/${path}`}; keep a module at that path or declare dist/${path} in in-place-update/retired.json`,
				);
			if (unguarded) {
				const names = retiredLazyTargets.get(recorded) ?? new Set();
				for (const exported of atomic.files?.[`dist/${recorded}`] ?? []) names.add(exported);
				retiredLazyTargets.set(recorded, names);
			}
			continue;
		}
		if (path !== recorded)
			releasedAliases.set(recorded, { module: path, unguarded: unguarded || releasedAliases.get(recorded)?.unguarded === true });
		releasedLazyTargets.add(path);
		if (unguarded) unguardedTargets.add(path);
		visitBundled(path);
	}
}
const SPLIT_ENTRIES = [
	...new Set([
		...BUNDLED_ENTRIES,
		...OWNER_ENTRIES,
		...PATH_LOADED_ENTRIES,
		...[...lateImports, ...lazyTargets, ...releasedLazyTargets]
			.filter((path) => !compiledModules.has(path) && !threadModules.has(path))
			.map((path) => path.replace(/\.js$/, "")),
	]),
];
if (SPLIT_ENTRIES.some((entry) => compiledModules.has(`${entry}.js`)))
	throw new Error("split-dist: a bundled entry is also loaded by a compiled public entry");

// A file an earlier split wrote that is no entry now gets its compiled code back.
for (const entry of Object.keys(state.entries)) {
	if (SPLIT_ENTRIES.includes(entry) || !writtenBySplit(entry)) continue;
	const path = `${entry}.js`;
	for (const suffix of ["", ".map"]) {
		const saved = join(COMPILED_ENTRIES, `${path}${suffix}`);
		if (existsSync(saved)) writeFileSync(join(dist, `${path}${suffix}`), readFileSync(saved));
	}
}

/** Each bundled entry's compiled code and map file path, by its path in `dist`. */
const compiledEntries = new Map();
for (const entry of SPLIT_ENTRIES) {
	restoreCompiled(`${entry}.js`);
	const file = join(dist, `${entry}.js`);
	const saved = join(COMPILED_ENTRIES, `${entry}.js`);
	if (!writtenBySplit(entry)) {
		const compiled = readFileSync(file);
		if (splitOutput(compiled.toString("utf8"))) throw staleSplit(`${entry}.js`);
		mkdirSync(dirname(saved), { recursive: true });
		writeFileSync(saved, compiled);
		if (existsSync(`${file}.map`)) writeFileSync(`${saved}.map`, readFileSync(`${file}.map`));
		else rmSync(`${saved}.map`, { force: true });
	} else if (!existsSync(saved)) {
		throw staleSplit(`${entry}.js`);
	}
	compiledEntries.set(file, { code: readFileSync(saved, "utf8"), mapFile: `${saved}.map` });
}

/** `source` with the source map in `mapFile`, if there is one, inlined in place of its `sourceMappingURL` comment. */
function inlineSourceMap(source, mapFile) {
	if (!existsSync(mapFile)) return source;
	return source.replace(
		/\/\/# sourceMappingURL=[^\r\n]*\s*$/,
		`//# sourceMappingURL=data:application/json;base64,${readFileSync(mapFile).toString("base64")}\n`,
	);
}

const owners = new Set(OWNER_ENTRIES.map((entry) => `${entry}.js`));
const ownerEntryIds = OWNER_ENTRIES.map((entry) => join(dist, `${entry}.js`));
// Keep `cli.js` (parsed by write-startup-files/stages), `rpc-entry.js` (executable shebang), and `OWNER_ENTRIES`
// (external singletons whose code stays in their own files across releases) as direct inline entries. Every other
// `SPLIT_ENTRIES` entry is loaded through a 1-line virtual facade (`\0entry:<entry>`) so Rolldown places the module
// itself into its shared group and never merges shared chunks into an entry path or adds synthetic exports to it.
const directEntryNames = new Set(["cli", "rpc-entry", ...OWNER_ENTRIES]);
const VIRTUAL_ENTRY_PREFIX = "\0atomic-entry:";
const VIRTUAL_COMPAT_PREFIX = "\0atomic-compat:";
/** The entry that keeps the names of recorded releases' shared files exported, and its file, which is not written. */
const VIRTUAL_KEEP = "\0atomic-keep";
const KEEP_FILE = `${SHARED_DIRECTORY}/keep.js`;
const virtualEntryTargets = new Set(SPLIT_ENTRIES.filter((entry) => !directEntryNames.has(entry)).map((entry) => `${entry}.js`));
const entryFilesByName = Object.fromEntries(
	SPLIT_ENTRIES.map((entry) => [
		entry,
		directEntryNames.has(entry) ? join(dist, `${entry}.js`) : `${VIRTUAL_ENTRY_PREFIX}${entry}`,
	]),
);
const inlineEntryIds = new Set([...directEntryNames].map((entry) => join(dist, `${entry}.js`)));
const toPosix = (value) => value.split(sep).join("/");
const normalizeId = (id) => (id.startsWith("\0") ? id : id.split("?")[0]);
const relFromPackage = (id) => {
	const rel = toPosix(relative(packageDir, id));
	const nm = rel.lastIndexOf("node_modules/");
	return nm === -1 ? rel : rel.slice(nm);
};
const isInDist = (id) => id.startsWith(dist + sep);

/** @type {Map<string, string>} */
let groups = new Map();
/** @type {Array<{ text: string, location?: { file?: string } }>} */
const bundleWarnings = [];
/** @type {Map<string, Set<string>>} */
const nodeModulesExternalImports = new Map();
/** @type {Set<string>} */
const allBundledIds = new Set();
/** @type {Set<string>} */
const emittedDynamicNodeModules = new Set();
const releasedSharedStems = new Set(
	releasedSharedTargets
		.map(({ path }) => new RegExp(`^${SHARED_DIRECTORY}/([^/]+)-[A-Z2-7]{8}\\.js$`).exec(path)?.[1])
		.filter((stem) => stem !== undefined),
);

// The bundler reads each module from its file in `dist`, as after a full compile: a module an earlier split removed,
// which tsc did not emit again, goes back there as a separate-inode copy from the copy that split kept. The bundler
// takes a module's package type from its file, so a module it read only from the kept copy came out with other interop
// code than a full build gives it, such as `__toESM(require_ignore())` for `__toESM(require_ignore(), 1)`.
const toRestoreForBundler = [...bundledVisited].filter((path) => !compiledModules.has(path) && !threadModules.has(path));
try {
	await runPool(toRestoreForBundler, 32, restoreBundledForRolldown);
} catch (error) {
	cleanupRestoredFromSaved();
	throw error;
}

const relativeJsPath = /^\.{1,2}\/[^"'`\r\n]*\.js$/;
/** Whether `node` (`import.meta`) is accessed strictly as the static `url` property (`.url`, `["url"]`, or ``[`url`]``). */
const isMetaUrlMember = (node, parent) => {
	if (parent?.type !== "MemberExpression" || parent.object !== node) return false;
	if (!parent.computed) return parent.property?.type === "Identifier" && parent.property.name === "url";
	if (parent.property?.type === "Literal") return parent.property.value === "url";
	if (parent.property?.type === "TemplateLiteral" && parent.property.expressions.length === 0)
		return parent.property.quasis[0]?.value?.cooked === "url";
	return false;
};
const isValidModuleAnalysis = (entry, hash) =>
	entry !== undefined &&
	entry !== null &&
	entry.hash === hash &&
	Array.isArray(entry.declaredExports) &&
	entry.declaredExports.every((name) => typeof name === "string") &&
	(entry.importMeta === "none" || entry.importMeta === "url-only" || entry.importMeta === "other") &&
	Array.isArray(entry.relativeLiterals) &&
	entry.relativeLiterals.every((lit) => typeof lit === "string") &&
	typeof entry.computesPackagePath === "boolean";
/**
 * Parses compiled module `source` once into its pure structural facts (`declaredExports`, `importMeta`,
 * `relativeLiterals`, `computesPackagePath`), reusing the content-hash-keyed cache across unchanged splits.
 */
const analyzeModule = (path, source) => {
	const inRun = nextModuleAnalysis.get(path);
	if (inRun !== undefined && inRun._source === source) return inRun;
	const hash = digest(source);
	const cached = savedModuleAnalysis.get(path);
	if (isValidModuleAnalysis(cached, hash)) {
		const entry = { ...cached, _source: source };
		nextModuleAnalysis.set(path, entry);
		return entry;
	}
	let program;
	try {
		program = parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
	} catch (error) {
		throw new Error(`split-dist: cannot parse dist/${path}: ${error.message}`);
	}
	const imported = new Set(
		program.body.flatMap((node) =>
			node.type === "ImportDeclaration" ? node.specifiers.map(({ local }) => local.name) : [],
		),
	);
	const declared = [];
	for (const node of program.body) {
		if (node.type !== "ExportNamedDeclaration" || node.source) continue;
		for (const { local, exported } of node.specifiers) {
			if (imported.has(local.name)) continue;
			declared.push(exported.type === "Identifier" ? exported.name : String(exported.value));
		}
		if (node.declaration?.type === "VariableDeclaration") {
			for (const { id } of node.declaration.declarations) if (id.type === "Identifier") declared.push(id.name);
		} else if (node.declaration?.id) declared.push(node.declaration.id.name);
	}
	let hasMetaUrl = false;
	let hasMetaOther = false;
	const relativeLiterals = [];
	let computesPackagePath = false;
	const visit = (node, parent) => {
		if (node === null || typeof node !== "object") return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child, parent);
			return;
		}
		if (node.type === "MetaProperty" && node.meta?.name === "import" && node.property?.name === "meta") {
			if (isMetaUrlMember(node, parent)) hasMetaUrl = true;
			else hasMetaOther = true;
			return;
		}
		if (node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration") return;
		if (node.type === "ExportNamedDeclaration") {
			if (node.declaration) visit(node.declaration, node);
			return;
		}
		if (node.type === "ImportExpression") {
			if (node.source.type === "Literal" && typeof node.source.value === "string") {
				if (node.options) visit(node.options, node);
				return;
			}
			if (node.source.type === "TemplateLiteral") computesPackagePath = true;
		}
		if (
			node.type === "NewExpression" &&
			node.callee.type === "Identifier" &&
			node.callee.name === "URL" &&
			node.arguments[0]?.type === "TemplateLiteral" &&
			(/^\.{1,2}\//.test(node.arguments[0].quasis[0]?.value?.raw ?? "") ||
				/^\.{1,2}\//.test(node.arguments[0].quasis[0]?.value?.cooked ?? ""))
		) {
			computesPackagePath = true;
		}
		if (node.type === "Literal" && typeof node.value === "string") {
			if (relativeJsPath.test(node.value)) relativeLiterals.push(node.value);
			return;
		}
		if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
			const cooked = node.quasis[0]?.value?.cooked;
			if (typeof cooked === "string" && relativeJsPath.test(cooked)) relativeLiterals.push(cooked);
			return;
		}
		for (const key in node) {
			if (key === "loc" || key === "start" || key === "end") continue;
			const value = node[key];
			if (value !== null && typeof value === "object") visit(value, node);
		}
	};
	visit(program, null);
	const entry = {
		hash,
		declaredExports: declared,
		importMeta: hasMetaOther ? "other" : hasMetaUrl ? "url-only" : "none",
		relativeLiterals,
		computesPackagePath,
		_source: source,
	};
	nextModuleAnalysis.set(path, entry);
	return entry;
};

/**
 * The names the shared files of recorded releases exported, by the bundled module of this package that declares each.
 * A shared file exports a name only while another file of the build imports it, so once this package stops using such a
 * name, no file of this build would export it, and that release's import of its file would fail (`compatSharedFiles`).
 * The keep entry imports each name from its module, so the file holding that module still exports it; the entry's own
 * file is not written. A name that no bundled module or more than one declares is left as the files export it.
 * @type {Map<string, Set<string>>} module path in `dist` -> names
 */
const keptNames = new Map();
{
	const wanted = new Set(releasedSharedTargets.flatMap(({ names }) => names).filter((name) => name !== "default"));
	const mentionsWanted = new RegExp([...wanted].map((name) => name.replaceAll("$", "\\$")).join("|") || "(?!)");
	/** @type {Map<string, string[]>} name -> the bundled modules that declare it */
	const declaring = new Map();
	for (const path of bundledVisited) {
		if (owners.has(path)) continue;
		const source = compiledSource(path);
		if (!mentionsWanted.test(source)) continue;
		for (const name of new Set(analyzeModule(path, source).declaredExports))
			if (wanted.has(name)) declaring.set(name, [...(declaring.get(name) ?? []), path]);
	}
	for (const [name, [module, ...others]] of declaring)
		if (others.length === 0) keptNames.set(module, (keptNames.get(module) ?? new Set()).add(name));
}

const bundle = await rolldown({
	cwd: packageDir,
	input: entryFilesByName,
	platform: "node",
	treeshake: { moduleSideEffects: true },
	preserveEntrySignatures: "allow-extension",
	onLog(level, log) {
		if (log.code === "CIRCULAR_DEPENDENCY" || log.code === "INEFFECTIVE_DYNAMIC_IMPORT") return;
		if (level === "warn") {
			bundleWarnings.push({
				text: log.message ?? String(log),
				location: { file: log.id ? relFromPackage(normalizeId(log.id)) : undefined },
			});
		}
	},
	plugins: [
		{
			name: "dist-module-url",
			buildStart() {
				if (keptNames.size > 0)
					this.emitFile({ type: "chunk", id: VIRTUAL_KEEP, fileName: KEEP_FILE, preserveSignature: "strict" });
				// Emit a Rolldown facade chunk for any bundled `threadModules` module (such as
				// `utils/compile-cache-warmup-host.js`) that a recorded earlier release imports on demand from
				// `dist/_shared/`. Keeping its code in its startup group (`p0-cli`) and emitting a facade ensures
				// the compat file shares the exact same bundled module singleton without adding a file open at startup.
				for (const path of threadModules) {
					const stem = path.slice(path.lastIndexOf("/") + 1).replace(/\.js$/, "");
					if (!releasedSharedStems.has(stem)) continue;
					const full = join(dist, path);
					if (existsSync(full) || existsSync(join(COMPILED_ENTRIES, path))) {
						this.emitFile({
							type: "chunk",
							id: `${VIRTUAL_COMPAT_PREFIX}${path}`,
							name: stem,
							preserveSignature: "allow-extension",
						});
					}
				}
			},
			resolveId: createSplitDistResolveId({
				packageDir,
				dist,
				compiledEntriesDir: COMPILED_ENTRIES,
				virtualEntryPrefix: VIRTUAL_ENTRY_PREFIX,
				virtualCompatPrefix: VIRTUAL_COMPAT_PREFIX,
				virtualKeep: VIRTUAL_KEEP,
				distPathMark: DIST_PATH_MARK,
				compiledModules,
				owners,
				virtualEntryTargets,
				inlinedPackages: INLINED_PACKAGES,
				emittedDynamicNodeModules,
				nodeModulesExternalImports,
			}),
			async load(rawId) {
				if (rawId.startsWith(VIRTUAL_ENTRY_PREFIX)) {
					const entry = rawId.slice(VIRTUAL_ENTRY_PREFIX.length);
					const target = join(dist, `${entry}.js`);
					const code = compiledEntries.get(target)?.code ?? "";
					const hasDefault = /^export\s+(?:default\b|\{[^}]*\bas\s+default\b)/m.test(code);
					const spec = codeStringLiteral(target);
					// Preserve stage 0/1 lazy undici preloading: `http-dispatcher.ts` imports `@bastani/atomic-ai`
					// (1.7 MB) ahead of `undici` in source order, and Rolldown 1.3+ preserves external import order.
					// Importing `undici` first on the entry facade ensures `startup-stages` loads the lazy
					// `http-undici` wrapper chunk and yields to the early editor before either `@bastani/atomic-ai`
					// or `require_undici()` executes.
					const preload = entry === "core/http-dispatcher" ? `import "undici";\n` : "";
					return {
						code: hasDefault
							? `${preload}export * from ${spec};\nexport { default } from ${spec};\n`
							: `${preload}export * from ${spec};\n`,
						map: null,
					};
				}
				if (rawId === VIRTUAL_KEEP) {
					const code = [...keptNames]
						.map(([module, names]) => {
							const from = codeStringLiteral(join(dist, module));
							return `export { ${[...names].sort().join(", ")} } from ${from};\n`;
						})
						.join("");
					return { code, map: null };
				}
				if (rawId.startsWith(VIRTUAL_COMPAT_PREFIX)) {
					const path = rawId.slice(VIRTUAL_COMPAT_PREFIX.length);
					const target = join(dist, path);
					const code = compiledSource(path);
					const hasDefault = /^export\s+(?:default\b|\{[^}]*\bas\s+default\b)/m.test(code);
					const spec = codeStringLiteral(target);
					return {
						code: hasDefault
							? `export * from ${spec};\nexport { default } from ${spec};\n`
							: `export * from ${spec};\n`,
						map: null,
					};
				}
				const id = normalizeId(rawId);
				if (/[\\/]node_modules[\\/]undici[\\/]index\.js$/.test(id)) {
					// undici/index.js checks `typeof __filename !== "undefined"` to decide whether to append
					// caller frames to failed fetch errors via `appendFetchStackTrace`; in an ESM chunk
					// `__filename` is undefined unless defined here, which otherwise strips all caller frames.
					return {
						code: `'use strict';\nconst __filename = "node_modules/undici/index.js";\n${readFileSync(id, "utf8")}`,
						map: null,
					};
				}
				if (!isInDist(id) || !id.endsWith(".js")) return null;
				const relPath = toPosix(relative(dist, id));
				const entry = compiledEntries.get(id);
				let code;
				let mapFile;
				if (entry !== undefined) {
					code = entry.code;
					mapFile = entry.mapFile;
				} else if (existsSync(id)) {
					code = readFileSync(id, "utf8");
					const restoredPath = restoredFromSaved.get(pathKey(relPath));
					mapFile = restoredPath !== undefined ? join(COMPILED_ENTRIES, `${restoredPath}.map`) : `${id}.map`;
				} else {
					const saved = join(COMPILED_ENTRIES, relPath);
					if (!existsSync(saved)) return null;
					code = readFileSync(saved, "utf8");
					mapFile = `${saved}.map`;
				}
				if (!code.includes("meta")) {
					return { code, map: existsSync(mapFile) ? JSON.parse(readFileSync(mapFile, "utf8")) : null };
				}
				// AST-aware: a mention in a comment or string is not a use. Any meta property but `url` stops the build.
				const metaKind = analyzeModule(relPath, code).importMeta;
				if (metaKind === "other") {
					throw new Error(`split-dist: ${relPath} uses import.meta beyond import.meta.url`);
				}
				if (metaKind === "none") {
					return { code, map: existsSync(mapFile) ? JSON.parse(readFileSync(mapFile, "utf8")) : null };
				}
				const withMap = inlineSourceMap(code, mapFile);
				const url = relative(dist, id).split(sep).map(encodeURIComponent).join("/");
				const transformed = await transform(withMap, {
					loader: "js",
					format: "esm",
					target: "esnext",
					sourcefile: id,
					define: { [META_URL]: META_URL_SYMBOL },
					sourcemap: "external",
					banner: `const ${META_URL_SYMBOL} = new URL(${codeStringLiteral(`${DIST_PATH_MARK}${url}`)}, import.meta.url).href;`,
				});
				return { code: transformed.code, map: JSON.parse(transformed.map) };
			},
			buildEnd() {
				const moduleIds = [...this.getModuleIds()].map(normalizeId).filter((id) => !id.startsWith("\0"));
				for (const id of moduleIds) allBundledIds.add(id);
				const staticDepsOf = (id) => {
					const info = this.getModuleInfo(id);
					if (!info) return [];
					const deps = [];
					for (const rawDep of info.importedIds) {
						const dep = normalizeId(rawDep);
						if (dep.startsWith("\0")) continue;
						if (dep.startsWith(DIST_PATH_MARK)) {
							const target = dep.slice(DIST_PATH_MARK.length);
							if (owners.has(target)) deps.push(join(dist, target));
							continue;
						}
						deps.push(dep);
					}
					return deps;
				};
				const entryIfPresent = (names) =>
					names.filter((name) => SPLIT_ENTRIES.includes(name)).map((name) => join(dist, `${name}.js`));
				groups = assignStartupGroups(
					moduleIds,
					inlineEntryIds,
					ownerEntryIds,
					{
						cli: entryIfPresent(["cli"]),
						prewarm: entryIfPresent(["modes/interactive-engine/engine-prewarm"]),
						elig: entryIfPresent(["modes/interactive/startup-shell-eligibility"]),
						shell: entryIfPresent(["modes/interactive/startup-shell"]),
						stages: entryIfPresent(["utils/startup-stages"]),
						http: entryIfPresent(["core/http-dispatcher"]),
						settingsStartup: entryIfPresent(["cli/settings-startup"]),
						main: entryIfPresent(["main"]),
						modeInteractive: entryIfPresent(["modes/interactive/interactive-mode"]),
						modeRpc: entryIfPresent(["modes/rpc/rpc-mode"]),
						sdk: entryIfPresent(["index", "rpc-entry"]),
					},
					staticDepsOf,
				);
			},
		},
	],
});

const formatSharedChunkFileName = (chunk) => {
	const realIds = chunk.moduleIds.map(normalizeId).filter((id) => !id.startsWith("\0"));
	const relInputs = Object.fromEntries(realIds.map((id) => [relFromPackage(id), {}]));
	let filename;
	if (realIds.length === 0) {
		// Synthetic runtime helper chunk (e.g. rolldown:runtime) or empty re-export facade: hash module id/facade
		// plus sorted exports so new helpers produce a fresh filename and never collide with an earlier release.
		const facade = chunk.facadeModuleId?.startsWith(VIRTUAL_COMPAT_PREFIX)
			? `dist/${chunk.facadeModuleId.slice(VIRTUAL_COMPAT_PREFIX.length)}`
			: chunk.facadeModuleId
				? relFromPackage(normalizeId(chunk.facadeModuleId))
				: undefined;
		const first = facade ? `entry:${facade}` : `runtime:${[...chunk.moduleIds].sort()[0] ?? chunk.name}`;
		const stem = chunk.name.replace(/[^a-zA-Z0-9.-]/g, "_");
		filename = `${stem}-${groupName(`${first}\0${[...chunk.exports].sort().join(",")}`)}.js`;
	} else {
		const groupNames = new Set(realIds.map((id) => groups.get(id)).filter((g) => g !== undefined));
		const stem = groupNames.size === 1 ? [...groupNames][0] : chunk.name.replace(/[^a-zA-Z0-9.-]/g, "_");
		const entryPoint = chunk.facadeModuleId ? relFromPackage(normalizeId(chunk.facadeModuleId)) : undefined;
		filename = sharedFileName(stem, { inputs: relInputs, exports: chunk.exports, entryPoint }, chunk.name);
	}
	return `${SHARED_DIRECTORY}/${filename}`;
};

const bundled = await bundle.generate({
	format: "esm",
	entryFileNames: (chunk) => (chunk.name in entryFilesByName ? "[name].js" : formatSharedChunkFileName(chunk)),
	chunkFileNames: formatSharedChunkFileName,
	keepNames: true,
	sourcemap: true,
	sourcemapExcludeSources: true,
	minifyInternalExports: false,
	codeSplitting: {
		groups: [
			{
				name: (id) => groups.get(normalizeId(id)) ?? null,
				debugName: "startup tiers",
				includeDependenciesRecursively: false,
			},
		],
	},
});
await bundle.close();
// The keep entry's file only makes the files holding the modules it imports export their names, and stays unwritten.
for (const item of bundled.output) {
	if (item.type !== "chunk") continue;
	const needed =
		item.fileName === KEEP_FILE
			? item.moduleIds.some((id) => id !== VIRTUAL_KEEP)
			: [...item.imports, ...item.dynamicImports].includes(KEEP_FILE);
	if (needed) throw new Error(`split-dist: ${KEEP_FILE} holds code another file needs, so it cannot be left out`);
}
const generated = {
	output: bundled.output.filter((item) => item.fileName !== KEEP_FILE && item.fileName !== `${KEEP_FILE}.map`),
};

// Each file is written whole before it takes its name. Shared files of earlier builds stay: a process started from
// them may still load one. A fresh build, as a release's, has none.
// On the main thread, a module is either compiled or bundled, never both: the compiled modules' code stays out of the
// bundle, and every module a compiled module imports is compiled too or an entry whose file the bundle writes.
const bundledModules = new Set(
	[...allBundledIds].filter(isInDist).map((id) => toPosix(relative(dist, id))),
);
for (const path of compiledModules)
	if (bundledModules.has(path)) throw new Error(`split-dist: ${path} is both a compiled file and bundled`);
for (const { from, target } of compiledImports) {
	if (compiledModules.has(target) || SPLIT_ENTRIES.includes(target.replace(/\.js$/, ""))) continue;
	throw new Error(`split-dist: compiled ${from} imports ${target}, whose code is also bundled`);
}

// The compiled files of the bundled modules go, but for the entries and the modules run by path. A module that names
// a file of this package by its path, other than in an import the bundle follows, must name one that stays, and only
// a module run by path may compute one.
const removedModules = [...bundledModules].filter(
	(path) => !SPLIT_ENTRIES.includes(path.replace(/\.js$/, "")) && !threadModules.has(path),
);
const removedSet = new Set(removedModules);
/** The files of this package that a module names by its path. */
const named = new Set();
for (const path of new Set([...bundledModules, ...compiledModules, ...threadModules])) {
	const source = compiledSource(path);
	// A module with no `.js`, no template backtick, and no backslash escape cannot decode a `.js` literal or compute a
	// template path under any JavaScript formatting; every other module uses the full Acorn AST analysis (cached by hash).
	if (!source.includes(".js") && !source.includes("`") && !source.includes("\\")) continue;
	const { relativeLiterals, computesPackagePath } = analyzeModule(path, source);
	const allowComputed = path.replace(/\.js$/, "") in RUN_BY_PATH;
	if (computesPackagePath && !allowComputed)
		throw new Error(`split-dist: ${path} computes the path of a file of this package; list it in RUN_BY_PATH`);
	for (const literal of relativeLiterals) {
		const target = relativeImport(path, literal);
		named.add(target);
		if (removedSet.has(target))
			throw new Error(`split-dist: ${path} names ${literal}, whose compiled file the split removes`);
	}
}

// The packages bundled in are the inlined ones, and each one's own dependencies are bundled too: a dependency left
// external would resolve from the shared file, not from the package that depends on it.
const inlined = new Map();
for (const rawId of allBundledIds) {
	const input = toPosix(rawId);
	const match = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input.replace(/.*\/node_modules\//, "node_modules/"));
	if (!match) continue;
	if (!INLINED_PACKAGES.includes(match[1])) throw new Error(`split-dist: ${input} is bundled, but ${match[1]} is not inlined`);
	inlined.set(
		match[1],
		rawId.slice(0, rawId.lastIndexOf(`${sep}node_modules${sep}${match[1].replace("/", sep)}${sep}`) + `${sep}node_modules${sep}${match[1].replace("/", sep)}`.length),
	);
}
// The bundle cannot follow an import or require of a computed name. In an inlined package that would run, it would
// resolve from the shared file at run time: only the ones known never to run are allowed.
for (const warning of bundleWarnings) {
	const file = warning.location?.file ?? "";
	if (!/(?:^|\/)node_modules\//.test(file) || !/will not be bundled|cannot be analyzed/i.test(warning.text)) continue;
	if (!Object.keys(UNFOLLOWED_INLINED_IMPORTS).some((suffix) => file.endsWith(suffix)))
		throw new Error(`split-dist: ${file}: ${warning.text}`);
}
// What an inlined package's bundled code imports is bundled too, or one of the few packages that stay external: an
// external import would resolve from the shared file, not from the package that made it. A dependency its bundled code
// never imports (markit-ai's command line's) does not count.
for (const [input, externals] of nodeModulesExternalImports) {
	for (const path of externals) {
		if (path.startsWith("<") || isBuiltin(path) || INLINED_PACKAGE_EXTERNALS.includes(packageOf(path))) continue;
		throw new Error(`split-dist: ${relFromPackage(input)} imports ${path}, which is neither inlined nor allowed to stay external`);
	}
}
const notices = [];
for (const [name, directory] of [...inlined].sort(([a], [b]) => (a < b ? -1 : 1))) {
	const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
	const files = readdirSync(directory);
	// LICENSE, LICENSE.md, LICENSE-MIT, COPYING and the like, else the README's license section.
	const licenseFile = files.find((file) => /^(licen[sc]e|copying)([.-]|$)/i.test(file));
	const noticeFile = files.find((file) => /^notice(\.|$)/i.test(file));
	const license = licenseFile
		? readFileSync(join(directory, licenseFile), "utf8").trim()
		: declaredLicense(directory, files, manifest);
	const notice = noticeFile ? `\n\n${readFileSync(join(directory, noticeFile), "utf8").trim()}` : "";
	notices.push(`## ${name} ${manifest.version}\n\n${license}${notice}\n`);
}

const prewarmBuildStamp = computePrewarmBuildStamp(generated.output);
let prewarmBuildStamped = false;

const outputFiles = [];
const emittedMaps = new Set(
	generated.output.filter((item) => item.type === "asset" && item.fileName.endsWith(".js.map")).map((item) => item.fileName),
);
for (const item of generated.output) {
	const path = join(dist, item.fileName);
	let contents = item.type === "chunk" ? item.code : item.source;
	if (item.type === "chunk" && typeof contents === "string") {
		const from = toPosix(relative(dist, dirname(path)));
		contents = contents.replace(new RegExp(`"${DIST_PATH_MARK}([^"]+)"`, "g"), (_, target) => {
			const local = posix.relative(from, target);
			return codeStringLiteral(local.startsWith(".") ? local : `./${local}`);
		});
		if (contents.includes(DIST_PATH_MARK)) {
			throw new Error(`split-dist: ${item.fileName} retained an unrewritten ${DIST_PATH_MARK} path`);
		}
		const stamped = stampPrewarmBuildChunk(contents, prewarmBuildStamp, { allowRestamp: true });
		contents = stamped.contents;
		if (stamped.stamped) prewarmBuildStamped = true;
		// Synthetic runtime chunks (e.g. rolldown:runtime) and thin virtual facade entries emit no source map; write an
		// empty valid v3 map beside every emitted `.js` chunk lacking one and link it with `sourceMappingURL` so
		// pre-split `tsc` maps for facade entries are overwritten instead of shipped stale in `dist/`.
		if (item.fileName.endsWith(".js") && !emittedMaps.has(`${item.fileName}.map`)) {
			const base = item.fileName.slice(item.fileName.lastIndexOf("/") + 1);
			if (!contents.includes("//# sourceMappingURL=")) {
				contents = `${contents.endsWith("\n") ? contents : `${contents}\n`}//# sourceMappingURL=${base}.map\n`;
			}
			outputFiles.push({
				path: `${path}.map`,
				contents: `${JSON.stringify({ version: 3, file: base, sources: [], names: [], mappings: "" })}\n`,
			});
		}
	}
	outputFiles.push({ path, contents });
}
if (!prewarmBuildStamped) {
	throw new Error(`split-dist: expected ${PREWARM_BUILD_STAMP_MARK} in engine-prewarm chunk`);
}

// Verify generated chunk names are unique and startup chunks contain no lazy document-converter modules.
const seenOutputPaths = new Set();
for (const file of outputFiles) {
	if (seenOutputPaths.has(file.path)) throw new Error(`split-dist: duplicate output ${toPosix(relative(dist, file.path))}`);
	seenOutputPaths.add(file.path);
}
for (const item of generated.output) {
	if (item.type !== "chunk" || !item.fileName.startsWith(`${SHARED_DIRECTORY}/startup-`)) continue;
	const markitMod = item.moduleIds.find((id) => toPosix(id).includes("/node_modules/markit-ai/"));
	if (markitMod) throw new Error(`split-dist: startup chunk ${item.fileName} pulled in lazy module ${markitMod}`);
}

// Shared files first and the entries last, so an entry never names a shared file not written yet.
const entryFiles = new Set(SPLIT_ENTRIES.flatMap((entry) => [join(dist, `${entry}.js`), join(dist, `${entry}.js.map`)]));
const ordered = [...outputFiles].sort((a, b) => Number(entryFiles.has(a.path)) - Number(entryFiles.has(b.path)));
for (const file of ordered) {
	mkdirSync(dirname(file.path), { recursive: true });
	writeFileSync(`${file.path}.split`, file.contents);
	renameSync(`${file.path}.split`, file.path);
}
for (const entry of ["cli", "rpc-entry"]) chmodSync(join(dist, `${entry}.js`), 0o755);
// A shared file a recorded release imports on demand that this split no longer writes, as when the module it holds
// changed its exports or bundler layout: a process of that release still imports it by that name, so it stays, naming
// this build's file of the same module.
const sharedChunks = generated.output.flatMap((item) => {
	if (item.type !== "chunk") return [];
	const match = new RegExp(`^${SHARED_DIRECTORY}/([^/]+)-([A-Z2-7]{8})\\.js$`).exec(item.fileName);
	return match === null
		? []
		: [{ file: `${match[1]}-${match[2]}.js`, stem: match[1], exports: item.exports, isEntry: item.isEntry }];
});
const sharedEntryStems = new Set(sharedChunks.filter((c) => c.isEntry).map((c) => c.stem));
const sharedOutputs = sharedChunks
	.filter((c) => c.isEntry || !sharedEntryStems.has(c.stem))
	.map(({ file, stem, exports }) => ({ file, stem, exports }));
const compatFiles = compatSharedFiles(releasedSharedTargets, sharedOutputs, SHARED_DIRECTORY);
for (const { path, contents } of compatFiles) {
	writeFileSync(join(dist, path), contents);
}

// Each module a recorded release imports on demand by its path becomes a gate, with its code beside it, unless this
// package imports it statically (a file importing it would wait on the gate) or loads it as it starts, as an earlier
// release did too, before an update can land. When a gate's module cannot load, it asks for the release a process runs
// through the modules of `releaseVersionModules`, with stubs where this build writes none. See `in-place-update-gate.mjs`.
// The files this build keeps, which alone decide what is gated and which modules tell a release apart: what this split
// writes, and the compiled files of this package's current sources but those of the modules it bundled (removed below)
// and, as the leftovers loop finds them, those that import a removed one. A file an earlier build left in `dist` (a shared
// file it wrote, the startup stages, a compiled file whose source is gone) decides nothing: a build over it decides as a
// build of a clean `dist` does.
const kept = new Set([
	...outputFiles.map((file) => toPosix(relative(dist, file.path))).filter((file) => file.endsWith(".js")),
	...compatFiles.map((file) => file.path).filter((file) => file.endsWith(".js")),
	...compiledModules,
	...threadModules,
]);
const splitKept = new Set(kept);
for (const file of readdirSync(dist, { recursive: true })) {
	const path = String(file).split(sep).join("/");
	if (path.endsWith(".js") && !removedSet.has(path) && compiledFromSource(path)) kept.add(path);
}
for (let changed = true; changed; ) {
	changed = false;
	for (const path of kept) {
		if (splitKept.has(path)) continue;
		const { static: imports, dynamic } = importsOf(path, readFileSync(join(dist, path), "utf8"));
		const found = (target) => kept.has(target) || (!target.endsWith(".js") && existsSync(join(dist, target)));
		if ([...imports, ...dynamic].every(found)) continue;
		kept.delete(path);
		changed = true;
	}
}
const distFiles = [...kept];
const staticallyImported = new Set();
for (const path of distFiles)
	for (const match of readFileSync(join(dist, path), "utf8").matchAll(
		/^(?:import|export)\b[^;]*?\bfrom\s*"(\.{1,2}\/[^"]+)"|^import\s*"(\.{1,2}\/[^"]+)"/gm,
	))
		staticallyImported.add(relativeImport(path, match[1] ?? match[2]));
const loadedAtStart = new Set([
	...[...readFileSync(join(dist, "cli.js"), "utf8").matchAll(/\bimport\(\s*"\.\/([^"]+)"\s*\)/g)].map((match) => match[1]),
	"index.js",
	"modes/interactive/interactive-mode.js",
	"modes/print-mode.js",
	"modes/rpc/rpc-mode.js",
	"core/extensions/loader-virtual-modules.js",
]);
const entryExports = new Map(
	generated.output.filter((item) => item.type === "chunk" && item.isEntry).map((item) => [item.fileName, item.exports]),
);
const gated = new Set(
	[...unguardedTargets].filter(
		(path) => entryExports.has(path) && !staticallyImported.has(path) && !loadedAtStart.has(path),
	),
);
/** Where this build has the code of module `path` (in `dist`). */
const codeOf = (path) => (gated.has(path) ? codePath(path) : path);
const { probes, stubs } = releaseVersionModules(releaseRecords, (path) => kept.has(path));
const buildVersion = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version;
const buildApplication = (() => {
	const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
	const config = manifest.atomicConfig ?? manifest.piConfig;
	return typeof config?.name === "string" ? config.name : "atomic";
})();
/**
 * Atomic's own packages, which an update replaces with this one: this package and the packages of its family it depends
 * on (`@bastani/atomic-ai`, `@bastani/atomic-agent-core`, ...), by their names in its manifest.
 */
const ownPackages = (() => {
	const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
	return new Set([
		manifest.name,
		...Object.keys(manifest.dependencies ?? {}).filter((name) => name.startsWith(`${manifest.name}-`)),
	]);
})();
/** Whether a dynamic import's specifier names a module of Atomic's own packages, or a subpath of one. */
const isOwnPackage = (specifier) => ownPackages.has(packageOf(specifier));
const isIdentChar = (c) =>
	(c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127;
/**
 * Linear-time, non-backtracking prefilter for `ImportExpression`: per ECMA-262, the `import` keyword cannot contain
 * Unicode escapes and only whitespace or comments may appear between `import` and `(`. Any occurrence of `import`
 * followed (after optional whitespace) by `(`, `/*`, or `//` returns `true` so the full Acorn AST walker runs.
 */
function mayHaveDynamicImport(source) {
	let idx = 0;
	const n = source.length;
	while ((idx = source.indexOf("import", idx)) !== -1) {
		if (idx === 0 || !isIdentChar(source.charCodeAt(idx - 1))) {
			let i = idx + 6;
			while (i < n) {
				const c = source.charCodeAt(i);
				if (
					c === 32 ||
					c === 9 ||
					c === 10 ||
					c === 13 ||
					c === 11 ||
					c === 12 ||
					c === 0xfeff ||
					c === 0x00a0 ||
					c === 0x2028 ||
					c === 0x2029 ||
					(c > 127 && /\s/.test(source[i]))
				) {
					i++;
					continue;
				}
				if (c === 40) return true;
				if (c === 47 && (source.charCodeAt(i + 1) === 42 || source.charCodeAt(i + 1) === 47)) return true;
				break;
			}
		}
		idx += 6;
	}
	return false;
}
const isValidChunkImports = (list, maxLen) =>
	Array.isArray(list) &&
	list.every(
		(item) =>
			Array.isArray(item) &&
			item.length === 4 &&
			Number.isInteger(item[0]) &&
			Number.isInteger(item[1]) &&
			Number.isInteger(item[2]) &&
			item[0] >= 0 &&
			item[0] <= item[1] &&
			item[1] <= item[2] &&
			item[2] <= maxLen &&
			typeof item[3] === "string",
	);
const dynamicImportsOf = (from, source) => {
	const hash = digest(source);
	const inRun = nextChunkAnalysis.get(hash);
	if (inRun !== undefined) return inRun;
	const cached = savedChunkAnalysis.get(hash);
	if (isValidChunkImports(cached, source.length)) {
		nextChunkAnalysis.set(hash, cached);
		return cached;
	}
	let program;
	try {
		program = parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
	} catch (error) {
		throw new Error(`split-dist: cannot read the imports of dist/${from}: ${error.message}`);
	}
	/** @type {[number, number, number, string][]} */
	const imports = [];
	const visit = (node) => {
		if (node === null || typeof node !== "object") return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		if (node.type === "ImportExpression" && node.source.type === "Literal" && typeof node.source.value === "string") {
			imports.push([node.source.start, node.source.end, node.end, node.source.value]);
		}
		for (const key in node) {
			if (key === "loc" || key === "start" || key === "end") continue;
			const value = node[key];
			if (value !== null && typeof value === "object") visit(value);
		}
	};
	visit(program);
	nextChunkAnalysis.set(hash, imports);
	return imports;
};
// This build's own code imports each module on demand where it has the module's code, never a gate: a fresh process
// meets no gate, and a bundle of the split package (as the standalone binary's, in CommonJS, which cannot hold a gate's
// top-level await) holds none. Each such import is guarded at its call site: when it fails in a process an update left
// running, it says to restart (see `callSiteGuardSource`). That holds for the compiled files the package keeps too; the
// compiled code of each one changed is kept in the build state, and the next split starts from it.
const guardCallSites = (from, source) => {
	if (!mayHaveDynamicImport(source)) return source;
	const imports = dynamicImportsOf(from, source);
	if (imports.length === 0) return source;
	/** @type {{ start: number, end: number, text: string }[]} */
	const edits = [];
	for (const [sourceStart, sourceEnd, nodeEnd, specifier] of imports) {
		const relativeSpecifier = specifier.startsWith("./") || specifier.startsWith("../");
		if (relativeSpecifier || isOwnPackage(specifier)) {
			let feature = "this feature";
			if (relativeSpecifier) {
				const target = relativeImport(from, specifier);
				feature = gatedFeature(target);
				if (gated.has(target)) {
					// The module's path (a gated module's is a file of this package, `<name>.js`) with its code's name.
					const code = `${specifier.slice(0, -".js".length)}.code.js`;
					edits.push({ start: sourceStart, end: sourceEnd, text: codeStringLiteral(code) });
				}
			}
			edits.push({
				start: nodeEnd,
				end: nodeEnd,
				text: `.catch((error) => ${CALL_SITE_GUARD}(error, ${codeStringLiteral(feature)}))`,
			});
		}
	}
	if (edits.length === 0) return source;
	let rewritten = source;
	for (const edit of edits.sort((a, b) => b.start - a.start))
		rewritten = rewritten.slice(0, edit.start) + edit.text + rewritten.slice(edit.end);
	const depth = from.split("/").length - 1;
	const root = depth === 0 ? "./" : "../".repeat(depth);
	return `${rewritten}${rewritten.endsWith("\n") ? "" : "\n"}${callSiteGuardSource({ root, probes, version: buildVersion, application: buildApplication })}`;
};
for (const { path: file, contents } of outputFiles) {
	if (!file.endsWith(".js")) continue;
	const source = typeof contents === "string" ? contents : readFileSync(file, "utf8");
	const rewritten = guardCallSites(toPosix(relative(dist, file)), source);
	if (rewritten !== source) writeFileSync(file, rewritten);
}
const gatedImporters = {};
for (const path of compiledModules) {
	const source = compiledSource(path);
	const rewritten = guardCallSites(path, source);
	if (rewritten === source) continue;
	const saved = join(STATE_DIRECTORY, "gated-importers", path);
	mkdirSync(dirname(saved), { recursive: true });
	writeFileSync(saved, source);
	writeFileSync(join(dist, path), rewritten);
	gatedImporters[path] = digest(rewritten);
}
const gateFiles = {};
const emptyMap = (file) => `${JSON.stringify({ version: 3, file, sources: [], names: [], mappings: "" })}\n`;
const writeGateFile = (path, contents) => {
	writeFileSync(join(dist, path), contents);
	gateFiles[path] = digest(contents);
};
const baseOf = (path) => path.slice(path.lastIndexOf("/") + 1);
/** The export names of module `path` (in `dist`): its entry's, or those its compiled file declares. */
const exportsOf = (path) => {
	const entry = entryExports.get(path);
	if (entry !== undefined) return entry;
	const names = [];
	const program = parse(readFileSync(join(dist, path), "utf8"), { ecmaVersion: "latest", sourceType: "module" });
	const nameOf = (node) => (node.type === "Identifier" ? node.name : String(node.value));
	for (const node of program.body) {
		if (node.type === "ExportDefaultDeclaration") names.push("default");
		else if (node.type === "ExportAllDeclaration") {
			if (node.exported === null) throw new Error(`split-dist: dist/${path} re-exports a module whole; name its exports`);
			names.push(nameOf(node.exported));
		} else if (node.type === "ExportNamedDeclaration") {
			for (const specifier of node.specifiers) names.push(nameOf(specifier.exported));
			const declaration = node.declaration;
			if (declaration?.type === "VariableDeclaration")
				for (const declarator of declaration.declarations)
					if (declarator.id.type === "Identifier") names.push(declarator.id.name);
					else throw new Error(`split-dist: dist/${path} exports a destructured binding; name its exports`);
			else if (declaration?.id) names.push(declaration.id.name);
		}
	}
	return names;
};
for (const path of gated) {
	const code = codePath(path);
	if (kept.has(code) || compiledFromSource(code))
		throw new Error(`split-dist: dist/${code}, where the gate of dist/${path} puts its code, is taken`);
	const base = baseOf(path);
	const codeBase = baseOf(code);
	writeGateFile(
		code,
		readFileSync(join(dist, path), "utf8").replace(`//# sourceMappingURL=${base}.map`, `//# sourceMappingURL=${codeBase}.map`),
	);
	const map = join(dist, `${path}.map`);
	const currentMap = readIfExists(map, "utf8");
	writeGateFile(
		`${code}.map`,
		currentMap !== undefined
			? `${JSON.stringify({ ...JSON.parse(currentMap), file: codeBase })}\n`
			: emptyMap(codeBase),
	);
	const gate = `${gateSource({ path, code: `./${codeBase}`, exports: entryExports.get(path), probes, version: buildVersion })}//# sourceMappingURL=${base}.map\n`;
	writeFileSync(join(dist, path), gate);
	writeFileSync(map, emptyMap(base));
}
// An earlier release's other path of a module: a gate for a release before the call-site guards (as 0.10.4's
// `<module>.impl.js`), else the module's exports. Neither is a path this build's own code imports.
for (const [alias, { module, unguarded }] of releasedAliases) {
	if (alias === codeOf(module)) continue;
	if (kept.has(alias) || compiledFromSource(alias))
		throw new Error(`split-dist: dist/${alias}, an earlier release's path of dist/${module}, is taken`);
	const base = baseOf(alias);
	const code = `./${baseOf(codeOf(module))}`;
	const contents = unguarded
		? gateSource({ path: alias, code, exports: exportsOf(module), probes, version: buildVersion })
		: aliasSource({ code, exports: exportsOf(module) });
	writeGateFile(alias, `${contents}//# sourceMappingURL=${base}.map\n`);
	writeGateFile(`${alias}.map`, emptyMap(base));
}
for (const [path, names] of retiredLazyTargets) {
	mkdirSync(dirname(join(dist, path)), { recursive: true });
	const base = baseOf(path);
	const contents = retiredGateSource({ path, exports: [...names].sort(), probes, version: buildVersion });
	writeGateFile(path, `${contents}//# sourceMappingURL=${base}.map\n`);
	writeGateFile(`${path}.map`, emptyMap(base));
}
writeFileSync(
	join(dist, "THIRD_PARTY_NOTICES.md"),
	`# Third-party notices\n\nThe shared files in \`dist/${SHARED_DIRECTORY}/\` include code from these packages.\n\n${notices.join("\n")}`,
);

// Each removed file is saved first, so a later split without a fresh compile still bundles it.
const removeCompiledAsync = async (path) => {
	const file = join(dist, path);
	const key = pathKey(path);
	if (restoredFromSaved.has(key)) {
		await fsp.rm(file, { force: true });
		restoredFromSaved.delete(key);
		return;
	}
	if (!existsSync(file)) return;
	const saved = join(COMPILED_ENTRIES, path);
	mkdirOnce(dirname(saved));
	for (const suffix of ["", ".map"]) {
		if (existsSync(`${file}${suffix}`)) await fsp.rename(`${file}${suffix}`, `${saved}${suffix}`);
		else await fsp.rm(`${saved}${suffix}`, { force: true });
	}
};
await runPool(removedModules, 32, removeCompiledAsync);

// A compiled file nothing loads, that imports a removed one (a module of the standalone binary's own entry, an unused
// module), could not load either: it goes too, and so on, so that every file the package keeps finds what it imports.
const written = new Set([
	...outputFiles.map((file) => toPosix(relative(dist, file.path))),
	...Object.keys(gateFiles),
]);
const postSplitDistFiles = readdirSync(dist, { recursive: true }).map((file) => String(file).split(sep).join("/"));
const existingDistPaths = new Set(postSplitDistFiles.map((file) => pathKey(file)));
const remainingLeftovers = new Set(
	postSplitDistFiles.filter(
		(file) =>
			file.endsWith(".js") && !file.startsWith(`${SHARED_DIRECTORY}/`) && !file.startsWith("builtin/") && !written.has(file),
	),
);
const leftoverImports = new Map(
	[...remainingLeftovers].map((path) => {
		const { static: imports, dynamic } = importsOf(path, readFileSync(join(dist, path), "utf8"));
		return [path, [...imports, ...dynamic]];
	}),
);
const unloadable = [];
for (let changed = true; changed; ) {
	changed = false;
	for (const path of [...remainingLeftovers]) {
		const targets = leftoverImports.get(path);
		if (
			targets.every((target) =>
				target.startsWith("../") ? existsSync(join(dist, target)) : existingDistPaths.has(pathKey(target)),
			)
		)
			continue;
		if (compiledModules.has(path) || threadModules.has(path) || named.has(path))
			throw new Error(`split-dist: ${path}, which the package loads, imports a file the split removes`);
		remainingLeftovers.delete(path);
		existingDistPaths.delete(pathKey(path));
		existingDistPaths.delete(pathKey(`${path}.map`));
		unloadable.push(path);
		changed = true;
	}
}
await runPool(unloadable, 32, removeCompiledAsync);

// The stubs go in last: one can stand where the compiler wrote a module this split bundles, whose compiled file it
// removed above.
for (const path of stubs) {
	mkdirSync(dirname(join(dist, path)), { recursive: true });
	const base = path.slice(path.lastIndexOf("/") + 1);
	writeGateFile(path, `${RELEASE_MODULE_STUB}//# sourceMappingURL=${base}.map\n`);
	writeGateFile(`${path}.map`, emptyMap(base));
}
mkdirSync(STATE_DIRECTORY, { recursive: true });
// The shared files are this split's alone: one an earlier split wrote that this one did not (its chunks were named
// for other code) goes, so a split over an earlier build leaves the files a split of a clean `dist` does.
const sharedWritten = new Set([
	...outputFiles.map((file) => toPosix(relative(dist, file.path))),
	...compatFiles.map((file) => file.path),
	...Object.keys(gateFiles),
]);
const sharedDirectory = join(dist, SHARED_DIRECTORY);
for (const file of existsSync(sharedDirectory) ? readdirSync(sharedDirectory, { recursive: true }) : []) {
	const path = `${SHARED_DIRECTORY}/${String(file).split(sep).join("/")}`;
	if (!sharedWritten.has(path) && !statSync(join(dist, path)).isDirectory()) rmSync(join(dist, path), { force: true });
}
writeFileSync(
	STATE_FILE,
	JSON.stringify({
		entries: Object.fromEntries(SPLIT_ENTRIES.map((entry) => [entry, digest(readFileSync(join(dist, `${entry}.js`)))])),
		gateFiles,
		gatedImporters,
	}),
);
{
	const analysisTmp = `${ANALYSIS_CACHE_FILE}.${process.pid}.tmp`;
	try {
		writeFileSync(
			analysisTmp,
			JSON.stringify({
				version: ANALYSIS_CACHE_VERSION,
				modules: Object.fromEntries(
					[...nextModuleAnalysis].map(
						([path, { hash, declaredExports: declared, importMeta, relativeLiterals, computesPackagePath }]) => [
							path,
							{ hash, declaredExports: declared, importMeta, relativeLiterals, computesPackagePath },
						],
					),
				),
				chunks: Object.fromEntries(nextChunkAnalysis),
			}),
		);
		renameSync(analysisTmp, ANALYSIS_CACHE_FILE);
	} catch {
		rmSync(analysisTmp, { force: true });
	}
}

const chunkOutputs = generated.output.filter((item) => item.type === "chunk");
console.log(
	`split-dist: ${allBundledIds.size} modules into ${SPLIT_ENTRIES.length} entries and ${chunkOutputs.length - SPLIT_ENTRIES.length} shared files; ${removedModules.length} compiled files removed, ${unloadable.length} more that could not load`,
);
