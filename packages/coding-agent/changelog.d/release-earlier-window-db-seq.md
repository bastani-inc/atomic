### Fixed

- Preserved pending task-completion notices when compacting a previously compacted session before recovery by comparing summary omission watermarks against durable session entry sequence numbers rather than window-local indices.
