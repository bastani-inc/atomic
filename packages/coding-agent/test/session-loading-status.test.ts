import assert from "node:assert/strict";
import { stripTerminalSequences, visibleWidth } from "@bastani/atomic-tui";
import { afterEach, expect, test, vi } from "vitest";
import {
	ATOMIC_WORKING_FRAME_MS,
	ATOMIC_WORKING_FRAMES,
} from "../src/modes/interactive/components/atomic-working-status.js";
import { SessionLoadingStatus } from "../src/modes/interactive/components/session-loading-status.js";
import {
	SessionLoadingDock,
	stopSessionLoading,
	withSessionLoading,
} from "../src/modes/interactive/session-loading.js";
import { initTheme } from "../src/modes/interactive/theme/global-theme.js";
import { getBuiltinThemes } from "../src/modes/interactive/theme/theme-loading.js";

const delay = 400;

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

test("shows nothing for a fast session load, even when the loader announces a large history", () => {
	vi.useFakeTimers();
	const render = vi.fn();
	const status = new SessionLoadingStatus(render);
	status.begin();
	status.phase("Reading 150,000 history entries");
	vi.advanceTimersByTime(delay - 1);
	assert.deepEqual(status.render(80), []);
	status.done();
	vi.advanceTimersByTime(1_000);
	assert.equal(render.mock.calls.length, 0);
});

for (const name of Object.keys(getBuiltinThemes())) {
	test(`snapshots every loading frame in ${name}`, () => {
		vi.useFakeTimers();
		vi.stubEnv("FORCE_COLOR", "3");
		vi.stubEnv("NO_COLOR", undefined);
		vi.stubEnv("ATOMIC_REDUCED_MOTION", undefined);
		initTheme(name);
		const status = new SessionLoadingStatus(() => {});
		status.begin();
		status.phase("Restoring checkout from snapshot");
		vi.advanceTimersByTime(delay);
		try {
			const frames = ATOMIC_WORKING_FRAMES.map(() => {
				const frame = status.render(78)[0] ?? "";
				vi.advanceTimersByTime(ATOMIC_WORKING_FRAME_MS);
				return frame.replaceAll("\x1b", "\\e");
			});
			assert.ok(new Set(frames).size > 1);
			expect(frames).toMatchSnapshot();
		} finally {
			status.done();
		}
	});
}

for (const [mode, colors, reduced] of [
	["no color", "0", undefined],
	["16 colors", "1", undefined],
	["reduced motion", "3", "1"],
] as const) {
	test(`keeps the indicator still with ${mode}, including while progress changes`, () => {
		vi.useFakeTimers();
		vi.stubEnv("FORCE_COLOR", colors);
		vi.stubEnv("NO_COLOR", undefined);
		vi.stubEnv("ATOMIC_REDUCED_MOTION", reduced);
		initTheme("light");
		const redraw = vi.fn();
		const status = new SessionLoadingStatus(redraw);
		status.begin();
		vi.advanceTimersByTime(delay);
		const first = status.render(80)[0]!;
		vi.advanceTimersByTime(1_000);
		assert.equal(redraw.mock.calls.length, 1);
		assert.equal(status.render(80)[0], first);
		status.phase("Reading 50,000 history entries");
		assert.equal(
			stripTerminalSequences(status.render(80)[0]!),
			" ∀ Loading session · Reading 50,000 history entries",
		);
		assert.equal(redraw.mock.calls.length, 2);
		if (colors === "0") assert.equal(first, " ∀ Loading session");
		if (colors === "1") assert.doesNotMatch(first, /\x1b\[38;/);
		status.done();
	});
}

test("coalesces rapid progress updates into the existing animation frame (#6867)", () => {
	vi.useFakeTimers();
	vi.stubEnv("FORCE_COLOR", "3");
	vi.stubEnv("NO_COLOR", undefined);
	vi.stubEnv("ATOMIC_REDUCED_MOTION", undefined);
	initTheme("dark");
	const redraw = vi.fn();
	const status = new SessionLoadingStatus(redraw);
	status.begin();
	vi.advanceTimersByTime(delay);
	try {
		status.phase("Reading session history");
		status.phase("Checking a checkout");
		status.phase("Restoring snapshot");
		vi.advanceTimersByTime(ATOMIC_WORKING_FRAME_MS - 1);
		assert.equal(redraw.mock.calls.length, 1);
		vi.advanceTimersByTime(1);
		assert.equal(redraw.mock.calls.length, 2);
		assert.match(stripTerminalSequences(status.render(80)[0]!), /Restoring snapshot$/);
	} finally {
		status.done();
	}
});

test("keeps a single readable row at narrow widths and removes it when loading fails", async () => {
	vi.useFakeTimers();
	vi.stubEnv("NO_COLOR", "1");
	initTheme("dark");
	const redraw = vi.fn();
	const host = {
		tuiStarted: true,
		isShuttingDown: false,
		sessionLoadingContainer: new SessionLoadingDock(),
		ui: { requestRender: redraw },
	};
	const load = Promise.withResolvers<never>();
	const result = withSessionLoading(host, "Loading session", async (onProgress) => {
		onProgress?.("Restoring /資料/作業中 from snapshot\nPlease wait\x07");
		return load.promise;
	});
	vi.advanceTimersByTime(delay);
	assert.deepEqual(host.sessionLoadingContainer.render(16), ["Loading session"]);
	const rows = host.sessionLoadingContainer.render(33);
	assert.equal(rows.length, 1);
	assert.ok(visibleWidth(rows[0]!) <= 33);
	assert.doesNotMatch(rows[0]!, /[\r\n\x07]/);
	assert.match(host.sessionLoadingContainer.render(90)[0]!, /from snapshot Please wait/);
	load.reject(new Error("storage unavailable"));
	await assert.rejects(result, /storage unavailable/);
	assert.deepEqual(host.sessionLoadingContainer.render(90), []);
	const frames = redraw.mock.calls.length;
	vi.advanceTimersByTime(1_000);
	assert.equal(redraw.mock.calls.length, frames);
});

test("shows only one row when reload overlaps startup binding (#6867)", async () => {
	vi.useFakeTimers();
	vi.stubEnv("NO_COLOR", "1");
	initTheme("dark");
	const dock = new SessionLoadingDock();
	const host = { tuiStarted: true, isShuttingDown: false, sessionLoadingContainer: dock, ui: { requestRender() {} } };
	const startup = Promise.withResolvers<void>();
	const reload = Promise.withResolvers<void>();
	const loading = withSessionLoading(host, "Loading session", () => startup.promise);
	vi.advanceTimersByTime(delay);
	const reloading = withSessionLoading(host, "Reloading session", () => reload.promise);
	assert.deepEqual(dock.render(80), [" ∀ Loading session"]);
	vi.advanceTimersByTime(delay);
	assert.deepEqual(dock.render(80), [" ∀ Reloading session"]);
	startup.resolve();
	await loading;
	assert.deepEqual(dock.render(80), [" ∀ Reloading session"]);
	reload.resolve();
	await reloading;
	assert.deepEqual(dock.render(80), []);
});

test("stops the pulse immediately on TUI shutdown without waiting for storage to settle", async () => {
	vi.useFakeTimers();
	vi.stubEnv("FORCE_COLOR", "3");
	vi.stubEnv("NO_COLOR", undefined);
	vi.stubEnv("ATOMIC_REDUCED_MOTION", undefined);
	initTheme("dark");
	const redraw = vi.fn();
	const host = {
		tuiStarted: true,
		isShuttingDown: false,
		sessionLoadingContainer: new SessionLoadingDock(),
		ui: { requestRender: redraw },
	};
	const load = Promise.withResolvers<void>();
	const result = withSessionLoading(host, "Loading session", () => load.promise);
	vi.advanceTimersByTime(delay + ATOMIC_WORKING_FRAME_MS);
	assert.match(stripTerminalSequences(host.sessionLoadingContainer.render(80)[0]!), /Loading session/);
	stopSessionLoading(host);
	assert.deepEqual(host.sessionLoadingContainer.render(80), []);
	const frames = redraw.mock.calls.length;
	vi.advanceTimersByTime(1_000);
	assert.equal(redraw.mock.calls.length, frames);
	load.resolve();
	await result;
});
