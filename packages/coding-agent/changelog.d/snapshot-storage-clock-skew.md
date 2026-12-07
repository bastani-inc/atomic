### Fixed

- When snapshot storage refuses a request because this machine's clock is too far from the storage server's (S3 `RequestTimeTooSkewed`, or Azure's "Request date header too old"), the error no longer reads as missing permissions (`access-denied`, "Grant s3:PutObject…"). It's `request-rejected` and says to set the machine's clock right or turn on its time sync (NTP), then run the command again.
