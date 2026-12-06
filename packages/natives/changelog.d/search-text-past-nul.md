### Fixed

- `search()` searches the text it is given to its end: a NUL byte is a character of that text, not the mark of a binary file, so the search no longer stops at the first one. `grep()` still skips files that hold a NUL, as before ([#7116](https://github.com/bastani-inc/atomic/issues/7116))
