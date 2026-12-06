### Changed

- Many `history://` searches at once slow Atomic's engine much less. With 100 background subagents searching, the engine's own thread went from 48% to 35% of a CPU core, and a typical search finished in 45 seconds instead of 97. Searches now share up to four pattern workers instead of one: two fewer than the CPU cores Atomic can use, and at least one. A worker starts only when the others are busy, so a machine that searches little still runs one ([#7111](https://github.com/bastani-inc/atomic/issues/7111))
