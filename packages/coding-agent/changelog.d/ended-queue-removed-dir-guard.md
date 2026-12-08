### Fixed

- Prevented an Intercom broker whose agent or `intercom/` directory was removed while opening or writing to its local ended-child wake queue (`ended-child-queue.sqlite`) from recursively recreating the removed directory, failing closed when the held directory is lost or cannot be opened in existing-only mode.
