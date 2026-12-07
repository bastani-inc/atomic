import { describe, expect, it } from "vitest";
import { formatDurationText } from "../src/utils/durations/text.ts";

describe("formatDurationText", () => {
	it.each([
		[300_000, "5 minutes"],
		[60_000, "1 minute"],
		[45_000, "45 seconds"],
		[1_000, "1 second"],
		[90_000, "1m 30s"],
		[3_600_000, "1 hour"],
		[7_200_000, "2 hours"],
		[86_400_000, "1 day"],
		[3 * 86_400_000, "3 days"],
		[469_366_000, "5d 10h"],
		[3_725_000, "1h 2m"],
	])("formats %i ms as %s", (ms, text) => {
		expect(formatDurationText(ms)).toBe(text);
	});

	it("counts milliseconds under a second, and reads zero as seconds", () => {
		expect(formatDurationText(0)).toBe("0 seconds");
		expect(formatDurationText(1)).toBe("1 millisecond");
		expect(formatDurationText(500)).toBe("500 milliseconds");
		expect(formatDurationText(999)).toBe("999 milliseconds");
		expect(formatDurationText(999.6)).toBe("1 second");
	});

	it("rounds at the smallest unit shown, carrying into the next unit", () => {
		expect(formatDurationText(59_499)).toBe("59 seconds");
		expect(formatDurationText(59_500)).toBe("1 minute");
		expect(formatDurationText(1_500)).toBe("1.5 seconds");
		expect(formatDurationText(2_500)).toBe("2.5 seconds");
		expect(formatDurationText(9_960)).toBe("10 seconds");
		expect(formatDurationText(10_400)).toBe("10 seconds");
		expect(formatDurationText(86_399_000)).toBe("1 day");
		expect(formatDurationText(3_629_000)).toBe("1 hour");
		expect(formatDurationText(3_631_000)).toBe("1h 1m");
	});

	it("rounds a wait up and a limit down, so a wait over its limit never reads as equal to it", () => {
		expect(formatDurationText(469_366_000, "up")).toBe("5d 11h");
		expect(formatDurationText(60_001, "up")).toBe("1m 1s");
		expect(formatDurationText(60_000, "up")).toBe("1 minute");
		expect(formatDurationText(1, "up")).toBe("1 millisecond");
		expect(formatDurationText(0.4, "up")).toBe("1 millisecond");
		expect(formatDurationText(3_659_999, "down")).toBe("1 hour");
		expect(formatDurationText(999.9, "down")).toBe("999 milliseconds");
		for (const [waitMs, limitMs] of [
			[3_600_001, 3_600_000],
			[3_660_000, 3_659_999],
			[86_400_500, 86_400_000],
			[60_000.5, 60_000],
		]) {
			expect(formatDurationText(waitMs, "up")).not.toBe(formatDurationText(limitMs, "down"));
		}
	});

	it("keeps two units for very long durations", () => {
		expect(formatDurationText(1_000_000_000_000)).toBe("11574d 2h");
	});

	it("never prints a number it cannot read", () => {
		expect(formatDurationText(-5)).toBe("0 seconds");
		expect(formatDurationText(Number.NaN)).toBe("0 seconds");
		expect(formatDurationText(Number.POSITIVE_INFINITY)).toBe("an unlimited time");
	});
});
