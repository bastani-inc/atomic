import assert from "node:assert/strict";
import { join } from "node:path";
import { test, vi } from "vitest";
import { writeFileEnsuringDir } from "../../../test/helpers/runtime.js";
import { useTemporaryAgentDir } from "../../../test/helpers/temporary-agent-dir.js";
import { DefaultResourceLoader } from "../src/core/resource-loader.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createRpcModelCatalog } from "../src/modes/rpc/rpc-model-catalog.js";
import { createEngineHostPair } from "./helpers/in-process-engine-pair.js";

const agentDir = useTemporaryAgentDir();

async function createPair(modelsPath: string) {
	const settingsManager = SettingsManager.inMemory();
	const resourceLoader = new DefaultResourceLoader({
		cwd: agentDir,
		agentDir,
		settingsManager,
		noExtensions: true,
		noBuiltinExtensions: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();
	return createEngineHostPair({ modelsPath, settingsManager, resourceLoader });
}

test("/reload replaces the isolated host's API-key login options and status from models.json", async () => {
	const modelsPath = join(agentDir, "login", "models.json");
	const pair = await createPair(modelsPath);
	try {
		await pair.runtime.initializeFromEngine();
		const host = pair.runtime.session.modelRuntime;
		const loginName = (id: string) => host.getApiKeyLoginProviderMetadata().find((entry) => entry.id === id)?.name;
		const builtin = loginName("groq");
		assert.ok(builtin);
		await writeFileEnsuringDir(
			modelsPath,
			JSON.stringify({
				providers: {
					groq: { name: "Groq Proxy", baseUrl: "https://proxy.example.test/v1" },
					gateway: { name: "My Gateway", apiKey: "fake-key" },
				},
			}),
		);
		await pair.runtime.session.reload();
		assert.equal(loginName("gateway"), "My Gateway");
		assert.equal(loginName("groq"), "Groq Proxy");
		assert.deepEqual(host.getProviderAuthStatus("gateway"), { configured: true, source: "models_json_key" });

		await writeFileEnsuringDir(modelsPath, '{"providers":{}}');
		await pair.runtime.session.reload();
		assert.equal(loginName("gateway"), undefined);
		assert.equal(loginName("groq"), builtin);
		assert.deepEqual(host.getProviderAuthStatus("gateway"), { configured: false });
	} finally {
		await pair.cleanup();
	}
});

test("/reload includes environment auth for non-login classifier and image providers (#8185)", async () => {
	const pair = await createPair(join(agentDir, "shared-auth", "models.json"));
	try {
		await pair.runtime.initializeFromEngine();
		const host = pair.runtime.session.modelRuntime;
		vi.stubEnv("OPENAI_API_KEY", "fake-openai-key");
		vi.stubEnv("GEMINI_API_KEY", "fake-gemini-key");
		await pair.runtime.session.reload();
		for (const [provider, label] of [
			["openai-decisions", "OPENAI_API_KEY"],
			["google-decisions", "GEMINI_API_KEY"],
			["openai-images", "OPENAI_API_KEY"],
			["google-images", "GEMINI_API_KEY"],
		] as const) {
			assert.deepEqual(
				host.getProviderAuthStatus(provider),
				{ configured: true, source: "environment", label },
				provider,
			);
		}
	} finally {
		vi.unstubAllEnvs();
		await pair.cleanup();
	}
});

test("the RPC model catalog does not expose provider availability errors (#8185)", async () => {
	const pair = await createPair(join(agentDir, "availability", "models.json"));
	try {
		const engine = pair.engine.session.modelRuntime;
		const provider = engine.getProvider("groq");
		assert.ok(provider);
		engine.registerNativeProvider({
			...provider,
			auth: {
				apiKey: {
					name: "Key",
					async resolve() {
						throw new Error("Authorization: Bearer sk-availability-canary");
					},
				},
			},
		});
		await engine.whenRegistrationRefreshesSettled();
		assert.match(engine.getError() ?? "", /Availability refresh: .*sk-availability-canary/);
		assert.equal(createRpcModelCatalog(pair.engine.session).modelError, "Failed to load model catalog");
	} finally {
		await pair.cleanup();
	}
});

test("/reload reports and clears models.json errors on the isolated host without echoing key material (#8185)", async () => {
	const modelsPath = join(agentDir, "errors", "models.json");
	const pair = await createPair(modelsPath);
	try {
		await pair.runtime.initializeFromEngine();
		const host = pair.runtime.session.modelRuntime;
		await writeFileEnsuringDir(modelsPath, '{"providers":{"gateway":{"apiKey":sk-canary}}}');
		await pair.runtime.session.reload();
		assert.equal(host.getError(), "Failed to parse models.json");

		await writeFileEnsuringDir(modelsPath, '{"providers":{"gateway":{"models":[{"id":"sk-composition-canary"}]}}}');
		await pair.runtime.session.reload();
		assert.match(pair.engine.session.modelRuntime.getError() ?? "", /sk-composition-canary/);
		assert.equal(host.getError(), "Failed to load model catalog");

		await writeFileEnsuringDir(modelsPath, '{"providers":{}}');
		await pair.runtime.session.reload();
		assert.equal(host.getError(), undefined);
	} finally {
		await pair.cleanup();
	}
});
