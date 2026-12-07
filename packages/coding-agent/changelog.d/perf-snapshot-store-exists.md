### Added

- Snapshot storage can say whether an object is stored without a `HEAD` request: `exists(key)` reads the object's first byte, which keeps the connection for the next request, where Azure Blob Storage and S3 closed one after every `HEAD`. It always asks the storage, never the local object cache, and under client-side encryption it asks for the name the object is stored under. A store without it is asked `head` as before.
