/**
 * Decodes the CLIXML that PowerShell writes for its error-side streams in the output of a `powershell` tool task.
 *
 * Under `-EncodedCommand`, non-interactive and with stderr on a pipe, PowerShell's console host serializes each error,
 * warning, verbose, debug, information and progress record to stderr: it writes a `#< CLIXML` line when it first
 * serializes one, and the `<Objs>` document body when it flushes, normally at exit. The task supervisor merges stdout
 * and stderr into one stream, so the command's stdout usually arrives between the marker and the body.
 */

const MARKER = Buffer.from("#< CLIXML\r\n");
const BODY_START = Buffer.from("<Objs ");
const BODY_END = Buffer.from("</Objs>");
/** The longest document body held while waiting for its end; a longer one passes through as it arrived. */
const MAX_BODY_BYTES = 1024 * 1024;

const OPEN_TAG = /^<Objs Version="[0-9.]+" xmlns="http:\/\/schemas\.microsoft\.com\/powershell\/2004\/04">/;
const STRING_RECORD = /<S S="([A-Za-z]+)"(?: \/>|>([^<]*)<\/S>)/y;
const DROPPED_RECORD = /<Obj S="(?:progress|information)" /y;
const OBJ_TAG = /<(\/?)Obj\b[^>]*?(\/?)>/g;
const UNKNOWN_ENTITY = /&(?!(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9A-Fa-f]+);)/;
const NAMED_ENTITIES = new Map([
	["amp", "&"],
	["lt", "<"],
	["gt", ">"],
	["quot", '"'],
	["apos", "'"],
]);
/** How the console host prints each stream's record when it writes text instead. */
const LINE_PREFIXES = new Map([
	["warning", "WARNING: "],
	["verbose", "VERBOSE: "],
	["debug", "DEBUG: "],
]);

function decodeString(raw: string): string | undefined {
	if (UNKNOWN_ENTITY.test(raw)) return undefined;
	let valid = true;
	const text = raw.replace(/&(amp|lt|gt|quot|apos|#[0-9]+|#x[0-9A-Fa-f]+);/g, (_match, entity: string) => {
		const named = NAMED_ENTITIES.get(entity);
		if (named !== undefined) return named;
		const codePoint = entity.startsWith("#x")
			? Number.parseInt(entity.slice(2), 16)
			: Number.parseInt(entity.slice(1), 10);
		if (codePoint > 0x10ffff) {
			valid = false;
			return "";
		}
		return String.fromCodePoint(codePoint);
	});
	// PowerShell writes each control character, surrogate and `_x` as the UTF-16 unit `_xHHHH_`.
	return valid
		? text.replace(/_x([0-9A-Fa-f]{4})_/g, (_match, unit: string) => String.fromCharCode(Number.parseInt(unit, 16)))
		: undefined;
}

/** The index just past the `</Obj>` that closes the `<Obj` at `start`. */
function endOfObject(body: string, start: number): number | undefined {
	let depth = 0;
	OBJ_TAG.lastIndex = start;
	for (let tag = OBJ_TAG.exec(body); tag; tag = OBJ_TAG.exec(body)) {
		if (tag[1]) depth--;
		else if (!tag[2]) depth++;
		if (depth === 0) return OBJ_TAG.lastIndex;
	}
	return undefined;
}

/**
 * The text the console host would have printed for a document body, or `undefined` when the body is not one this
 * decoder knows record for record. Raw line breaks mean stdout landed inside the body: PowerShell escapes every line
 * break it serializes.
 */
function decodeBody(body: string): string | undefined {
	if (/[\r\n]/.test(body)) return undefined;
	const open = OPEN_TAG.exec(body);
	if (!open) return undefined;
	let text = "";
	let position = open[0].length;
	while (!body.startsWith("</Objs>", position)) {
		STRING_RECORD.lastIndex = position;
		const record = STRING_RECORD.exec(body);
		if (record) {
			const value = decodeString(record[2] ?? "");
			const prefix = LINE_PREFIXES.get(record[1]);
			if (value === undefined) return undefined;
			// The host serializes an error line with its line break and other records without one.
			if (record[1] === "Error") text += value;
			else if (prefix !== undefined) text += `${prefix}${value}\r\n`;
			else return undefined;
			position = STRING_RECORD.lastIndex;
			continue;
		}
		DROPPED_RECORD.lastIndex = position;
		const end = DROPPED_RECORD.test(body) ? endOfObject(body, position) : undefined;
		if (end === undefined) return undefined;
		position = end;
	}
	return text;
}

/** How many bytes at the end of `data` begin `token`, so a token split across chunks is not missed. */
function partialTokenLength(data: Buffer, token: Buffer): number {
	for (let length = Math.min(token.length - 1, data.length); length > 0; length--) {
		if (data.subarray(data.length - length).equals(token.subarray(0, length))) return length;
	}
	return 0;
}

export interface PowerShellClixmlDecoder {
	/** The bytes ready to show after `chunk`. Bytes that may still belong to a document stay buffered. */
	push(chunk: Buffer): Buffer;
	/** Everything still buffered, as it arrived, and the decoder starts over. */
	flush(): Buffer;
}

/**
 * A streaming decoder for one task's merged output. Each document becomes the lines the console would show for its
 * errors, warnings, verbose and debug records, in order, where its body was; progress and information records are
 * dropped, as the console shows neither. Text outside documents passes through untouched. A document that does not
 * decode, or whose body passes 1 MiB, is emitted as it arrived, with its `#< CLIXML` marker just before its body.
 */
export function createPowerShellClixmlDecoder(): PowerShellClixmlDecoder {
	let state: "text" | "marked" | "body" = "text";
	let pending: Buffer = Buffer.alloc(0);
	// How far into a buffered body `</Objs>` is already known to be absent.
	let searched = 0;
	return {
		push(chunk) {
			pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
			const out: Buffer[] = [];
			for (;;) {
				if (state === "body") {
					const end = pending.indexOf(BODY_END, searched);
					if (end < 0) {
						searched = Math.max(0, pending.length - BODY_END.length + 1);
						if (pending.length <= MAX_BODY_BYTES) break;
						out.push(MARKER, pending);
						pending = Buffer.alloc(0);
						state = "text";
						break;
					}
					const body = pending.subarray(0, end + BODY_END.length);
					const decoded = body.length > MAX_BODY_BYTES ? undefined : decodeBody(body.toString("utf8"));
					out.push(...(decoded === undefined ? [MARKER, body] : [Buffer.from(decoded, "utf8")]));
					pending = pending.subarray(body.length);
					state = "text";
					continue;
				}
				const token = state === "text" ? MARKER : BODY_START;
				const found = pending.indexOf(token);
				if (found < 0) {
					const kept = partialTokenLength(pending, token);
					out.push(pending.subarray(0, pending.length - kept));
					pending = pending.subarray(pending.length - kept);
					break;
				}
				out.push(pending.subarray(0, found));
				if (state === "text") {
					pending = pending.subarray(found + MARKER.length);
					state = "marked";
				} else {
					pending = pending.subarray(found);
					searched = 0;
					state = "body";
				}
			}
			return Buffer.concat(out);
		},
		flush() {
			const rest = state === "text" ? pending : Buffer.concat([MARKER, pending]);
			pending = Buffer.alloc(0);
			state = "text";
			return rest;
		},
	};
}
