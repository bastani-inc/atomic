# Snapshot storage changes no test catches, and why (encryption, S3, Azure Blob Storage, Google Cloud Storage, and the PostgreSQL snapshot record epoch)

Each line names a one-expression change to the code that no test fails on, and why: it can't change behaviour, it only
costs work, only Windows can show it, or no test can reach the code it changes.

## Changes that can't change behaviour

- packages/coding-agent/src/core/snapshot-storage/encryption.ts readKeyFile: changing `cause !== undefined ? { cause } : {}` to always pass `{ cause }` can't change behaviour because SnapshotConfigError passes a cause on to Error only when it isn't undefined, so `{ cause: undefined }` builds the same error as `{}`.
- packages/coding-agent/src/core/snapshot-storage/encryption.ts readKeyFile: changing `typeof process.getuid === "function"` to `true` can't change behaviour because the check runs only off Windows, and every other platform Node runs on has `process.getuid`.
- packages/coding-agent/src/core/snapshot-storage/encryption.ts verifyOrRepairEncryptedConflict (both the check of a stored copy and the check after a repair): changing `delivered !== undefined` or `deliveredToken !== undefined` to `true` can't change behaviour because with no delivered version `{ ...undefined, size }` has no ETag or generation, so the token is undefined, and the verified-object memo's `record` ignores an undefined token.
- packages/coding-agent/src/core/snapshot-storage/encryption.ts get: changing `options?.onVersion !== undefined` to `true` can't change behaviour because every store only hands the version it read to that callback, and the version is passed on to the caller only through the caller's own `onVersion`, which then isn't there.
- packages/coding-agent/src/core/snapshot-storage/encryption.ts get: removing the `?.` from `options?.onVersion` or from `options?.onVersion?.(delivered)` where the read version is passed on can't change behaviour because a version is delivered only when the caller passed `onVersion` (the wrapped store gets the callback only then), so both are set there.
- packages/coding-agent/src/core/storage/session/snapshot-epoch.ts snapshotReferenceTransaction: changing the admission's `kind: "writer"` to `""` can't change behaviour because `enter` reads only the admission's `domain`.
- packages/coding-agent/src/core/storage/session/snapshot-epoch.ts snapshotReferenceTransaction: changing `domain === undefined ? {} : { domain }` to always `{ domain }` can't change behaviour because `{ domain: undefined }` leaves the admission's `domain` undefined, as `{}` does.
- packages/coding-agent/src/core/snapshot-storage/azure.ts and s3.ts getToFile (a download in ranges): changing `rangesFromHeadVersion = raw.etag !== undefined` to `true` can't change behaviour because without an ETag from the HEAD, the verified-object memo is given an undefined version, which its `record` ignores.
- packages/coding-agent/src/core/snapshot-storage/azure.ts and s3.ts getToFile (a download in ranges): emptying the options given to `collectStreamVerified` for a range (`storageUrl`, `key`, `signal`) can't change behaviour because no expected SHA-256 is passed there, so the storage URL and key name nothing, and the signal is the request's own, whose abort already ends the body stream the loop reads.
- packages/coding-agent/src/core/snapshot-storage/azure.ts and s3.ts getToFile (a download in ranges): changing `raw.etag !== undefined && expectedSha256 === undefined` to `true && expectedSha256 === undefined` can't change behaviour because Azure Blob Storage and S3 answer every HEAD of an object with an ETag, so the left side is already true.

## Changes that only cost work

- packages/coding-agent/src/core/snapshot-storage/azure.ts and s3.ts getToFile (a download in ranges): changing `expectedSha256 !== undefined && rangesFromHeadVersion` to `true && rangesFromHeadVersion` records, for a download that checked no SHA-256, a memo entry with no SHA-256 for that object. It replaces any entry a checked read left, so the next put of that content reads and checks the object again instead of trusting the memo: more work, same result.

## Changes only Windows can show

- packages/coding-agent/src/core/snapshot-storage/encryption.ts readKeyFile: changing `process.platform !== "win32"` to `true`, or `"win32"` to `""`, changes nothing on Linux and macOS, where the condition is already true. On Windows it would hold a key file to mode 0600, which Windows files don't have; test/unit/snapshot-encryption-key-file-words.test.ts ("a key file on Windows") fails there.

## Changes no test can reach

- packages/coding-agent/src/core/snapshot-storage/encryption.ts readKeyFile: emptying the `catch` that reports a failed `stat` of the open key file as unreadable. `fstat` on a descriptor this process has just opened fails only on a disk I/O error, which no test can cause on a working file system; the read that follows is covered by the "could not be read" tests.
- packages/coding-agent/src/core/storage/session/snapshot-epoch.ts snapshotReferenceTransaction: changing the admission check `Number(found?.won) !== 1` to `false`, removing the `?.` from `found?.won`, or emptying the block that reports a lock conflict. The admission query always returns one row, and its `won` is always 1: each lock it takes is a waiting `pg_advisory_xact_lock`, whose result `IS NOT NULL` is true once it has the lock, and a lock it can't take ends the query with PostgreSQL's lock timeout error instead.
