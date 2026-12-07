import {
	LIST_MCP_RESOURCE_TEMPLATES_TOOL,
	LIST_MCP_RESOURCES_TOOL,
	READ_MCP_RESOURCE_TOOL,
} from "../extensions/mcp/resources.js";
import { getBuiltinExtensionEntryLabel } from "./extensions/builtin-extension-entry-labels.ts";
import type { SubagentChildPolicy } from "./extensions/types.ts";
import { isMandatoryRuntimeTool } from "./mandatory-runtime-tools.ts";
import { BUILTIN_PATH_PREFIX, type SourceInfo } from "./source-info.ts";
import type { RecordedToolOrigin } from "./tool-origins.ts";

export function createToolNameMatcher(entries: Iterable<string>): (name: string) => boolean {
	const names = new Set<string>();
	const patterns: RegExp[] = [];
	for (const entry of entries) {
		if (!entry.includes("*")) names.add(entry);
		else
			patterns.push(
				new RegExp(
					`^${entry
						.split("*")
						.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
						.join(".*")}$`,
				),
			);
	}
	return (name) => names.has(name) || patterns.some((pattern) => pattern.test(name));
}

/** Tools that earlier releases registered and Atomic removed on purpose; a transcript that recorded one does not make it missing. */
const RETIRED_TOOL_NAMES: ReadonlySet<string> = new Set(["workflow"]);

const OPTIONAL_BUILTIN_EXTENSION_TOOLS: ReadonlyMap<string, string> = new Map([
	["subagent", "subagents"],
	["web_search", "web-access"],
	["code_search", "web-access"],
	["fetch_content", "web-access"],
	["get_search_content", "web-access"],
	["codemode", "codemode"],
	["tool_search", "tool-search"],
]);

export function optionalBuiltinExtensionForTool(name: string): string | undefined {
	return OPTIONAL_BUILTIN_EXTENSION_TOOLS.get(name);
}

export function defaultToolOrigin(name: string): RecordedToolOrigin {
	const builtinExtension = OPTIONAL_BUILTIN_EXTENSION_TOOLS.get(name);
	return builtinExtension !== undefined ? `${BUILTIN_PATH_PREFIX}${builtinExtension}` : "extension";
}

export function classifyToolOrigin(
	name: string,
	sourceInfo: SourceInfo | undefined,
	baseToolNames: { has(toolName: string): boolean },
): RecordedToolOrigin | undefined {
	if (baseToolNames.has(name) || sourceInfo?.path.startsWith("<builtin:")) return "core";
	if (isMandatoryRuntimeTool(name)) return "mandatory";
	if (!sourceInfo || sourceInfo.source === "sdk") return undefined;
	if (sourceInfo.path.startsWith(BUILTIN_PATH_PREFIX)) {
		const ext = sourceInfo.path.slice(BUILTIN_PATH_PREFIX.length);
		return ext.length > 0 ? `${BUILTIN_PATH_PREFIX}${ext}` : "extension";
	}
	if (sourceInfo.configurationOrigin === "bundled") {
		const label = getBuiltinExtensionEntryLabel(sourceInfo.path);
		if (label === "intercom") return "mandatory";
		if (label !== undefined) return `${BUILTIN_PATH_PREFIX}${label}`;
	}
	return "extension";
}

export interface ExtensionLoadFlagsSnapshot {
	readonly noExtensions?: boolean;
	readonly noBuiltinExtensions?: boolean;
	readonly disabledBuiltinExtensions?: readonly string[];
	readonly additionalExtensionPaths?: readonly string[];
}

function isOptionalBuiltinLeftOut(
	builtinExtension: string,
	snapshot: ExtensionLoadFlagsSnapshot,
	knownBuiltinOrigin: boolean,
): boolean {
	if (snapshot.noBuiltinExtensions === true) {
		if (snapshot.disabledBuiltinExtensions?.includes(builtinExtension)) return true;
		return !(snapshot.additionalExtensionPaths?.includes(`${BUILTIN_PATH_PREFIX}${builtinExtension}`) ?? false);
	}
	return knownBuiltinOrigin && (snapshot.disabledBuiltinExtensions?.includes(builtinExtension) ?? false);
}

export function isLeftOutByExtensionFlags(
	name: string,
	snapshot: ExtensionLoadFlagsSnapshot | undefined,
	baseToolNames: { has(toolName: string): boolean },
	recordedOrigin?: RecordedToolOrigin,
): boolean {
	if (!snapshot || baseToolNames.has(name) || isMandatoryRuntimeTool(name)) return false;
	if (recordedOrigin !== undefined) {
		if (recordedOrigin === "core" || recordedOrigin === "mandatory") return false;
		if (recordedOrigin === "extension") return snapshot.noExtensions === true;
		return isOptionalBuiltinLeftOut(recordedOrigin.slice(BUILTIN_PATH_PREFIX.length), snapshot, true);
	}
	const builtinExtension = OPTIONAL_BUILTIN_EXTENSION_TOOLS.get(name);
	if (builtinExtension !== undefined) {
		return isOptionalBuiltinLeftOut(builtinExtension, snapshot, false);
	}
	return snapshot.noExtensions === true;
}

export function isRetiredToolName(name: string): boolean {
	return RETIRED_TOOL_NAMES.has(name);
}

export function isMcpToolName(name: string): boolean {
	return (
		name.startsWith("mcp__") ||
		[LIST_MCP_RESOURCES_TOOL, LIST_MCP_RESOURCE_TEMPLATES_TOOL, READ_MCP_RESOURCE_TOOL].includes(name)
	);
}

interface ToolSelection {
	_allowedToolNames?: Set<string>;
	_allowedTools?: (name: string) => boolean;
	_excludedTools?: (name: string) => boolean;
	_subagentPolicy?: SubagentChildPolicy;
}

export function isRegisteredToolAllowed(selection: ToolSelection, name: string): boolean {
	if (selection._excludedTools?.(name)) return false;
	if (
		(selection._subagentPolicy?.depth ?? 0) >= 1 &&
		selection._allowedTools &&
		isMcpToolName(name) &&
		!selection._allowedToolNames?.has(name)
	)
		return false;
	if (!selection._allowedTools || selection._allowedTools(name)) return true;
	if ((selection._subagentPolicy?.depth ?? 0) >= 1) return false;
	return (
		!!selection._allowedToolNames?.size &&
		![...selection._allowedToolNames].some((entry) => entry.startsWith("mcp__")) &&
		isMcpToolName(name)
	);
}

export function isToolActivatable(
	selection: ToolSelection,
	name: string,
	exposure: string,
	hasToolSearch: boolean,
): boolean {
	if (!selection._allowedTools || selection._allowedTools(name) || !isMcpToolName(name)) return true;
	if ((selection._subagentPolicy?.depth ?? 0) >= 1) return true;
	return exposure !== "direct" && exposure !== "hidden" && hasToolSearch;
}

interface SelectedTools {
	_usesDefaultTools: boolean;
	_appliedDefaultTools: ReadonlySet<string>;
	_allowedToolNames?: ReadonlySet<string>;
	_initialActiveToolNames?: readonly string[];
}

/** Tool names the session's selection asked for, whether or not a tool with each name has registered yet. */
export function selectedToolNames(selection: SelectedTools): ReadonlySet<string> {
	if (selection._usesDefaultTools) return selection._appliedDefaultTools;
	return new Set(selection._allowedToolNames ?? selection._initialActiveToolNames ?? []);
}

/**
 * Default-active tools activate whenever they register. An opt-in tool (`defaultActive: false`)
 * activates only on its first registration, and only when the selection names it, such as
 * `defaultTools: ["+codemode"]` whose extension loads after the session starts. A reload keeps
 * whatever activation the session has given an already registered opt-in tool since.
 */
export function activatesOnRegistration(
	selection: SelectedTools,
	name: string,
	definition: { exposure?: string; defaultActive?: boolean } | undefined,
	alreadyRegistered: boolean,
): boolean {
	const exposure = definition?.exposure ?? "direct";
	if (exposure !== "direct" && exposure !== "model-only") return false;
	if (definition?.defaultActive !== false) return true;
	return !alreadyRegistered && selectedToolNames(selection).has(name);
}
