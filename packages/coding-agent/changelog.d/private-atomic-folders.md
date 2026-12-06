### Fixed

- Atomic creates its agent directory (`~/.atomic/agent`), `~/.atomic` above it, and a SQLite store's folders with mode `700`, whatever your umask. With umask 002, Ubuntu's default, they were writable by your group. A folder that already exists keeps its mode; run `chmod g-w FOLDER` to make one private. ([#7445](https://github.com/bastani-inc/atomic/pull/7445))
