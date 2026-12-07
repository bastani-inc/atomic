# History search and indexing internals

This developer reference describes how `history://` reads, pattern matching, and background search-index catch-up stay responsive inside the Atomic engine. For user-facing `history://` usage, limits, and CLI commands, see [`packages/coding-agent/docs/sessions.md`](../packages/coding-agent/docs/sessions.md).

## Shared engine thread and pattern workers

History reads and searches cooperate with the interactive UI and sibling sessions so heavy searches don't stall rendering or model turns:

- **Engine-thread slicing (`packages/coding-agent/src/core/tools/history-session.ts`):** History reads and searches run on the engine's main thread in slices of about 2 ms. After a slice or a store read completes, the call joins a shared FIFO queue with other history calls, advancing one call per event-loop turn. Store page decoding, pattern-worker callbacks, and a call's initial slice run outside that queue.
- **Pattern worker pool:** Single-line searches on SQLite or PostgreSQL send stored JSON entry pages (or index-candidate pages) to a worker pool of up to four workers (`max(1, min(4, cpus - 2))`), started lazily when existing workers are busy. The engine thread receives only matching line numbers and the text of entries to render.
- **Engine-thread fallbacks:** The engine thread matches locally for pages containing an entry over 256 KB (`LARGE_ENTRY_BYTES`), multi-line patterns, non-SQLite/PostgreSQL stores, or when a worker fails to load the native search engine (emitting a one-time warning with the failed path). If the time budget expires while a worker matches lines inside an entry, the search reports that entry as unsearched and continues after it; if it expires before or after the page, it continues from the start of the page.
- **Native pattern cache and offloading:** The native search engine caches the last 32 compiled regex patterns. When engine-thread matching takes more than 0.5 ms on a 64 KB batch (`REGEX_BATCH_CHARS`, for example Unicode word boundaries `\b`), the search offloads later batches to a pattern worker. After aggregate matching consumes 10% of the engine thread in the current second, every batch routes to a worker for the rest of that second unless no worker is available.

## Live indexing pacing

In `packages/coding-agent/src/core/tools/history-indexer.ts`, interactive sessions index newly saved entries without starving saves or searches:

- **Write pacing:** On an idle store, interactive sessions index saved entries after about 100 ms. After each index write, the process waits seven times the write's duration before the next write (skipping waits under 1 ms). When 32 or more sessions in the process are queued after a write, the wait is skipped so indexing catches up (existing waits aren't cut short).
- **Multi-session turn rotation:** When multiple sessions save concurrently (such as subagents), the indexer processes one session's pending entries per turn (`WRITE_TURN_ENTRIES = 4,096` for sessions far behind). A new session's first turn jumps ahead at most every other turn so older sessions still advance (unless the next queued session is the one that just took its first turn, in which case two first turns can run back to back).

## Catch-up cost-based pacing

Background catch-up of older sessions uses cost-based pacing modeled on PostgreSQL autovacuum. Each write targets about 262,144 characters (`INDEX_PAGE_CHARS`, up to 262,656 with a 512-character overlap on split entries) and accumulates cost until it reaches the limit and sleeps.

The following constants in `packages/coding-agent/src/core/tools/history-catch-up-pacing.ts` control catch-up pacing:

| Constant | Value | Meaning |
| --- | --- | --- |
| `CATCH_UP_COST_PER_ENTRY` | `1` | Cost per indexed entry. |
| `CATCH_UP_COST_PER_KIB` | `1` | Cost per 1,024 characters of search text. |
| `CATCH_UP_COST_LIMIT` | `200` | Cost threshold before sleeping (one backlog page also costs `200`). |
| `CATCH_UP_COST_DELAY_MS` | `200` | Base sleep duration while the session is active (ms). |
| `CATCH_UP_IDLE_COST_DELAY_MS` | `50` | Base sleep duration after 30 seconds without saves (`BACKFILL_IDLE_MS`, ms). |
| `CATCH_UP_LATE_MS` | `20` | Timer overrun indicating a busy event loop (ms). |
| `CATCH_UP_BUSY_LOAD` | `0.75` | One-minute load average per CPU indicating a busy machine (0 on Windows). |
| `CATCH_UP_MAX_BACKOFF` | `32` | Maximum multiplier applied to sleep durations while busy. |

Whenever a sleep finishes at least `CATCH_UP_LATE_MS` late or machine load per CPU reaches `CATCH_UP_BUSY_LOAD`, the pacer doubles its backoff up to `CATCH_UP_MAX_BACKOFF`; on timely, quiet sleeps it halves backoff back down to `1`. Background catch-up also waits until the local session has gone 1 second without saving; prioritized sessions requested by resume or search rest four times the write duration while active (and don't rest after 30 seconds of idle time), checking for new requests every 5 seconds with a 1-hour store TTL.

## Dense-hit fallback and session-list paging

- **Dense-hit fallback:** When the search index flags more than 10% of a stretch of entries as candidate matches, the search scans that stretch sequentially instead of issuing individual index reads, rechecking the index after 1,024 entries.
- **Session-list paging (`KEYS_MODE_SESSIONS = 2,048` in `packages/coding-agent/src/core/tools/history-protocol.ts`):** Projects with up to 2,048 sessions read newest-first ordering from the sessions table index and carry the first page's order in `&o=` continuations; larger projects page directly from the index without listing the whole project. Stores with non-ISO timestamps, unimported legacy JSONL sessions, or custom adapters without `listPage` fall back to listing the project while still filtering with the index.
