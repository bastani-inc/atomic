// The example in docs/extensions/authoring.md ("Keep render state in an override") and docs/sdk/reference.md ("Render
// state of built-in tool definitions"), compiled as written except for the import path.
import { Text } from "@bastani/atomic-tui";
import { type BashToolDetails, createBashToolDefinition, type ToolDefinition } from "../../src/index.ts";

// The state your own renderers keep for one call.
interface BashRenderState {
	startedAt?: number;
}

const builtin = createBashToolDefinition(process.cwd());

export const bash: ToolDefinition<typeof builtin.parameters, BashToolDetails | undefined, BashRenderState> = {
	...builtin,
	renderCall(_args, theme, context) {
		context.state.startedAt ??= Date.now();
		return new Text(theme.fg("toolTitle", "bash"), 0, 0);
	},
};
