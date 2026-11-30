/**
 * Process @file CLI arguments into text content and image attachments
 */

import { type FileHandle, open } from "node:fs/promises";
import type { ImageContent } from "@bastani/atomic-ai/compat";
import chalk from "chalk";
import { resolve } from "path";
import { resolveReadPath } from "../core/tools/path-utils.ts";
import { processImage } from "../utils/image-process.ts";
import { detectSupportedImageMimeType } from "../utils/mime.ts";
import { stripBom } from "../utils/text.ts";

const IMAGE_TYPE_SNIFF_BYTES = 4100;

export interface ProcessedFiles {
	text: string;
	images: ImageContent[];
}

export interface ProcessFileOptions {
	/** Whether to auto-resize images. Default: true */
	autoResizeImages?: boolean;
}

/** Process @file arguments into text content and image attachments */
export async function processFileArguments(fileArgs: string[], options?: ProcessFileOptions): Promise<ProcessedFiles> {
	const autoResizeImages = options?.autoResizeImages ?? true;
	let text = "";
	const images: ImageContent[] = [];

	for (const fileArg of fileArgs) {
		// Expand and resolve path (handles ~ expansion and macOS screenshot Unicode spaces)
		const absolutePath = resolve(resolveReadPath(fileArg, process.cwd()));

		let handle: FileHandle;
		try {
			handle = await open(absolutePath, "r");
		} catch (error: unknown) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") {
				console.error(chalk.red(`Error: File not found: ${absolutePath}`));
			} else {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: Could not read file ${absolutePath}: ${message}`));
			}
			process.exit(1);
		}

		let rawBytes: Buffer;
		try {
			const stats = await handle.stat();
			if (stats.size === 0) {
				continue;
			}
			rawBytes = await handle.readFile();
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : String(error);
			console.error(chalk.red(`Error: Could not read file ${absolutePath}: ${message}`));
			process.exit(1);
		} finally {
			await handle.close();
		}

		const mimeType = detectSupportedImageMimeType(rawBytes.subarray(0, IMAGE_TYPE_SNIFF_BYTES));

		if (mimeType) {
			const processed = await processImage(rawBytes, mimeType, { autoResizeImages });

			if (!processed.ok) {
				text += `<file name="${absolutePath}">${processed.message}</file>\n`;
				continue;
			}

			const attachment: ImageContent = {
				type: "image",
				mimeType: processed.mimeType,
				data: processed.data,
			};
			images.push(attachment);

			if (processed.hints.length > 0) {
				text += `<file name="${absolutePath}">${processed.hints.join("\n")}</file>\n`;
			} else {
				text += `<file name="${absolutePath}"></file>\n`;
			}
		} else {
			const content = stripBom(rawBytes.toString("utf-8"));
			text += `<file name="${absolutePath}">\n${content}\n</file>\n`;
		}
	}

	return { text, images };
}
