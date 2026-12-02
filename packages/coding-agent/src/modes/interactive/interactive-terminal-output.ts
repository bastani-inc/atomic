import { ProcessTerminal, type TUI } from "@bastani/atomic-tui";
import { isDebugEnabled, reportDebugAsync } from "../../core/debug.ts";
import { rememberKeptOutput } from "../../core/kept-terminal-output.ts";
import { installTerminalOutputGuard, type NativePanicOutput } from "../../core/terminal-output-guard.ts";
import { createModuleRequire } from "../../utils/module-require.js";

function loadNativePanicOutput(): NativePanicOutput | undefined {
	try {
		return createModuleRequire(import.meta.url)("@bastani/atomic-natives") as NativePanicOutput;
	} catch {
		return undefined;
	}
}

/**
 * Keep log and warning output off the screen while `renderer` draws on the terminal (#6977): `/debug` shows the most
 * recent records, and the debug log keeps them while debug mode is on. Output still reaches the terminal before the
 * renderer starts, while an external editor or a suspended session has the terminal, and after the renderer stops.
 * With `onRunningChange`, the native module holds its panic messages while the renderer draws, and they are kept the
 * same way once it stops or the process exits.
 */
export function guardInteractiveTerminalOutput(renderer: Pick<TUI, "isRunning" | "onRunningChange">): () => void {
	return installTerminalOutputGuard({
		ownsTerminal: () => renderer.isRunning === true,
		isRendererOutput: () => ProcessTerminal.isWritingOwnOutput(),
		record: (source, text) => {
			rememberKeptOutput(`terminal-output ${source}`, text);
			if (isDebugEnabled("engine")) void reportDebugAsync("engine", "terminal-output", { source, text: text() });
		},
		watchOwnership: renderer.onRunningChange?.bind(renderer),
		natives: loadNativePanicOutput,
	});
}
