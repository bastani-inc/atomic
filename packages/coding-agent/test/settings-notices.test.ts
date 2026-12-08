import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, type MockInstance, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { clearDeprecationWarningsForTests } from "../src/utils/deprecation.js";

describe("settings notices", () => {
	let root: string;
	let agentDir: string;
	let cwd: string;
	let warn: MockInstance<typeof console.warn>;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "atomic-settings-notices-"));
		agentDir = join(root, "agent");
		cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		clearDeprecationWarningsForTests();
		warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	});

	afterEach(() => {
		warn.mockRestore();
		vi.unstubAllEnvs();
		clearDeprecationWarningsForTests();
		rmSync(root, { recursive: true, force: true });
	});

	it("removed settings are as silent as unknown settings", async () => {
		const projectPath = join(cwd, ".atomic", "settings.json");
		mkdirSync(join(cwd, ".atomic"));
		const run = async (names: { workflows: string; showUnknownTargetWarnings: string; queueMode: string }) => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ [names.workflows]: ["./recipes"], [names.queueMode]: "all" }),
			);
			writeFileSync(
				projectPath,
				JSON.stringify({
					[names.workflows]: { paths: ["flow.ts"] },
					intercom: { [names.showUnknownTargetWarnings]: true },
				}),
			);
			const manager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
			manager.setProjectTrusted(true);
			await manager.reload();
			const settings = JSON.stringify(manager.getSettings());
			const shown = warn.mock.calls.map((call) => String(call[0]));
			clearDeprecationWarningsForTests();
			warn.mockClear();
			return { settings, shown };
		};
		const unknown = await run({
			workflows: "neverASetting",
			showUnknownTargetWarnings: "neverAnIntercomSetting",
			queueMode: "neverAQueueSetting",
		});
		const removed = await run({
			workflows: "workflows",
			showUnknownTargetWarnings: "showUnknownTargetWarnings",
			queueMode: "queueMode",
		});
		assert.deepEqual(removed, {
			...unknown,
			settings: unknown.settings
				.replaceAll("neverASetting", "workflows")
				.replaceAll("neverAnIntercomSetting", "showUnknownTargetWarnings")
				.replaceAll("neverAQueueSetting", "queueMode"),
		});
		assert.deepEqual(removed.shown, []);
	});

	it("registers one exit handler that prints what no sink showed", async () => {
		vi.resetModules();
		const fresh = await import("../src/utils/deprecation.js");
		const before = process.listenerCount("exit");
		fresh.deferDeprecationWarnings();
		fresh.warnDeprecation("held for a UI", { forUi: true });
		const added = process.listeners("exit").slice(before);
		try {
			assert.equal(added.length, 1);
			fresh.finishDeprecationWarningsAtExit();
			const printed = warn.mock.calls.map((call) => String(call[0]));
			assert.equal(printed.length, 1);
			assert.match(printed[0]!, /Deprecation warning: held for a UI/);
		} finally {
			for (const listener of added) process.removeListener("exit", listener);
			fresh.clearDeprecationWarningsForTests();
		}
	});
});
