### Fixed

- In the installed `atomic` binary, `history://` regex searches now match on a pattern worker, as they already did when Atomic runs from source. The binary gave its pattern workers the native search engine's package name instead of its path, the first worker that tried to load it failed, and from then on every search parsed, rendered and matched its entries on the engine's own thread. With 100 background subagents searching, that thread stayed at 98% of a core and searches ran to their 2-minute limit ([#7111](https://github.com/bastani-inc/atomic/issues/7111))
