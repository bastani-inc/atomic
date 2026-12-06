### Fixed

- An ignore-case `history://` search finds the same lines whether or not an entry near them holds a NUL character. A 64 KB batch of lines with a NUL anywhere in it was matched by JavaScript instead of the native engine, and JavaScript folds case differently, so a search for the Kelvin sign or the long s missed lines that matched without the NUL, and a scan and the index could disagree. Every batch now goes to the native engine as it is ([#7231](https://github.com/bastani-inc/atomic/pull/7231))
