import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { getAncestorDirectories, loadProjectContextFilesAsync } from "../src/core/resource-loader-context-files.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { clearDeprecationWarningsForTests, setDeprecationWarningSink } from "../src/utils/deprecation.js";

describe("project context ancestor traversal", () => {
	it("terminates at a Windows drive root using dirname fixed points", () => {
		expect(getAncestorDirectories("C:\\repo\\nested", win32.dirname)).toEqual([
			"C:\\repo\\nested",
			"C:\\repo",
			"C:\\",
		]);
	});

	it("keeps agent-first and root-to-cwd context precedence when directories are read concurrently", async () => {
		const root = await mkdtemp(join(tmpdir(), "atomic-context-order-"));
		const agentDir = join(root, "agent");
		const projectDir = join(root, "project");
		const cwd = join(projectDir, "nested");
		try {
			await Promise.all([mkdir(agentDir), mkdir(cwd, { recursive: true })]);
			const expected = [
				{ path: join(agentDir, "AGENTS.md"), content: "agent" },
				{ path: join(root, "AGENTS.md"), content: "root" },
				{ path: join(projectDir, "AGENTS.override.md"), content: "project override" },
				{ path: join(cwd, "CLAUDE.md"), content: "nested" },
			];
			await Promise.all([
				...expected.map(({ path, content }) => writeFile(path, content)),
				writeFile(join(projectDir, "AGENTS.md"), "shadowed by the override"),
				writeFile(join(projectDir, "CLAUDE.md"), "also shadowed"),
			]);
			const loaded = await loadProjectContextFilesAsync({ cwd, agentDir });
			assert.deepEqual(
				loaded.filter(({ path }) => path.startsWith(root)),
				expected,
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"stays silent on untraversable directories while warning on unreadable regular context files",
		async () => {
			const root = await mkdtemp(join(tmpdir(), "atomic-context-perms-"));
			const untraversableAgentDir = join(root, "blocked-agent");
			const readableProjectDir = join(root, "project");
			const unreadableFile = join(readableProjectDir, "AGENTS.md");
			const warnings: string[] = [];
			try {
				await Promise.all([mkdir(untraversableAgentDir), mkdir(readableProjectDir)]);
				await writeFile(join(untraversableAgentDir, "AGENTS.md"), "hidden");
				await writeFile(unreadableFile, "secret");
				await chmod(untraversableAgentDir, 0o000);
				await chmod(unreadableFile, 0o000);

				await loadProjectContextFilesAsync(
					{
						cwd: readableProjectDir,
						agentDir: untraversableAgentDir,
					},
					(message) => warnings.push(message),
				);

				assert.equal(warnings.length, 1);
				assert.match(warnings[0]!, /AGENTS\.md/);
				assert.doesNotMatch(warnings[0]!, /blocked-agent/);
			} finally {
				await chmod(untraversableAgentDir, 0o755).catch(() => {});
				await chmod(unreadableFile, 0o644).catch(() => {});
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"shows an unreadable AGENTS.md once, as a warning for the chat, however often resources reload (#6977)",
		async () => {
			const root = await mkdtemp(join(tmpdir(), "atomic-context-unreadable-"));
			const agentDir = join(root, "agent");
			const projectDir = join(root, "project");
			const unreadableFile = join(projectDir, "AGENTS.md");
			const shown: Array<[string, string | undefined]> = [];
			const restore = setDeprecationWarningSink((message, { level }) => shown.push([message, level]));
			const printed = [
				vi.spyOn(console, "error").mockImplementation(() => {}),
				vi.spyOn(console, "warn").mockImplementation(() => {}),
			];
			try {
				await Promise.all([mkdir(agentDir), mkdir(projectDir)]);
				await writeFile(unreadableFile, "secret");
				await chmod(unreadableFile, 0o000);
				const settingsManager = await SettingsManager.createAsync(projectDir, agentDir, { projectTrusted: true });
				const loader = new DefaultResourceLoader({
					cwd: projectDir,
					agentDir,
					settingsManager,
					builtinPackagePaths: [],
					noExtensions: true,
					noBuiltinExtensions: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
				});
				await loader.reload();
				await loader.reload();

				assert.equal(shown.length, 1, JSON.stringify(shown));
				assert.ok(shown[0]![0].startsWith(`Could not read ${unreadableFile}: Error: EACCES`), shown[0]![0]);
				assert.equal(shown[0]![1], "warning");
				assert.deepEqual(
					printed.map((spy) => spy.mock.calls.length),
					[0, 0],
					"nothing is printed over the screen",
				);
			} finally {
				restore();
				clearDeprecationWarningsForTests();
				vi.restoreAllMocks();
				await chmod(unreadableFile, 0o644).catch(() => {});
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"keeps an unreadable AGENTS.md for the resource listing instead of warning, as of the last reload, when told to (#6977)",
		async () => {
			const root = await mkdtemp(join(tmpdir(), "atomic-context-diagnostics-"));
			const agentDir = join(root, "agent");
			const projectDir = join(root, "project");
			const unreadableFile = join(projectDir, "AGENTS.md");
			const shown: string[] = [];
			const restore = setDeprecationWarningSink((message) => shown.push(message));
			try {
				await Promise.all([mkdir(agentDir), mkdir(projectDir)]);
				await writeFile(unreadableFile, "secret");
				await chmod(unreadableFile, 0o000);
				const settingsManager = await SettingsManager.createAsync(projectDir, agentDir, { projectTrusted: true });
				const loader = new DefaultResourceLoader({
					cwd: projectDir,
					agentDir,
					settingsManager,
					builtinPackagePaths: [],
					noExtensions: true,
					noBuiltinExtensions: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					reportUnreadableContextFiles: false,
				});
				await loader.reload();
				const [diagnostic, ...rest] = loader.getContextDiagnostics();
				assert.deepEqual(rest, []);
				assert.equal(diagnostic?.type, "warning");
				assert.ok(
					diagnostic?.message.startsWith(`Could not read ${unreadableFile}: Error: EACCES`),
					diagnostic?.message,
				);

				await chmod(unreadableFile, 0o644);
				await loader.reload();
				assert.deepEqual(loader.getContextDiagnostics(), []);
				assert.deepEqual(shown, [], "no warning goes to the chat");
			} finally {
				restore();
				clearDeprecationWarningsForTests();
				await chmod(unreadableFile, 0o644).catch(() => {});
				await rm(root, { recursive: true, force: true });
			}
		},
	);
});
