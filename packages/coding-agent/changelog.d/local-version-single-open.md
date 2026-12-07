### Security

- Local snapshot storage version checks (`readLocalVersion` in `local.ts`) for non-data objects now open the file handle directly first (without following symbolic links or blocking on named pipes on POSIX, and verifying non-link regular file and `(dev, ino)` identity via post-open `lstat` on Windows) rather than calling `lstat` before `open`, and retry if the file's stamp changes while being hashed so the returned metadata and digest describe the same bytes.
