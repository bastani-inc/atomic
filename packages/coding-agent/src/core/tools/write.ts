import type { AgentTool } from "@bastani/atomic-agent-core";
import { type Static, Type } from "@bastani/atomic-ai/utils/typebox/index";
import { mkdir as fsMkdir, writeFile as fsWriteFile } from "fs/promises";
import { dirname } from "path";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { withBuiltinToolBlockRenderers } from "./builtin-renderers.js";
import { withResolvingFileMutationQueue } from "./file-mutation-queue.ts";
import { FileToolAbortedError } from "./file-tool-errors.ts";
import { refuseOpenDatabaseFile } from "./open-store-files.ts";
import { resolveToCwdAsync } from "./path-utils.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const writeSchema = Type.Object({
	path: Type.String({ description: "Path to the file to write (relative or absolute)" }),
	content: Type.String({ description: "Content to write to the file" }),
});

export const writeToolSystemPromptContribution = {
	snippet: "Create or overwrite files",
	guidelines: ["Use write only for new files or complete rewrites."],
} as const;

export type WriteToolInput = Static<typeof writeSchema>;

/**
 * Pluggable operations for the write tool.
 * Override these to delegate file writing to remote systems (for example SSH).
 */
export interface WriteOperations {
	/** Write content to a file */
	writeFile: (absolutePath: string, content: string) => Promise<void>;
	/** Create directory recursively */
	mkdir: (dir: string) => Promise<void>;
}

const defaultWriteOperations: WriteOperations = {
	writeFile: async (path, content) => {
		await refuseOpenDatabaseFile(path, "write");
		await fsWriteFile(path, content, "utf-8");
	},
	mkdir: (dir) => fsMkdir(dir, { recursive: true }).then(() => {}),
};

export interface WriteToolOptions {
	/** Custom operations for file writing. Default: local filesystem */
	operations?: WriteOperations;
}

export function createWriteToolDefinition(
	cwd: string,
	options?: WriteToolOptions,
): ToolDefinition<typeof writeSchema, undefined> {
	const ops = options?.operations ?? defaultWriteOperations;
	return withBuiltinToolBlockRenderers<ToolDefinition<typeof writeSchema, undefined>>({
		name: "write",
		label: "write",
		// Atomic: same-message ordering. A later call in one assistant message waits for this write.
		concurrency: "exclusive",
		description:
			"Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
		promptSnippet: writeToolSystemPromptContribution.snippet,
		promptGuidelines: [...writeToolSystemPromptContribution.guidelines],
		parameters: writeSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(
			_toolCallId,
			{ path, content }: { path: string; content: string },
			signal?: AbortSignal,
			_onUpdate?,
			ctx?: ExtensionContext,
		) {
			return withResolvingFileMutationQueue(
				() => resolveToCwdAsync(path, ctx?.cwd || cwd),
				async (absolutePath) => {
					const dir = dirname(absolutePath);
					// Do not reject from an abort event listener here: that would release the
					// mutation queue while an in-flight filesystem operation may still finish.
					// Checking signal.aborted after each await observes the same aborts while
					// keeping the queue locked until the current operation has settled.
					const throwIfAborted = (): void => {
						if (signal?.aborted) throw new FileToolAbortedError(signal.reason);
					};

					throwIfAborted();
					// Create parent directories if needed.
					await ops.mkdir(dir);
					throwIfAborted();

					// Write the file contents.
					await ops.writeFile(absolutePath, content);
					throwIfAborted();

					return {
						content: [{ type: "text", text: `Successfully wrote to ${path}` }],
						details: undefined,
					};
				},
			);
		},
	});
}

export function createWriteTool(cwd: string, options?: WriteToolOptions): AgentTool<typeof writeSchema> {
	return wrapToolDefinition(createWriteToolDefinition(cwd, options));
}
