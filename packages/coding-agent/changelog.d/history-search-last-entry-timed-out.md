### Fixed

- A `history://` search that gives up on the last entry it has to search, because its pattern ran past the time budget there, now ends with its note. It used to offer a `continue with` link that answered nothing, and for an entry range such as `:1-1` that link searched past the range. A search across sessions now names the entry it gave up on, instead of an entry past the session's last ([#7492](https://github.com/bastani-inc/atomic/pull/7492))
