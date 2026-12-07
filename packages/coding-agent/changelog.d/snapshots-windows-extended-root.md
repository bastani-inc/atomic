### Fixed

- Snapshot state-folder privacy checks on Windows accept extended-length local paths (`\\?\X:\…`) by inspecting the volume root as `X:\` with all ownership and ACL checks unchanged, avoiding libuv's `EISDIR` on `\\?\X:\` while keeping the `\\?\` prefix everywhere else and continuing to refuse `\\?\UNC\…` network shares.
