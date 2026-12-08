import assert from "node:assert/strict";
import { join, parse } from "node:path";
import { setKeybindings } from "@bastani/atomic-tui";
import { afterEach, beforeAll, test, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.js";
import { FirstTimeSetupComponent } from "../src/modes/interactive/components/first-time-setup.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { stripAnsi } from "../src/utils/ansi.js";

beforeAll(() => initTheme("dark"));
afterEach(() => vi.unstubAllEnvs());

test("the analytics step names the settings file and the key that changes the choice", () => {
	const agentDir = join(parse(process.cwd()).root, "atomic-first-run-agent");
	vi.stubEnv("ATOMIC_CODING_AGENT_DIR", agentDir);
	setKeybindings(new KeybindingsManager());
	const setup = new FirstTimeSetupComponent({
		detectedTheme: "dark",
		onThemePreview: () => {},
		onSubmit: () => {},
		onCancel: () => {},
	});

	setup.handleInput("\r");
	const text = stripAnsi(setup.render(200).join("\n"));

	assert.ok(text.includes(join(agentDir, "settings.json")), text);
	assert.match(text, /edit enableAnalytics in that file/);
	assert.match(text, /If you share, Atomic also stores a random tracking ID/);
});
