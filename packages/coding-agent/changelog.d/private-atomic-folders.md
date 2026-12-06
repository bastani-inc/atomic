### Fixed

- On Linux and macOS, Atomic asks for mode `700` when it creates its agent directory (`~/.atomic/agent`), `~/.atomic` above it, or a SQLite store's folders; your umask can only make that stricter. With umask 002, Ubuntu's default, they were writable by your group. A folder that already exists keeps its mode; run `chmod g-w FOLDER` to make one private. ([#7445](https://github.com/bastani-inc/atomic/pull/7445))
