import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { ENV_DEBUG, getDebugLogPath, getEnvNames } from "../config.js";
import { redactCredentialShapes } from "../utils/credential-redaction.js";
import { DebugLogUnwritableError } from "./debug-errors.ts";
import { isDebugSettingOn } from "./debug-setting.ts";
import { DiagnosticWriter } from "./diagnostic-writer.ts";

/** Diagnostic areas written to the debug log when debug mode is on. */
export type DebugArea = "decision" | "storage" | "engine";

/** No remaining area has a separate environment switch. */
export const DEBUG_AREA_VARIABLES: Readonly<Record<DebugArea, string | undefined>> = {
	decision: undefined,
	storage: undefined,
	engine: undefined,
};

export type DebugValue = string | number | boolean | null | undefined | readonly (string | number)[];
export type DebugFields = Readonly<Record<string, DebugValue>>;

const MAX_DEBUG_TEXT_LENGTH = 2_000;

let debugLogFailure: DebugLogUnwritableError | undefined;

/** Whether debug mode is on through settings, `--debug`, or `ATOMIC_DEBUG=1`. */
export function isDebugEnabled(_area?: DebugArea, env: NodeJS.ProcessEnv = process.env): boolean {
	const debug = getEnvNames(ENV_DEBUG)
		.map((name) => env[name])
		.find((value) => value !== undefined);
	return isDebugSettingOn() || debug === "1";
}

function safeText(text: string): string {
	const redacted = redactCredentialShapes(text);
	return redacted.length > MAX_DEBUG_TEXT_LENGTH ? `${redacted.slice(0, MAX_DEBUG_TEXT_LENGTH)}…` : redacted;
}

function safeValue(value: DebugValue): DebugValue {
	if (typeof value === "string") return safeText(value);
	if (typeof value === "object" && value !== null)
		return value.map((item) => (typeof item === "string" ? safeText(item) : item));
	return value;
}

function safeFields(fields: DebugFields): Record<string, DebugValue> {
	return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, safeValue(value)]));
}

const writer = new DiagnosticWriter(recordFailure, true);
/** Set once the process exits: no UI is left to show a failure, so it is printed. */
let exiting = false;

/**
 * The host's warning function, which `utils/deprecation.ts` registers on `globalThis` as it loads (the bundled
 * packages find it the same way). Looked up rather than imported, so this module stays small on the startup path.
 */
const WARN_KEY = "__atomicWarnDeprecation";
type HostWarn = (message: string, options: { forUi: boolean; level: "warning" }) => void;

function appendLine(path: string, line: string): Promise<void> {
	return writer.append(path, `${line}\n`);
}

/**
 * Write what is still queued as the process exits. Registered as this module loads: a record appended by an exit
 * listener that runs first, such as the native panics the terminal output guard takes, is written even when it is the
 * first one.
 */
function flushAtExit(): void {
	exiting = true;
	writer.flushSync();
}

process.once("exit", flushAtExit);

function appendLineSync(path: string, line: string): void {
	writer.flushSync();
	try {
		mkdirSync(dirname(path), { recursive: true });
		appendFileSync(path, `${line}\n`);
	} catch (error) {
		recordFailure(path, error);
	}
}

function recordFailure(path: string, error: unknown): void {
	if (debugLogFailure !== undefined) return;
	debugLogFailure = new DebugLogUnwritableError(path, { cause: error });
	// Shown once: through the host's warnings, in the chat while the interactive UI runs and never over its screen, or
	// as the process exits when no UI took it. A process without them, or one exiting, prints it now.
	const warn = Reflect.get(globalThis, WARN_KEY) as HostWarn | undefined;
	if (warn !== undefined && !exiting) warn(debugLogFailure.message, { forUi: true, level: "warning" });
	else console.warn(`Warning: ${debugLogFailure.message}`);
}

export async function flushDebugLog(): Promise<void> {
	await writer.written();
}

export function appendDebugRecord(path: string, record: DebugFields): void {
	appendLineSync(path, JSON.stringify(safeFields(record)));
}

export function appendDebugRecordAsync(path: string, record: DebugFields): Promise<void> {
	return appendLine(path, JSON.stringify(safeFields(record)));
}

function debugLogLine(area: DebugArea, event: string, fields: DebugFields): string {
	return JSON.stringify({ at: new Date().toISOString(), pid: process.pid, area, event, data: safeFields(fields) });
}

/** In debug mode, append a redacted diagnostic event to the log that `/debug` shows. */
export function reportDebug(
	area: DebugArea,
	event: string,
	fields: DebugFields,
	_ownOutput?: (variable: string) => void,
	env: NodeJS.ProcessEnv = process.env,
): void {
	if (isDebugEnabled(area, env)) appendLineSync(getDebugLogPath(), debugLogLine(area, event, fields));
}

export function reportDebugAsync(
	area: DebugArea,
	event: string,
	fields: DebugFields,
	_ownOutput?: (variable: string) => void,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	return isDebugEnabled(area, env)
		? appendLine(getDebugLogPath(), debugLogLine(area, event, fields))
		: Promise.resolve();
}

/** The first failure to write a debug log file in this process, if any. Later records are still attempted. */
export function getDebugLogFailure(): DebugLogUnwritableError | undefined {
	return debugLogFailure;
}

/** The debug fields that name a failure a fallback absorbed: its class, stable code, message and first cause (#4660). */
export function failureDebugFields(error: unknown): DebugFields {
	if (!(error instanceof Error)) return { message: String(error) };
	const { code } = error as Error & { code?: unknown };
	const { cause } = error;
	return {
		name: error.name,
		code: typeof code === "string" || typeof code === "number" ? code : undefined,
		message: error.message,
		cause:
			cause instanceof Error ? `${cause.name}: ${cause.message}` : cause === undefined ? undefined : String(cause),
	};
}
