import { resolve } from "node:path";
import { BUILTIN_PACKAGE_DIR_NAMES } from "./builtin-install-layout.ts";
import type { CreateAgentSessionOptions } from "./sdk-types.ts";
import { applyToolModifiers, getToolListError, isToolModifier } from "./settings-merge.js";
import { createToolNameMatcher, isMcpToolName } from "./tool-selection.ts";
import { allToolNames, getDefaultToolNames } from "./tools/index.js";
import { inheritWorkspace } from "./workspace/session.ts";

/** Internal owner-bound adapter seam. Does not admit work or transfer parent authority. */
export type ChildSessionOptionsResolver = (options: CreateAgentSessionOptions) => CreateAgentSessionOptions;

export type ChildLaunchOptionsResolver = (
	options: CreateAgentSessionOptions,
	mcpDirectTools?: readonly string[],
	signal?: AbortSignal,
) => CreateAgentSessionOptions | Promise<CreateAgentSessionOptions>;

/** Optional undefined values retain inheritance; null and other explicit values do not. */
function definedOptions<T extends object>(options: T | undefined): Partial<T> {
	return Object.fromEntries(Object.entries(options ?? {}).filter(([, value]) => value !== undefined)) as Partial<T>;
}

export function inheritChildSessionOptions(
	parent: CreateAgentSessionOptions,
	child: CreateAgentSessionOptions,
	availableToolNames: readonly string[] = [],
): CreateAgentSessionOptions {
	return inheritChildSessionOptionsWithDefaults(parent, child, availableToolNames, getDefaultToolNames());
}

export function inheritChildSessionOptionsWithDefaults(
	parent: CreateAgentSessionOptions,
	child: CreateAgentSessionOptions,
	availableToolNames: readonly string[],
	defaultToolNames: readonly string[],
): CreateAgentSessionOptions {
	const builtins = { ...parent.builtins, ...definedOptions(child.builtins) };
	for (const name of BUILTIN_PACKAGE_DIR_NAMES) {
		if (parent.builtins?.[name] === false) builtins[name] = false;
	}
	const ceiling = parent.noTools === "all" ? [] : parent.tools;
	const parentAllows = createToolNameMatcher(ceiling ?? []);
	const parentNamesMcp = createToolNameMatcher((ceiling ?? []).filter((entry) => entry.startsWith("mcp__")));
	const toolListError = child.tools ? getToolListError(child.tools) : undefined;
	if (toolListError) throw new Error(`Invalid tools option: ${toolListError}`);
	const codingToolNames = new Set<string>(allToolNames);
	const inheritedCustomToolNames = [...new Set([...availableToolNames, ...(ceiling ?? [])])].filter(
		(name) => !name.includes("*") && !codingToolNames.has(name) && parentAllows(name),
	);
	const childToolNames = child.tools?.some(isToolModifier)
		? applyToolModifiers(
				[
					...((child.noTools ?? parent.noTools)
						? []
						: ((child.settingsManager ?? parent.settingsManager)?.getDefaultToolsWith(defaultToolNames) ??
							defaultToolNames)),
					...inheritedCustomToolNames,
				],
				child.tools,
			)
		: child.tools;
	const childAllows = childToolNames === undefined ? undefined : createToolNameMatcher(childToolNames);
	const tools =
		ceiling === undefined
			? child.tools
			: [...new Set([...availableToolNames, ...ceiling, ...(childToolNames ?? [])])].filter(
					(name) =>
						!name.includes("*") &&
						parentAllows(name) &&
						(!childAllows || childAllows(name)) &&
						(!isMcpToolName(name) || ceiling.includes(name) || parentNamesMcp(name)),
				);
	const parentGate = parent.isFallbackModelAllowed;
	const childGate = child.isFallbackModelAllowed;
	return {
		...parent,
		...definedOptions(child),
		// The parent's admission, or the child's own, is the child's only one: a parent that holds none makes the child
		// hold none, so a `withResourceAdmission` scope the parent's turn happened to start in never gates its child.
		resourceAdmission: parent.resourceAdmission ?? child.resourceAdmission ?? null,
		resourceAdmissionSignal: child.resourceAdmissionSignal,
		resourceAdmissionDelegated: parent.resourceAdmission ? true : child.resourceAdmissionDelegated,
		cwd:
			child.workspace === undefined
				? resolve(parent.cwd!, child.cwd ?? child.sessionManager?.getCwd() ?? ".")
				: child.cwd,
		builtins,
		tools,
		excludedTools: [...(parent.excludedTools ?? []), ...(child.excludedTools ?? [])],
		workspace: inheritWorkspace(parent.workspace, child.workspace),
		noTools: parent.noTools === "all" ? "all" : (child.noTools ?? parent.noTools),
		extensionBindings: { ...parent.extensionBindings, ...definedOptions(child.extensionBindings) },
		isFallbackModelAllowed:
			parentGate && childGate
				? (model, effort) => parentGate(model, effort) && childGate(model, effort)
				: (parentGate ?? childGate),
		...(parent.parentIntercomPolicy === undefined
			? {}
			: { parentIntercomPolicy: parent.parentIntercomPolicy, intercom: undefined }),
	};
}
