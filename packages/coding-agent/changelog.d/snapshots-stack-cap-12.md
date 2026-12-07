### Changed

- Stacked worktree saves on Linux and macOS (with Atomic's own mount) now stack up to 12 layers before writing a fresh diff against the prepared base (up from 4), keeping the 16-layer reader bound unchanged so existing 0.11.0 builds restore every generation.
