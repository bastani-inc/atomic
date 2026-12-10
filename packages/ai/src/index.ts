export type { Static, TSchema } from "typebox";
export { Type } from "typebox";

// Core only, side-effect free: no generated catalogs, no provider factories,
// no api-registry, no OAuth implementations, no compat. Provider factories
// live under "@bastani/atomic-ai/providers/*", API implementations under
// "@bastani/atomic-ai/api/*", the old global API under
// "@bastani/atomic-ai/compat".
export type { AnthropicEffort, AnthropicOptions, AnthropicThinkingDisplay } from "./api/anthropic-messages.ts";
export type { AzureOpenAIResponsesOptions } from "./api/azure-openai-responses.ts";
export type { BedrockOptions, BedrockThinkingDisplay } from "./api/bedrock-converse-stream.ts";
export type { GoogleOptions } from "./api/google-generative-ai.ts";
export type { GoogleImagesOptions, GoogleImagesOutputFormat } from "./api/google-images-options.ts";
export type { GoogleApiThinkingLevel, ResolvedGoogleThinkingLevel } from "./api/google-shared.ts";
export type { GoogleVertexOptions } from "./api/google-vertex.ts";
export * from "./api/lazy.ts";
export type { MistralOptions } from "./api/mistral-conversations.ts";
export type { OpenAICodexResponsesOptions, OpenAICodexWebSocketDebugStats } from "./api/openai-codex-responses.ts";
export type { OpenAICompletionsOptions } from "./api/openai-completions.ts";
export {
	DEFAULT_SVG_AUTHOR_MODEL,
	OPENAI_IMAGES_LIMITS,
	type OpenAIImagesOptions,
	type OpenAIImagesOutputFormat,
	type OpenAIImagesSvgOptions,
} from "./api/openai-images-options.ts";
export type { OpenAIResponsesOptions } from "./api/openai-responses.ts";
export type { PiMessagesEvent, PiMessagesOptions, PiMessagesRewriteImpact } from "./api/pi-messages.ts";
export { DEFAULT_THINKING_BUDGETS, fittedThinkingBudget, thinkingBudgetForLevel } from "./api/simple-options.ts";
export * from "./auth/context.ts";
export * from "./auth/credential-store.ts";
export * from "./auth/helpers.ts";
export {
	isOAuthRefreshRejectedError,
	isPermanentRefreshRejection,
	type OAuthErrorDetail,
	OAuthRefreshRejectedError,
	type OAuthRefreshRejection,
	parseOAuthErrorBody,
} from "./auth/oauth-refresh-errors.ts";
export * from "./auth/types.ts";
export * from "./cache-warming.ts";
export type {
	OAuthAuthInfo,
	OAuthDeviceCodeInfo,
	OAuthLoginCallbacks,
	OAuthPrompt,
	OAuthSelectOption,
	OAuthSelectPrompt,
} from "./compat/extension-oauth-types.ts";
export * from "./decision-models.ts";
export { containsKnownEnvCredential, getApiKeyEnvVars } from "./env-api-keys.ts";
export * from "./image-generation-error.ts";
export * from "./models.ts";
export * from "./models-store.ts";
export { normalizeProviderId } from "./provider-id.ts";
export * from "./providers/faux.ts";
export * from "./providers/github-copilot-capabilities.ts";
export * from "./providers/github-copilot-errors.ts";
export * from "./providers/github-copilot-stop-reason.ts";
export * from "./providers/github-copilot-stream-attempt.ts";
export * from "./session-resources.ts";
export * from "./types.ts";
export * from "./utils/diagnostics.ts";
export * from "./utils/event-stream.ts";
export { AssistantMessageEventStream } from "./utils/event-stream.ts";
export * from "./utils/identity.ts";
export { toInlineImage } from "./utils/inline-images.ts";
export * from "./utils/json-parse.ts";
export * from "./utils/overflow.ts";
export * from "./utils/retry.ts";
export * from "./utils/stream-deadline.ts";
export * from "./utils/streaming-json.ts";
export { contentText, getSystemMessageText, renderSystemMessageUpdate } from "./utils/text.ts";
export * from "./utils/tls-certificate.ts";
export * from "./utils/transcript.ts";
export * from "./utils/typebox-helpers.ts";
export { uuidv7 } from "./utils/uuid.ts";
export * from "./utils/validation.ts";
export { PI_AI_VERSION } from "./utils/version.ts";
