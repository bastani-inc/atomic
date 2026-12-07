import { canonicalizePathAsync, getPathComparisonKey, isPathWithin, pathsEqual, resolvePath } from "../utils/paths.ts";
import { getAllBuiltinPackageLocations } from "./builtin-packages.ts";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import type { PackageDiscovery, PathMetadata, ResolvedMcpServer, ResolvedResource } from "./package-manager-types.ts";
import type { ExtensionPackageWarning } from "./resource-loader-extension-warnings.ts";
import type { PackageSource } from "./settings-manager.ts";
import type { LoadSkillsResult, Skill } from "./skills.ts";

const builtinDiscoveryCache = new Map<string, Promise<PackageDiscovery>>();
const builtinCanonicalPathCache = new Map<string, Promise<string>>();
const builtinSkillPathMapCache = new Map<string, Promise<string>>();
const builtinSkillLoadCache = new Map<string, Promise<LoadSkillsResult>>();
const builtinPackageWarningsCache = new Map<string, Promise<ExtensionPackageWarning | null>>();

function shippedBuiltinRoots(): string[] {
	return getAllBuiltinPackageLocations().map((location) => resolvePath(location.packageDir));
}

export function isShippedBuiltinPackageRoot(dir: string): boolean {
	const resolved = resolvePath(dir);
	return shippedBuiltinRoots().some((root) => pathsEqual(root, resolved));
}

export function isInsideShippedBuiltinPackage(filePath: string): boolean {
	const resolved = resolvePath(filePath);
	return shippedBuiltinRoots().some((root) => isPathWithin(root, resolved));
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

function cachedPromise<T>(cache: Map<string, Promise<T>>, key: string, compute: () => Promise<T>): Promise<T> {
	const existing = cache.get(key);
	if (existing !== undefined) return existing;
	const pending = compute().catch((error) => {
		if (cache.get(key) === pending) cache.delete(key);
		throw error;
	});
	cache.set(key, pending);
	return pending;
}

export function canonicalizeBuiltinOrPathAsync(filePath: string): Promise<string> {
	if (!isInsideShippedBuiltinPackage(filePath)) return canonicalizePathAsync(filePath);
	const key = getPathComparisonKey(resolvePath(filePath));
	return cachedPromise(builtinCanonicalPathCache, key, () => canonicalizePathAsync(filePath));
}

export async function getOrLoadBuiltinDiscovery(
	sources: readonly PackageSource[],
	compute: () => Promise<PackageDiscovery>,
): Promise<PackageDiscovery> {
	const normalized: string[] = [];
	for (const source of sources) {
		if (typeof source !== "string" || !isShippedBuiltinPackageRoot(source)) {
			return compute();
		}
		normalized.push(getPathComparisonKey(resolvePath(source)));
	}
	const key = JSON.stringify(normalized);
	return clonePackageDiscovery(await cachedPromise(builtinDiscoveryCache, key, compute));
}

export function getOrMapBuiltinSkillPath(filePath: string, compute: () => Promise<string>): Promise<string> {
	if (!isInsideShippedBuiltinPackage(filePath)) return compute();
	return cachedPromise(builtinSkillPathMapCache, getPathComparisonKey(resolvePath(filePath)), compute);
}

export async function getOrLoadBuiltinSkillPath(
	resolvedPath: string,
	compute: () => Promise<LoadSkillsResult>,
): Promise<LoadSkillsResult> {
	if (!isInsideShippedBuiltinPackage(resolvedPath)) return compute();
	return cloneLoadSkillsResult(
		await cachedPromise(builtinSkillLoadCache, getPathComparisonKey(resolvePath(resolvedPath)), compute),
	);
}

export async function getOrLoadBuiltinPackageWarning(
	packageRoot: string,
	compute: () => Promise<ExtensionPackageWarning | null>,
): Promise<ExtensionPackageWarning | null> {
	if (!isShippedBuiltinPackageRoot(packageRoot)) return compute();
	const warning = await cachedPromise(
		builtinPackageWarningsCache,
		getPathComparisonKey(resolvePath(packageRoot)),
		compute,
	);
	return warning ? { ...warning } : null;
}

export function clearBuiltinResourceCache(): void {
	builtinDiscoveryCache.clear();
	builtinCanonicalPathCache.clear();
	builtinSkillPathMapCache.clear();
	builtinSkillLoadCache.clear();
	builtinPackageWarningsCache.clear();
}
