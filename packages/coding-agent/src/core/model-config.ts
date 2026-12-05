/** Immutable, credential-blind models.json snapshot. */

import { readFile } from "node:fs/promises";
import { ProviderCompatSchema } from "@bastani/atomic-ai/providers/compat-schema";
import {
	ModelCostSchema,
	ModelInputLimitsSchema,
	ModelInputModalitySchema,
	ModelPromptCacheSchema,
	ThinkingLevelMapSchema,
} from "@bastani/atomic-ai/providers/model-schema";
import { Compile } from "@bastani/atomic-ai/utils/typebox/compile";
import type { TLocalizedValidationError } from "@bastani/atomic-ai/utils/typebox/error";
import { type Static, Type } from "@bastani/atomic-ai/utils/typebox/index";
import { stripJsonComments } from "../utils/json.ts";
import { normalizePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import { normalizeProviderKeys } from "./azure-provider-compat.js";
import { removedProviderMessage } from "./removed-providers.ts";

const SamplingParamsSchema = Type.Record(Type.String(), Type.Unknown());
const SamplingParamsByThinkingLevelSchema = Type.Object(
	{
		off: Type.Optional(SamplingParamsSchema),
		minimal: Type.Optional(SamplingParamsSchema),
		low: Type.Optional(SamplingParamsSchema),
		medium: Type.Optional(SamplingParamsSchema),
		high: Type.Optional(SamplingParamsSchema),
		xhigh: Type.Optional(SamplingParamsSchema),
		max: Type.Optional(SamplingParamsSchema),
	},
	{ description: "samplingParams per thinking level, merged over samplingParams." },
);

const SamplingParamsFieldSchema = Type.Record(Type.String(), Type.Unknown(), {
	description: "Fields merged into every request body. Applies only to OpenAI-compatible APIs.",
});
const CompactionParamsFieldSchema = Type.Record(Type.String(), Type.Unknown(), {
	description:
		"API-specific request-body parameters merged into { messages, query, model } for compactor requests. Omit to let the remote API use its own defaults. Applies only to compactor models.",
});
const EndpointPathFieldSchema = Type.String({
	description:
		'Endpoint path appended to baseUrl for compactor requests (default "/compact"). Set to "" to POST directly to baseUrl. Applies only to compactor models.',
});
const CompactorTimeoutFieldSchema = Type.Number({
	exclusiveMinimum: 0,
	description:
		"Wall-clock timeout in milliseconds for one compactor request (default 120000). Applies only to compactor models.",
});
const ModelTypeFieldSchema = Type.Union([Type.Literal("chat"), Type.Literal("compactor")], {
	default: "chat",
	description: 'Model kind: "chat" (default) or "compactor" for a dedicated remote compaction endpoint.',
});
const HeadersSchema = Type.Record(Type.String(), Type.String(), {
	description: "Request headers. Values resolve like apiKey.",
});

const ModelFieldDescriptions = {
	name: "Display name, also matched by --model patterns.",
	reasoning: "Whether the model supports thinking. Applies only to chat models.",
	contextWindow: "Context window in tokens. Applies only to chat models.",
	maxTokens:
		"Maximum output tokens. Defaults to 16384 for chat models. On compactor models it has no default: when set, compacted output longer than this many estimated tokens clears the context instead; when omitted, output has no size limit.",
	maxTokensOverride:
		"Maximum output tokens. On compactor models, compacted output longer than this many estimated tokens clears the context instead; omit it for no size limit.",
} as const;

/** Everything pi-ai defines for compatibility, plus Atomic's alias for the grammar-tool capability. */
export const ModelsJsonCompatSchema = Type.Object(
	{
		...ProviderCompatSchema.properties,
		supportsGrammarTools: Type.Optional(
			Type.Boolean({
				description: "Atomic alias for supportsOpenAIGrammarTools. The canonical field wins if both are set.",
			}),
		),
	},
	{ description: "Provider and model compatibility overrides.", additionalProperties: true },
);

const ModelDefinitionSchema = Type.Object({
	id: Type.String({ minLength: 1, description: "Model ID sent to the API." }),
	name: Type.Optional(Type.String({ minLength: 1, description: ModelFieldDescriptions.name })),
	type: Type.Optional(ModelTypeFieldSchema),
	api: Type.Optional(Type.String({ minLength: 1, description: "Overrides the provider api." })),
	baseUrl: Type.Optional(Type.String({ minLength: 1, description: "Overrides the provider baseUrl." })),
	endpointPath: Type.Optional(EndpointPathFieldSchema),
	reasoning: Type.Optional(Type.Boolean({ default: false, description: ModelFieldDescriptions.reasoning })),
	thinkingLevelMap: Type.Optional(ThinkingLevelMapSchema),
	input: Type.Optional(
		Type.Array(ModelInputModalitySchema, {
			default: ["text"],
			description: "Accepted input modalities (text, image, or PDF).",
		}),
	),
	inputLimits: Type.Optional(ModelInputLimitsSchema),
	cost: Type.Optional(ModelCostSchema),
	promptCache: Type.Optional(ModelPromptCacheSchema),
	contextWindow: Type.Optional(
		Type.Number({ exclusiveMinimum: 0, default: 128000, description: ModelFieldDescriptions.contextWindow }),
	),
	maxTokens: Type.Optional(
		Type.Number({ exclusiveMinimum: 0, default: 16384, description: ModelFieldDescriptions.maxTokens }),
	),
	timeoutMs: Type.Optional(CompactorTimeoutFieldSchema),
	samplingParams: Type.Optional(SamplingParamsFieldSchema),
	samplingParamsByThinkingLevel: Type.Optional(SamplingParamsByThinkingLevelSchema),
	compactionParams: Type.Optional(CompactionParamsFieldSchema),
	headers: Type.Optional(HeadersSchema),
	compat: Type.Optional(ModelsJsonCompatSchema),
});

const ModelOverrideSchema = Type.Object({
	name: Type.Optional(Type.String({ minLength: 1, description: ModelFieldDescriptions.name })),
	baseUrl: Type.Optional(Type.String({ minLength: 1, description: "Overrides the model baseUrl." })),
	endpointPath: Type.Optional(EndpointPathFieldSchema),
	reasoning: Type.Optional(Type.Boolean({ description: ModelFieldDescriptions.reasoning })),
	thinkingLevelMap: Type.Optional(ThinkingLevelMapSchema),
	input: Type.Optional(
		Type.Array(ModelInputModalitySchema, {
			description: "Accepted input modalities (text, image, or PDF).",
		}),
	),
	inputLimits: Type.Optional(ModelInputLimitsSchema),
	cost: Type.Optional(
		Type.Partial(ModelCostSchema, {
			description: "Per-field overrides for token pricing in USD per million tokens and pricing tiers.",
		}),
	),
	promptCache: Type.Optional(ModelPromptCacheSchema),
	contextWindow: Type.Optional(
		Type.Number({ exclusiveMinimum: 0, description: ModelFieldDescriptions.contextWindow }),
	),
	maxTokens: Type.Optional(
		Type.Number({ exclusiveMinimum: 0, description: ModelFieldDescriptions.maxTokensOverride }),
	),
	timeoutMs: Type.Optional(CompactorTimeoutFieldSchema),
	samplingParams: Type.Optional(SamplingParamsFieldSchema),
	samplingParamsByThinkingLevel: Type.Optional(SamplingParamsByThinkingLevelSchema),
	compactionParams: Type.Optional(CompactionParamsFieldSchema),
	headers: Type.Optional(HeadersSchema),
	compat: Type.Optional(ModelsJsonCompatSchema),
});

const ProviderConfigSchema = Type.Object({
	name: Type.Optional(Type.String({ minLength: 1, description: "Display name." })),
	baseUrl: Type.Optional(
		Type.String({ minLength: 1, description: "API base URL. Also applies to the provider's built-in models." }),
	),
	apiKey: Type.Optional(
		Type.String({
			minLength: 1,
			description: 'Literal key, "$NAME" environment interpolation, or "!command" output.',
		}),
	),
	api: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				'API for the provider\'s models, such as "openai-completions", "openai-responses", "anthropic-messages", or "google-generative-ai".',
		}),
	),
	headers: Type.Optional(HeadersSchema),
	compat: Type.Optional(ModelsJsonCompatSchema),
	authHeader: Type.Optional(
		Type.Boolean({ default: false, description: "Whether to send the resolved API key as Authorization: Bearer." }),
	),
	models: Type.Optional(
		Type.Array(ModelDefinitionSchema, {
			description: "Custom or replacement model definitions for this provider.",
		}),
	),
	modelOverrides: Type.Optional(
		Type.Record(Type.String(), ModelOverrideSchema, {
			description: "Per-model field overrides keyed by built-in or extension model ID.",
		}),
	),
});

export const ModelsConfigSchema = Type.Object({
	$schema: Type.Optional(Type.String()),
	providers: Type.Record(Type.String(), ProviderConfigSchema),
});

export const ModelsJsonSchemas = {
	provider: ProviderConfigSchema,
	model: ModelDefinitionSchema,
	modelOverride: ModelOverrideSchema,
};

let modelsConfigValidator: ReturnType<typeof Compile<typeof ModelsConfigSchema>> | undefined;
/** The models.json validator, compiled when a models.json is first read rather than whenever this module loads. */
function validateModelsConfig() {
	modelsConfigValidator ??= Compile(ModelsConfigSchema);
	return modelsConfigValidator;
}

export type ModelsJsonModel = Static<typeof ModelDefinitionSchema>;
export type ModelsJsonModelOverride = Static<typeof ModelOverrideSchema>;
export type ModelsJsonProvider = Static<typeof ProviderConfigSchema>;

function formatValidationPath(error: TLocalizedValidationError): string {
	if (error.keyword === "required") {
		const requiredProperties = (error.params as { requiredProperties?: string[] }).requiredProperties;
		const requiredProperty = requiredProperties?.[0];
		if (requiredProperty) {
			const basePath = error.instancePath.replace(/^\//, "").replace(/\//g, ".");
			return basePath ? `${basePath}.${requiredProperty}` : requiredProperty;
		}
	}
	const path = error.instancePath.replace(/^\//, "").replace(/\//g, ".");
	return path || "root";
}

function deepFreeze<T>(value: T): T {
	if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
	for (const child of Object.values(value)) deepFreeze(child);
	return Object.freeze(value);
}

/** The error for a models.json that configures a removed provider: by its id, or through `"oauth": "radius"`. */
function removedProvidersIn(parsed: unknown): string | undefined {
	if (typeof parsed !== "object" || parsed === null || !("providers" in parsed)) return undefined;
	const providers = parsed.providers;
	if (typeof providers !== "object" || providers === null) return undefined;
	for (const [providerId, provider] of Object.entries(providers)) {
		const oauth =
			typeof provider === "object" && provider !== null && "oauth" in provider ? provider.oauth : undefined;
		const message =
			removedProviderMessage(providerId, `models.json "providers.${providerId}"`) ??
			(typeof oauth === "string"
				? removedProviderMessage(oauth, `models.json "providers.${providerId}.oauth"`)
				: undefined);
		if (message) return message;
	}
	return undefined;
}

/** One immutable load of models.json. */
export class ModelConfig {
	private readonly providers: ReadonlyMap<string, ModelsJsonProvider>;
	private readonly error: string | undefined;

	private constructor(providers: ReadonlyMap<string, ModelsJsonProvider>, error?: string) {
		this.providers = providers;
		this.error = error;
	}

	static async load(modelsJsonPath: string | undefined): Promise<ModelConfig> {
		if (!modelsJsonPath) return new ModelConfig(new Map());
		const path = normalizePath(modelsJsonPath);
		let content: string;
		try {
			content = await readFile(path, "utf-8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return new ModelConfig(new Map());
			return new ModelConfig(
				new Map(),
				`Failed to load models.json: ${error instanceof Error ? error.message : error}\n\nFile: ${path}`,
			);
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(stripJsonComments(stripBom(content)));
		} catch (error) {
			return new ModelConfig(
				new Map(),
				`Failed to parse models.json: ${error instanceof Error ? error.message : error}\n\nFile: ${path}`,
			);
		}

		const removed = removedProvidersIn(parsed);
		if (removed) return new ModelConfig(new Map(), `${removed}\n\nFile: ${path}`);

		const validator = validateModelsConfig();
		if (!validator.Check(parsed)) {
			const errors =
				validator
					.Errors(parsed)
					.map((error) => `  - ${formatValidationPath(error)}: ${error.message}`)
					.join("\n") || "Unknown schema error";
			return new ModelConfig(new Map(), `Invalid models.json schema:\n${errors}\n\nFile: ${path}`);
		}

		const providers = new Map<string, ModelsJsonProvider>();
		for (const [providerId, provider] of Object.entries(normalizeProviderKeys(parsed.providers))) {
			providers.set(providerId, deepFreeze(structuredClone(provider)));
		}
		return new ModelConfig(providers);
	}

	getProvider(providerId: string): ModelsJsonProvider | undefined {
		return this.providers.get(providerId);
	}

	getProviderIds(): readonly string[] {
		return [...this.providers.keys()];
	}

	getError(): string | undefined {
		return this.error;
	}
}
