### Fixed

- Prevented an Intercom broker whose agent or `intercom/` directory was removed or replaced while opening or writing to its local ended-child wake queue (`ended-child-queue.sqlite`) from recreating the removed directory or leaving database, open-lock, holder, or writer-queue files inside a replacement directory.
