import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { setLongTimeoutAt } from "@bastani/atomic-timers";
import { EVAL_WORKER_BUILTIN, evalWorkerExecArgv } from "../../utils/worker-threads.js";
import {
	LARGE_ENTRY_CHARS,
	LARGE_PART_CHARS,
	MAX_INDEXED_ENTRY_CHARS,
	SEARCH_PART_CHARS,
	SEARCH_PART_OVERLAP,
} from "../storage/session/session-search-index.js";
import type { SessionSearchText } from "../storage/session/types.js";
import type { NativeTextSearchOptions } from "./search-native.ts";

export type WorkerOutlineKind = "user" | "compaction" | "branch summary";

export interface WorkerOutlineInfo {
	readonly count:
		| "user"
		| "assistant"
		| "toolResult"
		| "bash"
		| "compaction"
		| "branchSummary"
		| "sessionSummary"
		| "customMessage"
		| "other";
	readonly item?: {
		readonly at: string;
		readonly kind: WorkerOutlineKind;
		readonly preview: string;
	};
}

export interface MultilineSpan {
	readonly startLine: number;
	readonly endLine: number;
}

const WORKER_SCRIPT = `
${EVAL_WORKER_BUILTIN}
const { parentPort } = builtin("node:worker_threads");
const LINE_WIDTH = 4000;
const SEARCH_PART_CHARS = ${SEARCH_PART_CHARS};
const SEARCH_PART_OVERLAP = ${SEARCH_PART_OVERLAP};
const MAX_INDEXED_ENTRY_CHARS = ${MAX_INDEXED_ENTRY_CHARS};
const LARGE_ENTRY_CHARS = ${LARGE_ENTRY_CHARS};
const LARGE_PART_CHARS = ${LARGE_PART_CHARS};
const encoder = new TextEncoder();
const decoder = new TextDecoder();

// splitSearchTextParts of session-search-index.ts, in parts of \`step\` characters.
function searchTextParts(text, step = SEARCH_PART_CHARS) {
	if (text.length <= step + SEARCH_PART_OVERLAP) return [text];
	const parts = [];
	for (let start = 0; ; ) {
		let end = Math.min(text.length, start + step + SEARCH_PART_OVERLAP);
		if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end--;
		parts.push(text.slice(start, end));
		if (end >= text.length) return parts;
		start += step;
		if (isHighSurrogate(text.charCodeAt(start - 1))) start--;
	}
}

function isHighSurrogate(code) {
	return code >= 0xd800 && code <= 0xdbff;
}

function joinChunks(chunks) {
	if (chunks.length === 1) return chunks[0];
	const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		bytes.set(c, offset);
		offset += c.byteLength;
	}
	return bytes;
}

function parseEntry(chunks, formatVersion) {
	const parsed = JSON.parse(decoder.decode(joinChunks(chunks)));
	return formatVersion !== undefined && formatVersion < 3 && parsed && parsed.type === "message" && parsed.message && parsed.message.role === "hookMessage"
		? { ...parsed, message: { ...parsed.message, role: "custom" } }
		: parsed;
}

function wrapLine(line) {
	const parts = [];
	let rest = line;
	while (rest.length > LINE_WIDTH) {
		let cut = rest.lastIndexOf(" ", LINE_WIDTH - 1) + 1;
		if (cut < LINE_WIDTH * 0.75) {
			cut = LINE_WIDTH;
			const last = rest.charCodeAt(cut - 1);
			if (last >= 0xd800 && last <= 0xdbff) cut--;
		}
		parts.push(rest.slice(0, cut));
		rest = rest.slice(cut);
	}
	parts.push(rest);
	return parts;
}

const MAX_VT_CONTROL_STRING_LENGTH = 4096;

function isControlStringIntroducer8Bit(code) {
	return code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f;
}

function isControlStringIntroducer7Bit(code) {
	return code === 0x50 || code === 0x58 || code === 0x5d || code === 0x5e || code === 0x5f;
}

function isControlStringTerminator(code) {
	return code === 0x07 || code === 0x9c || code === 0x18 || code === 0x1a;
}

function isEscIntermediate(code) {
	return code >= 0x20 && code <= 0x2f;
}

function isEscapeFinal(code) {
	return (
		code === 0x5c ||
		(code >= 0x30 && code <= 0x39) ||
		(code >= 0x41 && code <= 0x50) ||
		(code >= 0x52 && code <= 0x54) ||
		code === 0x5a ||
		code === 0x63 ||
		(code >= 0x66 && code <= 0x6e) ||
		(code >= 0x71 && code <= 0x75) ||
		code === 0x79 ||
		code === 0x3c ||
		code === 0x3d ||
		code === 0x3e ||
		code === 0x7e
	);
}

function isCsiBody(code) {
	return code >= 0x20 && code <= 0x3f;
}

function isCsiFinal(code) {
	return code >= 0x40 && code <= 0x7e;
}

function isCsiRowBreakFinal(code) {
	return code === 0x48 || code === 0x66 || code === 0x4a || code === 0x45;
}

function isEscInterFinal(code) {
	return code >= 0x30 && code <= 0x7e;
}

function containsVtIntroducer(text) {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code === 0x1b || code === 0x9b || isControlStringIntroducer8Bit(code)) return true;
	}
	return false;
}

function normalizeVtText(text) {
	if (!containsVtIntroducer(text)) return text;
	let vtState = 0;
	let ctrlLen = 0;
	let ctrlHighSurrogate = false;
	let lineHadVt = false;
	let lineHasContent = false;
	let trailingSpaces = 0;
	let skipNextLf = false;
	let vtBlankCap = false;
	let blankRun = 0;
	let hasEmitted = false;
	let output = "";
	const len = text.length;

	const endLineByNewline = (setSkipLf) => {
		if (lineHadVt) {
			const hadContent = lineHasContent;
			const prevBlankRun = blankRun;
			lineHadVt = false;
			lineHasContent = false;
			trailingSpaces = 0;
			skipNextLf = setSkipLf;
			vtBlankCap = true;
			if (hadContent) {
				blankRun = 0;
				hasEmitted = true;
				return "\\n";
			}
			if (prevBlankRun === 0) {
				blankRun = 1;
				hasEmitted = true;
				return "\\n";
			}
			return "";
		}
		const spaces = trailingSpaces;
		const effContent = lineHasContent || spaces > 0;
		lineHadVt = false;
		lineHasContent = false;
		trailingSpaces = 0;
		skipNextLf = setSkipLf;
		if (effContent) {
			vtBlankCap = false;
			blankRun = 0;
			hasEmitted = true;
			return spaces > 0 ? " ".repeat(spaces) + "\\n" : "\\n";
		}
		if (vtBlankCap) {
			if (blankRun === 0) {
				blankRun = 1;
				hasEmitted = true;
				return "\\n";
			}
			return "";
		}
		vtBlankCap = false;
		blankRun = 1;
		hasEmitted = true;
		return "\\n";
	};

	const endLineByCsiRow = () => {
		const hadContent = lineHasContent;
		vtState = 0;
		lineHadVt = true;
		lineHasContent = false;
		trailingSpaces = 0;
		vtBlankCap = true;
		if (hadContent) {
			blankRun = 0;
			hasEmitted = true;
			return "\\n";
		}
		if (hasEmitted && blankRun === 0) {
			blankRun = 1;
			return "\\n";
		}
		return "";
	};

	const stepGround = (code, index) => {
		vtState = 0;
		if (code === 0x1b) {
			vtState = 1;
			lineHadVt = true;
			return "";
		}
		if (code === 0x9b) {
			vtState = 3;
			lineHadVt = true;
			return "";
		}
		if (isControlStringIntroducer8Bit(code)) {
			vtState = 4;
			ctrlLen = 0;
			ctrlHighSurrogate = false;
			lineHadVt = true;
			return "";
		}
		if (code === 0x0a) return endLineByNewline(false);
		if (code === 0x0d) {
			if (lineHadVt) return endLineByNewline(true);
			const prefix = trailingSpaces > 0 ? " ".repeat(trailingSpaces) : "";
			trailingSpaces = 0;
			lineHasContent = true;
			hasEmitted = true;
			blankRun = 0;
			return prefix + "\\r";
		}
		if (code === 0x20) {
			trailingSpaces++;
			return "";
		}
		const prefix = trailingSpaces > 0 ? " ".repeat(trailingSpaces) : "";
		trailingSpaces = 0;
		lineHasContent = true;
		hasEmitted = true;
		blankRun = 0;
		return prefix + text[index];
	};

	const stepEscape = (code, index) => {
		if (code === 0x5b) {
			vtState = 3;
			return "";
		}
		if (isControlStringIntroducer7Bit(code)) {
			vtState = 4;
			ctrlLen = 0;
			ctrlHighSurrogate = false;
			return "";
		}
		if (isEscIntermediate(code)) {
			vtState = 2;
			return "";
		}
		if (isEscapeFinal(code)) {
			vtState = 0;
			return "";
		}
		return stepGround(code, index);
	};

	for (let i = 0; i < len; i++) {
		const code = text.charCodeAt(i);
		if (vtState === 0) {
			if (skipNextLf) {
				skipNextLf = false;
				if (code === 0x0a) continue;
			}
			if (
				code !== 0x1b &&
				code !== 0x9b &&
				!isControlStringIntroducer8Bit(code) &&
				code !== 0x20 &&
				code !== 0x0a &&
				code !== 0x0d
			) {
				if (trailingSpaces > 0) {
					output += " ".repeat(trailingSpaces);
					trailingSpaces = 0;
				}
				const runStart = i;
				let j = i + 1;
				while (j < len) {
					const next = text.charCodeAt(j);
					if (
						next === 0x1b ||
						next === 0x9b ||
						isControlStringIntroducer8Bit(next) ||
						next === 0x20 ||
						next === 0x0a ||
						next === 0x0d
					)
						break;
					j++;
				}
				output += text.slice(runStart, j);
				lineHasContent = true;
				hasEmitted = true;
				blankRun = 0;
				i = j - 1;
				continue;
			}
			output += stepGround(code, i);
			continue;
		}
		switch (vtState) {
			case 1:
				output += stepEscape(code, i);
				break;
			case 2:
				if (isEscIntermediate(code)) break;
				if (isEscInterFinal(code)) vtState = 0;
				else output += stepGround(code, i);
				break;
			case 3:
				if (isCsiBody(code)) break;
				if (isCsiRowBreakFinal(code)) output += endLineByCsiRow();
				else if (isCsiFinal(code)) vtState = 0;
				else output += stepGround(code, i);
				break;
			case 4:
				if (isControlStringTerminator(code)) {
					vtState = 0;
					ctrlLen = 0;
					ctrlHighSurrogate = false;
				} else if (code === 0x1b) {
					vtState = 5;
				} else if (ctrlLen >= MAX_VT_CONTROL_STRING_LENGTH) {
					if (ctrlHighSurrogate && code >= 0xdc00 && code <= 0xdfff) {
						ctrlHighSurrogate = false;
					} else {
						ctrlLen = 0;
						ctrlHighSurrogate = false;
						output += stepGround(code, i);
					}
				} else {
					ctrlLen++;
					ctrlHighSurrogate = code >= 0xd800 && code <= 0xdbff;
				}
				break;
			case 5:
				if (code === 0x5c) {
					vtState = 0;
					ctrlLen = 0;
					ctrlHighSurrogate = false;
				} else {
					ctrlLen = 0;
					ctrlHighSurrogate = false;
					vtState = 1;
					output += stepEscape(code, i);
				}
				break;
		}
	}
	if (!lineHadVt && trailingSpaces > 0) output += " ".repeat(trailingSpaces);
	return output;
}

function textLines(text) {
	return String(text ?? "").split("\\n").flatMap(wrapLine);
}

function sanitizedTextLines(text) {
	return textLines(normalizeVtText(String(text ?? "")));
}

function timestamp(value) {
	if (value === undefined) return "unknown time";
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function cutAt(text, end) {
	if (text.length <= end) return text;
	const high = text.charCodeAt(end - 1);
	const low = text.charCodeAt(end);
	const splitsPair = high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
	return text.slice(0, splitsPair ? end - 1 : end);
}

function oneLine(text, limit) {
	const source = String(text ?? "");
	let flat = "";
	let pendingSpace = false;
	for (let i = 0; i < source.length && flat.length <= limit; i++) {
		const ch = source[i];
		if (/\\s/.test(ch)) {
			if (flat.length > 0) pendingSpace = true;
			continue;
		}
		if (pendingSpace) {
			flat += " ";
			pendingSpace = false;
			if (flat.length > limit) break;
		}
		flat += ch;
	}
	return flat.length > limit ? cutAt(flat, limit) + "…" : flat;
}

function messageText(content, limit) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let out = "";
	for (const block of content) {
		if (block && block.type === "text" && typeof block.text === "string") {
			const piece = oneLine(block.text, limit + 1);
			if (!piece) continue;
			out += (out ? " " : "") + piece;
			if (out.length > limit + 1) break;
		}
	}
	return out;
}

function classify(entry, previewChars) {
	const at = timestamp(entry.timestamp);
	switch (entry.type) {
		case "message": {
			const msg = entry.message || {};
			switch (msg.role) {
				case "user":
					return { count: "user", item: { at, kind: "user", preview: oneLine(messageText(msg.content, previewChars), previewChars) } };
				case "assistant":
					return { count: "assistant" };
				case "toolResult":
					return { count: "toolResult" };
				case "bashExecution":
					return { count: "bash" };
				case "custom":
					return { count: "customMessage" };
				case "branchSummary":
					return { count: "branchSummary", item: { at, kind: "branch summary", preview: oneLine(msg.summary, previewChars) } };
				default:
					return { count: "other" };
			}
		}
		case "compaction":
			return { count: "compaction", item: { at, kind: "compaction", preview: oneLine(entry.summary, previewChars) } };
		case "branch_summary":
			return { count: "branchSummary", item: { at, kind: "branch summary", preview: oneLine(entry.summary, previewChars) } };
		case "session_summary":
			return { count: "sessionSummary" };
		case "custom_message":
			return { count: "customMessage" };
		default:
			return { count: "other" };
	}
}

function contentLines(content, sanitize = false) {
	const toLines = sanitize ? sanitizedTextLines : textLines;
	if (typeof content === "string") return toLines(content);
	if (!Array.isArray(content)) return [];
	const lines = [];
	for (const block of content) {
		if (!block) continue;
		if (block.type === "text" && typeof block.text === "string") lines.push(...toLines(block.text));
		else if (block.type === "toolCall")
			lines.push(...wrapLine("[tool call] " + (block.name ?? "unknown") + " " + JSON.stringify(block.arguments ?? {})));
		else if (block.type === "image") lines.push("[image]");
	}
	return lines;
}

function entryLines(entry) {
	const heading = (label) => textLines("## " + timestamp(entry.timestamp) + " " + label);
	switch (entry.type) {
		case "message": {
			const message = entry.message || {};
			switch (message.role) {
				case "user":
					return [...heading("user"), ...contentLines(message.content)];
				case "assistant":
					return [...heading("assistant"), ...contentLines(message.content)];
				case "toolResult":
					return [...heading("tool result " + message.toolName), ...contentLines(message.content, true)];
				case "bashExecution":
					return [...heading("bash"), ...textLines("$ " + message.command), ...sanitizedTextLines(message.output)];
				case "custom":
					return [...heading("custom " + message.customType), ...contentLines(message.content, true)];
				case "branchSummary":
					return [...heading("branch summary"), ...textLines(message.summary)];
				default:
					return [];
			}
		}
		case "custom_message":
			return [...heading("custom " + entry.customType), ...contentLines(entry.content, true)];
		case "compaction":
		case "branch_summary":
		case "session_summary":
			return [...heading(String(entry.type).replace("_", " ")), ...textLines(entry.summary)];
		case "session_info":
			return entry.name ? heading("session name: " + entry.name) : [];
		default:
			return [];
	}
}

function lineNumberAt(newlines, index) {
	let low = 0;
	let high = newlines.length;
	while (low < high) {
		const mid = (low + high) >> 1;
		if (newlines[mid] < index) low = mid + 1;
		else high = mid;
	}
	return low;
}

// A literal pattern as a regular expression. With the "u" flag, an ignore-case match folds case as Unicode's simple
// case folding does, as the native engine and an ignore-case regular expression do: the Kelvin sign matches k and the
// long s matches s, and no character's lower case changes the length of the text.
const LITERAL_SYNTAX = new Set(["\\\\", "^", "$", ".", "*", "+", "?", "(", ")", "[", "]", "{", "}", "|", "/"]);
function literalRegExp(pattern, flags) {
	let source = "";
	for (const char of pattern) source += LITERAL_SYNTAX.has(char) ? "\\\\" + char : char;
	return new RegExp(source, flags);
}

let nativeBinding;
function loadNative(path) {
	if (nativeBinding === undefined) {
		try {
			nativeBinding = builtin("node:module").createRequire(path)(path);
		} catch {
			nativeBinding = null;
		}
	}
	return nativeBinding && typeof nativeBinding.search === "function" ? nativeBinding : null;
}

parentPort.on("message", (msg) => {
	if (!msg || typeof msg.id !== "number") return;
	try {
		if (msg.op === "native-lines") {
			const native = loadNative(msg.nativePath);
			if (!native) {
				parentPort.postMessage({ id: msg.id, unavailable: true });
				return;
			}
			let result;
			try {
				result = native.search(msg.text, msg.options);
			} catch {
				result = undefined;
			}
			if (!result || result.error) parentPort.postMessage({ id: msg.id, nativeError: true });
			else parentPort.postMessage({ id: msg.id, lineNumbers: result.matches.map((match) => match.lineNumber) });
			return;
		}
		if (msg.op === "lines") {
			const re = !msg.literal
				? new RegExp(msg.pattern, msg.flags)
				: msg.ignoreCase
					? literalRegExp(msg.pattern, "iu")
					: undefined;
			const matchedIndices = [];
			for (let i = 0; i < msg.lines.length; i++) {
				const line = msg.lines[i];
				const hit = re ? re.test(line) : line.includes(msg.pattern);
				if (hit) matchedIndices.push(i);
			}
			parentPort.postMessage({ id: msg.id, matchedIndices });
			return;
		}
		if (msg.op === "multiline") {
			const text = msg.text;
			const newlines = [];
			for (let i = text.indexOf("\\n"); i !== -1; i = text.indexOf("\\n", i + 1)) newlines.push(i);
			const matches = [];
			if (msg.literal && (!msg.ignoreCase || msg.pattern.length === 0)) {
				const needle = msg.pattern;
				if (needle.length > 0) {
					for (let at = text.indexOf(needle, msg.ownedFrom); at !== -1 && at < msg.ownedTo; at = text.indexOf(needle, at + 1)) {
						const endIdx = Math.max(at, at + needle.length - 1);
						matches.push({ startLine: lineNumberAt(newlines, at), endLine: lineNumberAt(newlines, endIdx) });
					}
				}
			} else {
				const flags = msg.literal ? "giu" : msg.flags.includes("g") ? msg.flags : msg.flags + "g";
				const re = msg.literal ? literalRegExp(msg.pattern, flags) : new RegExp(msg.pattern, flags);
				const record = (match) => {
					const length = match[0].length;
					const endIdx = length > 0 ? match.index + length - 1 : match.index;
					matches.push({ startLine: lineNumberAt(newlines, match.index), endLine: lineNumberAt(newlines, endIdx) });
				};
				re.lastIndex = msg.ownedFrom;
				if (msg.startPattern !== undefined) {
					const sticky = new RegExp(msg.startPattern, flags.replace("g", "") + "y");
					sticky.lastIndex = msg.ownedFrom;
					const match = sticky.exec(text);
					if (match !== null && match.index < msg.ownedTo) {
						record(match);
						re.lastIndex = match.index + Math.max(1, match[0].length);
					} else re.lastIndex = msg.ownedFrom + 1;
				}
				for (let match = re.exec(text); match !== null; match = re.exec(text)) {
					if (match.index >= msg.ownedTo) break;
					record(match);
					if (match[0].length === 0) re.lastIndex++;
				}
			}
			parentPort.postMessage({ id: msg.id, matches });
			return;
		}
		if (msg.op === "match-entries") {
			const request = msg.request;
			const native = request.literal ? null : loadNative(request.nativePath);
			if (!request.literal && !native) {
				parentPort.postMessage({ id: msg.id, unavailable: true });
				return;
			}
			// evaluateLineBatch of history-session.ts, on one batch of lines.
			const matchBatch = (lines) => {
				if (!request.literal) {
					try {
						const result = native.search(lines.join("\\n"), request.nativeOptions);
						if (result && !result.error) return result.matches.map((match) => match.lineNumber - 1);
					} catch {}
					if (request.engine === "native-only") return [];
				}
				// The "lines" request's matching.
				const re = !request.literal
					? new RegExp(request.pattern, request.flags)
					: request.ignoreCase
						? literalRegExp(request.pattern, "iu")
						: undefined;
				const hits = [];
				for (let i = 0; i < lines.length; i++) {
					const line = lines[i];
					if (re ? re.test(line) : line.includes(request.pattern)) hits.push(i);
				}
				return hits;
			};
			// matchBatchEntries of history-session.ts: the entries' lines in order, in batches of up to batchChars.
			const rendered = [];
			const matched = new Map();
			let batchLines = [];
			let batchMeta = [];
			let batchChars = 0;
			// What the first count entries matched, with the lines of those the search may show: every one with lines,
			// or the matched ones and those whose lines the search may show as their context, or as the context of a
			// match in the entries from nextSeq on.
			const keep = msg.keep;
			const summary = (count, nextSeq) => {
				const kept = new Set();
				const keepBefore = (index, seq) => {
					let needed = keep.before;
					for (let j = index - 1; j >= 0 && needed > 0 && rendered[j].seq >= seq - keep.span; j--) {
						if (rendered[j].lines.length === 0) continue;
						kept.add(j);
						needed -= rendered[j].lines.length;
					}
				};
				for (let index = 0; index < count; index++) {
					const { seq, lines } = rendered[index];
					if (lines.length === 0) continue;
					if (keep === "all") {
						kept.add(index);
						continue;
					}
					if (!matched.has(seq)) continue;
					kept.add(index);
					keepBefore(index, seq);
					let needed = keep.after;
					for (let j = index + 1; j < count && needed > 0 && rendered[j].seq <= seq + keep.span; j++) {
						if (rendered[j].lines.length === 0) continue;
						kept.add(j);
						needed -= rendered[j].lines.length;
					}
				}
				if (keep !== "all") keepBefore(count, nextSeq);
				const lineCounts = new Uint32Array(count);
				const chars = new Float64Array(count);
				const found = [];
				for (let index = 0; index < count; index++) {
					const { seq, lines } = rendered[index];
					lineCounts[index] = lines.length;
					chars[index] = rendered[index].chars;
					const hits = matched.get(seq);
					if (hits || kept.has(index)) found.push({ index, matched: hits || [], ...(kept.has(index) ? { lines } : {}) });
				}
				return { lineCounts, chars, found };
			};
			// With msg.progress, the worker says where it is: before it matches a batch, the entry the batch starts in
			// and what the entries before that matched, and once every batch is matched, "matched". A search whose
			// time runs out then knows which entry the pattern ran past the time on, if any.
			const flush = () => {
				if (batchLines.length === 0) return;
				if (msg.progress) {
					const at = batchMeta[0].seq;
					let count = 0;
					while (count < rendered.length && rendered[count].seq < at) count++;
					const prefix = summary(count, at);
					parentPort.postMessage({ id: msg.id, progress: { at, prefix } }, [prefix.lineCounts.buffer, prefix.chars.buffer]);
				}
				for (const index of matchBatch(batchLines)) {
					const at = batchMeta[index];
					const list = matched.get(at.seq) || [];
					list.push(at.line);
					matched.set(at.seq, list);
				}
				batchLines = [];
				batchMeta = [];
				batchChars = 0;
			};
			for (const item of msg.items) {
				const entry = parseEntry(item.chunks, item.formatVersion);
				const lines =
					entry && msg.skipTypes.includes(entry.type) ? [] : entryLines(entry).flatMap((line) => line.split("\\n"));
				let chars = 0;
				for (let line = 0; line < lines.length; line++) {
					const text = lines[line];
					if (batchLines.length > 0 && batchChars + text.length > msg.batchChars) flush();
					batchLines.push(text);
					batchMeta.push({ seq: item.seq, line });
					batchChars += text.length + 1;
					chars += text.length + 1;
				}
				rendered.push({ seq: item.seq, lines, chars });
			}
			flush();
			if (msg.progress) parentPort.postMessage({ id: msg.id, progress: "matched" });
			const entries = summary(rendered.length, keep === "all" ? 0 : keep.nextSeq);
			parentPort.postMessage({ id: msg.id, entries }, [entries.lineCounts.buffer, entries.chars.buffer]);
			return;
		}
		if (msg.op === "texts") {
			const texts = [];
			for (const item of msg.items) {
				const entry = parseEntry(item.chunks, item.formatVersion);
				if (entry && msg.skipTypes.includes(entry.type)) continue;
				const lines = entryLines(entry);
				if (lines.length === 0) continue;
				const text = lines.join("\\n");
				if (text.length + 1 > MAX_INDEXED_ENTRY_CHARS) texts.push({ seq: item.seq, oversized: true });
				else if (text.length > LARGE_ENTRY_CHARS)
					texts.push({ seq: item.seq, parts: searchTextParts(text, LARGE_PART_CHARS), wholeParts: true });
				else texts.push({ seq: item.seq, parts: searchTextParts(text) });
			}
			parentPort.postMessage({ id: msg.id, texts });
			return;
		}
		if (msg.op === "entry") {
			const entry = parseEntry(msg.chunks, msg.formatVersion);
			const outline = classify(entry, msg.previewChars);
			const lines = entryLines(entry);
			const renderedUtf8 = encoder.encode(lines.join("\\n"));
			parentPort.postMessage({ id: msg.id, outline, renderedUtf8 }, [renderedUtf8.buffer]);
			return;
		}
	} catch (err) {
		parentPort.postMessage({ id: msg.id, error: err instanceof Error ? err.message : String(err) });
	}
});
`;

interface WorkerReplies {
	readonly "match-entries": { readonly entries?: EntriesMatched; readonly unavailable?: true };
	readonly "native-lines": {
		readonly lineNumbers?: readonly number[];
		readonly unavailable?: true;
		readonly nativeError?: true;
	};
	readonly lines: { readonly matchedIndices: readonly number[] };
	readonly multiline: { readonly matches: readonly MultilineSpan[] };
	readonly entry: { readonly outline: WorkerOutlineInfo; readonly renderedUtf8: Uint8Array };
	readonly texts: { readonly texts: readonly SessionSearchText[] };
}

interface PatternRequest {
	readonly pattern: string;
	readonly flags: string;
	readonly ignoreCase: boolean;
	readonly literal: boolean;
}

interface WorkerRequests {
	readonly "match-entries": {
		readonly op: "match-entries";
		readonly items: readonly RawEntryItem[];
		readonly skipTypes: readonly string[];
		readonly request: EntryMatchRequest;
		readonly batchChars: number;
		readonly keep: EntryLinesKept;
		readonly progress: boolean;
	};
	readonly "native-lines": {
		readonly op: "native-lines";
		readonly text: string;
		readonly options: NativeTextSearchOptions;
		readonly nativePath: string;
	};
	readonly lines: PatternRequest & { readonly op: "lines"; readonly lines: readonly string[] };
	readonly multiline: PatternRequest & {
		readonly op: "multiline";
		readonly text: string;
		readonly ownedFrom: number;
		readonly ownedTo: number;
		readonly startPattern: string | undefined;
	};
	readonly entry: {
		readonly op: "entry";
		readonly chunks: readonly Uint8Array[];
		readonly previewChars: number;
		readonly formatVersion: number | undefined;
	};
	readonly texts: {
		readonly op: "texts";
		readonly items: readonly RawEntryItem[];
		readonly skipTypes: readonly string[];
	};
}

/** An entry's stored JSON, as bytes, for the worker to parse and render. */
export interface RawEntryItem {
	readonly seq: number;
	readonly chunks: readonly Uint8Array[];
	readonly formatVersion?: number;
}

type WorkerOp = keyof WorkerReplies;

type WorkerReply = { readonly id: number; readonly error?: string; readonly progress?: EntryMatchProgress } & Partial<
	WorkerReplies["match-entries"] &
		WorkerReplies["native-lines"] &
		WorkerReplies["lines"] &
		WorkerReplies["multiline"] &
		WorkerReplies["entry"] &
		WorkerReplies["texts"]
>;

type TimedOut = { readonly timedOut: true; readonly queued?: true; readonly progress?: EntryMatchProgress };

type TaskOutcome = { readonly reply: WorkerReply } | TimedOut | { readonly error: Error };

interface PendingTask {
	readonly id: number;
	readonly payload: WorkerRequests[WorkerOp];
	readonly transfer?: readonly ArrayBuffer[];
	readonly deadline: number;
	readonly settle: (outcome: TaskOutcome) => void;
	dispatched: boolean;
	/** Hands a long task its shared worker as its own once it has run {@link OWN_WORKER_AFTER_MS}. */
	handOff?: ReturnType<typeof setTimeout>;
	/** Ends the worker of a native batch its caller stopped waiting for, if it is still busy {@link NATIVE_BATCH_GRACE_MS} later. */
	grace?: ReturnType<typeof setTimeout>;
	/** Where the worker last said it was in the task (`matchEntriesInWorker`). */
	progress?: EntryMatchProgress;
}

/**
 * How long a long task runs on a shared worker before it gets that worker to itself and the tasks after it get a new
 * one. Its pattern may backtrack until its deadline, minutes away, so every other history call would otherwise wait
 * behind it.
 */
const OWN_WORKER_AFTER_MS = 200;
/**
 * A task whose deadline is further away than this is long: a background history task's, whose calls run for minutes.
 * A foreground call's (3 seconds) never is.
 */
const LONG_TASK_MS = 30_000;
/**
 * How long a native batch whose caller stopped waiting may still keep its worker before the worker is ended. The native
 * engine matches a batch of at most 64 KB in linear time, so it answers long before this.
 */
const NATIVE_BATCH_GRACE_MS = 10_000;

/**
 * Whether a task can keep its worker busy until its deadline: a JavaScript pattern can backtrack that long, while the
 * native engine matches a batch in linear time. Only such a task gets a worker of its own, or has its worker ended when
 * its caller stops waiting: ending and starting workers for short native batches, whose answers a busy engine thread
 * reads late, cost more than the batches (#7111).
 */
function mayRunLong(task: PendingTask): boolean {
	return task.payload.op !== "native-lines";
}

/**
 * The most shared pattern workers that run tasks at once. With hundreds of searches, one shared worker carried most of
 * their matching while their tasks waited behind each other, and searches ran to their time limit (#7111).
 */
const MAX_SHARED_WORKERS = 4;

/**
 * How many shared pattern workers run tasks at once: two fewer than the cores the process can use, so they don't add a
 * busy thread for every core beside the engine's own thread and the rest of the process, at least one, and at most
 * {@link MAX_SHARED_WORKERS}.
 */
const SHARED_WORKERS = Math.max(1, Math.min(MAX_SHARED_WORKERS, availableParallelism() - 2));

/** A shared pattern worker, started when a task first needs it, and the task it runs. */
interface SharedSlot {
	worker: Worker | undefined;
	task: PendingTask | undefined;
}

const sharedSlots: readonly SharedSlot[] = Array.from({ length: SHARED_WORKERS }, () => ({
	worker: undefined,
	task: undefined,
}));
const waitingQueue: PendingTask[] = [];
/** Workers handed to one long task; each runs only that task and ends with it. */
const ownWorkers = new Map<Worker, PendingTask>();
let nextRequestId = 1;

function spawnWorker(): Worker {
	const worker = new Worker(WORKER_SCRIPT, { eval: true, execArgv: evalWorkerExecArgv() });
	worker.on("message", (message: WorkerReply) => {
		const slot = slotOf(worker);
		const task = slot !== undefined ? slot.task : ownWorkers.get(worker);
		if (!task || !message || message.id !== task.id) return;
		if (message.progress !== undefined) {
			task.progress = message.progress;
			return;
		}
		clearTimeout(task.grace);
		if (slot !== undefined) slot.task = undefined;
		else endOwnWorker(worker);
		if (message.error !== undefined) {
			task.settle({ error: new Error(message.error) });
		} else {
			task.settle({ reply: message });
		}
		pumpQueue();
	});
	worker.on("error", (error: Error) => {
		let task: PendingTask | undefined;
		const slot = slotOf(worker);
		if (slot !== undefined) {
			endSlotWorker(slot);
			task = slot.task;
			slot.task = undefined;
			clearTimeout(task?.grace);
		} else {
			task = ownWorkers.get(worker);
			if (!task) return;
			endOwnWorker(worker);
		}
		task?.settle({ error });
		pumpQueue();
	});
	worker.unref();
	return worker;
}

function slotOf(worker: Worker): SharedSlot | undefined {
	return sharedSlots.find((slot) => slot.worker === worker);
}

function slotRunning(task: PendingTask): SharedSlot | undefined {
	return sharedSlots.find((slot) => slot.task === task);
}

/** A slot free for the next task: one whose worker has started first, so a worker starts only when all others are busy. */
function freeSlot(): SharedSlot | undefined {
	return (
		sharedSlots.find((slot) => slot.task === undefined && slot.worker !== undefined) ??
		sharedSlots.find((slot) => slot.task === undefined)
	);
}

function endSlotWorker(slot: SharedSlot): void {
	const current = slot.worker;
	slot.worker = undefined;
	if (current) void current.terminate();
}

function endOwnWorker(worker: Worker): void {
	ownWorkers.delete(worker);
	void worker.terminate();
}

function handOffSharedWorker(task: PendingTask): void {
	const slot = slotRunning(task);
	if (!slot?.worker) return;
	ownWorkers.set(slot.worker, task);
	slot.worker = undefined;
	slot.task = undefined;
	pumpQueue();
}

function pumpQueue(): void {
	for (let slot = freeSlot(); slot !== undefined && waitingQueue.length > 0; slot = freeSlot()) {
		const next = waitingQueue.shift()!;
		if (performance.now() >= next.deadline) {
			next.settle({ timedOut: true, queued: true });
			continue;
		}
		try {
			slot.worker ??= spawnWorker();
			slot.worker.postMessage({ ...next.payload, id: next.id }, next.transfer ? [...next.transfer] : []);
			next.dispatched = true;
			slot.task = next;
			if (mayRunLong(next) && next.deadline - performance.now() > LONG_TASK_MS) {
				next.handOff = setTimeout(() => handOffSharedWorker(next), OWN_WORKER_AFTER_MS);
				next.handOff.unref?.();
			}
		} catch (error) {
			slot.task = undefined;
			next.dispatched = false;
			next.settle({ error: error instanceof Error ? error : new Error(String(error)) });
		}
	}
}

function runWorkerTask<Op extends WorkerOp>(
	payload: WorkerRequests[Op],
	timeoutMs: number,
	signal: AbortSignal | undefined,
	transfer?: readonly ArrayBuffer[],
): Promise<{ readonly value: WorkerReplies[Op] } | TimedOut> {
	if (signal?.aborted) {
		return Promise.reject(signal.reason ?? new Error("Operation aborted"));
	}
	const effectiveMs = Math.max(5, timeoutMs);
	const deadline = performance.now() + effectiveMs;
	const id = nextRequestId++;
	return new Promise<{ readonly value: WorkerReplies[Op] } | TimedOut>((resolve, reject) => {
		let settled = false;
		const task: PendingTask = {
			id,
			payload,
			...(transfer === undefined ? {} : { transfer }),
			deadline,
			dispatched: false,
			settle(outcome) {
				if (settled) return;
				settled = true;
				timer?.clear();
				clearTimeout(task.handOff);
				signal?.removeEventListener("abort", onAbort);
				if ("error" in outcome) reject(outcome.error);
				else if ("timedOut" in outcome) resolve(outcome);
				else resolve({ value: outcome.reply as WorkerReplies[Op] });
			},
		};
		const removeOrCancel = (outcome: { readonly timedOut: true } | { readonly error: Error }) => {
			if (settled) return;
			if (!task.dispatched) {
				const index = waitingQueue.indexOf(task);
				if (index >= 0) waitingQueue.splice(index, 1);
				task.settle("timedOut" in outcome ? { timedOut: true, queued: true } : outcome);
				return;
			}
			// A task a worker was running ends with where the worker last said it was.
			const ended =
				"timedOut" in outcome && task.progress !== undefined ? { ...outcome, progress: task.progress } : outcome;
			const slot = slotRunning(task);
			if (slot !== undefined) {
				if (!mayRunLong(task)) {
					// The worker finishes the batch soon: its answer then frees it for the next task, and is dropped.
					task.settle(outcome);
					task.grace = setTimeout(() => {
						if (slot.task !== task) return;
						slot.task = undefined;
						endSlotWorker(slot);
						pumpQueue();
					}, NATIVE_BATCH_GRACE_MS);
					task.grace.unref?.();
					return;
				}
				slot.task = undefined;
				endSlotWorker(slot);
				task.settle(ended);
				pumpQueue();
				return;
			}
			for (const [worker, owner] of ownWorkers) {
				if (owner !== task) continue;
				endOwnWorker(worker);
				task.settle(ended);
				return;
			}
		};
		const onAbort = () => {
			removeOrCancel({ error: signal?.reason ?? new Error("Operation aborted") });
		};
		// A call with no time limit has no timer: only its signal stops it.
		const timer = Number.isFinite(effectiveMs)
			? setLongTimeoutAt(() => {
					removeOrCancel({ timedOut: true });
				}, deadline)
			: undefined;
		signal?.addEventListener("abort", onAbort, { once: true });
		waitingQueue.push(task);
		pumpQueue();
	});
}

/**
 * What the native search engine answered for a text on a pattern worker: the 1-based numbers of the matching lines,
 * `nativeError` where it answered with an error or threw (as it would on the calling thread, for the same input), or
 * `unavailable` where the worker cannot load the engine.
 */
export type NativeLinesOutcome =
	| { readonly lineNumbers: readonly number[] }
	| { readonly nativeError: true }
	| { readonly unavailable: true }
	| { readonly timedOut: true };

/**
 * Runs the native search engine loaded from `nativePath` on `text` with `options` on a pattern worker, off the calling
 * thread: the same function with the same arguments as `loadNativeSearchBinding().search(text, options)`.
 */
export async function matchLinesNativeInWorker(
	text: string,
	options: NativeTextSearchOptions,
	nativePath: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<NativeLinesOutcome> {
	const result = await runWorkerTask<"native-lines">(
		{ op: "native-lines", text, options, nativePath },
		timeoutMs,
		signal,
	);
	if ("timedOut" in result) return result;
	if (result.value.lineNumbers !== undefined) return { lineNumbers: result.value.lineNumbers };
	return result.value.unavailable ? { unavailable: true } : { nativeError: true };
}

export async function matchLinesInWorker(
	lines: readonly string[],
	pattern: string,
	flags: string,
	ignoreCase: boolean,
	literal: boolean,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<{ readonly matchedIndices: readonly number[]; readonly timedOut: boolean }> {
	const result = await runWorkerTask<"lines">(
		{ op: "lines", lines, pattern, flags, ignoreCase, literal },
		timeoutMs,
		signal,
	);
	if ("timedOut" in result) return { matchedIndices: [], timedOut: true };
	return { matchedIndices: result.value.matchedIndices, timedOut: false };
}

export async function matchMultilineInWorker(
	text: string,
	ownedFrom: number,
	ownedTo: number,
	pattern: string,
	flags: string,
	ignoreCase: boolean,
	literal: boolean,
	timeoutMs: number,
	signal?: AbortSignal,
	startPattern?: string,
): Promise<{ readonly matches: readonly MultilineSpan[]; readonly timedOut: boolean }> {
	const result = await runWorkerTask<"multiline">(
		{ op: "multiline", text, ownedFrom, ownedTo, pattern, flags, ignoreCase, literal, startPattern },
		timeoutMs,
		signal,
	);
	if ("timedOut" in result) return { matches: [], timedOut: true };
	return { matches: result.value.matches, timedOut: false };
}

export async function renderRawEntryInWorker(
	rawChunks: readonly Uint8Array[],
	previewChars: number,
	timeoutMs: number,
	signal?: AbortSignal,
	formatVersion?: number,
): Promise<{ readonly outline: WorkerOutlineInfo; readonly renderedUtf8: Uint8Array } | { readonly timedOut: true }> {
	const transfer = new Set<ArrayBuffer>();
	for (const chunk of rawChunks) {
		if (
			chunk.buffer instanceof ArrayBuffer &&
			chunk.byteOffset === 0 &&
			chunk.byteLength === chunk.buffer.byteLength
		) {
			transfer.add(chunk.buffer);
		}
	}
	const result = await runWorkerTask<"entry">(
		{ op: "entry", chunks: rawChunks, previewChars, formatVersion },
		timeoutMs,
		signal,
		[...transfer],
	);
	if ("timedOut" in result) return result;
	return { outline: result.value.outline, renderedUtf8: result.value.renderedUtf8 };
}

/** How a history search matches lines: what `evaluateLineBatch` in history-session.ts reads. */
export interface EntryMatchRequest {
	readonly pattern: string;
	readonly flags: string;
	readonly ignoreCase: boolean;
	readonly literal: boolean;
	readonly engine: "literal" | "native-only" | "both";
	/** The native search engine's file, which the worker loads for a pattern that is not literal. */
	readonly nativePath?: string;
	readonly nativeOptions: NativeTextSearchOptions;
}

/**
 * Entries a worker parsed, rendered and matched, by their index in the entries it was sent: how many lines each
 * renders, and the characters of those lines and their line breaks. `found` has the entries that matched, with the
 * indices of their matching lines in order, and the entries {@link EntryLinesKept} names, with their lines.
 */
export interface EntriesMatched {
	readonly lineCounts: Uint32Array;
	readonly chars: Float64Array;
	readonly found: readonly {
		readonly index: number;
		readonly matched: readonly number[];
		readonly lines?: readonly string[];
	}[];
}

/**
 * Which entries' lines a worker sends back: `all` that have lines, or the matched ones and the ones a search may show
 * as context: up to `before` lines before each match and `after` lines after it, in entries at most `span` entries
 * away, and up to `before` lines before entry `nextSeq`, where the next entries start.
 */
export type EntryLinesKept =
	| "all"
	| { readonly before: number; readonly after: number; readonly span: number; readonly nextSeq: number };

/**
 * Where a worker was in {@link matchEntriesInWorker} when it last said: about to match the batch of lines that starts in
 * entry `at`, with what the entries before `at` matched, or done matching every batch.
 */
export type EntryMatchProgress = { readonly at: number; readonly prefix: EntriesMatched } | "matched";

/**
 * `queued` where the call's time ran out before a worker started on it; `progress` where the worker had said where it
 * was when the time ran out.
 */
export type EntryMatchOutcome =
	| { readonly matched: EntriesMatched }
	| { readonly unavailable: true }
	| { readonly timedOut: true; readonly queued?: true; readonly progress?: EntryMatchProgress };

/**
 * The buffers of `items`' chunks that a worker task takes instead of a copy: those a chunk fills whole. A store hands its
 * raw bytes to the reader (`SessionEntryAt.rawChunks`), so the reader may give them away; a chunk that is part of a
 * larger buffer, as of Node's shared pool of small buffers, is copied, as it shares that buffer with others. A chunk
 * taken is empty on this thread once the task starts.
 */
function wholeBuffers(items: readonly RawEntryItem[]): ArrayBuffer[] {
	const taken = new Set<ArrayBuffer>();
	for (const item of items)
		for (const chunk of item.chunks)
			if (
				chunk.buffer instanceof ArrayBuffer &&
				chunk.byteOffset === 0 &&
				chunk.byteLength > 0 &&
				chunk.byteLength === chunk.buffer.byteLength
			)
				taken.add(chunk.buffer);
	return [...taken];
}

/**
 * Parses, renders and matches `items`, entries as their stored JSON, on the pattern worker, as a history search does on
 * its own thread: their lines in order, in batches of up to `batchChars` characters, each batch matched with the native
 * engine or JavaScript as `request` says. Entries of `skipTypes` render no line. Sends back what they matched, or
 * `unavailable` where the worker cannot load the native engine `request` needs. With `progress`, the worker also says
 * where it is as it goes ({@link EntryMatchProgress}), so a call whose time runs out knows which batch was matching.
 */
export async function matchEntriesInWorker(
	items: readonly RawEntryItem[],
	skipTypes: readonly string[],
	request: EntryMatchRequest,
	batchChars: number,
	keep: EntryLinesKept,
	progress: boolean,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<EntryMatchOutcome> {
	const result = await runWorkerTask<"match-entries">(
		{ op: "match-entries", items, skipTypes, request, batchChars, keep, progress },
		timeoutMs,
		signal,
		wholeBuffers(items),
	);
	if ("timedOut" in result) return result;
	if (result.value.entries !== undefined) return { matched: result.value.entries };
	return { unavailable: true };
}

/**
 * The search index text of `items`, entries as their stored JSON, parsed and rendered on the worker thread as
 * `history://` renders them: each entry's text in overlapping parts, or a mark that it is too large to index. Entries
 * of `skipTypes`, and entries that render no line, have none. Stops only on `signal`.
 */
export async function searchTextsInWorker(
	items: readonly RawEntryItem[],
	skipTypes: readonly string[],
	signal?: AbortSignal,
): Promise<readonly SessionSearchText[]> {
	const result = await runWorkerTask<"texts">(
		{ op: "texts", items, skipTypes },
		Number.POSITIVE_INFINITY,
		signal,
		wholeBuffers(items),
	);
	if ("timedOut" in result) throw new Error("Rendering entries for the search index timed out");
	return result.value.texts;
}
