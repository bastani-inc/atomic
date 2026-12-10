// NEVER convert to top-level imports - breaks browser/Vite builds
let _existsSync: typeof import("node:fs").existsSync | null = null;
let _access: typeof import("node:fs").promises.access | null = null;
let _homedir: typeof import("node:os").homedir | null = null;
let _join: typeof import("node:path").join | null = null;

type DynamicImport = (specifier: string) => Promise<unknown>;

const dynamicImport: DynamicImport = (specifier) => import(specifier);
const NODE_FS_SPECIFIER = "node:" + "fs";
const NODE_OS_SPECIFIER = "node:" + "os";
const NODE_PATH_SPECIFIER = "node:" + "path";

let nodeModulesLoaded: Promise<void> | undefined;

// Eagerly load in Node.js/Bun environment only
if (typeof process !== "undefined" && (process.versions?.node || process.versions?.bun)) {
	const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
	if (typeof getBuiltin === "function") {
		const fsModule = getBuiltin.call(process, NODE_FS_SPECIFIER) as typeof import("node:fs") | undefined;
		const osModule = getBuiltin.call(process, NODE_OS_SPECIFIER) as typeof import("node:os") | undefined;
		const pathModule = getBuiltin.call(process, NODE_PATH_SPECIFIER) as typeof import("node:path") | undefined;
		if (fsModule) {
			_existsSync = fsModule.existsSync;
			_access = fsModule.promises.access;
		}
		if (osModule) _homedir = osModule.homedir;
		if (pathModule) _join = pathModule.join;
	}
	if (!_existsSync || !_access || !_homedir || !_join) {
		nodeModulesLoaded = Promise.all([
			dynamicImport(NODE_FS_SPECIFIER).then((m) => {
				const fsModule = m as typeof import("node:fs");
				_existsSync = fsModule.existsSync;
				_access = fsModule.promises.access;
			}),
			dynamicImport(NODE_OS_SPECIFIER).then((m) => {
				_homedir = (m as typeof import("node:os")).homedir;
			}),
			dynamicImport(NODE_PATH_SPECIFIER).then((m) => {
				_join = (m as typeof import("node:path")).join;
			}),
		]).then(() => undefined);
	}
}

import { normalizeProviderId } from "./provider-id.ts";
import type { KnownProvider, ProviderEnv } from "./types.ts";
import { getProviderEnvValue } from "./utils/provider-env.ts";

export const ANTHROPIC_AUTH_TOKEN_ENV = "ANTHROPIC_AUTH_TOKEN";
export const ANTHROPIC_OAUTH_TOKEN_ENV = "ANTHROPIC_OAUTH_TOKEN";
export const ANTHROPIC_API_KEY_ENV = "ANTHROPIC_API_KEY";
export const ANTHROPIC_FEDERATION_RULE_ID_ENV = "ANTHROPIC_FEDERATION_RULE_ID";
export const ANTHROPIC_ORGANIZATION_ID_ENV = "ANTHROPIC_ORGANIZATION_ID";
export const ANTHROPIC_SERVICE_ACCOUNT_ID_ENV = "ANTHROPIC_SERVICE_ACCOUNT_ID";
export const ANTHROPIC_IDENTITY_TOKEN_FILE_ENV = "ANTHROPIC_IDENTITY_TOKEN_FILE";
export const ANTHROPIC_WORKSPACE_ID_ENV = "ANTHROPIC_WORKSPACE_ID";

let cachedVertexAdcCredentialsExists: boolean | null = null;

function defaultAdcCredentialsPath(): string | undefined {
	return _homedir && _join
		? _join(_homedir(), ".config", "gcloud", "application_default_credentials.json")
		: undefined;
}

function fileExistsAsync(path: string | undefined): Promise<boolean> {
	if (!path || !_access) return Promise.resolve(false);
	return _access(path).then(
		() => true,
		() => false,
	);
}

function hasVertexAdcCredentials(env?: ProviderEnv): boolean {
	const explicitCredentialsPath = env?.GOOGLE_APPLICATION_CREDENTIALS;
	if (explicitCredentialsPath) {
		return _existsSync ? _existsSync(explicitCredentialsPath) : false;
	}

	if (cachedVertexAdcCredentialsExists === null) {
		// If node modules haven't loaded yet (async import race at startup),
		// return false WITHOUT caching so the next call retries once they're ready.
		// Only cache false permanently in a browser environment where fs is never available.
		if (!_existsSync || !_homedir || !_join) {
			const isNode = typeof process !== "undefined" && (process.versions?.node || process.versions?.bun);
			if (!isNode) {
				// Definitively in a browser — safe to cache false permanently
				cachedVertexAdcCredentialsExists = false;
			}
			return false;
		}

		const gacPath = getProviderEnvValue("GOOGLE_APPLICATION_CREDENTIALS", env);
		if (gacPath) {
			cachedVertexAdcCredentialsExists = _existsSync(gacPath);
		} else {
			cachedVertexAdcCredentialsExists = _existsSync(
				_join(_homedir(), ".config", "gcloud", "application_default_credentials.json"),
			);
		}
	}
	return cachedVertexAdcCredentialsExists;
}

async function hasVertexAdcCredentialsAsync(env?: ProviderEnv): Promise<boolean> {
	if (nodeModulesLoaded) await nodeModulesLoaded;
	const explicitCredentialsPath = env?.GOOGLE_APPLICATION_CREDENTIALS;
	if (explicitCredentialsPath) {
		return fileExistsAsync(explicitCredentialsPath);
	}
	if (cachedVertexAdcCredentialsExists === null) {
		if (!_access || !_homedir || !_join) {
			const isNode = typeof process !== "undefined" && (process.versions?.node || process.versions?.bun);
			if (!isNode) {
				cachedVertexAdcCredentialsExists = false;
			}
			return false;
		}
		const path = getProviderEnvValue("GOOGLE_APPLICATION_CREDENTIALS", env) ?? defaultAdcCredentialsPath();
		cachedVertexAdcCredentialsExists = await fileExistsAsync(path);
	}
	return cachedVertexAdcCredentialsExists;
}

const apiKeyEnvMap: Record<string, string | readonly string[]> = {
	"ant-ling": "ANT_LING_API_KEY",
	"qwen-token-plan": ["QWEN_TOKEN_PLAN_TEAM_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
	"qwen-token-plan-cn": ["QWEN_TOKEN_PLAN_TEAM_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
	"qwen-token-plan-individual": ["QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
	"qwen-token-plan-individual-cn": ["QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
	openai: "OPENAI_API_KEY",
	"openai-api": "OPENAI_API_KEY",
	"anthropic-api": ANTHROPIC_API_KEY_ENV,
	"openai-decisions": "OPENAI_API_KEY",
	"openai-images": "OPENAI_API_KEY",
	azure: "AZURE_OPENAI_API_KEY",
	nvidia: "NVIDIA_API_KEY",
	deepseek: "DEEPSEEK_API_KEY",
	google: "GEMINI_API_KEY",
	"google-decisions": ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
	"google-images": ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
	"google-vertex": "GOOGLE_CLOUD_API_KEY",
	groq: "GROQ_API_KEY",
	cerebras: "CEREBRAS_API_KEY",
	xai: "XAI_API_KEY",
	typesafe: "TYPESAFE_API_KEY",
	morph: "MORPH_API_KEY",
	openrouter: "OPENROUTER_API_KEY",
	"vercel-ai-gateway": "AI_GATEWAY_API_KEY",
	zai: "ZAI_API_KEY",
	"zai-coding-cn": "ZAI_CODING_CN_API_KEY",
	mistral: "MISTRAL_API_KEY",
	minimax: "MINIMAX_API_KEY",
	"minimax-cn": "MINIMAX_CN_API_KEY",
	moonshotai: "MOONSHOT_API_KEY",
	"moonshotai-cn": "MOONSHOT_API_KEY",
	huggingface: "HF_TOKEN",
	fireworks: "FIREWORKS_API_KEY",
	together: "TOGETHER_API_KEY",
	baseten: "BASETEN_API_KEY",
	opencode: "OPENCODE_API_KEY",
	"opencode-go": "OPENCODE_API_KEY",
	"kimi-coding": "KIMI_API_KEY",
	meta: "META_API_KEY",
	"cloudflare-workers-ai": "CLOUDFLARE_API_KEY",
	"cloudflare-ai-gateway": "CLOUDFLARE_API_KEY",
	xiaomi: "XIAOMI_API_KEY",
	"xiaomi-token-plan-cn": "XIAOMI_TOKEN_PLAN_CN_API_KEY",
	"xiaomi-token-plan-ams": "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
	"xiaomi-token-plan-sgp": "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
};

/**
 * Gets the environment variables a built-in provider reads an API key from, in the order it reads them.
 *
 * Returns `undefined` for an unknown provider ID and for a provider that reads no API key variable, such as one that
 * signs in only with an account or uses only ambient cloud credentials (Amazon Bedrock). A provider that also accepts
 * ambient credentials returns only its API key variables: Google Vertex AI returns `["GOOGLE_CLOUD_API_KEY"]` and
 * leaves out Application Default Credentials. The result names variables only; it never reads their values, and each
 * call returns a new array.
 *
 * @param provider The provider ID, for example `"openai"`.
 * @returns The variable names, for example `["OPENAI_API_KEY"]`, or `undefined`.
 *
 * @example
 * ```ts
 * import { getApiKeyEnvVars } from "@bastani/atomic-ai";
 *
 * getApiKeyEnvVars("openai"); // ["OPENAI_API_KEY"]
 * ```
 */
export function getApiKeyEnvVars(provider: string): readonly string[] | undefined {
	if (provider === "github-copilot") return ["COPILOT_GITHUB_TOKEN"];
	if (provider === "anthropic") {
		return [ANTHROPIC_AUTH_TOKEN_ENV, ANTHROPIC_OAUTH_TOKEN_ENV, ANTHROPIC_API_KEY_ENV];
	}
	const id = normalizeProviderId(provider);
	if (!Object.hasOwn(apiKeyEnvMap, id)) return undefined;
	const envVars = apiKeyEnvMap[id];
	return typeof envVars === "string" ? [envVars] : [...envVars];
}

/** Boolean-only privacy check; never resolves ambient SDK credentials or performs auth work. */
export function containsKnownEnvCredential(serialized: string, env?: ProviderEnv): boolean {
	const names = [
		...Object.values(apiKeyEnvMap).flat(),
		ANTHROPIC_AUTH_TOKEN_ENV,
		ANTHROPIC_OAUTH_TOKEN_ENV,
		ANTHROPIC_API_KEY_ENV,
		"COPILOT_GITHUB_TOKEN",
		"TYPESAFE_API_KEY",
		"AWS_ACCESS_KEY_ID",
		"AWS_SECRET_ACCESS_KEY",
		"AWS_SESSION_TOKEN",
		"AWS_BEARER_TOKEN_BEDROCK",
	];
	return names.some((name) => {
		const value = getProviderEnvValue(name, env);
		return !!value?.trim() && serialized.includes(JSON.stringify(value.trim()).slice(1, -1));
	});
}

/**
 * Find configured environment variables that can provide an API key for a provider.
 *
 * This only reports actual API key variables. It intentionally excludes ambient
 * credential sources such as AWS profiles, AWS IAM credentials, and Google
 * Application Default Credentials.
 */
export function findEnvKeys(provider: KnownProvider, env?: ProviderEnv): string[] | undefined;
export function findEnvKeys(provider: string, env?: ProviderEnv): string[] | undefined;
export function findEnvKeys(provider: string, env?: ProviderEnv): string[] | undefined {
	const envVars = getApiKeyEnvVars(provider);
	if (!envVars) return undefined;

	const found = envVars.filter((envVar) => !!getProviderEnvValue(envVar, env));
	return found.length > 0 ? found : undefined;
}

export function getDirectEnvApiKey(provider: string, env?: ProviderEnv): string | undefined {
	const envKeys = findEnvKeys(provider, env);
	if (!envKeys?.[0]) return undefined;
	const apiKeyEnv = provider === "anthropic" ? envKeys.find((key) => key !== ANTHROPIC_AUTH_TOKEN_ENV) : envKeys[0];
	return apiKeyEnv ? getProviderEnvValue(apiKeyEnv, env) : undefined;
}

function hasVertexProjectAndLocation(env?: ProviderEnv): boolean {
	const hasProject = !!(
		getProviderEnvValue("GOOGLE_CLOUD_PROJECT", env) || getProviderEnvValue("GCLOUD_PROJECT", env)
	);
	const hasLocation = !!getProviderEnvValue("GOOGLE_CLOUD_LOCATION", env);
	return hasProject && hasLocation;
}

function hasBedrockAmbientAuth(env?: ProviderEnv): boolean {
	return !!(
		getProviderEnvValue("AWS_PROFILE", env) ||
		(getProviderEnvValue("AWS_ACCESS_KEY_ID", env) && getProviderEnvValue("AWS_SECRET_ACCESS_KEY", env)) ||
		getProviderEnvValue("AWS_BEARER_TOKEN_BEDROCK", env) ||
		getProviderEnvValue("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", env) ||
		getProviderEnvValue("AWS_CONTAINER_CREDENTIALS_FULL_URI", env) ||
		getProviderEnvValue("AWS_WEB_IDENTITY_TOKEN_FILE", env)
	);
}

/**
 * Get API key for provider from known environment variables, e.g. OPENAI_API_KEY.
 *
 * Will not return API keys for providers that require OAuth tokens.
 */
export function getEnvApiKey(provider: KnownProvider, env?: ProviderEnv): string | undefined;
export function getEnvApiKey(provider: string, env?: ProviderEnv): string | undefined;
export function getEnvApiKey(provider: string, env?: ProviderEnv): string | undefined {
	const directKey = getDirectEnvApiKey(provider, env);
	if (directKey) return directKey;

	// Vertex AI supports either an explicit API key or Application Default Credentials.
	// Auth is configured via `gcloud auth application-default login`.
	if (provider === "google-vertex") {
		if (hasVertexAdcCredentials(env) && hasVertexProjectAndLocation(env)) {
			return "<authenticated>";
		}
	}

	if (provider === "amazon-bedrock" && hasBedrockAmbientAuth(env)) {
		return "<authenticated>";
	}

	return undefined;
}

export function getEnvApiKeyAsync(provider: KnownProvider, env?: ProviderEnv): Promise<string | undefined>;
export function getEnvApiKeyAsync(provider: string, env?: ProviderEnv): Promise<string | undefined>;
export async function getEnvApiKeyAsync(provider: string, env?: ProviderEnv): Promise<string | undefined> {
	const directKey = getDirectEnvApiKey(provider, env);
	if (directKey) return directKey;

	if (provider === "google-vertex") {
		if (hasVertexProjectAndLocation(env) && (await hasVertexAdcCredentialsAsync(env))) {
			return "<authenticated>";
		}
	}

	if (provider === "amazon-bedrock" && hasBedrockAmbientAuth(env)) {
		return "<authenticated>";
	}

	return undefined;
}
