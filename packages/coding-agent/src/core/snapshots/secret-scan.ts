/**
 * The secret scan a host asks for with `atomic snapshots host save --scan-secrets-file <file>`, or the same option on
 * `host publish`: before any upload, every byte range the command would upload is read back from the same copy it
 * uploads from (a save's point-in-time copy, or the whole base image a publish reads through the helper's descriptor),
 * widened on both sides so a value that crosses a range edge is still found, and the command refuses when a listed
 * value appears in UTF-8, UTF-16LE or UTF-16BE, as hex, or as base64 or base64url of any of those three. Atomic's
 * native module looks for every form of every value in one pass over each range.
 */

import { constants as fsConstants, open, read } from "node:fs";
import { promisify } from "node:util";
import { loadNativeBlockdiff } from "./native-blockdiff.js";
import { type BlockdiffChunkRange, SnapshotError } from "./types.js";

const readAsync = promisify(read);

/** The largest secrets file Atomic reads. */
const MAX_SECRETS_FILE_BYTES = 1024 * 1024;
/** The most values one secrets file may list. */
const MAX_SECRET_VALUES = 4096;
/**
 * The fewest bytes the scan looks for, in a value and in every form of it: anything shorter also matches ordinary data,
 * so every save would refuse.
 */
const MIN_SECRET_VALUE_BYTES = 8;
/** The longest value, in bytes. */
const MAX_SECRET_VALUE_BYTES = 64 * 1024;
/** The characters in one base64 group, each group encoding three bytes. */
const BASE64_GROUP_CHARS = 4;

/**
 * The base64 text a value's bytes always turn into inside longer encoded data, at each of the three byte offsets it can
 * start at within a group of three: the groups made only of the value's bytes. The groups it shares with the bytes before
 * or after it, and any padding, depend on those bytes and are left out: at most one group, `BASE64_GROUP_CHARS`
 * characters, on each side.
 */
function base64Cores(utf8: Buffer, alphabet: "base64" | "base64url"): Buffer[] {
	return [0, 1, 2].map((before) => {
		const text = Buffer.concat([Buffer.alloc(before), utf8]).toString(alphabet);
		const whole = Math.floor((before + utf8.length) / 3) * 4;
		return Buffer.from(text.slice(before === 0 ? 0 : 4, whole), "latin1");
	});
}

const utf16le = (utf8: Buffer): Buffer => Buffer.from(utf8.toString("utf8"), "utf16le");
const utf16be = (utf8: Buffer): Buffer => utf16le(utf8).swap16();

/**
 * The forms of a value the scan looks for: Windows stores most text, credentials included, as UTF-16; configuration
 * files and HTTP headers carry credentials in base64 (Basic authentication, Docker and Kubernetes secrets, JWT parts),
 * on Windows often of UTF-16 text; and dumps and logs show bytes as hex. `edge` is how many characters next to a
 * match may also encode part of the value, so a match widened by it covers every character that does.
 */
const SCANNED_ENCODINGS: readonly {
	readonly name: string;
	readonly edge: number;
	readonly encode: (utf8: Buffer) => Buffer[];
}[] = [
	{ name: "UTF-8", edge: 0, encode: (utf8) => [utf8] },
	{ name: "UTF-16LE", edge: 0, encode: (utf8) => [utf16le(utf8)] },
	{ name: "UTF-16BE", edge: 0, encode: (utf8) => [utf16be(utf8)] },
	{
		name: "hex",
		edge: 0,
		encode: (utf8) => {
			const hex = utf8.toString("hex");
			return [Buffer.from(hex, "latin1"), Buffer.from(hex.toUpperCase(), "latin1")];
		},
	},
	...(["base64", "base64url"] as const).flatMap((alphabet) => [
		{ name: alphabet, edge: BASE64_GROUP_CHARS, encode: (utf8: Buffer) => base64Cores(utf8, alphabet) },
		{
			name: `${alphabet} of UTF-16LE`,
			edge: BASE64_GROUP_CHARS,
			encode: (utf8: Buffer) => base64Cores(utf16le(utf8), alphabet),
		},
		{
			name: `${alphabet} of UTF-16BE`,
			edge: BASE64_GROUP_CHARS,
			encode: (utf8: Buffer) => base64Cores(utf16be(utf8), alphabet),
		},
	]),
];

/** A byte pattern the scan looks for: one form of the listed value at `index`. */
interface ScannedForm {
	readonly index: number;
	readonly encoding: string;
	readonly bytes: Buffer;
	readonly edge: number;
}

function formsOf(utf8: Buffer, index: number): ScannedForm[] {
	return SCANNED_ENCODINGS.flatMap(({ name, edge, encode }) =>
		encode(utf8).map((bytes) => ({ index, encoding: name, bytes, edge })),
	);
}

/** The command a scan runs for, which its refusal names: a save of changed ranges, or a publish of a whole base. */
export type SecretScanPurpose = "save" | "publish";

function invalidSecretsFile(path: string, reason: string, purpose: SecretScanPurpose): SnapshotError {
	return new SnapshotError({
		code: "invalid-setting",
		message: `The secrets file "${path}" can't be used: ${reason}. Nothing was ${purpose === "save" ? "saved" : "published"}.`,
		retryable: false,
	});
}

/**
 * Reads the values listed in a secrets file: JSON `{"values": ["..."]}`. On POSIX systems the file must be a regular
 * file with mode 0600 owned by this user. Any problem refuses with `invalid-setting`, and no message ever contains a
 * value.
 */
export async function readSecretScanValues(
	path: string,
	purpose: SecretScanPurpose = "save",
): Promise<readonly Buffer[]> {
	const refuse = (reason: string) => invalidSecretsFile(path, reason, purpose);
	const openAsync = promisify(open);
	let fd: number;
	try {
		// Never follow a link, and never wait: opening a named pipe with no writer would block before the type check.
		fd = await openAsync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		throw refuse(
			code === "ENOENT"
				? "it doesn't exist"
				: code === "ELOOP"
					? "it is a symbolic link"
					: code === "EACCES" || code === "EPERM"
						? "permission denied"
						: `it can't be opened (${code ?? "unknown error"})`,
		);
	}
	const { fstat, close } = await import("node:fs");
	try {
		const stat = await promisify(fstat)(fd);
		if (!stat.isFile()) throw refuse("it is not a regular file");
		if (process.platform !== "win32") {
			if ((stat.mode & 0o777) !== 0o600) {
				throw refuse(`its mode is ${(stat.mode & 0o777).toString(8)}; it must be 600`);
			}
			if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
				throw refuse("it is owned by another user");
			}
		}
		if (stat.size > MAX_SECRETS_FILE_BYTES) {
			throw refuse(`it is larger than ${MAX_SECRETS_FILE_BYTES} bytes`);
		}
		const buffer = Buffer.alloc(stat.size);
		let filled = 0;
		while (filled < buffer.length) {
			const { bytesRead } = await readAsync(fd, buffer, filled, buffer.length - filled, filled);
			if (bytesRead === 0) break;
			filled += bytesRead;
		}
		return parseSecretScanValues(buffer.subarray(0, filled), refuse);
	} finally {
		await promisify(close)(fd).catch(() => {});
	}
}

function parseSecretScanValues(bytes: Buffer, refuse: (reason: string) => SnapshotError): readonly Buffer[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(bytes.toString("utf8"));
	} catch {
		throw refuse('it is not JSON of the form {"values": ["..."]}');
	}
	const values =
		typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as { values?: unknown }).values
			: undefined;
	if (!Array.isArray(values)) throw refuse('it has no "values" list');
	if (values.length === 0) throw refuse('its "values" list is empty');
	if (values.length > MAX_SECRET_VALUES) {
		throw refuse(`it lists more than ${MAX_SECRET_VALUES} values`);
	}
	// Every entry is kept, duplicates too, so a refusal's value number is the entry's position in the file.
	return values.map((value, index) => {
		if (typeof value !== "string" || value.length === 0) {
			throw refuse(`value #${index + 1} is not a non-empty string`);
		}
		// Half of a surrogate pair has no UTF-8 form, and its UTF-16 forms would be derived from a replacement character.
		if (!value.isWellFormed()) {
			throw refuse(`value #${index + 1} is not valid Unicode text: it has half of a surrogate pair`);
		}
		const bytesOfValue = Buffer.from(value, "utf8");
		if (bytesOfValue.length < MIN_SECRET_VALUE_BYTES) {
			throw refuse(
				`value #${index + 1} is shorter than ${MIN_SECRET_VALUE_BYTES} bytes, so ordinary data in any image could match it; list only whole credentials`,
			);
		}
		if (bytesOfValue.length > MAX_SECRET_VALUE_BYTES) {
			throw refuse(`value #${index + 1} is longer than ${MAX_SECRET_VALUE_BYTES} bytes`);
		}
		// Text outside ASCII can be shorter in UTF-16 than in UTF-8, and its base64 shorter still.
		const short = formsOf(bytesOfValue, index).find((form) => form.bytes.length < MIN_SECRET_VALUE_BYTES);
		if (short !== undefined) {
			throw refuse(
				`value #${index + 1} would be looked for as fewer than ${MIN_SECRET_VALUE_BYTES} bytes in its ${short.encoding} form, so ordinary data in any image could match it; list longer values`,
			);
		}
		return bytesOfValue;
	});
}

/** Where the bytes to scan come from: the checkpoint descriptor (read with pread, never reopened) or an image file. */
export type SecretScanSource = { readonly fd: number } | { readonly path: string };

export interface SecretScanOptions {
	readonly source: SecretScanSource;
	/** The command the scan runs for (default `save`); its refusal says what was left unchanged. */
	readonly purpose?: SecretScanPurpose;
	/** The byte ranges the save would upload, in image offsets. */
	readonly ranges: readonly BlockdiffChunkRange[];
	/** The image's size; reads never go past it. */
	readonly size: number;
	/** Each value's UTF-8 bytes; the scan also looks for the other forms in `SCANNED_ENCODINGS`. */
	readonly values: readonly Buffer[];
	readonly signal?: AbortSignal;
}

interface Interval {
	start: number;
	end: number;
}

/** Changed ranges widened by `margin` on both sides, clamped to the image and merged where they touch. */
function widenedIntervals(ranges: readonly BlockdiffChunkRange[], margin: number, size: number): Interval[] {
	const sorted = ranges
		.filter((r) => r.length > 0)
		.map((r) => ({ start: Math.max(0, r.offset - margin), end: Math.min(size, r.offset + r.length + margin) }))
		.sort((a, b) => a.start - b.start);
	const merged: Interval[] = [];
	for (const next of sorted) {
		const last = merged[merged.length - 1];
		if (last && next.start <= last.end) last.end = Math.max(last.end, next.end);
		else merged.push({ ...next });
	}
	return merged;
}

/**
 * Refuses with `secret-in-diff` when a listed value, in any form `SCANNED_ENCODINGS` lists, overlaps a byte the save
 * would upload: a base64 match counts when it, or the characters next to it that may also encode part of the value, do.
 * Each changed range is read widened by the longest form's length minus one plus its edge, so a value that only partly
 * falls inside a changed range is found too. The native module looks for every form of every value in one pass over
 * those ranges and names the match that starts first. A read that fails refuses rather than passing.
 */
export async function assertNoSecretsInChangedRanges(options: SecretScanOptions): Promise<void> {
	if (options.values.length === 0 || options.ranges.length === 0) return;
	const purpose = options.purpose ?? "save";
	const forms = options.values.flatMap((value, index) => formsOf(value, index));
	const margin = Math.max(...forms.map((form) => form.bytes.length - 1 + form.edge));
	const changed = options.ranges.filter((r) => r.length > 0);
	const reads = widenedIntervals(changed, margin, options.size).map(({ start, end }) => ({
		offset: start,
		length: end - start,
	}));
	options.signal?.throwIfAborted();
	// The native module sets the `onabort` of the signal it is given, so it gets a signal of its own that follows the
	// caller's: a handler the caller set stays as it is, and no handler of the caller's can stop the abort reaching it.
	const scanSignal = options.signal !== undefined ? AbortSignal.any([options.signal]) : new AbortController().signal;
	let found: { readonly pattern: number; readonly offset: number } | undefined | null;
	try {
		found = await loadNativeBlockdiff().secretScanFind({
			...("fd" in options.source ? { fd: options.source.fd } : { file: options.source.path }),
			reads,
			changed: changed.map(({ offset, length }) => ({ offset, length })),
			patterns: forms.map((form) => form.bytes),
			edges: forms.map((form) => form.edge),
			signal: scanSignal,
		});
	} catch (error) {
		options.signal?.throwIfAborted();
		throw scanReadError(error, purpose);
	}
	// A save whose signal aborted stops here, whatever the scan found.
	options.signal?.throwIfAborted();
	if (!found) return;
	const { index, encoding } = forms[found.pattern]!;
	throw secretFound(index, encoding, found.offset, purpose);
}

function secretFound(index: number, encoding: string, offset: number, purpose: SecretScanPurpose): SnapshotError {
	const message =
		purpose === "save"
			? `The save found listed secret value #${index + 1} (${encoding}) in changed data at byte ${offset} of the image, so ` +
				"nothing was uploaded and the chain head is unchanged. Overwrite the value where it is, in the file that " +
				"holds it: deleting the file leaves its bytes in the image's free space, where the next save finds them " +
				"again. Or have the host trim the worktree's free space (for example `fstrim` on its mount). Then save " +
				"again with the same scan."
			: `The publish found listed secret value #${index + 1} (${encoding}) at byte ${offset} of the base image, so ` +
				"nothing was published or recorded. Overwrite the value where it is, in the file that holds it, in the " +
				"machine that built the base: deleting the file leaves its bytes in the image's free space, where the next " +
				"scan finds them again. Or trim the image's free space there (for example `fstrim -a`). Then take a new " +
				"checkpoint and publish it with the same scan.";
	return new SnapshotError({ code: "secret-in-diff", message, retryable: false });
}

function scanReadError(error: unknown, purpose: SecretScanPurpose): SnapshotError {
	if (error instanceof SnapshotError) return error;
	const detail = error instanceof Error ? error.message : String(error);
	return new SnapshotError({
		code: "io",
		message:
			purpose === "save"
				? `The secret scan couldn't read the image (${detail}), so nothing was uploaded and the chain head is unchanged.`
				: `The secret scan couldn't read the base image (${detail}), so nothing was published or recorded.`,
		retryable: false,
		cause: error,
	});
}
