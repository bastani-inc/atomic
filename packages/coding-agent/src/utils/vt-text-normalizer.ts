const BEL = 0x07;
const LF = 0x0a;
const CR = 0x0d;
const CAN = 0x18;
const SUB = 0x1a;
const ESC = 0x1b;
const SPACE = 0x20;
const CSI_OPEN = 0x5b;
const BACKSLASH = 0x5c;
const CSI8 = 0x9b;
const ST8 = 0x9c;

export const MAX_VT_CONTROL_STRING_LENGTH = 4096;

const State = {
	Ground: 0,
	Escape: 1,
	EscapeIntermediate: 2,
	Csi: 3,
	ControlString: 4,
	ControlStringEscape: 5,
} as const;
type State = (typeof State)[keyof typeof State];

export interface VtTextNormalizerOptions {
	readonly normalizeCr?: boolean;
	readonly maxControlStringLength?: number;
}

function isControlStringIntroducer8Bit(code: number): boolean {
	return code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f;
}

function isControlStringIntroducer7Bit(code: number): boolean {
	return code === 0x50 || code === 0x58 || code === 0x5d || code === 0x5e || code === 0x5f;
}

function isControlStringTerminator(code: number): boolean {
	return code === BEL || code === ST8 || code === CAN || code === SUB;
}

function isEscIntermediate(code: number): boolean {
	return code >= 0x20 && code <= 0x2f;
}

function isEscapeFinal(code: number): boolean {
	return (
		code === BACKSLASH ||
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

function isCsiBody(code: number): boolean {
	return code >= 0x20 && code <= 0x3f;
}

function isCsiFinal(code: number): boolean {
	return code >= 0x40 && code <= 0x7e;
}

function isCsiRowBreakFinal(code: number): boolean {
	return code === 0x48 || code === 0x66 || code === 0x4a || code === 0x45;
}

function isEscInterFinal(code: number): boolean {
	return code >= 0x30 && code <= 0x7e;
}

export function containsVtIntroducer(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code === ESC || code === CSI8 || isControlStringIntroducer8Bit(code)) return true;
	}
	return false;
}

export class VtTextNormalizer {
	private readonly normalizeCr: boolean;
	private readonly maxControlStringLength: number;

	private vtState: State = State.Ground;
	private ctrlLen = 0;
	private ctrlHighSurrogate = false;
	private lineHadVt = false;
	private lineHasContent = false;
	private trailingSpaces = 0;
	private skipNextLf = false;
	private vtBlankCap = false;
	private blankRun = 0;
	private hasEmitted = false;

	constructor(options: VtTextNormalizerOptions = {}) {
		this.normalizeCr = options.normalizeCr === true;
		this.maxControlStringLength = options.maxControlStringLength ?? MAX_VT_CONTROL_STRING_LENGTH;
	}

	write(chunk: string): string {
		if (chunk.length === 0) return "";
		let output = "";
		const len = chunk.length;
		for (let i = 0; i < len; i++) {
			const code = chunk.charCodeAt(i);
			if (this.vtState === State.Ground) {
				if (this.skipNextLf) {
					this.skipNextLf = false;
					if (code === LF) continue;
				}
				if (
					code !== ESC &&
					code !== CSI8 &&
					!isControlStringIntroducer8Bit(code) &&
					code !== SPACE &&
					code !== LF &&
					code !== CR
				) {
					if (this.trailingSpaces > 0) {
						output += " ".repeat(this.trailingSpaces);
						this.trailingSpaces = 0;
					}
					const runStart = i;
					let j = i + 1;
					while (j < len) {
						const next = chunk.charCodeAt(j);
						if (
							next === ESC ||
							next === CSI8 ||
							isControlStringIntroducer8Bit(next) ||
							next === SPACE ||
							next === LF ||
							next === CR
						)
							break;
						j++;
					}
					output += chunk.slice(runStart, j);
					this.lineHasContent = true;
					this.hasEmitted = true;
					this.blankRun = 0;
					i = j - 1;
					continue;
				}
				output += this.stepGround(code, chunk, i);
				continue;
			}
			switch (this.vtState) {
				case State.Escape:
					output += this.stepEscape(code, chunk, i);
					break;
				case State.EscapeIntermediate:
					if (isEscIntermediate(code)) break;
					if (isEscInterFinal(code)) {
						this.vtState = State.Ground;
					} else {
						output += this.stepGround(code, chunk, i);
					}
					break;
				case State.Csi:
					if (isCsiBody(code)) break;
					if (isCsiRowBreakFinal(code)) {
						output += this.endLineByCsiRow();
					} else if (isCsiFinal(code)) {
						this.vtState = State.Ground;
					} else {
						output += this.stepGround(code, chunk, i);
					}
					break;
				case State.ControlString:
					if (isControlStringTerminator(code)) {
						this.vtState = State.Ground;
						this.ctrlLen = 0;
						this.ctrlHighSurrogate = false;
					} else if (code === ESC) {
						this.vtState = State.ControlStringEscape;
					} else if (this.ctrlLen >= this.maxControlStringLength) {
						if (this.ctrlHighSurrogate && code >= 0xdc00 && code <= 0xdfff) {
							this.ctrlHighSurrogate = false;
						} else {
							this.ctrlLen = 0;
							this.ctrlHighSurrogate = false;
							output += this.stepGround(code, chunk, i);
						}
					} else {
						this.ctrlLen++;
						this.ctrlHighSurrogate = code >= 0xd800 && code <= 0xdbff;
					}
					break;
				case State.ControlStringEscape:
					if (code === BACKSLASH) {
						this.vtState = State.Ground;
						this.ctrlLen = 0;
						this.ctrlHighSurrogate = false;
					} else {
						this.ctrlLen = 0;
						this.ctrlHighSurrogate = false;
						this.vtState = State.Escape;
						output += this.stepEscape(code, chunk, i);
					}
					break;
			}
		}
		return output;
	}

	end(): string {
		const tail = !this.lineHadVt && this.trailingSpaces > 0 ? " ".repeat(this.trailingSpaces) : "";
		this.vtState = State.Ground;
		this.ctrlLen = 0;
		this.ctrlHighSurrogate = false;
		this.lineHadVt = false;
		this.lineHasContent = false;
		this.trailingSpaces = 0;
		this.skipNextLf = false;
		this.vtBlankCap = false;
		this.blankRun = 0;
		this.hasEmitted = false;
		return tail;
	}

	private enterControlString(): void {
		this.vtState = State.ControlString;
		this.ctrlLen = 0;
		this.ctrlHighSurrogate = false;
	}

	private endLineByNewline(setSkipLf: boolean): string {
		if (this.lineHadVt) {
			const hadContent = this.lineHasContent;
			const prevBlankRun = this.blankRun;
			this.lineHadVt = false;
			this.lineHasContent = false;
			this.trailingSpaces = 0;
			this.skipNextLf = setSkipLf;
			this.vtBlankCap = true;
			if (hadContent) {
				this.blankRun = 0;
				this.hasEmitted = true;
				return "\n";
			}
			if (prevBlankRun === 0) {
				this.blankRun = 1;
				this.hasEmitted = true;
				return "\n";
			}
			return "";
		}
		const spaces = this.trailingSpaces;
		const effContent = this.lineHasContent || spaces > 0;
		this.lineHadVt = false;
		this.lineHasContent = false;
		this.trailingSpaces = 0;
		this.skipNextLf = setSkipLf;
		if (effContent) {
			this.vtBlankCap = false;
			this.blankRun = 0;
			this.hasEmitted = true;
			return spaces > 0 ? `${" ".repeat(spaces)}\n` : "\n";
		}
		if (this.vtBlankCap) {
			if (this.blankRun === 0) {
				this.blankRun = 1;
				this.hasEmitted = true;
				return "\n";
			}
			return "";
		}
		this.vtBlankCap = false;
		this.blankRun = 1;
		this.hasEmitted = true;
		return "\n";
	}

	private endLineByCsiRow(): string {
		const hadContent = this.lineHasContent;
		this.vtState = State.Ground;
		this.lineHadVt = true;
		this.lineHasContent = false;
		this.trailingSpaces = 0;
		this.vtBlankCap = true;
		if (hadContent) {
			this.blankRun = 0;
			this.hasEmitted = true;
			return "\n";
		}
		if (this.hasEmitted && this.blankRun === 0) {
			this.blankRun = 1;
			return "\n";
		}
		return "";
	}

	private stepGround(code: number, chunk: string, index: number): string {
		this.vtState = State.Ground;
		if (code === ESC) {
			this.vtState = State.Escape;
			this.lineHadVt = true;
			return "";
		}
		if (code === CSI8) {
			this.vtState = State.Csi;
			this.lineHadVt = true;
			return "";
		}
		if (isControlStringIntroducer8Bit(code)) {
			this.enterControlString();
			this.lineHadVt = true;
			return "";
		}
		if (code === LF) {
			return this.endLineByNewline(false);
		}
		if (code === CR) {
			if (this.normalizeCr || this.lineHadVt) {
				return this.endLineByNewline(true);
			}
			const prefix = this.trailingSpaces > 0 ? " ".repeat(this.trailingSpaces) : "";
			this.trailingSpaces = 0;
			this.lineHasContent = true;
			this.hasEmitted = true;
			this.blankRun = 0;
			return `${prefix}\r`;
		}
		if (code === SPACE) {
			this.trailingSpaces++;
			return "";
		}
		const prefix = this.trailingSpaces > 0 ? " ".repeat(this.trailingSpaces) : "";
		this.trailingSpaces = 0;
		this.lineHasContent = true;
		this.hasEmitted = true;
		this.blankRun = 0;
		return `${prefix}${chunk[index]!}`;
	}

	private stepEscape(code: number, chunk: string, index: number): string {
		if (code === CSI_OPEN) {
			this.vtState = State.Csi;
			return "";
		}
		if (isControlStringIntroducer7Bit(code)) {
			this.enterControlString();
			return "";
		}
		if (isEscIntermediate(code)) {
			this.vtState = State.EscapeIntermediate;
			return "";
		}
		if (isEscapeFinal(code)) {
			this.vtState = State.Ground;
			return "";
		}
		return this.stepGround(code, chunk, index);
	}
}

export function normalizeVtText(text: string, options?: VtTextNormalizerOptions): string {
	const normalizeCr = options?.normalizeCr === true;
	if (!containsVtIntroducer(text) && (!normalizeCr || !text.includes("\r"))) return text;
	const normalizer = new VtTextNormalizer(options);
	return normalizer.write(text) + normalizer.end();
}
