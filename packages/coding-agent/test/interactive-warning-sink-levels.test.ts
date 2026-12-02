import assert from "node:assert/strict";
import { Container, stripTerminalSequences } from "@bastani/atomic-tui";
import { afterEach, beforeAll, test, vi } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";
import { installDeprecationWarningSink } from "../src/modes/interactive/interactive-startup.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { clearDeprecationWarningsForTests, warnDeprecation } from "../src/utils/deprecation.js";

beforeAll(() => initTheme("dark"));
afterEach(() => clearDeprecationWarningsForTests());

test("the chat labels each message for the user as what it is and shows none of its control characters but line breaks (#6977)", () => {
	const mode = Object.create(InteractiveMode.prototype) as InteractiveMode;
	Object.assign(mode, {
		chatContainer: new Container(),
		startupNoticesContainer: new Container(),
		deferredStartupPending: false,
		ui: { requestRender: vi.fn() },
	});
	const restore = installDeprecationWarningSink(mode);
	try {
		warnDeprecation('No models match pattern "x/y"', { level: "warning" });
		warnDeprecation("Could not read the config \u001b]2;PWNED\u0007 here\u001b[2J\u001b[H", { level: "error" });
		warnDeprecation("Using the default settings", { level: "info" });
		warnDeprecation('"modelRouting" is ignored');
		warnDeprecation("No models available. See:\n  docs/providers.md", { level: "warning" });
	} finally {
		restore();
	}
	const raw = mode.chatContainer.render(200).join("\n");
	assert.doesNotMatch(raw, /\u001b\]2;|\u001b\[2J|\u001b\[H/, "no sequence from the message reaches the terminal");
	assert.deepEqual(
		stripTerminalSequences(raw)
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean),
		[
			'Warning: No models match pattern "x/y"',
			"Error: Could not read the config  here",
			"Using the default settings",
			'Warning: "modelRouting" is ignored',
			"Warning: No models available. See:",
			"docs/providers.md",
		],
	);
});
