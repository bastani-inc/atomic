import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "vitest";
import { writeFileEnsuringDir } from "../../../test/helpers/runtime.js";
import { useTemporaryAgentDir } from "../../../test/helpers/temporary-agent-dir.js";
import { limitMandatoryIntercomToTool, withMandatoryResourceLoader } from "../src/core/mandatory-resource-loader.js";
import { DefaultResourceLoader } from "../src/core/resource-loader.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";
import dark from "../src/modes/interactive/theme/dark.json" with { type: "json" };
import { createEngineHostPair, type EngineHostPair } from "./helpers/in-process-engine-pair.js";

const agentDir = useTemporaryAgentDir();

async function commands(runtimeHost: EngineHostPair["runtime"]) {
	const mode: InteractiveMode = Object.assign(Object.create(InteractiveMode.prototype), {
		runtimeHost,
		skillCommands: new Map<string, string>(),
		fdPath: null,
	});
	const provider = mode.createBaseAutocompleteProvider();
	const result = await provider.getSuggestions(["/"], 0, 1, { signal: new AbortController().signal });
	return result?.items
		.map((item) => item.value)
		.filter((name) => name.includes("reload-test"))
		.sort();
}

test("/reload replaces isolated host settings, themes and completions without granting project trust", async () => {
	const cwd = join(agentDir, "project");
	const settings = join(agentDir, "settings.json");
	await writeFileEnsuringDir(settings, JSON.stringify({ theme: "dark", enableSkillCommands: false }));
	await writeFileEnsuringDir(join(agentDir, "prompts/reload-test-old.md"), "Old prompt");
	await writeFileEnsuringDir(join(cwd, ".atomic/settings.json"), JSON.stringify({ theme: "light" }));
	await writeFileEnsuringDir(join(cwd, ".atomic/prompts/reload-test-project.md"), "Untrusted prompt");
	const options = { cwd, agentDir, noExtensions: true, noBuiltinExtensions: true, noContextFiles: true };
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const hostSettingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const resourceLoader = new DefaultResourceLoader({ ...options, settingsManager });
	const hostLoader = new DefaultResourceLoader({ ...options, settingsManager: hostSettingsManager });
	await resourceLoader.reload();
	await hostLoader.reload();
	const hostResourceLoader = await withMandatoryResourceLoader(hostLoader, cwd, agentDir);
	limitMandatoryIntercomToTool(hostResourceLoader);
	const pair = await createEngineHostPair({
		settingsManager,
		resourceLoader,
		hostSettingsManager,
		hostResourceLoader,
	});
	try {
		await pair.engine.session.bindExtensions({ shutdownHandler: () => {} });
		await pair.runtime.session.bindExtensions({ shutdownHandler: () => {} });
		await pair.runtime.initializeFromEngine();
		await pair.drain();
		const hostRuntime = hostResourceLoader.getExtensions().runtime;
		assert.deepEqual(await commands(pair.runtime), ["reload-test-old"]);
		await writeFileEnsuringDir(
			settings,
			JSON.stringify({ theme: "reload-test", enableSkillCommands: true, prompts: ["-prompts/reload-test-old.md"] }),
		);
		await writeFileEnsuringDir(join(agentDir, "prompts/reload-test-new.md"), "New prompt");
		await writeFileEnsuringDir(
			join(agentDir, "themes/reload-test.json"),
			JSON.stringify({ ...dark, name: "reload-test" }),
		);
		await writeFileEnsuringDir(
			join(agentDir, "skills/reload-test/SKILL.md"),
			"---\nname: reload-test\ndescription: Test skill\n---\nDo it.",
		);
		await pair.runtime.session.reload();
		assert.deepEqual(await commands(pair.runtime), ["reload-test-new", "skill:reload-test"]);
		await pair.drain();
		assert.equal(pair.engine.session.settingsManager.getThemeSetting(), "reload-test");
		assert.equal(hostSettingsManager.getThemeSetting(), "reload-test");
		assert.equal(hostSettingsManager.isProjectTrusted(), false);
		assert.ok(hostResourceLoader.getThemes().themes.some(({ name }) => name === "reload-test"));
		assert.deepEqual(await commands(pair.runtime), ["reload-test-new", "skill:reload-test"]);
		assert.equal(
			hostResourceLoader.getExtensions().runtime,
			hostRuntime,
			"the host keeps its bound Intercom runtime",
		);
	} finally {
		await pair.cleanup();
	}
});
