import { closeOpenAICodexWebSocketSessions } from "@bastani/atomic-ai/api/openai-codex-responses";
import {
	type Api,
	type AssistantMessageEventStream,
	type Context,
	clampThinkingLevel,
	type Model,
	type ModelFastRoute,
	normalizeContext,
	type OpenAICodexResponsesOptions,
	type OpenAIResponsesOptions,
	type ProviderHeaders,
	type SimpleStreamOptions,
	type StreamOptions,
	streamOpenAICodexResponses,
	streamOpenAIResponses,
	streamSimple,
	type ThinkingLevel,
	type TranscriptContext,
} from "@bastani/atomic-ai/compat";
import {
	CODEX_FAST_ROUTE_HEADER,
	CODEX_FAST_ROUTE_ORIGINATOR,
	clearCodexFastRouteRequestMarker,
	installCodexFastRouteWebSocketIdentity,
	isFirstPartyCodexBaseUrl,
	markCodexFastRouteRequest,
	wrapCodexFastRouteFetch,
} from "./fast-model-routing-transport.ts";
import { FAST_MODEL_SERVICE_TIER, isNativeFastRouteApi, ULTRAFAST_MODEL_SERVICE_TIER } from "./fast-model-variants.ts";

export interface FastRouteStreamOptions extends SimpleStreamOptions {
	serviceTier?: ModelFastRoute["serviceTier"];
}

export interface FastRouteStreamers {
	streamSimple: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
	streamOpenAIResponses: (
		model: Model<"openai-responses">,
		context: TranscriptContext,
		options?: OpenAIResponsesOptions,
	) => AssistantMessageEventStream;
	streamOpenAICodexResponses: (
		model: Model<"openai-codex-responses">,
		context: TranscriptContext,
		options?: OpenAICodexResponsesOptions,
	) => AssistantMessageEventStream;
}

const DEFAULT_FAST_ROUTE_STREAMERS: FastRouteStreamers = {
	streamSimple,
	streamOpenAIResponses,
	streamOpenAICodexResponses,
};

const CODEX_WEBSOCKET_ROUTING_STATE_IDLE_MS = 6 * 60 * 1000;
const codexWebSocketRoutingState = new Map<string, { signature: string; expiry: ReturnType<typeof setTimeout> }>();

/**
 * Explicit route metadata is the only source of fast semantics. A model whose ID merely ends in
 * `-fast` — a provider, `models.json`, or extension model that owns that exact ID — routes normally.
 */
export function getModelFastRoute(model: Pick<Model<Api>, "fastRoute">): ModelFastRoute | undefined {
	return model.fastRoute;
}

/**
 * The model ID this request sends upstream. An OpenAI-style fast route sends the base model and
 * carries a priority service tier instead; a provider with real fast siblings sends its own
 * advertised ID, which is already the canonical one. The canonical `-fast` identity always stays on
 * the model object Atomic selected, persisted, and records — only the serialized request differs.
 */
export function resolveUpstreamModelId(model: Pick<Model<Api>, "fastRoute" | "id">): string {
	return model.fastRoute?.upstreamModelId ?? model.id;
}

/**
 * Whether a model uses the first-party OpenAI Codex provider identity and endpoint.
 * A renamed provider on the same protocol remains non-first-party.
 */
export function usesFirstPartyCodexRouting(model: Pick<Model<Api>, "baseUrl" | "provider">): boolean {
	return model.provider === "openai-codex" && isFirstPartyCodexBaseUrl(model.baseUrl);
}

/** A provider alias or proxy still uses the shared ChatGPT Codex protocol when its API does. */
export function usesChatGptCodexTransport(model: Pick<Model<Api>, "api">): boolean {
	return model.api === "openai-codex-responses";
}

function deleteHeader(headers: ProviderHeaders, name: string): void {
	for (const existingName of Object.keys(headers)) {
		if (existingName.toLowerCase() === name.toLowerCase()) delete headers[existingName];
	}
}

function setHeader(headers: ProviderHeaders, name: string, value: string): void {
	deleteHeader(headers, name);
	headers[name] = value;
}

/**
 * Eager first-party routing headers for a model that carries an OpenAI-style fast route.
 *
 * Derived entirely from the model: the headers are added only when the model's own `fastRoute`
 * declares the priority tier and the model uses first-party Codex routing, and the hint names the
 * route's upstream model ID — the same value the request serializes and
 * `withChatGptCodexTransportRouting` reads from route metadata. There is no caller-supplied enable
 * flag, so a model without a route can never be granted this identity.
 */
export function withCodexFastRouteHeaders(
	model: Pick<Model<Api>, "baseUrl" | "fastRoute" | "id" | "provider">,
	headers: ProviderHeaders | undefined,
): ProviderHeaders | undefined {
	const tier = getModelFastRoute(model)?.serviceTier;
	if (tier === undefined || !usesFirstPartyCodexRouting(model)) {
		return headers;
	}
	const fastHeaders: ProviderHeaders = { ...(headers ?? {}) };
	setHeader(fastHeaders, "originator", CODEX_FAST_ROUTE_ORIGINATOR);
	setHeader(fastHeaders, CODEX_FAST_ROUTE_HEADER, `model=${resolveUpstreamModelId(model)};tier=${tier}`);
	return fastHeaders;
}

/** Attach the route's service tier to the outgoing stream options. */
export function withFastRouteStreamOptions(
	fastRoute: ModelFastRoute | undefined,
	options: SimpleStreamOptions | undefined,
): FastRouteStreamOptions | undefined {
	if (fastRoute?.serviceTier === undefined) return options;
	return { ...(options ?? {}), headers: options?.headers, serviceTier: fastRoute.serviceTier };
}

/** A service-tier route needs pi-ai's native adapters; `streamSimple` drops `serviceTier`. */
export function shouldUseNativeFastRoute(
	model: Pick<Model<Api>, "api">,
	options: FastRouteStreamOptions | undefined,
): boolean {
	return (
		isNativeFastRouteApi(model.api) &&
		(options?.serviceTier === FAST_MODEL_SERVICE_TIER || options?.serviceTier === ULTRAFAST_MODEL_SERVICE_TIER)
	);
}

function codexEnvironmentScope(env: StreamOptions["env"]): string {
	if (!env) return "none";
	const serialized = JSON.stringify(Object.entries(env).sort(([left], [right]) => left.localeCompare(right)));
	let hash = 2166136261;
	for (let index = 0; index < serialized.length; index += 1) {
		hash = Math.imul(hash ^ serialized.charCodeAt(index), 16777619);
	}
	return (hash >>> 0).toString(16);
}

type CloseCodexWebSocketSessions = typeof closeOpenAICodexWebSocketSessions;
function updateCodexWebSocketRoutingState(
	model: Pick<Model<Api>, "baseUrl" | "provider">,
	routedModel: string,
	options: Pick<StreamOptions, "env" | "sessionId" | "transport">,
	tier: ModelFastRoute["serviceTier"],
	closeWebSocketSessions: CloseCodexWebSocketSessions,
): void {
	// Provider caches require a non-empty key; empty session identities have no cached sockets to close.
	if (options.transport === "sse" || !options.sessionId) return;
	const signature = `${model.provider}\0${model.baseUrl}\0${codexEnvironmentScope(options.env)}\0${tier ? `${tier}:${routedModel}` : "normal"}`;
	const previous = codexWebSocketRoutingState.get(options.sessionId);
	if (previous?.signature !== undefined && previous.signature !== signature) {
		closeWebSocketSessions(options.sessionId);
	}
	if (previous) clearTimeout(previous.expiry);
	const expiry = setTimeout(() => {
		if (codexWebSocketRoutingState.get(options.sessionId!)?.signature === signature) {
			codexWebSocketRoutingState.delete(options.sessionId!);
		}
	}, CODEX_WEBSOCKET_ROUTING_STATE_IDLE_MS);
	expiry.unref?.();
	codexWebSocketRoutingState.set(options.sessionId, { signature, expiry });
}

export function withChatGptCodexTransportRouting<TOptions extends StreamOptions>(
	model: Model<Api>,
	options: TOptions,
	closeWebSocketSessions: CloseCodexWebSocketSessions = closeOpenAICodexWebSocketSessions,
): TOptions {
	const headers: ProviderHeaders = { ...(options.headers ?? {}) };
	const onPayload = options.onPayload;
	const tier = usesFirstPartyCodexRouting(model) ? getModelFastRoute(model)?.serviceTier : undefined;
	const routedModel = resolveUpstreamModelId(model);
	const wrappedOnPayload: NonNullable<StreamOptions["onPayload"]> = async (payload, requestModel) => {
		const replacement = await onPayload?.(payload, requestModel);
		const finalPayload = replacement === undefined ? payload : replacement;
		deleteHeader(headers, CODEX_FAST_ROUTE_HEADER);
		clearCodexFastRouteRequestMarker(headers);
		if (tier) {
			setHeader(headers, CODEX_FAST_ROUTE_HEADER, `model=${routedModel};tier=${tier}`);
		} else {
			for (const [name, value] of Object.entries(headers)) {
				if (name.toLowerCase() === "originator" && value === CODEX_FAST_ROUTE_ORIGINATOR) delete headers[name];
			}
		}
		markCodexFastRouteRequest(headers, tier !== undefined);
		updateCodexWebSocketRoutingState(model, routedModel, options, tier, closeWebSocketSessions);
		return finalPayload;
	};
	const readonlyKey = Symbol.for("atomic.ai.readonly-payload-hook@1");
	if (onPayload === undefined) {
		(wrappedOnPayload as unknown as Record<symbol, () => boolean>)[readonlyKey] = () => true;
	} else {
		const innerPredicate = (onPayload as unknown as Record<symbol, unknown>)[readonlyKey];
		if (typeof innerPredicate === "function") {
			(wrappedOnPayload as unknown as Record<symbol, unknown>)[readonlyKey] = innerPredicate;
		}
	}
	return {
		...options,
		headers,
		fetch: wrapCodexFastRouteFetch(options.fetch ?? globalThis.fetch),
		onPayload: wrappedOnPayload,
	} as TOptions;
}

function buildFastRouteBaseProviderOptions(
	model: Model<Api>,
	options: FastRouteStreamOptions | undefined,
): StreamOptions {
	const providerOptions: StreamOptions = {
		samplingParams: options?.samplingParams,
		temperature: options?.temperature,
		maxTokens: options?.maxTokens,
		signal: options?.signal,
		apiKey: options?.apiKey,
		fetch: options?.fetch,
		env: options?.env,
		telemetryContext: options?.telemetryContext,
		transport: options?.transport,
		cacheRetention: options?.cacheRetention,
		sessionId: options?.sessionId,
		onPayload: options?.onPayload,
		onResponse: options?.onResponse,
		onProviderStreamEvent: options?.onProviderStreamEvent,
		headers: options?.headers,
		timeoutMs: options?.timeoutMs,
		websocketConnectTimeoutMs: options?.websocketConnectTimeoutMs,
		streamDeadlineMs: options?.streamDeadlineMs,
		maxRetries: options?.maxRetries,
		maxRetryDelayMs: options?.maxRetryDelayMs,
		...(options?.retryDeadline === undefined ? {} : { retryDeadline: options.retryDeadline }),
		metadata: options?.metadata,
	};
	return usesChatGptCodexTransport(model) ? withChatGptCodexTransportRouting(model, providerOptions) : providerOptions;
}

export function mapFastRouteReasoningEffort(
	model: Model<Api>,
	reasoning: ThinkingLevel | undefined,
): ThinkingLevel | undefined {
	const clampedReasoning = reasoning ? clampThinkingLevel(model, reasoning) : undefined;
	return clampedReasoning === "off" ? undefined : clampedReasoning;
}

export function buildOpenAIResponsesFastRouteOptions(
	model: Model<Api>,
	options: FastRouteStreamOptions | undefined,
): OpenAIResponsesOptions {
	return {
		...buildFastRouteBaseProviderOptions(model, options),
		reasoningEffort: mapFastRouteReasoningEffort(model, options?.reasoning),
		serviceTier: options?.serviceTier,
	};
}

export function buildOpenAICodexResponsesFastRouteOptions(
	model: Model<Api>,
	options: FastRouteStreamOptions | undefined,
): OpenAICodexResponsesOptions {
	return {
		...buildFastRouteBaseProviderOptions(model, options),
		reasoningEffort: mapFastRouteReasoningEffort(model, options?.reasoning),
		serviceTier: options?.serviceTier,
	};
}

/**
 * Stream a request whose canonical selected model carries fast-route metadata. The provider adapter
 * translates only the serialized request to the route's upstream ID; the model object keeps its
 * canonical `-fast` identity.
 */
export function streamWithFastRoute(
	model: Model<Api>,
	context: Context,
	options: FastRouteStreamOptions | undefined,
	streamers: FastRouteStreamers = DEFAULT_FAST_ROUTE_STREAMERS,
): AssistantMessageEventStream {
	if (shouldUseNativeFastRoute(model, options)) {
		if (model.api === "openai-responses") {
			return streamers.streamOpenAIResponses(
				model as Model<"openai-responses">,
				normalizeContext(context),
				buildOpenAIResponsesFastRouteOptions(model, options),
			);
		}

		// The WebSocket handshake builds its headers inside pi-ai, and the runtime
		// constructor can be cached before the first turn, so repair the identity
		// through the global constructor rather than per-request options.
		if (options?.transport !== "sse" && usesChatGptCodexTransport(model)) {
			installCodexFastRouteWebSocketIdentity();
		}

		return streamers.streamOpenAICodexResponses(
			model as Model<"openai-codex-responses">,
			normalizeContext(context),
			buildOpenAICodexResponsesFastRouteOptions(model, options),
		);
	}

	return streamers.streamSimple(model, context, options);
}
