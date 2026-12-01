/**
 * A session replacement the user asks for while interactive startup has not yet bound its first session, as a
 * `/resume <id>` typed as soon as the screen comes up (#5135): it waits for that startup, and startup no longer ends the
 * program with `SessionClosed` because the session it was about to bind was closed under it.
 */

import assert from "node:assert/strict";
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

/** A real interactive host over real sessions, which is slow on loaded Windows runners. */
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
});

/**
 * An interactive host over an unstarted session, as the CLI builds it. Each session that replaces the first one is
 * created only once `successor` lets it: until then the first session is closed and no other is published.
 */
async function createMode(successor: () => Promise<void>) {
	const cwd = mkdtempSync(join(tmpdir(), "atomic-startup-replace-cwd-"));
	const agentDir = mkdtempSync(join(tmpdir(), "atomic-startup-replace-agent-"));
	const faux = registerFauxProvider();
	const model = faux.getModel();
	const authStorage = AuthStorage.inMemory({ [model.provider]: { type: "api_key", key: "faux-key" } });
	const modelRuntime = await ModelRuntime.create({ credentials: authStorage, modelsPath: null });
	let created = 0;
	const createRuntime: CreateAgentSessionRuntimeFactory = async (runtimeOptions) => {
		if (created++ > 0) await successor();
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
		const session = await createUnstartedAgentSessionFromServices({
			services,
			sessionManager: runtimeOptions.sessionManager,
			sessionStartEvent: runtimeOptions.sessionStartEvent,
			model,
			builtins: NO_BUILTINS,
		});
		return { ...session, services, diagnostics: services.diagnostics };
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

test.each(["/new", "/resume"] as const)(
	"%s typed before startup bound its first session switches once startup is done, and startup goes on (#5135)",
	async (command) => {
		// The replacement closed the first session and is creating its successor, which waits for startup's bind.
		const replacing = Promise.withResolvers<void>();
		const bound = Promise.withResolvers<void>();
		const mode = await createMode(async () => {
			replacing.resolve();
			await bound.promise;
		});
		const first = mode.sessionManager;
		const earlier = await SessionManager.create(first.getSessionStore(), first.getCwd());
		await earlier.appendMessage({ role: "user", content: "earlier work", timestamp: Date.now() });

		// Commands that replace the session first wait for startup through this gate.
		const gate = mode.ensureDeferredStartupComplete.bind(mode);
		const gateEntered = Promise.withResolvers<void>();
		let gatePassed = false;
		vi.spyOn(mode, "ensureDeferredStartupComplete").mockImplementation(async () => {
			gateEntered.resolve();
			await gate();
			gatePassed = true;
		});
		let submitted: Promise<void> | undefined;
		const rebind = mode.rebindCurrentSession.bind(mode);
		vi.spyOn(mode, "rebindCurrentSession").mockImplementationOnce(async () => {
			// Typed once the editor takes input, before startup binds the session: the command gets every chance to
			// replace that session first. A gate that lets it through at once lets it close the session.
			submitted = Promise.resolve(
				mode.defaultEditor.onSubmit?.(command === "/new" ? "/new" : `/resume ${earlier.getSessionId()}`),
			);
			await gateEntered.promise;
			await new Promise((resolve) => setImmediate(resolve));
			if (gatePassed) await replacing.promise;
			try {
				await rebind();
			} finally {
				bound.resolve();
			}
		});
		const endOfInput = new Error("end of test input");
		vi.spyOn(mode, "getUserInput").mockRejectedValue(endOfInput);
		try {
			await assert.rejects(mode.run(), (error) => error === endOfInput, "startup reaches the input loop");
			await submitted;
			const switchedTo = mode.sessionManager.getSessionId();
			assert.notEqual(switchedTo, first.getSessionId());
			if (command === "/resume") assert.equal(switchedTo, earlier.getSessionId());
		} finally {
			bound.resolve();
		}
	},
	INTERACTIVE_HOST_TIMEOUT_MS,
);
