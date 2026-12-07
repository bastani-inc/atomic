### Fixed

- Starting an in-process subagent no longer reloads its extensions and built-in resources three times before the first model request. Each child session now adopts the dedicated `DefaultResourceLoader` its runner already loaded, skips redundant `BuiltinResourceLoader` wrapping when the loader already covers the child's built-ins, and reuses process-scoped caches for shipped built-in package discovery, skills, and canonical paths while keeping user and project files uncached ([#7133](https://github.com/bastani-inc/atomic/issues/7133))
