import type { AgentTool } from "@bastani/atomic-agent-core";
import { type Static, Type } from "@bastani/atomic-ai/utils/typebox/index";
import { constants } from "fs";
import { access as fsAccess, readFile as fsReadFile, writeFile as fsWriteFile } from "fs/promises";
import { splitBom } from "../../utils/text.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { withBuiltinToolBlockRenderers } from "./builtin-renderers.js";
import {
	applyEditsToNormalizedContent,
	applyReplacementsToOriginal,
	decodeUtf8ForEdit,
	type Edit,
	generateEditDiff,
	normalizeToLF,
} from "./edit-diff.ts";
import { withResolvingFileMutationQueue } from "./file-mutation-queue.ts";
import { EditInputError, EditTargetError, FileToolAbortedError } from "./file-tool-errors.ts";
import { refuseOpenDatabaseFile } from "./open-store-files.ts";
import { resolveToCwdAsync } from "./path-utils.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const replaceEditSchema = Type.Object(
	{
		oldText: Type.String({
			description:
				"Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.",
		}),
		newText: Type.String({ description: "Replacement text for this targeted edit." }),
	},
	{},
);

const editSchema = Type.Object(
	{
		path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
		edits: Type.Array(replaceEditSchema, {
			description:
				"One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
		}),
	},
	{},
);

export const editToolSystemPromptContribution = {
	snippet: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
	guidelines: [
		"Use edit for targeted changes. Batch changes to one file in a single call.",
		"Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
	],
} as const;

export type EditToolInput = Static<typeof editSchema>;
type LegacyEditToolInput = EditToolInput & {
	oldText?: unknown;
	newText?: unknown;
};

type SingleEditInput = { oldText: string; newText: string };

function isSingleEditInput(value: unknown): value is SingleEditInput {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}

	const edit = value as Record<string, unknown>;
	return typeof edit.oldText === "string" && typeof edit.newText === "string";
}

export interface EditToolDetails {
	/** Display-oriented diff of the changes made */
	diff: string;
	/** Standard unified patch of the changes made */
	patch: string;
	/** Line number of the first change in the new file (for editor navigation) */
	firstChangedLine?: number;
}

/**
 * Pluggable operations for the edit tool.
 * Override these to delegate file editing to remote systems (for example SSH).
 */
export interface EditOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/** Write content to a file */
	writeFile: (absolutePath: string, content: string) => Promise<void>;
	/** Check if file is readable and writable (throw if not) */
	access: (absolutePath: string) => Promise<void>;
}

const defaultEditOperations: EditOperations = {
	readFile: async (path) => {
		await refuseOpenDatabaseFile(path, "write");
		return fsReadFile(path);
	},
	writeFile: async (path, content) => {
		await refuseOpenDatabaseFile(path, "write");
		await fsWriteFile(path, content, "utf-8");
	},
	access: (path) => fsAccess(path, constants.R_OK | constants.W_OK),
};

export interface EditToolOptions {
	/** Custom operations for file editing. Default: local filesystem */
	operations?: EditOperations;
}

function prepareEditArguments(input: unknown): EditToolInput {
	if (!input || typeof input !== "object") {
		return input as EditToolInput;
	}

	const args = input as Record<string, unknown>;

	// Some models (Opus 4.6, GLM-5.1) send edits as a JSON string instead of an array.
	// Others send a single edit object instead of a one-element edits array.
	if (typeof args.edits === "string") {
		try {
			const parsed = JSON.parse(args.edits);
			if (Array.isArray(parsed)) {
				args.edits = parsed;
			} else if (isSingleEditInput(parsed)) {
				args.edits = [parsed];
			}
		} catch {}
	} else if (isSingleEditInput(args.edits)) {
		args.edits = [args.edits];
	}

	const legacy = args as LegacyEditToolInput;
	if (typeof legacy.oldText !== "string" || typeof legacy.newText !== "string") {
		return args as EditToolInput;
	}

	const edits = Array.isArray(legacy.edits) ? [...legacy.edits] : [];
	edits.push({ oldText: legacy.oldText, newText: legacy.newText });
	const { oldText: _oldText, newText: _newText, ...rest } = legacy;
	return { ...rest, edits } as EditToolInput;
}

function validateEditInput(input: EditToolInput): { path: string; edits: Edit[] } {
	if (!Array.isArray(input.edits) || input.edits.length === 0) {
		throw new EditInputError(
			"edits-empty",
			"Edit tool input is invalid. edits must contain at least one replacement.",
			{ path: input.path, totalEdits: 0 },
		);
	}
	return { path: input.path, edits: input.edits };
}

export function createEditToolDefinition(
	cwd: string,
	options?: EditToolOptions,
): ToolDefinition<typeof editSchema, EditToolDetails | undefined> {
	const ops = options?.operations ?? defaultEditOperations;
	return withBuiltinToolBlockRenderers<ToolDefinition<typeof editSchema, EditToolDetails | undefined>>({
		name: "edit",
		label: "edit",
		// Atomic: same-message ordering. A later call in one assistant message waits for this edit.
		concurrency: "exclusive",
		description:
			"Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.",
		promptSnippet: editToolSystemPromptContribution.snippet,
		promptGuidelines: [...editToolSystemPromptContribution.guidelines],
		parameters: editSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		prepareArguments: prepareEditArguments,
		async execute(_toolCallId, input: EditToolInput, signal?: AbortSignal, _onUpdate?, ctx?: ExtensionContext) {
			const { path, edits } = validateEditInput(input);
			return withResolvingFileMutationQueue(
				() => resolveToCwdAsync(path, ctx?.cwd || cwd),
				async (absolutePath) => {
					// Do not reject from an abort event listener here: that would release the
					// mutation queue while an in-flight filesystem operation may still finish.
					// Checking signal.aborted after each await observes the same aborts while
					// keeping the queue locked until the current operation has settled.
					const throwIfAborted = (): void => {
						if (signal?.aborted) throw new FileToolAbortedError(signal.reason);
					};

					throwIfAborted();

					// Check if file exists.
					try {
						await ops.access(absolutePath);
					} catch (error: unknown) {
						throwIfAborted();
						const errnoCode = error instanceof Error && "code" in error ? String(error.code) : undefined;
						const errorMessage = errnoCode !== undefined ? `Error code: ${errnoCode}` : String(error);
						throw new EditTargetError(
							"target-inaccessible",
							`Could not edit file: ${path}. ${errorMessage}.`,
							{ path, ...(errnoCode !== undefined ? { errnoCode } : {}) },
							{ cause: error },
						);
					}
					throwIfAborted();

					// Read the file.
					const buffer = await ops.readFile(absolutePath);
					throwIfAborted();
					const rawContent = decodeUtf8ForEdit(buffer, path);

					// Strip BOM before matching. The model will not include an invisible BOM in oldText.
					const { bom, text: content } = splitBom(rawContent);
					const normalizedContent = normalizeToLF(content);
					const { baseContent, newContent, replacements } = applyEditsToNormalizedContent(
						normalizedContent,
						edits,
						path,
					);
					// Diff the applied replacements, including any indentation adjustment. This is also the diff
					// that tool_result hooks receive. Compute it before writing, so a diff error leaves the file unchanged.
					const editDiff = generateEditDiff(path, baseContent, newContent, replacements);
					throwIfAborted();

					// Splice into the original text, so untouched lines keep their line endings. Without any CR
					// the original is the normalized text, and the normalized result is already final.
					const finalContent =
						bom +
						(content === normalizedContent ? newContent : applyReplacementsToOriginal(content, replacements));
					await ops.writeFile(absolutePath, finalContent);
					throwIfAborted();

					return {
						content: [
							{
								type: "text",
								text: `Successfully replaced ${edits.length} block(s) in ${path}.`,
							},
						],
						details: editDiff,
					};
				},
			);
		},
	});
}

export function createEditTool(cwd: string, options?: EditToolOptions): AgentTool<typeof editSchema> {
	return wrapToolDefinition(createEditToolDefinition(cwd, options));
}
