import { realpath } from "node:fs/promises";
import {
	type DefaultProjectTrust,
	hasProjectTrustInputsAsync,
	isPathInside,
	ProjectTrustStore,
	type ProjectTrustStoreEntry,
	SettingsManager,
} from "@bastani/atomic";

export interface ChildFolderTrust {
	readonly parentTrusted: boolean;
	readonly launchWorktree: boolean;
	readonly insideParent: boolean;
	readonly childEntry: ProjectTrustStoreEntry | null;
	readonly childHasTrustInputs: boolean;
	readonly defaultProjectTrust: DefaultProjectTrust;
}

export function childKeepsParentTrust(input: ChildFolderTrust): boolean {
	if (!input.parentTrusted || input.launchWorktree || input.insideParent) return true;
	if (input.childEntry) return input.childEntry.decision;
	return input.defaultProjectTrust === "always" || !input.childHasTrustInputs;
}

export async function childFolderSettings(options: {
	readonly parentSettings: SettingsManager;
	readonly parentCwd: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly launchWorktree: boolean;
}): Promise<{ readonly settingsManager: SettingsManager; readonly projectTrustWarning?: string }> {
	const { parentSettings, parentCwd, cwd, agentDir } = options;
	const parentTrusted = parentSettings.isProjectTrusted();
	if (!parentTrusted || options.launchWorktree || cwd === parentCwd) return { settingsManager: parentSettings };
	const [parentPath, childPath] = await Promise.all([
		realpath(parentCwd).catch(() => parentCwd),
		realpath(cwd).catch(() => cwd),
	]);
	if (isPathInside(parentPath, childPath)) return { settingsManager: parentSettings };
	const childEntry = await new ProjectTrustStore(agentDir).getEntryAsync(childPath);
	const defaultProjectTrust = parentSettings.getDefaultProjectTrust();
	const readsInputs = childEntry === null && defaultProjectTrust !== "always";
	const keeps = childKeepsParentTrust({
		parentTrusted,
		launchWorktree: false,
		insideParent: false,
		childEntry,
		childHasTrustInputs: readsInputs && (await hasProjectTrustInputsAsync(childPath)),
		defaultProjectTrust,
	});
	if (keeps) return { settingsManager: parentSettings };
	return {
		settingsManager: await SettingsManager.createAsync(cwd, agentDir, { projectTrusted: false }),
		projectTrustWarning: `${cwd} is not trusted, so its project resources were not loaded`,
	};
}
