### Fixed

- Snapshot encryption key validation now trims trailing base64 `=` padding in linear time instead of backtracking on repeated `=` characters.
