import { gt } from "semver";
import { pathExists as exists } from "../utils/path-exists.ts";
import { runWithConcurrency } from "./package-manager-command.ts";
import { GIT_UPDATE_CONCURRENCY, UPDATE_CHECK_CONCURRENCY } from "./package-manager-constants.ts";
import { isOfflineModeEnabled } from "./package-manager-env.ts";
import {
	getExistingGitInstallPathAsync,
	getInstalledGitHead,
	gitHasAvailableUpdate,
	installGit,
	removeGit,
	updateGit,
} from "./package-manager-git.ts";
import {
	getInstalledNpmVersion,
	getLatestNpmVersion,
	getManagedNpmInstallPath,
	getNewestNpmVersion,
	getNpmInstallPathAsync,
	installNpm,
	installNpmBatch,
	npmHasAvailableUpdate,
	uninstallNpm,
} from "./package-manager-npm.ts";
import { resolveManagerPath } from "./package-manager-paths.ts";
import { emitProgress, withProgress } from "./package-manager-progress.ts";
import {
	assertProjectTrustedForScope,
	buildNoMatchingPackageMessage,
	dedupePackages,
	getPackageIdentity,
	getPackageSourceString,
	parseSource,
} from "./package-manager-source.ts";
import type {
	AtomicReleaseSelection,
	ConfiguredUpdateSource,
	GitUpdateTarget,
	InstalledSourceScope,
	NpmSource,
	NpmUpdateTarget,
	PackageManagerContext,
	PackageUpdate,
	PackageUpdateOptions,
	ParsedSource,
	SourceScope,
} from "./package-manager-types.ts";

export async function install(
	context: PackageManagerContext,
	source: string,
	options?: { local?: boolean },
): Promise<void> {
	const parsed = parseSource(source);
	const scope: SourceScope = options?.local ? "project" : "user";
	assertProjectTrustedForScope(context, scope);
	await withProgress(context, "install", source, `Installing ${source}...`, async () => {
		if (parsed.type === "npm") {
			await installNpm(context, parsed, scope, false);
			return;
		}
		if (parsed.type === "git") {
			await installGit(context, parsed, scope);
			return;
		}
		if (parsed.type === "local") {
			const resolved = resolveManagerPath(context, parsed.path);
			if (!(await exists(resolved))) {
				throw new Error(`Path does not exist: ${resolved}`);
			}
			return;
		}
		throw new Error(`Unsupported install source: ${source}`);
	});
}

export async function remove(
	context: PackageManagerContext,
	source: string,
	options?: { local?: boolean },
): Promise<void> {
	const parsed = parseSource(source);
	const scope: SourceScope = options?.local ? "project" : "user";
	assertProjectTrustedForScope(context, scope);
	await withProgress(context, "remove", source, `Removing ${source}...`, async () => {
		if (parsed.type === "npm") {
			await uninstallNpm(context, parsed, scope);
			return;
		}
		if (parsed.type === "git") {
			await removeGit(context, parsed, scope);
			return;
		}
		if (parsed.type === "local") return;
		throw new Error(`Unsupported remove source: ${source}`);
	});
}

export async function update(
	context: PackageManagerContext,
	source?: string,
	options: PackageUpdateOptions = {},
): Promise<void> {
	const globalSettings = context.settingsManager.getGlobalSettings();
	const projectSettings = context.settingsManager.getProjectSettings();
	const identity = source ? getPackageIdentity(context, source) : undefined;
	let matched = false;
	const updateSources: ConfiguredUpdateSource[] = [];

	for (const pkg of globalSettings.packages ?? []) {
		const sourceStr = getPackageSourceString(pkg);
		if (identity && getPackageIdentity(context, sourceStr, "user") !== identity) continue;
		matched = true;
		updateSources.push({ source: sourceStr, scope: "user" });
	}
	for (const pkg of projectSettings.packages ?? []) {
		const sourceStr = getPackageSourceString(pkg);
		if (identity && getPackageIdentity(context, sourceStr, "project") !== identity) continue;
		matched = true;
		updateSources.push({ source: sourceStr, scope: "project" });
	}

	if (source && !matched) {
		throw new Error(
			buildNoMatchingPackageMessage(context, source, [
				...(globalSettings.packages ?? []),
				...(projectSettings.packages ?? []),
			]),
		);
	}
	await updateConfiguredSources(context, updateSources, options.atomicRelease);
}

export async function installParsedSource(
	context: PackageManagerContext,
	parsed: ParsedSource,
	scope: SourceScope,
): Promise<void> {
	if (parsed.type === "npm") {
		await installNpm(context, parsed, scope, scope === "temporary");
		return;
	}
	if (parsed.type === "git") {
		await installGit(context, parsed, scope);
	}
}

async function updateConfiguredSources(
	context: PackageManagerContext,
	sources: ConfiguredUpdateSource[],
	atomicRelease: AtomicReleaseSelection | undefined,
): Promise<void> {
	if (isOfflineModeEnabled() || sources.length === 0) return;

	const npmCandidates: NpmUpdateTarget[] = [];
	const gitCandidates: GitUpdateTarget[] = [];
	for (const entry of sources) {
		const parsed = parseSource(entry.source);
		if (parsed.type === "npm") {
			if (!parsed.pinned) npmCandidates.push({ ...entry, parsed });
		} else if (parsed.type === "git") {
			gitCandidates.push({ ...entry, parsed });
		}
	}

	const npmCheckTasks = npmCandidates.map((entry) => async () => {
		const release = followsAtomicRelease(entry.parsed) ? atomicRelease : undefined;
		const check = release
			? await checkAtomicReleaseUpdate(context, entry.parsed, entry.scope, release)
			: await shouldUpdateNpmSource(context, entry.parsed, entry.scope);
		return {
			entry: {
				...entry,
				installedVersion: check.installedVersion,
				targetVersion: check.targetVersion,
				installVersion: release ? check.targetVersion : undefined,
			},
			shouldUpdate: check.shouldUpdate,
		};
	});
	const npmCheckResults = await runWithConcurrency(npmCheckTasks, UPDATE_CHECK_CONCURRENCY);
	const userNpmUpdates: NpmUpdateTarget[] = [];
	const projectNpmUpdates: NpmUpdateTarget[] = [];
	const npmUpdates = npmCheckResults.filter((result) => result.shouldUpdate);
	for (const result of npmUpdates) {
		if (result.entry.scope === "user") userNpmUpdates.push(result.entry);
		else projectNpmUpdates.push(result.entry);
	}

	const tasks: Promise<void>[] = [];
	if (userNpmUpdates.length > 0) tasks.push(updateNpmBatch(context, userNpmUpdates, "user"));
	if (projectNpmUpdates.length > 0) tasks.push(updateNpmBatch(context, projectNpmUpdates, "project"));
	const gitUpdates: UpdatedPackage[] = [];
	if (gitCandidates.length > 0) {
		const gitTasks = gitCandidates.map(
			(entry) => async () =>
				withProgress(context, "update", entry.source, `Updating ${entry.source}...`, async () => {
					const from = await getInstalledGitHead(context, entry.parsed, entry.scope);
					if (context.driver) await context.driver.updateGit(entry.parsed, entry.scope);
					else await updateGit(context, entry.parsed, entry.scope);
					const to = await getInstalledGitHead(context, entry.parsed, entry.scope);
					if (from !== to) gitUpdates.push({ source: entry.source, type: "git", scope: entry.scope, from, to });
				}),
		);
		tasks.push(runWithConcurrency(gitTasks, GIT_UPDATE_CONCURRENCY).then(() => {}));
	}
	// Report what changed even when another package's update failed, then rethrow the first failure.
	const failure = (await Promise.allSettled(tasks)).find((result) => result.status === "rejected");

	const updated: UpdatedPackage[] = [];
	for (const { entry } of npmUpdates) {
		const installedPath = getManagedNpmInstallPath(context, entry.parsed, entry.scope);
		const to = (await exists(installedPath)) ? await getInstalledNpmVersion(installedPath) : undefined;
		if (to !== entry.installedVersion) {
			updated.push({ source: entry.source, type: "npm", scope: entry.scope, from: entry.installedVersion, to });
		}
	}
	// Keep git results in configured order, independent of completion order.
	for (const entry of gitCandidates) {
		const update = gitUpdates.find((u) => u.source === entry.source && u.scope === entry.scope);
		if (update) updated.push(update);
	}
	// Report each changed package, e.g. "npm:foo 1.2.0 -> 1.3.0".
	for (const pkg of updated) {
		const format = (value: string | undefined) =>
			value === undefined ? "(none)" : pkg.type === "git" ? value.slice(0, 7) : value;
		const scope = pkg.scope === "project" ? " (project)" : "";
		emitProgress(context, {
			type: "result",
			action: "update",
			source: pkg.source,
			message: `${pkg.source}${scope} ${format(pkg.from)} -> ${format(pkg.to)}`,
		});
	}
	if (failure) throw failure.reason;
}

/** A configured package whose installed npm version or git commit changed during update(). */
interface UpdatedPackage extends ConfiguredUpdateSource {
	type: "npm" | "git";
	/** npm version or git commit before the update; undefined if it was not installed. */
	from?: string;
	/** npm version or git commit after the update. */
	to?: string;
}

interface NpmUpdateCheck {
	shouldUpdate: boolean;
	installedVersion?: string;
	targetVersion?: string;
}

/** Atomic's own packages ship in lockstep with Atomic, so they follow its release channel unless a spec says otherwise. */
function followsAtomicRelease(source: NpmSource): boolean {
	const isAtomicPackage = source.name === "@bastani/atomic" || source.name.startsWith("@bastani/atomic-");
	return isAtomicPackage && (source.version === undefined || source.version === "latest");
}

async function checkAtomicReleaseUpdate(
	context: PackageManagerContext,
	source: NpmSource,
	scope: InstalledSourceScope,
	release: AtomicReleaseSelection,
): Promise<NpmUpdateCheck> {
	const installedPath = getManagedNpmInstallPath(context, source, scope);
	const installedVersion = (await exists(installedPath)) ? await getInstalledNpmVersion(installedPath) : undefined;
	const targetVersion = release.version ?? (await getNewestNpmVersion(context, source.name));
	const shouldUpdate =
		installedVersion === undefined ||
		(release.version !== undefined ? installedVersion !== targetVersion : gt(targetVersion, installedVersion));
	return { shouldUpdate, installedVersion, targetVersion };
}

async function shouldUpdateNpmSource(
	context: PackageManagerContext,
	source: NpmSource,
	scope: InstalledSourceScope,
): Promise<NpmUpdateCheck> {
	const installedPath = getManagedNpmInstallPath(context, source, scope);
	const installedVersion = (await exists(installedPath)) ? await getInstalledNpmVersion(installedPath) : undefined;
	if (!installedVersion) return { shouldUpdate: true };
	try {
		const targetVersion = await getLatestNpmVersion(
			context,
			source.version ? source.spec : source.name,
			source.range,
		);
		return { shouldUpdate: gt(targetVersion, installedVersion), installedVersion, targetVersion };
	} catch {
		// Preserve existing update behavior when version lookup fails.
		return { shouldUpdate: true, installedVersion };
	}
}

async function updateNpmBatch(
	context: PackageManagerContext,
	sources: NpmUpdateTarget[],
	scope: InstalledSourceScope,
): Promise<void> {
	if (sources.length === 0) return;
	const sourceLabel = sources.length === 1 ? sources[0].source : `${scope} npm packages`;
	const message = sources.length === 1 ? `Updating ${sources[0].source}...` : `Updating ${scope} npm packages...`;
	const specs = sources.map((entry) => {
		if (entry.installVersion) return `${entry.parsed.name}@${entry.installVersion}`;
		return entry.parsed.version ? entry.parsed.spec : `${entry.parsed.name}@latest`;
	});

	await withProgress(context, "update", sourceLabel, message, async () => {
		await installNpmBatch(context, specs, scope);
	});

	await reportUnchangedNpmUpdates(context, sources, scope);
}

/**
 * npm can resolve stale registry metadata shortly after a publish and install the old
 * version without an error. Warn when an announced update did not change the installed version.
 */
async function reportUnchangedNpmUpdates(
	context: PackageManagerContext,
	sources: NpmUpdateTarget[],
	scope: InstalledSourceScope,
): Promise<void> {
	for (const entry of sources) {
		if (!entry.installedVersion || !entry.targetVersion) continue;
		const installedPath = getManagedNpmInstallPath(context, entry.parsed, scope);
		const versionAfter = await getInstalledNpmVersion(installedPath);
		if (versionAfter !== entry.installedVersion) continue;
		emitProgress(context, {
			type: "progress",
			action: "update",
			source: entry.source,
			message: `${entry.source} is still ${versionAfter} (registry reports ${entry.targetVersion}); npm registry metadata may be stale, try again in a few minutes`,
		});
	}
}

export async function checkForAvailableUpdates(context: PackageManagerContext): Promise<PackageUpdate[]> {
	if (isOfflineModeEnabled()) return [];

	const globalSettings = context.settingsManager.getGlobalSettings();
	const projectSettings = context.settingsManager.getProjectSettings();
	const allPackages = [
		...(projectSettings.packages ?? []).map((pkg) => ({ pkg, scope: "project" as const })),
		...(globalSettings.packages ?? []).map((pkg) => ({ pkg, scope: "user" as const })),
	];
	const packageSources = dedupePackages(context, allPackages);
	const checks = packageSources
		.filter((entry): entry is { pkg: typeof entry.pkg; scope: InstalledSourceScope } => entry.scope !== "temporary")
		.map((entry) => async (): Promise<PackageUpdate | undefined> => {
			const source = getPackageSourceString(entry.pkg);
			const parsed = parseSource(source);
			if (parsed.type === "local" || parsed.pinned) return undefined;

			if (parsed.type === "npm") {
				const installedPath = await getNpmInstallPathAsync(context, parsed, entry.scope);
				if (!(await exists(installedPath))) return undefined;
				const hasUpdate = await npmHasAvailableUpdate(context, parsed, installedPath);
				if (!hasUpdate) return undefined;
				return { source, displayName: parsed.name, type: "npm", scope: entry.scope };
			}

			const installedPath = await getExistingGitInstallPathAsync(context, parsed, entry.scope);
			if (!installedPath) return undefined;
			const hasUpdate = context.driver
				? await context.driver.gitHasAvailableUpdate(installedPath)
				: await gitHasAvailableUpdate(context, installedPath);
			if (!hasUpdate) return undefined;
			return { source, displayName: `${parsed.host}/${parsed.path}`, type: "git", scope: entry.scope };
		});

	const results = await runWithConcurrency(checks, UPDATE_CHECK_CONCURRENCY);
	return results.filter((result): result is PackageUpdate => result !== undefined);
}
