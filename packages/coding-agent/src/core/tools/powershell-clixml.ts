const MARKER = Buffer.from("#< CLIXML\r\n");
const BODY_START = Buffer.from("<Objs ");
const BODY_END = Buffer.from("</Objs>");
const CR = 0x0d;
const LF = 0x0a;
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
	return valid
		? text.replace(/_x([0-9A-Fa-f]{4})_/g, (_match, unit: string) => String.fromCharCode(Number.parseInt(unit, 16)))
		: undefined;
}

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

function decodeBody(body: string): string | undefined {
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

function partialTokenLength(data: Buffer, token: Buffer): number {
	for (let length = Math.min(token.length - 1, data.length); length > 0; length--) {
		if (data.subarray(data.length - length).equals(token.subarray(0, length))) return length;
	}
	return 0;
}

export interface PowerShellClixmlDecoder {
	push(chunk: Buffer): Buffer;
	flush(): Buffer;
}

export function createPowerShellClixmlDecoder(): PowerShellClixmlDecoder {
	let state: "text" | "marked" | "body" = "text";
	let pending: Buffer = Buffer.alloc(0);
	let searched = 0;
	return {
		push(chunk) {
			pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
			const out: Buffer[] = [];
			for (;;) {
				if (state === "body") {
					const end = pending.indexOf(BODY_END, searched);
					const size = end < 0 ? pending.length : end + BODY_END.length;
					const unread = pending.subarray(searched, end < 0 ? size : end);
					if (unread.includes(LF) || unread.includes(CR) || size > MAX_BODY_BYTES) {
						out.push(MARKER);
						state = "text";
						continue;
					}
					if (end < 0) {
						searched = Math.max(0, pending.length - BODY_END.length + 1);
						break;
					}
					const body = pending.subarray(0, size);
					const decoded = decodeBody(body.toString("utf8"));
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
