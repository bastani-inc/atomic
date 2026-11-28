import type { AssistantMessage, TextContent, UserMessage } from "@bastani/atomic-ai/compat";
import type { SessionEntry } from "../../session-manager-types.ts";
import type { SessionRecordHeader, SessionSnapshot, SessionStore, SessionSummary } from "./types.js";

/**
 * The most UTF-16 code units of one message a session listing keeps: its first message, and each message's
 * contribution to the search text. A listing never carries a whole pasted log, and a search matches only this prefix
 * of a longer message. Every store applies it, so each lists a session the same way (#4954).
 */
export const SESSION_SUMMARY_TEXT_CHARS = 64 * 1024;

/** `text` cut to {@link SESSION_SUMMARY_TEXT_CHARS}, never between the two halves of a surrogate pair. */
function boundSummaryText(text: string): string {
	if (text.length <= SESSION_SUMMARY_TEXT_CHARS) return text;
	const end = SESSION_SUMMARY_TEXT_CHARS;
	const splitsPair = /[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end]!);
	return text.slice(0, splitsPair ? end - 1 : end);
}

/** Metadata stays bounded by the first message and latest metadata, not the transcript. */
export interface SessionSummaryState {
	readonly messageCount: number;
	readonly firstMessage: string;
	readonly name?: string;
	readonly hasName: boolean;
	readonly summary?: string;
	readonly summarizedThroughId?: string;
	readonly latestMessageTime: number | null;
}

export interface SessionSummaryText {
	readonly index: number;
	readonly text: string;
}

/** Applies only this batch; texts contain only contributions from these entries. */
export function applySessionSummaryEntries(
	previous: SessionSummaryState | undefined,
	entries: readonly SessionEntry[],
): { state: SessionSummaryState; texts: readonly SessionSummaryText[] } {
	let messageCount = previous?.messageCount ?? 0;
	let firstMessage = previous?.firstMessage ?? "";
	let name = previous?.name;
	let hasName = previous?.hasName ?? false;
	let summary = previous?.summary;
	let summarizedThroughId = previous?.summarizedThroughId;
	let latestMessageTime = previous?.latestMessageTime ?? null;
	const texts: SessionSummaryText[] = [];

	for (const [index, entry] of entries.entries()) {
		if (entry.type === "session_info") {
			hasName = true;
			name = entry.name;
		} else if (entry.type === "session_summary") {
			summary = entry.summary;
			summarizedThroughId = entry.summarizedThroughId;
		} else if (entry.type === "message") {
			messageCount++;
			const message = entry.message;
			if (message.role !== "user" && message.role !== "assistant") continue;
			const time = message.timestamp;
			if (Number.isFinite(time) && (latestMessageTime === null || time > latestMessageTime)) {
				latestMessageTime = time;
			}
			const text = boundSummaryText(
				typeof message.content === "string"
					? message.content
					: message.content
							.filter(
								(
									block: Exclude<(UserMessage | AssistantMessage)["content"], string>[number],
								): block is TextContent => block.type === "text",
							)
							.map((block: TextContent) => block.text)
							.join(" "),
			);
			if (text) {
				texts.push({ index, text });
				if (!firstMessage && message.role === "user") firstMessage = text;
			}
		}
	}

	return {
		state: {
			messageCount,
			firstMessage,
			...(name !== undefined ? { name } : {}),
			hasName,
			...(summary !== undefined ? { summary } : {}),
			...(summarizedThroughId !== undefined ? { summarizedThroughId } : {}),
			latestMessageTime,
		},
		texts,
	};
}

export function materializeSessionSummaryMetadata(
	header: SessionRecordHeader,
	state: SessionSummaryState,
): Omit<SessionSummary, "searchText"> {
	return {
		id: header.id,
		cwd: header.cwd,
		...(header.parentSessionId !== undefined ? { parentSessionId: header.parentSessionId } : {}),
		internal: header.internal === true,
		...(header.workflow !== undefined ? { workflow: header.workflow } : {}),
		...(state.name !== undefined ? { name: state.name } : {}),
		hasName: state.hasName,
		createdAt: header.createdAt,
		modifiedAt: state.latestMessageTime === null ? header.createdAt : new Date(state.latestMessageTime).toISOString(),
		messageCount: state.messageCount,
		firstMessage: state.firstMessage || "(no messages)",
		...(state.summary !== undefined ? { summary: state.summary } : {}),
		...(state.summarizedThroughId !== undefined ? { summarizedThroughId: state.summarizedThroughId } : {}),
	};
}

export function summarizeSession({ header, entries }: SessionSnapshot): SessionSummary {
	const { state, texts } = applySessionSummaryEntries(undefined, entries);
	return {
		...materializeSessionSummaryMetadata(header, state),
		searchText: texts.map(({ text }) => text).join(" "),
	};
}

export function isResumableSessionSummary(
	summary: Pick<SessionSummary, "messageCount" | "hasName" | "summary">,
): boolean {
	return summary.messageCount > 0 || summary.hasName === true || summary.summary !== undefined;
}

export function isBetterMostRecentCandidate(
	candidate: SessionSummary,
	current: SessionSummary | undefined,
	preferResumable: boolean,
): boolean {
	if (current === undefined) return true;
	if (preferResumable) {
		const candidateResumable = isResumableSessionSummary(candidate);
		const currentResumable = isResumableSessionSummary(current);
		if (candidateResumable !== currentResumable) return candidateResumable;
	}
	return Date.parse(candidate.modifiedAt) > Date.parse(current.modifiedAt);
}

const preferResumableStores = new WeakSet<SessionStore>();

export function markPreferResumableSupported(store: SessionStore): void {
	preferResumableStores.add(store);
}

export function supportsPreferResumable(store: SessionStore): boolean {
	return preferResumableStores.has(store);
}

export async function findMostRecentResumable(
	store: SessionStore,
	query: { readonly cwd: string; readonly includeInternal?: boolean },
): Promise<SessionSummary | undefined> {
	const recent = await store.findMostRecent({ ...query, preferResumable: true });
	if (recent === undefined || isResumableSessionSummary(recent) || supportsPreferResumable(store)) {
		return recent;
	}
	let best: SessionSummary | undefined;
	for await (const summary of store.list({ ...query, withoutSearchText: true })) {
		if (isResumableSessionSummary(summary) && isBetterMostRecentCandidate(summary, best, true)) {
			best = summary;
		}
	}
	return best ?? recent;
}
