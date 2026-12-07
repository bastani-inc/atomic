### Changed

- The hourly check that the layers under a stacked save are still in storage asks with a one-byte read on a pooled connection where the storage supports it (Azure Blob, S3, Google Cloud Storage), instead of a HEAD request that opened a new connection for every chunk.
