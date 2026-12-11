import { isMandatoryRuntimeTool, isTrustedMandatoryRuntimeTool } from "../mandatory-runtime-tools.ts";

import type {
	EntryRenderer,
	Extension,
	ExtensionFlag,
	MarkdownTransformer,
	MessageRenderer,
	RegisteredCommand,
	RegisteredTool,
	ResolvedCommand,
} from "./types.ts";

export function collectRegisteredTools(extensions: Extension[]): RegisteredTool[] {
	const toolsByName = new Map<string, RegisteredTool>();
	for (const ext of extensions) {
		for (const tool of ext.tools.values()) {
			const existing = toolsByName.get(tool.definition.name);
			if (!existing || (isMandatoryRuntimeTool(tool.definition.name) && isTrustedMandatoryRuntimeTool(tool))) {
				toolsByName.set(tool.definition.name, tool);
			}
		}
	}
	return Array.from(toolsByName.values());
}

export function findToolDefinition(
	extensions: Extension[],
	toolName: string,
): RegisteredTool["definition"] | undefined {
	let first: RegisteredTool | undefined;
	for (const ext of extensions) {
		const tool = ext.tools.get(toolName);
		if (!tool) continue;
		first ??= tool;
		if (isMandatoryRuntimeTool(toolName) && isTrustedMandatoryRuntimeTool(tool)) return tool.definition;
	}
	return first?.definition;
}

export function collectFlags(extensions: Extension[]): Map<string, ExtensionFlag> {
	const allFlags = new Map<string, ExtensionFlag>();
	for (const ext of extensions) {
		for (const [name, flag] of ext.flags) {
			if (!allFlags.has(name)) {
				allFlags.set(name, flag);
			}
		}
	}
	return allFlags;
}

export function hasExtensionHandlers(extensions: Extension[], eventType: string): boolean {
	for (const ext of extensions) {
		const handlers = ext.handlers.get(eventType);
		if (handlers && handlers.length > 0) {
			return true;
		}
	}
	return false;
}

/**
 * Custom types whose bundled renderers were added after callers could already register inline SDK `extensionFactories`
 * behind `builtinPackagePaths`: defer `configurationOrigin === "bundled"` only for these types so every other type and
 * source (including `inherited-pi` and pre-existing builtin renderers) keeps exact first-match order.
 */
const DEFERRED_BUNDLED_MESSAGE_RENDERER_TYPES: ReadonlySet<string> = new Set([
	"intercom_subagent_wake",
	"intercom_send_outcome",
	"curator-config",
	"google-account",
	"web-search-results",
	"web-search-content-ready",
	"web-search-error",
]);

export function findMessageRenderer(extensions: Extension[], customType: string): MessageRenderer | undefined {
	const deferBundled = DEFERRED_BUNDLED_MESSAGE_RENDERER_TYPES.has(customType);
	let bundledFallback: MessageRenderer | undefined;
	for (const ext of extensions) {
		const renderer = ext.messageRenderers.get(customType);
		if (!renderer) continue;
		if (deferBundled && ext.sourceInfo?.configurationOrigin === "bundled") {
			bundledFallback ??= renderer;
			continue;
		}
		return renderer;
	}
	return bundledFallback;
}

export function collectMarkdownTransformers(extensions: Extension[]): MarkdownTransformer[] {
	return extensions.flatMap((extension): MarkdownTransformer[] => {
		if (!extension.markdownTransformer) return [];
		const { transformer, messageTypes } = extension.markdownTransformer;
		return [
			(markdown, context) => (messageTypes.has(context.messageType) ? transformer(markdown, context) : markdown),
		];
	});
}

export function findEntryRenderer(extensions: Extension[], customType: string): EntryRenderer | undefined {
	for (const ext of extensions) {
		const renderer = ext.entryRenderers.get(customType);
		if (renderer) return renderer;
	}
	return undefined;
}

export function resolveRegisteredCommands(extensions: Extension[]): ResolvedCommand[] {
	const commands: RegisteredCommand[] = [];
	const counts = new Map<string, number>();

	for (const ext of extensions) {
		for (const command of ext.commands.values()) {
			commands.push(command);
			counts.set(command.name, (counts.get(command.name) ?? 0) + 1);
		}
	}

	const seen = new Map<string, number>();
	const takenInvocationNames = new Set<string>();

	return commands.map((command) => {
		const occurrence = (seen.get(command.name) ?? 0) + 1;
		seen.set(command.name, occurrence);
		let invocationName = (counts.get(command.name) ?? 0) > 1 ? `${command.name}:${occurrence}` : command.name;

		if (takenInvocationNames.has(invocationName)) {
			let suffix = occurrence;
			do {
				suffix++;
				invocationName = `${command.name}:${suffix}`;
			} while (takenInvocationNames.has(invocationName));
		}

		takenInvocationNames.add(invocationName);
		return { ...command, invocationName };
	});
}
