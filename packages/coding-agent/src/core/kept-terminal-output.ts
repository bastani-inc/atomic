import { redactCredentialShapes } from "../utils/credential-redaction.js";

/** How many records of output kept off the screen are remembered. */
const RECENT_OUTPUT_LIMIT = 200;
/** How much of one record is remembered. */
const RECENT_TEXT_LIMIT = 2_000;
/**
 * Longer than any credential redaction recognizes (a private key block runs to a few KB): what lies further than this
 * past the remembered text cannot be part of a credential in it.
 */
const CREDENTIAL_MARGIN = 16_384;

interface RecentOutput {
	readonly at: Date;
	readonly origin: string;
	readonly text: string;
}

const recent: RecentOutput[] = [];

/**
 * `text` with credentials redacted and cut to {@link RECENT_TEXT_LIMIT} characters, as redacting all of it would show
 * them. Only a prefix is redacted: one that, redacted, still runs {@link CREDENTIAL_MARGIN} past the cut, so a
 * credential the prefix splits lies past the cut. The result is always a copy: a slice of a longer string, or a string
 * redaction left as it was, can keep a much longer string in memory on both runtimes.
 */
function boundedCopy(text: string): string {
	let end = RECENT_TEXT_LIMIT + CREDENTIAL_MARGIN;
	let redacted = redactCredentialShapes(text.slice(0, end));
	while (end < text.length && redacted.length < RECENT_TEXT_LIMIT + CREDENTIAL_MARGIN) {
		end *= 2;
		redacted = redactCredentialShapes(text.slice(0, end));
	}
	const cut = redacted.length > RECENT_TEXT_LIMIT ? `${redacted.slice(0, RECENT_TEXT_LIMIT)}…` : redacted;
	return Buffer.from(cut, "utf8").toString("utf8");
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
