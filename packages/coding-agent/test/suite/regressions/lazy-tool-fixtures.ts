import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "acorn";
import { simple as walk } from "acorn-walk";
import { transformSync } from "esbuild";

export const repoRoot = resolve(__dirname, "../../../../..");
const subprocessTimeoutMs = 10_000;
const waitForGateSource = `
async function waitForGate(label, predicate, timeoutMs = 2000, intervalMs = 5) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error("Timed out waiting for " + label);
    await Bun.sleep(Math.min(intervalMs, remaining));
  }
}
`;

function parseFixtureResult<T>(result: ReturnType<typeof spawnSync>): T {
	if (result.status !== 0) {
		const diagnostic = [result.error?.message, result.stderr, result.stdout].filter(Boolean).join("\n");
		throw new Error(diagnostic || `Fixture subprocess exited with status ${String(result.status)}`);
	}
	return JSON.parse(String(result.stdout).trim().split(/\r?\n/).at(-1) ?? "{}") as T;
}

export function createRepositoryFixtureDir(name: string): string {
	const fixtureRoot = resolve(repoRoot, ".atomic-test-fixtures");
	mkdirSync(fixtureRoot, { recursive: true });
	return mkdtempSync(join(fixtureRoot, `${name}-`));
}

const closureCache = new Map<string, readonly string[]>();

function isWithinRoot(rootDir: string, targetPath: string): { ok: boolean; rel: string } {
	const rel = relative(rootDir, targetPath).replace(/\\/g, "/");
	return { ok: !isAbsolute(rel) && rel !== ".." && !rel.startsWith("../"), rel };
}

function moduleCandidates(candidateBase: string, specifier: string): string[] {
	if (specifier.endsWith(".mjs")) return [candidateBase, `${candidateBase.slice(0, -4)}.mts`];
	if (specifier.endsWith(".cjs")) return [candidateBase, `${candidateBase.slice(0, -4)}.cts`];
	if (specifier.endsWith(".js")) return [candidateBase, `${candidateBase.slice(0, -3)}.ts`];
	if (/\.[cm]?ts$/.test(specifier)) return [candidateBase];
	return [
		candidateBase,
		`${candidateBase}.ts`,
		`${candidateBase}.mts`,
		`${candidateBase}.cts`,
		`${candidateBase}.js`,
		`${candidateBase}.mjs`,
		`${candidateBase}.cjs`,
		resolve(candidateBase, "index.ts"),
		resolve(candidateBase, "index.mts"),
		resolve(candidateBase, "index.js"),
		resolve(candidateBase, "index.mjs"),
	];
}

function resolveLocalModule(
	packageDir: string,
	canonicalPackageDir: string,
	fromRel: string,
	specifier: string,
): string | undefined {
	if (!specifier.startsWith("./") && !specifier.startsWith("../")) return undefined;
	const candidateBase = resolve(packageDir, dirname(fromRel), specifier);
	for (const candidate of moduleCandidates(candidateBase, specifier)) {
		if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
		const lexical = isWithinRoot(packageDir, candidate);
		const canonical = isWithinRoot(canonicalPackageDir, realpathSync(candidate));
		if (!lexical.ok || !canonical.ok) {
			throw new Error(`lazy-tool fixture import escapes package root: "${specifier}" from ${fromRel}`);
		}
		return lexical.rel;
	}
	throw new Error(`lazy-tool fixture could not resolve local import "${specifier}" from ${fromRel}`);
}

function scanRuntimeLocalSpecifiers(source: string, filename: string): string[] {
	const loader = /\.[cm]?ts$/.test(filename) ? "ts" : "js";
	const { code } = transformSync(source, { loader, format: "esm" });
	const ast = parse(code, { ecmaVersion: "latest", sourceType: "module" });
	const specifiers: string[] = [];
	const record = (value: unknown): void => {
		if (typeof value === "string" && (value.startsWith("./") || value.startsWith("../"))) specifiers.push(value);
	};
	walk(ast, {
		ImportDeclaration(node) {
			record(node.source.value);
		},
		ExportNamedDeclaration(node) {
			if (node.source) record(node.source.value);
		},
		ExportAllDeclaration(node) {
			record(node.source.value);
		},
		ImportExpression(node) {
			if (node.source.type === "Literal") record(node.source.value);
		},
	});
	return specifiers;
}

/**
 * Collect the full transitive runtime local-import closure of `entryRel` inside `packageDir`, stopping at any
 * intentionally stubbed file in `stubFiles`. Results are cached per `(packageDir, entryRel, stubFiles)`.
 */
export function collectLocalImportClosure(
	packageDir: string,
	entryRel: string,
	stubFiles: ReadonlySet<string>,
): readonly string[] {
	const resolvedPkgDir = resolve(packageDir);
	const canonicalPkgDir = realpathSync(resolvedPkgDir);
	const cacheable = isWithinRoot(resolve(repoRoot, "packages"), resolvedPkgDir).ok;
	const key = `${resolvedPkgDir}\0${entryRel}\0${[...stubFiles].sort().join("\0")}`;
	if (cacheable) {
		const cached = closureCache.get(key);
		if (cached) return cached;
	}
	const visited = new Set<string>();
	const queue = [entryRel];
	while (queue.length > 0) {
		const rel = queue.shift()!;
		if (visited.has(rel) || stubFiles.has(rel)) continue;
		const entryFull = resolve(resolvedPkgDir, rel);
		if (!isWithinRoot(canonicalPkgDir, realpathSync(entryFull)).ok) {
			throw new Error(`lazy-tool fixture entry escapes package root: "${rel}"`);
		}
		visited.add(rel);
		const source = readFileSync(entryFull, "utf-8");
		for (const specifier of scanRuntimeLocalSpecifiers(source, rel)) {
			const target = resolveLocalModule(resolvedPkgDir, canonicalPkgDir, rel, specifier);
			if (target !== undefined && !visited.has(target) && !stubFiles.has(target)) queue.push(target);
		}
	}
	const result = [...visited].sort();
	if (cacheable) closureCache.set(key, result);
	return result;
}

/** Copy `entryRel` and its whole local import closure from `packageDir` into `tempDir`, writing `stubs` in place. */
export function copyPackageFixtureWithStubs(
	packageDir: string,
	tempDir: string,
	entryRel: string,
	stubs: Readonly<Record<string, string>>,
): void {
	const stubFiles = new Set(Object.keys(stubs));
	const closure = collectLocalImportClosure(packageDir, entryRel, stubFiles);
	for (const rel of closure) {
		const destination = join(tempDir, rel);
		mkdirSync(dirname(destination), { recursive: true });
		writeFileSync(destination, readFileSync(resolve(packageDir, rel), "utf-8"));
	}
	for (const [rel, content] of Object.entries(stubs)) {
		const destination = join(tempDir, rel);
		mkdirSync(dirname(destination), { recursive: true });
		writeFileSync(destination, content);
	}
}

export function runWebFixture<T>(heavySource: string, scriptBody: string): T {
	const tempDir = createRepositoryFixtureDir("web-lazy-hardening");
	try {
		writeFileSync(join(tempDir, "package.json"), JSON.stringify({ type: "module" }));
		copyPackageFixtureWithStubs(resolve(repoRoot, "packages/web-access"), tempDir, "index.ts", {
			"result-renderers.ts": "export function renderWebAccessToolResult() { return undefined; }\n",
			"index-heavy.ts": heavySource,
		});
		const extensionUrl = pathToFileURL(join(tempDir, "index.ts")).href;
		const script = `
${waitForGateSource}
const { default: webAccess } = await import(${JSON.stringify(extensionUrl)});
const handlers = new Map();
const tools = [];
const pi = {
  registerTool(tool) { tools.push(tool); }, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
  on(event, handler) { const list = handlers.get(event) ?? []; list.push(handler); handlers.set(event, list); }
};
webAccess(pi);
const emit = async (name, event, ctx) => { let combined; for (const handler of handlers.get(name) ?? []) { const result = await handler(event, ctx); if (result) combined = { ...combined, ...result }; } return combined; };
const tool = (name) => { const found = tools.find((candidate) => candidate.name === name); if (!found) throw new Error(name + " missing"); return found; };
const execute = (name, id, params, signal, ctx) => tool(name).execute(id, params, signal, undefined, ctx);
${scriptBody}
`;
		return parseFixtureResult<T>(
			spawnSync("bun", ["--eval", script], {
				cwd: repoRoot,
				encoding: "utf-8",
				timeout: subprocessTimeoutMs,
			}),
		);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}

export function runIntercomFixture<T>(heavySource: string, scriptBody: string): T {
	const tempDir = createRepositoryFixtureDir("intercom-lazy-hardening");
	try {
		writeFileSync(join(tempDir, "package.json"), JSON.stringify({ type: "module" }));
		copyPackageFixtureWithStubs(resolve(repoRoot, "packages/intercom"), tempDir, "index.ts", {
			"result-renderers.ts":
				'export const INTERCOM_SEND_OUTCOME_MESSAGE_TYPE = "intercom_send_outcome";\nexport function renderContactSupervisorCall() { return undefined; }\nexport function renderIntercomCall() { return undefined; }\nexport function renderIntercomSendOutcomeMessage() { return undefined; }\nexport function renderIntercomToolResult() { return undefined; }\n',
			"ui/inline-message.ts": "export function renderIntercomCustomMessage() { return undefined; }\n",
			"index-heavy.ts": heavySource,
		});
		const extensionUrl = pathToFileURL(join(tempDir, "index.ts")).href;
		const script = `
${waitForGateSource}
const errors = [];
console.error = (...parts) => errors.push(parts.map(String).join(" "));
const { default: intercom } = await import(${JSON.stringify(extensionUrl)});
const handlers = new Map(); const tools = [];
const pi = {
 registerTool(tool) { tools.push(tool); }, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
 on(event, handler) { const list = handlers.get(event) ?? []; list.push(handler); handlers.set(event, list); },
 events: { on() { return () => {}; } }
};
intercom(pi);
const ctx = { cwd: ${JSON.stringify(repoRoot)} };
const emit = async (name, event, eventCtx = ctx) => { for (const handler of handlers.get(name) ?? []) await handler(event, eventCtx); };
const tool = (name) => { const found = tools.find((candidate) => candidate.name === name); if (!found) throw new Error(name + " missing"); return found; };
const execute = (id, callCtx = ctx) => tool("intercom").execute(id, { action: "status" }, new AbortController().signal, undefined, callCtx);
${scriptBody}
`;
		return parseFixtureResult<T>(
			spawnSync("bun", ["--eval", script], {
				cwd: repoRoot,
				encoding: "utf-8",
				timeout: subprocessTimeoutMs,
			}),
		);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}

export function runGateTimeoutFixture(label: string): string {
	const script = `${waitForGateSource}\nawait waitForGate(${JSON.stringify(label)}, () => false, 20, 2);`;
	const result = spawnSync("bun", ["--eval", script], {
		cwd: repoRoot,
		encoding: "utf-8",
		timeout: subprocessTimeoutMs,
	});
	return [result.error?.message, result.stderr, result.stdout].filter(Boolean).join("\n");
}
