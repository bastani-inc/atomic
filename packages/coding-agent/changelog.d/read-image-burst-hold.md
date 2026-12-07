### Fixed

- Images from several reads that run in one step no longer flash in the chat just before the finished reads fold into one summary row such as `Read 3 files`. A finished read's image waits while other reads in the step are still running, for up to 1 second, and an image already on screen stays for at least half a second before a summary replaces it ([#7471](https://github.com/bastani-inc/atomic/pull/7471)).
