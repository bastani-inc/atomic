import type { SessionEntry } from "../../session-manager-types.ts";
import { SessionConflictError } from "./errors.js";
import { historyChunks } from "./history-pages.js";
import {
	SESSION_HISTORY_PAGE_ENTRIES,
	SESSION_TREE_OUTLINE_PAGE_ENTRIES,
	type SessionStore,
	type SessionTreeOutlineEntry,
	yieldSessionTurn as yieldToEventLoop,
} from "./types.js";

/** The shape needed for the unfiltered tree; preview text is never part of a navigation record. */
export function treeOutlineEntry(seq: number, entry: SessionEntry): SessionTreeOutlineEntry {
	const { id, parentId, timestamp, type } = entry;
	const base = { seq, id, parentId, timestamp, type };
	if (type === "label") return { ...base, labelTarget: entry.targetId, label: entry.label?.slice(0, 128) };
	if (type === "custom" && entry.customType === "subagent-child") return { ...base, childRecord: true };
	if (type === "custom" && entry.customType === "atomic.leaf") return { ...base, leafMove: true };
	if (type === "custom" && entry.customType === "atomic.tool-output") {
		const hash = (entry.data as { hash?: string } | undefined)?.hash;
		if (typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash)) return { ...base, toolOutputHash: hash };
	}
	if (type !== "message") return base;
	const msg = entry.message;
	const hidden =
		msg.role === "assistant" &&
		(!msg.stopReason || msg.stopReason === "stop" || msg.stopReason === "toolUse") &&
		!msg.content.some((block) => block?.type === "text" && block.text?.trim());
	const callIds =
		msg.role === "assistant" && Array.isArray(msg.content)
			? msg.content.flatMap((block) =>
					block?.type === "toolCall" && typeof block.id === "string" ? [block.id] : [],
				)
			: [];
	return {
		...base,
		role: msg.role,
		...(hidden ? { hideAssistant: true } : {}),
		...(callIds.length ? { callIds } : {}),
	};
}

/** Snapshot adapters necessarily deliver whole objects; native stores project headers in SQL or stream the
 * structural fields from their bytes. Neither path adds an archive entry to a live manager. */
export async function* treeOutlinePages(
	store: SessionStore,
	id: string,
	epoch: string | undefined,
	through: number,
	signal?: AbortSignal,
): AsyncGenerator<readonly SessionTreeOutlineEntry[], void> {
	for (let from = 1; from <= through; ) {
		signal?.throwIfAborted();
		const end = Math.min(through, from + SESSION_TREE_OUTLINE_PAGE_ENTRIES - 1);
		let rows: readonly (SessionTreeOutlineEntry | { readonly seq: number; readonly streamed: true })[];
		if (store.readTreeOutline) rows = await store.readTreeOutline(id, from, end, epoch);
		else if (store.readEntrySizes && store.readEntryChunk) {
			// Each row here streams its whole entry, so a page holds no more than a history page.
			const length = Math.min(end, from + SESSION_HISTORY_PAGE_ENTRIES - 1) - from + 1;
			rows = Array.from({ length }, (_, i) => ({ seq: from + i, streamed: true as const }));
		} else {
			const { snapshotOutline } = await import("./snapshot-history.js");
			rows = await snapshotOutline(store, id, from, end, epoch);
		}
		const page: SessionTreeOutlineEntry[] = [];
		let sizes: Awaited<ReturnType<NonNullable<SessionStore["readEntrySizes"]>>> | undefined;
		let sizesEnd = 0;
		for (const row of rows) {
			signal?.throwIfAborted();
			if (!("streamed" in row)) {
				page.push(row);
				continue;
			}
			// Sizes are read a history page at a time.
			if (sizes === undefined || row.seq > sizesEnd) {
				sizesEnd = Math.min(end, row.seq + SESSION_HISTORY_PAGE_ENTRIES - 1);
				sizes = await store.readEntrySizes!(id, row.seq, sizesEnd);
				if ((epoch !== undefined && sizes.epoch !== epoch) || sizes.lastSeq < through)
					throw new SessionConflictError(id, through, sizes.lastSeq);
			}
			const size = sizes.sizes.find((item) => item.seq === row.seq);
			if (!size) throw new SessionConflictError(id, through, sizes.lastSeq);
			const chunks = historyChunks(
				store,
				id,
				sizes.epoch,
				{ kind: "oversized", sessionId: id, seq: row.seq, epoch: sizes.epoch, bytes: size.bytes },
				{ signal },
			);
			page.push(await (await import("./chunked-resume-projection.js")).chunkedTreeOutline(row.seq, chunks));
		}
		signal?.throwIfAborted();
		yield page;
		// A store can return fewer rows than were asked for: the next read starts after the last one it returned.
		const last = rows.at(-1)?.seq;
		from = last !== undefined && last >= from && last < end ? last + 1 : end + 1;
		if (from <= through) await yieldToEventLoop();
	}
}
