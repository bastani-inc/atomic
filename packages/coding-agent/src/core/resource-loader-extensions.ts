import type { KeyId } from "@bastani/atomic-tui";
import llamaExtension, { finishLlamaAfterQuit } from "../extensions/llama/index.js";
import { yieldToEventLoop } from "../utils/event-loop.ts";
import { resolvePath } from "../utils/paths.ts";
import { BUILTIN_PACKAGE_DIR_NAMES } from "./builtin-install-layout.ts";
import type { OverlappingResourceType } from "./diagnostics.ts";
import { loadExtensionFromFactory, loadExtensionsCached, type PackageMcpServerSource } from "./extensions/loader.ts";
import type { Extension, ExtensionRuntime, LoadExtensionsResult } from "./extensions/types.ts";
import type { DefaultResourceLoader } from "./resource-loader-core.ts";
import { resourceInternals } from "./resource-loader-internals.ts";
import type { DefaultResourceLoaderInheritanceSnapshot } from "./resource-loader-types.ts";
import { BUILTIN_PATH_PREFIX, getResourcePathKeyAsync, isSyntheticPath } from "./source-info.ts";
import { endTimingSpan, startTimingSpan } from "./timings.ts";

/** Every name `-e builtin:<name>` takes: the loader's built-in extensions and Atomic's bundled packages. */
function builtinExtensionNames(loader: DefaultResourceLoader): string[] {
	const inline = resourceInternals(loader).extensionFactories.flatMap((input) =>
		typeof input !== "function" && input.builtin ? [input.name] : [],
	);
	return [...new Set([...inline, ...BUILTIN_PACKAGE_DIR_NAMES])].sort();
}

function resolveExtensionLoadPath(loader: DefaultResourceLoader, path: string): string {
	return isSyntheticPath(path)
		? path
		: resolvePath(path, resourceInternals(loader).cwd, { normalizeUnicodeSpaces: true });
}

export async function loadExtensionPaths(
	loader: DefaultResourceLoader,
	paths: string[],
	packageMcpServerSource: PackageMcpServerSource,
	inheritanceSnapshotProvider: () => DefaultResourceLoaderInheritanceSnapshot,
	runtime?: ExtensionRuntime,
	startupSessionQuit?: () => boolean,
): Promise<LoadExtensionsResult> {
	const state = resourceInternals(loader);
	const result = await loadExtensionsCached(
		paths.filter((path) => !path.startsWith(BUILTIN_PATH_PREFIX)),
		state.cwd,
		state.eventBus,
		packageMcpServerSource,
		runtime,
		inheritanceSnapshotProvider,
		state.agentDir,
	);
	for (const path of paths.filter((path) => path.startsWith(BUILTIN_PATH_PREFIX))) {
		const builtin = state.extensionFactories.find(
			(input) =>
				typeof input !== "function" && input.builtin && input.name === path.slice(BUILTIN_PATH_PREFIX.length),
		);
		if (!builtin || typeof builtin === "function") {
			result.errors.push({
				path,
				error: `Unknown built-in extension: ${path}. Built-in extensions: ${builtinExtensionNames(loader).join(", ")}`,
			});
			continue;
		}
		try {
			const factory = builtin.factory;
			const extension = await loadExtensionFromFactory(
				factory === llamaExtension && startupSessionQuit?.() ? finishLlamaAfterQuit : factory,
				state.cwd,
				state.eventBus,
				result.runtime,
				path,
				packageMcpServerSource,
				inheritanceSnapshotProvider,
			);
			extension.hidden = true;
			extension.replaceable = builtin.replaceable === true;
			if (builtin.bundled) extension.sourceInfo.configurationOrigin = "bundled";
			result.extensions.push(extension);
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ShutdownFailed") throw error;
			result.errors.push({ path, error: error instanceof Error ? error.message : "failed to load extension" });
		}
	}
	return result;
}

export async function loadFinalExtensionSet(
	loader: DefaultResourceLoader,
	extensionPaths: string[],
	preTrustExtensions: LoadExtensionsResult | undefined,
	packageMcpServerSource: PackageMcpServerSource,
	inheritanceSnapshotProvider: () => DefaultResourceLoaderInheritanceSnapshot,
	startupSessionQuit?: () => boolean,
): Promise<LoadExtensionsResult> {
	if (!preTrustExtensions) {
		const loadExtensionsSpan = startTimingSpan("DefaultResourceLoader.reload.loadExtensions");
		const extensionsResult = await loadExtensionPaths(
			loader,
			extensionPaths,
			packageMcpServerSource,
			inheritanceSnapshotProvider,
		);
		endTimingSpan(loadExtensionsSpan);
		const inlineExtensionsSpan = startTimingSpan("DefaultResourceLoader.reload.loadInlineExtensionFactories");
		const inlineExtensions = await loadExtensionFactories(
			loader,
			extensionsResult.runtime,
			packageMcpServerSource,
			inheritanceSnapshotProvider,
		);
		endTimingSpan(inlineExtensionsSpan);
		extensionsResult.extensions.push(...inlineExtensions.extensions);
		extensionsResult.errors.push(...inlineExtensions.errors);
		return extensionsResult;
	}

	const preloadedByPath = new Map(
		await Promise.all(
			preTrustExtensions.extensions
				.filter((extension) => !extension.path.startsWith("<inline:"))
				.map(async (extension) => [await getResourcePathKeyAsync(extension.resolvedPath), extension] as const),
		),
	);
	const pathKeys = new Map(
		await Promise.all(
			[...new Set([...extensionPaths, ...preTrustExtensions.errors.map((error) => error.path)])].map(
				async (path) => [path, await getResourcePathKeyAsync(resolveExtensionLoadPath(loader, path))] as const,
			),
		),
	);
	const extensionPathKey = (path: string) => pathKeys.get(path)!;
	const failedPreloadPaths = new Set(preTrustExtensions.errors.map((error) => extensionPathKey(error.path)));
	const remainingPaths = extensionPaths.filter((path) => {
		const pathKey = extensionPathKey(path);
		return !preloadedByPath.has(pathKey) && !failedPreloadPaths.has(pathKey);
	});
	const loadExtensionsSpan = startTimingSpan("DefaultResourceLoader.reload.loadExtensions");
	const remainingExtensions = await loadExtensionPaths(
		loader,
		remainingPaths,
		packageMcpServerSource,
		inheritanceSnapshotProvider,
		preTrustExtensions.runtime,
		startupSessionQuit,
	);
	endTimingSpan(loadExtensionsSpan);
	const loadedByPath = new Map(preloadedByPath);
	const remainingKeys = await Promise.all(
		remainingExtensions.extensions.map((extension) => getResourcePathKeyAsync(extension.resolvedPath)),
	);
	for (const [index, extension] of remainingExtensions.extensions.entries()) {
		loadedByPath.set(remainingKeys[index]!, extension);
	}

	const inlineExtensions = preTrustExtensions.extensions.filter((extension) => extension.path.startsWith("<inline:"));
	// Inline extensions the pre-trust or deferred-startup load left out load now, each in its place among the others.
	const omitted =
		omittedInlineFactories.get(preTrustExtensions) ??
		missingInlineFactories(loader, inlineExtensions, preTrustExtensions.errors);
	const lateInline = omitted
		? await loadExtensionFactories(
				loader,
				preTrustExtensions.runtime,
				packageMcpServerSource,
				inheritanceSnapshotProvider,
				{ only: omitted },
			)
		: { extensions: [], errors: [] };
	if (lateInline.extensions.length > 0) {
		inlineExtensions.push(...lateInline.extensions);
		inlineExtensions.sort((a, b) => (inlineFactoryIndex.get(a) ?? 0) - (inlineFactoryIndex.get(b) ?? 0));
	}
	const orderedPaths = [
		...extensionPaths.filter((path) => !path.startsWith(BUILTIN_PATH_PREFIX)),
		...extensionPaths.filter((path) => path.startsWith(BUILTIN_PATH_PREFIX)),
	];
	const orderedExtensions = orderedPaths
		.map((path) => loadedByPath.get(extensionPathKey(path)))
		.filter((extension): extension is Extension => extension !== undefined);
	orderedExtensions.push(...inlineExtensions);

	const extensionsResult: LoadExtensionsResult = {
		extensions: orderedExtensions,
		errors: [...preTrustExtensions.errors, ...remainingExtensions.errors, ...lateInline.errors],
		warnings: [...(preTrustExtensions.warnings ?? []), ...(remainingExtensions.warnings ?? [])],
		runtime: preTrustExtensions.runtime,
	};
	return extensionsResult;
}

/** Where each inline extension's factory is in its loader's list. */
const inlineFactoryIndex = new WeakMap<Extension, number>();
/** The inline factories, by position in the loader's list, that a pre-trust load left out for the final set to load. */
const omittedInlineFactories = new WeakMap<LoadExtensionsResult, ReadonlySet<number>>();

/** Records that the pre-trust load `result` left out the inline factories at `indices`. */
export function omitInlineFactories(result: LoadExtensionsResult, indices: ReadonlySet<number>): void {
	if (indices.size > 0) omittedInlineFactories.set(result, indices);
}

/** The positions of the loader's inline factories that are Atomic's bundled ones (which answer no `project_trust`). */
export function bundledInlineFactories(loader: DefaultResourceLoader): Set<number> {
	const indices = new Set<number>();
	for (const [index, input] of resourceInternals(loader).extensionFactories.entries()) {
		if (typeof input !== "function" && input.bundled === true && input.builtin !== true) indices.add(index);
	}
	return indices;
}

/** Inline non-builtin factories neither present in `loaded` nor already failed in `errors`. */
function missingInlineFactories(
	loader: DefaultResourceLoader,
	loaded: readonly Extension[],
	errors: ReadonlyArray<{ readonly path: string }>,
): ReadonlySet<number> | undefined {
	const present = new Set(loaded.map((extension) => inlineFactoryIndex.get(extension)));
	const failedPaths = new Set(errors.map((error) => error.path));
	const indices = new Set<number>();
	for (const [index, input] of resourceInternals(loader).extensionFactories.entries()) {
		const descriptor = typeof input === "function" ? undefined : input;
		if (descriptor?.builtin) continue;
		const extensionPath = `<inline:${descriptor?.name ?? index + 1}>`;
		if (!present.has(index) && !failedPaths.has(extensionPath)) indices.add(index);
	}
	return indices.size > 0 ? indices : undefined;
}

export async function loadExtensionFactories(
	loader: DefaultResourceLoader,
	runtime: ExtensionRuntime,
	packageMcpServerSource: PackageMcpServerSource,
	inheritanceSnapshotProvider: () => DefaultResourceLoaderInheritanceSnapshot,
	/** Load only the factories at these positions, or all but these. */
	select?: { readonly only: ReadonlySet<number> } | { readonly except: ReadonlySet<number> },
): Promise<{
	extensions: Extension[];
	errors: Array<{ path: string; error: string }>;
}> {
	const state = resourceInternals(loader);
	const extensions: Extension[] = [];
	const errors: Array<{ path: string; error: string }> = [];
	let visited = 0;

	for (const [index, inlineExtension] of state.extensionFactories.entries()) {
		if (select && ("only" in select ? !select.only.has(index) : select.except.has(index))) continue;
		if (visited++ > 0) {
			await yieldToEventLoop();
		}
		const descriptor = typeof inlineExtension === "function" ? undefined : inlineExtension;
		if (descriptor?.builtin) continue;
		const factory = typeof inlineExtension === "function" ? inlineExtension : inlineExtension.factory;
		const extensionPath = `<inline:${descriptor?.name ?? index + 1}>`;
		try {
			const extension = await loadExtensionFromFactory(
				factory,
				state.cwd,
				state.eventBus,
				runtime,
				extensionPath,
				packageMcpServerSource,
				inheritanceSnapshotProvider,
			);
			extension.hidden = descriptor?.hidden;
			extension.replaceable = descriptor?.replaceable === true;
			if (descriptor?.bundled) extension.sourceInfo.configurationOrigin = "bundled";
			inlineFactoryIndex.set(extension, index);
			extensions.push(extension);
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ShutdownFailed") throw error;
			const message = error instanceof Error ? error.message : "failed to load extension";
			errors.push({ path: extensionPath, error: message });
		}
	}

	return { extensions, errors };
}

function omitReplacedBuiltins(result: LoadExtensionsResult): void {
	const names = (extension: Extension) => [
		...[...extension.tools.keys()].map((name) => `tool:${name}`),
		...[...extension.commands.keys()].map((name) => `command:${name}`),
		...[...extension.flags.keys()].map((name) => `flag:${name}`),
	];
	const taken = new Map(
		result.extensions
			.filter((extension) => !extension.replaceable)
			.flatMap((extension) => names(extension).map((name) => [name, extension] as const)),
	);
	result.extensions = result.extensions.filter((extension) => {
		if (!extension.replaceable) return true;
		const replacement = names(extension)
			.map((name) => ({ name, owner: taken.get(name) }))
			.find((entry) => entry.owner !== undefined);
		if (!replacement?.owner) return true;
		if (extension.path.startsWith(BUILTIN_PATH_PREFIX)) {
			const [kind, rawName] = replacement.name.split(":", 2);
			const registeredName = kind === "command" ? `/${rawName}` : kind === "flag" ? `--${rawName}` : rawName;
			result.warnings ??= [];
			result.warnings.push({
				path: extension.path,
				warning: `Extension ${replacement.owner.path} registers ${kind} \`${registeredName}\`, so built-in extension \`${extension.path.slice(BUILTIN_PATH_PREFIX.length)}\` was replaced. Run \`atomic config\` to enable the builtin, then disable or remove the replacement extension. Keep only one enabled.`,
			});
		}
		return false;
	});
}

export function resolveInheritedExtensionOverlaps(extensionsResult: LoadExtensionsResult): void {
	extensionsResult.overlaps = [];
	removeInheritedRegistrations("tool", extensionsResult, (extension) => extension.tools);
	removeInheritedRegistrations("command", extensionsResult, (extension) => extension.commands);
	removeInheritedRegistrations("flag", extensionsResult, (extension) => extension.flags);
	removeInheritedRegistrations("shortcut", extensionsResult, (extension) => extension.shortcuts);
	omitReplacedBuiltins(extensionsResult);
	installRegistrationPolicy(extensionsResult);
	rebuildFlagDefaults(extensionsResult);

	for (const conflict of detectExtensionConflicts(extensionsResult.extensions)) {
		extensionsResult.errors.push({ path: conflict.path, error: conflict.message });
	}
}

function removeInheritedRegistrations<K extends string, V>(
	resourceType: OverlappingResourceType,
	extensionsResult: LoadExtensionsResult,
	getRegistrations: (extension: Extension) => Map<K, V>,
): void {
	const bundledOwners = new Map<K, Extension>();
	for (const extension of extensionsResult.extensions) {
		if (extension.sourceInfo.configurationOrigin !== "bundled") continue;
		for (const name of getRegistrations(extension).keys()) {
			if (!bundledOwners.has(name)) bundledOwners.set(name, extension);
		}
	}
	for (const extension of extensionsResult.extensions) {
		if (extension.sourceInfo.configurationOrigin !== "inherited-pi") continue;
		const registrations = getRegistrations(extension);
		for (const name of [...registrations.keys()]) {
			const bundledOwner = bundledOwners.get(name);
			if (!bundledOwner) continue;
			registrations.delete(name);
			recordOverlap(extensionsResult, resourceType, name, bundledOwner, extension);
		}
	}
}

function installRegistrationPolicy(extensionsResult: LoadExtensionsResult): void {
	extensionsResult.runtime.flagOwners ??= new Map();
	const flagOwners = extensionsResult.runtime.flagOwners;
	extensionsResult.runtime.flagOwnerOrigins ??= new Map();
	const flagOwnerOrigins = extensionsResult.runtime.flagOwnerOrigins;
	extensionsResult.runtime.canRegisterResource = (extension, resourceType, name) => {
		if (resourceType === "prompt") return true;
		if (extension.sourceInfo.configurationOrigin === "inherited-pi") {
			const bundledOwner = extensionsResult.extensions.find(
				(candidate) =>
					candidate.sourceInfo.configurationOrigin === "bundled" &&
					hasActiveOrPendingRegistration(extensionsResult.runtime, candidate, resourceType, name),
			);
			if (!bundledOwner) return true;
			recordOverlap(extensionsResult, resourceType, name, bundledOwner, extension);
			return false;
		}
		const isBundled = extension.sourceInfo.configurationOrigin === "bundled";
		for (const inherited of extensionsResult.extensions) {
			if (
				inherited.sourceInfo.configurationOrigin !== "inherited-pi" ||
				!hasActiveOrPendingRegistration(extensionsResult.runtime, inherited, resourceType, name)
			)
				continue;
			if (resourceType === "flag" && flagOwners.get(name) === inherited.path) {
				flagOwners.delete(name);
				flagOwnerOrigins.delete(name);
				if (!extensionsResult.runtime.explicitFlagNames?.has(name))
					extensionsResult.runtime.flagValues.delete(name);
			}
			deleteRegistration(extensionsResult.runtime, inherited, resourceType, name);
			if (isBundled) recordOverlap(extensionsResult, resourceType, name, extension, inherited);
		}
		return true;
	};
}

function hasActiveOrPendingRegistration(
	runtime: ExtensionRuntime,
	extension: Extension,
	resourceType: Exclude<OverlappingResourceType, "prompt">,
	name: string,
): boolean {
	return (
		hasRegistration(extension, resourceType, name) ||
		runtime.hasPendingResourceRegistration?.(extension, resourceType, name) === true
	);
}

function hasRegistration(
	extension: Extension,
	resourceType: Exclude<OverlappingResourceType, "prompt">,
	name: string,
): boolean {
	switch (resourceType) {
		case "tool":
			return extension.tools.has(name);
		case "command":
			return extension.commands.has(name);
		case "flag":
			return extension.flags.has(name);
		case "shortcut":
			return extension.shortcuts.has(name as KeyId);
	}
}

function deleteRegistration(
	runtime: ExtensionRuntime,
	extension: Extension,
	resourceType: Exclude<OverlappingResourceType, "prompt">,
	name: string,
): void {
	runtime.deletePendingResourceRegistration?.(extension, resourceType, name);
	switch (resourceType) {
		case "tool":
			extension.tools.delete(name);
			break;
		case "command":
			extension.commands.delete(name);
			break;
		case "flag":
			extension.flags.delete(name);
			break;
		case "shortcut":
			extension.shortcuts.delete(name as KeyId);
			break;
	}
}

function recordOverlap(
	extensionsResult: LoadExtensionsResult,
	resourceType: OverlappingResourceType,
	name: string,
	bundled: Extension,
	inherited: Extension,
): void {
	extensionsResult.overlaps ??= [];
	const overlaps = extensionsResult.overlaps;
	if (
		overlaps.some(
			(overlap) =>
				overlap.resourceType === resourceType &&
				overlap.name === name &&
				overlap.inherited.path === inherited.sourceInfo.path,
		)
	)
		return;
	overlaps.push({ resourceType, name, bundled: bundled.sourceInfo, inherited: inherited.sourceInfo });
}

function rebuildFlagDefaults(extensionsResult: LoadExtensionsResult): void {
	extensionsResult.runtime.flagValues.clear();
	extensionsResult.runtime.flagOwners ??= new Map();
	const flagOwners = extensionsResult.runtime.flagOwners;
	extensionsResult.runtime.flagOwnerOrigins ??= new Map();
	const flagOwnerOrigins = extensionsResult.runtime.flagOwnerOrigins;
	flagOwners.clear();
	flagOwnerOrigins.clear();
	for (const extension of extensionsResult.extensions) {
		for (const [name, flag] of extension.flags) {
			if (!flagOwners.has(name)) {
				flagOwners.set(name, extension.path);
				flagOwnerOrigins.set(name, extension.sourceInfo.configurationOrigin);
			}
			if (
				flagOwnerOrigins.get(name) === extension.sourceInfo.configurationOrigin &&
				flag.default !== undefined &&
				!extensionsResult.runtime.flagValues.has(name)
			) {
				extensionsResult.runtime.flagValues.set(name, flag.default);
			}
		}
	}
}

function detectExtensionConflicts(extensions: Extension[]): Array<{ path: string; message: string }> {
	const conflicts: Array<{ path: string; message: string }> = [];

	// Track which extension registered each tool and flag
	const toolOwners = new Map<string, string>();
	const flagOwners = new Map<string, string>();

	for (const ext of extensions) {
		// Check tools
		for (const toolName of ext.tools.keys()) {
			const existingOwner = toolOwners.get(toolName);
			if (existingOwner && existingOwner !== ext.path) {
				conflicts.push({
					path: ext.path,
					message: `Tool "${toolName}" conflicts with ${existingOwner}`,
				});
			} else {
				toolOwners.set(toolName, ext.path);
			}
		}

		// Check flags
		for (const flagName of ext.flags.keys()) {
			const existingOwner = flagOwners.get(flagName);
			if (existingOwner && existingOwner !== ext.path) {
				conflicts.push({
					path: ext.path,
					message: `Flag "--${flagName}" conflicts with ${existingOwner}`,
				});
			} else {
				flagOwners.set(flagName, ext.path);
			}
		}
	}

	return conflicts;
}
