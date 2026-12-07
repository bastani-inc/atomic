// Keep this cross-package entry in its own directory: Bun can cache the old contents of dist/utils during an update.
export type DurationRounding = "nearest" | "up" | "down";

const UNITS = [
	{ ms: 86_400_000, short: "d", word: "day" },
	{ ms: 3_600_000, short: "h", word: "hour" },
	{ ms: 60_000, short: "m", word: "minute" },
	{ ms: 1_000, short: "s", word: "second" },
] as const;

const ROUND: Record<DurationRounding, (value: number) => number> = {
	nearest: Math.round,
	up: Math.ceil,
	down: Math.floor,
};

/**
 * A duration as people read it in a sentence: one unit in words ("5 minutes", "1 second"), or the two largest units
 * in short form when the smaller one is not zero ("5d 10h", "1m 30s"). Under a second it counts milliseconds, and under
 * ten seconds it keeps tenths ("2.5 seconds").
 *
 * `rounding` applies to the smallest unit shown. A wait rounds up, so a retry at the stated time is not early; a
 * configured limit rounds down, so a wait longer than its limit never reads as equal to it.
 */
export function formatDurationText(ms: number, rounding: DurationRounding = "nearest"): string {
	if (ms === Number.POSITIVE_INFINITY) return "an unlimited time";
	const round = ROUND[rounding];
	let total = Number.isNaN(ms) ? 0 : Math.max(ms, 0);
	if (total < 1_000) {
		const millis = round(total);
		if (millis === 0) return "0 seconds";
		if (millis < 1_000) return countOf(millis, "millisecond");
		total = 1_000;
	}
	if (total < 10_000) {
		const tenths = round(total / 100);
		if (tenths < 100)
			return tenths % 10 === 0 ? countOf(tenths / 10, "second") : `${(tenths / 10).toFixed(1)} seconds`;
		total = 10_000;
	}
	const largest = UNITS.findIndex((unit) => total >= unit.ms);
	const step = UNITS[Math.min(largest + 1, UNITS.length - 1)].ms;
	const rounded = round(total / step) * step;
	const major = UNITS.findIndex((unit) => rounded >= unit.ms);
	const unit = UNITS[major];
	const whole = Math.floor(rounded / unit.ms);
	const next = UNITS[major + 1];
	const rest = next === undefined ? 0 : (rounded - whole * unit.ms) / next.ms;
	if (rest === 0 || next === undefined) return countOf(whole, unit.word);
	return `${whole}${unit.short} ${rest}${next.short}`;
}

function countOf(value: number, word: string): string {
	return `${value} ${word}${value === 1 ? "" : "s"}`;
}
