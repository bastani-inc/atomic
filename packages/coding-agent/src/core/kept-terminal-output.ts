import { redactCredentialShapes } from "../utils/credential-redaction.js";

/** How many records of output kept off the screen are remembered. */
const RECENT_OUTPUT_LIMIT = 200;
/** How much of one record is shown. */
const RECENT_TEXT_LIMIT = 2_000;

interface RecentOutput {
	readonly at: Date;
	readonly origin: string;
	readonly text: () => string;
}

const recent: RecentOutput[] = [];

/**
 * Remember output an interactive session kept off the screen (#6977), the most recent {@link RECENT_OUTPUT_LIMIT}
 * records, for `/debug` to show whether or not debug mode is on. `text` is formatted only when it is shown.
 */
export function rememberKeptOutput(origin: string, text: () => string): void {
	recent.push({ at: new Date(), origin, text });
	if (recent.length > RECENT_OUTPUT_LIMIT) recent.shift();
}

/** The remembered records, oldest first, one line each: when, where from, and the redacted text as a JSON string. */
export function recentKeptOutputLines(): string[] {
	return recent.map(({ at, origin, text }) => {
		const redacted = redactCredentialShapes(text());
		const shown = redacted.length > RECENT_TEXT_LIMIT ? `${redacted.slice(0, RECENT_TEXT_LIMIT)}…` : redacted;
		return `${at.toISOString()} ${origin} ${JSON.stringify(shown)}`;
	});
}

/** Forget every remembered record. Exported for tests. */
export function clearKeptOutputForTests(): void {
	recent.splice(0);
}
