import { visibleWidth } from "@bastani/atomic-tui";
import { SessionLoadingStatus } from "../modes/interactive/components/session-loading-status.js";
import { initTheme } from "../modes/interactive/theme/global-theme.ts";
import { getTerminalTheme, resolveThemeSetting } from "../modes/interactive/theme/terminal-detection.ts";

/** Progress of opening and preparing a selected session before the TUI paints. */
export interface StartupProgress {
	phase(message: string): void;
	/** Clear the row before a prompt takes over. A subsequent phase may show it again. */
	pause(): void;
	done(): void;
}

export type StartupProgressTerminal = Pick<NodeJS.WriteStream, "isTTY" | "write" | "columns" | "on" | "off">;

/** Owns one temporary line, never the input or modes the startup capture will hand to the TUI. */
export function createStartupProgress(terminal: StartupProgressTerminal, themeSetting?: string): StartupProgress {
	let working = false;
	let finished = false;
	let lastLine = "";
	let measuredWidth = 0;
	let writable = true;
	const signals: NodeJS.Signals[] = [];
	const paint = () => {
		if (!writable) return;
		// Leave the cursor at the start so it stays with this row if the terminal reflows it on resize.
		const width = terminal.columns;
		if (!width) return;
		const row = status.render(width - 1)[0] ?? "";
		if (row === lastLine && width === measuredWidth) return;
		if (row || lastLine) {
			const clear = width < measuredWidth && width <= visibleWidth(lastLine) ? "\x1b[J" : "\x1b[K";
			const frame = `\r${clear}${row}\r`;
			try {
				terminal.write(frame);
			} catch {
				// A terminal that cannot be written to never stops a resume or keeps trying to write.
				writable = false;
			}
		}
		lastLine = row;
		measuredWidth = width;
	};
	const status = new SessionLoadingStatus(paint);
	const pause = () => {
		if (!working) return;
		working = false;
		terminal.off("resize", paint);
		process.off("exit", pause);
		for (const signal of signals.splice(0)) process.off(signal, pause);
		status.done();
	};
	return {
		phase(message) {
			if (finished || !writable) return;
			if (!working) {
				working = true;
				terminal.on("resize", paint);
				process.once("exit", pause);
				// Clear before early input restores the terminal and forwards these signals. Never take over an unhandled signal.
				for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
					if (process.listenerCount(signal) === 0) continue;
					signals.push(signal);
					process.prependOnceListener(signal, pause);
				}
				status.begin(() => initTheme(resolveThemeSetting(themeSetting, getTerminalTheme())));
			}
			status.phase(message);
		},
		pause,
		done() {
			finished = true;
			pause();
		},
	};
}
