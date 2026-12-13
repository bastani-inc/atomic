import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import webAccessEagerFactory from "../../../packages/web-access/index.js";
import webAccessHeavyFactory from "../../../packages/web-access/index-heavy.js";
import { getBuiltinPackageLocations } from "../src/core/builtin-packages.ts";
import { createEventBus } from "../src/core/event-bus.js";
import { hasLazyBuiltinSpec } from "../src/core/extensions/lazy-builtin.js";
import { loadExtensionFromFactory, loadExtensions } from "../src/core/extensions/loader.ts";
import { createExtensionRuntime } from "../src/core/extensions/loader-runtime.ts";
import { extensionLoaderTestHooks } from "../src/core/extensions/loader-virtual-modules.js";
import type { ToolDefinition } from "../src/core/extensions/types.ts";

const tempDirs: string[] = [];
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;

afterEach(() => {
	if (originalHome === undefined) delete process.env.HOME;
	else process.env.HOME = originalHome;
	if (originalUserProfile === undefined) delete process.env.USERPROFILE;
	else process.env.USERPROFILE = originalUserProfile;
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function serializeToolSurface(tool: ToolDefinition | undefined): string {
	assert.ok(tool, "expected tool definition");
	return JSON.stringify({
		name: tool.name,
		label: tool.label,
		description: tool.description,
		promptSnippet: tool.promptSnippet,
		promptGuidelines: tool.promptGuidelines,
		parameters: tool.parameters,
		exposure: tool.exposure,
	});
}

describe("lazy builtin web-access", () => {
	test("registers byte-identical tools, commands, and shortcuts compared to eager web-access without loading bundle", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-lazy-web-"));
		tempDirs.push(dir);
		const fakeHome = join(dir, "home");
		mkdirSync(fakeHome, { recursive: true });
		process.env.HOME = fakeHome;
		process.env.USERPROFILE = fakeHome;

		const webLocation = getBuiltinPackageLocations(true).find((loc) => loc.distDirName === "web-access");
		assert.ok(webLocation, "web-access builtin location must exist");
		const entryPath = join(webLocation.packageDir, "index.ts");

		const lazyLoaded = await loadExtensions([entryPath], dir);
		assert.equal(hasLazyBuiltinSpec("web-access"), true);
		assert.deepEqual(lazyLoaded.errors, []);
		assert.equal(lazyLoaded.extensions.length, 1);
		assert.equal(extensionLoaderTestHooks.hasNativeBuiltinFactory(entryPath), false);

		const eagerExt = await loadExtensionFromFactory(
			webAccessEagerFactory,
			dir,
			createEventBus(),
			createExtensionRuntime(),
			entryPath,
		);
		const heavyExt = await loadExtensionFromFactory(
			webAccessHeavyFactory,
			dir,
			createEventBus(),
			createExtensionRuntime(),
			entryPath,
		);
		const lazyExt = lazyLoaded.extensions[0]!;

		assert.deepEqual([...lazyExt.tools.keys()].sort(), [...eagerExt.tools.keys()].sort());
		assert.deepEqual([...lazyExt.tools.keys()].sort(), [...heavyExt.tools.keys()].sort());
		for (const toolName of heavyExt.tools.keys()) {
			const heavySurface = serializeToolSurface(heavyExt.tools.get(toolName)?.definition);
			assert.equal(
				serializeToolSurface(lazyExt.tools.get(toolName)?.definition),
				heavySurface,
				`lazy vs heavy tool surface mismatch for ${toolName}`,
			);
			assert.equal(
				serializeToolSurface(eagerExt.tools.get(toolName)?.definition),
				heavySurface,
				`light vs heavy tool surface mismatch for ${toolName}`,
			);
		}

		assert.deepEqual([...lazyExt.commands.keys()].sort(), [...eagerExt.commands.keys()].sort());
		assert.deepEqual([...lazyExt.commands.keys()].sort(), [...heavyExt.commands.keys()].sort());
		for (const cmdName of heavyExt.commands.keys()) {
			const heavyDesc = heavyExt.commands.get(cmdName)?.description;
			assert.equal(
				lazyExt.commands.get(cmdName)?.description,
				heavyDesc,
				`lazy vs heavy command description mismatch for ${cmdName}`,
			);
			assert.equal(
				eagerExt.commands.get(cmdName)?.description,
				heavyDesc,
				`light vs heavy command description mismatch for ${cmdName}`,
			);
		}

		assert.deepEqual([...lazyExt.shortcuts.keys()].sort(), [...eagerExt.shortcuts.keys()].sort());
		assert.deepEqual([...lazyExt.shortcuts.keys()].sort(), [...heavyExt.shortcuts.keys()].sort());
		for (const key of heavyExt.shortcuts.keys()) {
			const heavyDesc = heavyExt.shortcuts.get(key)?.description;
			assert.equal(
				lazyExt.shortcuts.get(key)?.description,
				heavyDesc,
				`lazy vs heavy shortcut description mismatch for ${key}`,
			);
			assert.equal(
				eagerExt.shortcuts.get(key)?.description,
				heavyDesc,
				`light vs heavy shortcut description mismatch for ${key}`,
			);
		}
		assert.deepEqual([...lazyExt.messageRenderers.keys()], [...eagerExt.messageRenderers.keys()]);
	});

	test("honors custom shortcuts from ~/.atomic/web-search.json while dormant", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-lazy-web-shortcuts-"));
		tempDirs.push(dir);
		const fakeHome = join(dir, "home");
		mkdirSync(join(fakeHome, ".atomic"), { recursive: true });
		writeFileSync(
			join(fakeHome, ".atomic", "web-search.json"),
			JSON.stringify({ shortcuts: { curate: "alt+shift+c", activity: "alt+shift+a" } }),
		);
		process.env.HOME = fakeHome;
		process.env.USERPROFILE = fakeHome;

		const webLocation = getBuiltinPackageLocations(true).find((loc) => loc.distDirName === "web-access");
		assert.ok(webLocation);
		const entryPath = join(webLocation.packageDir, "index.ts");

		const lazyLoaded = await loadExtensions([entryPath], dir);
		assert.deepEqual(lazyLoaded.errors, []);
		const shortcuts = [...lazyLoaded.extensions[0]!.shortcuts.keys()];
		assert.deepEqual(shortcuts, ["alt+shift+c", "alt+shift+a"]);
	});

	test("invalid shortcut configuration falls back without logging credential text", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-lazy-web-invalid-"));
		tempDirs.push(dir);
		process.env.HOME = dir;
		process.env.USERPROFILE = dir;
		mkdirSync(join(dir, ".atomic"));
		writeFileSync(join(dir, ".atomic", "web-search.json"), '{"exaApiKey":K9}');
		const location = getBuiltinPackageLocations(true).find((loc) => loc.distDirName === "web-access");
		assert.ok(location);
		const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const loaded = await loadExtensions([join(location.packageDir, "index.ts")], dir);
			assert.deepEqual([...loaded.extensions[0]!.shortcuts.keys()], ["ctrl+shift+s", "ctrl+shift+w"]);
			const output = diagnostic.mock.calls.flat().map(String).join(" ");
			assert.match(output, /web-search\.json/);
			assert.doesNotMatch(output, /exaApiKey|K9/);
		} finally {
			diagnostic.mockRestore();
		}
	});

	test("marks all_failed web_search and fetch_content tool_result as isError without activating", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-lazy-web-result-"));
		tempDirs.push(dir);
		const webLocation = getBuiltinPackageLocations(true).find((loc) => loc.distDirName === "web-access");
		assert.ok(webLocation);
		const entryPath = join(webLocation.packageDir, "index.ts");

		const lazyLoaded = await loadExtensions([entryPath], dir);
		const handlers = lazyLoaded.extensions[0]!.handlers.get("tool_result") ?? [];
		assert.ok(handlers.length > 0);
		const res = await handlers[0]!(
			{ type: "tool_result", toolName: "web_search", details: { outcome: "all_failed" } } as never,
			{} as never,
		);
		assert.deepEqual(res, { isError: true });
	});
});
