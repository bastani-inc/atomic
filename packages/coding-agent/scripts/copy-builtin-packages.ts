import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "@babel/parser";
import {
	INSTALLED_EXTENSION_ENTRIES,
	INTERCOM_BROKER_BUNDLE_ENTRY,
	SOURCE_EXTENSION_ENTRIES,
	type BuiltinPackageDirName,
} from "../src/core/builtin-install-layout.ts";
import { matchesSpecifierPattern, withHostImportGuard } from "./builtin-host-import-guard.js";
import { codeStringLiteral } from "./code-string-literal.mjs";
import {
	deriveImportClosure,
	INSTALLED_IMPORT_CLOSURE_ROOTS,
	shouldSkipBuiltinCopyEntry,
} from "./derive-import-closure.js";
import { installedPackageDir, thirdPartyNotices } from "./third-party-notices.js";

const require = createRequire(import.meta.url);
const linkedomWorkerEntry = join(dirname(require.resolve("linkedom/package.json")), "worker.js");
interface BuiltinCopy {
	label: string;
	destinationName: BuiltinPackageDirName;
	sourceDir: string;
}

interface ManifestExtensionBlock {
	extensions?: string[];
}

const packageRoot = resolve(import.meta.dir, "..");
const distDir = join(packageRoot, "dist");
const distBuiltinDir = join(distDir, "builtin");
const packagesRoot = resolve(packageRoot, "..");
const atomicVersion = (JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf-8")) as { version: string })
	.version;

// Host-provided module specifiers that the extension loader resolves to live
// in-process instances (jiti alias / virtualModules); they must stay external
// so the bundled extension shares state with the host.
const HOST_PROVIDED_EXTERNALS = [
	"@bastani/atomic",
	"@bastani/atomic/*",
	"@bastani/atomic-natives",
	"@bastani/atomic-ai",
	"@bastani/atomic-ai/compat",
	"@bastani/atomic-ai/oauth",
	"@bastani/atomic-ai/providers/all",
	"@bastani/atomic-ai/api/cloudflare-gateway-binding",
	"@earendil-works/*",
	"@mariozechner/*",
	"@bastani/atomic-ai/utils/typebox/*",
	"typebox",
	"typebox/*",
	"@sinclair/typebox",
	"@sinclair/typebox/*",
	"proper-lockfile",
];

// Bun.build folds `process.env.NODE_ENV` into a constant taken from the build
// environment. Keep the read literal so a build run under Vitest (NODE_ENV=test)
// never bakes `"test"` into bundled third-party code in the shipped package.
const RUNTIME_ENV_DEFINES = { "process.env.NODE_ENV": "process.env.NODE_ENV" };

const BUNDLED_WAIT_ARGS = "atomic-builtin:wait-args";
const bundledWaitHelpers = new Set([
	"normalizeWaitActionBudget",
	"normalizeWaitPolicy",
	"observationWaitSchema",
	"prepareObservationWait",
	"prepareWaitAction",
	"prepareWaitActionBudget",
	"waitBudgetSchema",
]);

/** Inline stateless wait helpers for older hosts; keep the host's live APIs external. */
function inlineBuiltinWaitImports(source: string): string {
	const imports = parse(source, { sourceType: "module", plugins: ["typescript"] }).program.body;
	for (const node of imports.toReversed()) {
		if (node.type !== "ImportDeclaration" || node.source.value !== "@bastani/atomic" || node.importKind === "type")
			continue;
		const wait = node.specifiers.filter(
			(specifier) =>
				specifier.type === "ImportSpecifier" &&
				specifier.importKind !== "type" &&
				specifier.imported.type === "Identifier" &&
				bundledWaitHelpers.has(specifier.imported.name),
		);
		if (wait.length === 0) continue;
		const text = (specifier: (typeof node.specifiers)[number]) => source.slice(specifier.start!, specifier.end!);
		const host = node.specifiers.filter((specifier) => !wait.some((helper) => helper === specifier));
		const hostNamed = host.filter((specifier) => specifier.type === "ImportSpecifier").map(text);
		const hostClauses = host.filter((specifier) => specifier.type !== "ImportSpecifier").map(text);
		if (hostNamed.length > 0) hostClauses.push(`{ ${hostNamed.join(", ")} }`);
		const localImport = `import { ${wait.map(text).join(", ")} } from ${codeStringLiteral(BUNDLED_WAIT_ARGS)};`;
		const hostImport = hostClauses.length > 0 ? `import ${hostClauses.join(", ")} from "@bastani/atomic";\n` : "";
		source = `${source.slice(0, node.start!)}${hostImport}${localImport}${source.slice(node.end!)}`;
	}
	return source;
}

const SELF_CONTAINED_BUILTIN_PLUGINS: Bun.BunPlugin[] = [
	{
		name: "atomic-builtin-dependency-resolution",
		setup(build) {
			build.onResolve({ filter: /^atomic-builtin:wait-args$/ }, () => ({
				path: join(packageRoot, "src/core/tools/wait-args.ts"),
			}));
			// The duration formatter keeps no state, so each builtin carries its own copy instead of a host import.
			build.onResolve({ filter: /^@bastani\/atomic-ai\/utils\/durations\/text$/ }, () => ({
				path: join(packagesRoot, "ai/src/utils/durations/text.ts"),
			}));
			build.onLoad({ filter: /[\\/]builtin[\\/](?:intercom|subagents)[\\/].+\.ts$/u }, ({ path }) => ({
				loader: "ts",
				contents: inlineBuiltinWaitImports(readFileSync(path, "utf8")),
			}));
			// linkedom's default Node entry probes its optional native `canvas`
			// peer. Builtins use its equivalent worker entry so the shipped bundle
			// keeps the DOM parser without an unbundleable `.node` dependency.
			build.onResolve({ filter: /^linkedom$/ }, () => ({ path: linkedomWorkerEntry }));
			// `open` stays bundled because unregistered bare imports cannot resolve
			// from external files in compiled Bun. Its Linux fallback is a sibling
			// executable, copied beside the MCP bundle below.
		},
	},
];

const WORKSPACE_BUILTINS = [
	{ packageName: "@bastani/subagents", workspaceDirName: "subagents" },
	{ packageName: "@bastani/mcp", workspaceDirName: "mcp" },
	{ packageName: "@bastani/web-access", workspaceDirName: "web-access" },
	{ packageName: "@bastani/intercom", workspaceDirName: "intercom" },
] as const;

// Bundles inline their third-party dependencies, which are not installed beside them, so each
// builtin carries the licence and notice files of the packages its bundle includes.
const THIRD_PARTY_NOTICES_FILE = "THIRD_PARTY_NOTICES.txt";

const INSTALLED_KEEP_PREFIXES: Record<BuiltinPackageDirName, readonly string[]> = {
	subagents: [
		"package.json",
		"README.md",
		"CHANGELOG.md",
		"LICENSE",
		THIRD_PARTY_NOTICES_FILE,
		INSTALLED_EXTENSION_ENTRIES.subagents,
		"agents/",
		"skills/",
	],
	mcp: [
		"package.json",
		"README.md",
		"OAUTH.md",
		"CHANGELOG.md",
		"LICENSE",
		THIRD_PARTY_NOTICES_FILE,
		INSTALLED_EXTENSION_ENTRIES.mcp,
		"native-client-licenses/",
	],
	"web-access": [
		"package.json",
		"README.md",
		"CHANGELOG.md",
		"LICENSE",
		THIRD_PARTY_NOTICES_FILE,
		INSTALLED_EXTENSION_ENTRIES["web-access"],
	],
	intercom: [
		"package.json",
		"README.md",
		"CHANGELOG.md",
		"LICENSE",
		THIRD_PARTY_NOTICES_FILE,
		INSTALLED_EXTENSION_ENTRIES.intercom,
		"broker/",
		"skills/",
	],
};

function readPackageName(packageDir: string): string | undefined {
	try {
		const pkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf-8")) as { name?: string };
		return pkg.name;
	} catch {
		return undefined;
	}
}

function assertPackageDir(packageDir: string, expectedName: string): void {
	const actualName = readPackageName(packageDir);
	if (actualName !== expectedName) {
		throw new Error(`Expected ${packageDir} to contain package ${expectedName}, found ${actualName ?? "none"}`);
	}
}

function shouldSkipEntry(name: string): boolean {
	return shouldSkipBuiltinCopyEntry(name);
}

function copyFilteredDirectory(sourceDir: string, destinationDir: string): void {
	mkdirSync(destinationDir, { recursive: true });
	for (const entry of readdirSync(sourceDir)) {
		if (shouldSkipEntry(entry)) {
			continue;
		}

		const sourcePath = join(sourceDir, entry);
		const destinationPath = join(destinationDir, entry);
		const stats = statSync(sourcePath);
		if (stats.isDirectory()) {
			copyFilteredDirectory(sourcePath, destinationPath);
			continue;
		}
		if (stats.isFile()) {
			cpSync(sourcePath, destinationPath, { force: true, preserveTimestamps: true });
		}
	}
}

function getCopyPlan(): BuiltinCopy[] {
	return WORKSPACE_BUILTINS.map(({ packageName, workspaceDirName }) => {
		const sourceDir = resolve(packagesRoot, workspaceDirName);
		if (!existsSync(sourceDir)) {
			throw new Error(`Workspace package directory not found: ${sourceDir}`);
		}
		assertPackageDir(sourceDir, packageName);
		return {
			label: packageName,
			destinationName: workspaceDirName,
			sourceDir,
		};
	});
}

/** Per builtin, the bundles it ships and the files each was built from, for its third-party notices. */
const bundledInputs = new Map<BuiltinPackageDirName, { bundles: string[]; inputs: string[] }>();

function recordBundledInputs(
	dirName: BuiltinPackageDirName,
	outfile: string,
	metafile: { inputs: Record<string, object> } | undefined,
): void {
	// Metafile input paths are relative to the working directory of the build.
	const inputs = Object.keys(metafile?.inputs ?? {}).map((input) => resolve(input));
	if (!inputs.some((input) => installedPackageDir(input) !== undefined)) return;
	const record = bundledInputs.get(dirName) ?? { bundles: [], inputs: [] };
	record.bundles.push(relative(join(distBuiltinDir, dirName), outfile).split("\\").join("/"));
	record.inputs.push(...inputs);
	bundledInputs.set(dirName, record);
}

async function bundleEntrypoint(
	entry: string,
	outfile: string,
	label: string,
	dirName: BuiltinPackageDirName,
): Promise<void> {
	if (!existsSync(entry)) {
		throw new Error(`Missing ${label} bundle entry: ${entry}`);
	}
	const result = await Bun.build({
		entrypoints: [entry],
		target: "node",
		format: "esm",
		external: HOST_PROVIDED_EXTERNALS,
		define: RUNTIME_ENV_DEFINES,
		plugins: SELF_CONTAINED_BUILTIN_PLUGINS,
		metafile: true,
	});
	const output = result.outputs[0];
	if (!result.success || output === undefined) {
		throw new Error(`Failed to bundle ${label}: ${result.logs.map((log) => log.message).join("\n")}`);
	}
	mkdirSync(join(outfile, ".."), { recursive: true });
	// A process an in-place update left older than this bundle loads it on `/reload`: the bundle checks its host first.
	const guarded = withHostImportGuard(await output.text(), {
		label: dirName,
		version: atomicVersion,
		isHostSpecifier: (specifier) => matchesSpecifierPattern(specifier, HOST_PROVIDED_EXTERNALS),
	});
	writeFileSync(outfile, guarded, "utf-8");
	recordBundledInputs(dirName, outfile, result.metafile);
	console.log(`Bundled ${label} -> ${relative(distDir, outfile)}`);
}

/** The broker's own dynamic imports whose modules use the host storage layer. */
const BROKER_STORAGE_ROOTS = ["./sql-ended-child-queue-store.js", "./open-broker-state.js"] as const;
const HOST_STORAGE = "@bastani/atomic/storage";
const DEFERRED_HOST_STORAGE = "atomic-broker:deferred-host-storage";

/**
 * The Intercom broker runs in a process of its own. Prebuilt into one file, it starts without a TypeScript loader and
 * reads one file instead of its source tree, and a package replaced while it runs (an upgrade) cannot leave it with
 * modules it has not loaded yet.
 *
 * As from source, the host storage layer loads only when a store does. A static import of it would otherwise be hoisted
 * to the top of the bundle, loaded before the broker caps its stderr and announces itself, and needed by every broker.
 * So the stores' static imports bind to {@link deferredHostStorageModule}, and each dynamic import of a store first
 * loads the storage layer, as the store's own import of it would have.
 */
async function bundleIntercomBroker(): Promise<void> {
	const intercomDir = join(distBuiltinDir, "intercom");
	const entry = join(intercomDir, "broker", "broker.ts");
	const outfile = join(intercomDir, INTERCOM_BROKER_BUNDLE_ENTRY);
	const storageExports = Object.keys(await import(pathToFileURL(join(distDir, "core", "storage", "index.js")).href));
	const result = await Bun.build({
		entrypoints: [entry],
		target: "node",
		format: "esm",
		external: HOST_PROVIDED_EXTERNALS,
		define: RUNTIME_ENV_DEFINES,
		metafile: true,
		plugins: [
			{
				name: "atomic-broker-deferred-host-storage",
				setup(build) {
					build.onResolve({ filter: /^@bastani\/atomic\/storage$/ }, (args) =>
						args.kind === "dynamic-import"
							? { path: HOST_STORAGE, external: true }
							: { path: DEFERRED_HOST_STORAGE, namespace: "atomic-broker" },
					);
					build.onResolve({ filter: /^atomic-broker:deferred-host-storage$/ }, () => ({
						path: DEFERRED_HOST_STORAGE,
						namespace: "atomic-broker",
					}));
					build.onLoad({ filter: /.*/, namespace: "atomic-broker" }, () => ({
						loader: "js",
						contents: deferredHostStorageModule(storageExports),
					}));
					build.onLoad({ filter: /[\\/]broker[\\/]broker\.ts$/ }, (args) => ({
						loader: "ts",
						contents: loadStorageBeforeStores(readFileSync(args.path, "utf-8")),
					}));
				},
			},
		],
	});
	const output = result.outputs[0];
	if (!result.success || output === undefined || result.outputs.length !== 1) {
		throw new Error(`Failed to bundle the Intercom broker: ${result.logs.map((log) => log.message).join("\n")}`);
	}
	const code = await output.text();
	// Only Node's own modules may load before the broker's first module runs: anything else would run before its stderr
	// is capped, and would have to resolve for any broker to start.
	const hoisted = new Bun.Transpiler({ loader: "js" })
		.scanImports(code)
		.filter((entry) => entry.kind === "import-statement" && !isBuiltin(entry.path));
	if (hoisted.length > 0) {
		throw new Error(`The Intercom broker bundle loads ${hoisted.map((entry) => entry.path).join(", ")} before it starts`);
	}
	writeFileSync(outfile, code, "utf-8");
	recordBundledInputs("intercom", outfile, result.metafile);
	console.log(`Bundled @bastani/intercom broker -> ${relative(distDir, outfile)}`);
}

/** Bindings for the stores' static imports of the host storage layer, set when it loads. */
function deferredHostStorageModule(names: readonly string[]): string {
	const bindings = names.join(", ");
	return [
		`export let ${bindings};`,
		"let loading;",
		"export function loadHostStorage() {",
		"\tif (loading === undefined) {",
		`\t\tconst current = import(${codeStringLiteral(HOST_STORAGE)})`,
		`\t\t\t.then((storage) => { ({ ${bindings} } = storage); })`,
		"\t\t\t.catch((error) => { if (loading === current) loading = undefined; throw error; });",
		"\t\tloading = current;",
		"\t}",
		"\treturn loading;",
		"}",
		"",
	].join("\n");
}

function loadStorageBeforeStores(source: string): string {
	// Imported last, so the broker's first imports still run first.
	const loader = `import { loadHostStorage as __loadHostStorage } from ${codeStringLiteral(DEFERRED_HOST_STORAGE)};`;
	let rewritten = `${source}\n${loader}\n`;
	for (const root of BROKER_STORAGE_ROOTS) {
		// As broker.ts spells it.
		const parts = rewritten.split(`import("${root}")`);
		if (parts.length !== 2) {
			throw new Error(`Expected broker.ts to import ${root} dynamically once, found ${parts.length - 1}`);
		}
		rewritten = parts.join(`__loadHostStorage().then(() => import(${codeStringLiteral(root)}))`);
	}
	return rewritten;
}

function readManifest(packageJsonPath: string): Record<string, unknown> {
	return JSON.parse(readFileSync(packageJsonPath, "utf-8")) as Record<string, unknown>;
}

function writeManifest(packageJsonPath: string, pkg: Record<string, unknown>): void {
	writeFileSync(packageJsonPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf-8");
}

function setManifestExtensions(pkg: Record<string, unknown>, extensionPath: string): void {
	for (const key of ["pi", "atomic"] as const) {
		const block = pkg[key] as ManifestExtensionBlock | undefined;
		if (block?.extensions?.length) {
			block.extensions = [extensionPath];
		}
	}
}

function shouldKeepInstalledPath(
	dirName: BuiltinPackageDirName,
	relativePath: string,
	importClosure: ReadonlySet<string>,
): boolean {
	const normalized = relativePath.split("\\").join("/");
	return (
		importClosure.has(normalized) ||
		INSTALLED_KEEP_PREFIXES[dirName].some((keep) => {
			if (keep.endsWith("/")) {
				return normalized === keep.slice(0, -1) || normalized.startsWith(keep);
			}
			return normalized === keep;
		})
	);
}

function pruneInstalledPackage(
	packageDir: string,
	dirName: BuiltinPackageDirName,
	importClosure: ReadonlySet<string>,
): void {
	const visit = (dir: string): void => {
		for (const entry of readdirSync(dir)) {
			const fullPath = join(dir, entry);
			const relativePath = relative(packageDir, fullPath);
			const stats = statSync(fullPath);
			if (stats.isDirectory()) {
				visit(fullPath);
				if (readdirSync(fullPath).length === 0) {
					rmSync(fullPath, { recursive: true });
				}
				continue;
			}
			if (!shouldKeepInstalledPath(dirName, relativePath, importClosure)) {
				rmSync(fullPath);
			}
		}
	};
	visit(packageDir);
}

const installedImportClosures = new Map<BuiltinPackageDirName, ReadonlySet<string>>();

rmSync(distBuiltinDir, { recursive: true, force: true });
mkdirSync(distBuiltinDir, { recursive: true });

const copyPlan = getCopyPlan();
for (const copy of copyPlan) {
	const destinationDir = join(distBuiltinDir, copy.destinationName);
	copyFilteredDirectory(copy.sourceDir, destinationDir);
	const closureRoots = INSTALLED_IMPORT_CLOSURE_ROOTS[copy.destinationName] ?? [];
	installedImportClosures.set(copy.destinationName, deriveImportClosure(copy.sourceDir, closureRoots));
	console.log(`Copied builtin ${copy.label} -> ${join("dist", "builtin", basename(destinationDir))}`);
}
const nativeMcpClientDir = join(packageRoot, "src", "extensions", "mcp", "client");
const nativeMcpNoticeDir = join(distBuiltinDir, "mcp", "native-client-licenses");
mkdirSync(nativeMcpNoticeDir, { recursive: true });
cpSync(join(nativeMcpClientDir, "NOTICE"), join(nativeMcpNoticeDir, "NOTICE"));
cpSync(join(nativeMcpClientDir, "LICENSES"), join(nativeMcpNoticeDir, "LICENSES"), { recursive: true });

for (const { label, destinationName } of copyPlan) {
	await bundleEntrypoint(
		join(distBuiltinDir, destinationName, SOURCE_EXTENSION_ENTRIES[destinationName]),
		join(distBuiltinDir, destinationName, INSTALLED_EXTENSION_ENTRIES[destinationName]),
		`${label} extension`,
		destinationName,
	);
}
await bundleIntercomBroker();

for (const [dirName, { bundles, inputs }] of bundledInputs) {
	const notices = thirdPartyNotices(bundles, inputs);
	if (notices !== undefined) writeFileSync(join(distBuiltinDir, dirName, THIRD_PARTY_NOTICES_FILE), notices, "utf-8");
}

for (const { workspaceDirName: dirName } of WORKSPACE_BUILTINS) {
	const manifestPath = join(distBuiltinDir, dirName, "package.json");
	const manifest = readManifest(manifestPath);
	setManifestExtensions(manifest, `./${INSTALLED_EXTENSION_ENTRIES[dirName]}`);
	writeManifest(manifestPath, manifest);
}

for (const dirName of WORKSPACE_BUILTINS.map((entry) => entry.workspaceDirName)) {
	pruneInstalledPackage(join(distBuiltinDir, dirName), dirName, installedImportClosures.get(dirName) ?? new Set());
	console.log(`Pruned installed sources for ${dirName}`);
}
