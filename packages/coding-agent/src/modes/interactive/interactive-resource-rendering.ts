import type { ResourceOverlap } from "../../core/diagnostics.ts";
import { singleLineDisplayText, terminalDisplayText } from "../../utils/terminal-text.ts";
import {
	getInteractiveEngineContextWarnings,
	getInteractiveEngineResourceExtensions,
	getInteractiveEngineResourceIssues,
	getInteractiveEngineResourceOverlaps,
} from "../interactive-engine/extension-ui-bridge.ts";
import { ThemedText } from "./components/themed-text.js";
import { InteractiveModeBase } from "./interactive-mode-base.ts";
import {
	type Container,
	type ResourceDiagnostic,
	type SourceInfo,
	Spacer,
	type Text,
	theme,
} from "./interactive-mode-deps.ts";
import { mountedResourceSections } from "./interactive-resource-disclosure.ts";

function formatList(values: string[]): string {
	if (values.length <= 1) return values[0] ?? "";
	if (values.length === 2) return `${values[0]} and ${values[1]}`;
	return `${values.slice(0, -1).join(", ")}, and ${values.at(-1)}`;
}

function getShortestUniqueSourceLabels(sources: string[], reservedLabels: ReadonlySet<string>): Map<string, string> {
	const partsBySource = new Map(
		sources.map((source) => [source, source.replace(/\\/g, "/").split("/").filter(Boolean)]),
	);
	const depthBySource = new Map(sources.map((source) => [source, 1]));
	while (true) {
		const groups = new Map<string, string[]>();
		for (const source of sources) {
			const parts = partsBySource.get(source) ?? [source];
			const depth = depthBySource.get(source) ?? 1;
			const label = parts.slice(-depth).join("/") || source;
			groups.set(label, [...(groups.get(label) ?? []), source]);
		}
		const duplicates = [...groups].filter(([label, group]) => group.length > 1 || reservedLabels.has(label));
		if (duplicates.length === 0) {
			return new Map(
				sources.map((source) => {
					const parts = partsBySource.get(source) ?? [source];
					return [source, parts.slice(-(depthBySource.get(source) ?? 1)).join("/") || source];
				}),
			);
		}
		let expanded = false;
		for (const [, group] of duplicates) {
			for (const source of group) {
				const maxDepth = partsBySource.get(source)?.length ?? 1;
				const depth = depthBySource.get(source) ?? 1;
				if (depth < maxDepth) {
					depthBySource.set(source, depth + 1);
					expanded = true;
				}
			}
		}
		if (!expanded) return new Map(sources.map((source) => [source, source]));
	}
}

function getExtensionIdentityPath(resourcePath: string): string {
	const normalized = resourcePath.replace(/\\/g, "/");
	const segments = normalized.split("/").filter(Boolean);
	if (/^index\.[cm]?[jt]sx?$/.test(segments.at(-1) ?? "")) segments.pop();
	return segments.join("/") || normalized;
}

function mergeExtensions(
	hostExtensions: ReadonlyArray<{ path: string; sourceInfo?: SourceInfo; hidden?: boolean }>,
	engineExtensions: ReadonlyArray<{ path: string; sourceInfo?: SourceInfo; hidden?: boolean }>,
): Array<{ path: string; sourceInfo?: SourceInfo }> {
	const merged: Array<{ path: string; sourceInfo?: SourceInfo }> = [];
	const indexByIdentity = new Map<string, number>();
	const hiddenIdentities = new Set<string>();
	for (const extension of [...hostExtensions, ...engineExtensions]) {
		const identity = getExtensionIdentityPath(extension.path);
		if (extension.hidden === true) hiddenIdentities.add(identity);
		const existingIndex = indexByIdentity.get(identity);
		if (existingIndex === undefined) {
			indexByIdentity.set(identity, merged.length);
			merged.push({ path: extension.path, sourceInfo: extension.sourceInfo });
			continue;
		}
		const existing = merged[existingIndex];
		if (existing && !existing.sourceInfo && extension.sourceInfo) {
			merged[existingIndex] = { ...existing, sourceInfo: extension.sourceInfo };
		}
	}
	return merged.filter((extension) => !hiddenIdentities.has(getExtensionIdentityPath(extension.path)));
}

function getOverlapLabels(mode: InteractiveModeBase, overlaps: readonly ResourceOverlap[]): string[] {
	const labels = new Set<string>();
	const localPackageSources = new Set<string>();
	const extensionSources = new Set<string>();
	for (const overlap of overlaps) {
		const sourceInfo = overlap.inherited;
		if (sourceInfo.origin !== "package") {
			extensionSources.add(getExtensionIdentityPath(sourceInfo.path));
			continue;
		}
		if (!mode.isPackageSource(sourceInfo)) {
			localPackageSources.add(sourceInfo.source);
			continue;
		}
		const label = mode.getCompactPackageSourceLabel(sourceInfo);
		if (label) labels.add(label);
	}
	for (const label of getShortestUniqueSourceLabels([...localPackageSources], labels).values()) labels.add(label);
	for (const label of getShortestUniqueSourceLabels([...extensionSources], labels).values()) labels.add(label);
	return [...labels];
}
interface DisplayedOverlapNotice {
	component: Text;
	container: Container;
	fingerprint: string;
}

const displayedOverlapNotices = new WeakMap<InteractiveModeBase, DisplayedOverlapNotice>();

function getOverlapNoticeFingerprint(
	mode: InteractiveModeBase,
	overlaps: readonly ResourceOverlap[],
): string | undefined {
	if (overlaps.length === 0) return undefined;
	const fingerprint = overlaps
		.map((overlap) => `${overlap.resourceType}:${overlap.name}:${overlap.inherited.path}:${overlap.bundled.path}`)
		.sort()
		.join("\n");
	const displayed = displayedOverlapNotices.get(mode);
	if (displayed?.fingerprint === fingerprint && displayed.container.children.includes(displayed.component)) {
		return undefined;
	}
	return fingerprint;
}

InteractiveModeBase.prototype.showLoadedResources = function (
	this: InteractiveModeBase,
	options?: {
		extensions?: Array<{ path: string; sourceInfo?: SourceInfo }>;
		force?: boolean;
		showDiagnosticsWhenQuiet?: boolean;
		targetContainer?: Container;
		keepSections?: boolean;
	},
): void {
	const targetContainer = options?.targetContainer ?? this.chatContainer;
	const showListing = options?.force || this.shouldShowStartupDetails();
	const showDiagnostics = showListing || options?.showDiagnosticsWhenQuiet === true;
	if (!showListing && !showDiagnostics) {
		return;
	}
	const keptSections = options?.keepSections ? mountedResourceSections(targetContainer) : undefined;
	if (targetContainer === this.resourceDisclosureContainer) targetContainer.clear();

	const skillsResult = this.session.resourceLoader.getSkills();
	const promptsResult = this.session.resourceLoader.getPrompts();
	const themesResult = this.session.resourceLoader.getThemes();
	const hostExtensions =
		options?.extensions ??
		this.session.resourceLoader.getExtensions().extensions.map((extension) => ({
			path: extension.path,
			sourceInfo: extension.sourceInfo,
			hidden: extension.hidden,
		}));
	const extensions = mergeExtensions(hostExtensions, getInteractiveEngineResourceExtensions(this.runtimeHost));
	const sourceInfos = new Map<string, SourceInfo>();
	for (const extension of extensions) {
		if (extension.sourceInfo) {
			sourceInfos.set(extension.path, extension.sourceInfo);
		}
	}
	for (const skill of skillsResult.skills) {
		if (skill.sourceInfo) {
			sourceInfos.set(skill.filePath, skill.sourceInfo);
		}
	}
	for (const prompt of promptsResult.prompts) {
		if (prompt.sourceInfo) {
			sourceInfos.set(prompt.filePath, prompt.sourceInfo);
		}
	}
	for (const loadedTheme of themesResult.themes) {
		if (loadedTheme.sourcePath && loadedTheme.sourceInfo) {
			sourceInfos.set(loadedTheme.sourcePath, loadedTheme.sourceInfo);
		}
	}

	if (showListing) {
		// SYSTEM.md / APPEND_SYSTEM.md shape the prompt exactly like AGENTS.md does,
		// so the startup CONTEXT listing names them too.
		const systemPromptSource = this.session.resourceLoader.getSystemPromptSource();
		const contextFiles = [
			...(systemPromptSource ? [systemPromptSource] : []),
			...this.session.resourceLoader.getAppendSystemPromptSources(),
			...this.session.resourceLoader.getAgentsFiles().agentsFiles,
		];

		const expandedSections: {
			context?: string;
			skills?: string;
			prompts?: string;
			extensions?: string;
		} = {};
		if (contextFiles.length > 0) {
			expandedSections.context = contextFiles
				.map((contextFile) => theme.fg("dim", `  ${this.formatDisplayPath(contextFile.path)}`))
				.join("\n");
		}

		const skills = skillsResult.skills;
		if (skills.length > 0) {
			const groups = this.buildScopeGroups(
				skills.map((skill) => ({
					path: skill.filePath,
					sourceInfo: skill.sourceInfo,
				})),
			);
			expandedSections.skills = this.formatScopeGroups(groups, {
				formatPath: (item) => this.formatDisplayPath(item.path),
				formatPackagePath: (item) => this.getShortPath(item.path, item.sourceInfo),
			});
		}

		const prompts = promptsResult.prompts;
		const promptEntries = prompts.map((prompt) => ({
			path: prompt.filePath,
			sourceInfo: prompt.sourceInfo,
			label: `/${prompt.name}`,
		}));
		if (promptEntries.length > 0) {
			const groups = this.buildScopeGroups(promptEntries);
			const promptByPath = new Map(promptEntries.map((prompt) => [prompt.path, prompt.label]));
			expandedSections.prompts = this.formatScopeGroups(groups, {
				formatPath: (item) => promptByPath.get(item.path) ?? this.formatDisplayPath(item.path),
				formatPackagePath: (item) => promptByPath.get(item.path) ?? this.formatDisplayPath(item.path),
			});
		}

		if (extensions.length > 0) {
			const groups = this.buildScopeGroups(extensions);
			expandedSections.extensions = this.formatScopeGroups(groups, {
				formatPath: (item) => this.formatExtensionDisplayPath(item.path),
				formatPackagePath: (item) => this.formatExtensionDisplayPath(this.getShortPath(item.path, item.sourceInfo)),
			});
		}

		this.addResourceDisclosure({
			contextFiles,
			skills,
			prompts,
			extensions,
			expandedSections,
			targetContainer,
			keptSections,
		});
	}

	if (showDiagnostics) {
		const overlaps = [
			...(this.session.resourceLoader.getExtensions().overlaps ?? []),
			...getInteractiveEngineResourceOverlaps(this.runtimeHost),
		];
		const overlapLabels = getOverlapLabels(this, overlaps);
		const overlapFingerprint = getOverlapNoticeFingerprint(this, overlaps);
		if (overlapFingerprint && overlapLabels.length > 0) {
			const sources = formatList(overlapLabels.map((label) => `\`${label}\``));
			const verb = overlapLabels.length === 1 ? "provides" : "provide";
			const notice = new ThemedText(
				() =>
					theme.fg(
						"warning",
						`Extension overlap detected: ${sources} ${verb} resources already bundled with Atomic. Atomic kept its bundled versions; non-conflicting extension features remain available.`,
					),
				0,
				0,
			);
			targetContainer.addChild(notice);
			displayedOverlapNotices.set(this, {
				component: notice,
				container: targetContainer,
				fingerprint: overlapFingerprint,
			});
			targetContainer.addChild(new Spacer(1));
		}

		const addDiagnostics = (name: string, diagnostics: readonly ResourceDiagnostic[]) => {
			if (!diagnostics.length) return;
			targetContainer.addChild(
				new ThemedText(
					() => `${theme.fg("warning", `[${name}]`)}\n${this.formatDiagnostics(diagnostics, sourceInfos)}`,
					0,
					0,
				),
			);
			targetContainer.addChild(new Spacer(1));
		};
		// Shown again after each reload, while the file still cannot be read.
		const contextWarnings =
			getInteractiveEngineContextWarnings(this.runtimeHost) ??
			(this.session.resourceLoader.getContextDiagnostics?.() ?? []).map((diagnostic) => diagnostic.message);
		addDiagnostics(
			"Context warnings",
			contextWarnings.map((message) => ({ type: "warning", message: singleLineDisplayText(message) })),
		);
		addDiagnostics("Skill warnings", skillsResult.diagnostics);
		addDiagnostics("Prompt conflicts", promptsResult.diagnostics);

		const extensionDiagnostics: ResourceDiagnostic[] = [];
		const extensionsResult = this.session.resourceLoader.getExtensions();
		const engineIssues = getInteractiveEngineResourceIssues(this.runtimeHost);
		// An extension's load error can quote anything, such as a terminal control sequence: it is shown as text only.
		for (const error of [...extensionsResult.errors, ...engineIssues.errors]) {
			extensionDiagnostics.push({
				type: "error",
				message: terminalDisplayText(error.error),
				path: singleLineDisplayText(error.path),
			});
		}
		for (const warning of [...(extensionsResult.warnings ?? []), ...engineIssues.warnings]) {
			extensionDiagnostics.push({
				type: "warning",
				message: terminalDisplayText(warning.warning),
				path: singleLineDisplayText(warning.path),
			});
		}

		const commandDiagnostics = this.session.extensionRunner.getCommandDiagnostics();
		extensionDiagnostics.push(...commandDiagnostics);
		extensionDiagnostics.push(...this.getBuiltInCommandConflictDiagnostics(this.session.extensionRunner));

		const shortcutDiagnostics = this.session.extensionRunner.getShortcutDiagnostics();
		extensionDiagnostics.push(...shortcutDiagnostics);

		addDiagnostics("Extension issues", extensionDiagnostics);
		addDiagnostics("Theme conflicts", themesResult.diagnostics);
	}
};
