import { constants as fsConstants } from "node:fs";
import { type FileHandle, lstat, open, readdir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { getPackageDir } from "../config.js";
import { canonicalizePathAsync, getPathComparisonKey, isPathWithin, pathsEqual, resolvePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import { getAllBuiltinPackageLocations } from "./builtin-packages.ts";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import { conventionDirsForResource, getManifestFromPackageJson } from "./package-manager-manifest.ts";
import {
	FILE_KINDS,
	type PackageDiscovery,
	type PathMetadata,
	type ResolvedMcpServer,
	type ResolvedResource,
} from "./package-manager-types.ts";
import type { ExtensionPackageWarning } from "./resource-loader-extension-warnings.ts";
import type { PackageSource } from "./settings-manager.ts";
import type { LoadSkillsResult, Skill } from "./skills.ts";

let cacheGeneration = 0;
let cachedPackageDir: string | undefined;
let canonicalShippedRootsState: { readonly generation: number; readonly promise: Promise<string[]> } | undefined;
const builtinDiscoveryCache = new Map<string, PackageDiscovery>();
const builtinCanonicalPathCache = new Map<string, string>();
const builtinSkillPathMapCache = new Map<string, string>();
const builtinSkillLoadCache = new Map<string, LoadSkillsResult>();
const builtinPackageWarningsCache = new Map<string, ExtensionPackageWarning | null>();

function syncPackageDir(): number {
	const current = getPackageDir();
	if (cachedPackageDir !== undefined && !pathsEqual(cachedPackageDir, current)) {
		clearBuiltinResourceCache();
	}
	cachedPackageDir = current;
	return cacheGeneration;
}

function isCurrentGeneration(generation: number): boolean {
	return syncPackageDir() === generation;
}

function shippedBuiltinRoots(): string[] {
	return getAllBuiltinPackageLocations().map((location) => resolvePath(location.packageDir));
}

function getCanonicalShippedRoots(generation: number): Promise<string[]> {
	if (canonicalShippedRootsState !== undefined && canonicalShippedRootsState.generation === generation) {
		return canonicalShippedRootsState.promise;
	}
	const roots = shippedBuiltinRoots();
	const promise = Promise.all(roots.map((root) => canonicalizePathAsync(root))).catch((error) => {
		if (canonicalShippedRootsState?.promise === promise) canonicalShippedRootsState = undefined;
		throw error;
	});
	if (isCurrentGeneration(generation)) {
		canonicalShippedRootsState = { generation, promise };
	}
	return promise;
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
async function verifyContainedRealPath(filePath: string, generation: number): Promise<string | undefined> {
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

	const [canonical, canonicalRoots] = await Promise.all([
		canonicalizePathAsync(resolved),
		getCanonicalShippedRoots(generation),
	]);
	return isWithinAnyRoot(canonicalRoots, canonical) ? canonical : undefined;
}

/** Returns true if `targetPath` or any descendant directory/file contains a symlink or escapes `canonicalRoots`. */
async function hasSymlinkOrEscape(
	targetPath: string,
	canonicalRoots: readonly string[],
	generation: number,
): Promise<boolean> {
	const canonical = await verifyContainedRealPath(targetPath, generation);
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
				if (await hasSymlinkOrEscape(join(targetPath, entry.name), canonicalRoots, generation)) return true;
			}
		}
		return false;
	} catch {
		return true;
	}
}

/** Static non-glob prefix of a manifest pattern, resolved relative to `packageRoot`. */
function manifestPatternRoot(packageRoot: string, rawPattern: string): string {
	let pattern = rawPattern.trim();
	while (pattern.startsWith("!") || pattern.startsWith("+") || pattern.startsWith("-")) {
		pattern = pattern.slice(1);
	}
	const globStart = pattern.search(/[*?[{]/);
	const staticPart = globStart === -1 ? pattern : pattern.slice(0, globStart).replace(/[/\\][^/\\]*$/, "");
	return resolve(packageRoot, staticPart || ".");
}

async function hasNoSymlinkAncestorBelow(root: string, targetPath: string): Promise<boolean> {
	const rel = relative(root, targetPath);
	if (rel === "" || rel === ".") return true;
	let current = root;
	for (const segment of rel.split(sep)) {
		if (!segment || segment === ".") continue;
		current = join(current, segment);
		try {
			const stats = await lstat(current);
			if (stats.isSymbolicLink()) return false;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "ENOENT";
		}
	}
	return true;
}

async function isOptionalInputContained(
	packageRoot: string,
	targetPath: string,
	canonicalRoots: readonly string[],
	generation: number,
	scanDescendants: boolean,
): Promise<boolean> {
	if (!isPathWithin(packageRoot, targetPath)) return false;
	if (!(await hasNoSymlinkAncestorBelow(packageRoot, targetPath))) return false;
	try {
		const stats = await lstat(targetPath);
		if (stats.isSymbolicLink()) return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
	if (scanDescendants) {
		return !(await hasSymlinkOrEscape(targetPath, canonicalRoots, generation));
	}
	return (await verifyContainedRealPath(targetPath, generation)) !== undefined;
}

const MAX_BUILTIN_MANIFEST_BYTES = 1024 * 1024;
const MANIFEST_READ_CHUNK_BYTES = 64 * 1024;

function needsPostOpenSymlinkCheck(): boolean {
	return process.platform === "win32" || typeof fsConstants.O_NOFOLLOW !== "number" || fsConstants.O_NOFOLLOW === 0;
}

function manifestOpenFlags(): number {
	const noFollow =
		process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
	const nonBlock =
		process.platform !== "win32" && typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
	return fsConstants.O_RDONLY | noFollow | nonBlock;
}

type ContainedManifestResult =
	| { readonly ok: true; readonly manifest: ReturnType<typeof getManifestFromPackageJson> }
	| { readonly ok: false };

async function readContainedManifest(manifestPath: string, generation: number): Promise<ContainedManifestResult> {
	let handle: FileHandle;
	try {
		handle = await open(manifestPath, manifestOpenFlags());
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false };
		if (needsPostOpenSymlinkCheck()) {
			try {
				await lstat(manifestPath);
				return { ok: false };
			} catch (lstatError) {
				if ((lstatError as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false };
			}
		}
		return { ok: true, manifest: null };
	}

	try {
		const fdStat = await handle.stat({ bigint: true });
		if (!fdStat.isFile() || fdStat.size > BigInt(MAX_BUILTIN_MANIFEST_BYTES)) return { ok: false };

		const canonicalManifestPath = await verifyContainedRealPath(manifestPath, generation);
		if (canonicalManifestPath === undefined) return { ok: false };

		const canonicalStat = await lstat(canonicalManifestPath, { bigint: true });
		if (
			canonicalStat.isSymbolicLink() ||
			!canonicalStat.isFile() ||
			fdStat.ino === 0n ||
			canonicalStat.dev !== fdStat.dev ||
			canonicalStat.ino !== fdStat.ino
		) {
			return { ok: false };
		}

		const chunks: Buffer[] = [];
		let total = 0;
		const chunkSize = Math.min(Math.max(Number(fdStat.size) + 1, 4096), MANIFEST_READ_CHUNK_BYTES);
		while (total <= MAX_BUILTIN_MANIFEST_BYTES) {
			const remaining = MAX_BUILTIN_MANIFEST_BYTES + 1 - total;
			const chunk = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
			if (bytesRead === 0) break;
			chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
			total += bytesRead;
		}
		if (total > MAX_BUILTIN_MANIFEST_BYTES) return { ok: false };

		const raw = Buffer.concat(chunks, total).toString("utf-8");
		return { ok: true, manifest: getManifestFromPackageJson(JSON.parse(stripBom(raw))) };
	} catch {
		return { ok: false };
	} finally {
		await handle.close().catch(() => {});
	}
}

/** Verifies every manifest, MCP file, convention directory, and manifest target that discovery reads for `dir`. */
async function areDiscoveryInputsContained(
	dir: string,
	canonicalRoots: readonly string[],
	generation: number,
): Promise<boolean> {
	const canonicalDir = await canonicalizePathAsync(dir);
	if (!isCanonicalShippedRoot(canonicalRoots, canonicalDir)) return false;

	const manifestResult = await readContainedManifest(join(dir, "package.json"), generation);
	if (!manifestResult.ok) return false;
	const { manifest } = manifestResult;

	if (manifest !== null) {
		if (typeof manifest.mcpServers === "string") {
			const mcpTarget = resolve(dir, manifest.mcpServers);
			if (!(await isOptionalInputContained(dir, mcpTarget, canonicalRoots, generation, false))) return false;
		}
		for (const kind of FILE_KINDS) {
			const entries = manifest[kind];
			if (entries !== undefined) {
				for (const entry of entries) {
					const target = manifestPatternRoot(dir, entry);
					if (!(await isOptionalInputContained(dir, target, canonicalRoots, generation, true))) return false;
				}
			} else if (kind === "legacyWorkflowFiles") {
				for (const convDir of conventionDirsForResource(dir, kind)) {
					if (!(await isOptionalInputContained(dir, convDir, canonicalRoots, generation, true))) return false;
				}
			}
		}
		return true;
	}

	for (const kind of FILE_KINDS) {
		for (const convDir of conventionDirsForResource(dir, kind)) {
			if (!(await isOptionalInputContained(dir, convDir, canonicalRoots, generation, true))) return false;
		}
	}
	for (const entryFile of ["index.ts", "index.js"]) {
		if (!(await isOptionalInputContained(dir, join(dir, entryFile), canonicalRoots, generation, false))) return false;
	}
	return true;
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
	const generation = syncPackageDir();
	if (!isInsideShippedBuiltinPackage(filePath)) return canonicalizePathAsync(filePath);
	const key = getPathComparisonKey(resolvePath(filePath));
	const cached = builtinCanonicalPathCache.get(key);
	if (cached !== undefined) return cached;
	const verified = await verifyContainedRealPath(filePath, generation);
	if (verified !== undefined) {
		if (isCurrentGeneration(generation)) {
			builtinCanonicalPathCache.set(key, verified);
		}
		return verified;
	}
	return canonicalizePathAsync(filePath);
}

export async function getOrLoadBuiltinDiscovery(
	sources: readonly PackageSource[],
	compute: () => Promise<PackageDiscovery>,
): Promise<PackageDiscovery> {
	const generation = syncPackageDir();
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

	const canonicalRoots = await getCanonicalShippedRoots(generation);
	const inputsContainedBefore = (
		await Promise.all(resolvedSources.map((dir) => areDiscoveryInputsContained(dir, canonicalRoots, generation)))
	).every(Boolean);
	if (!inputsContainedBefore || !isCurrentGeneration(generation)) {
		return compute();
	}

	const discovery = await compute();
	if (!isCurrentGeneration(generation)) return discovery;

	const inputsContainedAfter = (
		await Promise.all(resolvedSources.map((dir) => areDiscoveryInputsContained(dir, canonicalRoots, generation)))
	).every(Boolean);
	if (!inputsContainedAfter) return discovery;

	const allPaths = [
		...discovery.extensions.map((r) => r.path),
		...discovery.skills.map((r) => r.path),
		...discovery.prompts.map((r) => r.path),
		...discovery.themes.map((r) => r.path),
		...discovery.legacyWorkflowFiles.map((r) => r.path),
		...discovery.agents.map((r) => r.path),
		...discovery.mcpServers.map((r) => r.path),
	];
	const allContained = (await Promise.all(allPaths.map((path) => verifyContainedRealPath(path, generation)))).every(
		(canonical) => canonical !== undefined,
	);
	const skillsClean =
		allContained &&
		(await Promise.all(discovery.skills.map((r) => hasSymlinkOrEscape(r.path, canonicalRoots, generation)))).every(
			(escaped) => !escaped,
		);
	if (allContained && skillsClean && isCurrentGeneration(generation)) {
		builtinDiscoveryCache.set(key, clonePackageDiscovery(discovery));
	}
	return discovery;
}

export async function getOrMapBuiltinSkillPath(filePath: string, compute: () => Promise<string>): Promise<string> {
	const generation = syncPackageDir();
	if (!isInsideShippedBuiltinPackage(filePath)) return compute();
	const key = getPathComparisonKey(resolvePath(filePath));
	const cached = builtinSkillPathMapCache.get(key);
	if (cached !== undefined) return cached;

	const mapped = await compute();
	if (!isCurrentGeneration(generation)) return mapped;
	const [dirVerified, mappedVerified] = await Promise.all([
		verifyContainedRealPath(filePath, generation),
		verifyContainedRealPath(mapped, generation),
	]);
	if (dirVerified !== undefined && mappedVerified !== undefined && isCurrentGeneration(generation)) {
		builtinSkillPathMapCache.set(key, mapped);
	}
	return mapped;
}

export async function getOrLoadBuiltinSkillPath(
	resolvedPath: string,
	compute: () => Promise<LoadSkillsResult>,
): Promise<LoadSkillsResult> {
	const generation = syncPackageDir();
	if (!isInsideShippedBuiltinPackage(resolvedPath)) return compute();
	const key = getPathComparisonKey(resolvePath(resolvedPath));
	const cached = builtinSkillLoadCache.get(key);
	if (cached !== undefined) return cloneLoadSkillsResult(cached);

	const result = await compute();
	if (!isCurrentGeneration(generation)) return result;
	const canonicalRoots = await getCanonicalShippedRoots(generation);
	if (await hasSymlinkOrEscape(resolvedPath, canonicalRoots, generation)) {
		return result;
	}
	const resultPaths = [
		...result.skills.map((skill) => skill.filePath),
		...result.candidates.map((skill) => skill.filePath),
		...result.diagnostics.flatMap((d) => (d.path ? [d.path] : [])),
	];
	const allContained = (await Promise.all(resultPaths.map((path) => verifyContainedRealPath(path, generation)))).every(
		(canonical) => canonical !== undefined,
	);
	if (allContained && isCurrentGeneration(generation)) {
		builtinSkillLoadCache.set(key, cloneLoadSkillsResult(result));
	}
	return result;
}

export async function getOrLoadBuiltinPackageWarning(
	packageRoot: string,
	compute: () => Promise<ExtensionPackageWarning | null>,
): Promise<ExtensionPackageWarning | null> {
	const generation = syncPackageDir();
	if (!isShippedBuiltinPackageRoot(packageRoot)) return compute();
	const resolvedRoot = resolvePath(packageRoot);
	const key = getPathComparisonKey(resolvedRoot);
	if (builtinPackageWarningsCache.has(key)) {
		const cached = builtinPackageWarningsCache.get(key) ?? null;
		return cached ? { ...cached } : null;
	}
	const warning = await compute();
	if (!isCurrentGeneration(generation)) return warning ? { ...warning } : null;
	const canonicalRoots = await getCanonicalShippedRoots(generation);
	const canonicalRoot = await canonicalizePathAsync(resolvedRoot);
	const manifestPath = join(resolvedRoot, "package.json");
	let manifestSafe = false;
	if (isCanonicalShippedRoot(canonicalRoots, canonicalRoot)) {
		try {
			const stats = await lstat(manifestPath);
			manifestSafe =
				!stats.isSymbolicLink() && (await verifyContainedRealPath(manifestPath, generation)) !== undefined;
		} catch (error) {
			manifestSafe = (error as NodeJS.ErrnoException).code === "ENOENT";
		}
	}
	if (manifestSafe && isCurrentGeneration(generation)) {
		builtinPackageWarningsCache.set(key, warning ? { ...warning } : null);
	}
	return warning ? { ...warning } : null;
}

export function clearBuiltinResourceCache(): void {
	cacheGeneration += 1;
	canonicalShippedRootsState = undefined;
	builtinDiscoveryCache.clear();
	builtinCanonicalPathCache.clear();
	builtinSkillPathMapCache.clear();
	builtinSkillLoadCache.clear();
	builtinPackageWarningsCache.clear();
}
