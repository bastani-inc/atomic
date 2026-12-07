### Fixed

- `history://` searches on a busy engine spend less time on the engine's own thread: the pages of stored entries a search gives a pattern worker are handed over instead of copied. Custom `SessionStore` adapters must return `rawChunks` buffers they don't keep or hand out again, as the [custom adapter guide](https://docs.bastani.ai/storage/custom-adapters) already asks
