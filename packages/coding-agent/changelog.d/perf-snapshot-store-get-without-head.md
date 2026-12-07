### Changed

- A wake downloads each small snapshot chunk with one `GET` instead of a `HEAD` and then a `GET`. The chunk's size comes from the manifest, and the download refuses any other size on its own. Azure Blob Storage and S3 closed the connection after every `HEAD`, so a wake opened a new connection, with a TLS handshake, for nearly every chunk; it now reuses its connections.
