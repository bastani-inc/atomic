/**
 * Bundles a package's compiled `dist` into a few shared files, run from the package directory after `tsc`.
 *
 * Loading a package module by module costs a file open, a read and several path lookups per module, and on Windows
 * each first open of a file is also scanned by antivirus software. This build keeps every compiled module's path
 * (each `dist/**.js` becomes a small file that re-exports the module) and moves the code into a few `dist/_*.js`
 * files, so every way of naming a module, by the package's exports, a deep path or a relative URL, still reaches one
 * instance:
 *
 * - Each module is placed in exactly one shared file and evaluated at most once per process.
 * - Module bodies run when, and in the order, they ran before (`strictExecutionOrder`): a shared file only defines
 *   them, and a module runs when something imports it. Placing a module in a shared file changes what is read from
 *   disk, never what runs.
 * - Modules share a file only with modules that load the same other packages, so importing a module, by any path,
 *   loads no package it did not load before (see `assignGroups`). Code the package's entry points import goes in
 *   `_main-*` files, code only dynamic imports or deep paths reach in `_lazy-*` files.
 * - `import.meta.url` is the URL of the module's own compiled file, so assets, workers and native modules beside it
 *   resolve as before, wherever the package is installed.
 * - A shared file is named by its first module, so an install updated in place keeps the names of files whose first
 *   module stays the same.
 * - A module named with `--standalone=<path below dist>,...` keeps its compiled file and code: the release build of
 *   the single-file binary copies such files beside the binary and loads them from there.
 * - A package named with `--inline=<package>,...` is bundled in, its modules grouped apart from the package's own:
 *   the package's compiled modules that import it then share one copy of it, loaded from the shared files.
 *
 * A package with an exports map also keeps its compiled modules, one file each, under `dist/_modules/`, and each of its
 * exports names them with the `module` and `browser` conditions, ahead of `import`. Bundlers resolve those conditions
 * and keep shaking unused modules out as before; Node and Bun resolve neither, so a process loads only the bundled
 * files. The build checks every export for this.
 *
 * The compiled files the build replaces are kept under `node_modules/.cache/atomic-bundle-dist`: an incremental
 * `tsc` writes only what changed, and the next bundle reads the others from there.
 */
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { codeStringLiteral } from "../packages/coding-agent/scripts/code-string-literal.mjs";

/** @param {string} path @returns {string | undefined} */
function readOptionalUtf8(path) {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return undefined;
		throw error;
	}
}

/** @param {string} path @returns {Buffer | undefined} */
function readOptionalBuffer(path) {
	try {
		return readFileSync(path);
	} catch (error) {
		if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return undefined;
		throw error;
	}
}

/** @param {string} path @returns {number | undefined} */
function fileModeIfPresent(path) {
	try {
		const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		try {
			return fstatSync(fd).mode;
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		const code = /** @type {NodeJS.ErrnoException} */ (error).code;
		if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return undefined;
		throw error;
	}
}

/** Where a package with an exports map keeps its compiled modules for bundlers, below `dist`. */
export const MODULES_DIRECTORY = "_modules";
/** A shared file's name: `dist/_<group>-<eight base32 or hex characters>.js`. */
/** Whether `name`, a file directly in `dist`, is a shared file the bundle writes or its source map. */
export function isSharedFile(/** @type {string} */ name) {
	const base = name.endsWith(".map") ? name.slice(0, -4) : name;
	if (!base.startsWith("_") || !base.endsWith(".js")) return false;
	const stem = base.slice(1, -3);
	const dash = stem.lastIndexOf("-");
	if (dash <= 0 || stem.length - dash - 1 !== 8) return false;
	for (let i = 0; i < dash; i++) {
		const c = stem.charCodeAt(i);
		const ok =
			(c >= 0x41 && c <= 0x5a) || // A-Z
			(c >= 0x61 && c <= 0x7a) || // a-z
			(c >= 0x30 && c <= 0x39) || // 0-9
			c === 0x2e || // .
			c === 0x2d; // -
		if (!ok) return false;
	}
	let allBase32 = true;
	let allHex = true;
	for (let i = dash + 1; i < stem.length; i++) {
		const c = stem.charCodeAt(i);
		if (!((c >= 0x41 && c <= 0x5a) || (c >= 0x32 && c <= 0x37))) allBase32 = false;
		if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66))) allHex = false;
	}
	return allBase32 || allHex;
}
const MODULE_URL = "__atomicModuleUrl";
/** Stands for a module's own URL in the bundled code until the file that holds the module is known. */
const MODULE_URL_MARKER = "__atomic_module_url__:";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** Eight base32 characters of the SHA-256 of `key`. @param {string} key */
export function stableName(key) {
	const bytes = createHash("sha256").update(key).digest();
	let name = "";
	for (let index = 0; index < 8; index++) name += BASE32[(bytes[index] ?? 0) % 32];
	return name;
}

const digest = (/** @type {string | Buffer} */ content) => createHash("sha256").update(content).digest("hex");
const toPosix = (/** @type {string} */ path) => path.split(sep).join("/");
/** A module id as a path in this platform's form, so ids compare whichever separators the bundler used. */
const normalizeId = (/** @type {string} */ id) => (isAbsolute(id) ? resolve(id) : id);

/** The compiled modules below `dist`: every `.js` file but the shared files. @param {string} dist */
function compiledFiles(dist, directory = dist) {
	/** @type {string[]} */
	const files = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			if (!(directory === dist && entry.name === MODULES_DIRECTORY)) files.push(...compiledFiles(dist, path));
		} else if (entry.name.endsWith(".js") && !(directory === dist && isSharedFile(entry.name))) files.push(path);
	}
	return files;
}

/** Longest directory path prefix shared by two resolved paths `a` and `b` (preserving true drive/UNC roots). */
function commonDirectoryPrefix(a, b) {
	const rootA = parsePath(a).root;
	const rootB = parsePath(b).root;
	if (rootA === "" || rootA !== rootB) return "";
	const partsA = a.slice(rootA.length).split(sep).filter(Boolean);
	const partsB = b.slice(rootB.length).split(sep).filter(Boolean);
	let shared = 0;
	while (shared < partsA.length && shared < partsB.length && partsA[shared] === partsB[shared]) shared++;
	return shared === 0 ? rootA : join(rootA, ...partsA.slice(0, shared));
}

/** @param {string} path */
function lstatOptional(path) {
	try {
		return lstatSync(path);
	} catch (error) {
		if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return undefined;
		throw error;
	}
}

/**
 * Refuses any symlink component strictly below `root` down to `target` (inclusive), without rejecting symlinked
 * ancestors above `root` (such as macOS `/var -> /private/var` or a symlinked home directory).
 */
function assertNoSymlinkSegmentsBelow(root, target, label) {
	const rel = relative(root, target);
	if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return;
	let current = root;
	for (const segment of rel.split(sep)) {
		if (!segment) continue;
		current = join(current, segment);
		if (lstatOptional(current)?.isSymbolicLink()) {
			throw new Error(`bundle-package-dist: ${label} traverses symlink ${current}; pass a real directory`);
		}
	}
}

/**
 * Refuses any symlink entry inside `dist`, or any entry whose real path resolves outside `realDist`.
 * (`dist/_modules` itself is checked for symlinks; its descendants are skipped because the bundle removes and
 * rebuilds `dist/_modules` from `sources`.)
 */
function assertNoSymlinksInsideDist(dist, realDist, directory = dist) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isSymbolicLink()) {
			throw new Error(`bundle-package-dist: dist contains symlink ${path}; symlinks inside dist are not supported`);
		}
		if (entry.isDirectory()) {
			if (!(directory === dist && entry.name === MODULES_DIRECTORY)) {
				assertNoSymlinksInsideDist(dist, realDist, path);
			}
			continue;
		}
		const real = normalizeId(realpathSync(path));
		if (real !== realDist && !real.startsWith(realDist + sep)) {
			throw new Error(`bundle-package-dist: ${path} resolves outside ${dist} (${real})`);
		}
	}
}

/**
 * The entry points a package's manifest names: `main` and each export without a wildcard. A package without an
 * exports map exposes every file, and its `main` is its entry point.
 * @param {string} packageDir
 * @param {{ main?: string, exports?: Record<string, string | { import?: string, default?: string }> }} manifest
 */
function namedEntries(packageDir, manifest) {
	const targets = new Set();
	if (manifest.main) targets.add(join(packageDir, manifest.main));
	for (const value of Object.values(manifest.exports ?? {})) {
		const target = typeof value === "string" ? value : (value.import ?? value.default);
		if (target?.endsWith(".js") && !target.includes("*")) targets.add(join(packageDir, target));
	}
	return [...targets];
}

/**
 * @typedef {object} ModuleImports A module's imports: of the package's own modules and of other modules, Node's
 *   built-in modules included, each statically and by dynamic `import()`.
 * @property {string[]} internal
 * @property {string[]} external
 * @property {string[]} dynamicInternal
 * @property {string[]} dynamicExternal
 */

/**
 * The other modules a module needs: `loaded`, those importing it loads (its static imports' and theirs), and
 * `reachable`, those its dynamic imports can load too, which a bundler following them has to resolve.
 * @param {(id: string) => ModuleImports} importsOf
 */
export function footprints(importsOf) {
	/** @type {Map<string, { loaded: string[], reachable: string[] }>} */
	const memo = new Map();
	const walk = (/** @type {string} */ root, /** @type {boolean} */ dynamic) => {
		const seen = new Set();
		const externals = new Set();
		const stack = [root];
		while (stack.length > 0) {
			const id = /** @type {string} */ (stack.pop());
			if (seen.has(id)) continue;
			seen.add(id);
			const imports = importsOf(id);
			for (const external of imports.external) externals.add(external);
			stack.push(...imports.internal);
			if (dynamic) {
				for (const external of imports.dynamicExternal) externals.add(external);
				stack.push(...imports.dynamicInternal);
			}
		}
		return [...externals].sort();
	};
	return (/** @type {string} */ id) => {
		let result = memo.get(id);
		if (!result) {
			result = { loaded: walk(id, false), reachable: walk(id, true) };
			memo.set(id, result);
		}
		return result;
	};
}

/**
 * Assigns each compiled module to a shared file. Modules share a file when they are in the same tier (`main`: what
 * the package's entry points import, `lazy`: what only dynamic imports or deep paths reach) and need the same other
 * modules, Node's built-in modules included (see {@link footprints}). A shared file imports what its modules import,
 * so a module shares a file only with modules that need what it needs: importing it, by any path, loads no other
 * module it did not load before, and a bundler following its imports, dynamic ones too, meets only the modules it
 * met before, so code that bundled for a browser still does.
 * @param {string[]} modules Compiled modules, absolute paths.
 * @param {string[]} entries The package's entry points, absolute paths.
 * @param {(id: string) => ModuleImports} importsOf
 * @returns {Map<string, string>} Module path to its group: `<tier>:<loaded>;<reachable>`.
 */
export function assignGroups(modules, entries, importsOf) {
	const known = new Set(modules);
	const eager = new Set();
	const stack = entries.filter((entry) => known.has(entry));
	while (stack.length > 0) {
		const id = /** @type {string} */ (stack.pop());
		if (eager.has(id)) continue;
		eager.add(id);
		stack.push(...importsOf(id).internal);
	}
	const footprintOf = footprints(importsOf);
	const groups = new Map();
	for (const id of modules) {
		const { loaded, reachable } = footprintOf(id);
		groups.set(id, `${eager.has(id) ? "main" : "lazy"}:${loaded.join(",")};${reachable.join(",")}`);
	}
	return groups;
}

const BUNDLE_PLATFORM = "neutral";
const MAIN_FIELDS = ["module", "main"];

/**
 * Each compiled module's export names and imports, from a build that keeps every module as its own entry. Imports are
 * its `import` declarations and `import()` expressions; a `require()` call stays one in the bundled code, so it is not
 * counted as an import.
 * @param {typeof import("esbuild")} esbuild
 * @param {string} packageDir
 * @param {string} dist
 * @param {Map<string, string>} sources
 * @param {(specifier: string) => boolean} isExternal Whether a bare specifier names a package that stays external.
 * @returns {Promise<{ exports: Map<string, string[]>, imports: Map<string, { static: string[], dynamic: string[], staticExternal: string[], dynamicExternal: string[] }> }>}
 */
async function analyzeModules(esbuild, owningPackageDir, packageDir, dist, sources, isExternal) {
	const result = await esbuild.build({
		absWorkingDir: packageDir,
		entryPoints: [...sources.keys()],
		outdir: join(packageDir, ".bundle-exports"),
		outbase: dist,
		bundle: true,
		splitting: true,
		format: "esm",
		platform: BUNDLE_PLATFORM,
		mainFields: MAIN_FIELDS,
		metafile: true,
		write: false,
		logLevel: "silent",
		plugins: [
			{
				name: "compiled-sources",
				setup(build) {
					build.onResolve({ filter: /^[^./]/ }, async ({ path, importer, kind, pluginData }) => {
						if (isExternal(path)) return { path, external: true };
						if (
							owningPackageDir !== packageDir &&
							!pluginData?.fromOwning &&
							!isAbsolute(path) &&
							sources.has(importer)
						) {
							return build.resolve(path, {
								resolveDir: owningPackageDir,
								kind,
								pluginData: { fromOwning: true },
							});
						}
						return undefined;
					});
					build.onLoad({ filter: /\.js$/ }, ({ path }) => {
						const contents = sources.get(path);
						return contents === undefined ? undefined : { contents, loader: "js" };
					});
				},
			},
		],
	});
	/** @type {Map<string, string[]>} */
	const exports = new Map();
	for (const output of Object.values(result.metafile.outputs)) {
		if (output.entryPoint) exports.set(join(packageDir, output.entryPoint), [...output.exports].sort());
	}
	const imports = new Map();
	for (const [path, input] of Object.entries(result.metafile.inputs)) {
		const edges = { static: [], dynamic: [], staticExternal: [], dynamicExternal: [] };
		const isInlinedInput = !join(packageDir, path).startsWith(dist + sep);
		for (const edge of input.imports) {
			const isStaticRequire = isInlinedInput && edge.kind === "require-call";
			if (edge.kind !== "import-statement" && edge.kind !== "dynamic-import" && !isStaticRequire) continue;
			const dynamic = edge.kind === "dynamic-import";
			if (edge.external) (dynamic ? edges.dynamicExternal : edges.staticExternal).push(edge.path);
			else (dynamic ? edges.dynamic : edges.static).push(join(packageDir, edge.path));
		}
		imports.set(join(packageDir, path), edges);
	}
	return { exports, imports };
}

/**
 * Bundles `packageDir`'s compiled `dist` in place.
 * @param {string} packageDir
 * @param {{ standalone?: readonly string[], isolate?: readonly string[], inline?: readonly string[], dist?: string, cacheDir?: string, strictExecutionOrder?: boolean, compatNoopExports?: Readonly<Record<string, readonly string[]>>, compatNamespaceExports?: Readonly<Record<string, readonly string[]>>, compatAliases?: Readonly<Record<string, readonly string[]>>, compatReexports?: Readonly<Record<string, readonly string[]>>, log?: (message: string) => void }} [options]
 *   `standalone`: modules, by path below `dist`, that keep their compiled files. `isolate`: modules, by path below
 *   `dist`, whose top-level side effects must stay isolated from modules that do not statically import them (in
 *   addition to `./dist/...` entries declared in `package.json`'s `sideEffects` array). `inline`: packages bundled in.
 *   `dist`: a directory named `dist` elsewhere that holds the compiled package instead, such as one staged for the
 *   package; the bundle is the same. `strictExecutionOrder`: when false, omits `__esmMin` wrappers via virtual entry
 *   facades and content-hashed shared chunk names so V8 compile cache pre-compiles top-level ESM bytecode without ever
 *   colliding with an earlier release's deferred-init shared chunks. `compatNoopExports`: legacy shared-chunk filenames
 *   and their no-op `init_*` exports preserved as unreachable compat shims for in-place updates from earlier releases
 *   that dynamically imported those shared files directly. `compatNamespaceExports`: legacy shared-chunk filenames and
 *   namespace re-export names (`export * as <name> from "./<chunk>"`) emitted on unreachable compat shims and
 *   `compatAliases` for earlier releases that read Rolldown 1.2's synthetic `<stem>_exports` namespace object from a
 *   chunk that Rolldown 1.3+ emits as a direct dynamic-entry facade. `compatAliases`: additional unreachable filenames
 *   for earlier builds with a different content hash or first module. `compatReexports`: `name:specifier` pairs for
 *   each alias or `_dyn-*` facade that needs an export still provided by a dependency but no longer exported by its
 *   shared chunk; `namespace.member:specifier` adds that member to the namespace object of that name (the chunk's own,
 *   when it has one) for earlier builds that read it through a namespace this build's chunk gives other members.
 *   `compatNoopExports` and `compatNamespaceExports` apply to aliases and `_dyn-*` facades by their filenames too.
 */
export async function bundlePackageDist(packageDir, options = {}) {
	const { rolldown } = await import("rolldown");
	const esbuild = await import("esbuild");
	const { parse: parseAst } = await import("acorn");
	const { simple: walkAst } = await import("acorn-walk");
	// Canonicalize symlinked ancestors above the package root (such as macOS `/var -> /private/var` or a symlinked
	// home directory) once, while refusing any symlink segment at or below the staged `dist` or inside `dist`.
	const rawPackageDir = resolve(packageDir);
	const owningPackageDir = realpathSync(rawPackageDir);
	const packageJsonPath = join(owningPackageDir, "package.json");
	const manifest = JSON.parse(readFileSync(packageJsonPath, "utf8"));
	const cacheDir = options.cacheDir ?? join(owningPackageDir, "node_modules", ".cache", "atomic-bundle-dist");
	const strictExecutionOrder = options.strictExecutionOrder ?? true;
	const compatNoopExports = options.compatNoopExports ?? {};
	const compatNamespaceExports = options.compatNamespaceExports ?? {};
	const compatAliases = options.compatAliases ?? {};
	const compatReexports = options.compatReexports ?? {};
	if (options.dist !== undefined) {
		// The bundle names modules by their paths from the directory holding `dist`, so it is the same wherever that is.
		const rawStaged = resolve(rawPackageDir, options.dist);
		if (basename(rawStaged) !== "dist") throw new Error(`bundle-package-dist: ${options.dist} is not named dist`);
		const common = commonDirectoryPrefix(rawPackageDir, rawStaged);
		const checkRoot = common !== "" ? common : parsePath(rawStaged).root;
		assertNoSymlinkSegmentsBelow(checkRoot, rawStaged, `staged dist ${options.dist}`);
		if (lstatOptional(dirname(rawStaged))?.isSymbolicLink()) {
			throw new Error(
				`bundle-package-dist: staged dist ${options.dist} traverses symlink ${dirname(rawStaged)}; pass a real directory`,
			);
		}
		if (lstatOptional(rawStaged)?.isSymbolicLink()) {
			throw new Error(
				`bundle-package-dist: staged dist ${options.dist} is a symlink (${rawStaged}); pass a real directory`,
			);
		}
		const realStaged = realpathSync(rawStaged);
		if (basename(realStaged) !== "dist") {
			throw new Error(
				`bundle-package-dist: staged dist ${options.dist} resolves to ${realStaged}, which is not named dist`,
			);
		}
		packageDir = dirname(realStaged);
	} else {
		packageDir = owningPackageDir;
	}
	const dist = join(packageDir, "dist");
	if (lstatOptional(dist)?.isSymbolicLink()) {
		throw new Error(`bundle-package-dist: ${dist} is a symlink; pass a real dist directory`);
	}
	if (existsSync(dist)) {
		const realDist = normalizeId(realpathSync(dist));
		if (realDist !== normalizeId(dist)) {
			throw new Error(
				`bundle-package-dist: ${dist} resolves through a symlink to ${realDist}; pass a real dist directory`,
			);
		}
		assertNoSymlinksInsideDist(dist, realDist);
	}
	if (manifest.exports) checkExports(manifest.exports);
	const stateFile = join(cacheDir, "state.json");
	const compiledDir = join(cacheDir, "compiled");
	const stateText = readOptionalUtf8(stateFile);
	/** @type {{ facades: Record<string, string> }} */
	const state = stateText === undefined ? { facades: {} } : JSON.parse(stateText);
	const standalone = new Set((options.standalone ?? []).map((rel) => join(dist, rel)));
	const isolated = new Set((options.isolate ?? []).map((rel) => normalizeId(join(dist, rel))));
	if (Array.isArray(manifest.sideEffects)) {
		for (const entry of manifest.sideEffects) {
			if (typeof entry !== "string") continue;
			const clean = entry.replace(/^\.\//, "");
			if (!clean.startsWith("dist/") || clean.startsWith(`dist/${MODULES_DIRECTORY}/`) || !clean.endsWith(".js"))
				continue;
			isolated.add(normalizeId(join(packageDir, clean)));
		}
	}
	const inline = options.inline ?? [];
	/** Whether a bare specifier names a package that stays external, rather than one bundled in. */
	const isExternal = (/** @type {string} */ id) =>
		!id.startsWith(".") &&
		!isAbsolute(id) &&
		!id.startsWith("\0") &&
		!inline.some((name) => id === name || id.startsWith(`${name}/`));
	const requireFromPackage = createRequire(packageJsonPath);
	/** Each inlined package's directory, found from its main entry. */
	const inlinedRoots = inline.map((name) => {
		for (let dir = dirname(requireFromPackage.resolve(name)); dir !== dirname(dir); dir = dirname(dir)) {
			const manifestPath = join(dir, "package.json");
			const manifestText = readOptionalUtf8(manifestPath);
			if (manifestText !== undefined && JSON.parse(manifestText).name === name) {
				return { name, dir: resolve(dir) };
			}
		}
		throw new Error(`bundle-package-dist: cannot find the directory of the inlined package ${name}`);
	});
	const inlinedRootOf = (/** @type {string} */ id) => inlinedRoots.find(({ dir }) => id.startsWith(dir + sep));
	/** Whether a module is bundled: the package's own, but for a standalone one, or an inlined package's. */
	const isBundled = (/** @type {string} */ id) =>
		(id.startsWith(dist + sep) && !standalone.has(id)) || inlinedRootOf(id) !== undefined;
	/** A module's name in shared files' names: its path in the package, or `<inlined package>/<path in it>`. */
	const memberName = (/** @type {string} */ id) => {
		const root = inlinedRootOf(id);
		return root ? `${root.name}/${toPosix(relative(root.dir, id))}` : toPosix(relative(packageDir, id));
	};
	for (const file of standalone) {
		if (!existsSync(file))
			throw new Error(`bundle-package-dist: standalone module ${relative(dist, file)} does not exist`);
	}

	// Each module's compiled code: the file tsc wrote, or the copy saved when an earlier bundle replaced it.
	/** @type {Map<string, string>} */
	const sources = new Map();
	/** @type {Map<string, string>} */
	const maps = new Map();
	for (const file of compiledFiles(dist)) {
		if (standalone.has(file)) continue;
		const rel = toPosix(relative(dist, file));
		const saved = join(compiledDir, rel);
		const current = readFileSync(file);
		let sourceText;
		if (state.facades[rel] === digest(current)) {
			sourceText = readOptionalUtf8(saved);
			if (sourceText === undefined)
				throw new Error(
					`bundle-package-dist: ${rel} is an earlier bundle's output and its compiled copy is gone; rebuild from clean`,
				);
		} else {
			mkdirSync(dirname(saved), { recursive: true });
			writeFileSync(saved, current);
			const sourceMap = readOptionalBuffer(`${file}.map`);
			if (sourceMap !== undefined) writeFileSync(`${saved}.map`, sourceMap);
			else rmSync(`${saved}.map`, { force: true });
			sourceText = current.toString("utf8");
		}
		sources.set(file, sourceText);
		const map = readOptionalUtf8(`${saved}.map`) ?? "";
		if (map !== "") maps.set(file, map);
	}

	const analysis = await analyzeModules(esbuild, owningPackageDir, packageDir, dist, sources, isExternal);
	const expectedExports = analysis.exports;
	/** A standalone module, external to the bundle, as the bundled files name it: its path below dist. */
	const asImported = (/** @type {string} */ path) => `./${toPosix(relative(dist, path))}`;
	/** @type {(id: string) => ModuleImports} */
	const importsOf = (id) => {
		const edges = analysis.imports.get(id);
		if (!edges) return { internal: [], external: [], dynamicInternal: [], dynamicExternal: [] };
		return {
			internal: edges.static.filter((dep) => !standalone.has(dep)),
			external: [...edges.staticExternal, ...edges.static.filter((dep) => standalone.has(dep)).map(asImported)],
			dynamicInternal: edges.dynamic.filter((dep) => !standalone.has(dep)),
			dynamicExternal: [
				...edges.dynamicExternal,
				...edges.dynamic.filter((dep) => standalone.has(dep)).map(asImported),
			],
		};
	};
	/**
	 * Grouping view of a module's imports: treats edges into an inlined package as carrying that package's name in the
	 * external footprint too, so inlining a package (such as `openai` or `@anthropic-ai/sdk`) never merges its importers
	 * into shared chunks loaded by modules that do not use that package, and preserves existing shared-chunk boundaries
	 * across releases.
	 * @type {(id: string) => ModuleImports}
	 */
	const groupingImportsOf = (id) => {
		const base = importsOf(id);
		const ownRoot = inlinedRootOf(id);
		const staticInlined = [];
		const dynamicInlined = [];
		for (const dep of base.internal) {
			const depRoot = inlinedRootOf(dep);
			if (depRoot && depRoot !== ownRoot) staticInlined.push(depRoot.name);
		}
		for (const dep of base.dynamicInternal) {
			const depRoot = inlinedRootOf(dep);
			if (depRoot && depRoot !== ownRoot) dynamicInlined.push(depRoot.name);
		}
		if (staticInlined.length === 0 && dynamicInlined.length === 0) return base;
		return {
			internal: base.internal,
			external: [...base.external, ...staticInlined],
			dynamicInternal: base.dynamicInternal,
			dynamicExternal: [...base.dynamicExternal, ...dynamicInlined],
		};
	};
	const entries = namedEntries(packageDir, manifest);
	/** @type {Map<string, string>} */
	let groups = new Map();
	/** Virtual entry facades used when `strictExecutionOrder` is false so shared code never merges into entry files. */
	/** @type {Map<string, string>} */
	const virtualToFile = new Map();
	/** @type {Map<string, string>} */
	const fileToVirtual = new Map();
	/** @type {Record<string, string>} */
	const inputEntries = {};
	for (const file of sources.keys()) {
		const rel = toPosix(relative(dist, file)).replace(/\.js$/, "");
		if (strictExecutionOrder) {
			inputEntries[rel] = file;
		} else {
			const vid = `\0bundle-entry:${rel}`;
			virtualToFile.set(vid, file);
			fileToVirtual.set(normalizeId(file), vid);
			inputEntries[rel] = vid;
		}
	}

	const bundle = await rolldown({
		cwd: packageDir,
		input: inputEntries,
		platform: BUNDLE_PLATFORM,
		resolve: { mainFields: MAIN_FIELDS },
		external: isExternal,
		makeAbsoluteExternalsRelative: true,
		preserveEntrySignatures: "allow-extension",
		treeshake: { moduleSideEffects: true },
		logLevel: "warn",
		onLog(level, log, handler) {
			// A module both imported and dynamically imported stays where its static importers need it.
			if (log.code === "INEFFECTIVE_DYNAMIC_IMPORT") return;
			if (level === "warn") throw new Error(`bundle-package-dist: ${log.message}`);
			handler(level, log);
		},
		plugins: [
			{
				name: "compiled-modules",
				async resolveId(source, importer, extra) {
					if (virtualToFile.has(source)) return { id: source, packageJsonPath, moduleSideEffects: true };
					if (!importer) {
						if (sources.has(normalizeId(source))) {
							return { id: source, packageJsonPath, moduleSideEffects: true };
						}
						return null;
					}
					if (virtualToFile.has(importer) && sources.has(normalizeId(source))) {
						return { id: source, packageJsonPath, moduleSideEffects: true };
					}
					const cleanImporter = normalizeId(importer);
					const importerIsOwn = sources.has(cleanImporter);
					if (!source.startsWith(".")) {
						// Resolve inlined bare specifiers imported by our own modules from the owning package's manifest
						// (needed when `options.dist` is staged outside the package) without altering dependency metadata.
						if (importerIsOwn && !isAbsolute(source) && !source.startsWith("\0") && !isExternal(source)) {
							return this.resolve(source, packageJsonPath, { ...extra, skipSelf: true });
						}
						return null;
					}
					if (importerIsOwn && !source.includes("?") && !source.includes("#")) {
						const target = normalizeId(resolve(dirname(cleanImporter), source));
						if (standalone.has(target)) {
							return { id: strictExecutionOrder ? target : asImported(target), external: true };
						}
						if (!strictExecutionOrder && extra.kind === "dynamic-import") {
							const vid = fileToVirtual.get(target);
							if (vid !== undefined) return { id: vid, packageJsonPath, moduleSideEffects: true };
						}
						if (sources.has(target)) {
							return { id: target, packageJsonPath, moduleSideEffects: true };
						}
					}
					const resolved = await this.resolve(source, importer, { ...extra, skipSelf: true });
					if (!resolved) return resolved;
					if (standalone.has(resolved.id)) {
						return { id: strictExecutionOrder ? resolved.id : asImported(resolved.id), external: true };
					}
					// Keep dynamic `import("./...")` targeting a compiled module pointing at its public entry path
					// (e.g. `./api/anthropic-messages.js`) rather than bypassing the entry facade to an internal `_lazy-*` chunk.
					if (!strictExecutionOrder && extra.kind === "dynamic-import") {
						const vid = fileToVirtual.get(normalizeId(resolved.id));
						if (vid !== undefined) return { id: vid, packageJsonPath, moduleSideEffects: true };
					}
					if (sources.has(normalizeId(resolved.id))) {
						return { id: resolved.id, packageJsonPath, moduleSideEffects: true };
					}
					return resolved;
				},
				transform(code, id) {
					// An inlined package's module keeps its code, so it cannot need its own URL once in a shared file.
					const root = inlinedRootOf(normalizeId(id));
					if (root && code.includes("import.meta")) {
						throw new Error(
							`bundle-package-dist: the inlined module ${memberName(normalizeId(id))} uses import.meta`,
						);
					}
					return null;
				},
				async load(id) {
					const virtualTarget = virtualToFile.get(id);
					if (virtualTarget !== undefined) {
						const exps = expectedExports.get(normalizeId(virtualTarget)) ?? [];
						const named = exps.filter((name) => name !== "default");
						const lines = [];
						if (named.length > 0)
							lines.push(`export { ${named.join(", ")} } from ${codeStringLiteral(virtualTarget)};`);
						if (exps.includes("default"))
							lines.push(`export { default } from ${codeStringLiteral(virtualTarget)};`);
						if (lines.length === 0) lines.push(`import ${codeStringLiteral(virtualTarget)}; export {};`);
						return { code: `${lines.join("\n")}\n`, map: null };
					}
					const code = sources.get(normalizeId(id));
					if (code === undefined) return null;
					const map = maps.get(normalizeId(id));
					if (!code.includes("import.meta")) return { code, map: map === undefined ? null : JSON.parse(map) };
					const options = /** @type {const} */ ({
						loader: "js",
						format: "esm",
						target: "esnext",
						sourcefile: id,
						define: { "import.meta.url": MODULE_URL },
					});
					// Token-aware: a mention in a comment or string is not a use. Any meta property but `url` stops the build.
					const probe = (await esbuild.transform(code, { ...options, sourcemap: false })).code;
					if (probe.includes("import.meta")) {
						throw new Error(`bundle-package-dist: ${relative(dist, id)} uses import.meta beyond import.meta.url`);
					}
					if (!probe.includes(MODULE_URL)) return { code, map: map === undefined ? null : JSON.parse(map) };
					const withMap =
						map === undefined
							? code
							: code.replace(
									/\/\/# sourceMappingURL=[^\r\n]*\s*$/,
									`//# sourceMappingURL=data:application/json;base64,${Buffer.from(map).toString("base64")}\n`,
								);
					const transformed = await esbuild.transform(withMap, {
						...options,
						sourcemap: "external",
						banner: `const ${MODULE_URL} = ${codeStringLiteral(`${MODULE_URL_MARKER}${toPosix(relative(dist, normalizeId(id)))}`)};`,
					});
					return { code: transformed.code, map: JSON.parse(transformed.map) };
				},
				buildEnd() {
					// Every module of the package, its JSON files included; anything else it imports is another package.
					const internal = [...this.getModuleIds()].map(normalizeId).filter(isBundled);
					groups = assignGroups(internal, entries, groupingImportsOf);
					// An inlined package's modules share files only with each other. When all imports into an inlined
					// package pass through a single entry module, every module in that package (and any inlined package
					// reached solely through it) shares that entry's chunk, preserving exact per-entry external
					// footprints while collapsing multi-hundred-file SDKs into a single shared file.
					/** @type {Map<string, Set<string>>} */
					const incomingStaticEntries = new Map();
					/** @type {Map<string, Set<string>>} */
					const incomingPackages = new Map();
					for (const id of internal) {
						const importerRoot = inlinedRootOf(id);
						const edges = importsOf(id);
						for (const target of edges.internal) {
							const targetRoot = inlinedRootOf(target);
							if (!targetRoot || targetRoot === importerRoot) continue;
							let targetEntries = incomingStaticEntries.get(targetRoot.name);
							if (!targetEntries) {
								targetEntries = new Set();
								incomingStaticEntries.set(targetRoot.name, targetEntries);
							}
							targetEntries.add(target);
							let importers = incomingPackages.get(targetRoot.name);
							if (!importers) {
								importers = new Set();
								incomingPackages.set(targetRoot.name, importers);
							}
							importers.add(importerRoot ? importerRoot.name : "");
						}
						for (const target of edges.dynamicInternal) {
							const targetRoot = inlinedRootOf(target);
							if (!targetRoot || targetRoot === importerRoot) continue;
							let importers = incomingPackages.get(targetRoot.name);
							if (!importers) {
								importers = new Set();
								incomingPackages.set(targetRoot.name, importers);
							}
							importers.add(importerRoot ? importerRoot.name : "");
						}
					}
					/** @type {Map<string, string>} */
					const coalescedPkgGroup = new Map();
					/** @type {Map<string, string>} */
					const coalescedEntry = new Map();
					for (const root of inlinedRoots) {
						const pkgEntries = incomingStaticEntries.get(root.name);
						if (pkgEntries?.size !== 1) continue;
						const [soleEntry] = pkgEntries;
						const baseGroup = groups.get(soleEntry);
						if (baseGroup !== undefined) {
							coalescedPkgGroup.set(root.name, `${baseGroup}|static:${root.name}`);
							coalescedEntry.set(root.name, soleEntry);
						}
					}
					// If an inlined dependency is only imported statically by a single coalesced inlined package,
					// merge its static closure into its owner's chunk.
					for (let changed = true; changed; ) {
						changed = false;
						for (const root of inlinedRoots) {
							const importers = incomingPackages.get(root.name);
							if (importers?.size !== 1) continue;
							const [soleImporter] = importers;
							if (soleImporter === "" || !coalescedPkgGroup.has(soleImporter)) continue;
							const ownerGroup = coalescedPkgGroup.get(soleImporter);
							if (coalescedPkgGroup.get(root.name) !== ownerGroup) {
								coalescedPkgGroup.set(root.name, ownerGroup);
								changed = true;
							}
						}
					}
					// Only modules statically reachable from a package's sole entry join its coalesced chunk;
					// dynamically imported submodules inside an SDK stay lazy and never hoist their externals.
					const coalescedStaticModules = new Map();
					for (const [pkgName, soleEntry] of coalescedEntry) {
						const targetGroup = coalescedPkgGroup.get(pkgName);
						const stack = [soleEntry];
						const seen = new Set();
						while (stack.length > 0) {
							const current = stack.pop();
							if (seen.has(current)) continue;
							seen.add(current);
							const currentRoot = inlinedRootOf(current);
							if (!currentRoot || coalescedPkgGroup.get(currentRoot.name) !== targetGroup) continue;
							coalescedStaticModules.set(current, targetGroup);
							for (const dep of importsOf(current).internal) stack.push(dep);
						}
					}
					// Preserve exact top-level side-effect boundaries when strictExecutionOrder is false: a module only
					// shares a chunk with modules that statically reach the exact same set of isolated side-effect modules.
					if (!strictExecutionOrder && isolated.size > 0) {
						/** @type {Map<string, string[]>} */
						const sideEffectReachMemo = new Map();
						const sideEffectReachOf = (/** @type {string} */ rootId) => {
							const cached = sideEffectReachMemo.get(rootId);
							if (cached !== undefined) return cached;
							const seen = new Set();
							const found = new Set();
							const stack = [rootId];
							while (stack.length > 0) {
								const current = /** @type {string} */ (stack.pop());
								if (seen.has(current)) continue;
								seen.add(current);
								if (isolated.has(current)) found.add(memberName(current));
								for (const dep of importsOf(current).internal) stack.push(dep);
							}
							const sorted = [...found].sort();
							sideEffectReachMemo.set(rootId, sorted);
							return sorted;
						};
						for (const [id, group] of groups) {
							const reached = sideEffectReachOf(id);
							if (reached.length > 0) groups.set(id, `${group}|se:${reached.join(",")}`);
						}
					}
					for (const [id, group] of groups) {
						const root = inlinedRootOf(id);
						if (root) groups.set(id, coalescedStaticModules.get(id) ?? `${group}|${root.name}`);
					}
				},
			},
		],
	});
	/** Legacy first-module chunk identity for each generated non-entry chunk (for compat shims and `_dyn-*` facades). */
	/** @type {Map<string, { label: string, stableHash: string, legacyName: string }>} */
	const legacyInfoByChunk = new Map();
	const chunkLegacyName = (/** @type {{ moduleIds: string[], name: string, exports: string[] }} */ chunk) => {
		const own = chunk.moduleIds
			.map(normalizeId)
			.filter(isBundled)
			.map((id) => /** @type {const} */ ([memberName(id), id]))
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		const first = own[0]?.[0] ?? [...chunk.moduleIds].sort()[0] ?? chunk.name;
		const group = own[0] === undefined ? undefined : groups.get(own[0][1]);
		const label =
			group === undefined ? chunk.name.replace(/[^a-zA-Z0-9.-]/g, "-") : group.slice(0, group.indexOf(":"));
		const key = own.length === 0 ? `runtime:${first}\0${[...chunk.exports].sort().join(",")}` : `module:${first}`;
		const stableHash = stableName(key);
		return { label, stableHash, legacyName: `_${label}-${stableHash}.js` };
	};
	const output = await bundle.generate({
		format: "esm",
		entryFileNames: "[name].js",
		// With `strictExecutionOrder: true`, shared files are named by group and first module.
		// With `strictExecutionOrder: false`, shared files are content-hashed from their output bytes under a distinct
		// `-e<7hex>` suffix so changed output never shares a path with an earlier deferred-init release's cached chunk
		// while keeping `_main-*` / `_lazy-*` prefixes.
		hashCharacters: "hex",
		chunkFileNames: (chunk) => {
			const { label, legacyName } = chunkLegacyName(chunk);
			return strictExecutionOrder ? legacyName : `_${label}-e[hash:7].js`;
		},
		strictExecutionOrder,
		minifyInternalExports: false,
		keepNames: true,
		sourcemap: true,
		codeSplitting: {
			groups: [
				{
					name: (id) => groups.get(normalizeId(id)) ?? null,
					debugName: "compiled modules",
					includeDependenciesRecursively: false,
				},
			],
		},
	});
	await bundle.close();

	const chunks = output.output.filter((item) => item.type === "chunk");
	for (const chunk of chunks) {
		if (!chunk.isEntry) {
			legacyInfoByChunk.set(chunk.fileName, chunkLegacyName(chunk));
		}
	}
	const entryFiles = new Set(chunks.filter((chunk) => chunk.isEntry).map((chunk) => chunk.fileName));
	/**
	 * With `strictExecutionOrder: false`, shared chunks are content-hashed (`-e<7hex>`), so a dynamic `import()` inside
	 * an inlined package targeting a non-entry chunk would change path on every release and break in-place updates from
	 * the previous release. Route dynamic imports of non-entry chunks through a stable `_dyn-<8BASE32>.js` facade that
	 * re-exports from the content-hashed chunk, leaving static imports pointed directly at the content-hashed chunk.
	 * @type {Map<string, string>}
	 */
	const dynamicFacadeByTarget = new Map();
	if (!strictExecutionOrder) {
		const chunkFileSet = new Set(chunks.map((chunk) => chunk.fileName));
		const usedDynamicFacades = new Set();
		for (const chunk of chunks) {
			for (const target of chunk.dynamicImports) {
				if (entryFiles.has(target) || dynamicFacadeByTarget.has(target)) continue;
				const info = legacyInfoByChunk.get(target);
				if (info === undefined) continue;
				const facadeName = `_dyn-${info.stableHash}.js`;
				if (usedDynamicFacades.has(facadeName) || chunkFileSet.has(facadeName)) {
					throw new Error(
						`bundle-package-dist: dynamic target facade ${facadeName} collides with an existing file`,
					);
				}
				usedDynamicFacades.add(facadeName);
				dynamicFacadeByTarget.set(target, facadeName);
			}
		}
	}
	for (const chunk of chunks) {
		// Nothing imports from an entry, so no entry gains an export its module lacks.
		const entryImport = chunk.imports.find((name) => entryFiles.has(name));
		if (entryImport) throw new Error(`bundle-package-dist: ${chunk.fileName} imports the entry ${entryImport}`);
		if (!chunk.isEntry || !chunk.facadeModuleId) continue;
		const facadeTarget = virtualToFile.get(chunk.facadeModuleId) ?? chunk.facadeModuleId;
		const expected = expectedExports.get(normalizeId(facadeTarget)) ?? [];
		const actual = [...chunk.exports].sort();
		if (expected.join(",") !== actual.join(",")) {
			throw new Error(
				`bundle-package-dist: ${chunk.fileName} exports ${actual.join(", ")}, its module ${expected.join(", ")}`,
			);
		}
	}

	// Importing a module's file, statically or following dynamic imports too, reaches the same other modules (and
	// inlined packages) as the module did.
	const footprintOf = footprints(groupingImportsOf);
	const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
	const fileReach = (/** @type {string} */ start, /** @type {boolean} */ dynamic) => {
		const seen = new Set();
		const externals = new Set();
		const stack = [start];
		while (stack.length > 0) {
			const name = /** @type {string} */ (stack.pop());
			if (seen.has(name)) continue;
			seen.add(name);
			const chunk = byName.get(name);
			if (!chunk) continue;
			if (!chunk.isEntry) {
				for (const moduleId of chunk.moduleIds) {
					const root = inlinedRootOf(normalizeId(moduleId));
					if (root) externals.add(root.name);
				}
			}
			for (const imported of dynamic ? [...chunk.imports, ...chunk.dynamicImports] : chunk.imports) {
				if (byName.has(imported)) stack.push(imported);
				// A standalone module is named by its path below dist.
				else externals.add(standalone.has(join(dist, imported)) ? asImported(join(dist, imported)) : imported);
			}
		}
		return [...externals].sort();
	};
	for (const chunk of chunks) {
		if (!chunk.isEntry || !chunk.facadeModuleId) continue;
		const facadeTarget = virtualToFile.get(chunk.facadeModuleId) ?? chunk.facadeModuleId;
		const expected = footprintOf(normalizeId(facadeTarget));
		for (const [kind, actual, wanted] of /** @type {const} */ ([
			["loads", fileReach(chunk.fileName, false), expected.loaded],
			["reaches", fileReach(chunk.fileName, true), expected.reachable],
		])) {
			if (actual.join(",") !== wanted.join(",")) {
				throw new Error(
					`bundle-package-dist: ${chunk.fileName} ${kind} ${actual.join(", ")}; its module ${wanted.join(", ")}`,
				);
			}
		}
	}

	// Shared files first and the entries last, so an entry never names a shared file not written yet. Each file is
	// written whole before it takes its name.
	const ordered = [...output.output].sort(
		(a, b) =>
			Number(entryFiles.has(a.fileName.replace(/\.map$/, ""))) -
			Number(entryFiles.has(b.fileName.replace(/\.map$/, ""))),
	);
	/**
	 * Builds a thin re-export shim pointing to `./<item.fileName>`, plus optional namespace re-exports and no-op `init_*`
	 * exports.
	 * @param {{ fileName: string, exports: string[] }} item
	 * @param {readonly string[]} [noopNames]
	 * @param {readonly string[]} [namespaceNames]
	 * @param {readonly string[]} [reexports]
	 */
	const buildReexportShim = (item, noopNames = [], namespaceNames = [], reexports = []) => {
		/** @type {Map<string, [member: string, specifier: string][]>} */
		const namespaceMembers = new Map();
		/** @type {[name: string, specifier: string][]} */
		const namedReexports = [];
		for (const entry of reexports) {
			const split = entry.indexOf(":");
			if (split <= 0 || split === entry.length - 1) throw new Error(`Invalid compat re-export: ${entry}`);
			const name = entry.slice(0, split);
			const specifier = entry.slice(split + 1);
			const dot = name.indexOf(".");
			if (dot === -1) {
				namedReexports.push([name, specifier]);
				continue;
			}
			const namespace = name.slice(0, dot);
			const member = name.slice(dot + 1);
			if (namespace === "" || member === "" || member.includes(".") || namespaceNames.includes(namespace)) {
				throw new Error(`Invalid compat re-export: ${entry}`);
			}
			namespaceMembers.set(namespace, [...(namespaceMembers.get(namespace) ?? []), [member, specifier]]);
		}
		const namedExports = item.exports.filter((name) => name !== "default" && !namespaceMembers.has(name)).sort();
		const shimLines = [];
		if (namedExports.length > 0) {
			shimLines.push(`export { ${namedExports.join(", ")} } from ${codeStringLiteral(`./${item.fileName}`)};`);
		}
		if (item.exports.includes("default")) {
			shimLines.push(`export { default } from ${codeStringLiteral(`./${item.fileName}`)};`);
		}
		for (const name of namespaceNames) {
			if (!item.exports.includes(name)) {
				shimLines.push(`export * as ${name} from ${codeStringLiteral(`./${item.fileName}`)};`);
			}
		}
		for (const name of noopNames) {
			if (!item.exports.includes(name)) shimLines.push(`export function ${name}() {}`);
		}
		for (const [name, specifier] of namedReexports) {
			if (!item.exports.includes(name)) {
				shimLines.push(`export { ${name} } from ${codeStringLiteral(specifier)};`);
			}
		}
		// A namespace object an earlier build read members from that this build's chunk no longer has: the chunk's own
		// namespace of that name (its members win) plus each missing member from its specifier.
		for (const [namespace, members] of namespaceMembers) {
			const local = `__compat_${namespace}`;
			const properties = [];
			for (const [member, specifier] of members) {
				shimLines.push(`import { ${member} as ${local}_${member} } from ${codeStringLiteral(specifier)};`);
				properties.push(`${member}: ${local}_${member}`);
			}
			if (item.exports.includes(namespace)) {
				shimLines.push(`import { ${namespace} as ${local} } from ${codeStringLiteral(`./${item.fileName}`)};`);
				properties.push(`...${local}`);
			}
			shimLines.push(`export const ${namespace} = Object.freeze({ __proto__: null, ${properties.join(", ")} });`);
		}
		if (shimLines.length === 0) {
			shimLines.push(`import ${codeStringLiteral(`./${item.fileName}`)};`);
			shimLines.push("export {};");
		}
		return `${shimLines.join("\n")}\n`;
	};
	/**
	 * Rewrites literal dynamic `import("./...")` expressions targeting a non-entry chunk in `dynamicFacadeByTarget`
	 * so they load via the chunk's stable `_dyn-<8BASE32>.js` facade while leaving static imports untouched.
	 * @param {string} code
	 * @param {string} importerFile
	 */
	const rewriteDynamicChunkImports = (code, importerFile) => {
		const program = parseAst(code, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
		const fromDir = dirname(join(dist, importerFile));
		/** @type {{ start: number, end: number, replacement: string }[]} */
		const replacements = [];
		walkAst(program, {
			ImportExpression(node) {
				if (node.source?.type !== "Literal" || typeof node.source.value !== "string") return;
				const specifier = node.source.value;
				if (!specifier.startsWith(".")) return;
				const relTarget = toPosix(relative(dist, resolve(fromDir, specifier)));
				const facadeName = dynamicFacadeByTarget.get(relTarget);
				if (facadeName === undefined) return;
				const facadeRel = toPosix(relative(fromDir, join(dist, facadeName)));
				replacements.push({
					start: node.source.start,
					end: node.source.end,
					replacement: codeStringLiteral(facadeRel.startsWith(".") ? facadeRel : `./${facadeRel}`),
				});
			},
		});
		if (replacements.length === 0) return code;
		replacements.sort((a, b) => b.start - a.start);
		let rewritten = code;
		for (const { start, end, replacement } of replacements) {
			rewritten = `${rewritten.slice(0, start)}${replacement}${rewritten.slice(end)}`;
		}
		return rewritten;
	};
	/** @type {Record<string, string>} */
	const facades = {};
	/** @type {Set<string>} */
	const writtenShims = new Set();
	for (const item of ordered) {
		const path = join(dist, item.fileName);
		let contents = item.type === "chunk" ? item.code : item.source;
		if (item.type === "chunk" && item.isEntry && item.facadeModuleId) {
			const facadeTarget = virtualToFile.get(item.facadeModuleId);
			if (facadeTarget !== undefined) {
				const original = sources.get(normalizeId(facadeTarget)) ?? "";
				if (original.startsWith("#!") && !contents.startsWith("#!")) {
					const nl = original.indexOf("\n");
					const shebang = nl === -1 ? original : original.slice(0, nl + 1);
					contents = `${shebang}${contents}`;
				}
			}
		}
		if (item.type === "chunk" && contents.includes(MODULE_URL_MARKER)) {
			const fromDir = dirname(path);
			contents = contents.replace(new RegExp(`"${MODULE_URL_MARKER}([^"]*)"`, "g"), (_, rel) => {
				const target = relative(fromDir, join(dist, rel)).split(sep).map(encodeURIComponent).join("/");
				return `new URL(${codeStringLiteral(target.startsWith(".") ? target : `./${target}`)}, import.meta.url).href`;
			});
			if (contents.includes(MODULE_URL_MARKER)) {
				throw new Error(`bundle-package-dist: ${item.fileName} names a module URL the build could not replace`);
			}
		}
		if (
			item.type === "chunk" &&
			dynamicFacadeByTarget.size > 0 &&
			item.dynamicImports.some((target) => dynamicFacadeByTarget.has(target))
		) {
			contents = rewriteDynamicChunkImports(contents, item.fileName);
		}
		/** @type {{ shimPath: string, shimContents: string, shimName: string }[]} */
		const extraShims = [];
		if (item.type === "chunk" && !item.isEntry) {
			const legacyName = legacyInfoByChunk.get(item.fileName)?.legacyName ?? item.fileName;
			const compatNames = (compatNoopExports[legacyName] ?? []).filter((name) => !item.exports.includes(name));
			const compatNamespaces = (compatNamespaceExports[legacyName] ?? []).filter(
				(name) => !item.exports.includes(name),
			);
			if (legacyName === item.fileName && compatNames.length > 0) {
				const stubs = `${compatNames.map((name) => `export function ${name}() {}`).join("\n")}\n`;
				const mapComment = /\n\/\/# sourceMappingURL=[^\r\n]*\s*$/;
				contents = mapComment.test(contents)
					? contents.replace(mapComment, (match) => `\n${stubs}${match.trimStart()}`)
					: `${contents}\n${stubs}`;
			} else if (
				legacyName !== item.fileName &&
				(Object.hasOwn(compatNoopExports, legacyName) || Object.hasOwn(compatNamespaceExports, legacyName))
			) {
				extraShims.push({
					shimPath: join(dist, legacyName),
					shimContents: buildReexportShim(item, compatNames, compatNamespaces),
					shimName: legacyName,
				});
			}
			for (const aliasName of compatAliases[legacyName] ?? []) {
				if (aliasName === item.fileName) continue;
				extraShims.push({
					shimPath: join(dist, aliasName),
					shimContents: buildReexportShim(
						item,
						compatNoopExports[aliasName],
						compatNamespaceExports[aliasName] ?? compatNamespaces,
						compatReexports[aliasName],
					),
					shimName: aliasName,
				});
			}
			const dynamicFacade = dynamicFacadeByTarget.get(item.fileName);
			if (dynamicFacade !== undefined) {
				extraShims.push({
					shimPath: join(dist, dynamicFacade),
					shimContents: buildReexportShim(
						item,
						compatNoopExports[dynamicFacade],
						compatNamespaceExports[dynamicFacade],
						compatReexports[dynamicFacade],
					),
					shimName: dynamicFacade,
				});
			}
		}
		mkdirSync(dirname(path), { recursive: true });
		const mode = fileModeIfPresent(path);
		const bundlePath = `${path}.bundle`;
		const bundleFd = openSync(bundlePath, "w");
		try {
			if (process.platform !== "win32" && mode !== undefined && (mode & 0o111) !== 0) {
				fchmodSync(bundleFd, fstatSync(bundleFd).mode | (mode & 0o111));
			}
			writeFileSync(bundleFd, contents);
		} finally {
			closeSync(bundleFd);
		}
		renameSync(bundlePath, path);
		for (const shim of extraShims) {
			writeFileSync(`${shim.shimPath}.bundle`, shim.shimContents);
			renameSync(`${shim.shimPath}.bundle`, shim.shimPath);
			writtenShims.add(shim.shimName);
		}
		if (item.type === "chunk" && item.isEntry) {
			facades[item.fileName] = digest(Buffer.from(contents));
			// tsc's map of the module the facade replaced describes a file the package no longer has there.
			rmSync(`${path}.map`, { force: true });
		}
	}
	// Shared files an earlier bundle wrote that this one did not.
	const written = new Set([...output.output.map((item) => item.fileName), ...writtenShims]);
	for (const name of readdirSync(dist)) {
		if (isSharedFile(name) && !written.has(name)) rmSync(join(dist, name), { force: true });
	}
	if (manifest.exports) writeModulesCopy(dist, compiledDir, standalone);
	mkdirSync(cacheDir, { recursive: true });
	writeFileSync(stateFile, JSON.stringify({ facades }));
	const shared = chunks.filter((chunk) => !chunk.isEntry).length;
	(options.log ?? console.log)(
		`bundle-package-dist: ${manifest.name}: ${sources.size} modules into ${shared} shared files`,
	);
}

/** A relative specifier of a JSON file in a static or dynamic import: the quote, then the specifier. */
const JSON_IMPORT = /((?:\bfrom|\bimport)\s*\(?\s*)(["'])(\.\.?\/[^"'\r\n]*\.json)\2/g;

/**
 * Writes the package's compiled modules, one file each as tsc wrote them, under `dist/_modules/`, beside the files
 * they read (the package's other files in `dist`, copied), each with tsc's source map beside it. A JSON file a module
 * imports stays only in `dist`, and the copy imports it from there.
 * @param {string} dist
 * @param {string} compiledDir The saved compiled modules.
 * @param {Set<string>} standalone
 */
function writeModulesCopy(dist, compiledDir, standalone) {
	const modules = join(dist, MODULES_DIRECTORY);
	rmSync(modules, { recursive: true, force: true });
	/** @type {string[]} */
	const files = [];
	/** @param {string} directory */
	const collect = (directory) => {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (directory === dist && (entry.name === MODULES_DIRECTORY || isSharedFile(entry.name))) continue;
			if (entry.isDirectory()) collect(path);
			// Declarations stay in dist; a module's map is written with it.
			else if (!/\.d\.ts$|\.map$/.test(entry.name)) files.push(path);
		}
	};
	collect(dist);
	/** @param {string} target @param {string | Buffer} contents */
	const write = (target, contents) => {
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(`${target}.bundle`, contents);
		renameSync(`${target}.bundle`, target);
	};
	/** JSON files the modules import, which the copy leaves in dist. */
	const importedJson = new Set();
	for (const path of files.filter((file) => file.endsWith(".js"))) {
		const target = join(modules, relative(dist, path));
		const source = standalone.has(path) ? path : join(compiledDir, relative(dist, path));
		const code = readFileSync(source, "utf8").replace(JSON_IMPORT, (_, keyword, quote, specifier) => {
			const json = join(dirname(path), specifier);
			if (!existsSync(json)) return `${keyword}${quote}${specifier}${quote}`;
			importedJson.add(json);
			const fromCopy = toPosix(relative(dirname(target), json));
			return `${keyword}${quote}${fromCopy.startsWith(".") ? fromCopy : `./${fromCopy}`}${quote}`;
		});
		const map = readOptionalUtf8(`${source}.map`) ?? "";
		const withoutMapUrl = code.replace(/\n\/\/# sourceMappingURL=[^\r\n]*\s*$/, "\n");
		if (map === "") {
			write(target, withoutMapUrl);
			continue;
		}
		const parsed = JSON.parse(map);
		// Its sources are named relative to the map, one directory deeper now.
		parsed.sources = parsed.sources.map((/** @type {string} */ name) => (isAbsolute(name) ? name : `../${name}`));
		write(`${target}.map`, JSON.stringify(parsed));
		write(target, `${withoutMapUrl}//# sourceMappingURL=${basename(target)}.map\n`);
	}
	for (const path of files) {
		if (path.endsWith(".js") || importedJson.has(path)) continue;
		write(join(modules, relative(dist, path)), readFileSync(path));
	}
}

/**
 * Checks that each export of the package names its compiled module under `dist/_modules/` with the `module` and
 * `browser` conditions, ahead of `import`, which names the bundled file.
 * @param {Record<string, string | Record<string, string>>} exportsMap
 */
function checkExports(exportsMap) {
	for (const [key, value] of Object.entries(exportsMap)) {
		if (typeof value === "string") {
			if (value.startsWith("./dist/"))
				throw new Error(`bundle-package-dist: export "${key}" must name its compiled module for bundlers`);
			continue;
		}
		if (!value.import?.startsWith("./dist/")) continue;
		const expected = `./dist/${MODULES_DIRECTORY}/${value.import.slice("./dist/".length)}`;
		const names = Object.keys(value);
		for (const condition of ["module", "browser"]) {
			if (value[condition] !== expected || names.indexOf(condition) > names.indexOf("import")) {
				throw new Error(
					`bundle-package-dist: export "${key}" must name ${expected} as "${condition}", before "import"`,
				);
			}
		}
	}
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const list = (/** @type {string} */ flag) =>
		process.argv
			.slice(2)
			.filter((arg) => arg.startsWith(`--${flag}=`))
			.flatMap((arg) => arg.slice(flag.length + 3).split(","))
			.filter(Boolean);
	const dist = process.argv
		.slice(2)
		.find((arg) => arg.startsWith("--dist="))
		?.slice("--dist=".length);
	const strictExecutionOrder = !process.argv.slice(2).includes("--no-strict-execution-order");
	/** @type {Record<string, string[]>} */
	const compatNoopExports = {};
	/** @type {Record<string, string[]>} */
	const compatNamespaceExports = {};
	/** @type {Record<string, string[]>} */
	const compatAliases = {};
	/** @type {Record<string, string[]>} */
	const compatReexports = {};
	const parseKeyedListFlag = (/** @type {string} */ prefix, /** @type {Record<string, string[]>} */ target) => {
		for (const arg of process.argv.slice(2)) {
			if (!arg.startsWith(prefix)) continue;
			for (const entry of arg.slice(prefix.length).split(";").filter(Boolean)) {
				const sepIndex = entry.indexOf(":");
				if (sepIndex <= 0) continue;
				const file = entry.slice(0, sepIndex);
				const names = entry
					.slice(sepIndex + 1)
					.split(",")
					.filter(Boolean);
				if (names.length > 0) target[file] = [...(target[file] ?? []), ...names];
			}
		}
	};
	parseKeyedListFlag("--compat-noop-exports=", compatNoopExports);
	parseKeyedListFlag("--compat-namespace-exports=", compatNamespaceExports);
	parseKeyedListFlag("--compat-aliases=", compatAliases);
	parseKeyedListFlag("--compat-reexports=", compatReexports);
	await bundlePackageDist(process.cwd(), {
		standalone: list("standalone"),
		isolate: list("isolate"),
		inline: list("inline"),
		dist,
		strictExecutionOrder,
		compatNoopExports,
		compatNamespaceExports,
		compatAliases,
		compatReexports,
	});
}
