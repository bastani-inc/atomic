/**
 * Startup's handling of failures nothing else handles while an interactive session starts (#8016). The CLI's entry
 * installs the handlers, in its own code: a module it loaded for them would change the files a running process of an
 * earlier release imports from this installation. They share this state with the modules that start the session
 * through the process, under one registered symbol.
 */

/** What the CLI's entry and the modules that start the session share. */
interface StartupFailures {
	/** A failure is being reported: Atomic exits once it is printed, and nothing else of startup goes on meanwhile. */
	claimed: boolean;
	/** Removes the handlers; undefined while none are installed. */
	release?: () => void;
	/** Run before the report is printed: the early editor gives the terminal back while it shows. */
	beforeReport?: () => void;
}

const KEY = Symbol.for("atomic.startup-failures");

function shared(): StartupFailures {
	const holder = globalThis as { [KEY]?: StartupFailures };
	holder[KEY] ??= { claimed: false };
	return holder[KEY];
}

/**
 * Resolves at once, unless a failure is being reported: then never, so what would show the early editor or start the
 * session waits for Atomic to exit, and takes no screen the report would be printed on and then erased from.
 */
export function untilNoStartupFailure(): Promise<void> {
	return shared().claimed ? new Promise<void>(() => {}) : Promise.resolve();
}

/** Whether a failure is being reported (see {@link untilNoStartupFailure}). */
export function startupFailureClaimed(): boolean {
	return shared().claimed;
}

/** Whether startup's handlers of failures are installed: a failure nothing catches then ends Atomic. */
export function startupFailuresHandled(): boolean {
	return shared().release !== undefined;
}

/** Sets what runs before a failure's report is printed, or nothing. */
export function beforeStartupFailureReport(run: (() => void) | undefined): void {
	shared().beforeReport = run;
}

/** The session's interface handles failures from here on, unless one is being reported: its handlers stay till then. */
export function releaseStartupFailures(): void {
	const state = shared();
	if (state.claimed) return;
	state.release?.();
	state.release = undefined;
	state.beforeReport = undefined;
}
