### Security

- Interrupted background-command output recovery, verified snapshot object memo reads, and local snapshot byte-range reads now open the file handle first (without following symbolic links or blocking on named pipes on POSIX, and with a post-open link and file-identity check on Windows) and verify file type, ownership, mode, and size on the open descriptor instead of checking the path beforehand. Verified-memo writes also create temporary files exclusively (`O_EXCL`) before renaming into place, and only unlink a temporary file that this write created.
