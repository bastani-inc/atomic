### Breaking Changes

- `ExtensionAPI` has a new required method, `appendEntries()`, so TypeScript code that implements `ExtensionAPI` itself, such as a test double, must add it ([#7235](https://github.com/bastani-inc/atomic/pull/7235))

### Added

- Added `atomic.appendEntries(entries)`, the batch partner of `atomic.appendEntry()`: it saves several custom entries in one write, in array order, and the session keeps all of them or none. An extension that saves many small entries at once, such as Intercom saving arriving messages, pays one write for the batch instead of one per entry ([#7235](https://github.com/bastani-inc/atomic/pull/7235))
