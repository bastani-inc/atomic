import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerFauxProvider } from "@bastani/atomic-ai/compat";
import type { Terminal } from "@bastani/atomic-tui";
import { afterEach, beforeAll, test, vi } from "vitest";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../src/core/agent-session-runtime.js";
import { createUnstartedAgentSessionFromServices } from "../src/core/agent-session-services.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRuntime } from "../src/core/model-runtime.js";
import { SessionManager } from "../src/core/session-manager.js";
import { InteractiveMode } from "../src/index.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { normalizeRenderedOutput } from "./interactive-mode-status-helpers.js";

const INTERACTIVE_HOST_TIMEOUT_MS = 90_000;
const NO_BUILTINS = { subagents: false, mcp: false, "web-access": false, intercom: false } as const;

class FakeTerminal implements Terminal {
	columns = 160;
	rows = 40;
	kittyProtocolActive = true;
	start(): void {}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(): void {}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
}

const cleanup: Array<() => Promise<void>> = [];

beforeAll(() => initTheme("dark"));

afterEach(async () => {
	while (cleanup.length > 0) await cleanup.pop()?.();
	vi.unstubAllEnvs();
});

/** The in-process interactive host over a session, as the CLI builds it, with snapshots turned on in the environment. */
async function createMode() {
	vi.stubEnv("ATOMIC_SNAPSHOTS", "1");
	const cwd = mkdtempSync(join(tmpdir(), "atomic-open-notice-cwd-"));
	// Snapshots are only for a git worktree.
	execFileSync("git", ["init", "-q", cwd]);
	const agentDir = mkdtempSync(join(tmpdir(), "atomic-open-notice-agent-"));
	const faux = registerFauxProvider();
	const model = faux.getModel();
	const authStorage = AuthStorage.inMemory({ [model.provider]: { type: "api_key", key: "faux-key" } });
	const modelRuntime = await ModelRuntime.create({ credentials: authStorage, modelsPath: null });
	modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
	const createRuntime: CreateAgentSessionRuntimeFactory = async (runtimeOptions) => {
		const services = await createAgentSessionServices({
			cwd: runtimeOptions.cwd,
			agentDir: runtimeOptions.agentDir,
			modelRuntime,
			resourceLoaderOptions: {
				cwd: runtimeOptions.cwd,
				agentDir: runtimeOptions.agentDir,
				builtinPackagePaths: [],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			},
		});
		const created = await createUnstartedAgentSessionFromServices({
			services,
			sessionManager: runtimeOptions.sessionManager,
			sessionStartEvent: runtimeOptions.sessionStartEvent,
			model,
			builtins: NO_BUILTINS,
		});
		return { ...created, services, diagnostics: services.diagnostics };
	};
	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd,
		agentDir,
		sessionManager: SessionManager.inMemory(cwd),
	});
	const mode = new InteractiveMode(runtime, { terminal: new FakeTerminal() });
	cleanup.push(async () => {
		mode.stop();
		await runtime.dispose();
		faux.unregister();
		rmSync(cwd, { recursive: true, force: true });
		rmSync(agentDir, { recursive: true, force: true });
	});
	return mode;
}

function occurrences(text: string, part: string): number {
	return text.split(part).length - 1;
}

test(
	"the in-process interactive host shows, once, why the session's worktree snapshots aren't being saved",
	async () => {
		const mode = await createMode();
		await mode.init();
		const chat = normalizeRenderedOutput(mode.chatContainer);
		assert.equal(occurrences(chat, "but no snapshot storage is set"), 1, chat);
	},
	INTERACTIVE_HOST_TIMEOUT_MS,
);
