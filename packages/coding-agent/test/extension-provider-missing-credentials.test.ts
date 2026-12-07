import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@bastani/atomic-agent-core";
import type { Api, Model } from "@bastani/atomic-ai";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { removeTempDirectory } from "../../../test/helpers/runtime.js";
import { AgentSession } from "../src/core/agent-session.js";
import { formatNoApiKeyFoundMessage } from "../src/core/auth-guidance.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { formatNoUsableModelMessage } from "../src/core/model-credential-filter.js";
import { ModelRuntime } from "../src/core/model-runtime.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createTestResourceLoader } from "./utilities.js";

const BUILTIN = "groq";
const EXTENSION = "corp-key";

async function rejection(operation: () => Promise<unknown>): Promise<string> {
	try {
		await operation();
	} catch (error) {
		assert.ok(error instanceof Error);
		return error.message;
	}
	return "resolved";
}

describe("an extension provider without credentials gets the built-in missing-key guidance", () => {
	let dir: string;
	const sessions: AgentSession[] = [];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "extension-missing-credentials-"));
		vi.stubEnv("GROQ_API_KEY", "");
		vi.stubEnv("CORP_KEY_API_KEY", "");
	});

	afterEach(async () => {
		// A turn longer than 250 ms starts a shell that reads the user's startup files, working in this folder, and
		// Windows refuses to remove a folder a running process works in. dispose() stops that shell.
		await Promise.all(sessions.splice(0).map((session) => session.dispose()));
		vi.unstubAllEnvs();
		removeTempDirectory(dir);
	});

	function sessionFor(runtime: ModelRuntime, model: Model<Api>): AgentSession {
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => undefined,
				initialState: { model, systemPrompt: "Test", tools: [] },
				streamFn: () => {
					throw new Error("no request may be sent without credentials");
				},
			}),
			sessionManager: SessionManager.inMemory(),
			settingsManager: SettingsManager.create(dir, dir),
			cwd: dir,
			modelRuntime: runtime,
			resourceLoader: createTestResourceLoader(),
		});
		sessions.push(session);
		return session;
	}

	test("selecting, prompting, and preparing a request report No API key found for both", async () => {
		const runtime = await ModelRuntime.create({ credentials: AuthStorage.inMemory(), modelsPath: null });
		const template = runtime.getModels(BUILTIN)[0];
		assert.ok(template);
		runtime.registerProvider(EXTENSION, {
			baseUrl: "https://corp.example.test/v1",
			api: template.api,
			apiKey: "$CORP_KEY_API_KEY",
			models: [{ ...template, id: "corp-model", name: "Corp Model" }],
		});
		await runtime.getAvailable();

		const observed = [];
		for (const provider of [BUILTIN, EXTENSION]) {
			const model = runtime.getModels(provider)[0];
			assert.ok(model);
			const session = sessionFor(runtime, model);
			observed.push({
				provider,
				select: await rejection(() => session.setModel(model)),
				prompt: await rejection(() => session.prompt("hello")),
				request: await rejection(() => session._getRequiredRequestAuth(model)),
				requestAuth: await runtime.getRequestAuth(model),
			});
		}

		assert.deepEqual(
			observed,
			[BUILTIN, EXTENSION].map((provider) => ({
				provider,
				select: `No API key for ${provider}/${runtime.getModels(provider)[0]?.id}`,
				prompt: formatNoUsableModelMessage([
					{
						model: `${provider}/${runtime.getModels(provider)[0]?.id}`,
						provider,
						reason: "no-credentials",
					},
				]),
				request: formatNoApiKeyFoundMessage(provider),
				requestAuth: undefined,
			})),
		);
	});
});
