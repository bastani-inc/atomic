/**
 * The handlers of failures nothing else handles while an interactive session starts: from the process's start until
 * the session's interface registers its own (#8016). Small on purpose: the CLI's entry loads it before anything else.
 */
import { hasUnhandledRejectionOwner, shouldThrowUnhandledRejection } from "../utils/unhandled-rejections.ts";

/** What is printed when the report of a failure cannot load either. */
const UNREPORTED =
	"Error: Atomic failed to start, and its report could not load. Start Atomic again; if it fails the same way, install it again.";

let release: (() => void) | undefined;
/** A failure is being reported: Atomic exits once it is printed, and nothing else of startup goes on meanwhile. */
let claimed = false;
/** Run before the report is printed: the early editor gives the terminal back while it shows. */
let beforeReport: (() => void) | undefined;

/**
 * Until {@link releaseStartupFailures}, an exception nothing catches or a rejected promise nothing handles ends Atomic
 * as a failed startup does: with exit status 1, its report redacted, printed on the screen the user returns to. A
 * rejection another listener handles, or one the runtime's `--unhandled-rejections` mode keeps alive, is left as it is.
 * The handlers keep the process running until the report is printed; a failure while it is reported is left out.
 */
export function handleStartupFailures(): void {
	if (release !== undefined) return;
	const fail = (error: unknown) => {
		if (claimed) return;
		claimed = true;
		process.exitCode = 1;
		try {
			beforeReport?.();
		} catch {
			// The report is printed all the same.
		}
		void import("./settings-startup.ts").then(
			({ exitOnUnhandledStartupFailure }) => exitOnUnhandledStartupFailure(error),
			() => {
				console.error(UNREPORTED);
				process.exit(1);
			},
		);
	};
	const onRejection = (reason: unknown, rejected: Promise<unknown>) => {
		if (hasUnhandledRejectionOwner(onRejection, rejected, reason) || !shouldThrowUnhandledRejection(reason)) return;
		fail(reason);
	};
	process.on("uncaughtException", fail);
	process.on("unhandledRejection", onRejection);
	release = () => {
		process.off("uncaughtException", fail);
		process.off("unhandledRejection", onRejection);
	};
}

/**
 * Resolves at once, unless a failure is being reported: then never, so what would show the early editor or start the
 * session waits for Atomic to exit, and takes no screen the report would be printed on and then erased from (#8016).
 */
export function untilNoStartupFailure(): Promise<void> {
	return claimed ? new Promise<void>(() => {}) : Promise.resolve();
}

/** Whether a failure is being reported (see {@link untilNoStartupFailure}). */
export function startupFailureClaimed(): boolean {
	return claimed;
}

/** Whether startup's handlers of failures are installed: a failure nothing catches then ends Atomic. */
export function startupFailuresHandled(): boolean {
	return release !== undefined;
}

/** Sets what runs before a failure's report is printed, or nothing. */
export function beforeStartupFailureReport(run: (() => void) | undefined): void {
	beforeReport = run;
}

/** The session's interface handles failures from here on, unless one is being reported: its handlers stay till then. */
export function releaseStartupFailures(): void {
	if (claimed) return;
	release?.();
	release = undefined;
	beforeReport = undefined;
}
