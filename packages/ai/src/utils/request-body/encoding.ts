/**
 * The JSON body of a model request, as the UTF-8 bytes of what `JSON.stringify` gives, with the previous request's
 * encoding of each unchanged element of one list reused.
 *
 * A conversation sends its whole history with every request, so most of a request's `messages` (or `input`) are the
 * previous request's, again. A {@link RequestBodyEncoding} keeps the UTF-8 bytes of each element of the last body it
 * encoded, with a private snapshot of the element's content at that time. An element of the next body that matches
 * the snapshot at the same position reuses those bytes; any other element is encoded again. The body is the same,
 * byte for byte, as `new TextEncoder().encode(JSON.stringify(body))`: `JSON.stringify` writes a lone surrogate as an
 * escape, so every part is well-formed text, and the parts meet at ASCII punctuation, so encoding them one by one
 * gives the bytes of encoding them together. Building the bytes this way also spares sending them the encoding of
 * the whole body as text.
 *
 * The snapshot is the reuse condition, not the element's object identity: an element changed in place after it was
 * encoded, by a payload hook or anyone else, no longer matches and is encoded again. Only plain data takes part:
 * plain objects and arrays without `toJSON`, strings, numbers, booleans, `null` and `undefined`, read through their
 * enumerable properties, which must be data properties or getters that answer the same each time (a body with a
 * getter that changes its answer has no single JSON to match). An element holding anything else is encoded again
 * every time, and a body or list that is not plain data is not encoded here at all.
 */

/** @internal The key of the {@link RequestBodyEncoding} that travels with a request's stream options. */
export const requestBodyEncoding: unique symbol = Symbol("requestBodyEncoding");

/** @internal Stream options that may carry a conversation's {@link RequestBodyEncoding}. */
export interface RequestBodyEncodingOption {
	[requestBodyEncoding]?: RequestBodyEncoding;
}

/** Tags of a snapshot node: an array `[ARRAY, ...items]`, or an object `[OBJECT, key, value, key, value, ...]`. */
const ARRAY = 0;
const OBJECT = 1;
/** How deep a snapshot goes. An element nested deeper is encoded again every time. */
const SNAPSHOT_DEPTH = 64;
const UNSUPPORTED: unique symbol = Symbol("unsupported");

type Snapshot = unknown[];

interface EncodedElement {
	/** The UTF-8 bytes of the element's JSON. */
	readonly bytes: Uint8Array<ArrayBuffer>;
	/** The element's content when `bytes` were encoded; undefined when the element is encoded again every time. */
	readonly snapshot: Snapshot | undefined;
}

const utf8 = new TextEncoder();
const LIST_OPEN = 0x5b;
const LIST_SEPARATOR = 0x2c;
const LIST_CLOSE = 0x5d;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return (
		(prototype === Object.prototype || prototype === null) &&
		typeof (value as { toJSON?: unknown }).toJSON !== "function"
	);
}

function isPlainArray(value: unknown): value is unknown[] {
	return (
		Array.isArray(value) &&
		Object.getPrototypeOf(value) === Array.prototype &&
		typeof (value as { toJSON?: unknown }).toJSON !== "function"
	);
}

/** The content of a plain value, with strings shared, or UNSUPPORTED. */
function snapshot(value: unknown, depth: number): unknown {
	switch (typeof value) {
		case "string":
		case "number":
		case "boolean":
		case "undefined":
			return value;
		case "object":
			break;
		default:
			return UNSUPPORTED;
	}
	if (value === null) return null;
	if (depth === 0) return UNSUPPORTED;
	if (isPlainArray(value)) {
		const node: unknown[] = [ARRAY];
		for (let index = 0; index < value.length; index++) {
			const item = snapshot(value[index], depth - 1);
			if (item === UNSUPPORTED) return UNSUPPORTED;
			node.push(item);
		}
		return node;
	}
	if (!isPlainObject(value)) return UNSUPPORTED;
	const node: unknown[] = [OBJECT];
	for (const key of Object.keys(value)) {
		const item = snapshot(value[key], depth - 1);
		if (item === UNSUPPORTED) return UNSUPPORTED;
		node.push(key, item);
	}
	return node;
}

/** Whether `value` has the content `snapshot` recorded: the same keys in the same order, and equal values. */
function matches(value: unknown, snapshot: unknown): boolean {
	if (!Array.isArray(snapshot)) return value === snapshot;
	if (snapshot[0] === ARRAY) {
		if (!isPlainArray(value) || value.length !== snapshot.length - 1) return false;
		for (let index = 0; index < value.length; index++) {
			if (!matches(value[index], snapshot[index + 1])) return false;
		}
		return true;
	}
	if (!isPlainObject(value)) return false;
	const keys = Object.keys(value);
	if (keys.length * 2 + 1 !== snapshot.length) return false;
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index]!;
		if (key !== snapshot[1 + 2 * index] || !matches(value[key], snapshot[2 + 2 * index])) return false;
	}
	return true;
}

/** Marks where the list goes in the encoded body. Each body checks that its marker appears exactly once. */
function listMarker(): string {
	return `\u0000request-body-list-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
}

/**
 * @internal Encodes the request bodies of one conversation. Give each conversation its own: it keeps the elements of
 * the last body it encoded, and nothing else.
 */
export class RequestBodyEncoding {
	#listKey: string | undefined;
	#elements: EncodedElement[] = [];

	/**
	 * The UTF-8 bytes of `JSON.stringify(body)`, reusing the previous body's bytes for each element of
	 * `body[listKey]` that is unchanged at the same position. Undefined when `body` or its list is not plain data, or
	 * `body` cannot be encoded as JSON; encode it the usual way then.
	 */
	encode(body: unknown, listKey: string): Uint8Array<ArrayBuffer> | undefined {
		if (!isPlainObject(body)) return undefined;
		// JSON leaves out a key that is not the body's own enumerable property, so such a list is not encoded here.
		if (!Object.prototype.propertyIsEnumerable.call(body, listKey)) return undefined;
		const list = body[listKey];
		if (!isPlainArray(list)) return undefined;
		try {
			const previous = this.#listKey === listKey ? this.#elements : [];
			const elements: EncodedElement[] = [];
			let listBytes = 2 + Math.max(0, list.length - 1);
			for (let index = 0; index < list.length; index++) {
				const item = list[index];
				const kept = previous[index];
				if (kept?.snapshot !== undefined && matches(item, kept.snapshot)) {
					elements.push(kept);
					listBytes += kept.bytes.length;
					continue;
				}
				// An array element's own `toJSON`, a function's too, is called with its index, which encoding the element
				// alone would not pass.
				if (
					(typeof item === "object" && item !== null && !isPlainObject(item) && !isPlainArray(item)) ||
					(typeof item === "function" && typeof (item as { toJSON?: unknown }).toJSON === "function")
				) {
					this.#forget();
					return undefined;
				}
				const content = typeof item === "object" && item !== null ? snapshot(item, SNAPSHOT_DEPTH) : UNSUPPORTED;
				// `JSON.stringify` gives undefined for a function, a symbol or undefined, which a list encodes as null.
				const bytes = utf8.encode(JSON.stringify(item) ?? "null");
				elements.push({ bytes, snapshot: content === UNSUPPORTED ? undefined : (content as Snapshot) });
				listBytes += bytes.length;
			}
			const marker = listMarker();
			const markerJson = JSON.stringify(marker);
			const shell = JSON.stringify({ ...body, [listKey]: marker });
			const at = shell.indexOf(markerJson);
			this.#listKey = listKey;
			this.#elements = elements;
			// Content that holds the marker can only make the marker ambiguous, which encodes the body as a whole.
			if (at === -1 || shell.indexOf(markerJson, at + 1) !== -1) return utf8.encode(JSON.stringify(body));
			const head = utf8.encode(shell.slice(0, at));
			const tail = utf8.encode(shell.slice(at + markerJson.length));
			const encoded = new Uint8Array(head.length + listBytes + tail.length);
			encoded.set(head, 0);
			let offset = head.length;
			encoded[offset++] = LIST_OPEN;
			for (let index = 0; index < elements.length; index++) {
				if (index > 0) encoded[offset++] = LIST_SEPARATOR;
				const bytes = elements[index]!.bytes;
				encoded.set(bytes, offset);
				offset += bytes.length;
			}
			encoded[offset++] = LIST_CLOSE;
			encoded.set(tail, offset);
			return encoded;
		} catch {
			this.#forget();
			return undefined;
		}
	}

	#forget(): void {
		this.#listKey = undefined;
		this.#elements = [];
	}
}
