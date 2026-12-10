import { ImageGenerationConfigError, type ImageGenerationConfigReason } from "../image-generation-error.ts";
import type { ImageApi, ImageModel, ImagesContext, ImagesInputImage, ImagesOptions } from "../types.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";

export type GoogleImagesOutputFormat = "png" | "jpeg" | "svg";

/** The resolution tiers of Google's image models: `1K` is the default, `8K` is documented for `gemini-nano-banana-3`. */
export type GoogleImagesTier = "1K" | "2K" | "4K" | "8K";

const TIERS = ["1K", "2K", "4K", "8K"] as const satisfies readonly GoogleImagesTier[];

/**
 * Google's size table for image output, by aspect ratio and tier, from the Gemini API image generation guide
 * (https://ai.google.dev/gemini-api/docs/image-generation#aspect-ratios-and-image-size). `1:4`, `4:1`, `1:8` and
 * `8:1` are documented for `gemini-nano-banana-3`, `gemini-nano-banana-2.1` and `gemini-3.1-flash-image`.
 */
const SIZE_TABLE: Readonly<Record<string, readonly [string, string, string, string]>> = {
	"1:1": ["1024x1024", "2048x2048", "4096x4096", "8192x8192"],
	"1:4": ["512x2048", "1024x4096", "2048x8192", "4096x16384"],
	"1:8": ["352x2816", "704x5632", "1408x11264", "2816x22528"],
	"2:3": ["832x1248", "1664x2496", "3328x4992", "6656x9984"],
	"3:2": ["1248x832", "2496x1664", "4992x3328", "9984x6656"],
	"3:4": ["864x1152", "1752x2336", "3504x4672", "7008x9344"],
	"4:1": ["2048x512", "4096x1024", "8192x2048", "16384x4096"],
	"4:3": ["1152x864", "2336x1752", "4672x3504", "9344x7008"],
	"4:5": ["895x1120", "1817x2272", "3634x4544", "7268x9088"],
	"5:4": ["1120x895", "2272x1817", "4544x3634", "9088x7268"],
	"8:1": ["2816x352", "5632x704", "11264x1408", "22528x2816"],
	"9:16": ["756x1344", "1530x2720", "3060x5440", "6120x10880"],
	"16:9": ["1344x756", "2720x1530", "5440x3060", "10880x6120"],
	"21:9": ["1493x640", "3061x1312", "6122x2624", "12244x5248"],
};

const EXTENDED_RATIOS = new Set(["1:4", "4:1", "1:8", "8:1"]);

/** Each `size` a request can name, and the aspect ratio and tier it asks Google for. */
export const GOOGLE_IMAGES_SIZES: ReadonlyMap<string, { aspectRatio: string; tier: GoogleImagesTier }> = new Map(
	Object.entries(SIZE_TABLE).flatMap(([aspectRatio, sizes]) =>
		sizes.map((size, index) => [size, { aspectRatio, tier: TIERS[index]! }] as const),
	),
);

/**
 * Request options for Google's image models. Each field is sent only when set.
 *
 * Image blocks go to the model in order with the text, as references; the first is the image to edit. Image roles
 * (`markup`, `mask`) are not supported: Google's masks are binary PNGs, not alpha masks.
 */
export interface GoogleImagesOptions extends ImagesOptions {
	/**
	 * `auto`, or a `WIDTHxHEIGHT` from {@link GOOGLE_IMAGES_SIZES}. The size picks Google's aspect ratio and
	 * resolution tier; the model decides the exact pixels, which can differ slightly from the table by model.
	 */
	size?: "auto" | (string & {});
	/** Google's image models return one image per request, so only `1` is accepted. */
	n?: number;
	/** `transparent` asks for an RGBA PNG and needs `png` output. Documented for `gemini-nano-banana-3`. */
	background?: "transparent" | "opaque" | "auto";
	/** `svg` returns a layered SVG and a PNG preview, and needs a model that supports it (`gemini-nano-banana-3`). */
	outputFormat?: GoogleImagesOutputFormat;
	/** How much the model thinks before rendering, sent as `thinking_level`: `low` is Google's `minimal`. */
	complexity?: "low" | "medium" | "high";
}

type ThinkingLevel = "minimal" | "medium" | "high";

/** What one built-in model accepts, from Google's image generation guide and pricing page (read 2026-12-10). */
interface GoogleImageModelLimits {
	tiers: readonly GoogleImagesTier[];
	/** `1:4`, `4:1`, `1:8` and `8:1`. */
	extendedRatios: boolean;
	background: boolean;
	thinkingLevels: readonly ThinkingLevel[];
}

const ALL_LEVELS = ["minimal", "medium", "high"] as const satisfies readonly ThinkingLevel[];
const FLASH_LEVELS = ["minimal", "high"] as const satisfies readonly ThinkingLevel[];

/** Limits of the built-in models. A model registered under another id is checked by its capabilities only. */
export const GOOGLE_IMAGE_MODEL_LIMITS: Readonly<Record<string, GoogleImageModelLimits>> = {
	"gemini-nano-banana-3": {
		tiers: ["1K", "2K", "4K", "8K"],
		extendedRatios: true,
		background: true,
		thinkingLevels: ALL_LEVELS,
	},
	"gemini-nano-banana-2.1": {
		tiers: ["1K", "2K", "4K"],
		extendedRatios: true,
		background: false,
		thinkingLevels: ALL_LEVELS,
	},
	"gemini-3.1-flash-image": {
		tiers: ["1K", "2K", "4K"],
		extendedRatios: true,
		background: false,
		thinkingLevels: FLASH_LEVELS,
	},
	"gemini-3.1-flash-lite-image": {
		tiers: ["1K", "2K", "4K"],
		extendedRatios: false,
		background: false,
		thinkingLevels: FLASH_LEVELS,
	},
	"gemini-3-pro-image": { tiers: ["1K", "2K", "4K"], extendedRatios: false, background: false, thinkingLevels: [] },
	"gemini-2.5-flash-image": { tiers: ["1K"], extendedRatios: false, background: false, thinkingLevels: [] },
};

const THINKING_LEVELS: Readonly<Record<NonNullable<GoogleImagesOptions["complexity"]>, ThinkingLevel>> = {
	low: "minimal",
	medium: "medium",
	high: "high",
};

const MIME_TYPES: Readonly<Record<"png" | "jpeg", string>> = { png: "image/png", jpeg: "image/jpeg" };

export type GoogleImagesWireContent =
	| { type: "text"; text: string }
	| { type: "image"; mime_type: string; data: string };

export interface GoogleImagesWireImageFormat {
	type: "image";
	aspect_ratio?: string;
	image_size?: string;
	mime_type?: string;
	background?: string;
}

/** The body of an Interactions API request for image output. */
export interface GoogleImagesWireParams {
	model: string;
	input: GoogleImagesWireContent[];
	/** Always `false`: the request is not stored on Google's side and no later turn continues it. */
	store: false;
	response_modalities?: ("text" | "image")[];
	response_format?: GoogleImagesWireImageFormat | [{ type: "text" }, GoogleImagesWireImageFormat];
	generation_config?: { thinking_level?: ThinkingLevel; image_config?: { task: "svg_layering" } };
}

/** Options other image APIs take that Google's image models have no equivalent for, with what to do instead. */
const UNSUPPORTED_OPTIONS: Readonly<Record<string, string>> = {
	quality: "Remove quality; use complexity to trade quality for latency, or size to choose the resolution.",
	outputCompression: 'Remove outputCompression; choose outputFormat "png" or "jpeg".',
	frameCount: "Remove frameCount: Google's image models return still images.",
	frameDurationMs: "Remove frameDurationMs: Google's image models return still images.",
	svg: 'Remove svg; set outputFormat to "svg" on a model that supports it.',
	moderation: "Remove moderation: Google applies its own safety filters.",
	safetyIdentifier: "Remove safetyIdentifier: Google's image API has no end-user identifier.",
};

function fail(
	model: ImageModel<ImageApi>,
	field: string,
	reason: ImageGenerationConfigReason,
	detail: string,
	hint: string,
	related?: string,
): never {
	throw new ImageGenerationConfigError({ model: model.id, field, reason, related, detail, hint });
}

function checkOptions(model: ImageModel<ImageApi>, options: GoogleImagesOptions): void {
	for (const [field, hint] of Object.entries(UNSUPPORTED_OPTIONS)) {
		if ((options as Record<string, unknown>)[field] !== undefined) {
			fail(model, field, "unsupported-by-model", `${model.id} does not support ${field}`, hint);
		}
	}
	if (options.n !== undefined && options.n !== 1) {
		fail(
			model,
			"n",
			"unsupported-by-model",
			`${model.id} returns one image per request`,
			"Leave n out or set it to 1, and call generateImages once for each image.",
		);
	}
	const format = options.outputFormat;
	if (format !== undefined && format !== "png" && format !== "jpeg" && format !== "svg") {
		fail(
			model,
			"outputFormat",
			"unsupported-by-model",
			`${model.id} does not support ${format} output`,
			'Set outputFormat to "png" or "jpeg".',
		);
	}
	if (format === "svg" && model.capabilities?.svg !== true) {
		fail(
			model,
			"outputFormat",
			"unsupported-by-model",
			`${model.id} does not support svg output`,
			"Use gemini-nano-banana-3 for SVG output.",
		);
	}
	if (options.complexity !== undefined && model.capabilities?.complexity !== true) {
		fail(
			model,
			"complexity",
			"unsupported-by-model",
			`${model.id} does not support complexity`,
			"Use gemini-nano-banana-3, gemini-nano-banana-2.1, gemini-3.1-flash-image or gemini-3.1-flash-lite-image.",
		);
	}
	if (options.background === "transparent" && format !== undefined && format !== "png") {
		fail(
			model,
			"background",
			"conflicts-with-option",
			"transparent backgrounds require png output",
			'Set outputFormat to "png" or remove it, or remove the transparent background.',
			"outputFormat",
		);
	}
	if (options.size !== undefined && options.size !== "auto" && !GOOGLE_IMAGES_SIZES.has(options.size)) {
		fail(
			model,
			"size",
			"out-of-range",
			`size must be "auto" or a size from Google's size table`,
			'Set size to "auto" or a listed size, for example "1024x1024" (1:1), "1344x756" (16:9) or "2048x2048" (1:1, 2K).',
		);
	}
	checkModelLimits(model, options);
}

function checkModelLimits(model: ImageModel<ImageApi>, options: GoogleImagesOptions): void {
	const limits = GOOGLE_IMAGE_MODEL_LIMITS[model.id];
	if (!limits) return;
	const size = options.size === undefined ? undefined : GOOGLE_IMAGES_SIZES.get(options.size);
	if (size && !limits.tiers.includes(size.tier)) {
		fail(
			model,
			"size",
			"unsupported-by-model",
			`${model.id} does not support ${size.tier} output`,
			`Choose a ${limits.tiers.join(", ")} size from Google's size table.`,
		);
	}
	if (size && EXTENDED_RATIOS.has(size.aspectRatio) && !limits.extendedRatios) {
		fail(
			model,
			"size",
			"unsupported-by-model",
			`${model.id} does not support the ${size.aspectRatio} aspect ratio`,
			"Choose a size with another aspect ratio, or use gemini-nano-banana-3, gemini-nano-banana-2.1 or gemini-3.1-flash-image.",
		);
	}
	if (options.background !== undefined && !limits.background) {
		fail(
			model,
			"background",
			"unsupported-by-model",
			`${model.id} does not support background`,
			"Remove background, or use gemini-nano-banana-3.",
		);
	}
	const level = options.complexity === undefined ? undefined : THINKING_LEVELS[options.complexity];
	if (level !== undefined && limits.thinkingLevels.length > 0 && !limits.thinkingLevels.includes(level)) {
		fail(
			model,
			"complexity",
			"unsupported-by-model",
			`${model.id} does not support complexity "${options.complexity}"`,
			'Set complexity to "low" or "high".',
		);
	}
}

function checkInput(model: ImageModel<ImageApi>, context: ImagesContext): void {
	const role = context.input.find(
		(item): item is ImagesInputImage => item.type === "image" && item.role !== undefined,
	)?.role;
	if (role === undefined) return;
	fail(
		model,
		"input",
		"unsupported-by-model",
		`${model.id} does not support images with role "${role}"`,
		role === "markup"
			? "Send the annotated image without a role as a reference, and say in the prompt what the markup marks."
			: "Remove the mask image and describe the region to edit in the prompt.",
		role,
	);
}

function imageFormat(options: GoogleImagesOptions): GoogleImagesWireImageFormat | undefined {
	const size =
		options.size === undefined || options.size === "auto" ? undefined : GOOGLE_IMAGES_SIZES.get(options.size);
	const format: GoogleImagesWireImageFormat = {
		type: "image",
		...(size ? { aspect_ratio: size.aspectRatio } : {}),
		...(size && size.tier !== "1K" ? { image_size: size.tier } : {}),
		...(options.outputFormat === "png" || options.outputFormat === "jpeg"
			? { mime_type: MIME_TYPES[options.outputFormat] }
			: {}),
		...(options.background !== undefined ? { background: options.background } : {}),
	};
	return Object.keys(format).length > 1 ? format : undefined;
}

/**
 * Build the Interactions API request for an image call, and throw an {@link ImageGenerationConfigError} naming the
 * first option or input Google's image models cannot take, before anything is sent.
 */
export function buildGoogleImagesRequest(
	model: ImageModel<ImageApi>,
	context: ImagesContext,
	options: GoogleImagesOptions,
): GoogleImagesWireParams {
	checkOptions(model, options);
	checkInput(model, context);
	const svg = options.outputFormat === "svg";
	const format = imageFormat(options);
	const thinkingLevel = options.complexity === undefined ? undefined : THINKING_LEVELS[options.complexity];
	const generationConfig = {
		...(thinkingLevel ? { thinking_level: thinkingLevel } : {}),
		...(svg ? { image_config: { task: "svg_layering" as const } } : {}),
	};
	return {
		model: model.id,
		input: context.input.map(
			(item): GoogleImagesWireContent =>
				item.type === "text"
					? { type: "text", text: sanitizeSurrogates(item.text) }
					: { type: "image", mime_type: item.mimeType, data: item.data },
		),
		store: false,
		...(svg ? { response_modalities: ["text", "image"] as ("text" | "image")[] } : {}),
		...(format
			? {
					response_format:
						!svg && model.output.includes("text")
							? ([{ type: "text" }, format] as [{ type: "text" }, GoogleImagesWireImageFormat])
							: format,
				}
			: {}),
		...(Object.keys(generationConfig).length > 0 ? { generation_config: generationConfig } : {}),
	};
}
