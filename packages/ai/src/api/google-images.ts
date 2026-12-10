import {
	findImageGenerationError,
	ImageGenerationApiError,
	type ImageGenerationError,
	ImageGenerationQuotaError,
	ImageGenerationRateLimitError,
	ImageGenerationServerError,
	ImageGenerationTimeoutError,
	ImageModerationBlockedError,
	type ImageModerationStage,
} from "../image-generation-error.ts";
import { calculateCost } from "../models.ts";
import type {
	AssistantImages,
	ImageApi,
	ImageModel,
	ImagesContext,
	ImagesFunction,
	ImagesOutputContent,
	Usage,
} from "../types.ts";
import { formatProviderError, normalizeProviderError } from "../utils/error-body.ts";
import { RetryDeadlineError } from "../utils/retry-sleep.ts";
import { isRecord, postClassifierRequest } from "./classifier-shared.ts";
import { buildGoogleImagesRequest, type GoogleImagesOptions } from "./google-images-options.ts";

export type { GoogleImagesOptions, GoogleImagesOutputFormat } from "./google-images-options.ts";

const LABEL = "Gemini image generation";
/** The Interactions API revision the request and response shapes follow. */
const API_REVISION = "2026-05-20";
const DEFAULT_REQUEST_TIMEOUT_MS = 600_000;

/** Error codes the Interactions API uses for a request or response a safety filter blocked. */
const BLOCK_CODES = new Set([
	"safety",
	"jailbreak",
	"prohibited_content",
	"blocklist",
	"image_safety",
	"content_blocked",
]);
/** Of {@link BLOCK_CODES}, the ones documented as blocking the input. */
const INPUT_BLOCK_CODES = new Set(["jailbreak", "prohibited_content", "blocklist"]);

/** Provider codes and statuses are short identifiers. Anything else may quote the prompt and is left out. */
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$/;

function safeToken(value: unknown): string | undefined {
	return typeof value === "string" && SAFE_TOKEN.test(value) ? value : undefined;
}

interface GoogleFailure {
	/** The string `error.code` of an Interactions failure, or the `ErrorInfo` reason of a Google RPC failure. */
	apiCode?: string;
	/** The RPC status of a Google failure, for example `INVALID_ARGUMENT` or `RESOURCE_EXHAUSTED`. */
	apiType?: string;
	dailyQuota: boolean;
}

function readFailure(error: unknown): GoogleFailure {
	const failure: GoogleFailure = { dailyQuota: false };
	if (!isRecord(error)) return failure;
	if (typeof error.code === "string") failure.apiCode = safeToken(error.code);
	failure.apiType = safeToken(error.status);
	if (!Array.isArray(error.details)) return failure;
	for (const detail of error.details) {
		if (!isRecord(detail)) continue;
		if (detail["@type"] === "type.googleapis.com/google.rpc.ErrorInfo") {
			failure.apiCode ??= safeToken(detail.reason);
		}
		if (
			detail["@type"] === "type.googleapis.com/google.rpc.QuotaFailure" &&
			Array.isArray(detail.violations) &&
			detail.violations.some(
				(violation) =>
					isRecord(violation) && typeof violation.quotaId === "string" && /PerDay/i.test(violation.quotaId),
			)
		) {
			failure.dailyQuota = true;
		}
	}
	return failure;
}

interface HttpFailure extends Error {
	status: number | undefined;
	body: string;
}

function httpFailure(error: unknown): HttpFailure | undefined {
	const candidates = [error, error instanceof Error ? error.cause : undefined];
	return candidates.find(
		(candidate): candidate is HttpFailure =>
			candidate instanceof Error &&
			"status" in candidate &&
			"body" in candidate &&
			typeof candidate.body === "string",
	);
}

function failureOfBody(body: string): GoogleFailure {
	try {
		const payload: unknown = JSON.parse(body);
		return readFailure(isRecord(payload) ? payload.error : undefined);
	} catch {
		return { dailyQuota: false };
	}
}

function summary(status: number | undefined, failure: GoogleFailure, interactionStatus?: string): string {
	return [
		status === undefined ? "no HTTP response" : `HTTP ${status}`,
		...(interactionStatus ? [`interaction ${interactionStatus}`] : []),
		...(failure.apiType ? [`status ${failure.apiType}`] : []),
		...(failure.apiCode ? [`code ${failure.apiCode}`] : []),
	].join(", ");
}

function typedFailure(
	status: number | undefined,
	failure: GoogleFailure,
	interactionStatus?: string,
): ImageGenerationError {
	const detail = summary(status, failure, interactionStatus);
	const cause = new Error(detail);
	const init = { detail, status, apiCode: failure.apiCode, apiType: failure.apiType, cause };
	if (failure.apiCode !== undefined && BLOCK_CODES.has(failure.apiCode)) {
		const moderationStage: ImageModerationStage = INPUT_BLOCK_CODES.has(failure.apiCode) ? "input" : "unknown";
		return new ImageModerationBlockedError({ ...init, moderationStage, categories: [failure.apiCode] });
	}
	if (failure.dailyQuota) return new ImageGenerationQuotaError(init);
	if (status === 429) return new ImageGenerationRateLimitError(init);
	if ((status ?? 0) >= 500) return new ImageGenerationServerError(init);
	return new ImageGenerationApiError({ ...init, retryable: status === undefined || status === 408 || status === 409 });
}

/** Translate a failed request into the typed image-generation family, by status and identifiers, never by message. */
function classify(error: unknown, timeoutMs: number, startedAt: number): ImageGenerationError | undefined {
	const known = findImageGenerationError(error);
	if (known) return known;
	if (error instanceof Error && error.name === "TimeoutError") {
		const cause = new Error("no HTTP response, the request timed out");
		cause.name = "TimeoutError";
		return new ImageGenerationTimeoutError({ timeoutMs, elapsedMs: Date.now() - startedAt, cause });
	}
	const http = httpFailure(error);
	if (!http) return undefined;
	return typedFailure(http.status, failureOfBody(http.body));
}

/** A completed interaction that still failed, as the API reports it in the body of a successful response. */
class InteractionFailure extends Error {
	readonly interactionStatus: string;
	readonly failure: GoogleFailure;

	constructor(interactionStatus: string, failure: GoogleFailure) {
		super(`${LABEL} ended with status ${interactionStatus}${failure.apiCode ? ` (${failure.apiCode})` : ""}`);
		this.interactionStatus = interactionStatus;
		this.failure = failure;
	}
}

function tokenCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function parseUsage(value: unknown, model: ImageModel<ImageApi>): Usage | undefined {
	if (!isRecord(value)) return undefined;
	const cacheRead = tokenCount(value.total_cached_tokens);
	const input = Math.max(0, tokenCount(value.total_input_tokens) - cacheRead);
	const reasoning = tokenCount(value.total_thought_tokens);
	const output = tokenCount(value.total_output_tokens) + reasoning;
	const usage: Usage = {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		reasoning,
		totalTokens: input + output + cacheRead,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, usage);
	return usage;
}

function outputContent(item: unknown): ImagesOutputContent | undefined {
	if (!isRecord(item)) return undefined;
	if (item.type === "text" && typeof item.text === "string" && item.text.length > 0) {
		return { type: "text", text: item.text };
	}
	if (item.type === "image" && typeof item.data === "string" && item.data.length > 0) {
		return {
			type: "image",
			mimeType: typeof item.mime_type === "string" ? item.mime_type : "image/png",
			data: item.data,
		};
	}
	return undefined;
}

/** The output blocks of the `model_output` steps in order. Thought steps and their draft images are left out. */
function readSteps(steps: unknown): ImagesOutputContent[] {
	if (!Array.isArray(steps)) return [];
	const output: ImagesOutputContent[] = [];
	for (const step of steps) {
		if (!isRecord(step) || step.type !== "model_output") continue;
		if (step.error !== undefined) throw new InteractionFailure("failed", readFailure(step.error));
		if (!Array.isArray(step.content)) continue;
		for (const item of step.content) {
			const block = outputContent(item);
			if (block) output.push(block);
		}
	}
	return output;
}

/**
 * Image generation and editing with Google's Gemini image models over the Interactions API. The request is not
 * stored on Google's side (`store: false`).
 */
export const generateImages: ImagesFunction<GoogleImagesOptions> = async (
	model: ImageModel<ImageApi>,
	context: ImagesContext,
	options?: GoogleImagesOptions,
) => {
	const output: AssistantImages = {
		api: model.api,
		provider: model.provider,
		model: model.id,
		output: [],
		stopReason: "stop",
		timestamp: Date.now(),
	};
	const timeoutMs = options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
	const startedAt = Date.now();
	try {
		const params = buildGoogleImagesRequest(model, context, options ?? {});
		const body = await postClassifierRequest(
			LABEL,
			new URL("interactions", `${model.baseUrl.replace(/\/+$/u, "")}/`),
			model,
			params,
			{ ...options, timeoutMs },
			{
				apiKeyHeader: "x-goog-api-key",
				headers: { "Api-Revision": API_REVISION },
				noRetry: (error) => {
					const http = httpFailure(error);
					return http !== undefined && failureOfBody(http.body).dailyQuota;
				},
			},
		);
		if (!isRecord(body)) throw new Error(`${LABEL} returned an unexpected response`);
		const id = safeToken(body.id);
		if (id) output.responseId = id;
		const usage = parseUsage(body.usage, model);
		if (usage) output.usage = usage;
		if (typeof body.status === "string" && body.status !== "completed") {
			const errors = Array.isArray(body.errors) ? body.errors : [];
			throw new InteractionFailure(safeToken(body.status) ?? "failed", readFailure(errors[0]));
		}
		output.output = readSteps(body.steps);
		return output;
	} catch (error) {
		const aborted = options?.signal?.aborted === true || error instanceof RetryDeadlineError;
		output.stopReason = aborted ? "aborted" : "error";
		if (error instanceof InteractionFailure) {
			output.errorMessage = error.message;
			output.error = typedFailure(200, error.failure, error.interactionStatus).toData();
			return output;
		}
		output.errorMessage = formatProviderError(normalizeProviderError(error), `${LABEL} error`);
		if (!aborted) {
			const typed = classify(error, timeoutMs, startedAt);
			if (typed) output.error = typed.toData();
		}
		return output;
	}
};
