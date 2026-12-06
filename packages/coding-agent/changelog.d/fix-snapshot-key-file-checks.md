### Security

- `snapshots.encryption.keyFile` is read only from a regular file, never through a symbolic link, and on Linux and macOS only when it has mode `0600` and is owned by you. Any other key file refuses with `invalid-setting`, naming the file and the `chmod` or `chown` that fixes it, before a store is opened.
