### Security

- `snapshots.encryption.keyFile` is read only from a regular file, and on Linux and macOS only when it isn't a symbolic link, has mode `0600`, and is owned by you. Any other key file, or one that can't be read, refuses with `invalid-setting`, naming the file and the `chmod` or `chown` that fixes it, before a store is opened. Atomic checks the mode and owner, not ACLs.
