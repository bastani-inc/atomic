### Fixed

- When a machine refuses a prepared base because the base's stored object holds a different image than the base's record names, the error now says how to recover: delete the named `bases/<baseId>.json` record, then prepare the base again. Preparing the base again without deleting the record reuses the damaged record, so the error used to send people around in a loop.
