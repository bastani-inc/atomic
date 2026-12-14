import type { SystemMessage } from "@bastani/atomic-ai";
import { normalizeMessageContent } from "./messages.ts";
import type { SessionEntry } from "./session-manager-types.ts";

function legacySupervisor(tool: { name: string }): boolean {
	return tool.name === "contact_supervisor";
}

export function replayToolDeclarations(message: SystemMessage): SystemMessage {
	if (!message.toolsAdded?.some(legacySupervisor) && !message.toolsRemoved?.some(legacySupervisor)) return message;
	const { toolsAdded, toolsRemoved, ...rest } = message;
	const added = toolsAdded?.filter((tool) => !legacySupervisor(tool));
	const removed = toolsRemoved?.filter((tool) => !legacySupervisor(tool));
	return {
		...rest,
		...(added?.length ? { toolsAdded: added } : {}),
		...(removed?.length ? { toolsRemoved: removed } : {}),
	};
}

function replayEntry(entry: SessionEntry): SessionEntry {
	if (entry.type === "compaction" && entry.systemMessage) {
		const systemMessage = replayToolDeclarations(entry.systemMessage);
		return systemMessage === entry.systemMessage ? entry : { ...entry, systemMessage };
	}
	if (entry.type !== "message") return entry;
	const message =
		entry.message.role === "system" ? replayToolDeclarations(entry.message) : normalizeMessageContent(entry.message);
	return message === entry.message ? entry : { ...entry, message };
}

export function normalizeDerivedSessionEntries(entries: readonly SessionEntry[]): SessionEntry[] {
	return entries.map(replayEntry);
}
