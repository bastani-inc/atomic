import type { AgentSession } from "../../core/agent-session.js";
import type { RpcModelCatalog } from "./rpc-types.ts";

export function createRpcModelCatalog(session: Pick<AgentSession, "modelRuntime" | "scopedModels">): RpcModelCatalog {
	const runtime = session.modelRuntime;
	const error = runtime.getError?.();
	const registered = new Set(runtime.getRegisteredProviderIds());
	const apiKeyLoginProviders = runtime.getApiKeyLoginProviderMetadata();
	const oauthProviders = runtime.getOAuthProviderMetadata();
	const providers = new Set([
		...registered,
		...apiKeyLoginProviders.map(({ id }) => id),
		...oauthProviders.map(({ id }) => id),
	]);
	return {
		models: [...runtime.getAvailableSnapshot()],
		modelError: error?.startsWith("Failed to parse models.json:") ? "Failed to parse models.json" : error,
		scopedModels: [...session.scopedModels],
		compactorModels: typeof runtime.getModelsOfType === "function" ? [...runtime.getModelsOfType("compactor")] : [],
		classifierModels: typeof runtime.getModelsOfType === "function" ? [...runtime.getModelsOfType("classifier")] : [],
		customAuthProviders: apiKeyLoginProviders.filter((provider) => registered.has(provider.id)),
		apiKeyLoginProviders,
		oauthProviders,
		providerAuthStatuses: [...providers]
			.map((provider) => ({ provider, status: runtime.getProviderAuthStatus(provider, { refresh: false }) }))
			.filter(
				({ provider, status }) => status.source !== "stored" && (status.configured || registered.has(provider)),
			),
	};
}
