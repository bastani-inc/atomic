import {
	findImageGenerationError,
	ImageGenerationApiError,
	type ImageGenerationError,
	ImageGenerationQuotaError,
	ImageGenerationRateLimitError,
	ImageGenerationServerError,
	ImageGenerationTimeoutError,
	ImageGenerationUserError,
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
import { RetryDeadlineError } from "../utils/retry-sleep.ts";
import { isRecord, postClassifierRequest, ResponseTooLargeError } from "./classifier-shared.ts";
import { buildGoogleImagesRequest, GOOGLE_IMAGES_SIZES, type GoogleImagesOptions } from "./google-images-options.ts";

export type { GoogleImagesOptions, GoogleImagesOutputFormat } from "./google-images-options.ts";

const LABEL = "Gemini image generation";
/** The Interactions API revision the request and response shapes follow. */
const API_REVISION = "2026-05-20";
const DEFAULT_REQUEST_TIMEOUT_MS = 600_000;
/**
 * Response limits by requested tier. Layer decomposition returns up to six full-canvas PNGs, and one 8K RGBA PNG alone
 * can pass 100 MB as base64, so only an 8K request gets the larger limit.
 */
export const GOOGLE_IMAGES_MAX_RESPONSE_BYTES = { default: 128 * 1024 * 1024, "8K": 256 * 1024 * 1024 } as const;
/** An error body only needs its code, status and details. */
export const GOOGLE_IMAGES_MAX_ERROR_RESPONSE_BYTES = 64 * 1024;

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
/** `ErrorInfo` reasons that a typed error may name. */
const KNOWN_REASONS = new Set(["API_KEY_INVALID", "API_KEY_EXPIRED", "SERVICE_DISABLED", "BILLING_DISABLED"]);
/** The canonical RPC statuses of Google APIs. */
const RPC_STATUSES = new Set([
	"CANCELLED",
	"UNKNOWN",
	"INVALID_ARGUMENT",
	"DEADLINE_EXCEEDED",
	"NOT_FOUND",
	"ALREADY_EXISTS",
	"PERMISSION_DENIED",
	"RESOURCE_EXHAUSTED",
	"FAILED_PRECONDITION",
	"ABORTED",
	"OUT_OF_RANGE",
	"UNIMPLEMENTED",
	"INTERNAL",
	"UNAVAILABLE",
	"DATA_LOSS",
	"UNAUTHENTICATED",
]);
const INTERACTION_STATUSES = new Set([
	"completed",
	"failed",
	"cancelled",
	"incomplete",
	"in_progress",
	"requires_action",
	"requires_continuation",
]);
const RASTER_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const SVG_MIME_TYPE = "image/svg+xml";
const RESPONSE_ID = /^[A-Za-z0-9_-]{1,256}$/;

function known(value: unknown, allowed: ReadonlySet<string>): string | undefined {
	return typeof value === "string" && allowed.has(value) ? value : undefined;
}

interface GoogleFailure {
	/** A known Interactions `error.code` or `ErrorInfo` reason. */
	apiCode?: string;
	/** A canonical RPC status, for example `INVALID_ARGUMENT` or `RESOURCE_EXHAUSTED`. */
	apiType?: string;
	dailyQuota: boolean;
}

function readFailure(error: unknown): GoogleFailure {
	const failure: GoogleFailure = { dailyQuota: false };
	if (!isRecord(error)) return failure;
	failure.apiCode = known(error.code, BLOCK_CODES);
	failure.apiType = known(error.status, RPC_STATUSES);
	if (!Array.isArray(error.details)) return failure;
	for (const detail of error.details) {
		if (!isRecord(detail)) continue;
		if (detail["@type"] === "type.googleapis.com/google.rpc.ErrorInfo") {
			failure.apiCode ??= known(detail.reason, KNOWN_REASONS);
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

/** The API sends an error object, or a list holding one, as the live Gemini API does for a refused key. */
function failureOfBody(body: string): GoogleFailure {
	try {
		const parsed: unknown = JSON.parse(body);
		const payload = Array.isArray(parsed) ? parsed[0] : parsed;
		return readFailure(isRecord(payload) ? payload.error : undefined);
	} catch {
		return { dailyQuota: false };
	}
}

function summary(status: number | undefined, failure: GoogleFailure, problem?: string): string {
	return [
		status === undefined ? "no HTTP response" : `HTTP ${status}`,
		...(problem ? [problem] : []),
		...(failure.apiType ? [`status ${failure.apiType}`] : []),
		...(failure.apiCode ? [`code ${failure.apiCode}`] : []),
	].join(", ");
}

function typedFailure(status: number | undefined, failure: GoogleFailure, problem?: string): ImageGenerationError {
	const detail = summary(status, failure, problem);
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

/** Translate a failed request into the typed image-generation family, by status and known identifiers only. */
function classify(error: unknown, timeoutMs: number, startedAt: number): ImageGenerationError {
	const found = findImageGenerationError(error);
	if (found) return found;
	if (error instanceof Error && error.name === "TimeoutError") {
		const cause = new Error("no HTTP response, the request timed out");
		cause.name = "TimeoutError";
		return new ImageGenerationTimeoutError({ timeoutMs, elapsedMs: Date.now() - startedAt, cause });
	}
	if (error instanceof ResponseTooLargeError) {
		return new ImageGenerationApiError({
			detail: summary(error.status, { dailyQuota: false }, `response over ${error.limitBytes} bytes`),
			status: error.status,
			retryable: false,
		});
	}
	const http = httpFailure(error);
	if (http?.status !== undefined && http.status >= 300 && http.status < 400) {
		return typedFailure(http.status, { dailyQuota: false }, "redirect refused");
	}
	if (http) return typedFailure(http.status, failureOfBody(http.body));
	return typedFailure(undefined, { dailyQuota: false });
}

/** A response with a 2xx status that still carries no image, as the request's typed failure. */
class UnusableResponse extends Error {
	readonly typed: ImageGenerationError;

	constructor(typed: ImageGenerationError) {
		super(typed.message);
		this.typed = typed;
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

function outputContent(item: unknown, svgRequested: boolean): ImagesOutputContent | undefined {
	if (!isRecord(item)) return undefined;
	if (item.type === "text" && typeof item.text === "string" && item.text.length > 0) {
		return { type: "text", text: item.text };
	}
	if (item.type !== "image" || typeof item.data !== "string" || item.data.length === 0) return undefined;
	const mimeType = item.mime_type;
	if (typeof mimeType !== "string") return undefined;
	if (RASTER_MIME_TYPES.has(mimeType) || (svgRequested && mimeType === SVG_MIME_TYPE)) {
		return { type: "image", mimeType, data: item.data };
	}
	return undefined;
}

/**
 * The output blocks of the `model_output` steps in order. Thought steps, their draft images, images of a type the
 * request did not ask for, and unknown blocks are left out.
 */
function readSteps(steps: unknown, svgRequested: boolean): ImagesOutputContent[] {
	if (!Array.isArray(steps)) {
		throw new UnusableResponse(typedFailure(200, { dailyQuota: false }, "response without steps"));
	}
	const output: ImagesOutputContent[] = [];
	for (const step of steps) {
		if (!isRecord(step) || step.type !== "model_output") continue;
		if (step.error !== undefined) {
			throw new UnusableResponse(typedFailure(200, readFailure(step.error), "model output failed"));
		}
		if (!Array.isArray(step.content)) continue;
		for (const item of step.content) {
			const block = outputContent(item, svgRequested);
			if (block) output.push(block);
		}
	}
	return output;
}

function readInteraction(body: unknown, svgRequested: boolean): ImagesOutputContent[] {
	if (!isRecord(body)) {
		throw new UnusableResponse(typedFailure(200, { dailyQuota: false }, "response that is not an object"));
	}
	if (body.status !== "completed") {
		const status = known(body.status, INTERACTION_STATUSES);
		const errors = Array.isArray(body.errors) ? body.errors : [];
		throw new UnusableResponse(
			typedFailure(200, readFailure(errors[0]), status ? `interaction ${status}` : "interaction without a status"),
		);
	}
	const output = readSteps(body.steps, svgRequested);
	const missing = svgRequested
		? !output.some((block) => block.type === "image" && block.mimeType === SVG_MIME_TYPE)
		: !output.some((block) => block.type === "image");
	if (missing) {
		const problem = svgRequested
			? "interaction completed without an SVG image"
			: "interaction completed without an image";
		const detail = summary(200, { dailyQuota: false }, problem);
		throw new UnusableResponse(new ImageGenerationUserError({ detail, status: 200, cause: new Error(detail) }));
	}
	return output;
}

/**
 * Image generation and editing with Google's Gemini image models over the Interactions API. The request is not
 * stored on Google's side (`store: false`). Results and errors carry only local text and known identifiers.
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
	if (!options?.apiKey) {
		return { ...output, stopReason: "error", errorMessage: `No API key for provider: ${model.provider}` };
	}
	try {
		const params = buildGoogleImagesRequest(model, context, options);
		const body = await postClassifierRequest(
			LABEL,
			new URL("interactions", `${model.baseUrl.replace(/\/+$/u, "")}/`),
			model,
			params,
			{ ...options, timeoutMs },
			{
				apiKeyHeader: "x-goog-api-key",
				headers: { "Api-Revision": API_REVISION },
				maxResponseBytes:
					GOOGLE_IMAGES_SIZES.get(options.size ?? "")?.tier === "8K"
						? GOOGLE_IMAGES_MAX_RESPONSE_BYTES["8K"]
						: GOOGLE_IMAGES_MAX_RESPONSE_BYTES.default,
				maxErrorResponseBytes: GOOGLE_IMAGES_MAX_ERROR_RESPONSE_BYTES,
				noRetry: (error) => {
					const http = httpFailure(error);
					return http !== undefined && failureOfBody(http.body).dailyQuota;
				},
			},
		);
		const usage = isRecord(body) ? parseUsage(body.usage, model) : undefined;
		if (usage) output.usage = usage;
		output.output = readInteraction(body, options.outputFormat === "svg");
		if (isRecord(body) && typeof body.id === "string" && RESPONSE_ID.test(body.id)) output.responseId = body.id;
		return output;
	} catch (error) {
		output.output = [];
		const aborted = options.signal?.aborted === true || error instanceof RetryDeadlineError;
		if (aborted) {
			output.stopReason = "aborted";
			output.errorMessage = `${LABEL} was aborted`;
			return output;
		}
		const typed = error instanceof UnusableResponse ? error.typed : classify(error, timeoutMs, startedAt);
		output.stopReason = "error";
		output.errorMessage = typed.message;
		output.error = typed.toData();
		return output;
	}
};
