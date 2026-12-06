import type { ToolRenderers } from "../extensions/types.ts";
import { builtinToolCallRenderer, builtinToolResultRenderer } from "./renderers/builtin-tool-block.ts";

const builtinCalls = new WeakSet<NonNullable<ToolRenderers["renderCall"]>>();
const builtinResults = new WeakSet<NonNullable<ToolRenderers["renderResult"]>>();

export function markBuiltinToolRenderers<T extends ToolRenderers>(definition: T): T {
	if (definition.renderCall) builtinCalls.add(definition.renderCall);
	if (definition.renderResult) builtinResults.add(definition.renderResult);
	return definition;
}

/**
 * A definition handed to {@link withBuiltinToolBlockRenderers} brings no `renderCall`, `renderResult` or `renderShell`
 * of its own: the shared tool-block renderers replace them, so they would never run.
 */
export type WithoutOwnBlockRenderers = {
	readonly renderCall?: never;
	readonly renderResult?: never;
	readonly renderShell?: never;
};

/** The fields of a tool definition that {@link withBuiltinToolBlockRenderers} sets, so a definition leaves out. */
export type OwnBlockRendererKey = "renderCall" | "renderResult" | "renderShell";

export function withBuiltinToolBlockRenderers<T extends ToolRenderers & { name?: string }>(
	definition: T & WithoutOwnBlockRenderers,
	toolName = definition.name,
): T {
	if (toolName === undefined) return markBuiltinToolRenderers(definition);
	return markBuiltinToolRenderers({
		...definition,
		renderShell: "default" as const,
		renderCall: builtinToolCallRenderer(toolName),
		renderResult: builtinToolResultRenderer(toolName),
	});
}

/** A definition's other fields, without the block renderers that wrapping it again would replace. */
export function withoutBlockRenderers<T extends ToolRenderers & { renderShell?: unknown }>(
	definition: T,
): Omit<T, OwnBlockRendererKey> {
	const {
		renderCall: _replacedCall,
		renderResult: _replacedResult,
		renderShell: _replacedShell,
		...rest
	} = definition;
	return rest;
}

export function isBuiltinToolCallRenderer(renderer: ToolRenderers["renderCall"]): boolean {
	return renderer !== undefined && builtinCalls.has(renderer);
}

export function isBuiltinToolResultRenderer(renderer: ToolRenderers["renderResult"]): boolean {
	return renderer !== undefined && builtinResults.has(renderer);
}
