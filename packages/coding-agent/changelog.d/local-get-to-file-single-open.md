### Security

- Local snapshot storage `getToFile` (`getToFileInner` in `local.ts`) now opens the source object directly without a pre-open `stat` check (using `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` on POSIX, treating non-regular open failures such as Unix sockets—including unmapped macOS `EOPNOTSUPP` errnos—as missing while keeping genuine I/O errors visible, and verifying non-link regular file and `(dev, ino)` identity via post-open `lstat` on Windows) before verifying `sizeBytes` and streaming exact bytes through that open descriptor.
