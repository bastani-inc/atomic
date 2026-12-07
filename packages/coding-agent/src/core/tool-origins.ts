export const TOOL_ORIGINS_ENTRY_TYPE = "atomic.tool-origins";

export type RecordedToolOrigin = "core" | "mandatory" | "extension" | `builtin:${string}`;

export interface ToolOriginsEntryData {
	readonly origins: Readonly<Record<string, RecordedToolOrigin>>;
}

export function isRecordedToolOrigin(value: unknown): value is RecordedToolOrigin {
	if (value === "core" || value === "mandatory" || value === "extension") return true;
	return typeof value === "string" && value.startsWith("builtin:") && value.length > "builtin:".length;
}

export function isToolOriginsEntryData(data: unknown): data is ToolOriginsEntryData {
	if (typeof data !== "object" || data === null || Array.isArray(data) || !("origins" in data)) return false;
	const { origins } = data;
	if (typeof origins !== "object" || origins === null || Array.isArray(origins)) return false;
	return Object.entries(origins).every(([, value]) => isRecordedToolOrigin(value));
}
