# Entry links: changes mutation testing can't tell apart

Mutation testing of `packages/coding-agent/src/core/storage/session/entry-links.ts` leaves these changes alive. The tests that kill the rest are `storage-legacy-fork-links.test.ts`, `storage-session-links-index.test.ts` and the fork-link files beside them.

The first sections list changes that give the same rows, the same writes and the same locks as the code they replace, for the reason given. The last section lists changes that give the same rows but write more. Each entry there says what changes and why no test checks it.

## Defaults no caller uses

- `sessionLinkTables`: changing the default prefix `""` can't change behaviour, because every caller passes a prefix.
- `forkLinksCheck`: changing `options.hasSegments ?? true` to `&& true`, or its default `true` to `false`, can't change behaviour, because every caller passes `hasSegments`.

## Names

- `sessionEntryLinks` and `ensureSessionEntryLinksSchema`: changing `renderStorageIdentifiers("sessions", …)` to `""` can't change behaviour, because the function gives every domain except `"journal"` the `session_` prefix.

## Statement forms that write the same rows

- `forkLinkValues`: emptying the `if (!hasSegments)` block can't change behaviour. `hasSegments` is false only for a session with no fork segment left, where every segment term (an inherited anchor, an inherited break, a duplicate in a segment) is empty. The formulas with segments then give the same anchor, break and duplicate flag.
- `forkLinkValues`: changing `segmentBefore === undefined` to `true`, in the inherited value or the duplicate flag, can't change behaviour. The guard `s.first_seg < r.seq` follows from the guarded subquery's own `seg.base_seq < r.seq`, because `first_seg` is the least `base_seq`, so dropping it changes only the plan.
- `forkSessionLink`: changing `{ isAnchorOut: "t.is_anchor = 1" }` to `{}` can't change behaviour. Every caller passes the false literal as `isAnchor`, so `is_anchor` is 0, and both `t.is_anchor = 1` and the default (that literal) are false.
- `forkLinksCheck`, the SQLite form without segments: changing the anchor condition `"r.own_anchor = r.seq"` to `""`, or its options to `{}` or `hasSegments: true`, can't change behaviour. That form takes only `parent` from `forkLinkValues`, and `parent` depends on neither. `parentPerRow` is false there, because the form runs only on SQLite.
- `materializedForkLinks`: changing `dialectName === "postgres"` (to `true`, `false` or `!==`, or `"postgres"` to `""`) can't change behaviour. The two statements write the same links, one written for each database's planner: PostgreSQL's counts children with a window over a union, and the portable one with a grouped join. Both run on both databases.
- `sessionEntryLinks`: changing `materializePlain = dialect.name === "postgres"` to `true` or `false` can't change behaviour. The materialized and plain forms of the check without segments compute the same verdict, a read, and `settle` passes each form its own parameters.

## Relinking

- `relinkSessionEntries`: changing `forked` to `true` can't change behaviour. The fork statement inserts only for a session with a fork segment (`WHERE EXISTS … any_segment`), so for one without, it writes no row.
- `relinkSessionEntries`: changing `Number(linked) === 1` to `false` can't change behaviour. A row that already has its link gets three statements instead of its relink:
  - the children update, which matches no row (`NOT EXISTS … own`);
  - the insert, which is the relink itself;
  - the fork statement, which is the second statement of a forked session's relink anyway, and writes no row for a session without segments.
- `relinkSessionEntries`: changing `link.parent_id !== null` to `true` can't change behaviour. A link without a parent puts a `null` key in the in-memory map of counts, which no link reads, because an entry id is never null.
- `linkThrough`: changing `first?.seq` to `first.seq`, or `first?.seq === undefined` to `false`, can't change behaviour. The statement is an aggregate (`min`) without `GROUP BY`, so it always answers exactly one row, and `first` is never undefined.

## The anchored index on PostgreSQL

- `sessionLinksState`: dropping `value === true ||` can't change behaviour, because `Number(true)` is 1, so `Number(value) === 1` alone answers the same for booleans and numbers.
- `checkHotSessionLinks`: changing `found === undefined` to `false` can't change behaviour. The check runs only after the store created the links table or found it in the catalog, so the table's state is never undefined there.
- `ensureHotSessionLinks`: changing `database.readOnly === true` to `false` can't change behaviour, because `ensureSessionEntryLinksSchema`, its only caller, returns first for a read-only database.
- `ensureHotSessionLinks`, `forget`: changing `hotSessionLinksChecks.get(key) === made` to `true` can't change behaviour. Only `forget` removes an entry, and a check is made only for a key with no entry, so when a check's `forget` runs, the entry is still that check's.

## Same rows, more writes

These changes leave every link as it was, but write a row again with the values it already holds. On PostgreSQL that is a new tuple version, so it costs a write and vacuum work, not a different result. A test could tell them apart only by counting writes, which none of these tests does.

- `relinkSessionEntries`: changing `Number(link.children) !== children` to `true` updates every relinked row's count of children, including a count that is already right.
- `linkThrough`: changing `first?.seq === null || first?.seq === undefined` to `&&` relinks, from seq 0, a session whose rows through `seq` are all linked. Each row it writes gets the values it holds, and the forks it relinks get theirs.

## Same schema, more DDL

These changes in the setup that runs when the catalog lacks a links object (`buildStatements`, `schemaSetup`) issue a statement for an object that already exists. On SQLite every such statement is `CREATE … IF NOT EXISTS` or `DROP … IF EXISTS`, so nothing changes. On PostgreSQL that setup runs only when the ledger has no record of it, and each trigger comes back with `CREATE OR REPLACE` and the same definition. It is the same schema, but the trigger's DDL takes a lock on the entries table. A test could tell them apart only by watching the DDL.

- `buildStatements`: changing `!existingTables.has(t.sources)` to `true`.
- `buildStatements`: changing `!existingObjects.has(…)` to `true` for any of the three triggers, or the trigger's name in it to `""`.
- `schemaSetup`: changing `found.has(legacyTrigger)` to `true` adds `DROP TRIGGER IF EXISTS` for a trigger that isn't there.
