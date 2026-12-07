### Fixed

- Admitting a task completion's notice in a long session no longer costs a step for every notice the session admitted before. The session keeps a sorted list of digests of the notices it admitted, and each admission merged its digest into that list one saved digest at a time: about 0.5 ms per notice in a main session that had admitted 9,000, and 2 ms at 36,000. A new digest now goes where a search of the list puts it, and the rest of the list is copied in one piece ([#7133](https://github.com/bastani-inc/atomic/issues/7133))
