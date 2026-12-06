/**
 * The secret scan a host asks for with `atomic snapshots host save --scan-secrets-file <file>`, or the same option on
 * `host publish`: before any upload, every byte range the command would upload is read back from the same copy it
 * uploads from (a save's point-in-time copy, or the whole base image a publish reads through the helper's descriptor),
 * widened on both sides so a value that crosses a range edge is still found, and the command refuses when a listed
 * value appears in UTF-8, UTF-16LE or UTF-16BE.
 */

import { constants as fsConstants, open, read } from "node:fs";
import { promisify } from "node:util";
import { type BlockdiffChunkRange, SnapshotError } from "./types.js";

const readAsync = promisify(read);

/** The largest secrets file Atomic reads. */
const MAX_SECRETS_FILE_BYTES = 1024 * 1024;
/** The most values one secrets file may list. */
const MAX_SECRET_VALUES = 4096;
/** The shortest value, in bytes: a shorter one also matches ordinary data, so every save would refuse. */
const MIN_SECRET_VALUE_BYTES = 8;
/** The longest value, in bytes. */
const MAX_SECRET_VALUE_BYTES = 64 * 1024;
/** How much of the image one read covers. */
const SCAN_WINDOW_BYTES = 8 * 1024 * 1024;

/** The forms of a value the scan looks for: Windows stores most text, credentials included, as UTF-16. */
const SCANNED_ENCODINGS = [
	{ name: "UTF-8", encode: (utf8: Buffer) => utf8 },
	{ name: "UTF-16LE", encode: (utf8: Buffer) => Buffer.from(utf8.toString("utf8"), "utf16le") },
	{ name: "UTF-16BE", encode: (utf8: Buffer) => Buffer.from(utf8.toString("utf8"), "utf16le").swap16() },
] as const;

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
	/** Each value's UTF-8 bytes; the scan also looks for its UTF-16LE and UTF-16BE forms. */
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

/** Whether `[start, end)` overlaps any changed range (`ranges` sorted by offset). */
function overlapsChangedRange(sortedRanges: readonly BlockdiffChunkRange[], start: number, end: number): boolean {
	let lo = 0;
	let hi = sortedRanges.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (sortedRanges[mid]!.offset + sortedRanges[mid]!.length <= start) lo = mid + 1;
		else hi = mid;
	}
	const candidate = sortedRanges[lo];
	return candidate !== undefined && candidate.offset < end;
}

/**
 * Refuses with `secret-in-diff` when a listed value, in UTF-8, UTF-16LE or UTF-16BE, overlaps a byte the save would
 * upload. Each changed range is read widened by the longest encoded value's length minus one, so a value that only
 * partly falls inside a changed range is found too. A read that fails refuses rather than passing.
 */
export async function assertNoSecretsInChangedRanges(options: SecretScanOptions): Promise<void> {
	if (options.values.length === 0 || options.ranges.length === 0) return;
	const forms = options.values.flatMap((value, index) =>
		SCANNED_ENCODINGS.map(({ name, encode }) => ({ index, encoding: name, bytes: encode(value) })),
	);
	const longest = Math.max(...forms.map((form) => form.bytes.length));
	const margin = longest - 1;
	const sortedRanges = [...options.ranges].filter((r) => r.length > 0).sort((a, b) => a.offset - b.offset);
	const intervals = widenedIntervals(sortedRanges, margin, options.size);
	const ownsFd = !("fd" in options.source);
	const purpose = options.purpose ?? "save";
	const fd =
		"fd" in options.source
			? options.source.fd
			: await promisify(open)(options.source.path, fsConstants.O_RDONLY).catch((error: unknown) => {
					throw scanReadError(error, purpose);
				});
	const window = Buffer.allocUnsafe(Math.min(SCAN_WINDOW_BYTES + margin, Math.max(1, options.size)));
	try {
		for (const interval of intervals) {
			let position = interval.start;
			while (position < interval.end) {
				options.signal?.throwIfAborted();
				const length = Math.min(window.length, interval.end - position);
				let filled = 0;
				while (filled < length) {
					let bytesRead: number;
					try {
						({ bytesRead } = await readAsync(fd, window, filled, length - filled, position + filled));
					} catch (error) {
						throw scanReadError(error, purpose);
					}
					if (bytesRead === 0) {
						throw scanReadError(new Error(`the image ended at byte ${position + filled}`), purpose);
					}
					filled += bytesRead;
				}
				const view = window.subarray(0, length);
				for (const { index, encoding, bytes } of forms) {
					let at = view.indexOf(bytes);
					while (at !== -1) {
						const absolute = position + at;
						if (overlapsChangedRange(sortedRanges, absolute, absolute + bytes.length)) {
							throw secretFound(index, encoding, absolute, purpose);
						}
						at = view.indexOf(bytes, at + 1);
					}
				}
				if (position + length >= interval.end) break;
				position += length - margin;
			}
		}
	} finally {
		if (ownsFd) await promisify((await import("node:fs")).close)(fd).catch(() => {});
	}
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
