import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import type { CodemodeMode } from "../../core/settings-manager.ts";
import {
	bindCodemodeNotices,
	CODEMODE_TOOL_NAME,
	type CodemodeToolOptions,
	createCodemodeToolDefinition,
	loadCodemodeRenderers,
} from "./tool.js";

export interface CodemodeExtensionOptions {
	mode?: CodemodeMode;
	inlineBudget?: number;
	models?: boolean;
}
export function createCodemodeExtension(options: CodemodeExtensionOptions = {}): ExtensionFactory {
	return (atomic) => {
		atomic.on("session_start", async (_event, ctx) => {
			if (!ctx.hasUI) return;
			try {
				const hasCodemodeHistory = ctx.sessionManager
					.getEntries()
					.some(
						(entry) =>
							entry.type === "message" &&
							entry.message.role === "toolResult" &&
							entry.message.toolName === CODEMODE_TOOL_NAME,
					);
				if (hasCodemodeHistory) await loadCodemodeRenderers();
			} catch {
				// Partial context without sessionManager entries leaves renderer lazy.
			}
		});
		const toolOptions: CodemodeToolOptions = {
			models: options.models ?? true,
			appendEntry: (type, data) => atomic.appendEntry(type, data),
			getToolNamespace: (name) => atomic.getAllTools().find((tool) => tool.name === name)?.namespace,
			getToolGuidelines: () =>
				new Map(atomic.getAllTools().map((tool) => [tool.name, tool.promptGuidelines ?? []] as const)),
			getMode: () =>
				options.mode ?? (atomic.getSettings().codemode?.mode === "only" ? "only" : SETTINGS_DEFAULTS.codemode.mode),
			getInlineBudget: () => options.inlineBudget ?? atomic.getSettings().codemode?.inlineBudget,
			getModelOnlyTools: () => {
				const active = new Set(atomic.getActiveTools());
				return atomic
					.getAllTools()
					.filter((tool) => tool.exposure === "model-only" && active.has(tool.name))
					.map((tool) => tool.name);
			},
		};
		bindCodemodeNotices(toolOptions, (message) =>
			atomic.sendMessage(message, { triggerTurn: true, persistWhenStreaming: true }),
		);
		atomic.registerTool(createCodemodeToolDefinition(toolOptions));
	};
}
export default createCodemodeExtension();
