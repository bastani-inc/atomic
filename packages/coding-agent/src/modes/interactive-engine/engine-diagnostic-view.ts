import { reportDebugAsync as reportDebug } from "../../core/debug.ts";
import { rememberKeptOutput } from "../../core/kept-terminal-output.ts";
import { type ActivityWatchdogDiagnostic, shouldRenderEngineDiagnosticAsChatError } from "./activity-watchdog.ts";

export interface EngineDiagnosticView {
	stopWorkingLoader(): void;
	showStatus(message: string, persist?: boolean): void;
	showError(message: string): void;
	/** Show one of a series of identical failures, as one row with a count while nothing else is drawn after it. */
	showRepeatedError?(message: string, series: object): void;
}

/**
 * Host presentation policy for interactive-engine diagnostics.
 *
 * What the engine writes to its stderr is log and warning output from Atomic, its dependencies and extensions, not a
 * message for the person using it: it goes to the debug log, never the chat (#6977). An engine that exits still reports
 * that exit with the tail of its stderr. Engine recovery is operational status, not a failure: the engine-death
 * teardown has already remounted the editor and restored focus, so a replacement that succeeds is silent and its reason
 * goes to the debug log. A replacement that fails is a concrete failure and still surfaces. Heartbeat-watchdog gaps
 * stay internal. Concrete engine failures still surface as chat errors.
 */
export function renderEngineDiagnostic(diagnostic: ActivityWatchdogDiagnostic, view: EngineDiagnosticView): void {
	if (diagnostic.source === "stderr") {
		const { message } = diagnostic;
		rememberKeptOutput("engine-stderr", () => message);
		reportDebug("engine", "engine-stderr", { message });
		return;
	}
	if (diagnostic.source === "recovery") {
		view.stopWorkingLoader();
		reportDebug("engine", "interactive-engine-recovery", { message: diagnostic.message });
		return;
	}
	if (!shouldRenderEngineDiagnosticAsChatError(diagnostic)) return;
	if (diagnostic.series !== undefined && view.showRepeatedError)
		view.showRepeatedError(diagnostic.message, diagnostic.series);
	else view.showError(diagnostic.message);
}
