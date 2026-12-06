import type { ToolDefinition } from "../../src/core/extensions/types.js";
import { type OwnBlockRendererKey, withBuiltinToolBlockRenderers } from "../../src/core/tools/builtin-renderers.js";

declare const definition: Omit<ToolDefinition, OwnBlockRendererKey>;

// A definition without renderers of its own is accepted.
export const accepted = withBuiltinToolBlockRenderers(definition);

// The shared tool-block renderers replace a definition's own, so one that brings them is refused: they would never run.
export const refusedCall = withBuiltinToolBlockRenderers({
	...definition,
	// @ts-expect-error A definition-level renderCall would be replaced and never run.
	renderCall: () => undefined as never,
});
export const refusedResult = withBuiltinToolBlockRenderers({
	...definition,
	// @ts-expect-error A definition-level renderResult would be replaced and never run.
	renderResult: () => undefined as never,
});
export const refusedShell = withBuiltinToolBlockRenderers({
	...definition,
	// @ts-expect-error A definition-level renderShell would be replaced and never used.
	renderShell: "self",
});
