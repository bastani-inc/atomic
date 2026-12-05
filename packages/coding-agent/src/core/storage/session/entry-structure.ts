import type { SessionEntry, SessionMessageEntry, WorktreeRestoreHostWarning } from "../../session-manager-types.ts";
import { isLegacySnapshotEntry } from "../../snapshots/legacy-cleanup.js";
import { SessionFormatVersionError } from "./errors.js";
import { SESSION_FORMAT_VERSION } from "./types.js";

/** Validate the tree envelope and required payload fields before consuming persisted entries. */
export function validateSessionEntryStructure(entries: readonly SessionEntry[], path: string): void {
	for (const entry of entries) {
		if (
			!entry ||
			typeof entry !== "object" ||
			typeof entry.id !== "string" ||
			(entry.parentId !== null && typeof entry.parentId !== "string") ||
			typeof entry.timestamp !== "string"
		)
			throw new SessionFormatVersionError(path, SESSION_FORMAT_VERSION);
		readExtensionFields(entry);
		if (!validPayload(entry)) throw new SessionFormatVersionError(path, SESSION_FORMAT_VERSION);
	}
}

/**
 * Releases before 0.10.2 stored these extension-supplied fields unchecked (#6097). Read them in place, the way the
 * chat used them, and leave the stored bytes as they are:
 * - a custom message's `display` by truthiness, so `"tool"` is shown and a missing `display` is hidden;
 * - missing content as empty, and content that is neither text nor content blocks, which the chat could not draw and
 *   the model never received, as an empty hidden message;
 * - a `customType` that is not a string as no type;
 * - a label that is not a string as no label.
 */
function readExtensionFields(entry: SessionEntry): void {
	switch (entry.type) {
		case "label":
			if (entry.label !== undefined && typeof entry.label !== "string") entry.label = undefined;
			return;
		case "custom":
			if (typeof entry.customType !== "string") entry.customType = "";
			return;
		case "custom_message": {
			if (typeof entry.customType !== "string") entry.customType = "";
			const content: unknown = entry.content;
			if (content === undefined || content === null) entry.content = [];
			else if (typeof content !== "string" && !Array.isArray(content)) {
				entry.content = [];
				entry.display = false;
			}
			if (typeof entry.display !== "boolean") entry.display = Boolean(entry.display);
			return;
		}
	}
}

function validPayload(entry: SessionEntry): boolean {
	switch (entry.type) {
		case "message":
			return validMessage(entry.message);
		case "thinking_level_change":
			return typeof entry.thinkingLevel === "string";
		case "model_change":
			return typeof entry.provider === "string" && typeof entry.modelId === "string";
		case "usage":
			return (
				typeof entry.kind === "string" &&
				typeof entry.provider === "string" &&
				typeof entry.model === "string" &&
				entry.usage !== null &&
				typeof entry.usage === "object"
			);
		case "compaction":
			return (
				typeof entry.summary === "string" &&
				(entry.firstKeptEntryId === null || typeof entry.firstKeptEntryId === "string") &&
				(entry.coveredThroughEntryId === undefined || typeof entry.coveredThroughEntryId === "string") &&
				typeof entry.tokensBefore === "number"
			);
		case "context_compaction":
			return (
				entry.promptVersion === 1 &&
				Array.isArray(entry.deletedTargets) &&
				Array.isArray(entry.protectedEntryIds) &&
				entry.stats !== null &&
				typeof entry.stats === "object"
			);
		case "branch_summary":
			return typeof entry.fromId === "string" && typeof entry.summary === "string";
		case "custom":
			return typeof entry.customType === "string";
		case "custom_message":
			return (
				typeof entry.customType === "string" &&
				(typeof entry.content === "string" || Array.isArray(entry.content)) &&
				typeof entry.display === "boolean"
			);
		case "context_edit":
			return (
				typeof entry.targetId === "string" &&
				(entry.replacement === null ||
					(typeof entry.replacement === "object" &&
						(typeof entry.replacement.content === "string" || Array.isArray(entry.replacement.content))))
			);
		case "label":
			return typeof entry.targetId === "string" && (entry.label === undefined || typeof entry.label === "string");
		case "session_info":
			return entry.name === undefined || typeof entry.name === "string";
		case "session_summary":
			return typeof entry.summary === "string" && typeof entry.summarizedThroughId === "string";
		default:
			// Opaque acceptance of legacy 0.10.31 snapshot entries before lazy deletion tombstones them.
			return isLegacySnapshotEntry(entry);
	}
}

const LEFTOVER_KINDS = new Set<string>(["worktree", "record", "records-directory"]);

export function validRestoreHostWarning(warning: WorktreeRestoreHostWarning | null): boolean {
	if (warning?.code === "lfs-objects-unavailable") {
		return Array.isArray(warning.paths) && warning.paths.every((path) => typeof path === "string");
	}
	return (
		warning?.code === "stale-restore-retained" && typeof warning.path === "string" && LEFTOVER_KINDS.has(warning.kind)
	);
}

function validMessage(message: SessionMessageEntry["message"]): boolean {
	if (!message || typeof message !== "object" || typeof message.timestamp !== "number") return false;
	switch (message.role) {
		case "system":
		case "user":
		case "assistant":
		case "toolResult":
		case "custom":
			return typeof message.content === "string" || Array.isArray(message.content);
		case "bashExecution":
			return (
				typeof message.command === "string" &&
				typeof message.output === "string" &&
				typeof message.cancelled === "boolean" &&
				typeof message.truncated === "boolean"
			);
		case "branchSummary":
			return typeof message.summary === "string" && (message.fromId === null || typeof message.fromId === "string");
		default:
			return false;
	}
}
