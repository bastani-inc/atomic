import type { Api, AssistantMessage, Model, RetryDeadline, StreamOptions } from "@bastani/atomic-ai";
import { formatDurationText } from "@bastani/atomic-ai/utils/durations/text";
import { DEFAULT_MAX_RETRY_DELAY_MS, ProviderRetryTransport } from "@bastani/atomic-ai/utils/provider-retry";
import {
	readBoundedErrorBody,
	remainingRequestTimeoutMs,
	responseWithoutBody,
} from "@bastani/atomic-ai/utils/provider-waits/timeout";
import { createFetchWithAdmission } from "@bastani/atomic-ai/utils/request-admission";
import { RetryDeadlineError, retryDeadlineReached } from "@bastani/atomic-ai/utils/retry-sleep";
import { setLongTimeoutAt, setWallTimeoutAt } from "@bastani/atomic-timers";
import { raceWithAbortSignal } from "../utils/abort.js";
import { asyncScope } from "./async-scope.ts";
import { observeFailedProviderAccount, providerAccount } from "./provider-account.ts";
import {
	isProviderLimitFailure,
	markProviderRateLimitObserved,
	type ProviderLimitScope,
	providerAdmissionTurn,
	providerKnownCooldownMs,
	providerLimitScope,
	providerRequestGate,
	providerServerCooldownMs,
	recordProviderRateLimit,
	recordProviderRetryHint,
	recordProviderServerRetryHint,
	recordProviderSuccess,
	tryAdmitProviderRequest,
} from "./provider-rate-limits.js";
import { SETTINGS_DEFAULTS } from "./settings-defaults.ts";

const FETCH_APIS = new Set([
	"anthropic-messages",
	"openai-completions",
	"openai-responses",
	"azure-openai-responses",
	"mistral-conversations",
	"pi-messages",
]);

/** The stream being admitted is itself a retry of an assistant call, even if SDK retries are disabled. */
export const assistantRetryAttempt = Symbol("assistantRetryAttempt");
/** Admission has a separate clock: a slow queue must not spend the HTTP request's own timeout. */
export const providerAdmissionTimeout = Symbol("providerAdmissionTimeout");

export interface ProviderAdmissionOptions {
	[assistantRetryAttempt]?: boolean;
	[providerAdmissionTimeout]?: number;
}

interface StreamAdmissionState {
	outerRetryDeadline?: RetryDeadline;
	callerSignal?: AbortSignal;
	timeoutMs?: number;
	admissionTimeoutMs?: number;
	retryCapMs: number;
	observedRateLimit: boolean;
	observedQuotaExhaustion: boolean;
	observedServerCooldown?: boolean;
	/** The limit the observed 429/402 response was recorded against. */
	observedScope?: ProviderLimitScope;
	refusal?: ProviderCooldownRefusal;
}

const streamAdmission = asyncScope<StreamAdmissionState>();
const admittedFetches = new WeakMap<typeof fetch, Map<string, { account?: string; fetch: typeof fetch }>>();

export class ProviderCooldownRefusal extends Error {
	readonly status: 429 | 503;
	readonly reason: string;
	readonly retryAfterMs: number;

	constructor(retryAfterMs: number, serverError: boolean, retryCapMs: number) {
		const wait = formatDurationText(retryAfterMs, "up");
		const reason = serverError
			? `An earlier server error asked to wait ${wait} more, longer than the configured ${formatDurationText(retryCapMs, "down")} retry limit. Switch models or try again later.`
			: `Rate limited: an earlier response asked to wait ${wait} more.`;
		super(`${serverError ? "503 Service Unavailable" : "429 Too Many Requests"}: ${reason}`);
		this.name = "ProviderCooldownRefusal";
		this.status = serverError ? 503 : 429;
		this.reason = reason;
		this.retryAfterMs = retryAfterMs;
	}

	response(): Response {
		const error =
			this.status === 503
				? { type: "api_error", message: this.reason }
				: { type: "rate_limit_error", message: this.reason };
		return Response.json(
			{ type: "error", error },
			{ status: this.status, headers: { "retry-after-ms": String(this.retryAfterMs) } },
		);
	}
}

function cooldownRefusal(
	provider: string,
	model: string,
	account: string | undefined,
	retryCapMs: number,
): ProviderCooldownRefusal | undefined {
	if (!(retryCapMs > 0)) return undefined;
	const now = Date.now();
	const wait = providerKnownCooldownMs(provider, model, now, account ?? null);
	if (wait <= retryCapMs) return undefined;
	return new ProviderCooldownRefusal(
		wait,
		providerServerCooldownMs(provider, now, account ?? null) >= wait,
		retryCapMs,
	);
}

function providerFetch(provider: string, model: string, originalFetch: typeof fetch, account?: string): typeof fetch {
	let providers = admittedFetches.get(originalFetch);
	if (!providers) {
		providers = new Map();
		admittedFetches.set(originalFetch, providers);
	}
	const key = `${provider}/${model}`;
	const cached = providers.get(key);
	if (cached && cached.account === account) return cached.fetch;
	const observedFetch: typeof fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const state = streamAdmission.getStore();
		if (state) {
			if (retryDeadlineReached(state.outerRetryDeadline)) throw new RetryDeadlineError();
			state.observedRateLimit = false;
			state.observedQuotaExhaustion = false;
			state.observedServerCooldown = false;
			state.observedScope = undefined;
			state.refusal = undefined;
		}
		const refusal = cooldownRefusal(provider, model, account, state?.retryCapMs ?? DEFAULT_MAX_RETRY_DELAY_MS);
		if (refusal !== undefined) {
			if (state) state.refusal = refusal;
			return refusal.response();
		}
		const startedAt = performance.now();
		const response = await originalFetch(input, init);
		const serverError = response.status >= 500 && response.status < 600;
		if (response.status === 429 || response.status === 402 || serverError) {
			// The body may name the affected model or carry retry advice. Don't wait beyond the request budget.
			const signal = init?.signal ?? (input instanceof Request ? input.signal : state?.callerSignal);
			const remaining = remainingRequestTimeoutMs(startedAt, state?.timeoutMs);
			const body = await readBoundedErrorBody(response, signal, remaining).catch(() => "");
			const failure = { status: response.status, headers: response.headers, message: body, body };
			if (serverError) {
				const recorded = recordProviderServerRetryHint(provider, failure, account, response.status);
				if (state) state.observedServerCooldown = recorded;
			} else {
				recordProviderRateLimit(provider, failure, model, account);
				if (state) {
					state.observedScope = providerLimitScope(provider, failure, model, account);
					state.observedRateLimit = response.status === 429;
					state.observedQuotaExhaustion = response.status === 402;
				}
			}
			if (body === undefined) {
				signal?.throwIfAborted();
				return responseWithoutBody(response);
			}
		} else if (response.ok) recordProviderSuccess(provider, model, account);
		return response;
	}, originalFetch);
	const admitted = createFetchWithAdmission(observedFetch, async (signal, retryDeadline) => {
		const state = streamAdmission.getStore();
		await waitForAdmission(
			provider,
			model,
			signal ?? state?.callerSignal,
			state?.outerRetryDeadline ?? retryDeadline,
			state?.admissionTimeoutMs,
			account,
			state?.retryCapMs,
		);
	});
	providers.set(key, { account, fetch: admitted });
	return admitted;
}

function sleepForAdmission(at: number, signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted();
	return new Promise((resolve, reject) => {
		const cleanup = () => signal?.removeEventListener("abort", abort);
		const timer = setWallTimeoutAt(() => {
			cleanup();
			resolve();
		}, at);
		const abort = () => {
			timer.clear();
			cleanup();
			reject(signal?.reason ?? new Error("Provider request aborted"));
		};
		signal?.addEventListener("abort", abort, { once: true });
	});
}

async function waitForAdmission(
	provider: string,
	model: string,
	callerSignal?: AbortSignal,
	retryDeadline?: RetryDeadline,
	timeoutMs: number = SETTINGS_DEFAULTS.httpIdleTimeoutMs,
	account?: string,
	retryCapMs = DEFAULT_MAX_RETRY_DELAY_MS,
): Promise<ProviderCooldownRefusal | undefined> {
	const controller = new AbortController();
	const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
	const retryAt = typeof retryDeadline === "number" ? retryDeadline : retryDeadline?.at;
	const timeout = timeoutMs > 0 ? timeoutMs : SETTINGS_DEFAULTS.httpIdleTimeoutMs;
	const admissionAt = performance.now() + timeout;
	const retryExpiresFirst = retryAt !== undefined && retryAt <= admissionAt;
	const deadline = retryExpiresFirst ? retryAt : admissionAt;
	const retryError = retryExpiresFirst ? new RetryDeadlineError() : undefined;
	const expire = () => {
		if (!signal.aborted)
			controller.abort(retryError ?? new Error(`Provider admission timed out after ${formatDurationText(timeout)}`));
	};
	const check = () => {
		if (performance.now() >= deadline) expire();
		signal.throwIfAborted();
	};
	const timer = setLongTimeoutAt(expire, deadline);
	try {
		let queued = false;
		while (true) {
			check();
			const turn = providerAdmissionTurn(provider, model, queued, signal);
			if (turn) {
				await turn;
				check();
			}
			const refusal = cooldownRefusal(provider, model, account, retryCapMs);
			if (refusal !== undefined) return refusal;
			const delay = tryAdmitProviderRequest(provider, model, account, retryCapMs);
			if (delay === 0) {
				const gate = providerRequestGate();
				if (gate) await raceWithAbortSignal(Promise.resolve(gate(provider, model, signal)), signal);
				// A gate can settle on the same tick as Esc or the deadline; never dispatch in that case.
				check();
				return undefined;
			}
			await sleepForAdmission(Date.now() + Math.min(delay, 60_000), signal);
			queued = true;
		}
	} catch (error) {
		if (retryError && error === retryError && typeof retryDeadline === "object") retryDeadline.onExpired();
		throw error;
	} finally {
		timer.clear();
	}
}

export async function admitProviderStream(
	model: Model<Api>,
	options: StreamOptions & ProviderAdmissionOptions,
	ownsTransport: boolean,
): Promise<{
	options: StreamOptions;
	run<T>(invoke: () => T): T;
	observeFailure(error: AssistantMessage): void;
	observeSuccess(): void;
}> {
	const account = providerAccount(model, options);
	const state: StreamAdmissionState = {
		observedRateLimit: false,
		observedQuotaExhaustion: false,
		callerSignal: options.signal,
		timeoutMs: options.timeoutMs,
		admissionTimeoutMs: options[providerAdmissionTimeout],
		retryCapMs: options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS,
	};
	if (options[assistantRetryAttempt]) state.outerRetryDeadline = options.retryDeadline;
	const usesFetch =
		!ownsTransport &&
		(FETCH_APIS.has(model.api) || (model.api === "openai-codex-responses" && options.transport === "sse"));
	if (usesFetch) {
		options = {
			...options,
			fetch: providerFetch(model.provider, model.id, options.fetch ?? globalThis.fetch, account),
		};
	} else {
		const refusal = await waitForAdmission(
			model.provider,
			model.id,
			options.signal,
			state.outerRetryDeadline,
			state.admissionTimeoutMs,
			account,
			state.retryCapMs,
		);
		if (refusal !== undefined) throw refusal;
		// Google's SDK accepts fetch but, unlike the OpenAI adapters, is admitted before the stream is opened.
		if (
			state.outerRetryDeadline !== undefined &&
			!ownsTransport &&
			(model.api === "google-generative-ai" || model.api === "google-vertex")
		) {
			options = {
				...options,
				fetch: ProviderRetryTransport.forRetriedCall(state.outerRetryDeadline, options.fetch),
			};
		}
	}
	return {
		options,
		run: (invoke) => {
			if (retryDeadlineReached(state.outerRetryDeadline)) throw new RetryDeadlineError();
			return streamAdmission.run(state, invoke);
		},
		observeFailure(error) {
			if (account !== undefined) observeFailedProviderAccount(error, account);
			if (state.refusal) {
				error.errorMessage = state.refusal.message;
				error.retryAfterMs = state.refusal.retryAfterMs;
				return;
			}
			if (state.observedRateLimit && error.stopReason === "error" && !isProviderLimitFailure(error)) {
				error.errorMessage = `429 Too Many Requests: ${error.errorMessage ?? "provider rate limited the request"}`;
			}
			if (!isProviderLimitFailure(error)) {
				if (!state.observedServerCooldown) recordProviderServerRetryHint(model.provider, error, account);
				return;
			}
			let scope = state.observedScope;
			if (scope === undefined) {
				recordProviderRateLimit(model.provider, error, model.id, account);
				scope = providerLimitScope(model.provider, error, model.id, account);
			} else recordProviderRetryHint(model.provider, error, scope);
			markProviderRateLimitObserved(error, scope);
		},
		observeSuccess() {
			recordProviderSuccess(model.provider, model.id, account);
		},
	};
}
