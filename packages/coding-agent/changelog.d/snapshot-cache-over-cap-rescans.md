### Fixed

- Once the snapshot object cache is over `snapshots.cacheMaxBytes` (512 MiB by default) because a restore is still reading the pieces it would remove, adding more pieces no longer sets off a scan of the whole cache for each one. It now scans again only after another fifth of the cap has come in, or once nothing is being read.
- A wake or restore of a generation saved as several diffs downloads all of them through one pool. It counts each piece by its own stored size against the memory budget instead of by the size of the 8 MiB or larger region it covers, which had allowed only 3 requests at once for 64 MiB regions. Up to 128 requests now run at once.
