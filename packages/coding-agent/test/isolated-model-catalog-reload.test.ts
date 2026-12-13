import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "vitest";
import { writeFileEnsuringDir } from "../../../test/helpers/runtime.js";
import { useTemporaryAgentDir } from "../../../test/helpers/temporary-agent-dir.js";
import { DefaultResourceLoader } from "../src/core/resource-loader.js";
import { SettingsManager } from "../src/core/settings-manager.js";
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

test("/reload reports and clears models.json errors on the isolated host without echoing key material", async () => {
	const modelsPath = join(agentDir, "errors", "models.json");
	const pair = await createPair(modelsPath);
	try {
		await pair.runtime.initializeFromEngine();
		const host = pair.runtime.session.modelRuntime;
		await writeFileEnsuringDir(modelsPath, '{"providers":{"gateway":{"apiKey":sk-canary}}}');
		await pair.runtime.session.reload();
		const error = host.getError();
		assert.ok(error);
		assert.match(error, /Failed to parse models\.json/);
		assert.doesNotMatch(error, /sk-canary/);

		await writeFileEnsuringDir(modelsPath, '{"providers":{}}');
		await pair.runtime.session.reload();
		assert.equal(host.getError(), undefined);
	} finally {
		await pair.cleanup();
	}
});
