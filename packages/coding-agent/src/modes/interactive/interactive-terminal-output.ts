import { ProcessTerminal, type TUI } from "@bastani/atomic-tui";
import { reportDebugAsync } from "../../core/debug.ts";
import { installTerminalOutputGuard } from "../../core/terminal-output-guard.ts";

/**
 * Keep log and warning output off the screen while `renderer` draws on the terminal: it goes to the debug log instead
 * (#6977). Output still reaches the terminal before the renderer starts, while an external editor or a suspended
 * session has the terminal, and after the renderer stops.
 */
export function guardInteractiveTerminalOutput(renderer: Pick<TUI, "isRunning">): () => void {
	return installTerminalOutputGuard({
		ownsTerminal: () => renderer.isRunning,
		isRendererOutput: () => ProcessTerminal.isWritingOwnOutput(),
		record: (source, text) => void reportDebugAsync("engine", "terminal-output", { source, text }),
	});
}
