### Fixed

- When a machine refuses a prepared base because the base's stored object holds a different image than the base's record names, the error now says how to recover: delete the named `bases/<baseId>.json` record, then prepare the base again and use the base ID it prints. Preparing the same image again without deleting the record reused the damaged record. When a snapshot's own copy of the base record is the damaged one, as during a restore, the error says that copy failed and doesn't send you to the stored record.
