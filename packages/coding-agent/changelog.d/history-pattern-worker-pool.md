### Changed

- `history://` searches share up to four pattern workers instead of one: one for each CPU core beyond the two the engine's own thread and the rest of Atomic keep. With many searches at once, such as from 100 background subagents, a single worker carried most of their matching while their pages waited for it. A worker starts only when the others are busy, so a machine searching little still runs one ([#7111](https://github.com/bastani-inc/atomic/issues/7111))
