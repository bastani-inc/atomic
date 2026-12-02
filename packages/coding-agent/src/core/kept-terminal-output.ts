import { redactCredentialShapes } from "../utils/credential-redaction.js";

/** How many records of output kept off the screen are remembered. */
const RECENT_OUTPUT_LIMIT = 200;
/** How much of one record is remembered. */
const RECENT_TEXT_LIMIT = 2_000;

interface RecentOutput {
	readonly at: Date;
	readonly origin: string;
	readonly text: string;
}

const recent: RecentOutput[] = [];

/**
 * `text` with credentials redacted and cut to {@link RECENT_TEXT_LIMIT} characters, copied: a slice of a longer string
 * keeps the whole string in memory on both runtimes.
 */
function boundedCopy(text: string): string {
	const redacted = redactCredentialShapes(text);
	if (redacted.length <= RECENT_TEXT_LIMIT) return redacted;
	return Buffer.from(`${redacted.slice(0, RECENT_TEXT_LIMIT)}…`, "utf8").toString("utf8");
}

/**
 * Remember output an interactive session kept off the screen (#6977), the most recent {@link RECENT_OUTPUT_LIMIT}
 * records, for `/debug` to show whether or not debug mode is on. Each is redacted and cut as it is remembered, so the
 * records hold little however much was written.
 */
export function rememberKeptOutput(origin: string, text: string): void {
	recent.push({ at: new Date(), origin, text: boundedCopy(text) });
	if (recent.length > RECENT_OUTPUT_LIMIT) recent.shift();
}

/** The remembered records, oldest first, one line each: when, where from, and the redacted text as a JSON string. */
export function recentKeptOutputLines(): string[] {
	return recent.map(({ at, origin, text }) => `${at.toISOString()} ${origin} ${JSON.stringify(text)}`);
}

/** Forget every remembered record. Exported for tests. */
export function clearKeptOutputForTests(): void {
	recent.splice(0);
}
