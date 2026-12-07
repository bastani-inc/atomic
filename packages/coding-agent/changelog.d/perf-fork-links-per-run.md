### Fixed

- Forking a subagent writes the links of the rows its child stores with one statement per run of rows instead of one per row. A forked child of a busy session stores hundreds of rows that each follow the one before, and every one of them used to look its parent up on the session database's single writer ([#7133](https://github.com/bastani-inc/atomic/issues/7133))
