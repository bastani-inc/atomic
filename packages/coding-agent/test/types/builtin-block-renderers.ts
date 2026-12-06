import type { Static, TSchema } from "@bastani/atomic-ai/utils/typebox/index";
import type { ToolDefinition } from "../../src/core/extensions/types.js";
import { type OwnBlockRendererKey, withBuiltinToolBlockRenderers } from "../../src/core/tools/builtin-renderers.js";
import type {
	BashToolDetails,
	BashToolInput,
	createBashToolDefinition,
	createEditToolDefinition,
	createPowerShellToolDefinition,
	EditToolDetails,
	EditToolInput,
	PowerShellToolDetails,
	PowerShellToolInput,
} from "../../src/index.ts";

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

// The built-in definitions the SDK creates draw with the shared tool-block renderers, which keep no state a caller can
// read, so their render state is `unknown`. Their parameters and details stay what each tool takes and returns.
type Equal<Left, Right> =
	(<Value>() => Value extends Left ? 1 : 2) extends <Value>() => Value extends Right ? 1 : 2 ? true : false;
type Assert<Condition extends true> = Condition;
type ShapeOf<Definition> =
	Definition extends ToolDefinition<infer Parameters, infer Details, infer State>
		? { input: Static<Parameters>; details: Details; state: State }
		: never;

// ShapeOf reads the type arguments a definition has; a state type that is there is not read as unknown.
export type StatefulDefinition = Assert<
	Equal<ShapeOf<ToolDefinition<TSchema, unknown, { startedAt?: number }>>["state"], { startedAt?: number }>
>;
export type BashDefinitionShape = Assert<
	Equal<
		ShapeOf<ReturnType<typeof createBashToolDefinition>>,
		{ input: BashToolInput; details: BashToolDetails | undefined; state: unknown }
	>
>;
export type PowerShellDefinitionShape = Assert<
	Equal<
		ShapeOf<ReturnType<typeof createPowerShellToolDefinition>>,
		{ input: PowerShellToolInput; details: PowerShellToolDetails | undefined; state: unknown }
	>
>;
export type EditDefinitionShape = Assert<
	Equal<
		ShapeOf<ReturnType<typeof createEditToolDefinition>>,
		{ input: EditToolInput; details: EditToolDetails | undefined; state: unknown }
	>
>;
