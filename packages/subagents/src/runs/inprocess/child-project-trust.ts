import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import {
	CONFIG_DIR_NAMES,
	type DefaultProjectTrust,
	hasProjectTrustInputsAsync,
	isPathInside,
	ProjectTrustStore,
	type ProjectTrustStoreEntry,
	SettingsManager,
	TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES,
} from "@bastani/atomic";
import { pathExists } from "../../shared/path-exists.js";

export interface ChildFolderTrust {
	readonly parentTrusted: boolean;
	readonly insideParent: boolean;
	readonly childEntry: ProjectTrustStoreEntry | null;
	readonly childEntryBelowParent: boolean;
	readonly childHasTrustInputs: boolean;
	readonly parentHasTrustInputs: boolean;
	readonly defaultProjectTrust: DefaultProjectTrust;
}

export function childKeepsParentTrust(input: ChildFolderTrust): boolean {
	if (!input.parentTrusted) return true;
	if (input.childEntry && (!input.insideParent || input.childEntryBelowParent)) return input.childEntry.decision;
	if (input.insideParent && (input.childEntry !== null || input.parentHasTrustInputs)) return true;
	return input.defaultProjectTrust === "always" || !input.childHasTrustInputs;
}

const CONTEXT_FILE_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"] as const;

const samePath = (left: string, right: string) => relative(left, right) === "";
const realOrSelf = (path: string) => realpath(path).catch(() => path);

async function isDirectory(path: string): Promise<boolean> {
	return stat(path).then(
		(stats) => stats.isDirectory(),
		() => false,
	);
}

function isTrustFile(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function savedEntryForRealPath(agentDir: string, realPath: string): Promise<ProjectTrustStoreEntry | null> {
	let saved: unknown;
	try {
		const content = await readFile(join(resolve(agentDir), "trust.json"), "utf8");
		saved = JSON.parse(content.charCodeAt(0) === 0xfeff ? content.slice(1) : content);
	} catch {
		return null;
	}
	if (!isTrustFile(saved)) return null;
	const keys = Object.keys(saved).filter((key) => saved[key] === true || saved[key] === false);
	for (let dir = realPath; ; dir = dirname(dir)) {
		const key = keys.find((candidate) => samePath(candidate, dir));
		if (key !== undefined) return { path: key, decision: saved[key] === true };
		if (dirname(dir) === dir) return null;
	}
}

export async function hasTrustInputsBelow(realRoot: string, realCwd: string): Promise<boolean> {
	const below: string[] = [];
	for (let dir = realCwd; !samePath(dir, realRoot) && dirname(dir) !== dir; dir = dirname(dir)) below.push(dir);
	const [home, userSkills, ownConfig, markers, contextAndSkills] = await Promise.all([
		realOrSelf(homedir()),
		realOrSelf(join(homedir(), ".agents", "skills")),
		Promise.all(
			CONFIG_DIR_NAMES.map(
				async (name) =>
					(await isDirectory(join(realCwd, name))) &&
					(
						await Promise.all(
							TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES.map((entry) => pathExists(join(realCwd, name, entry))),
						)
					).some(Boolean),
			),
		),
		Promise.all(
			below.map(async (dir) => {
				const [configDirs, agentsDir] = await Promise.all([
					Promise.all(CONFIG_DIR_NAMES.map((name) => isDirectory(join(dir, name)))),
					isDirectory(join(dir, ".agents")),
				]);
				return { dir, configDirs, agentsDir };
			}),
		),
		Promise.all(
			below.map(async (dir) => {
				const [contextFiles, skillsDir] = await Promise.all([
					Promise.all(CONTEXT_FILE_NAMES.map((name) => pathExists(join(dir, name)))),
					pathExists(join(dir, ".agents", "skills")),
				]);
				return { dir, contextFile: contextFiles.some(Boolean), skillsDir };
			}),
		),
	]);
	if (ownConfig.some(Boolean)) return true;
	const nearest = markers.find((marker) => marker.agentsDir || marker.configDirs.some(Boolean));
	if (nearest && !samePath(nearest.dir, home)) {
		if (nearest.agentsDir) return true;
		const configResources = await Promise.all(
			CONFIG_DIR_NAMES.filter((_, index) => nearest.configDirs[index]).flatMap((name) => [
				pathExists(join(nearest.dir, name, "agents")),
				pathExists(join(nearest.dir, name, "settings.json")),
			]),
		);
		if (configResources.some(Boolean)) return true;
	}
	if (contextAndSkills.some((entry) => entry.contextFile)) return true;
	const skills = await Promise.all(
		contextAndSkills
			.filter((entry) => entry.skillsDir)
			.map(async (entry) => !samePath(await realOrSelf(join(entry.dir, ".agents", "skills")), userSkills)),
	);
	return skills.some(Boolean);
}

export async function childFolderSettings(options: {
	readonly parentSettings: SettingsManager;
	readonly parentCwd: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly worktreeSource?: string;
}): Promise<{ readonly settingsManager: SettingsManager; readonly projectTrustWarning?: string }> {
	const { parentSettings, parentCwd, cwd, agentDir, worktreeSource } = options;
	const folder = worktreeSource ?? cwd;
	const parentTrusted = parentSettings.isProjectTrusted();
	if (!parentTrusted || folder === parentCwd) return { settingsManager: parentSettings };
	const [parentPath, folderPath] = await Promise.all([realOrSelf(parentCwd), realOrSelf(folder)]);
	if (folderPath === parentPath) return { settingsManager: parentSettings };
	const insideParent = isPathInside(parentPath, folderPath);
	const childEntry = insideParent
		? await savedEntryForRealPath(agentDir, folderPath)
		: await new ProjectTrustStore(agentDir).getEntryAsync(folder);
	const defaultProjectTrust = parentSettings.getDefaultProjectTrust();
	const childHasTrustInputs =
		childEntry === null &&
		defaultProjectTrust !== "always" &&
		(insideParent ? await hasTrustInputsBelow(parentPath, folderPath) : await hasProjectTrustInputsAsync(folder));
	const keeps = childKeepsParentTrust({
		parentTrusted,
		insideParent,
		childEntry,
		childEntryBelowParent:
			childEntry !== null && isPathInside(parentPath, childEntry.path) && !isPathInside(childEntry.path, parentPath),
		childHasTrustInputs,
		parentHasTrustInputs: insideParent && childHasTrustInputs && (await hasProjectTrustInputsAsync(parentCwd)),
		defaultProjectTrust,
	});
	if (keeps) return { settingsManager: parentSettings };
	return {
		settingsManager: await SettingsManager.createAsync(cwd, agentDir, { projectTrusted: false }),
		projectTrustWarning:
			worktreeSource === undefined
				? `${cwd} is not trusted, so its project resources were not loaded`
				: `${cwd} is a worktree of ${worktreeSource}, which is not trusted, so its project resources were not loaded`,
	};
}
