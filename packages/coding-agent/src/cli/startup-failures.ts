/**
 * The handlers of failures nothing else handles while an interactive session starts: from the process's start until
 * the session's interface registers its own (#8016). Small on purpose: the CLI's entry loads it before anything else.
 */
import { hasUnhandledRejectionOwner, shouldThrowUnhandledRejection } from "../utils/unhandled-rejections.ts";

/** What is printed when the report of a failure cannot load either. */
const UNREPORTED =
	"Error: Atomic failed to start, and its report could not load. Start Atomic again; if it fails the same way, install it again.";

let release: (() => void) | undefined;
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
	let failing = false;
	const fail = (error: unknown) => {
		if (failing) return;
		failing = true;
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

/** Whether startup's handlers of failures are installed: a failure nothing catches then ends Atomic. */
export function startupFailuresHandled(): boolean {
	return release !== undefined;
}

/** Sets what runs before a failure's report is printed, or nothing. */
export function beforeStartupFailureReport(run: (() => void) | undefined): void {
	beforeReport = run;
}

/** The session's interface handles failures from here on. */
export function releaseStartupFailures(): void {
	release?.();
	release = undefined;
	beforeReport = undefined;
}
