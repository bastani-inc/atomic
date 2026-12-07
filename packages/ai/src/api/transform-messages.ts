import { transformMessageSegment } from "../internal/transform-messages-core.ts";
import { normalizeProviderId } from "../provider-id.ts";
import type { Api, AssistantMessage, ImageContent, Message, Model, TextContent, ToolResultMessage } from "../types.ts";

const ERROR_TOOL_IMAGE_PLACEHOLDER = "(image attached after the tool results)";

type ReasoningSource = Pick<AssistantMessage, "provider" | "api" | "model">;

/** Whether `model` is the model that produced `message`: same provider, API, and model ID. */
export function isProducedByModel<TApi extends Api>(message: ReasoningSource, model: Model<TApi>): boolean {
	return (
		normalizeProviderId(message.provider) === normalizeProviderId(model.provider) &&
		message.api === model.api &&
		message.model === model.id
	);
}

/** An error tool result split into a text-only result and the images to send after the tool results. */
export interface SplitErrorToolResult {
	/** The result content with each run of images replaced by a note. */
	content: TextContent[];
	/** Text naming the tool call, to send before `images`. */
	caption: string;
	images: ImageContent[];
}

/**
 * Split the images out of an error tool result, for APIs that reject images in error results
 * (Anthropic, and Claude on Bedrock). Send the returned content as the tool result and the caption and
 * images after all tool results of the turn, in the same user message. Returns undefined for results
 * that need no split (#10794).
 */
export function splitErrorToolResultImages(msg: ToolResultMessage): SplitErrorToolResult | undefined {
	if (!msg.isError) return undefined;
	const images = msg.content.filter((block): block is ImageContent => block.type === "image");
	if (images.length === 0) return undefined;
	return {
		content: replaceImagesWithPlaceholder(msg.content, ERROR_TOOL_IMAGE_PLACEHOLDER),
		caption: `Images from the error result of tool call ${msg.toolCallId} (${msg.toolName}):`,
		images,
	};
}

// Preserves the caller's block union minus images, so a user message keeps its document blocks
// while a tool result — which cannot carry one — keeps its narrower type.
function replaceImagesWithPlaceholder<TBlock extends { type: string }>(
	content: TBlock[],
	placeholder: string,
): (Exclude<TBlock, ImageContent> | TextContent)[] {
	const result: (Exclude<TBlock, ImageContent> | TextContent)[] = [];
	let previousWasPlaceholder = false;

	for (const block of content) {
		if (block.type === "image") {
			if (!previousWasPlaceholder) {
				result.push({ type: "text", text: placeholder });
			}
			previousWasPlaceholder = true;
			continue;
		}

		const kept = block as Exclude<TBlock, ImageContent>;
		result.push(kept);
		previousWasPlaceholder = kept.type === "text" && (kept as unknown as TextContent).text === placeholder;
	}

	return result;
}

/**
 * Normalize tool call ID for cross-provider compatibility.
 * OpenAI Responses API generates IDs that are 450+ chars with special characters like `|`.
 * Anthropic APIs require IDs matching ^[a-zA-Z0-9_-]+$ (max 64 chars).
 */
export function transformMessages<TApi extends Api>(
	messages: Message[],
	model: Model<TApi>,
	normalizeToolCallId?: (id: string, model: Model<TApi>, source: AssistantMessage) => string,
): Message[] {
	return transformMessageSegment(messages, model, normalizeToolCallId, undefined, false)!.messages;
}
