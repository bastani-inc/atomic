### Fixed

- `atomic auth login` no longer loses a pasted or typed API key that a terminal delivers in the same read as a key's escape sequence. The secret prompt skipped any read that began with `ESC`, so a key and its Enter that arrived together with, for example, an arrow key or bracketed paste markers were dropped, and the prompt kept waiting. An escape sequence in the middle of a read was kept as text (`[D` for the left arrow). The prompt now skips each key's sequence and keeps the rest of the read ([#6960](https://github.com/bastani-inc/atomic/issues/6960))
