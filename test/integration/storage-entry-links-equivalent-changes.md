# Entry links: changes mutation testing can't tell apart

Mutation testing of `packages/coding-agent/src/core/storage/session/entry-links.ts` leaves these changes alive. Each one gives the same result as the code it replaces, for the reason given. The tests that kill the rest are `storage-legacy-fork-links.test.ts`, `storage-session-links-index.test.ts` and the fork-link files beside them.

## Defaults no caller uses

- `sessionLinkTables`: changing the default prefix `""` can't change behaviour, because every caller passes a prefix.
- `forkLinksCheck`: changing `options.hasSegments ?? true` to `&& true`, or its default `true` to `false`, can't change behaviour, because every caller passes `hasSegments`.
- `ensureSessionEntryLinksSchema`: changing the default entries table (`"sessions"` or `{ entries: "entries" }`) can't change behaviour, because the session store always passes its entries table.

## Names

- `sessionEntryLinks` and `ensureSessionEntryLinksSchema`: changing `renderStorageIdentifiers("sessions", …)` to `""` can't change behaviour, because the function gives every domain except `"journal"` the `session_` prefix.

## Statement forms that write the same rows

- `forkLinkValues`: emptying the `if (!hasSegments)` block can't change behaviour. `hasSegments` is false only for a session with no fork segment left, where every segment term (an inherited anchor, an inherited break, a duplicate in a segment) is empty. The formulas with segments then give the same anchor, break and duplicate flag.
- `forkLinkValues`: changing `segmentBefore === undefined` to `true`, in the inherited value or the duplicate flag, can't change behaviour. The guard `s.first_seg < r.seq` follows from the guarded subquery's own `seg.base_seq < r.seq`, because `first_seg` is the least `base_seq`, so dropping it changes only the plan.
- `forkSessionLink`: changing `{ isAnchorOut: "t.is_anchor = 1" }` to `{}` can't change behaviour. Every caller passes the false literal as `isAnchor`, so `is_anchor` is 0, and both `t.is_anchor = 1` and the default (that literal) are false.
- `forkLinksCheck`, the SQLite form without segments: changing the anchor condition `"r.own_anchor = r.seq"` to `""`, or its options to `{}` or `hasSegments: true`, can't change behaviour. That form takes only `parent` from `forkLinkValues`, and `parent` depends on neither. `parentPerRow` is false there, because the form runs only on SQLite.
- `materializedForkLinks`: changing `dialectName === "postgres"` (to `true`, `false` or `!==`, or `"postgres"` to `""`) can't change behaviour. The two statements write the same links, one written for each database's planner: PostgreSQL's counts children with a window over a union, and the portable one with a grouped join. Both run on both databases.
- `sessionEntryLinks`: changing `materializePlain = dialect.name === "postgres"` to `true` or `false` can't change behaviour. The materialized and plain forms of the check without segments compute the same verdict, and `settle` passes each form its own parameters.

## Relinking

- `relinkSessionEntries`: changing `forked` to `true` can't change behaviour, because the fork statement inserts only for a session with a fork segment (`WHERE EXISTS … any_segment`).
- `relinkSessionEntries`: changing `Number(linked) === 1` to `false` can't change behaviour. For a row that already has its link, the children update skips it (`NOT EXISTS … own`). The insert is the relink itself, and the fork statement writes what the relink of a forked session writes, or nothing without segments.
- `relinkSessionEntries`: changing `Number(link.children) !== children` to `true` can't change behaviour, because writing a count equal to the stored one leaves it as it was.
- `relinkSessionEntries`: changing `link.parent_id !== null` to `true` can't change behaviour. A link without a parent puts a `null` key in the map of counts, which no link reads, because an entry id is never null.
- `linkThrough`: changing `first?.seq === null || first?.seq === undefined` to `&&` can't change behaviour. With every stored row through `seq` linked, the rows it links again get the values they hold.

## The anchored index on PostgreSQL

- `sessionLinksState`: dropping `value === true ||` can't change behaviour, because `Number(true)` is 1, so `Number(value) === 1` alone answers the same for booleans and numbers.
- `checkHotSessionLinks`: changing `found === undefined` to `false` can't change behaviour. The check runs only after the store created the links table or found it in the catalog, so the table's state is never undefined there.
- `checkHotSessionLinks`: changing `retryTransientFailures: true` to `false` can't change behaviour, because PostgreSQL ignores the option and the check runs only on PostgreSQL.
- `ensureHotSessionLinks`: changing `database.readOnly === true` to `false` can't change behaviour, because `ensureSessionEntryLinksSchema`, its only caller, returns first for a read-only database.
- `buildHotSessionLinksIndex`: changing `found.anchored !== true` to `true` can't change behaviour, because `CREATE INDEX CONCURRENTLY IF NOT EXISTS` does nothing when the valid index is there.
