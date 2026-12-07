### Security

- Local snapshot storage version checks (`readLocalVersion` in `local.ts`) for non-data objects now open the file handle directly first (without following symbolic links or blocking on named pipes on POSIX, treating non-regular open failures such as Unix sockets—including unmapped macOS `EOPNOTSUPP` errnos—as missing while keeping genuine I/O errors visible, and verifying non-link regular file and `(dev, ino)` identity via post-open `lstat` on Windows) rather than calling `lstat` before `open`, and retry if the file's size, `mtime`, or `ctime` changes while being hashed.
