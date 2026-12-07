import { normalizeProviderId } from "../provider-id.ts";
import type {
	AnthropicMessagesCompat,
	Api,
	AssistantMessage,
	ImageContent,
	Message,
	Model,
	TextContent,
	ToolCall,
	ToolResultMessage,
} from "../types.ts";
import { toInlineImages } from "../utils/inline-images.ts";

const NON_VISION_USER_IMAGE_PLACEHOLDER = "(image omitted: model does not support images)";
const NON_VISION_TOOL_IMAGE_PLACEHOLDER = "(tool image omitted: model does not support images)";
const NON_DOCUMENT_USER_PLACEHOLDER = "(document omitted: model does not support document input)";

function delegatesThinkingModelBinding<TApi extends Api>(model: Model<TApi>): boolean {
	if (model.api !== "anthropic-messages") return false;
	const compat = model.compat as AnthropicMessagesCompat | undefined;
	return compat?.delegatesThinkingModelBinding === true;
}

type ReasoningSource = Pick<AssistantMessage, "provider" | "api" | "model">;

function isProducedByModelCore<TApi extends Api>(message: ReasoningSource, model: Model<TApi>): boolean {
	return (
		normalizeProviderId(message.provider) === normalizeProviderId(model.provider) &&
		message.api === model.api &&
		message.model === model.id
	);
}

function canReplayReasoning<TApi extends Api>(message: ReasoningSource, model: Model<TApi>): boolean {
	if (isProducedByModelCore(message, model)) return true;
	return (
		normalizeProviderId(message.provider) === normalizeProviderId(model.provider) &&
		message.api === model.api &&
		delegatesThinkingModelBinding(model)
	);
}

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

function hasBlockType(content: readonly { type: string }[], type: string): boolean {
	for (let i = 0; i < content.length; i++) {
		if (content[i]!.type === type) return true;
	}
	return false;
}

function downgradeMessageImagesAndDocuments(msg: Message, supportsImages: boolean, supportsPdf: boolean): Message {
	let current: Message = msg.content == null ? ({ ...msg, content: [] } as Message) : msg;

	if (supportsImages) {
		if (current.role === "toolResult") {
			const content = toInlineImages(current.content);
			if (content !== current.content) current = { ...current, content };
		} else if (current.role === "user" && Array.isArray(current.content)) {
			const content = toInlineImages(current.content);
			if (content !== current.content) current = { ...current, content };
		}
	} else {
		if (current.role === "user" && Array.isArray(current.content) && hasBlockType(current.content, "image")) {
			current = {
				...current,
				content: replaceImagesWithPlaceholder(current.content, NON_VISION_USER_IMAGE_PLACEHOLDER),
			};
		} else if (current.role === "toolResult" && hasBlockType(current.content, "image")) {
			current = {
				...current,
				content: replaceImagesWithPlaceholder(current.content, NON_VISION_TOOL_IMAGE_PLACEHOLDER),
			};
		}
	}

	if (
		!supportsPdf &&
		current.role === "user" &&
		Array.isArray(current.content) &&
		hasBlockType(current.content, "document")
	) {
		const content: (TextContent | ImageContent)[] = [];
		let previousWasPlaceholder = false;
		for (const block of current.content) {
			if (block.type === "document") {
				if (!previousWasPlaceholder) content.push({ type: "text", text: NON_DOCUMENT_USER_PLACEHOLDER });
				previousWasPlaceholder = true;
				continue;
			}
			content.push(block);
			previousWasPlaceholder = block.type === "text" && block.text === NON_DOCUMENT_USER_PLACEHOLDER;
		}
		current = { ...current, content };
	}

	return current;
}

export interface TransformSegmentState {
	readonly toolCallIdMap: ReadonlyMap<string, string> | undefined;
	readonly droppedToolCallIds: ReadonlySet<string> | undefined;
}

export interface TransformSegmentResult {
	readonly messages: Message[];
	readonly state: TransformSegmentState;
}

/**
 * Run `transformMessages` over a contiguous segment `messages` resuming `incomingState`.
 *
 * When `abortOnNewDroppedToolCall` is `true` (resuming past a cached prefix), returns `undefined`
 * if any assistant `fallback` block in `messages` introduces a dropped tool call id not already in
 * `incomingState.droppedToolCallIds`, so the caller fails closed to a full rebuild that can filter
 * any matching earlier `toolResult`.
 */
export function transformMessageSegment<TApi extends Api>(
	messages: readonly Message[],
	model: Model<TApi>,
	normalizeToolCallId: ((id: string, model: Model<TApi>, source: AssistantMessage) => string) | undefined,
	incomingState: TransformSegmentState | undefined,
	abortOnNewDroppedToolCall: boolean,
): TransformSegmentResult | undefined {
	const supportsImages = model.input.includes("image");
	const supportsPdf = model.input.includes("pdf");

	let toolCallIdMap: Map<string, string> | undefined;
	const getToolCallId = (id: string): string | undefined =>
		toolCallIdMap !== undefined ? toolCallIdMap.get(id) : incomingState?.toolCallIdMap?.get(id);
	const setToolCallId = (original: string, normalized: string): void => {
		if (toolCallIdMap === undefined) {
			toolCallIdMap = incomingState?.toolCallIdMap ? new Map(incomingState.toolCallIdMap) : new Map();
		}
		toolCallIdMap.set(original, normalized);
	};

	let droppedToolCallIds: Set<string> | undefined;
	const hasDroppedToolCallId = (id: string): boolean =>
		droppedToolCallIds !== undefined
			? droppedToolCallIds.has(id)
			: (incomingState?.droppedToolCallIds?.has(id) ?? false);
	const addDroppedToolCallId = (id: string): boolean => {
		if (abortOnNewDroppedToolCall && !hasDroppedToolCallId(id)) return false;
		if (droppedToolCallIds === undefined) {
			droppedToolCallIds = incomingState?.droppedToolCallIds ? new Set(incomingState.droppedToolCallIds) : new Set();
		}
		droppedToolCallIds.add(id);
		return true;
	};

	const transformed: Message[] = new Array(messages.length);

	for (let index = 0; index < messages.length; index++) {
		const msg = downgradeMessageImagesAndDocuments(messages[index]!, supportsImages, supportsPdf);

		if (msg.role === "system" || msg.role === "user") {
			transformed[index] = msg;
			continue;
		}

		if (msg.role === "toolResult") {
			const normalizedId = getToolCallId(msg.toolCallId);
			transformed[index] =
				normalizedId && normalizedId !== msg.toolCallId ? { ...msg, toolCallId: normalizedId } : msg;
			continue;
		}

		if (msg.role === "assistant") {
			const assistantMsg = msg as AssistantMessage;
			const isSameModel = isProducedByModelCore(assistantMsg, model);
			const preservesThinking = canReplayReasoning(assistantMsg, model);

			let finalFallbackIndex = -1;
			for (let i = assistantMsg.content.length - 1; i >= 0; i--) {
				if (assistantMsg.content[i]!.type === "fallback") {
					finalFallbackIndex = i;
					break;
				}
			}

			let contentChanged = false;
			let transformedContent: AssistantMessage["content"] | undefined;
			const srcContent = assistantMsg.content;

			for (let blockIndex = 0; blockIndex < srcContent.length; blockIndex++) {
				const block = srcContent[blockIndex]!;
				const precedesFallbackBoundary = finalFallbackIndex >= 0 && blockIndex < finalFallbackIndex;
				let outBlock: AssistantMessage["content"][number] | undefined = block;

				if (block.type === "fallback") {
					outBlock = block;
				} else if (block.type === "thinking") {
					if (precedesFallbackBoundary || !preservesThinking) {
						outBlock = undefined;
					} else if (block.redacted || block.thinkingSignature) {
						outBlock = block;
					} else if (!block.thinking || block.thinking.trim() === "") {
						outBlock = undefined;
					} else {
						outBlock = block;
					}
				} else if (block.type === "text") {
					if (
						block.anthropicProgressSignature !== undefined &&
						model.api === "anthropic-messages" &&
						preservesThinking
					) {
						outBlock = precedesFallbackBoundary ? undefined : block;
					} else if (isSameModel) {
						outBlock = block;
					} else {
						outBlock = {
							type: "text" as const,
							text: block.text,
						};
					}
				} else if (block.type === "toolCall") {
					if (precedesFallbackBoundary) {
						if (!addDroppedToolCallId(block.id)) return undefined;
						outBlock = undefined;
					} else {
						const toolCall = block as ToolCall;
						let normalizedToolCall: ToolCall = toolCall;

						if (!isSameModel && toolCall.thoughtSignature) {
							normalizedToolCall = { ...toolCall };
							delete (normalizedToolCall as { thoughtSignature?: string }).thoughtSignature;
						}

						if (!isSameModel && normalizeToolCallId) {
							const normalizedId = normalizeToolCallId(toolCall.id, model, assistantMsg);
							if (normalizedId !== toolCall.id) {
								setToolCallId(toolCall.id, normalizedId);
								normalizedToolCall = { ...normalizedToolCall, id: normalizedId };
							}
						}

						outBlock = normalizedToolCall;
					}
				}

				if (outBlock !== block) {
					if (!contentChanged) {
						contentChanged = true;
						transformedContent = srcContent.slice(0, blockIndex);
					}
					if (outBlock !== undefined) transformedContent!.push(outBlock);
				} else if (contentChanged) {
					transformedContent!.push(block);
				}
			}

			transformed[index] = contentChanged
				? {
						...assistantMsg,
						content: transformedContent!,
					}
				: assistantMsg;
			continue;
		}

		transformed[index] = msg;
	}

	const activeDropped = droppedToolCallIds ?? incomingState?.droppedToolCallIds;
	const boundaryFiltered =
		!activeDropped || activeDropped.size === 0
			? transformed
			: transformed.filter((msg) => msg.role !== "toolResult" || !activeDropped.has(msg.toolCallId));

	const result: Message[] = [];
	let pendingToolCalls: ToolCall[] = [];
	let existingToolResultIds: Set<string> | undefined;
	const heldSystemMessages: Message[] = [];

	const closePendingToolCalls = () => {
		if (pendingToolCalls.length > 0) {
			for (let i = 0; i < pendingToolCalls.length; i++) {
				const tc = pendingToolCalls[i]!;
				if (!existingToolResultIds?.has(tc.id)) {
					result.push({
						role: "toolResult",
						toolCallId: tc.id,
						toolName: tc.name,
						content: [{ type: "text", text: "No result provided" }],
						isError: true,
						timestamp: Date.now(),
					} as ToolResultMessage);
				}
			}
			pendingToolCalls = [];
			existingToolResultIds = undefined;
		}
		if (heldSystemMessages.length > 0) {
			for (let i = 0; i < heldSystemMessages.length; i++) result.push(heldSystemMessages[i]!);
			heldSystemMessages.length = 0;
		}
	};

	for (let i = 0; i < boundaryFiltered.length; i++) {
		const msg = boundaryFiltered[i]!;

		if (msg.role === "assistant") {
			closePendingToolCalls();
			const assistantMsg = msg as AssistantMessage;
			if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
				continue;
			}
			for (let b = 0; b < assistantMsg.content.length; b++) {
				const block = assistantMsg.content[b]!;
				if (block.type === "toolCall") {
					pendingToolCalls.push(block);
				}
			}
			result.push(msg);
		} else if (msg.role === "toolResult") {
			if (pendingToolCalls.length > 0) {
				existingToolResultIds ??= new Set();
				existingToolResultIds.add(msg.toolCallId);
			}
			result.push(msg);
		} else if (msg.role === "system") {
			if (pendingToolCalls.length > 0) {
				heldSystemMessages.push(msg);
			} else {
				result.push(msg);
			}
		} else if (msg.role === "user") {
			closePendingToolCalls();
			result.push(msg);
		} else {
			result.push(msg);
		}
	}

	closePendingToolCalls();

	return {
		messages: result,
		state: {
			toolCallIdMap: toolCallIdMap ?? incomingState?.toolCallIdMap,
			droppedToolCallIds: activeDropped && activeDropped.size > 0 ? activeDropped : undefined,
		},
	};
}
