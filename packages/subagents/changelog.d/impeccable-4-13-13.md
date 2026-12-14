### Changed

- Updated the bundled `impeccable` skill to v4.13.13 (engine v0.1.48). Impeccable now requires approval before it trusts user-level Codex hooks during installation, updates, or first login. The launchers reject recursive `IMPECCABLE_BIN` settings. By default, the bundled engine does not update shared engines on macOS. Its `doctor` and `update` commands do not check `PATH` for outdated Impeccable binaries.

### Removed

- Impeccable removed `impeccable uploads`. To review sharing preferences, use **Settings** in your Impeccable account. The bundled launchers still disable telemetry and uploads by default.
