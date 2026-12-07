import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it, vi } from "vitest";
import type { EventSource } from "../src/core/event-subscriptions/types.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { clearDeprecationWarningsForTests, setDeprecationWarningSink } from "../src/utils/deprecation.js";

/** A file mode that keeps a file from being read does not, for root. */
const unreadableIt = it.skipIf(process.platform === "win32" || process.getuid?.() === 0);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
	clearDeprecationWarningsForTests();
	vi.restoreAllMocks();
});

/** A trusted project whose `AGENTS.md` cannot be read, and what Atomic shows the person about it. */
async function unreadableProject(): Promise<{
	projectDir: string;
	agentDir: string;
	agentsFile: string;
	shown: string[];
}> {
	const root = await mkdtemp(join(tmpdir(), "atomic-unreadable-context-child-"));
	const projectDir = join(root, "project");
	const agentDir = join(root, "agent");
	const agentsFile = join(projectDir, "AGENTS.md");
	await Promise.all([mkdir(projectDir), mkdir(agentDir)]);
	await writeFile(agentsFile, "Project rules");
	await chmod(agentsFile, 0o000);
	cleanups.push(async () => {
		await chmod(agentsFile, 0o644).catch(() => {});
		await rm(root, { recursive: true, force: true });
	});
	const shown: string[] = [];
	const restore = setDeprecationWarningSink((message) => shown.push(message));
	cleanups.push(restore);
	vi.spyOn(console, "warn").mockImplementation((...args) => shown.push(args.join(" ")));
	vi.spyOn(console, "error").mockImplementation((...args) => shown.push(args.join(" ")));
	return { projectDir, agentDir, agentsFile, shown };
}

unreadableIt(
	"a loader built from the snapshot of one that lists unreadable context files does not warn about them either (#6977)",
	async () => {
		const { projectDir, agentDir, agentsFile, shown } = await unreadableProject();
		const settingsManager = await SettingsManager.createAsync(projectDir, agentDir, { projectTrusted: true });
		const options = {
			cwd: projectDir,
			agentDir,
			settingsManager,
			builtinPackagePaths: [],
			noExtensions: true,
			noBuiltinExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
		};
		const parent = new DefaultResourceLoader({ ...options, reportUnreadableContextFiles: false });
		await parent.reload();
		const child = new DefaultResourceLoader({
			...options,
			resourceLoaderInheritanceSnapshot: parent.getInheritanceSnapshot(),
		});
		await child.reload();
		assert.equal(child.getContextDiagnostics().length, 1);
		assert.ok(child.getContextDiagnostics()[0]?.message.startsWith(`Could not read ${agentsFile}`));
		assert.deepEqual(shown, []);
	},
);

unreadableIt(
	"an event subscription's child session of a session that lists unreadable context files does not warn about them (#6977)",
	async () => {
		const { projectDir, agentDir, shown } = await unreadableProject();
		const { session } = await createAgentSession({
			cwd: projectDir,
			agentDir,
			sessionManager: SessionManager.inMemory(projectDir),
			settingsManager: await SettingsManager.createAsync(projectDir, agentDir, { projectTrusted: true }),
			builtins: { subagents: false, mcp: false, intercom: false, "web-access": false },
			noTools: "all",
			reportUnreadableContextFiles: false,
		});
		cleanups.push(() => session.dispose());
		let childStarted = false;
		const source: EventSource = {
			id: "list",
			start: async (_signal, emit) => {
				emit({ id: "event-1" });
			},
		};
		await session.subscribe(source, async (_event, child) => {
			childStarted = true;
			// No model answers the child: what matters is the session it was created as.
			await child.task({ prompt: "Report it." }).catch(() => {});
		}).done;
		assert.ok(childStarted);
		assert.deepEqual(
			shown.filter((message) => message.includes("Could not read")),
			[],
		);
	},
);
