import { Container, Text } from "@bastani/atomic-tui";
import { expect, test, vi } from "vitest";
import { withDebugLog } from "../../../test/helpers/debug-mode.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { renderEngineDiagnostic } from "../src/modes/interactive-engine/engine-diagnostic-view.js";
import { IsolatedInteractiveRuntime } from "../src/modes/interactive-engine/isolated-runtime.js";
import { stripAnsi } from "../src/utils/ansi.js";

test("keeps what the engine writes to stderr out of the chat and in the debug log (#6977)", async () => {
	await withDebugLog("ATOMIC_DEBUG", async (log) => {
		const view = { showStatus: vi.fn(), showError: vi.fn(), stopWorkingLoader: vi.fn() };
		const message = "Warning! Postgres only supports 63 characters for query names.\n";
		renderEngineDiagnostic({ activity: undefined, elapsedMs: 0, level: "blocking", source: "stderr", message }, view);
		expect(view.showStatus).not.toHaveBeenCalled();
		expect(view.showError).not.toHaveBeenCalled();
		expect(view.stopWorkingLoader).not.toHaveBeenCalled();
		const records = (await log.records()).map(({ area, event, data }) => ({ area, event, data }));
		expect(records).toEqual([{ area: "engine", event: "engine-stderr", data: { message } }]);
	});
});

test("stderr delivery does not create engine callback activity", () => {
	const runtime = Object.create(IsolatedInteractiveRuntime.prototype) as IsolatedInteractiveRuntime;
	const publish = vi.fn();
	Object.assign(runtime, { health: { publish }, engineCallbackActive: false });
	runtime.emitDiagnostic({
		activity: undefined,
		elapsedMs: 0,
		level: "blocking",
		source: "stderr",
		message: "diagnostic",
	});
	expect(Reflect.get(runtime, "engineCallbackActive")).toBe(false);
	expect(publish).toHaveBeenCalledOnce();
});

// Regression #2964: ordinary status coalescing erased persisted statuses.
test("keeps adjacent persisted statuses and later status updates in the rendered transcript", () => {
	initTheme("dark");
	const mode = Object.create(InteractiveMode.prototype) as InteractiveMode;
	Object.assign(mode, { chatContainer: new Container(), ui: { requestRender: vi.fn() } });
	mode.showStatus("first notice", true);
	mode.showStatus("second notice", true);
	mode.showStatus("old ordinary status");
	mode.showStatus("current ordinary status");
	const text = stripAnsi(mode.chatContainer.render(120).join("\n"));
	expect(text).toContain("first notice");
	expect(text).toContain("second notice");
	expect(text).toContain("current ordinary status");
	expect(text).not.toContain("old ordinary status");
});

// Regression #2995: sustained persisted statuses must not retain an unlimited transcript.
test("bounds persisted status history while preserving ordinary chat, recent duplicates and order after clear", () => {
	initTheme("dark");
	const mode = Object.create(InteractiveMode.prototype) as InteractiveMode;
	Object.assign(mode, { chatContainer: new Container(), ui: { requestRender: vi.fn() } });
	const report = (message: string) => mode.showStatus(message, true);
	for (const large of [false, true]) {
		mode.chatContainer.clear();
		mode.showStatus("ordinary status retained");
		mode.chatContainer.addChild(new Text("user chat retained"));
		const ordinaryChildren = [...mode.chatContainer.children];
		for (let i = 0; i < 200; i++) report(`notice-${i} ${large ? "😀".repeat(4096) : ""}`);
		report("recent duplicate");
		report("recent duplicate");
		report("latest notice");
		mode.showStatus("old ordinary status");
		mode.showStatus("current ordinary status");
		const rendered = stripAnsi(mode.chatContainer.render(120).join("\n"));
		expect(mode.chatContainer.children.length).toBeLessThanOrEqual(ordinaryChildren.length + 64 * 2 + 2);
		expect(Buffer.byteLength(rendered)).toBeLessThan(280 * 1024);
		for (const child of ordinaryChildren) expect(mode.chatContainer.children).toContain(child);
		expect(rendered).not.toContain("notice-0 ");
		expect(rendered).toContain("notice-199 ");
		expect(rendered.match(/recent duplicate/g)).toHaveLength(2);
		expect(rendered.indexOf("notice-199 ")).toBeLessThan(rendered.indexOf("recent duplicate"));
		expect(rendered.lastIndexOf("recent duplicate")).toBeLessThan(rendered.indexOf("latest notice"));
		expect(rendered).toContain("current ordinary status");
		expect(rendered).not.toContain("old ordinary status");
	}
});
