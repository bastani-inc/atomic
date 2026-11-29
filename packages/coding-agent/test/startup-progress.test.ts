import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, test, vi } from "vitest";
import { createStartupProgress } from "../src/cli/startup-progress.js";
import { getCurrentThemeName } from "../src/modes/interactive/theme/global-theme.js";
import { stripAnsi } from "../src/utils/ansi.js";

class CaptureTerminal extends EventEmitter {
	readonly isTTY = true;
	readonly frames: string[] = [];
	columns = 80;
	write(frame: string): boolean {
		this.frames.push(frame);
		return true;
	}
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubEnv("ATOMIC_REDUCED_MOTION", "1");
	vi.stubEnv("NO_COLOR", "1");
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

test("shows the current phase at 400 ms, measured from the whole session load (#4660)", () => {
	const terminal = new CaptureTerminal();
	const progress = createStartupProgress(terminal, "dark");
	progress.phase("Reading session history");
	vi.advanceTimersByTime(390);
	progress.phase("Checking 1 checkout");
	vi.advanceTimersByTime(9);
	assert.deepEqual(terminal.frames, []);
	vi.advanceTimersByTime(1);
	progress.phase("Restoring snapshot");
	progress.done();
	progress.phase("Late progress");
	vi.advanceTimersByTime(1_000);
	assert.deepEqual(terminal.frames, [
		"\r\x1b[K ∀ Loading session · Checking 1 checkout\r",
		"\r\x1b[K ∀ Loading session · Restoring snapshot\r",
		"\r\x1b[K\r",
	]);
	assert.equal(terminal.listenerCount("resize"), 0);
});

test("startup resizes the line and clears it before a prompt takes over (#4660)", () => {
	const terminal = new CaptureTerminal();
	const progress = createStartupProgress(terminal, "light");
	progress.phase("Restoring a checkout from a saved snapshot");
	vi.advanceTimersByTime(400);
	terminal.columns = 17;
	terminal.emit("resize");
	assert.equal(terminal.frames.at(-1), "\r\x1b[JLoading session\r");
	progress.pause();
	assert.equal(terminal.frames.at(-1), "\r\x1b[K\r");
	assert.equal(terminal.listenerCount("resize"), 0);
	terminal.columns = 80;
	progress.phase("Opening the selected session");
	vi.advanceTimersByTime(400);
	assert.match(stripAnsi(terminal.frames.at(-1) ?? ""), /Loading session · Opening the selected session/);
	progress.done();
});

test("uses the configured light variant while opening a session in a light terminal", () => {
	vi.stubEnv("COLORFGBG", "0;15");
	const terminal = new CaptureTerminal();
	const progress = createStartupProgress(terminal, "catppuccin-latte/catppuccin-mocha");
	progress.phase("Reading session history");
	vi.advanceTimersByTime(400);
	try {
		assert.equal(getCurrentThemeName(), "catppuccin-latte");
	} finally {
		progress.done();
	}
});

test("a terminal that cannot be written to does not fail the session load (#4660)", () => {
	const terminal = new CaptureTerminal();
	const write = vi.spyOn(terminal, "write").mockImplementation(() => {
		throw new Error("EPIPE");
	});
	const progress = createStartupProgress(terminal, "dark");
	progress.phase("Reading session history");
	vi.advanceTimersByTime(500);
	progress.phase("Restoring snapshot");
	progress.done();
	assert.equal(write.mock.calls.length, 1);
	assert.equal(terminal.listenerCount("resize"), 0);
});
