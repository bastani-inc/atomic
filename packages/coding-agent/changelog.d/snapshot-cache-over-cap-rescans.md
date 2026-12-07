### Fixed

- Once the snapshot object cache is over `snapshots.cacheMaxBytes` (512 MiB by default) because a restore is still reading the pieces it would remove, adding more pieces no longer sets off a scan of the whole cache for each one. It now scans again only after another fifth of the cap has come in, or once nothing is being read.
