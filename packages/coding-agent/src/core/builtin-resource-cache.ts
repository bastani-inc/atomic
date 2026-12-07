import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { getPackageDir } from "../config.js";
import { canonicalizePathAsync, getPathComparisonKey, isPathWithin, pathsEqual, resolvePath } from "../utils/paths.ts";
import { getAllBuiltinPackageLocations } from "./builtin-packages.ts";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import type { PackageDiscovery, PathMetadata, ResolvedMcpServer, ResolvedResource } from "./package-manager-types.ts";
import type { ExtensionPackageWarning } from "./resource-loader-extension-warnings.ts";
import type { PackageSource } from "./settings-manager.ts";
import type { LoadSkillsResult, Skill } from "./skills.ts";

let cachedPackageDir: string | undefined;
let canonicalShippedRootsPromise: Promise<string[]> | undefined;
const builtinDiscoveryCache = new Map<string, PackageDiscovery>();
const builtinDiscoveryInFlight = new Map<string, Promise<PackageDiscovery>>();
const builtinCanonicalPathCache = new Map<string, string>();
const builtinSkillPathMapCache = new Map<string, string>();
const builtinSkillLoadCache = new Map<string, LoadSkillsResult>();
const builtinPackageWarningsCache = new Map<string, ExtensionPackageWarning | null>();

function syncPackageDir(): void {
	const current = getPackageDir();
	if (cachedPackageDir !== undefined && !pathsEqual(cachedPackageDir, current)) {
		clearBuiltinResourceCache();
	}
	cachedPackageDir = current;
}

function shippedBuiltinRoots(): string[] {
	return getAllBuiltinPackageLocations().map((location) => resolvePath(location.packageDir));
}

function getCanonicalShippedRoots(): Promise<string[]> {
	syncPackageDir();
	if (canonicalShippedRootsPromise === undefined) {
		const roots = shippedBuiltinRoots();
		const pending = Promise.all(roots.map((root) => canonicalizePathAsync(root))).catch((error) => {
			if (canonicalShippedRootsPromise === pending) canonicalShippedRootsPromise = undefined;
			throw error;
		});
		canonicalShippedRootsPromise = pending;
	}
	return canonicalShippedRootsPromise;
}

function findMatchingLexicalRoot(resolved: string): string | undefined {
	return shippedBuiltinRoots().find((root) => isPathWithin(root, resolved));
}

function isWithinAnyRoot(roots: readonly string[], candidate: string): boolean {
	return roots.some((root) => isPathWithin(root, candidate));
}

function isCanonicalShippedRoot(roots: readonly string[], candidate: string): boolean {
	return roots.some((root) => pathsEqual(root, candidate));
}

export function isShippedBuiltinPackageRoot(dir: string): boolean {
	syncPackageDir();
	if (!isAbsolute(dir)) return false;
	const resolved = resolvePath(dir);
	return shippedBuiltinRoots().some((root) => pathsEqual(root, resolved));
}

export function isInsideShippedBuiltinPackage(filePath: string): boolean {
	syncPackageDir();
	if (!isAbsolute(filePath)) return false;
	return findMatchingLexicalRoot(resolvePath(filePath)) !== undefined;
}

/**
 * Verifies that every path component strictly below `lexicalRoot` is a real (non-symlink) entry and that
 * the canonical path stays strictly inside the canonical shipped builtin roots. Returns the canonical path
 * when cache-eligible, or `undefined` if any symlink or escape is detected.
 */
async function verifyContainedRealPath(filePath: string): Promise<string | undefined> {
	if (!isAbsolute(filePath)) return undefined;
	const resolved = resolvePath(filePath);
	const lexicalRoot = findMatchingLexicalRoot(resolved);
	if (lexicalRoot === undefined) return undefined;

	// Walk strictly below `lexicalRoot` so a symlinked package root (e.g. workspace/pnpm link) is allowed,
	// while any symlink inside the package directory is never process-cached.
	const rel = relative(lexicalRoot, resolved);
	if (rel !== "" && rel !== ".") {
		let current = lexicalRoot;
		for (const segment of rel.split(sep)) {
			if (!segment || segment === ".") continue;
			current = join(current, segment);
			try {
				const stats = await lstat(current);
				if (stats.isSymbolicLink()) return undefined;
			} catch {
				return undefined;
			}
		}
	}

	const [canonical, canonicalRoots] = await Promise.all([canonicalizePathAsync(resolved), getCanonicalShippedRoots()]);
	return isWithinAnyRoot(canonicalRoots, canonical) ? canonical : undefined;
}

/** Returns true if `targetPath` or any descendant directory/file contains a symlink or escapes `canonicalRoots`. */
async function hasSymlinkOrEscape(targetPath: string, canonicalRoots: readonly string[]): Promise<boolean> {
	const canonical = await verifyContainedRealPath(targetPath);
	if (canonical === undefined || !isWithinAnyRoot(canonicalRoots, canonical)) return true;
	let stats: Awaited<ReturnType<typeof lstat>>;
	try {
		stats = await lstat(targetPath);
	} catch {
		return true;
	}
	if (stats.isSymbolicLink()) return true;
	if (!stats.isDirectory()) return false;
	try {
		const entries = await readdir(targetPath, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.isSymbolicLink()) return true;
			if (entry.isDirectory()) {
				if (await hasSymlinkOrEscape(join(targetPath, entry.name), canonicalRoots)) return true;
			}
		}
		return false;
	} catch {
		return true;
	}
}

function cloneMetadata(metadata: PathMetadata): PathMetadata {
	return { ...metadata };
}

function cloneResources(resources: readonly ResolvedResource[]): ResolvedResource[] {
	return resources.map((resource) => ({ ...resource, metadata: cloneMetadata(resource.metadata) }));
}

function cloneMcpServers(servers: readonly ResolvedMcpServer[]): ResolvedMcpServer[] {
	return servers.map((server) => ({ ...server, metadata: cloneMetadata(server.metadata) }));
}

function clonePackageDiscovery(discovery: PackageDiscovery): PackageDiscovery {
	return {
		extensions: cloneResources(discovery.extensions),
		skills: cloneResources(discovery.skills),
		prompts: cloneResources(discovery.prompts),
		themes: cloneResources(discovery.themes),
		legacyWorkflowFiles: cloneResources(discovery.legacyWorkflowFiles),
		agents: cloneResources(discovery.agents),
		mcpServers: cloneMcpServers(discovery.mcpServers),
		...(discovery.installFailures === undefined
			? {}
			: { installFailures: discovery.installFailures.map((failure) => ({ ...failure })) }),
	};
}

function cloneSkill(skill: Skill): Skill {
	return { ...skill, sourceInfo: { ...skill.sourceInfo } };
}

function cloneDiagnostic(diagnostic: ResourceDiagnostic): ResourceDiagnostic {
	return {
		...diagnostic,
		...(diagnostic.collision === undefined ? {} : { collision: { ...diagnostic.collision } }),
	};
}

function cloneLoadSkillsResult(result: LoadSkillsResult): LoadSkillsResult {
	const skills = result.skills.map(cloneSkill);
	const candidates = result.candidates === result.skills ? skills : result.candidates.map(cloneSkill);
	return {
		skills,
		candidates,
		diagnostics: result.diagnostics.map(cloneDiagnostic),
	};
}

export async function canonicalizeBuiltinOrPathAsync(filePath: string): Promise<string> {
	syncPackageDir();
	if (!isInsideShippedBuiltinPackage(filePath)) return canonicalizePathAsync(filePath);
	const key = getPathComparisonKey(resolvePath(filePath));
	const cached = builtinCanonicalPathCache.get(key);
	if (cached !== undefined) return cached;
	const verified = await verifyContainedRealPath(filePath);
	if (verified !== undefined) {
		builtinCanonicalPathCache.set(key, verified);
		return verified;
	}
	return canonicalizePathAsync(filePath);
}

export async function getOrLoadBuiltinDiscovery(
	sources: readonly PackageSource[],
	compute: () => Promise<PackageDiscovery>,
): Promise<PackageDiscovery> {
	syncPackageDir();
	const normalized: string[] = [];
	const resolvedSources: string[] = [];
	for (const source of sources) {
		if (typeof source !== "string" || !isShippedBuiltinPackageRoot(source)) {
			return compute();
		}
		const resolved = resolvePath(source);
		resolvedSources.push(resolved);
		normalized.push(getPathComparisonKey(resolved));
	}
	const key = JSON.stringify(normalized);
	const cached = builtinDiscoveryCache.get(key);
	if (cached !== undefined) return clonePackageDiscovery(cached);

	const inFlight = builtinDiscoveryInFlight.get(key);
	if (inFlight !== undefined) return clonePackageDiscovery(await inFlight);

	const pending = (async () => {
		const discovery = await compute();
		const canonicalRoots = await getCanonicalShippedRoots();
		const sourcesValid = (
			await Promise.all(
				resolvedSources.map(async (dir) =>
					isCanonicalShippedRoot(canonicalRoots, await canonicalizePathAsync(dir)),
				),
			)
		).every(Boolean);
		if (!sourcesValid) return discovery;

		const allPaths = [
			...discovery.extensions.map((r) => r.path),
			...discovery.skills.map((r) => r.path),
			...discovery.prompts.map((r) => r.path),
			...discovery.themes.map((r) => r.path),
			...discovery.legacyWorkflowFiles.map((r) => r.path),
			...discovery.agents.map((r) => r.path),
			...discovery.mcpServers.map((r) => r.path),
		];
		const allContained = (await Promise.all(allPaths.map((path) => verifyContainedRealPath(path)))).every(
			(canonical) => canonical !== undefined,
		);
		const skillsClean =
			allContained &&
			(await Promise.all(discovery.skills.map((r) => hasSymlinkOrEscape(r.path, canonicalRoots)))).every(
				(escaped) => !escaped,
			);
		if (allContained && skillsClean) {
			builtinDiscoveryCache.set(key, clonePackageDiscovery(discovery));
		}
		return discovery;
	})().finally(() => {
		if (builtinDiscoveryInFlight.get(key) === pending) builtinDiscoveryInFlight.delete(key);
	});
	builtinDiscoveryInFlight.set(key, pending);
	return clonePackageDiscovery(await pending);
}

export async function getOrMapBuiltinSkillPath(filePath: string, compute: () => Promise<string>): Promise<string> {
	syncPackageDir();
	if (!isInsideShippedBuiltinPackage(filePath)) return compute();
	const key = getPathComparisonKey(resolvePath(filePath));
	const cached = builtinSkillPathMapCache.get(key);
	if (cached !== undefined) return cached;

	const mapped = await compute();
	const [dirVerified, mappedVerified] = await Promise.all([
		verifyContainedRealPath(filePath),
		verifyContainedRealPath(mapped),
	]);
	if (dirVerified !== undefined && mappedVerified !== undefined) {
		builtinSkillPathMapCache.set(key, mapped);
	}
	return mapped;
}

export async function getOrLoadBuiltinSkillPath(
	resolvedPath: string,
	compute: () => Promise<LoadSkillsResult>,
): Promise<LoadSkillsResult> {
	syncPackageDir();
	if (!isInsideShippedBuiltinPackage(resolvedPath)) return compute();
	const key = getPathComparisonKey(resolvePath(resolvedPath));
	const cached = builtinSkillLoadCache.get(key);
	if (cached !== undefined) return cloneLoadSkillsResult(cached);

	const result = await compute();
	const canonicalRoots = await getCanonicalShippedRoots();
	if (await hasSymlinkOrEscape(resolvedPath, canonicalRoots)) {
		return result;
	}
	const resultPaths = [
		...result.skills.map((skill) => skill.filePath),
		...result.candidates.map((skill) => skill.filePath),
		...result.diagnostics.flatMap((d) => (d.path ? [d.path] : [])),
	];
	const allContained = (await Promise.all(resultPaths.map((path) => verifyContainedRealPath(path)))).every(
		(canonical) => canonical !== undefined,
	);
	if (allContained) {
		builtinSkillLoadCache.set(key, cloneLoadSkillsResult(result));
	}
	return result;
}

export async function getOrLoadBuiltinPackageWarning(
	packageRoot: string,
	compute: () => Promise<ExtensionPackageWarning | null>,
): Promise<ExtensionPackageWarning | null> {
	syncPackageDir();
	if (!isShippedBuiltinPackageRoot(packageRoot)) return compute();
	const resolvedRoot = resolvePath(packageRoot);
	const key = getPathComparisonKey(resolvedRoot);
	if (builtinPackageWarningsCache.has(key)) {
		const cached = builtinPackageWarningsCache.get(key) ?? null;
		return cached ? { ...cached } : null;
	}
	const warning = await compute();
	const canonicalRoots = await getCanonicalShippedRoots();
	const canonicalRoot = await canonicalizePathAsync(resolvedRoot);
	const manifestPath = join(resolvedRoot, "package.json");
	let manifestSafe = false;
	if (isCanonicalShippedRoot(canonicalRoots, canonicalRoot)) {
		try {
			await lstat(manifestPath);
			manifestSafe = (await verifyContainedRealPath(manifestPath)) !== undefined;
		} catch (error) {
			manifestSafe = (error as NodeJS.ErrnoException).code === "ENOENT";
		}
	}
	if (manifestSafe) {
		builtinPackageWarningsCache.set(key, warning ? { ...warning } : null);
	}
	return warning ? { ...warning } : null;
}

export function clearBuiltinResourceCache(): void {
	canonicalShippedRootsPromise = undefined;
	builtinDiscoveryCache.clear();
	builtinDiscoveryInFlight.clear();
	builtinCanonicalPathCache.clear();
	builtinSkillPathMapCache.clear();
	builtinSkillLoadCache.clear();
	builtinPackageWarningsCache.clear();
}
