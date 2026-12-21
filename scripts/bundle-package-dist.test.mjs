import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { assignGroups, bundlePackageDist, isSharedFile } from "./bundle-package-dist.mjs";
import { checkRelease, recordRelease } from "./in-place-update-exports.mjs";

const roots = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** Canonical temp root so tests do not inherit macOS `/var -> /private/var` as an uncanonicalized root. */
function tempRoot(prefix) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	roots.push(root);
	return root;
}

/** Writes `files` (path below `root` to contents) under a fresh directory. */
function writeTree(root, files) {
	for (const [path, contents] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), contents);
	}
}

/**
 * A compiled package: entries, a deep path, a module only a dynamic import reaches and that loads a package the entry
 * does not, `import.meta.url` users, a type-only module and a module kept standalone (which, like another package, is
 * evaluated when the shared file importing it loads, so it has no side effects). Each other module body records its
 * evaluation in `globalThis.order`, each fixture package its load in `globalThis.loaded`.
 */
function fixture() {
	const root = tempRoot("bundle-package-dist-");
	writeTree(root, {
		"node_modules/light-pkg/package.json": JSON.stringify({ name: "light-pkg", type: "module", main: "index.js" }),
		"node_modules/light-pkg/index.js": `(globalThis.loaded ??= []).push("light-pkg");\nexport const light = 1;\n`,
		"node_modules/heavy-pkg/package.json": JSON.stringify({ name: "heavy-pkg", type: "module", main: "index.js" }),
		"node_modules/heavy-pkg/index.js": `(globalThis.loaded ??= []).push("heavy-pkg");\nexport const heavy = 1;\n`,
		"pkg/package.json": JSON.stringify({
			name: "fixture",
			type: "module",
			main: "./dist/index.js",
			exports: {
				".": { module: "./dist/_modules/index.js", browser: "./dist/_modules/index.js", import: "./dist/index.js" },
				"./extra": {
					module: "./dist/_modules/extra.js",
					browser: "./dist/_modules/extra.js",
					import: "./dist/extra.js",
				},
				"./deep/*": {
					module: "./dist/_modules/deep/*.js",
					browser: "./dist/_modules/deep/*.js",
					import: "./dist/deep/*.js",
				},
			},
		}),
		"pkg/dist/log.js": `export function log(name) {\n\t(globalThis.order ??= []).push(name);\n}\n`,
		"pkg/dist/types.js": "export {};\n",
		"pkg/dist/shared.js": `import { log } from "./log.js";\nimport "light-pkg";\nlog("shared");\nexport const shared = { count: 0 };\nexport class Shared {}\n`,
		"pkg/dist/standalone.js": "export const standaloneUrl = import.meta.url;\n",
		"pkg/dist/index.js": [
			`import { log } from "./log.js";`,
			`import { shared, Shared } from "./shared.js";`,
			`import { standaloneUrl } from "./standalone.js";`,
			`import { nestedAssetUrl } from "./nested/asset-user.js";`,
			`import { exists } from "./fs-user.js";`,
			`export * from "./types.js";`,
			`log("index");`,
			`export { shared, Shared, standaloneUrl, nestedAssetUrl, exists };`,
			`export const assetUrl = new URL("./asset.txt", import.meta.url).href;`,
			`export const loadHeavy = () => import("./heavy-user.js");`,
			`export default "index-default";`,
			"",
		].join("\n"),
		"pkg/dist/extra.js": `import { log } from "./log.js";\nimport { shared, Shared } from "./shared.js";\nlog("extra");\nexport { shared, Shared };\n`,
		"pkg/dist/heavy-user.js": `import "heavy-pkg";\nimport { log } from "./log.js";\nimport { shared } from "./shared.js";\nlog("heavy-user");\nexport const sharedFromHeavy = shared;\n`,
		"pkg/dist/fs-user.js": `import { existsSync } from "node:fs";\nexport const exists = existsSync;\n`,
		"pkg/dist/nested/asset-user.js": `export const nestedAssetUrl = new URL("./data.txt", import.meta.url).href;\n`,
		"loads.mjs": [
			`import { registerHooks } from "node:module";`,
			`globalThis.urls = [];`,
			`registerHooks({ load(url, context, next) { globalThis.urls.push(url); return next(url, context); } });`,
			`await import("fixture");`,
			`await import("fixture/extra");`,
			`await import("fixture/deep/thing");`,
			"",
		].join("\n"),
		"pkg/dist/deep/thing.js": `import { log } from "../log.js";\nlog("deep-thing");\nexport const thingUrl = import.meta.url;\n`,
		// Two modules with functions and classes of the same names, which a shared file holds side by side.
		"pkg/dist/deep/named.js": "export function classify() {}\nexport class Stream {}\n",
		"pkg/dist/deep/named-again.js":
			"function classify() {}\nclass Stream {}\nexport const again = [classify, Stream];\n",
		// A module as tsc writes it with its source map, importing a JSON file.
		"pkg/dist/deep/answer.js": `import values from "../data/values.json" with { type: "json" };\nexport const answer = values.answer;\n//# sourceMappingURL=answer.js.map\n`,
		"pkg/dist/deep/answer.js.map": JSON.stringify({
			version: 3,
			file: "answer.js",
			sourceRoot: "",
			sources: ["../../src/deep/answer.ts"],
			names: [],
			mappings: "AAAA;AACA",
		}),
		"pkg/dist/data/values.json": JSON.stringify({ answer: 42 }),
	});
	return { root, pkg: join(root, "pkg") };
}

/** Runs `script` in a fresh process with `module` imported as `m`, and returns what it prints as JSON. */
function inChild(module, script) {
	const source = `const m = await import(${JSON.stringify(pathToFileURL(module).href)});\n${script}`;
	return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", source], { encoding: "utf8" }));
}

const bundle = (pkg) => bundlePackageDist(pkg, { standalone: ["standalone.js"], log: () => {} });
/** Makes the fixture package importable by its name from `root`. */
const linkPackage = (root, pkg) => symlinkSync(pkg, join(root, "node_modules", "fixture"), "junction");
const sharedFiles = (pkg) =>
	readdirSync(join(pkg, "dist")).filter((name) => name.startsWith("_") && name.endsWith(".js"));

test("modules run in the same order and with the same exports as before bundling", async () => {
	const { pkg, root } = fixture();
	const unbundled = join(root, "unbundled");
	cpSync(pkg, unbundled, { recursive: true });
	await bundle(pkg);
	const report = "process.stdout.write(JSON.stringify({ order: globalThis.order, keys: Object.keys(m).sort() }));";
	for (const path of ["dist/index.js", "dist/extra.js", "dist/deep/thing.js", "dist/heavy-user.js"]) {
		assert.deepEqual(inChild(join(pkg, path), report), inChild(join(unbundled, path), report), path);
	}
	assert.deepEqual(inChild(join(pkg, "dist/index.js"), report), {
		order: ["shared", "index"],
		keys: ["Shared", "assetUrl", "default", "exists", "loadHeavy", "nestedAssetUrl", "shared", "standaloneUrl"],
	});
});

test("importing a module loads only the packages its own graph imports", async () => {
	const { pkg } = fixture();
	await bundle(pkg);
	const loaded = "process.stdout.write(JSON.stringify(globalThis.loaded ?? []));";
	assert.deepEqual(inChild(join(pkg, "dist/index.js"), loaded), ["light-pkg"]);
	// Neither a module that imports no package nor one beside it in the main entry's graph loads the entry's packages.
	assert.deepEqual(inChild(join(pkg, "dist/deep/thing.js"), loaded), []);
	assert.deepEqual(inChild(join(pkg, "dist/nested/asset-user.js"), loaded), []);
	// heavy-user imports "heavy-pkg" before "./shared.js" (which imports "light-pkg"), matching unbundled ESM order.
	assert.deepEqual(inChild(join(pkg, "dist/heavy-user.js"), loaded), ["heavy-pkg", "light-pkg"]);
});

test("every path of a module reaches one instance", async () => {
	const { pkg } = fixture();
	await bundle(pkg);
	const result = inChild(
		join(pkg, "dist/index.js"),
		`const base = ${JSON.stringify(pathToFileURL(join(pkg, "dist/")).href)};
		const other = await import(base + "extra.js");
		const heavy = await m.loadHeavy();
		process.stdout.write(JSON.stringify({ sameObject: other.shared === m.shared, sameClass: other.Shared === m.Shared,
			fromLazy: heavy.sharedFromHeavy === m.shared, order: globalThis.order }));`,
	);
	assert.deepEqual(result, {
		sameObject: true,
		sameClass: true,
		fromLazy: true,
		order: ["shared", "index", "extra", "heavy-user"],
	});
});

test("a package only a dynamic import reaches loads when that import runs, not with the entry", async () => {
	const { pkg } = fixture();
	await bundle(pkg);
	const result = inChild(
		join(pkg, "dist/index.js"),
		`const before = [...globalThis.loaded]; await m.loadHeavy(); process.stdout.write(JSON.stringify({ before, after: globalThis.loaded }));`,
	);
	assert.deepEqual(result, { before: ["light-pkg"], after: ["light-pkg", "heavy-pkg"] });
	for (const name of sharedFiles(pkg).filter((file) => file.startsWith("_main-"))) {
		assert.doesNotMatch(readFileSync(join(pkg, "dist", name), "utf8"), /heavy-pkg/);
	}
});

test("import.meta.url stays each module's own file, and a standalone module keeps its compiled file", async () => {
	const { pkg } = fixture();
	const standalone = readFileSync(join(pkg, "dist/standalone.js"), "utf8");
	await bundle(pkg);
	const dist = pathToFileURL(join(pkg, "dist")).href;
	assert.deepEqual(
		inChild(
			join(pkg, "dist/index.js"),
			"process.stdout.write(JSON.stringify([m.assetUrl, m.nestedAssetUrl, m.standaloneUrl]));",
		),
		[`${dist}/asset.txt`, `${dist}/nested/data.txt`, `${dist}/standalone.js`],
	);
	assert.equal(
		inChild(join(pkg, "dist/deep/thing.js"), "process.stdout.write(JSON.stringify(m.thingUrl));"),
		`${dist}/deep/thing.js`,
	);
	assert.equal(readFileSync(join(pkg, "dist/standalone.js"), "utf8"), standalone);
});

test("a module that reaches no Node built-in module still bundles for a browser", async () => {
	const { pkg } = fixture();
	await bundle(pkg);
	const esbuild = await import("esbuild");
	const result = await esbuild.build({
		entryPoints: [join(pkg, "dist/nested/asset-user.js")],
		bundle: true,
		platform: "browser",
		format: "esm",
		write: false,
		logLevel: "silent",
	});
	assert.deepEqual(result.errors, []);
	assert.match(result.outputFiles[0]?.text ?? "", /data\.txt/);
});

test("bundlers get the package's compiled modules, one file each, and Node never loads them", async () => {
	const { root, pkg } = fixture();
	const unbundled = join(root, "unbundled");
	cpSync(pkg, unbundled, { recursive: true });
	await bundle(pkg);
	linkPackage(root, pkg);
	const esbuild = await import("esbuild");
	/** The bundled output of `export { names } from "<specifier>"` as a bundler targeting `platform` builds it. */
	const bundleImport = async (specifier, names, platform) => {
		const result = await esbuild.build({
			stdin: { contents: `export { ${names} } from ${JSON.stringify(specifier)};`, resolveDir: root, loader: "js" },
			bundle: true,
			minify: true,
			platform,
			format: "esm",
			write: false,
			logLevel: "silent",
			external: ["light-pkg", "heavy-pkg"],
		});
		return result.outputFiles[0]?.text ?? "";
	};
	for (const platform of ["browser", "node"]) {
		const viaPackage = await bundleImport("fixture/extra", "Shared", platform);
		assert.equal(viaPackage, await bundleImport(join(unbundled, "dist/extra.js"), "Shared", platform), platform);
		assert.doesNotMatch(viaPackage, /__esmMin|init_/);
	}
	const loaded = inChild(
		join(root, "loads.mjs"),
		"process.stdout.write(JSON.stringify(globalThis.urls.filter((url) => url.includes('/dist/_modules/'))));",
	);
	assert.deepEqual(loaded, []);
});

test("a package whose exports do not name its compiled modules for bundlers is not bundled", async () => {
	const { pkg } = fixture();
	const manifestPath = join(pkg, "package.json");
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	manifest.exports["."] = {
		import: "./dist/index.js",
		module: "./dist/_modules/index.js",
		browser: "./dist/_modules/index.js",
	};
	writeFileSync(manifestPath, JSON.stringify(manifest));
	await assert.rejects(
		bundle(pkg),
		/export "\." must name \.\/dist\/_modules\/index\.js as "module", before "import"/,
	);
	manifest.exports["."] = "./dist/index.js";
	writeFileSync(manifestPath, JSON.stringify(manifest));
	await assert.rejects(bundle(pkg), /export "\." must name its compiled module for bundlers/);
});

test("a package bundled in is one copy, loaded from the shared files instead of its own", async () => {
	const { root, pkg } = fixture();
	writeTree(root, {
		"node_modules/inline-pkg/package.json": JSON.stringify({
			name: "inline-pkg",
			type: "module",
			exports: { ".": "./index.js", "./sub": "./sub.js" },
		}),
		"node_modules/inline-pkg/registry.js": "export const registry = new Map();\n",
		"node_modules/inline-pkg/index.js": `export { registry } from "./registry.js";\nexport default "inline-default";\n`,
		"node_modules/inline-pkg/sub.js": `import { registry } from "./registry.js";\nexport const register = (key) => registry.set(key, true);\n`,
		"pkg/dist/vendor.js": `export * from "inline-pkg";\nexport { default } from "inline-pkg";\n`,
		"pkg/dist/vendor-sub.js": `export * from "inline-pkg/sub";\n`,
	});
	await bundlePackageDist(pkg, { standalone: ["standalone.js"], inline: ["inline-pkg"], log: () => {} });
	const result = inChild(
		join(pkg, "dist/vendor.js"),
		`const { register } = await import(${JSON.stringify(pathToFileURL(join(pkg, "dist/vendor-sub.js")).href)});
		register("key");
		process.stdout.write(JSON.stringify({ shared: m.registry.has("key"), fallback: m.default, keys: Object.keys(m).sort() }));`,
	);
	assert.deepEqual(result, { shared: true, fallback: "inline-default", keys: ["default", "registry"] });
	for (const name of sharedFiles(pkg)) {
		assert.doesNotMatch(readFileSync(join(pkg, "dist", name), "utf8"), /from "inline-pkg/);
	}
	assert.doesNotMatch(readFileSync(join(pkg, "dist/vendor.js"), "utf8"), /inline-pkg/);
});

test("dynamic self-imports in an inlined package use neutral export conditions", async () => {
	const { root, pkg } = fixture();
	writeTree(root, {
		"node_modules/conditional-sdk/package.json": JSON.stringify({
			name: "conditional-sdk",
			type: "module",
			exports: {
				".": "./index.js",
				"./helper": { node: "./node.js", module: "./node.js", default: "./neutral.js" },
			},
		}),
		"node_modules/conditional-sdk/index.js": `export const load = () => import("conditional-sdk/helper");\n`,
		"node_modules/conditional-sdk/node.js": `export { platform } from "node:os";\n`,
		"node_modules/conditional-sdk/neutral.js": `globalThis.helperLoaded = true;\nexport const platform = () => "neutral";\n`,
		"pkg/dist/vendor.js": `export { load } from "conditional-sdk";\n`,
	});
	await bundlePackageDist(pkg, { inline: ["conditional-sdk"], strictExecutionOrder: false, log: () => {} });
	const result = inChild(
		join(pkg, "dist/vendor.js"),
		`console.log(JSON.stringify([globalThis.helperLoaded ?? false, (await m.load()).platform()]));`,
	);
	assert.deepEqual(result, [false, "neutral"]);
});

test("shared files are named by their group and first module, the same in every build", async () => {
	const first = fixture();
	const second = fixture();
	await bundle(first.pkg);
	await bundle(second.pkg);
	const names = sharedFiles(first.pkg).sort();
	assert.deepEqual(names, sharedFiles(second.pkg).sort());
	for (const name of names) assert.match(name, /^_(main|lazy|rolldown-runtime)-[A-Z2-7]{8}\.js$/);
	assert.ok(names.some((name) => name.startsWith("_main-")));
});

test("bundling again after an incremental compile keeps the unchanged modules and takes the changed one", async () => {
	const { pkg } = fixture();
	await bundle(pkg);
	const names = sharedFiles(pkg).sort();
	const index = readFileSync(join(pkg, "dist/index.js"), "utf8");
	await bundle(pkg);
	assert.equal(readFileSync(join(pkg, "dist/index.js"), "utf8"), index, "bundling bundled output changes nothing");
	// tsc rewrites only the module whose source changed.
	writeFileSync(
		join(pkg, "dist/extra.js"),
		`import { log } from "./log.js";\nimport { shared, Shared } from "./shared.js";\nlog("extra");\nexport { shared, Shared };\nexport const added = 2;\n`,
	);
	await bundle(pkg);
	// A shared file keeps its name when its modules' code changes.
	assert.deepEqual(sharedFiles(pkg).sort(), names);
	const result = inChild(
		join(pkg, "dist/extra.js"),
		`const index = await import(${JSON.stringify(pathToFileURL(join(pkg, "dist/index.js")).href)});
		process.stdout.write(JSON.stringify({ added: m.added, same: index.shared === m.shared, order: globalThis.order }));`,
	);
	assert.deepEqual(result, { added: 2, same: true, order: ["shared", "extra", "index"] });
});

test("modules share a group only with modules of the same tier that need the same other modules", () => {
	const none = { dynamicInternal: [], dynamicExternal: [] };
	const graph = {
		"/d/index.js": { internal: ["/d/a.js", "/d/leaf.js"], external: ["light"], ...none },
		"/d/a.js": { internal: [], external: ["node:fs"], ...none },
		"/d/leaf.js": { internal: [], external: [], ...none },
		"/d/loader.js": { internal: [], external: [], dynamicInternal: ["/d/provider.js"], dynamicExternal: [] },
		"/d/lazy-helper.js": { internal: ["/d/a.js"], external: [], ...none },
		"/d/provider.js": { internal: ["/d/lazy-helper.js"], external: ["heavy-sdk"], ...none },
		"/d/uses-provider.js": { internal: ["/d/provider.js"], external: [], ...none },
	};
	const groups = assignGroups(Object.keys(graph), ["/d/index.js"], (id) => graph[id]);
	assert.deepEqual(Object.fromEntries(groups), {
		"/d/index.js": "main:light,node:fs;light,node:fs",
		"/d/a.js": "main:node:fs;node:fs",
		"/d/leaf.js": "main:;",
		"/d/loader.js": "lazy:;heavy-sdk,node:fs",
		"/d/lazy-helper.js": "lazy:node:fs;node:fs",
		"/d/provider.js": "lazy:heavy-sdk,node:fs;heavy-sdk,node:fs",
		"/d/uses-provider.js": "lazy:heavy-sdk,node:fs;heavy-sdk,node:fs",
	});
});

test("functions and classes keep their names when a shared file holds two of the same name", async () => {
	const { pkg } = fixture();
	await bundle(pkg);
	const names = (path, values) =>
		inChild(join(pkg, path), `process.stdout.write(JSON.stringify(${values}.map((value) => value.name)));`);
	assert.deepEqual(names("dist/deep/named.js", "[m.classify, m.Stream]"), ["classify", "Stream"]);
	assert.deepEqual(names("dist/deep/named-again.js", "m.again"), ["classify", "Stream"]);
});

test("the package ships each source map once, named by the file it describes, and each imported JSON file once", async () => {
	const { root, pkg } = fixture();
	await bundle(pkg);
	const dist = join(pkg, "dist");
	const files = readdirSync(dist, { recursive: true, encoding: "utf8" }).map((name) => name.split(sep).join("/"));
	for (const map of files.filter((name) => name.endsWith(".map"))) {
		const described = readFileSync(join(dist, map.slice(0, -".map".length)), "utf8");
		assert.equal(/\/\/# sourceMappingURL=(\S+)\s*$/.exec(described)?.[1], map.split("/").at(-1), map);
	}
	// The copy bundlers read keeps the module's map, which still names the module's source.
	const map = JSON.parse(readFileSync(join(dist, "_modules/deep/answer.js.map"), "utf8"));
	assert.equal(resolve(dist, "_modules/deep", map.sources[0]), join(pkg, "src/deep/answer.ts"));
	assert.deepEqual(
		files.filter((name) => name.endsWith(".json")),
		["data/values.json"],
	);
	// Node and bundlers both still read the JSON file.
	assert.equal(inChild(join(dist, "deep/answer.js"), "process.stdout.write(JSON.stringify(m.answer));"), 42);
	linkPackage(root, pkg);
	const esbuild = await import("esbuild");
	const result = await esbuild.build({
		stdin: { contents: 'export { answer } from "fixture/deep/answer";', resolveDir: root, loader: "js" },
		bundle: true,
		platform: "browser",
		format: "esm",
		write: false,
		metafile: true,
		logLevel: "silent",
	});
	assert.ok(Object.keys(result.metafile.inputs).some((input) => input.endsWith("pkg/dist/_modules/deep/answer.js")));
	assert.match(result.outputFiles[0]?.text ?? "", /answer: 42/);
});

test("single-entry inlined packages coalesce their static modules into one chunk while keeping dynamic submodules lazy", async () => {
	const { root, pkg } = fixture();
	// Multi-file inlined SDK with distinct Node builtins across its static modules + a dynamic-only submodule.
	writeTree(root, {
		"node_modules/fake-sdk/package.json": JSON.stringify({
			name: "fake-sdk",
			type: "module",
			exports: { ".": "./index.mjs" },
		}),
		"node_modules/fake-sdk/index.mjs": `import { a } from "./a.mjs";\nimport { b } from "./b.mjs";\nexport class FakeClient { run() { return a() + ":" + b(); } }\nexport const loadDynamic = () => import("./dyn.mjs");\n`,
		"node_modules/fake-sdk/a.mjs": `import { basename } from "node:path";\nexport function a() { return basename("/x/y"); }\n`,
		"node_modules/fake-sdk/b.mjs": `import { platform } from "node:os";\nexport function b() { return typeof platform(); }\n`,
		"node_modules/fake-sdk/dyn.mjs": `import { readFileSync } from "node:fs";\nexport const hasFs = typeof readFileSync === "function";\n`,
		"pkg/dist/api-a.js": `import { FakeClient, loadDynamic } from "fake-sdk";\nexport { FakeClient, loadDynamic };\n`,
		"pkg/dist/api-b.js": `import { FakeClient, loadDynamic } from "fake-sdk";\nexport { FakeClient, loadDynamic };\n`,
	});
	const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
	manifest.exports["./api-a"] = {
		module: "./dist/_modules/api-a.js",
		browser: "./dist/_modules/api-a.js",
		import: "./dist/api-a.js",
	};
	manifest.exports["./api-b"] = {
		module: "./dist/_modules/api-b.js",
		browser: "./dist/_modules/api-b.js",
		import: "./dist/api-b.js",
	};
	writeFileSync(join(pkg, "package.json"), JSON.stringify(manifest));

	await bundlePackageDist(pkg, { inline: ["fake-sdk"], log: () => {} });
	const sdkChunks = sharedFiles(pkg).filter((name) =>
		readFileSync(join(pkg, "dist", name), "utf8").includes("FakeClient"),
	);
	assert.equal(sdkChunks.length, 1, `expected single coalesced fake-sdk chunk, got ${sdkChunks.join(", ")}`);
	// Dynamic-only submodule stays out of the static chunk (never hoists node:fs into static imports).
	assert.equal(
		readFileSync(join(pkg, "dist", sdkChunks[0]), "utf8").includes("node:fs"),
		false,
		"dynamic submodule must not hoist node:fs into the static SDK chunk",
	);
	const result = inChild(
		join(pkg, "dist/api-a.js"),
		`const b = await import(${JSON.stringify(pathToFileURL(join(pkg, "dist/api-b.js")).href)});
		process.stdout.write(JSON.stringify({ sameClass: m.FakeClient === b.FakeClient, out: new m.FakeClient().run() }));`,
	);
	assert.deepEqual(result, { sameClass: true, out: "y:string" });
	// Modules that do not import fake-sdk must not load fake-sdk's chunk.
	const unrelated = inChild(
		join(pkg, "dist/deep/thing.js"),
		`process.stdout.write(JSON.stringify(typeof m.thingUrl));`,
	);
	assert.equal(unrelated, "string");
	const thingCode = readFileSync(join(pkg, "dist/deep/thing.js"), "utf8");
	assert.equal(thingCode.includes(sdkChunks[0]), false, "unrelated entry must not import fake-sdk chunk");
});

test("strictExecutionOrder: false uses content-hashed chunks, isolates side effects, preserves shebangs, and supports in-place updates from strictExecutionOrder: true", async () => {
	const { pkg } = fixture();
	// Add a bin entry with shebang and a side-effectful module sharing an external footprint with a pure sibling.
	writeTree(pkg, {
		"dist/cli-entry.js": `#!/usr/bin/env node\nimport { shared } from "./shared.js";\nexport const cliShared = shared;\n`,
		"dist/pure-sibling.js": `import { shared } from "./shared.js";\nexport const pureVal = shared.count + 1;\n`,
		"dist/side-effect.js": `import { shared } from "./shared.js";\nglobalThis.__seCount = (globalThis.__seCount ?? 0) + 1;\nexport const seVal = shared.count + 2;\n`,
		"dist/side-effect-user.js": `import { seVal } from "./side-effect.js";\nexport { seVal };\n`,
	});
	const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
	manifest.sideEffects = ["./dist/side-effect.js", "./dist/_modules/side-effect.js"];
	manifest.exports["./pure-sibling"] = {
		module: "./dist/_modules/pure-sibling.js",
		browser: "./dist/_modules/pure-sibling.js",
		import: "./dist/pure-sibling.js",
	};
	manifest.exports["./side-effect-user"] = {
		module: "./dist/_modules/side-effect-user.js",
		browser: "./dist/_modules/side-effect-user.js",
		import: "./dist/side-effect-user.js",
	};
	writeFileSync(join(pkg, "package.json"), JSON.stringify(manifest));

	// First bundle with strictExecutionOrder: true (old release) to record legacy chunk names.
	await bundlePackageDist(pkg, {
		standalone: ["standalone.js"],
		strictExecutionOrder: true,
		log: () => {},
	});
	const legacyShared = sharedFiles(pkg);
	const legacyLazy = legacyShared.find((name) => name.startsWith("_lazy-"));
	assert.ok(legacyLazy, `expected a legacy _lazy-* chunk in ${legacyShared.join(", ")}`);

	// Re-bundle with strictExecutionOrder: false and a legacy compat shim for legacyLazy.
	await bundlePackageDist(pkg, {
		standalone: ["standalone.js"],
		strictExecutionOrder: false,
		compatNoopExports: { [legacyLazy]: ["init_legacy_compat"] },
		log: () => {},
	});
	const shared = sharedFiles(pkg);
	const eagerShared = shared.filter((name) => name !== legacyLazy);
	assert.ok(eagerShared.length > 0);
	for (const name of eagerShared) {
		assert.match(name, /^_[a-zA-Z0-9.-]+-e[0-9a-f]{7}\.js$/, `${name} must use content-hashed -e<7hex> name`);
		assert.equal(legacyShared.includes(name), false, `${name} must not collide with any legacy chunk path`);
		const code = readFileSync(join(pkg, "dist", name), "utf8");
		assert.equal(code.includes("__esmMin"), false, `${name} should not contain __esmMin wrappers`);
		assert.equal(code.includes(legacyLazy), false, `${name} must never import legacy compat shim ${legacyLazy}`);
	}
	const mainChunks = eagerShared.filter((name) => name.startsWith("_main-e"));
	assert.ok(
		mainChunks.some((name) => readFileSync(join(pkg, "dist", name), "utf8").includes('import("./heavy-user.js")')),
		"dynamic import must stay targeted at the public entry path ./heavy-user.js",
	);
	// Shebang preserved on virtual entry facade.
	assert.ok(
		readFileSync(join(pkg, "dist/cli-entry.js"), "utf8").startsWith("#!/usr/bin/env node\n"),
		"cli-entry.js must preserve its shebang",
	);
	// Compat shim exists at legacyLazy, re-exports from the new chunk, and provides callable no-op init_legacy_compat.
	const shimCode = readFileSync(join(pkg, "dist", legacyLazy), "utf8");
	assert.match(shimCode, /export function init_legacy_compat\(\)/);
	assert.match(shimCode, /from "\.\/_lazy-e[0-9a-f]{7}\.js"/);
	const compatCall = inChild(
		join(pkg, "dist", legacyLazy),
		`process.stdout.write(JSON.stringify({ type: typeof m.init_legacy_compat, ret: m.init_legacy_compat() === undefined }));`,
	);
	assert.deepEqual(compatCall, { type: "function", ret: true });

	// Side-effect isolation: importing pure-sibling must NOT run side-effect.js; importing side-effect-user MUST.
	const seCheck = inChild(
		join(pkg, "dist/pure-sibling.js"),
		`const before = globalThis.__seCount ?? 0;
		const user = await import(${JSON.stringify(pathToFileURL(join(pkg, "dist/side-effect-user.js")).href)});
		const after = globalThis.__seCount ?? 0;
		process.stdout.write(JSON.stringify({ before, after, pureVal: m.pureVal, seVal: user.seVal }));`,
	);
	assert.deepEqual(seCheck, { before: 0, after: 1, pureVal: 1, seVal: 2 });

	const result = inChild(
		join(pkg, "dist/index.js"),
		`const base = ${JSON.stringify(pathToFileURL(join(pkg, "dist/")).href)};
		const other = await import(base + "extra.js");
		const heavy = await m.loadHeavy();
		process.stdout.write(JSON.stringify({
			sameObject: other.shared === m.shared,
			sameClass: other.Shared === m.Shared,
			fromLazy: heavy.sharedFromHeavy === m.shared,
			standaloneOk: typeof m.standaloneUrl === "string" && m.standaloneUrl.endsWith("/dist/standalone.js"),
			assetOk: m.assetUrl.endsWith("/dist/asset.txt"),
			nestedAssetOk: m.nestedAssetUrl.endsWith("/dist/nested/data.txt"),
		}));`,
	);
	assert.deepEqual(result, {
		sameObject: true,
		sameClass: true,
		fromLazy: true,
		standaloneOk: true,
		assetOk: true,
		nestedAssetOk: true,
	});

	// Changing a module's output bytes must produce a new content-hashed shared chunk filename.
	writeFileSync(join(pkg, "dist/shared.js"), `export const shared = { count: 99 };\nexport class Shared {}\n`);
	await bundlePackageDist(pkg, {
		standalone: ["standalone.js"],
		strictExecutionOrder: false,
		compatNoopExports: { [legacyLazy]: ["init_legacy_compat"] },
		log: () => {},
	});
	const nextMainChunks = sharedFiles(pkg).filter((name) => name.startsWith("_main-e"));
	assert.notDeepEqual(
		nextMainChunks,
		mainChunks,
		"changing module output bytes must change content-hashed chunk names",
	);

	// Live in-place update simulation: a process loads index.js from strictExecutionOrder: true, disk swaps to
	// strictExecutionOrder: false, then the running process lazily imports extra.js and legacyLazy.
	const { pkg: livePkg } = fixture();
	await bundlePackageDist(livePkg, { standalone: ["standalone.js"], strictExecutionOrder: true, log: () => {} });
	const liveLegacyLazy = sharedFiles(livePkg).find((name) => name.startsWith("_lazy-"));
	assert.ok(liveLegacyLazy);
	const { pkg: newPkg } = fixture();
	await bundlePackageDist(newPkg, {
		standalone: ["standalone.js"],
		strictExecutionOrder: false,
		compatNoopExports: { [liveLegacyLazy]: ["init_heavy_user"] },
		log: () => {},
	});
	const swapOut = inChild(
		join(livePkg, "dist/index.js"),
		`import { cpSync, rmSync } from "node:fs";
		rmSync(${JSON.stringify(join(livePkg, "dist"))}, { recursive: true, force: true });
		cpSync(${JSON.stringify(join(newPkg, "dist"))}, ${JSON.stringify(join(livePkg, "dist"))}, { recursive: true });
		const extra = await import(${JSON.stringify(pathToFileURL(join(livePkg, "dist/extra.js")).href)});
		const heavy = await m.loadHeavy();
		const shim = await import(${JSON.stringify(pathToFileURL(join(livePkg, "dist", liveLegacyLazy)).href)});
		process.stdout.write(JSON.stringify({
			extraHasShared: typeof extra.shared === "object" && extra.shared !== null,
			extraHasClass: typeof extra.Shared === "function",
			heavyOk: typeof heavy.sharedFromHeavy === "object" && heavy.sharedFromHeavy !== null,
			shimInit: typeof shim.init_heavy_user === "function",
		}));`,
	);
	assert.deepEqual(swapOut, { extraHasShared: true, extraHasClass: true, heavyOk: true, shimInit: true });
});

test("strictExecutionOrder: false routes dynamic imports of inlined chunks through stable _dyn-* facades and supports compatAliases", async () => {
	const makeInlinedFixture = (sdkVersion) => {
		const root = tempRoot("bundle-dyn-facade-");
		writeTree(root, {
			"node_modules/inlined-sdk/package.json": JSON.stringify({
				name: "inlined-sdk",
				type: "module",
				main: "index.js",
			}),
			"node_modules/inlined-sdk/index.js": [
				`export const sdkVersion = ${JSON.stringify(sdkVersion)};`,
				`export async function loadNodeHelper() { return (await import("./node-helper.js")).helperValue; }`,
			].join("\n"),
			"node_modules/inlined-sdk/node-helper.js": [
				`import { sdkVersion } from "./index.js";`,
				`export const helperValue = "helper:" + sdkVersion;`,
			].join("\n"),
			"pkg/package.json": JSON.stringify({
				name: "@bastani/atomic-ai",
				version: sdkVersion,
				type: "module",
				main: "./dist/index.js",
				exports: {
					".": {
						module: "./dist/_modules/index.js",
						browser: "./dist/_modules/index.js",
						import: "./dist/index.js",
					},
				},
			}),
			"pkg/dist/index.js": `import { sdkVersion, loadNodeHelper } from "inlined-sdk";\nexport { sdkVersion, loadNodeHelper };\n`,
		});
		return join(root, "pkg");
	};

	const pkgV1 = makeInlinedFixture("0.10.6-alpha.1");
	await bundlePackageDist(pkgV1, {
		inline: ["inlined-sdk"],
		strictExecutionOrder: false,
		log: () => {},
	});
	const sharedV1 = sharedFiles(pkgV1);
	const dynFacadesV1 = sharedV1.filter((name) => name.startsWith("_dyn-"));
	assert.equal(dynFacadesV1.length, 1, `expected 1 _dyn-* facade, got ${sharedV1.join(", ")}`);
	const dynFacade = dynFacadesV1[0];
	assert.equal(isSharedFile(dynFacade), true, `${dynFacade} must satisfy isSharedFile`);
	const legacyTarget = `_lazy-${dynFacade.slice("_dyn-".length)}`;

	// Runtime check on v1: dynamic import resolves through the stable _dyn-* facade.
	const v1Out = inChild(
		join(pkgV1, "dist/index.js"),
		`process.stdout.write(JSON.stringify({ v: m.sdkVersion, helper: await m.loadNodeHelper() }));`,
	);
	assert.deepEqual(v1Out, { v: "0.10.6-alpha.1", helper: "helper:0.10.6-alpha.1" });

	// Build v2 with modified inlined-sdk bytes (changes every content-hashed chunk) plus a compat alias and legacy
	// namespace re-export for earlier releases that read Rolldown 1.2's synthetic `node_helper_exports` namespace.
	const pkgV2 = makeInlinedFixture("0.10.6");
	const earlierHashAlias = "_lazy-e0123456.js";
	const earlierTarget = "_lazy-ABCDEFGH.js";
	await bundlePackageDist(pkgV2, {
		inline: ["inlined-sdk"],
		strictExecutionOrder: false,
		compatNoopExports: { [legacyTarget]: ["init_node_helper"], [earlierTarget]: ["init_helper"] },
		compatNamespaceExports: { [legacyTarget]: ["node_helper_exports"] },
		compatAliases: { [legacyTarget]: [earlierHashAlias, earlierTarget] },
		compatReexports: { [earlierTarget]: ["sdkVersion:inlined-sdk"] },
		log: () => {},
	});
	const sharedV2 = sharedFiles(pkgV2);
	assert.equal(sharedV2.includes(dynFacade), true, `v2 must keep stable dynamic facade ${dynFacade}`);
	assert.equal(sharedV2.includes(earlierHashAlias), true, `v2 must emit compat alias ${earlierHashAlias}`);
	assert.equal(sharedV2.includes(legacyTarget), true, `v2 must emit legacy compat shim ${legacyTarget}`);
	const contentChunksV1 = sharedV1.filter((name) => name.includes("-e"));
	const contentChunksV2 = sharedV2.filter((name) => name.includes("-e") && name !== earlierHashAlias);
	assert.notDeepEqual(contentChunksV2, contentChunksV1, "changed bytes must produce new content-hashed chunks");

	// In-place update compatibility check: a recorded v1 package updating to v2 passes checkRelease cleanly even though
	// every content-hashed chunk changed.
	const appDir = tempRoot("bundle-dyn-app-");
	writeTree(appDir, {
		"package.json": JSON.stringify({
			name: "@bastani/atomic",
			version: "0.10.6-alpha.1",
			type: "module",
			bin: { atomic: "dist/cli.js" },
			exports: { ".": "./dist/index.js" },
		}),
		"dist/cli.js": `import { sdkVersion } from "@bastani/atomic-ai";\nexport { sdkVersion };\n`,
		"dist/index.js": `import { loadNodeHelper } from "@bastani/atomic-ai";\nexport { loadNodeHelper };\n`,
	});
	assert.deepEqual(checkRelease(recordRelease([appDir, pkgV1]), [appDir, pkgV2]), []);

	// Stable _dyn-* facade keeps only the dynamic entry's real exports without leaking legacy namespace wrappers.
	const dynOut = inChild(
		join(pkgV2, "dist", dynFacade),
		`process.stdout.write(JSON.stringify({ keys: Object.keys(m).sort(), helperValue: m.helperValue }));`,
	);
	assert.deepEqual(dynOut, { keys: ["helperValue"], helperValue: "helper:0.10.6" });

	// Compat alias and legacy shim expose both direct exports and the legacy namespace object at runtime.
	const aliasOut = inChild(
		join(pkgV2, "dist", earlierHashAlias),
		`process.stdout.write(JSON.stringify({ direct: m.helperValue, ns: m.node_helper_exports.helperValue }));`,
	);
	assert.deepEqual(aliasOut, { direct: "helper:0.10.6", ns: "helper:0.10.6" });
	const legacyOut = inChild(
		join(pkgV2, "dist", legacyTarget),
		`process.stdout.write(JSON.stringify({ initType: typeof m.init_node_helper, ns: m.node_helper_exports.helperValue }));`,
	);
	assert.deepEqual(legacyOut, { initType: "function", ns: "helper:0.10.6" });
	const earlierOut = inChild(
		join(pkgV2, "dist", earlierTarget),
		`m.init_helper(); console.log(JSON.stringify([m.helperValue, m.sdkVersion]));`,
	);
	assert.deepEqual(earlierOut, ["helper:0.10.6", "0.10.6"]);
});

test("a process of an earlier build still reads the namespace members it read through a _dyn-* facade after an in-place update", async () => {
	const makeSdkFixture = (version, files) => {
		const root = tempRoot("bundle-dyn-namespace-");
		writeTree(root, {
			"node_modules/builtins/package.json": JSON.stringify({ name: "builtins", type: "module", main: "index.js" }),
			"node_modules/builtins/index.js": `export const fs = { name: "fs" };\nexport const path = { name: "path" };\n`,
			"node_modules/inlined-sdk/package.json": JSON.stringify({
				name: "inlined-sdk",
				type: "module",
				main: "index.js",
			}),
			"node_modules/inlined-sdk/index.js": `export { readSecret } from "./creds.js";\nexport { runTool } from "./tool.js";\n`,
			"node_modules/inlined-sdk/tool.js": `export async function runTool() { return (await import("./toolset.js")).toolName; }\n`,
			"node_modules/inlined-sdk/toolset.js": `import * as node from "./node.js";\nexport const toolName = "tool:" + Object.keys(node).length;\n`,
			"pkg/package.json": JSON.stringify({
				name: "@bastani/atomic-ai",
				version,
				type: "module",
				main: "./dist/index.js",
				exports: {
					".": {
						module: "./dist/_modules/index.js",
						browser: "./dist/_modules/index.js",
						import: "./dist/index.js",
					},
				},
			}),
			"pkg/dist/index.js": `export { readSecret, runTool } from "inlined-sdk";\n`,
			...files,
		});
		return join(root, "pkg");
	};
	// The earlier build reads the builtins through the `node_exports` namespace of the facade's shared chunk; the later
	// one names a module with other exports `node.js`, so the chunk's `node_exports` lacks them.
	const earlier = makeSdkFixture("1.0.0", {
		"node_modules/inlined-sdk/node.js": `export { fs, path } from "builtins";\n`,
		"node_modules/inlined-sdk/creds.js": `export async function readSecret() { const { fs, path } = await import("./node.js"); return [fs.name, path.name]; }\n`,
	});
	await bundlePackageDist(earlier, { inline: ["inlined-sdk"], strictExecutionOrder: false, log: () => {} });
	const [facade] = sharedFiles(earlier).filter((name) => name.startsWith("_dyn-"));
	assert.ok(facade, `expected a _dyn-* facade, got ${sharedFiles(earlier).join(", ")}`);
	const later = makeSdkFixture("1.1.0", {
		"node_modules/inlined-sdk/node.js": `export function readSecretFile() { return "secret"; }\n`,
		"node_modules/inlined-sdk/creds.js": `export async function readSecret() { const { readSecretFile } = await import("./node.js"); return readSecretFile(); }\n`,
	});
	await bundlePackageDist(later, {
		inline: ["inlined-sdk"],
		strictExecutionOrder: false,
		compatReexports: { [facade]: ["node_exports.fs:builtins", "node_exports.path:builtins"] },
		log: () => {},
	});
	assert.equal(sharedFiles(later).includes(facade), true, `the later build must keep ${facade}`);

	const out = inChild(
		join(earlier, "dist/index.js"),
		`import { cpSync, rmSync } from "node:fs";
		rmSync(${JSON.stringify(join(earlier, "dist"))}, { recursive: true, force: true });
		cpSync(${JSON.stringify(join(later, "dist"))}, ${JSON.stringify(join(earlier, "dist"))}, { recursive: true });
		const updated = await import(${JSON.stringify(pathToFileURL(join(earlier, "dist/index.js")).href)} + "?updated");
		process.stdout.write(JSON.stringify({
			earlier: await m.readSecret(),
			later: await updated.readSecret(),
			tool: await updated.runTool(),
		}));`,
	);
	assert.deepEqual(out, { earlier: ["fs", "path"], later: "secret", tool: "tool:1" });
});

/** Extracts every balanced `__toESM(...)` call from generated JS source. */
function extractToEsmCalls(code) {
	const calls = [];
	for (const match of code.matchAll(/\b__toESM\(/g)) {
		const start = match.index;
		let depth = 0;
		let end = -1;
		for (let i = start + "__toESM".length; i < code.length; i++) {
			if (code[i] === "(") depth++;
			else if (code[i] === ")") {
				depth--;
				if (depth === 0) {
					end = i + 1;
					break;
				}
			}
		}
		assert.ok(end > start, `unterminated __toESM call at offset ${start}`);
		calls.push(code.slice(start, end));
	}
	return calls;
}

/** SHA-256 digest of every file below `dir`, keyed by POSIX relative path. */
function digestTree(dir) {
	const out = {};
	const walk = (current, prefix = "") => {
		for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			const full = join(current, entry.name);
			if (entry.isDirectory()) walk(full, rel);
			else out[rel] = createHash("sha256").update(readFileSync(full)).digest("hex");
		}
	};
	walk(dir);
	return out;
}

test("virtual entries preserve Node ESM CJS interop (__toESM(..., 1)) and write identical bytes across runs", async () => {
	let firstDigests;
	for (let run = 0; run < 5; run++) {
		const root = tempRoot(`bundle-esm-interop-${run}-`);
		const pkg = join(root, "pkg");
		writeTree(root, {
			"pkg/package.json": JSON.stringify({
				name: "test-esm-interop",
				type: "module",
				main: "./dist/index.js",
				exports: {
					".": {
						module: "./dist/_modules/index.js",
						browser: "./dist/_modules/index.js",
						import: "./dist/index.js",
					},
					"./other": {
						module: "./dist/_modules/other.js",
						browser: "./dist/_modules/other.js",
						import: "./dist/other.js",
					},
				},
			}),
			"node_modules/cjs-esmod/package.json": JSON.stringify({ name: "cjs-esmod", main: "index.js" }),
			"node_modules/cjs-esmod/index.js":
				'Object.defineProperty(exports, "__esModule", { value: true });\nexports.default = "inner-default";\nexports.named = 42;\n',
			"pkg/dist/index.js": 'import d from "cjs-esmod";\nexport const fromIndex = d;\n',
			"pkg/dist/other.js": 'export { fromIndex } from "./index.js";\n',
		});
		await bundlePackageDist(pkg, { inline: ["cjs-esmod"], strictExecutionOrder: false, log: () => {} });
		const digests = digestTree(join(pkg, "dist"));
		if (firstDigests === undefined) firstDigests = digests;
		else assert.deepEqual(digests, firstDigests, `run ${run} output differed from run 0`);

		const jsFiles = readdirSync(join(pkg, "dist")).filter((name) => name.endsWith(".js"));
		const interopCalls = jsFiles.flatMap((name) =>
			extractToEsmCalls(readFileSync(join(pkg, "dist", name), "utf8")).filter((call) => call.includes("require_")),
		);
		assert.ok(interopCalls.length > 0, "expected at least one __toESM(require_...) call");
		for (const call of interopCalls) {
			assert.match(call, /,\s*1\)$/, `expected Node ESM interop flag (, 1) in: ${call}`);
		}
		if (run === 0) {
			const runtime = inChild(join(pkg, "dist/index.js"), `process.stdout.write(JSON.stringify(m.fromIndex));`);
			assert.deepEqual(runtime, { default: "inner-default", named: 42 });
		}
	}
});

test("staged options.dist beneath an unrelated CommonJS manifest uses the owning package's ESM manifest without clobbering dependency metadata", async () => {
	for (const strictExecutionOrder of [false, true]) {
		const root = tempRoot(`bundle-ext-cjs-stage-${strictExecutionOrder}-`);
		const pkg = join(root, "owning-pkg");
		const unrelated = join(root, "unrelated-cjs");
		const stagedDist = join(unrelated, "stage", "dist");
		writeTree(root, {
			"owning-pkg/package.json": JSON.stringify({
				name: "test-owning-esm",
				type: "module",
				main: "./dist/index.js",
				exports: {
					".": {
						module: "./dist/_modules/index.js",
						browser: "./dist/_modules/index.js",
						import: "./dist/index.js",
					},
				},
			}),
			"owning-pkg/node_modules/cjs-esmod/package.json": JSON.stringify({ name: "cjs-esmod", main: "index.js" }),
			"owning-pkg/node_modules/cjs-esmod/helper.js": 'exports.tag = "from-cjs-dep";\n',
			"owning-pkg/node_modules/cjs-esmod/index.js":
				'const h = require("./helper.js");\nObject.defineProperty(exports, "__esModule", { value: true });\nexports.default = "inner-default";\nexports.named = h.tag;\n',
			"unrelated-cjs/package.json": JSON.stringify({ name: "unrelated-cjs", type: "commonjs" }),
			"unrelated-cjs/stage/dist/helper.js": 'import d from "cjs-esmod";\nexport const fromHelper = d;\n',
			"unrelated-cjs/stage/dist/index.js":
				'import d from "cjs-esmod";\nimport { fromHelper } from "./helper.js";\nexport const fromIndex = d;\nexport { fromHelper };\n',
		});

		await bundlePackageDist(pkg, {
			dist: stagedDist,
			inline: ["cjs-esmod"],
			strictExecutionOrder,
			log: () => {},
		});

		const jsFiles = readdirSync(stagedDist).filter((name) => name.endsWith(".js"));
		const interopCalls = jsFiles.flatMap((name) =>
			extractToEsmCalls(readFileSync(join(stagedDist, name), "utf8")).filter((call) => call.includes("require_")),
		);
		assert.ok(interopCalls.length > 0, `strictExecutionOrder=${strictExecutionOrder}: expected __toESM calls`);
		for (const call of interopCalls) {
			assert.match(call, /,\s*1\)$/, `strictExecutionOrder=${strictExecutionOrder}: missing , 1 in ${call}`);
		}
		// Copy the staged dist into pkg/dist (where owning-pkg/package.json has type: "module") to execute it in Node.
		cpSync(stagedDist, join(pkg, "dist"), { recursive: true });
		const runtime = inChild(
			join(pkg, "dist", "index.js"),
			`process.stdout.write(JSON.stringify({ fromIndex: m.fromIndex, fromHelper: m.fromHelper }));`,
		);
		assert.deepEqual(runtime, {
			fromIndex: { default: "inner-default", named: "from-cjs-dep" },
			fromHelper: { default: "inner-default", named: "from-cjs-dep" },
		});
	}
});

test("attaching packageJsonPath keeps side-effect-only entries like dist/cli.js when package.json declares sideEffects", async () => {
	const root = tempRoot("bundle-sideeffects-cli-");
	const pkg = join(root, "pkg");
	writeTree(root, {
		"pkg/package.json": JSON.stringify({
			name: "test-sideeffects-cli",
			type: "module",
			sideEffects: ["./dist/other.js"],
			bin: { demo: "./dist/cli.js" },
			exports: {
				".": {
					module: "./dist/_modules/index.js",
					browser: "./dist/_modules/index.js",
					import: "./dist/index.js",
				},
			},
		}),
		"node_modules/cjs-esmod/package.json": JSON.stringify({ name: "cjs-esmod", main: "index.js" }),
		"node_modules/cjs-esmod/index.js":
			'Object.defineProperty(exports, "__esModule", { value: true });\nexports.default = "inner-default";\nexports.named = 42;\n',
		"pkg/dist/other.js": "globalThis.otherRan = true;\n",
		"pkg/dist/index.js": 'import d from "cjs-esmod";\nexport const value = d;\n',
		"pkg/dist/cli.js": '#!/usr/bin/env node\nimport fs from "node:fs";\nglobalThis.cliRan = typeof fs.existsSync;\n',
	});

	await bundlePackageDist(pkg, {
		inline: ["cjs-esmod"],
		strictExecutionOrder: false,
		log: () => {},
	});
	const cliOut = inChild(join(pkg, "dist/cli.js"), `process.stdout.write(JSON.stringify(globalThis.cliRan));`);
	assert.equal(cliOut, "function");
	const indexOut = inChild(join(pkg, "dist/index.js"), `process.stdout.write(JSON.stringify(m.value));`);
	assert.deepEqual(indexOut, { default: "inner-default", named: 42 });
});

test("refuses symlinked staged dist paths, symlinked dist prefixes, and symlinks inside dist", async () => {
	const dirLinkType = process.platform === "win32" ? "junction" : "dir";
	const pkgManifest = JSON.stringify({
		name: "test-symlink-guard",
		type: "module",
		main: "./dist/index.js",
		exports: {
			".": {
				module: "./dist/_modules/index.js",
				browser: "./dist/_modules/index.js",
				import: "./dist/index.js",
			},
		},
	});

	// 1. Symlinked staging directory inside the package (`--dist=.bundle-link/dist`).
	{
		const root = tempRoot("bundle-guard-stage-");
		const pkg = join(root, "pkg");
		const realStage = join(root, "real-stage");
		writeTree(root, {
			"pkg/package.json": pkgManifest,
			"real-stage/dist/index.js": "export const x = 1;\n",
		});
		const linkStage = join(pkg, ".bundle-link");
		symlinkSync(realStage, linkStage, dirLinkType);
		await assert.rejects(
			bundlePackageDist(pkg, { dist: ".bundle-link/dist", strictExecutionOrder: false, log: () => {} }),
			(error) => error instanceof Error && error.message.includes(".bundle-link") && /symlink/i.test(error.message),
		);
	}

	// 1b. Symlinked ancestor whose literal directory name starts with `..` (`--dist=..link-stage/sub/dist`).
	{
		const root = tempRoot("bundle-guard-dotdot-name-");
		const pkg = join(root, "pkg");
		const realStage = join(root, "real-stage");
		writeTree(root, {
			"pkg/package.json": pkgManifest,
			"real-stage/sub/dist/index.js": "export const x = 1;\n",
		});
		const dotDotLink = join(pkg, "..link-stage");
		symlinkSync(realStage, dotDotLink, dirLinkType);
		await assert.rejects(
			bundlePackageDist(pkg, { dist: "..link-stage/sub/dist", strictExecutionOrder: false, log: () => {} }),
			(error) => error instanceof Error && error.message.includes("..link-stage") && /symlink/i.test(error.message),
		);
	}

	// 2. Symlinked prefix reaching `dist` (`--dist=<link>/pkg/dist`).
	{
		const root = tempRoot("bundle-guard-prefix-");
		const realCheckout = join(root, "real-checkout");
		const linkCheckout = join(root, "link-checkout");
		const pkg = join(realCheckout, "pkg");
		writeTree(root, {
			"real-checkout/pkg/package.json": pkgManifest,
			"real-checkout/pkg/dist/index.js": "export const x = 1;\n",
		});
		symlinkSync(realCheckout, linkCheckout, dirLinkType);
		await assert.rejects(
			bundlePackageDist(pkg, {
				dist: join(linkCheckout, "pkg", "dist"),
				strictExecutionOrder: false,
				log: () => {},
			}),
			(error) => error instanceof Error && error.message.includes("link-checkout") && /symlink/i.test(error.message),
		);
	}

	// 3. Symlinked `dist` directory itself (`pkg/dist -> real-dist`).
	{
		const root = tempRoot("bundle-guard-dist-");
		const pkg = join(root, "pkg");
		const realDist = join(root, "real-dist");
		writeTree(root, {
			"pkg/package.json": pkgManifest,
			"real-dist/index.js": "export const x = 1;\n",
		});
		symlinkSync(realDist, join(pkg, "dist"), dirLinkType);
		await assert.rejects(
			bundlePackageDist(pkg, { strictExecutionOrder: false, log: () => {} }),
			(error) => error instanceof Error && error.message.includes("dist") && /symlink/i.test(error.message),
		);
	}

	// 4. Symlinked directory inside `dist` (`dist/linked-sub -> outside-sub`).
	{
		const root = tempRoot("bundle-guard-subdir-");
		const pkg = join(root, "pkg");
		const outside = join(root, "outside-sub");
		writeTree(root, {
			"pkg/package.json": pkgManifest,
			"pkg/dist/index.js": 'export { y } from "./linked-sub/mod.js";\n',
			"outside-sub/mod.js": "export const y = 2;\n",
		});
		symlinkSync(outside, join(pkg, "dist", "linked-sub"), dirLinkType);
		await assert.rejects(
			bundlePackageDist(pkg, { strictExecutionOrder: false, log: () => {} }),
			(error) => error instanceof Error && error.message.includes("linked-sub") && /symlink/i.test(error.message),
		);
	}

	// 5. Symlinked file inside `dist` (`dist/other.js -> dist/index.js`).
	{
		const root = tempRoot("bundle-guard-file-");
		const pkg = join(root, "pkg");
		writeTree(root, {
			"pkg/package.json": pkgManifest,
			"pkg/dist/index.js": "export const x = 1;\n",
		});
		let created = true;
		try {
			symlinkSync(join(pkg, "dist", "index.js"), join(pkg, "dist", "other.js"), "file");
		} catch (error) {
			if (process.platform === "win32" && /** @type {NodeJS.ErrnoException} */ (error)?.code === "EPERM") {
				created = false;
			} else {
				throw error;
			}
		}
		if (created) {
			await assert.rejects(
				bundlePackageDist(pkg, { strictExecutionOrder: false, log: () => {} }),
				(error) => error instanceof Error && error.message.includes("other.js") && /symlink/i.test(error.message),
			);
		}
	}
});

test("bundles cleanly under a plain tmpdir root and under a symlinked ancestor above the package root", async () => {
	const dirLinkType = process.platform === "win32" ? "junction" : "dir";
	const pkgManifest = JSON.stringify({
		name: "test-ancestor-symlink",
		type: "module",
		main: "./dist/index.js",
		exports: {
			".": {
				module: "./dist/_modules/index.js",
				browser: "./dist/_modules/index.js",
				import: "./dist/index.js",
			},
		},
	});

	// 1. Plain un-canonicalized `mkdtempSync(join(tmpdir(), ...))` root (in-place and staged).
	const plainRoot = mkdtempSync(join(tmpdir(), "bundle-plain-tmp-"));
	roots.push(plainRoot);
	const plainPkg = join(plainRoot, "pkg");
	writeTree(plainRoot, {
		"pkg/package.json": pkgManifest,
		"node_modules/cjs-esmod/package.json": JSON.stringify({ name: "cjs-esmod", main: "index.js" }),
		"node_modules/cjs-esmod/index.js":
			'Object.defineProperty(exports, "__esModule", { value: true });\nexports.default = "inner-default";\nexports.named = 42;\n',
		"pkg/dist/index.js": 'import d from "cjs-esmod";\nexport const fromIndex = d;\n',
		"stage/dist/index.js": 'import d from "cjs-esmod";\nexport const fromIndex = d;\n',
	});
	await bundlePackageDist(plainPkg, { inline: ["cjs-esmod"], strictExecutionOrder: false, log: () => {} });
	assert.deepEqual(inChild(join(plainPkg, "dist/index.js"), `process.stdout.write(JSON.stringify(m.fromIndex));`), {
		default: "inner-default",
		named: 42,
	});
	await bundlePackageDist(plainPkg, {
		dist: join(plainRoot, "stage", "dist"),
		inline: ["cjs-esmod"],
		strictExecutionOrder: false,
		log: () => {},
	});
	assert.deepEqual(inChild(join(plainPkg, "dist/index.js"), `process.stdout.write(JSON.stringify(m.fromIndex));`), {
		default: "inner-default",
		named: 42,
	});

	// 2. Package reached through a symlinked ancestor above the package root (in-place and nested stage).
	const root = tempRoot("bundle-symlink-ancestor-");
	const realHome = join(root, "real-home");
	const linkHome = join(root, "link-home");
	writeTree(root, {
		"real-home/node_modules/cjs-esmod/package.json": JSON.stringify({ name: "cjs-esmod", main: "index.js" }),
		"real-home/node_modules/cjs-esmod/index.js":
			'Object.defineProperty(exports, "__esModule", { value: true });\nexports.default = "inner-default";\nexports.named = 42;\n',
		"real-home/workspace/pkg/package.json": pkgManifest,
		"real-home/workspace/pkg/dist/index.js": 'import d from "cjs-esmod";\nexport const fromIndex = d;\n',
	});
	symlinkSync(realHome, linkHome, dirLinkType);
	const pkgViaAncestor = join(linkHome, "workspace", "pkg");
	await bundlePackageDist(pkgViaAncestor, { inline: ["cjs-esmod"], strictExecutionOrder: false, log: () => {} });
	const viaAncestorDigests = digestTree(join(pkgViaAncestor, "dist"));
	assert.deepEqual(
		inChild(join(pkgViaAncestor, "dist/index.js"), `process.stdout.write(JSON.stringify(m.fromIndex));`),
		{ default: "inner-default", named: 42 },
	);
	// Second bundle through nested stage under the same symlinked ancestor must also succeed cleanly.
	const nestedStage = join(pkgViaAncestor, ".staged", "dist");
	mkdirSync(nestedStage, { recursive: true });
	writeFileSync(join(nestedStage, "index.js"), 'import d from "cjs-esmod";\nexport const fromIndex = d;\n');
	await bundlePackageDist(pkgViaAncestor, {
		dist: ".staged/dist",
		inline: ["cjs-esmod"],
		strictExecutionOrder: false,
		log: () => {},
	});
	assert.ok(viaAncestorDigests["index.js"]);
	const stagedJs = readdirSync(nestedStage).filter((name) => name.endsWith(".js"));
	const stagedCalls = stagedJs.flatMap((name) =>
		extractToEsmCalls(readFileSync(join(nestedStage, name), "utf8")).filter((call) => call.includes("require_")),
	);
	assert.ok(stagedCalls.length > 0);
	for (const call of stagedCalls) assert.match(call, /,\s*1\)$/);
});
