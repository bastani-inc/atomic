import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findEnvKeys, getApiKeyEnvVars, getEnvApiKey, getEnvApiKeyAsync } from "../src/env-api-keys.ts";

const originalCopilotGitHubToken = process.env.COPILOT_GITHUB_TOKEN;
const originalGhToken = process.env.GH_TOKEN;
const originalGitHubToken = process.env.GITHUB_TOKEN;
const originalZaiCodingCnApiKey = process.env.ZAI_CODING_CN_API_KEY;
const originalAnthropicAuthToken = process.env.ANTHROPIC_AUTH_TOKEN;
const originalAnthropicOauthToken = process.env.ANTHROPIC_OAUTH_TOKEN;
const originalAnthropicApiKey = process.env.ANTHROPIC_API_KEY;

afterEach(() => {
	if (originalCopilotGitHubToken === undefined) {
		delete process.env.COPILOT_GITHUB_TOKEN;
	} else {
		process.env.COPILOT_GITHUB_TOKEN = originalCopilotGitHubToken;
	}

	if (originalGhToken === undefined) {
		delete process.env.GH_TOKEN;
	} else {
		process.env.GH_TOKEN = originalGhToken;
	}

	if (originalGitHubToken === undefined) {
		delete process.env.GITHUB_TOKEN;
	} else {
		process.env.GITHUB_TOKEN = originalGitHubToken;
	}

	if (originalZaiCodingCnApiKey === undefined) {
		delete process.env.ZAI_CODING_CN_API_KEY;
	} else {
		process.env.ZAI_CODING_CN_API_KEY = originalZaiCodingCnApiKey;
	}

	if (originalAnthropicAuthToken === undefined) {
		delete process.env.ANTHROPIC_AUTH_TOKEN;
	} else {
		process.env.ANTHROPIC_AUTH_TOKEN = originalAnthropicAuthToken;
	}

	if (originalAnthropicOauthToken === undefined) {
		delete process.env.ANTHROPIC_OAUTH_TOKEN;
	} else {
		process.env.ANTHROPIC_OAUTH_TOKEN = originalAnthropicOauthToken;
	}

	if (originalAnthropicApiKey === undefined) {
		delete process.env.ANTHROPIC_API_KEY;
	} else {
		process.env.ANTHROPIC_API_KEY = originalAnthropicApiKey;
	}
});

describe("getApiKeyEnvVars", () => {
	it("names the variables a provider reads its API key from, in order, without reading them", () => {
		expect(getApiKeyEnvVars("openai")).toEqual(["OPENAI_API_KEY"]);
		expect(getApiKeyEnvVars("anthropic")).toEqual([
			"ANTHROPIC_AUTH_TOKEN",
			"ANTHROPIC_OAUTH_TOKEN",
			"ANTHROPIC_API_KEY",
		]);
		expect(getApiKeyEnvVars("github-copilot")).toEqual(["COPILOT_GITHUB_TOKEN"]);
		expect(getApiKeyEnvVars("no-such-provider")).toBeUndefined();
	});

	it("names only the API key variable of a provider that also accepts ambient credentials", () => {
		expect(getApiKeyEnvVars("google-vertex")).toEqual(["GOOGLE_CLOUD_API_KEY"]);
		expect(getApiKeyEnvVars("amazon-bedrock")).toBeUndefined();
	});

	it("treats an ID that only an object prototype has as an unknown provider", () => {
		for (const id of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
			expect(getApiKeyEnvVars(id)).toBeUndefined();
			expect(findEnvKeys(id, {})).toBeUndefined();
		}
	});

	it("returns an array the caller can change without changing the next lookup", () => {
		const first = getApiKeyEnvVars("qwen-token-plan") as string[];
		expect(first).toEqual(["QWEN_TOKEN_PLAN_TEAM_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"]);
		first.reverse();
		expect(getApiKeyEnvVars("qwen-token-plan")).toEqual(["QWEN_TOKEN_PLAN_TEAM_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"]);
		expect(
			findEnvKeys("qwen-token-plan", { QWEN_TOKEN_PLAN_TEAM_API_KEY: "team", QWEN_TOKEN_PLAN_API_KEY: "plan" }),
		).toEqual(["QWEN_TOKEN_PLAN_TEAM_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"]);
	});
});

describe("environment API keys", () => {
	it("does not treat generic GitHub tokens as GitHub Copilot credentials", () => {
		delete process.env.COPILOT_GITHUB_TOKEN;
		process.env.GH_TOKEN = "gh-token";
		process.env.GITHUB_TOKEN = "github-token";

		expect(findEnvKeys("github-copilot")).toBeUndefined();
		expect(getEnvApiKey("github-copilot")).toBeUndefined();
	});

	it("resolves GitHub Copilot credentials from COPILOT_GITHUB_TOKEN", () => {
		process.env.COPILOT_GITHUB_TOKEN = "copilot-token";
		process.env.GH_TOKEN = "gh-token";
		process.env.GITHUB_TOKEN = "github-token";

		expect(findEnvKeys("github-copilot")).toEqual(["COPILOT_GITHUB_TOKEN"]);
		expect(getEnvApiKey("github-copilot")).toBe("copilot-token");
	});

	it("resolves ZAI China Coding Plan credentials from ZAI_CODING_CN_API_KEY", () => {
		process.env.ZAI_CODING_CN_API_KEY = "zai-coding-cn-token";

		expect(findEnvKeys("zai-coding-cn")).toEqual(["ZAI_CODING_CN_API_KEY"]);
		expect(getEnvApiKey("zai-coding-cn")).toBe("zai-coding-cn-token");
	});

	it("reports ANTHROPIC_AUTH_TOKEN but preserves OAuth token API key lookup", () => {
		process.env.ANTHROPIC_AUTH_TOKEN = "auth-token";
		process.env.ANTHROPIC_OAUTH_TOKEN = "oauth-token";
		process.env.ANTHROPIC_API_KEY = "api-key";

		expect(findEnvKeys("anthropic")).toEqual(["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]);
		expect(getEnvApiKey("anthropic")).toBe("oauth-token");
	});

	it("does not return ANTHROPIC_AUTH_TOKEN as an API key", () => {
		process.env.ANTHROPIC_AUTH_TOKEN = "auth-token";
		delete process.env.ANTHROPIC_OAUTH_TOKEN;
		delete process.env.ANTHROPIC_API_KEY;

		expect(findEnvKeys("anthropic")).toEqual(["ANTHROPIC_AUTH_TOKEN"]);
		expect(getEnvApiKey("anthropic")).toBeUndefined();
	});

	it("preserves ANTHROPIC_OAUTH_TOKEN as an API key", () => {
		delete process.env.ANTHROPIC_AUTH_TOKEN;
		process.env.ANTHROPIC_OAUTH_TOKEN = "oauth-token";
		delete process.env.ANTHROPIC_API_KEY;

		expect(findEnvKeys("anthropic")).toEqual(["ANTHROPIC_OAUTH_TOKEN"]);
		expect(getEnvApiKey("anthropic")).toBe("oauth-token");
	});

	it("falls back to ANTHROPIC_API_KEY for API key lookup", () => {
		delete process.env.ANTHROPIC_AUTH_TOKEN;
		delete process.env.ANTHROPIC_OAUTH_TOKEN;
		process.env.ANTHROPIC_API_KEY = "api-key";

		expect(getEnvApiKey("anthropic")).toBe("api-key");
	});

	it("resolves google-vertex credentials from a passed GOOGLE_APPLICATION_CREDENTIALS file on the first call", async () => {
		const dir = mkdtempSync(join(tmpdir(), "vertex-adc-"));
		const credentialsFile = join(dir, "adc.json");
		writeFileSync(credentialsFile, "{}");
		try {
			const env = {
				GOOGLE_APPLICATION_CREDENTIALS: credentialsFile,
				GOOGLE_CLOUD_PROJECT: "vertex-project",
				GOOGLE_CLOUD_LOCATION: "us-central1",
			};
			expect(getEnvApiKey("google-vertex", env)).toBe("<authenticated>");
			expect(await getEnvApiKeyAsync("google-vertex", env)).toBe("<authenticated>");
			const missingEnv = {
				...env,
				GOOGLE_APPLICATION_CREDENTIALS: join(dir, "missing.json"),
			};
			expect(getEnvApiKey("google-vertex", missingEnv)).toBeUndefined();
			expect(await getEnvApiKeyAsync("google-vertex", missingEnv)).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
