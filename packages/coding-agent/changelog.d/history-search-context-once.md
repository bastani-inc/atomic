### Fixed

- A `history://` search with context lines shows each line once. A matching line inside the previous match's context lines was shown twice, as context and then as a match, with the lines after it repeated. A match's context now ends before the next match, as grep does ([#7264](https://github.com/bastani-inc/atomic/pull/7264))
