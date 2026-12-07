### Added

- A mount helper's refusal of an image that holds more data than the helper checks (its `image-too-large` answer, such as a pool helper's 24 GiB digest limit) now fails with the new snapshot error code `image-over-limit` instead of `image-too-large`. The refusal follows from the helper's limit, so a host can stop retrying the image on hosts whose helpers have the same limit; a full disk on the helper's machine (`enospc`) still fails with `image-too-large`. Keep less data in the worktree to save or wake it.
