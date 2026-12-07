### Fixed

- Searching `history://` on an indexed SQLite store with a multi-alternation regular expression (7 or more extracted literals) no longer fails with `Storage unavailable: ... VIEWs and/or subqueries nested too deep (SQLite code 1)`. Paged session prefiltering now uses a linear query structure without nested bound/stop expansion, caps oversized disjunctions cleanly without dropping branches, and falls back to an unfiltered scan instead of reporting the store unavailable if a backend rejects a search prefilter query shape.
