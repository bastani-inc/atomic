import { realpath } from "node:fs/promises";
import {
	type DefaultProjectTrust,
	hasProjectTrustInputsAsync,
	hasProjectTrustInputsBelowAsync,
	isPathInside,
	ProjectTrustStore,
	type ProjectTrustStoreEntry,
	SettingsManager,
} from "@bastani/atomic";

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
	const [parentPath, folderPath] = await Promise.all([
		realpath(parentCwd).catch(() => parentCwd),
		realpath(folder).catch(() => folder),
	]);
	if (folderPath === parentPath) return { settingsManager: parentSettings };
	const insideParent = isPathInside(parentPath, folderPath);
	const store = new ProjectTrustStore(agentDir);
	const childEntry = insideParent
		? await store.getEntryForRealPathAsync(folderPath)
		: await store.getEntryAsync(folder);
	const defaultProjectTrust = parentSettings.getDefaultProjectTrust();
	const childHasTrustInputs =
		childEntry === null &&
		defaultProjectTrust !== "always" &&
		(insideParent
			? await hasProjectTrustInputsBelowAsync(parentPath, folderPath)
			: await hasProjectTrustInputsAsync(folder));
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
