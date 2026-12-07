import {
	type Api,
	type ApiStreamOptions,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type AuthResult,
	assertChatModel,
	type Context,
	type Credential,
	type DeferredCancelOptions,
	type DeferredFetchOptions,
	type DeferredHandle,
	getOpenCodeSessionHeaders,
	lazyStream,
	type Model,
	type ModelsApiStreamOptions,
	type ModelsDeferredCancelOptions,
	type ModelsDeferredFetchOptions,
	ModelsError,
	type ModelsRequestTransforms,
	type ModelsSimpleStreamOptions,
	type MutableModels,
	normalizeContext,
	type Provider,
	type ProviderHeaders,
	type SimpleStreamOptions,
	type StreamOptions,
} from "@bastani/atomic-ai";
import { withProviderTimeout } from "@bastani/atomic-ai/utils/provider-waits/timeout";
import { normalizeModelProvider } from "./azure-provider-compat.js";
import { usesChatGptCodexTransport, withChatGptCodexTransportRouting } from "./fast-model-routing.ts";
import { installCodexFastRouteWebSocketIdentity } from "./fast-model-routing-transport.ts";
import type { ModelRuntimeAuthOverrides } from "./model-runtime-types.ts";
import {
	admitProviderStream,
	type ProviderAdmissionOptions,
	ProviderCooldownRefusal,
} from "./provider-request-admission.js";
import {
	openAiDirectUsageObserver,
	subscriptionBearer,
	subscriptionUsageObserver,
	type UsageObservationPublisher,
	type UsageStreamTerminalObserver,
} from "./subscription-usage-observations.js";

export function mergeHeaders(
	base: ProviderHeaders | undefined,
	override: ProviderHeaders | undefined,
): ProviderHeaders | undefined {
	if (!base && !override) return undefined;
	const merged = { ...base };
	for (const [name, value] of Object.entries(override ?? {})) {
		const lowerName = name.toLowerCase();
		for (const existingName of Object.keys(merged)) {
			if (existingName.toLowerCase() === lowerName) delete merged[existingName];
		}
		merged[name] = value;
	}
	return merged;
}

/** SDK-owned request-auth result so transport preparation does not start a second deadline. */
export interface PreparedRequestAuth {
	readonly resolution: AuthResult | undefined;
	readonly reprepare?: () => Promise<{ model: Model<Api>; options: ModelRuntimeSimpleStreamOptions }>;
	readonly streamSimple?: (
		model: Model<Api>,
		context: Context,
		options: SimpleStreamOptions,
	) => AssistantMessageEventStream;
}

export type ModelRuntimePreparedStreamOptions = StreamOptions &
	ModelsRequestTransforms &
	ProviderAdmissionOptions & {
		preparedRequestAuth?: PreparedRequestAuth;
	};

export type ModelRuntimeSimpleStreamOptions = ModelsSimpleStreamOptions &
	ProviderAdmissionOptions & {
		preparedRequestAuth?: PreparedRequestAuth;
	};

type ResolveAuth = (model: Model<Api>, overrides?: ModelRuntimeAuthOverrides) => Promise<AuthResult | undefined>;
/** Whether an extension owns this model's transport, in which case it owns its serialization too. */
type OwnsExtensionTransport = (model: Model<Api>) => boolean;

/** Streaming request preparation split from ModelRuntime solely for Atomic's 500-line source gate. */
export class ModelRuntimeStreaming {
	private readonly models: MutableModels;
	private readonly resolveAuth: ResolveAuth;
	private readonly ownsExtensionTransport: OwnsExtensionTransport;
	private readonly transportModel: (model: Model<Api>) => Model<Api>;
	private readonly reloadCredentials: () => Promise<void>;
	private readonly usagePublisher?: (provider: string, token: string) => UsageObservationPublisher | undefined;
	private readonly credentialPeek?: (provider: string) => Credential | undefined;
	/** Why a request for `model` must not be sent at all, checked before its credentials are resolved. */
	private readonly refusal?: (model: Model<Api>) => Error | undefined;
	/** A failed request's message for `model`, with what Atomic knows about the failure's likely cause added. */
	private readonly explainFailure?: (model: Model<Api>, message: AssistantMessage) => AssistantMessage;
	constructor(
		models: MutableModels,
		resolveAuth: ResolveAuth,
		ownsExtensionTransport: OwnsExtensionTransport,
		transportModel: (model: Model<Api>) => Model<Api> = (model) => model,
		reloadCredentials: () => Promise<void> = async () => {},
		usagePublisher?: (provider: string, token: string) => UsageObservationPublisher | undefined,
		credentialPeek?: (provider: string) => Credential | undefined,
		refusal?: (model: Model<Api>) => Error | undefined,
		explainFailure?: (model: Model<Api>, message: AssistantMessage) => AssistantMessage,
	) {
		this.models = models;
		this.resolveAuth = resolveAuth;
		this.ownsExtensionTransport = ownsExtensionTransport;
		this.transportModel = transportModel;
		this.reloadCredentials = reloadCredentials;
		this.usagePublisher = usagePublisher;
		this.credentialPeek = credentialPeek;
		this.refusal = refusal;
		this.explainFailure = explainFailure;
	}

	/**
	 * Attach the first-party ChatGPT Codex routing identity to a prepared request.
	 *
	 * This must happen *after* `prepareRequest`, not before it. The wrapper works by mutating the
	 * header object it captures at construction, and `prepareRequest` rebuilds headers through
	 * `mergeHeaders`, which copies — so a wrapper applied upstream is silently inert. The wrapper
	 * decides from the final payload whether the request is priority, so a normal model still ends up
	 * with `originator: atomic` and no routing hint.
	 */
	private withCodexRouting<TOptions extends StreamOptions>(model: Model<Api>, options: TOptions): TOptions {
		model = this.transportModel(model);
		if (!usesChatGptCodexTransport(model) || this.ownsExtensionTransport(model)) return options;
		// The WebSocket handshake builds its headers inside pi-ai and the constructor can be cached, so
		// the identity is repaired through the global constructor rather than per-request options. CLI
		// entrypoints install this through the HTTP dispatcher; a pure SDK embedder never does.
		if (options.transport !== "sse") installCodexFastRouteWebSocketIdentity();
		return withChatGptCodexTransportRouting(model, options);
	}

	private async prepareRequest(
		model: Model<Api>,
		options: ModelRuntimePreparedStreamOptions | undefined,
	): Promise<{
		provider: Provider;
		model: Model<Api>;
		options: StreamOptions;
		authIdentity: string;
		usageTerminal?: UsageStreamTerminalObserver;
	}> {
		assertChatModel(model);
		model = normalizeModelProvider(model);
		const provider = this.models.getProvider(model.provider);
		if (!provider) throw new ModelsError("provider", `Unknown provider: ${model.provider}`);
		const refused = this.refusal?.(model);
		if (refused) throw refused;
		const { transformHeaders, preparedRequestAuth, ...providerOptions } = options ?? {};
		const resolution = preparedRequestAuth
			? preparedRequestAuth.resolution
			: await this.resolveAuth(model, {
					apiKey: options?.apiKey,
					env: options?.env,
					signal: options?.signal,
				});
		options?.signal?.throwIfAborted();
		if (!resolution) throw new ModelsError("auth", `Provider is not configured: ${model.provider}`);

		const requestModel = resolution.auth.baseUrl ? { ...model, baseUrl: resolution.auth.baseUrl } : model;
		// An SDK-prepared request already carries the session header, which `before_provider_headers`
		// handlers may have removed, so only other requests add it here.
		const sessionHeaders = preparedRequestAuth
			? undefined
			: getOpenCodeSessionHeaders(requestModel, providerOptions.sessionId);
		let headers = mergeHeaders(mergeHeaders(sessionHeaders, resolution.auth.headers), providerOptions.headers);
		if (transformHeaders) headers = await transformHeaders(headers ?? {});
		options?.signal?.throwIfAborted();
		const env =
			resolution.env || providerOptions.env
				? { ...(resolution.env ?? {}), ...(providerOptions.env ?? {}) }
				: undefined;
		const apiKey = providerOptions.apiKey ?? resolution.auth.apiKey;
		const credentialHeaderNames = new Set(
			Object.keys(resolution.auth.headers ?? {}).map((name) => name.toLowerCase()),
		);
		let usageTerminal: UsageStreamTerminalObserver | undefined;
		if (
			!this.ownsExtensionTransport(model) &&
			(model.api === "openai-responses" ||
				model.api === "openai-codex-responses" ||
				model.api === "anthropic-messages")
		) {
			const usageToken = subscriptionBearer({ apiKey, headers });
			const publishUsage = usageToken ? this.usagePublisher?.(model.provider, usageToken) : undefined;
			const usage =
				model.api === "openai-responses" &&
				resolution.source === "OAuth" &&
				this.transportModel(model).provider === "openai"
					? openAiDirectUsageObserver(
							requestModel,
							{ apiKey, headers },
							publishUsage,
							this.credentialPeek?.(model.provider),
						)
					: subscriptionUsageObserver(requestModel, { apiKey, headers }, publishUsage);
			if (usage) {
				usageTerminal = usage.terminal;
				const onResponse = providerOptions.onResponse;
				providerOptions.onResponse = (response, target) => {
					usage.headers(response.headers);
					return onResponse?.(response, target);
				};
				const observeEvent = usage.streamEvent;
				if (observeEvent) {
					const onEvent = providerOptions.onProviderStreamEvent;
					providerOptions.onProviderStreamEvent = (event, target) => {
						observeEvent(event);
						return onEvent?.(event, target);
					};
				}
			}
		}
		return {
			provider,
			authIdentity: JSON.stringify({
				apiKey,
				headers: Object.entries(headers ?? {})
					.map(([name, value]) => [name.toLowerCase(), value] as const)
					.filter(
						([name]) =>
							credentialHeaderNames.has(name) ||
							/^(?:authorization|proxy-authorization|x-api-key|api-key|cookie)$/.test(name),
					)
					.sort(([left], [right]) => left.localeCompare(right)),
				env: Object.entries(env ?? {}).sort(([left], [right]) => left.localeCompare(right)),
				baseUrl: resolution.auth.baseUrl ?? model.baseUrl,
			}),
			model: requestModel,
			options: {
				...providerOptions,
				apiKey,
				headers,
				env,
			},
			...(usageTerminal ? { usageTerminal } : {}),
		};
	}

	stream<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
	): AssistantMessageEventStream {
		const transcript = normalizeContext(context);
		return this.streamWithCredentialRetry(model, options, (prepared) =>
			prepared.provider.stream(
				prepared.model as Model<TApi>,
				transcript,
				this.withCodexRouting(prepared.model, prepared.options) as ApiStreamOptions<TApi>,
			),
		);
	}

	complete<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
	): Promise<AssistantMessage> {
		return this.stream(model, context, options).result();
	}

	streamSimple(
		model: Model<Api>,
		context: Context,
		options?: ModelRuntimeSimpleStreamOptions,
	): AssistantMessageEventStream {
		const transcript = normalizeContext(context);
		const dispatch = options?.preparedRequestAuth?.streamSimple;
		return this.streamWithCredentialRetry(model, options, (prepared) =>
			dispatch
				? dispatch(prepared.model, context, prepared.options as SimpleStreamOptions)
				: prepared.provider.streamSimple(
						prepared.model,
						transcript,
						this.withCodexRouting(prepared.model, prepared.options) as SimpleStreamOptions,
					),
		);
	}

	completeSimple(
		model: Model<Api>,
		context: Context,
		options?: ModelRuntimeSimpleStreamOptions,
	): Promise<AssistantMessage> {
		return this.streamSimple(model, context, options).result();
	}

	private streamWithCredentialRetry(
		model: Model<Api>,
		options: ModelRuntimePreparedStreamOptions | undefined,
		invoke: (prepared: Awaited<ReturnType<ModelRuntimeStreaming["prepareRequest"]>>) => AssistantMessageEventStream,
	): AssistantMessageEventStream {
		const inSetup = <T>(operation: (signal: AbortSignal) => Promise<T>) =>
			withProviderTimeout(
				options?.timeoutMs === 0 ? undefined : options?.timeoutMs,
				options?.signal,
				operation,
				"Provider request setup",
			);
		const prepare = () => inSetup((signal) => this.prepareRequest(model, { ...options, signal }));
		const retry = (previous: Awaited<ReturnType<typeof prepare>>) =>
			inSetup(async (signal) => {
				await this.reloadCredentials();
				signal.throwIfAborted();
				const { preparedRequestAuth: previousAuth, ...callerOptions } = options ?? {};
				const reprepared = previousAuth?.reprepare ? await previousAuth.reprepare() : undefined;
				signal.throwIfAborted();
				const next = reprepared
					? await this.prepareRequest(reprepared.model, {
							...callerOptions,
							apiKey: reprepared.options.apiKey,
							headers: reprepared.options.headers,
							env: reprepared.options.env,
							preparedRequestAuth: reprepared.options.preparedRequestAuth,
							signal,
						})
					: await this.prepareRequest(model, { ...callerOptions, signal });
				return next.authIdentity !== previous.authIdentity ? next : undefined;
			}).catch(() => undefined);
		const ownsTransport = (requestModel: Model<Api>) => this.ownsExtensionTransport(requestModel);
		const explainFailure = this.explainFailure;
		const refuseModel = this.refusal;
		const explained = (event: AssistantMessageEvent): AssistantMessageEvent =>
			event.type === "error" && explainFailure ? { ...event, error: explainFailure(model, event.error) } : event;
		const iterate = async function* (): AsyncGenerator<AssistantMessageEvent> {
			let prepared = await prepare();
			for (let attempt = 0; attempt < 2; attempt++) {
				const pending: AssistantMessageEvent[] = [];
				let deliveredContent = false;
				let rejection: AssistantMessageEvent | undefined;
				try {
					const admission = await admitProviderStream(
						prepared.model,
						prepared.options,
						ownsTransport(prepared.model),
					);
					prepared = { ...prepared, options: admission.options };
					options?.signal?.throwIfAborted();
					// Checked again with nothing awaited before the dispatch: a refusal that became known while the request was
					// preparing (credentials, headers, admission) still stops it.
					const refused = refuseModel?.(model);
					if (refused) throw refused;
					const source = admission.run(() => invoke(prepared));
					let terminal = false;
					for await (const event of source) {
						if (event.type === "error") admission.observeFailure(event.error);
						if (event.type === "done") admission.observeSuccess();
						if (event.type === "start") {
							pending.push(event);
							continue;
						}
						if (
							event.type === "error" &&
							!deliveredContent &&
							attempt === 0 &&
							isCredentialRejection(event.error.errorMessage)
						) {
							rejection = event;
							break;
						}
						yield* pending.splice(0);
						if (event.type === "done") prepared.usageTerminal?.onComplete(event.message);
						else if (event.type === "error") prepared.usageTerminal?.onError(event.error);
						yield explained(event);
						terminal = event.type === "done" || event.type === "error";
						deliveredContent = true;
					}
					if (!rejection && !terminal) {
						const result = await source.result();
						if (result.stopReason !== "error" && result.stopReason !== "aborted") admission.observeSuccess();
						if (result.stopReason === "error") admission.observeFailure(result);
						const event: AssistantMessageEvent =
							result.stopReason === "error" || result.stopReason === "aborted"
								? { type: "error", reason: result.stopReason, error: result }
								: {
										type: "done",
										reason: result.stopReason === "pending" ? "stop" : result.stopReason,
										message: result,
									};
						if (
							!deliveredContent &&
							attempt === 0 &&
							result.stopReason === "error" &&
							isCredentialRejection(result.errorMessage)
						)
							rejection = event;
						else {
							yield* pending;
							if (event.type === "done") prepared.usageTerminal?.onComplete(event.message);
							else if (event.type === "error") prepared.usageTerminal?.onError(event.error);
							yield explained(event);
						}
					}
				} catch (error) {
					const refusal =
						!options?.signal?.aborted && error instanceof ProviderCooldownRefusal ? error : undefined;
					if (!deliveredContent && (options?.signal?.aborted || refusal)) {
						const reason = refusal ? "error" : "aborted";
						const failed: AssistantMessage = {
							role: "assistant",
							api: prepared.model.api,
							provider: prepared.model.provider,
							model: prepared.model.id,
							content: [],
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: reason,
							errorMessage: error instanceof Error ? error.message : String(error),
							...(refusal ? { retryAfterMs: refusal.retryAfterMs } : {}),
							timestamp: Date.now(),
						};
						yield* pending;
						yield { type: "error", reason, error: failed };
						return;
					}
					if (
						deliveredContent ||
						attempt !== 0 ||
						!isCredentialRejection(error instanceof Error ? error : String(error))
					)
						throw error;
					const next = await retry(prepared);
					if (!next) throw error;
					prepared = next;
					continue;
				}
				if (!rejection) return;
				const next = await retry(prepared);
				if (!next) {
					yield* pending;
					if (rejection.type === "error") prepared.usageTerminal?.onError(rejection.error);
					yield rejection;
					return;
				}
				prepared = next;
			}
		};
		return lazyStream(model, async () => iterate(), options?.signal);
	}
	async fetchDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredFetchOptions,
	): Promise<AssistantMessage> {
		return lazyStream(
			model,
			async (signal) => {
				const prepared = await this.prepareRequest(model, { ...options, signal });
				signal.throwIfAborted();
				if (!prepared.provider.fetchDeferred) {
					throw new ModelsError("provider", `Provider ${model.provider} does not support deferred responses`);
				}
				return prepared.provider.fetchDeferred(prepared.model, handle, prepared.options as DeferredFetchOptions);
			},
			options?.signal,
			options?.timeoutMs,
		).result();
	}

	async cancelDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredCancelOptions,
	): Promise<void> {
		const prepared = await this.prepareRequest(model, options);
		if (!prepared.provider.cancelDeferred) {
			throw new ModelsError("provider", `Provider ${model.provider} does not support deferred responses`);
		}
		await prepared.provider.cancelDeferred(prepared.model, handle, prepared.options as DeferredCancelOptions);
	}
}

const HTTP_401_PATTERN = /^\W*401\b|\b(?:http|status|code|error)\W{0,3}401\b|\(401\)/i;
const CREDENTIAL_REJECTION_PATTERN =
	/unauthori[sz]ed|invalid(?:ated)?[_\s-]*(?:api[_\s-]*key|(?:access[_\s-]*|auth[_\s-]*|oauth[_\s-]*)?token)|(?:token|api[_\s-]*key)[_\s-]*(?:(?:is|has[_\s-]*been)[_\s-]*)?(?:invalid|revoked|expired|invalidated)/i;

function isCredentialRejection(error: object | string | undefined): boolean {
	if (error instanceof Error) {
		if (("status" in error && error.status === 401) || ("statusCode" in error && error.statusCode === 401))
			return true;
		error = error.message;
	}
	return typeof error === "string" && (HTTP_401_PATTERN.test(error) || CREDENTIAL_REJECTION_PATTERN.test(error));
}
