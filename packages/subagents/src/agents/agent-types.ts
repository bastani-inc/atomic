import type { FrontmatterValue } from "./frontmatter.js";

export type AgentScope = "user" | "project" | "both";

export type AgentSource = "builtin" | "user" | "project" | "package";

/** Where a package agent comes from: the installed package's source and where it is installed. */
export interface PackageAgentOrigin {
	/** The package source as configured, e.g. `npm:@acme/review-kit`. */
	source: string;
	/** Installed globally (`user`), in the project, or for this run with `-e` (`temporary`). */
	scope: "user" | "project" | "temporary";
}
export type SystemPromptMode = "append" | "replace";
export type AgentDefaultContext = "fresh" | "fork";

export function defaultSystemPromptMode(name: string): SystemPromptMode {
	return name === "delegate" ? "append" : "replace";
}

export function defaultInheritProjectContext(name: string): boolean {
	return name === "delegate";
}

export function defaultInheritSkills(): boolean {
	return false;
}

/** How to replace the removed `fallbackThinkingLevels`, for the error that refuses a file that still has it. */
export const REMOVED_FALLBACK_THINKING_LEVELS_FIX =
	"Write each level on its fallback model instead, for example 'fallbackModels: openai/gpt-5:high, anthropic/claude-haiku-4-5:low'.";

export interface BuiltinAgentOverrideBase {
	model?: string;
	fallbackModels?: string[];
	thinking?: string;
	systemPromptMode: SystemPromptMode;
	inheritProjectContext: boolean;
	inheritSkills: boolean;
	defaultContext?: AgentDefaultContext;
	disabled?: boolean;
	systemPrompt: string;
	skills?: string[];
	tools?: string[];
	mcpDirectTools?: string[];
}

export interface BuiltinAgentOverrideConfig {
	model?: string | false;
	fallbackModels?: string[] | false;
	thinking?: string | false;
	systemPromptMode?: SystemPromptMode;
	inheritProjectContext?: boolean;
	inheritSkills?: boolean;
	defaultContext?: AgentDefaultContext | false;
	disabled?: boolean;
	systemPrompt?: string;
	skills?: string[] | false;
	tools?: string[] | false;
}

export interface BuiltinAgentOverrideInfo {
	scope: "user" | "project";
	path: string;
	base: BuiltinAgentOverrideBase;
}

export interface AgentConfig {
	name: string;
	localName?: string;
	packageName?: string;
	description: string;
	tools?: string[];
	mcpDirectTools?: string[];
	model?: string;
	fallbackModels?: string[];
	thinking?: string;
	systemPromptMode: SystemPromptMode;
	inheritProjectContext: boolean;
	inheritSkills: boolean;
	defaultContext?: AgentDefaultContext;
	systemPrompt: string;
	source: AgentSource;
	filePath: string;
	skills?: string[];
	extensions?: string[];
	output?: string;
	defaultReads?: string[];
	defaultProgress?: boolean;
	interactive?: boolean;
	disabled?: boolean;
	extraFields?: Record<string, FrontmatterValue>;
	override?: BuiltinAgentOverrideInfo;
	/** Set for an agent an installed package ships; such an agent is never modified by agent management. */
	packageOrigin?: PackageAgentOrigin;
}

export interface SubagentSettings {
	overrides: Record<string, BuiltinAgentOverrideConfig>;
	disableBuiltins?: boolean;
}

export const EMPTY_SUBAGENT_SETTINGS: SubagentSettings = { overrides: {} };

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
}
