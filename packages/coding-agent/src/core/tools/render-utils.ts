import { pathToFileURL } from "node:url";
import type { ImageContent, TextContent } from "@bastani/atomic-ai/compat";
import { getCapabilities, getImageDimensions, hyperlink, imageFallback } from "@bastani/atomic-tui";
import type { ThemeColor } from "../../modes/interactive/theme/theme.js";
import { resolvePath, shortenHomePath } from "../../utils/paths.ts";
import { terminalDisplayText } from "../../utils/terminal-text.ts";

export function shortenPath(path: unknown): string {
	if (typeof path !== "string") return "";
	return shortenHomePath(path);
}

export function linkPath(styledText: string, rawPath: string, cwd: string): string {
	if (!getCapabilities().hyperlinks) return styledText;
	const absolutePath = resolvePath(rawPath, cwd);
	return hyperlink(styledText, pathToFileURL(absolutePath).href);
}

export function str(value: unknown): string | null {
	if (typeof value === "string") return value;
	if (value == null) return "";
	return null;
}

function parseLineNumber(value: unknown): number | undefined {
	const candidate = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	return typeof candidate === "number" && Number.isFinite(candidate) ? candidate : undefined;
}

/** Format finite numbers or numeric strings as a read line range, omitting malformed ranges. */
export function formatReadLineRange(offset: unknown, limit: unknown): string {
	if (offset == null && limit == null) return "";
	const start = offset == null ? 1 : parseLineNumber(offset);
	if (start === undefined) return "";
	if (limit == null) return `:${start}`;
	const count = parseLineNumber(limit);
	if (count === undefined) return "";
	const end = start + count - 1;
	return `:${start}${end ? `-${end}` : ""}`;
}

export function replaceTabs(text: string): string {
	return text.replace(/\t/g, "   ");
}

export function getTextOutput(
	result: { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> } | undefined,
	showImages: boolean,
): string {
	if (!result) return "";

	const textBlocks = result.content.filter((c) => c.type === "text");
	const imageBlocks = result.content.filter((c) => c.type === "image");

	let output = textBlocks.map((c) => terminalDisplayText(c.text || "")).join("\n");

	const caps = getCapabilities();
	if (imageBlocks.length > 0 && (!caps.images || !showImages)) {
		const imageIndicators = imageBlocks
			.map((img) => {
				const mimeType = img.mimeType ?? "image/unknown";
				const dims =
					img.data && img.mimeType ? (getImageDimensions(img.data, img.mimeType) ?? undefined) : undefined;
				return imageFallback(mimeType, dims);
			})
			.join("\n");
		output = output ? `${output}\n${imageIndicators}` : imageIndicators;
	}

	return output;
}

export type ToolRenderResultLike<TDetails> = {
	content: (TextContent | ImageContent)[];
	details: TDetails;
};

export function formatToolCallWithArgs(
	title: string,
	args: unknown,
	theme: { fg: (name: ThemeColor, text: string) => string; bold: (text: string) => string },
	expanded: boolean,
): string {
	const clean = terminalDisplayText;
	const header = theme.fg("toolTitle", theme.bold(clean(title)));
	if (args == null) return header;
	const entries = typeof args === "object" && !Array.isArray(args) ? Object.entries(args) : [["args", args]];
	if (entries.length === 0) return header;
	if (expanded) {
		const lines = entries.map(([key, value]) => {
			const text = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
			return `  ${clean(String(key))}: ${replaceTabs(clean(text)).replace(/\r/g, "").split("\n").join("\n    ")}`;
		});
		return `${header}\n${theme.fg("muted", lines.join("\n"))}`;
	}
	const pairs = clean(entries.map(([key, value]) => `${key}=${JSON.stringify(value) ?? String(value)}`).join(" "));
	const preview = pairs.length > 100 ? `${pairs.slice(0, 97)}...` : pairs;
	return `${header} ${theme.fg("muted", preview)}`;
}

export function invalidArgText(theme: { fg: (name: ThemeColor, text: string) => string }): string {
	return theme.fg("error", "[invalid arg]");
}
