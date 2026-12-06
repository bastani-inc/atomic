import type {
	SessionEntriesPage,
	SessionEntriesQuery,
	SessionEntryAt,
	SessionMatchVerdict,
	SessionPage,
	SessionPageItem,
	SessionPageMatch,
	SessionPagePosition,
	SessionPageQuery,
	SessionSearchBacklogItem,
	SessionSearchBacklogPage,
	SessionSearchCoverage,
	SessionSearchExtendOptions,
	SessionSearchIndex,
	SessionSearchIndexSummary,
	SessionSearchText,
	SessionStore,
} from "../../src/core/storage/index.js";

export const readHistoryEntries = (
	store: SessionStore,
	id: string,
	query: SessionEntriesQuery,
): Promise<SessionEntriesPage> => store.readEntryRange!(id, query);

export const renderedSearchText = (entry: SessionEntryAt): SessionSearchText => ({ seq: entry.seq, text: "" });

export const extendHistoryIndex = (
	index: SessionSearchIndex,
	id: string,
	coverage: SessionSearchCoverage,
	texts: readonly SessionSearchText[],
	options: SessionSearchExtendOptions,
): Promise<boolean> => index.extend(id, 2, coverage.indexedSeq, coverage.lastSeq, texts, options);

export const historyIndexBacklog = (index: SessionSearchIndex): Promise<SessionSearchBacklogPage> | undefined =>
	index.backlog?.(3, { limit: 100 });

export const historyIndexBacklogItems = (page: SessionSearchBacklogPage): readonly SessionSearchBacklogItem[] =>
	page.items;

export const watchHistoryWrites = (index: SessionSearchIndex): (() => void) | undefined =>
	index.watchWrites?.({
		written: (sessionId: string, lastSeq: number) => void [sessionId, lastSeq],
		closing: async () => {},
	});

export const historyBackfillLease = async (index: SessionSearchIndex): Promise<boolean | undefined> =>
	(await index.claimBackfill?.("holder", 60_000)) === true ? index.backfillLeased?.() : undefined;

export const historyIndexSummary = (index: SessionSearchIndex): Promise<SessionSearchIndexSummary> | undefined =>
	index.summary?.(3);

export const nextSessionPage = (
	store: SessionStore,
	page: SessionPage,
): Promise<SessionPage | undefined> | undefined => {
	const after: SessionPagePosition | undefined = page.last;
	const query: SessionPageQuery = { cwd: "/project", limit: 25, ...(after === undefined ? {} : { after }) };
	return store.listPage?.(query);
};

export const sessionsThatMayMatch = (
	store: SessionStore,
	items: readonly SessionPageItem[],
	match: SessionPageMatch,
): Promise<ReadonlyMap<string, SessionMatchVerdict> | undefined> | undefined =>
	store.matchSessions?.(
		items.map((item) => item.position.id),
		match,
	);
