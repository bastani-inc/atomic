/** A line of a multi-line secret that many secrets share, such as a PEM armor line (`-----BEGIN … KEY-----`). */
const GENERIC_LINE = /^-----[A-Z0-9 ]+-----$|^[A-Za-z-]+: /u;
/** Fewest base64 characters of a secret's encoding that are redacted, so short secrets do not match random base64. */
const MIN_BASE64_LENGTH = 7;

/**
 * The lines of a multi-line secret that are redacted where they appear on their own: each line, trimmed, that holds a
 * letter or digit and is not a line many secrets share (a PEM armor or header line). A single-line secret has none.
 */
export function distinctiveSecretLines(secret: string): string[] {
	const trimmed = secret.trim();
	if (!trimmed.includes("\n")) return [];
	return trimmed
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => /[\p{L}\p{N}]/u.test(line) && !GENERIC_LINE.test(line));
}

/**
 * The base64 runs that appear wherever `secret`'s bytes are encoded, in standard and URL-safe alphabets: for each of
 * the three alignments of its first byte in a 3-byte group, the characters that only its bits decide.
 */
export function base64Forms(secret: string): string[] {
	const bytes = Buffer.from(secret);
	const forms: string[] = [];
	for (let offset = 0; offset < 3; offset++) {
		const encoded = Buffer.concat([Buffer.alloc(offset), bytes, Buffer.alloc(2)]).toString("base64");
		const form = encoded.slice(Math.ceil((8 * offset) / 6), Math.floor((8 * (offset + bytes.length)) / 6));
		if (form.length >= MIN_BASE64_LENGTH) forms.push(form, form.replaceAll("+", "-").replaceAll("/", "_"));
	}
	return forms;
}
