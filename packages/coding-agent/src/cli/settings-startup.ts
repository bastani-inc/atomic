import { inspect } from "node:util";
import chalk from "chalk";
import { isDecisionConfigError } from "../core/decision/errors.js";
import { SESSION_ALREADY_OPEN_EXIT_CODE, SessionAlreadyOpenError } from "../core/session-manager-errors.js";
import { SessionConflictError } from "../core/storage/session/errors.js";
import { isRpcTransportFailure } from "../modes/rpc/rpc-transport-error.ts";

/** How many errors deep a startup failure is read for what caused it. */
const MAX_CAUSE_DEPTH = 8;

/**
 * The storage configuration error `error` is or wraps: a store's open reports one from its database inside a storage
 * error, and an engine relays one by name (#8016).
 */
function storageConfigErrorIn(error: unknown): Error | undefined {
	let current = error;
	for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth++) {
		if (current.name === "StorageConfigError") return current;
		current = current.cause;
	}
	return undefined;
}

/** What a failed startup prints, and the status it exits with. */
interface StartupFailureReport {
	readonly text: string;
	readonly code: number;
}

/** The report of a startup failure Atomic knows, or undefined for any other. */
function knownStartupFailure(error: unknown): StartupFailureReport | undefined {
	if (error instanceof SessionAlreadyOpenError)
		return { text: `Error: ${error.message}`, code: SESSION_ALREADY_OPEN_EXIT_CODE };
	if (error instanceof SessionConflictError) return { text: sessionConflictMessage(error), code: 1 };
	if (isDecisionConfigError(error) || isRpcTransportFailure(error))
		return { text: `Error: ${error.message}`, code: 1 };
	// An update that replaced the installation while Atomic started: its message says to start again.
	if (error instanceof Error && error.name === "UpdatedInstallError") return { text: error.message, code: 1 };
	const config = storageConfigErrorIn(error);
	if (config !== undefined) return { text: `Error: ${config.message}`, code: 1 };
	return undefined;
}

/** One error of a failure's chain as the runtime would print it: its stack, which starts with its name and message. */
function errorText(value: unknown): string {
	if (!(value instanceof Error)) return `Error: ${typeof value === "string" ? value : inspect(value)}`;
	const heading = `${value.name}: ${value.message}`;
	const stack = typeof value.stack === "string" ? value.stack : "";
	if (stack.includes(value.message)) return stack;
	return stack === "" ? heading : `${heading}\n${stack}`;
}

/**
 * A startup failure Atomic does not know, printed as the runtime would print it, with each error it wraps after
 * "Caused by:", instead of leaving it to the runtime (#8016).
 */
function unexpectedStartupFailure(error: unknown): StartupFailureReport {
	const lines: string[] = [];
	let current: unknown = error;
	for (let depth = 0; depth < MAX_CAUSE_DEPTH && (depth === 0 || current !== undefined); depth++) {
		lines.push(depth === 0 ? errorText(current) : `Caused by: ${errorText(current)}`);
		current = current instanceof Error ? current.cause : undefined;
	}
	return { text: lines.join("\n"), code: 1 };
}

/** How long a failed startup waits for {@link loadStartupFailureRedaction} before it prints the safe diagnostic. */
const REDACTION_WAIT_MS = 2_000;

/**
 * The credential shapes the safe diagnostic removes without the full redaction: the user info of URLs, values of
 * password, secret, token and key fields, bearer and basic credentials, and well-known token prefixes.
 */
const FALLBACK_REDACTIONS: readonly (readonly [RegExp, string])[] = [
	[/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/giu, "$1"],
	[
		/\b((?:[a-z0-9]*[-_]?)?(?:password|passwd|pwd|passphrase|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credentials?|authorization)["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/giu,
		"$1[redacted]",
	],
	[/\b(bearer|basic)\s+[a-z0-9._~+/=-]{8,}/giu, "$1 [redacted]"],
	[
		/\b(?:gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|sk-[a-z0-9_-]{20,}|xox[abprs]-[a-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9a-z_-]{35}|glpat-[a-z0-9_-]{20,})\b/giu,
		"[redacted]",
	],
];

function fallbackRedaction(text: string): string {
	return FALLBACK_REDACTIONS.reduce(
		(redacted, [pattern, replacement]) => redacted.replace(pattern, replacement),
		text,
	);
}

/** Every credential shape Atomic redacts elsewhere, once {@link loadStartupFailureRedaction} has loaded it. */
let redactReport: ((text: string) => string) | undefined;
let redactionLoading: Promise<void> | undefined;

/**
 * Loads the full redaction of startup reports, once. Not part of this module: it would put its graph on the path of
 * the early editor's first frame, so startup starts loading it once that frame is drawn, and a failed startup waits
 * for it before it prints (#8016).
 */
export function loadStartupFailureRedaction(): Promise<void> {
	redactionLoading ??= import("../utils/credential-redaction.ts").then(({ redactCredentialShapes }) => {
		redactReport = redactCredentialShapes;
	});
	return redactionLoading;
}

/** The full redaction, waiting at most {@link REDACTION_WAIT_MS} for it to load; undefined when it doesn't. */
async function fullRedaction(): Promise<((text: string) => string) | undefined> {
	if (redactReport !== undefined) return redactReport;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			loadStartupFailureRedaction().catch(() => undefined),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, REDACTION_WAIT_MS);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
	return redactReport;
}

export interface StartupFailureIo {
	readonly error: (text: string) => void;
	readonly exit: (code: number) => never;
}

const PROCESS_IO: StartupFailureIo = {
	error: (text) => console.error(text),
	exit: (code) => process.exit(code),
};

/**
 * Handles a failed CLI or RPC startup: a file or folder of Atomic's state the account may not write, such as an
 * unwritable `~/.atomic`, ends it with status 1 and a message naming it and the command that fixes it, instead of the
 * runtime's stack trace; a failure {@link exitOnDecisionConfigError} knows ends as it says. Any other failure is
 * printed with its stack and what caused it, and ends it with status 1: it never reaches the runtime's handler of
 * unhandled rejections, which prints past the early editor's screen (#8016).
 */
export async function exitOnStartupFailure(error: unknown, io: StartupFailureIo = PROCESS_IO): Promise<never> {
	process.exitCode = 1;
	const [refused, redact] = await Promise.all([stateFolderRefusal(error).catch(() => undefined), fullRedaction()]);
	return printAndExit(error, refused, redact, io);
}

/**
 * Ends Atomic with a failure nothing handled while it started, such as a rejected promise nobody waited for, as
 * {@link exitOnStartupFailure} does, without the check of the state folder, which reads files first (#8016). It sets
 * exit status 1 at once, and the caller's handler of the failure keeps the process running until it has printed.
 */
export function exitOnUnhandledStartupFailure(error: unknown, io: StartupFailureIo = PROCESS_IO): Promise<never> {
	process.exitCode = 1;
	// Already loaded, as it is once the early editor's first frame is drawn: exits now, before any other handler of the
	// failure runs.
	if (redactReport !== undefined) {
		const redact = redactReport;
		return new Promise<never>(() => printAndExit(error, undefined, redact, io));
	}
	return fullRedaction().then((redact) => printAndExit(error, undefined, redact, io));
}

/**
 * Prints the report of `error` and exits with its status: every startup report ends here. With the full redaction,
 * the whole report is printed redacted: each error of the chain, its message, hint and stack. Without it, the safe
 * diagnostic: a report Atomic wrote itself, or the error's name and message, with the fallback's credential shapes
 * removed, and a line saying what was withheld (#8016).
 */
function printAndExit(
	error: unknown,
	refused: StartupFailureReport | undefined,
	redact: ((text: string) => string) | undefined,
	io: StartupFailureIo,
): never {
	let text: string;
	let code = 1;
	try {
		const known = refused ?? knownStartupFailure(error);
		code = known?.code ?? 1;
		if (redact !== undefined) text = redact((known ?? unexpectedStartupFailure(error)).text);
		else if (known !== undefined) text = fallbackRedaction(known.text);
		else {
			const heading =
				error instanceof Error
					? `${error.name}: ${error.message}`
					: `Error: ${typeof error === "string" ? error : typeof error}`;
			text = `${fallbackRedaction(heading)}\nIts stack and the errors it wraps are not shown: they could not be checked for credentials.`;
		}
	} catch {
		text = "Error: Atomic failed to start, and the failure could not be read.";
	}
	try {
		io.error(chalk.red(text));
	} catch {
		// Exits with the failure's status all the same: what failed is the terminal.
	}
	return io.exit(code);
}

/** The report of a state folder the account may not write, or undefined for any other failure. */
async function stateFolderRefusal(error: unknown): Promise<StartupFailureReport | undefined> {
	// Loaded only once startup has failed: it reads Atomic's configuration, which this standalone startup module mustn't carry.
	const { stateFolderRefusalMessage } = await import("./state-folder-refusal.ts");
	const refused = await stateFolderRefusalMessage(error);
	return refused === undefined ? undefined : { text: refused, code: 1 };
}

/** What a run ended by another process's write to its session reports (#5135). */
export function sessionConflictMessage(error: SessionConflictError): string {
	return `Error: Another process wrote to session ${error.sessionId} while this one was writing to it (expected ${error.expectedSeq} entries, found ${error.actualSeq}), so this run stopped. Resume the session again to continue from what was saved.`;
}

/**
 * Handles a failed CLI startup. Invalid `decisionModel` settings, a failed isolated engine and a storage configuration
 * error, also one a storage error wraps, print their diagnostic once without a host stack and exit with status 1.
 * Migrated legacy settings do not reach this path. Another process writing to the session while this one did ends the
 * run with status 1, and a session another live process holds with status 75 (#5135). Unexpected failures are still
 * rethrown.
 */
export function exitOnDecisionConfigError(error: unknown, io: StartupFailureIo = PROCESS_IO): never {
	if (knownStartupFailure(error) === undefined) throw error;
	return printAndExit(error, undefined, redactReport, io);
}
