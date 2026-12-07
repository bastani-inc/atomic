### Changed

- The hourly check that the layers under a stacked save are still in storage asks with a one-byte read on a pooled connection where the storage supports it (Azure Blob, S3, Google Cloud Storage), rather than reading each chunk's metadata. On Azure Blob and S3 that was a HEAD request, which opened a new connection for every chunk.
