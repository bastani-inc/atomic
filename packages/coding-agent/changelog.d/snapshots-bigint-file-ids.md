### Fixed

- Snapshot commands now compare full 64-bit file and device IDs across mount checks, volume lookups, and folder or file identity checks instead of JavaScript numbers, which lose low bits above `2^53`. On Windows, commands no longer mistake one folder, file, or volume for another when their 64-bit IDs differ only in those low bits.
