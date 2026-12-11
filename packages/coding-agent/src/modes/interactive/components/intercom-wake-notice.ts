import {
	type Component,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@bastani/atomic-tui";
import type { MessageRenderer } from "../../../core/extensions/types.ts";
import { singleLineDisplayText, terminalDisplayText } from "../../../utils/terminal-text.ts";
import { DETAIL_FIRST_PREFIX, DETAIL_PREFIX } from "./notice-line.ts";
import { toolBlockExpandHint, toolBlockPreviewLine } from "./tool-block.ts";

const SUBAGENT_TARGET = /^subagent-(.+)-([0-9a-f]{6,})-(\d+)$/i;
const UNNAMED_CHAT_ALIAS = /^subagent-chat-([0-9a-f]{8})(?:-[0-9a-f-]+)?$/i;
const SESSION_ID = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEGACY_WAKE = /^Resuming subagent `([^`]+)`(?:\s+\(([^)]+)\))?\s+for an Intercom message from ([^.]+)\./;

interface WakeDetails {
	readonly childName?: unknown;
	readonly childId?: unknown;
	readonly from?: { readonly id?: unknown; readonly name?: unknown } | null;
	readonly depth?: unknown;
	readonly message?: unknown;
}

function clean(value: unknown): string {
	return typeof value === "string" ? singleLineDisplayText(value).trim() : "";
}

export function shortParticipant(name: string): string {
	const alias = UNNAMED_CHAT_ALIAS.exec(name);
	if (alias) return `session ${alias[1]!.toLowerCase()}`;
	const child = SUBAGENT_TARGET.exec(name);
	if (child) return `${child[1]}-${child[2]}-${child[3]}`;
	const session = SESSION_ID.exec(name);
	if (session) return session[1]!.toLowerCase();
	return truncateToWidth(name, 36, "…");
}

/** Shared by the dormant, light and active Intercom registrations. */
export const renderIntercomWakeMessage: MessageRenderer = (message, { expanded, outputPad }, theme) => {
	const raw =
		typeof message.content === "string"
			? message.content
			: message.content.flatMap((part) => (part?.type === "text" ? [part.text] : [])).join("\n");
	const record = message.details && typeof message.details === "object" ? (message.details as WakeDetails) : undefined;
	const namedChild = clean(record?.childName);
	const legacy = namedChild ? undefined : LEGACY_WAKE.exec(clean(raw));
	const child = namedChild || clean(legacy?.[1]);
	const childId = clean(record?.childId) || clean(legacy?.[2]);
	const senderId = clean(record?.from?.id);
	const senderName = clean(record?.from?.name) || clean(legacy?.[3]);
	const sender = senderName || senderId || "unknown";
	const shortChild = shortParticipant(child);
	const shortSender = shortParticipant(sender);
	const depth = typeof record?.depth === "number" && Number.isFinite(record.depth) ? Math.floor(record.depth) : 0;
	const body =
		typeof record?.message === "string" ? terminalDisplayText(record.message).replaceAll("\t", "    ").trim() : "";
	const fallback = terminalDisplayText(raw).replaceAll("\t", "    ").trim();
	const fallbackTitle = clean(fallback) || "Woke subagent for an Intercom message";
	const wakeTitle = (connector: string) =>
		`${theme.fg("muted", "Woke")} ${theme.fg("toolTitle", theme.bold(shortChild))} ${theme.fg("muted", connector)} ${theme.fg("text", shortSender)}`;
	const title = child ? wakeTitle("for a message from") : theme.fg("text", fallbackTitle);
	const meta = child ? theme.fg("dim", " · result arrives here") : "";
	const firstBreak = body.indexOf("\n");
	const firstMessageLine = firstBreak === -1 ? body : body.slice(0, firstBreak);
	const previewMessage = firstMessageLine
		? `${theme.fg("dim", " · ")}${theme.fg("text", firstMessageLine)}${firstBreak === -1 ? "" : "…"}`
		: "";
	const fullHeader = title + meta + previewMessage;
	const fullHeaderWidth = visibleWidth(fullHeader);
	const titleWidth = visibleWidth(title);
	const hasFields = Boolean(
		childId ||
			(senderName && senderId && senderId !== senderName) ||
			depth > 1 ||
			shortChild !== child ||
			shortSender !== sender,
	);

	return {
		historyReplayable: true,
		invalidate() {},
		render(width) {
			if (width < 1) return [];
			const pad = Math.max(0, Math.min(Math.floor(outputPad ?? 1), Math.floor(width) - 1));
			const contentWidth = Math.max(1, Math.floor(width) - pad);
			const finish = (row: string): string => {
				const padded = `${" ".repeat(pad)}${row}`;
				return process.env.NO_COLOR === undefined ? padded : stripTerminalSequences(padded);
			};
			const glyph = theme.fg("accent", "↻");
			if (contentWidth < 2) return [finish(glyph)];
			const room = contentWidth - 2;
			const hasDetails = child
				? hasFields || firstBreak !== -1 || fullHeaderWidth > room
				: Boolean(fallback) && (titleWidth > room || fallback.includes("\n"));
			if (!hasDetails) return [finish(`${glyph} ${truncateToWidth(fullHeader, room, "…")}`)];
			const hint = expanded ? "" : toolBlockExpandHint();
			const hintWidth = visibleWidth(hint);
			const titleRoom = hintWidth > 0 && hintWidth + 1 < room ? room - hintWidth - 1 : room;
			const fittedTitle = child && titleWidth > titleRoom ? wakeTitle("for") : title;
			const hasRoomForMeta = child && visibleWidth(fittedTitle + meta) <= titleRoom;
			const preview =
				!expanded && previewMessage && visibleWidth(fittedTitle) + 6 <= titleRoom
					? fittedTitle + previewMessage
					: `${fittedTitle}${hasRoomForMeta ? meta : ""}`;
			const header = expanded ? truncateToWidth(preview, room, "…") : toolBlockPreviewLine(preview, room, true);
			const rows = [finish(`${glyph} ${header}`)];
			if (!expanded) return rows;

			const details: string[] = [];
			const fact = (label: string, value: string): string => theme.fg("dim", label) + theme.fg("muted", value);
			if (child) {
				details.push(fact("Subagent  ", childId ? `${child} · ${childId}` : child), fact("From      ", sender));
				if (senderName && senderId && senderId !== senderName) details.push(fact("Sender ID ", senderId));
				if (depth > 1) details.push(fact("Depth     ", String(depth)));
				if (body) {
					details.push(fact("Message   ", firstMessageLine));
					if (firstBreak !== -1) {
						for (const line of body.slice(firstBreak + 1).split("\n")) details.push(theme.fg("muted", line));
					}
				}
				details.push(theme.fg("dim", "Result stays with this session and arrives here."));
			} else {
				details.push(...fallback.split("\n").map((line) => theme.fg("muted", line)));
			}

			const canFitPrefix = contentWidth > DETAIL_PREFIX.length;
			const detailWidth = canFitPrefix ? contentWidth - DETAIL_PREFIX.length : contentWidth;
			for (const line of details) {
				const wrappedLines = wrapTextWithAnsi(line, detailWidth);
				for (const wrapped of wrappedLines.length ? wrappedLines : [""]) {
					const prefix = !canFitPrefix
						? ""
						: rows.length === 1
							? theme.fg("dim", DETAIL_FIRST_PREFIX)
							: DETAIL_PREFIX;
					rows.push(finish(truncateToWidth(`${prefix}${wrapped}`, contentWidth, "…")));
				}
			}
			return rows;
		},
	} satisfies Component & { historyReplayable: true };
};
